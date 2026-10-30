import { randomUUID } from 'node:crypto';

import { ToolExecutionErrorType } from '@factory/common/session';
import { ReadinessReportUploadMode } from '@factory/common/settings';
import { fetch } from '@factory/droid-core/api/fetch';
import {
  createLocalReadinessReportWritePaths,
  persistLocalReadinessReport,
} from '@factory/droid-core/api/readiness';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { SandboxOperationType } from '@factory/droid-sdk-core/protocol/droid';
import { SessionPlatform } from '@factory/droid-sdk-core/protocol/session/sources/enums';
import { logException, logInfo } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { findChildGitRepos, findGitRoot } from '@factory/runtime/shell';
import {
  normalizeRepoUrl,
  sanitizeGitRemoteUrl,
} from '@factory/utils/agentReadiness';

import packageJson from '../../../../package.json';
import { getFactoryApiConfig } from '@/api/config';
import { getEnv, isAirgapEnabled } from '@/environment';
import { getI18n } from '@/i18n';
import { enforceSandboxFileAccessForPaths } from '@/sandbox/sandboxGuard';
import { requestAskUserAnswers } from '@/services/AskUserAnswerStore';
import { emitNotificationHook } from '@/services/hook-utils';
import { withMissionAwaitingUserInput } from '@/services/mission/missionRunnerOperations';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { canSessionAnswerAskUser } from '@/utils/toolAvailability';

import type { FactoryAgentReadinessReport } from '@factory/common/agentReadiness';
import type {
  StoreAgentReadinessReportRemoteInput,
  StoreAgentReadinessReportRemoteOutput,
} from '@factory/droid-core/tools/definitions/schema';

const UPLOAD_QUESTION_KEY = 'commands:readiness.uploadQuestion';
const UPLOAD_QUESTION_TOPIC_KEY = 'commands:readiness.uploadQuestionTopic';
const UPLOAD_OPTION_KEY = 'commands:readiness.uploadOptionUpload';
const DECLINE_OPTION_KEY = 'commands:readiness.uploadOptionDecline';

const NOT_UPLOADED_INSTRUCTIONS =
  'Do not call store_agent_readiness_report again for this report. Present the summary in chat and replace the "View the full report" line with: "This report was not uploaded to Factory."';

type UploadDecision = { upload: true } | { upload: false; reason: string };

type ReadinessReportUploadBehavior = 'never' | 'upload' | 'ask';

/**
 * Single source of truth for the effective Agent Readiness report upload
 * policy. The /readiness-report and /readiness-fix notices and the upload
 * gate below all resolve through this, so they can never disagree.
 */
export function resolveReadinessReportUploadBehavior(): ReadinessReportUploadBehavior {
  const mode = getSettingsService().getReadinessReportUploadMode();
  if (mode === ReadinessReportUploadMode.Never) {
    return 'never';
  }
  // A refresh the user started from the analytics page has consent built
  // in: uploading the report is the only reason that session exists.
  if (
    getSessionService().getSessionSource()?.platform ===
    SessionPlatform.ReadinessEvaluation
  ) {
    return 'upload';
  }
  // Sessions with nobody to answer upload like `droid exec` rather than
  // stalling on a question nobody will see. Subagents, mission workers,
  // remote delegations, and AskUser-disabled sessions (automations, Software
  // Factory) all land here; the setting checked above is their off switch.
  if (mode === ReadinessReportUploadMode.Always || !canSessionAnswerAskUser()) {
    return 'upload';
  }
  return 'ask';
}

async function resolveReadinessReportUpload(params: {
  repoUrl: string;
  sessionId: string;
  toolCallId: string | undefined;
  abortSignal: AbortSignal | undefined;
}): Promise<UploadDecision> {
  const behavior = resolveReadinessReportUploadBehavior();
  if (behavior === 'never') {
    return {
      upload: false,
      reason:
        'Uploading Agent Readiness reports is disabled by the readinessReportUpload setting, so this report was not uploaded.',
    };
  }
  if (behavior === 'upload') {
    return { upload: true };
  }

  const appReadinessUrl = `${getEnv().appBaseUrl}/analytics/readiness`;
  const t = getI18n().t;
  const uploadOption = t(UPLOAD_OPTION_KEY);
  const declineOption = t(DECLINE_OPTION_KEY);
  await emitNotificationHook({
    message: 'Factory CLI is asking the user 1 question(s)',
    notificationType: 'elicitation_dialog',
    sessionId: params.sessionId,
  });

  let answers;
  try {
    answers = await withMissionAwaitingUserInput(() =>
      requestAskUserAnswers(
        params.toolCallId ?? randomUUID(),
        [
          {
            index: 1,
            topic: t(UPLOAD_QUESTION_TOPIC_KEY),
            question: t(UPLOAD_QUESTION_KEY, {
              repoUrl: params.repoUrl,
              url: appReadinessUrl,
            }),
            options: [uploadOption, declineOption],
          },
        ],
        params.abortSignal,
        params.sessionId
      )
    );
  } catch (error) {
    if (error instanceof ToolAbortError) {
      throw error;
    }
    logException(
      error,
      '[Tool] Failed to ask for readiness report upload consent'
    );
    return {
      upload: false,
      reason:
        'Upload consent could not be collected, so the report was not uploaded.',
    };
  }

  if (answers[0]?.answer === uploadOption) {
    return { upload: true };
  }
  return {
    upload: false,
    reason:
      'The user declined uploading this Agent Readiness report to Factory, so it was not uploaded.',
  };
}

export class StoreAgentReadinessReportCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  StoreAgentReadinessReportRemoteOutput,
  never,
  StoreAgentReadinessReportRemoteInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: StoreAgentReadinessReportRemoteInput
  ): AsyncGenerator<DraftToolFeedback<StoreAgentReadinessReportRemoteOutput>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const {
      repoUrl,
      report,
      apps,
      commitHash,
      branch,
      hasLocalChanges,
      hasNonRemoteCommits,
      modelUsed,
    } = parameters;

    const sanitizedRepoUrl = sanitizeGitRemoteUrl(repoUrl);
    const normalizedRepoUrl = normalizeRepoUrl(sanitizedRepoUrl);

    const sessionId = getSessionService().getCurrentSessionId();
    if (!sessionId) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: 'No active session found',
        userError: 'No active session found',
      };
      return;
    }

    const droidVersion = packageJson.version;
    const persistReportLocally = async (): Promise<{
      output: StoreAgentReadinessReportRemoteOutput;
      reportPath: string;
    }> => {
      let repoRoot = findGitRoot(dependencies.workingDirectoryFullPath);
      if (!repoRoot) {
        // /readiness-report evaluates the only repository below a working
        // directory that is not inside one, so the report is saved there.
        const childRepos = findChildGitRepos(
          dependencies.workingDirectoryFullPath
        );
        repoRoot = childRepos.length === 1 ? (childRepos[0] ?? null) : null;
      }
      if (!repoRoot) {
        throw new Error(
          'Could not find the git repository root for local report persistence'
        );
      }

      const localReportPaths = createLocalReadinessReportWritePaths(repoRoot);
      const sandboxDenial = await enforceSandboxFileAccessForPaths(
        [localReportPaths.temporaryPath, localReportPaths.reportPath],
        SandboxOperationType.Write,
        {
          toolCallId: dependencies.toolCallId ?? 'store-agent-readiness-report',
          toolName: 'store_agent_readiness_report',
          toolInput: { repoUrl: sanitizedRepoUrl },
          requestPermissionFn: dependencies.requestPermissionFn,
        }
      );
      if (sandboxDenial) {
        throw new Error(sandboxDenial);
      }

      const reportId = randomUUID();
      const localReport: FactoryAgentReadinessReport = {
        reportId,
        createdAt: Date.now(),
        sourceSessionId: sessionId,
        repoUrl: normalizedRepoUrl,
        report,
        ...(apps !== undefined && { apps }),
        ...(commitHash !== undefined && { commitHash }),
        ...(branch !== undefined && { branch }),
        ...(hasLocalChanges !== undefined && { hasLocalChanges }),
        ...(hasNonRemoteCommits !== undefined && {
          hasNonRemoteCommits,
        }),
        ...(modelUsed !== undefined && { modelUsed }),
        droidVersion,
      };

      await persistLocalReadinessReport(localReportPaths, localReport);

      return {
        output: {
          success: true,
          reportId,
          message: `Saved Agent Readiness report locally to ${localReportPaths.reportPath}`,
        },
        reportPath: localReportPaths.reportPath,
      };
    };

    if (isAirgapEnabled()) {
      try {
        const { output } = await persistReportLocally();
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: output,
        };
      } catch (error) {
        logException(
          error,
          '[Tool] Failed to persist local Agent Readiness report'
        );
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.ToolInternalError,
          llmError: `Failed to store Agent Readiness report locally: ${errorMessage}`,
          userError: `Failed to store Agent Readiness report locally: ${errorMessage}`,
        };
      }
      return;
    }

    const uploadDecision = await resolveReadinessReportUpload({
      repoUrl,
      sessionId: dependencies.sessionId,
      toolCallId: dependencies.toolCallId,
      abortSignal: dependencies.abortSignal,
    });
    logInfo('[Tool] Agent readiness report upload decision', {
      outcome: uploadDecision.upload ? 'upload' : 'skip',
    });
    if (!uploadDecision.upload) {
      // A declined or disallowed upload still keeps the report on this
      // machine: /readiness-fix reads the local copy, and the user refused
      // only the upload.
      try {
        const { output, reportPath } = await persistReportLocally();
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: {
            success: false,
            reportId: '',
            message: `${uploadDecision.reason} ${output.message}. Present the summary in chat, say the report was not uploaded to Factory, and replace the "View the full report" line with "Local report: ${reportPath}". Do not call store_agent_readiness_report again for this report.`,
          },
        };
        return;
      } catch (error) {
        logException(
          error,
          '[Tool] Failed to persist unuploaded Agent Readiness report locally'
        );
        const detail = error instanceof Error ? error.message : 'unknown error';
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: {
            success: false,
            reportId: '',
            message: `${uploadDecision.reason} Saving the report locally also failed (${detail}), so it exists only in this conversation. ${NOT_UPLOADED_INSTRUCTIONS}`,
          },
        };
        return;
      }
    }

    try {
      // Log request details for debugging
      logInfo('[Tool] Making API request to store agent readiness report', {
        sessionId,
        repoUrl: sanitizedRepoUrl,
      });

      const response = await fetch(
        '/api/organization/agent-readiness-reports',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            repoUrl: sanitizedRepoUrl,
            report,
            sessionId,
            apps,
            commitHash,
            branch,
            hasLocalChanges,
            hasNonRemoteCommits,
            modelUsed,
            droidVersion,
          }),
        },
        getFactoryApiConfig()
      );

      if (!response.ok) {
        const errorText = await response.text();
        throw new MetaError('API request failed', {
          code: response.status,
          errorMessage: errorText,
        });
      }

      const result =
        (await response.json()) as StoreAgentReadinessReportRemoteOutput;

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: result,
      };
    } catch (error) {
      // Get session ID for logging
      const currentSessionId = getSessionService().getCurrentSessionId();

      logException(
        error,
        '[Tool] Failed to store agent readiness report in CLI executor',
        {
          repoUrl: sanitizedRepoUrl,
          sessionId: currentSessionId || undefined,
          url: `${getEnv().appBaseUrl}/api/organization/agent-readiness-reports`,
        }
      );

      try {
        const { output: localOutput } = await persistReportLocally();
        logInfo(
          '[Tool] Agent readiness report used local fallback after API failure'
        );
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: localOutput,
        };
        return;
      } catch (localError) {
        logException(
          localError,
          '[Tool] Failed to persist local Agent Readiness report fallback'
        );
      }

      // Provide detailed error information
      let errorMessage = 'Unknown error';
      let errorDetails = '';

      if (error instanceof MetaError) {
        errorMessage = error.message;
        const statusCode = error.metadata?.code;
        if (statusCode) {
          errorDetails = ` (Status: ${statusCode})`;
          // 405 Method Not Allowed - endpoint likely not deployed
          if (statusCode === 405) {
            errorDetails += ` - The POST endpoint may not be deployed to ${getEnv().apiBaseUrl}. Try running backend locally or set FACTORY_API_BASE_URL=http://localhost:3000`;
          }
        }
      } else if (error instanceof Error) {
        errorMessage = error.message;
        // Check for common network errors
        if (error.message.includes('fetch failed')) {
          errorDetails = ` - Check network connectivity and FACTORY_API_BASE_URL (${getEnv().apiBaseUrl})`;
        }
      }

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ExternalAPIError,
        llmError: `Failed to store agent readiness report: ${errorMessage}${errorDetails}`,
        userError: `Failed to store agent readiness report: ${errorMessage}`,
      };
    }
  }
}
