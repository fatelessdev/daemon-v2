import {
  ToolExecutionErrorType,
  type GenericToolExecutionOutput,
} from '@factory/common/session';
import {
  SCRIPT_OBSERVATION_WINDOW_MS,
  scriptCliSchema,
  waitForScriptCliSchema,
} from '@factory/droid-core/tools/definitions/cli/script';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { ToolConfirmationOutcome } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';

import {
  getReplBindingSnapshot,
  getScriptPermissionBindings,
} from '@/repl/bindings';
import { dispatchReplTool } from '@/repl/bridge';
import { findScriptToolCalls } from '@/repl/scriptPermissions';
import { observationResult } from '@/repl/ScriptRunPolicy';
import { getScriptRuns } from '@/repl/ScriptRuns';
import type {
  ObservationWindow,
  ScriptRunApproval,
  ScriptToolCallSite,
} from '@/repl/types';
import { getSessionService } from '@/services/SessionService';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { ClientToolExecutor } from '@factory/droid-core/tools/types';
import type { z } from 'zod';

type ScriptExecutor<TInputSchema extends z.ZodTypeAny> = ClientToolExecutor<
  CliClientSpecificToolDependencies,
  GenericToolExecutionOutput,
  never,
  z.input<TInputSchema>
>;

function getParentSessionId(dependencies: CliClientToolDependencies): string {
  const sessionId = dependencies.sessionId;
  if (!sessionId) {
    throw new MetaError('Script execution requires an active parent session');
  }
  return sessionId;
}

function captureSessionExecutionContext(
  dependencies: CliClientToolDependencies
): CliClientToolDependencies {
  const sessionService = getSessionService();
  const parentSessionId = getParentSessionId(dependencies);
  if (sessionService.getCurrentSessionId() !== parentSessionId) {
    throw new MetaError(
      'Script execution context does not match its parent session'
    );
  }
  return {
    ...dependencies,
    sessionExecutionContext: {
      transcriptPath: sessionService.getSessionTranscriptPath() ?? '',
      autonomyMode: sessionService.getCurrentAutonomyMode(),
      autonomyLevel: sessionService.getAutonomyLevel(),
      isMissionMode: sessionService.isLegacyMissionMode(),
      isSpecMode: sessionService.isSpecMode(),
      autoApproveFileEdits: sessionService.shouldAutoApproveFileEdits(),
      restrictToolIds: sessionService.getRestrictToolIds(),
      disabledToolIds: sessionService.getDisabledToolIds(),
      sessionSource: sessionService.getSessionSource(),
      sessionLocation: sessionService.getSessionLocation(),
      autoRejectPermissionRequests:
        sessionService.autoRejectPermissionRequests(),
      disableBuiltinSkills: sessionService.areBuiltinSkillsDisabled(),
      sessionTags: sessionService.getCurrentSessionTags(),
      toolExecutionModeOverride: sessionService.getToolExecutionModeOverride(),
    },
  };
}

/**
 * Build the approval from the confirmation the user actually saw: only the
 * call sites it listed are covered.
 */
async function getScriptRunApproval(
  dependencies: CliClientToolDependencies,
  script: string,
  inputs: Readonly<Record<string, string>> | undefined
): Promise<ScriptRunApproval | undefined> {
  const { confirmationOutcome: outcome, scriptConfirmation: details } =
    dependencies;
  if (
    outcome === undefined ||
    outcome === ToolConfirmationOutcome.Cancel ||
    !details
  ) {
    return undefined;
  }
  let sites: ScriptToolCallSite[] | undefined;
  try {
    sites = findScriptToolCalls(
      script,
      await getScriptPermissionBindings(getParentSessionId(dependencies)),
      inputs
    );
  } catch (error) {
    // Without an approval every nested call keeps its per-call prompt.
    logWarn('[Tool] Failed to derive Script upfront approval', {
      cause: error,
    });
    return undefined;
  }
  const callSites: ScriptToolCallSite[] = [];
  for (const call of details.calls) {
    const site = sites?.find(
      (candidate) =>
        candidate.toolName === call.toolName &&
        candidate.line === call.line &&
        candidate.column === call.column
    );
    if (site) callSites.push(site);
  }
  return callSites.length > 0 ? { callSites } : undefined;
}

type ScriptManager = ReturnType<typeof getScriptRuns>;
type ScriptSnapshot = Awaited<ReturnType<ScriptManager['interrupt']>>;

/**
 * Interrupt the run and settle the observed operation with the claimed
 * cancellation snapshot when the user stops the turn or rejects a nested
 * prompt.
 */
function observeUserCancellation(
  manager: ScriptManager,
  dependencies: CliClientToolDependencies,
  params: { runId: string; parentSessionId: string }
) {
  let cancellation: Promise<ScriptSnapshot> | undefined;
  const {
    promise: cancellationOutcome,
    resolve: resolveCancellation,
    reject: rejectCancellation,
  } = Promise.withResolvers<ScriptSnapshot>();
  let active = false;
  let disposed = false;
  const interrupt = () => {
    if (!active || disposed || cancellation) return;
    dependencies.onCancellationResultClaimed?.();
    cancellation = manager.interrupt(params);
    void cancellation.then(resolveCancellation, rejectCancellation);
  };
  dependencies.abortSignal.addEventListener('abort', interrupt, { once: true });

  return {
    activate(): void {
      active = true;
      if (dependencies.abortSignal.aborted) interrupt();
    },
    async finish<T>(operation: Promise<T>): Promise<T | ScriptSnapshot> {
      void operation.catch(() => {});
      if (dependencies.abortSignal.aborted) interrupt();
      let snapshot: T | ScriptSnapshot;
      try {
        snapshot = await Promise.race([operation, cancellationOutcome]);
      } catch (error) {
        if (dependencies.abortSignal.aborted) {
          interrupt();
          if (cancellation) return await cancellation;
        }
        throw error;
      }
      if (dependencies.abortSignal.aborted) {
        interrupt();
        if (cancellation) return await cancellation;
      }
      return snapshot;
    },
    endTurnOnPermissionRejection(): void {
      interrupt();
    },
    dispose(): void {
      disposed = true;
      dependencies.abortSignal.removeEventListener('abort', interrupt);
    },
  };
}

/** Start one durable script run. */
export function createScriptCliExecutor(): ScriptExecutor<
  typeof scriptCliSchema
> {
  return {
    async *execute(dependencies: CliClientToolDependencies, parameters) {
      // Dispatch validates without transforming, so decode the call text
      // into the canonical object here.
      const input = scriptCliSchema.parse(parameters);
      const manager = getScriptRuns();
      const parentSessionId = getParentSessionId(dependencies);
      const { startInBackground, ...runInput } = input;
      const runId = dependencies.toolCallId;
      const capturedDependencies = captureSessionExecutionContext(dependencies);
      const scriptApproval = await getScriptRunApproval(
        capturedDependencies,
        runInput.script,
        runInput.inputs
      );
      const toolDependencies = scriptApproval
        ? { ...capturedDependencies, scriptApproval }
        : capturedDependencies;
      const cancellation = observeUserCancellation(manager, dependencies, {
        runId,
        parentSessionId,
      });
      const onPermissionRejected = () =>
        manager.endForegroundTurnOnPermissionRejection({
          runId,
          parentSessionId,
        });
      const bridge = {
        getBindingSnapshot: getReplBindingSnapshot,
        dispatchTool: (
          ...[dispatchDependencies, call, options]: Parameters<
            typeof dispatchReplTool
          >
        ) =>
          dispatchReplTool(dispatchDependencies, call, {
            ...options,
            onPermissionRejected,
          }),
      };
      // Reopened once the run has started, so launch time never reads as an
      // overrun of the window.
      const window: ObservationWindow | undefined = startInBackground
        ? undefined
        : { startedAt: Date.now() };
      try {
        const observation = await manager.observeForegroundResult({
          identity: { runId, parentSessionId },
          outerToolUseId: dependencies.toolCallId,
          publicationAborted: dependencies.toolResultPublicationAborted,
          onPermissionRejected: () =>
            cancellation.endTurnOnPermissionRejection(),
          ...(window && { window }),
          operation: async () => {
            const startup = await cancellation.finish(
              manager.start(
                {
                  runId,
                  ...runInput,
                  bridge,
                  toolDependencies,
                },
                cancellation.activate
              )
            );
            if (startup !== undefined) return startup;
            cancellation.activate();
            if (window) window.startedAt = Date.now();
            return await cancellation.finish(
              manager.wait({
                runId,
                parentSessionId,
                timeoutMs: window ? SCRIPT_OBSERVATION_WINDOW_MS : 0,
              })
            );
          },
        });
        if (observation.snapshot.status === 'failed') {
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.ToolInternalError,
            userError: observation.snapshot.error,
            llmError: JSON.stringify(observation.snapshot),
            ...(observation.output.length === 0
              ? {}
              : { value: observationResult(observation) }),
            ...(observation.failure
              ? { scriptFailure: observation.failure }
              : {}),
          };
          return;
        }
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: observationResult(observation),
        };
      } finally {
        cancellation.dispose();
      }
    },
  };
}

/** Wait for, inspect, or permanently kill one durable script run. */
export function createWaitForScriptCliExecutor(): ScriptExecutor<
  typeof waitForScriptCliSchema
> {
  return {
    async *execute(dependencies: CliClientToolDependencies, parameters) {
      const input = waitForScriptCliSchema.parse(parameters);
      const manager = getScriptRuns();
      const parentSessionId = getParentSessionId(dependencies);
      const identity = {
        runId: await manager.resolveWaitTarget({
          runId: input.toolCallId,
          parentSessionId,
        }),
        parentSessionId,
      };
      const action = input.action ?? 'wait';
      const perform = () => {
        switch (action) {
          case 'kill':
            return manager.kill(identity);
          case 'status':
            return manager.wait({
              ...identity,
              timeoutMs: 0,
            });
          case 'wait':
            return manager.wait({
              ...identity,
              timeoutMs: SCRIPT_OBSERVATION_WINDOW_MS,
            });
          default:
            return assertNever(action);
        }
      };
      const cancellation = observeUserCancellation(manager, dependencies, {
        ...identity,
      });
      cancellation.activate();
      // Only a wait has a window to overrun; status and kill return at once.
      const window: ObservationWindow | undefined =
        action === 'wait' ? { startedAt: Date.now() } : undefined;
      try {
        const observation = await manager.observeForegroundResult({
          identity,
          outerToolUseId: dependencies.toolCallId,
          publicationAborted: dependencies.toolResultPublicationAborted,
          onPermissionRejected: () =>
            cancellation.endTurnOnPermissionRejection(),
          ...(window && { window }),
          operation: async () => await cancellation.finish(perform()),
        });
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: observationResult(observation),
        };
      } finally {
        cancellation.dispose();
      }
    },
  };
}
