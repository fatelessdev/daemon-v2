import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import {
  ProgressLogEntryType,
  SandboxOperationType,
  ToolConfirmationOutcome,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, Metric, Metrics } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { expandTilde } from '@factory/runtime/shell';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { enforceSandboxFileAccessForPaths } from '@/sandbox/sandboxGuard';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { getSandboxService } from '@/services/SandboxService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { MissionModelSettings } from '@factory/common/settings';
import type {
  ProposeMissionParams,
  ProposeMissionResult,
} from '@factory/droid-core/tools/definitions';

/**
 * Build a self-contained snapshot of the effective mission model settings to
 * persist at launch time.
 *
 * Missions must be insulated from later changes to org-wide / global mission
 * model defaults: starting a mission with one set of models and having a
 * separate `/settings` change rewrite mid-flight breaks reproducibility and
 * can swap a worker model out from under a running mission. We therefore
 * snapshot ALL fields here (not just deltas vs globals) so subsequent reads
 * via `readEffectiveModelSettings()` are stable for the lifetime of the
 * mission.
 */
function buildMissionSettingsSnapshot(params: {
  currentSettings: MissionModelSettings | undefined;
  globalSettings: Required<MissionModelSettings>;
}): Required<MissionModelSettings> {
  const { currentSettings, globalSettings } = params;

  return {
    workerModel: currentSettings?.workerModel ?? globalSettings.workerModel,
    workerReasoningEffort:
      currentSettings?.workerReasoningEffort ??
      globalSettings.workerReasoningEffort,
    validationWorkerModel:
      currentSettings?.validationWorkerModel ??
      globalSettings.validationWorkerModel,
    validationWorkerReasoningEffort:
      currentSettings?.validationWorkerReasoningEffort ??
      globalSettings.validationWorkerReasoningEffort,
    skipScrutiny: currentSettings?.skipScrutiny ?? globalSettings.skipScrutiny,
    skipUserTesting:
      currentSettings?.skipUserTesting ?? globalSettings.skipUserTesting,
  };
}

/**
 * Executor for the propose_mission tool.
 *
 * Presents a mission proposal to the user for review. The proposal includes
 * the plan overview, environment setup, and feature list.
 *
 * On acceptance:
 * - Creates the mission directory structure
 * - Initializes mission state
 * - Returns missionDir so orchestrator can create artifacts
 */
export class ProposeMissionExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ProposeMissionResult,
  never,
  ProposeMissionParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: ProposeMissionParams
  ): AsyncGenerator<DraftToolFeedback<ProposeMissionResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const { title, proposal, workingDirectory } = parameters;

    // Reject calls without a usable proposal body. The proposal is what gets
    // rendered for review and saved as mission.md, so an empty/whitespace
    // proposal would produce a blank review and an empty mission file.
    if (proposal.trim().length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        userError:
          'ProposeMission was called without a proposal. A proposal body is required.',
        llmError:
          'ProposeMission requires a non-empty `proposal` containing the full mission plan. Call ProposeMission again with the concrete proposal in the `proposal` parameter.',
      };
      return;
    }

    logInfo('[ProposeMission] Presenting proposal to user', {
      hasInput: Boolean(title),
      length: proposal.length,
    });

    const sessionService = getSessionService();
    const settingsService = getSettingsService();

    Metrics.addToCounter(Metric.MISSION_PROPOSED_COUNT, 1, {
      modelId: settingsService.getModel(),
      reasoningEffort: sessionService.getReasoningEffort(),
    });

    // Check if user approved via confirmation modal
    // In exec mode without confirmation, confirmationOutcome is undefined - treat as approved for prototype
    const approved =
      dependencies.confirmationOutcome === undefined ||
      dependencies.confirmationOutcome ===
        ToolConfirmationOutcome.ProceedOnce ||
      dependencies.confirmationOutcome ===
        ToolConfirmationOutcome.ProceedAlways;

    if (!approved) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: {
          accepted: false,
        },
      };
      return;
    }

    // User accepted - initialize mission directory
    const sessionId = dependencies.sessionId;
    if (!sessionId) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        userError: 'No session ID available',
        llmError: 'Cannot create mission without a session ID',
      };
      return;
    }

    try {
      const missionSessionId = sessionService.getDecompMissionId() ?? sessionId;
      const missionFileService = getMissionFileService(missionSessionId);
      const missionDir = missionFileService.getMissionDir();
      const missionPaths = missionFileService.getFilePaths();

      const sandboxDenial = await enforceSandboxFileAccessForPaths(
        [
          missionPaths.state,
          missionPaths.features,
          missionPaths.progressLog,
          missionPaths.agentsMd,
          missionPaths.missionMd,
          missionPaths.workingDirectory,
          missionPaths.modelSettings,
        ],
        SandboxOperationType.Write,
        {
          toolCallId: dependencies.toolCallId ?? 'propose-mission',
          toolName: 'ProposeMission',
          toolInput: { title },
          requestPermissionFn: dependencies.requestPermissionFn,
          abortSignal: dependencies.abortSignal,
        }
      );
      if (sandboxDenial) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.ToolInternalError,
          userError: sandboxDenial,
          llmError: sandboxDenial,
        };
        return;
      }

      // The worker spawns with this directory as its cwd (an always-writable
      // root), so reject anything outside the current write boundary to avoid
      // widening the worker's writable surface. expandTilde matches how the
      // worker resolves its cwd, so "~/..." is checked against its real target.
      const missionWorkingDirectory = expandTilde(
        workingDirectory ?? getAgentWorkingDirectory()
      );
      const sandboxService = getSandboxService();
      if (sandboxService.isEnabled()) {
        const workingDirViolation = sandboxService.checkFileAccess(
          missionWorkingDirectory,
          SandboxOperationType.Write
        );
        if (workingDirViolation) {
          const denial = `Sandbox: mission working directory ${missionWorkingDirectory} is outside the writable sandbox boundary`;
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.ToolInternalError,
            userError: denial,
            llmError: `${denial}. Propose a working directory within the allowed write paths (e.g. the current working directory).`,
          };
          return;
        }
      }

      const missionSettings = sessionService.getMissionSettings();
      const savedMissionSettings = settingsService.getMissionModelSettings();
      const missionSettingsSnapshot = buildMissionSettingsSnapshot({
        currentSettings: missionSettings,
        // Pinned below, so saved legacy defaults are upgraded first; the
        // mission's workers run pinned models as named on surfaces that keep
        // named legacy models.
        globalSettings: {
          ...savedMissionSettings,
          ...(
            await sessionService.upgradeLegacyModelDefaults({
              missionModelSettings: savedMissionSettings,
            })
          ).missionModelSettings,
        },
      });
      // Resolving the snapshot can wait on an organization refresh, so it
      // runs ahead of the first write: a Stop that lands meanwhile cancels a
      // call that has stored nothing.
      const storeMissionSettings = await sessionService.prepareMissionSettings(
        missionSessionId,
        missionSettingsSnapshot
      );
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      // No await sits between the check above and this mark, and nothing
      // below stops for a Stop or waits on the network: a Stop either cancels
      // a call that has written nothing, or waits for the call's own result,
      // accepted or failed.
      dependencies.onSideEffectCommitted?.();

      await missionFileService.initializeMissionDir();

      // Save the working directory for this mission (workers will spawn here)
      await missionFileService.writeWorkingDirectory(missionWorkingDirectory);

      if (await missionFileService.readState()) {
        await missionFileService.updateState({
          workingDirectory: missionWorkingDirectory,
        });
      }

      // Save the proposal to missionDir as mission.md for workers to reference
      await missionFileService.writeMissionMd(title, proposal);

      // Always persist the full snapshot at launch so later changes to global
      // mission model defaults do not propagate into this running mission.
      // SessionService also publishes the effective snapshot to the live
      // daemon session so connected clients render the same models immediately.
      await storeMissionSettings();

      logInfo('[ProposeMission] Mission accepted, directory created', {
        sessionId,
        missionSessionId,
      });

      // Log to progress log
      await missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.MissionAccepted,
        title,
      });

      Metrics.addToCounter(Metric.MISSION_ACCEPTED_COUNT, 1, {
        modelId: settingsService.getModel(),
        reasoningEffort: sessionService.getReasoningEffort(),
      });

      // Build the result message based on mode
      const userComment = dependencies.missionProposalComment;
      let llmGuidance: string | undefined;

      if (userComment) {
        llmGuidance = `Mission was approved but the user has left a required comment to address. User comment: ${userComment}`;
      }

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: {
          accepted: true,
          missionDir,
          llmGuidance,
        },
      };
    } catch (error) {
      if (error instanceof ToolAbortError) throw error;
      logInfo('[ProposeMission] Failed to initialize mission directory', {
        errorMessage: error instanceof Error ? error.message : String(error),
      });

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        userError: `Failed to create mission: ${error instanceof Error ? error.message : String(error)}`,
        llmError: `Failed to initialize mission directory: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
