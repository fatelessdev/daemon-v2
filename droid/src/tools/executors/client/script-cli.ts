import {
  ToolExecutionErrorType,
  type GenericToolExecutionOutput,
} from '@factory/common/session';
import {
  normalizeScriptToolInput,
  SCRIPT_OBSERVATION_WINDOW_MS,
  scriptCliSchema,
  waitForScriptCliSchema,
} from '@factory/droid-core/tools/definitions/cli/script';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  InterruptReason,
  ToolConfirmationOutcome,
  ToolConfirmationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';

import { resolveSubagentSystemPromptAppend } from '@/hooks/buildSystemMessageBlocks';
import { isFusionActive } from '@/models/fusion';
import { isFusionHelperContext } from '@/models/fusionSidekick';
import { dispatchReplTool } from '@/repl/bridge';
import type { ForegroundStopCause } from '@/repl/lifecycle/types';
import { scriptMcpApprovalSnapshots } from '@/repl/scriptPermissions';
import { refuseScriptBeforePrompt } from '@/repl/scriptPreflight';
import { observationResult } from '@/repl/ScriptRunPolicy';
import { getScriptRuns } from '@/repl/ScriptRuns';
import type {
  ObservationWindow,
  ScriptBinding,
  ScriptRunApproval,
} from '@/repl/types';
import { isSideChatSession } from '@/services/delegatedSession/detection';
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
  if (!sessionService.isCurrentSession(getParentSessionId(dependencies))) {
    throw new MetaError(
      'Script execution context does not match its parent session'
    );
  }
  return {
    ...dependencies,
    sessionExecutionContext: {
      sessionGeneration: dependencies.sessionExecutionContext
        ? dependencies.sessionExecutionContext.sessionGeneration
        : sessionService.getCurrentSessionGeneration(),
      transcriptPath: sessionService.getSessionTranscriptPath() ?? '',
      autonomyMode: sessionService.getSessionAutonomyMode(),
      autonomyLevel: sessionService.getSessionAutonomyLevel(),
      requestedAutonomyLevel: sessionService.getRequestedAutonomyLevel(),
      isMissionMode: sessionService.isLegacyMissionMode(),
      isSpecMode: sessionService.isSpecMode(),
      autoApproveFileEdits: sessionService.shouldAutoApproveFileEdits(),
      sessionSource: sessionService.getSessionSource(),
      sessionLocation: sessionService.getSessionLocation(),
      autoRejectPermissionRequests:
        sessionService.autoRejectPermissionRequests(),
      disableBuiltinSkills: sessionService.areBuiltinSkillsDisabled(),
      sessionTags: sessionService.getCurrentSessionTags(),
      isSideChat: isSideChatSession(),
      toolExecutionModeOverride: sessionService.getToolExecutionModeOverride(),
      subagentSystemPromptAppend:
        resolveSubagentSystemPromptAppend(sessionService),
      fusionActive: isFusionActive(sessionService),
      fusionHelper: isFusionHelperContext(sessionService),
    },
  };
}

/**
 * Build the approval from the confirmation the user actually saw: exactly
 * the calls it listed, with the exact inputs it showed, are covered.
 */
function getScriptRunApproval(
  dependencies: CliClientToolDependencies
): ScriptRunApproval | undefined {
  const { confirmationOutcome: outcome, approvedConfirmation } = dependencies;
  const details =
    approvedConfirmation?.type === ToolConfirmationType.Script
      ? approvedConfirmation
      : undefined;
  if (
    outcome === undefined ||
    outcome === ToolConfirmationOutcome.Cancel ||
    !details ||
    details.calls.length === 0
  ) {
    return undefined;
  }
  return {
    callSites: details.calls.map((call) => ({
      toolName: call.toolName,
      input: call.toolInput,
      confirmation: call.confirmation,
      ...scriptMcpApprovalSnapshots.get(call.confirmation),
    })),
  };
}

type ScriptManager = ReturnType<typeof getScriptRuns>;
type ScriptSnapshot = Awaited<ReturnType<ScriptManager['interrupt']>>;

/**
 * Interrupt the run and settle the observed operation with the claimed
 * cancellation snapshot when the turn stops or the user declines a nested
 * prompt.
 */
function observeCancellation(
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
    cancellation = manager.interrupt(
      params,
      dependencies.interruptReason?.() ?? InterruptReason.User
    );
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
    onForegroundStop(cause: ForegroundStopCause): void {
      switch (cause.kind) {
        case 'hook-stop':
          dependencies.endTurnOnHookStop?.(cause.error);
          break;
        case 'user-declined':
          interrupt();
          break;
        default:
          assertNever(cause);
      }
    },
    dispose(): void {
      disposed = true;
      dependencies.abortSignal.removeEventListener('abort', interrupt);
    },
  };
}

/**
 * The refusal this Script call gets before its approval prompt, from the
 * bindings it was admitted with; see {@link refuseScriptBeforePrompt}. A
 * refusal for a call of one deferred tool can load that tool for the next
 * Script. Undefined when the program would run or the check cannot be made.
 */
export async function refuseScriptCallBeforePrompt(
  dependencies: CliClientToolDependencies,
  parameters: Record<string, unknown>,
  bindings: readonly ScriptBinding[]
): Promise<string | undefined> {
  const normalized = normalizeScriptToolInput(parameters);
  const input = scriptCliSchema.safeParse(normalized);
  const scriptText =
    normalized && typeof normalized === 'object' && 'script' in normalized
      ? (normalized as { script?: unknown }).script
      : undefined;
  if (!input.success || typeof scriptText !== 'string') return;
  try {
    const captured = captureSessionExecutionContext(dependencies);
    return await refuseScriptBeforePrompt({
      text: scriptText,
      sessionId: getParentSessionId(captured),
      bindings,
      dependencies: captured,
    });
  } catch {
    // The run reports these itself when it starts.
    return undefined;
  }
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
      const { scriptBindings: bindings } = dependencies;
      if (!bindings) {
        throw new MetaError(
          'A Script call runs with the bindings it was admitted with'
        );
      }
      const manager = getScriptRuns();
      const parentSessionId = getParentSessionId(dependencies);
      const { startInBackground, ...runInput } = input;
      const runId = dependencies.toolCallId;
      const capturedDependencies = captureSessionExecutionContext(dependencies);
      const scriptApproval = getScriptRunApproval(capturedDependencies);
      const toolDependencies = {
        ...capturedDependencies,
        scriptWrites: new Map<string, Promise<void>>(),
        ...(scriptApproval && { scriptApproval }),
      };
      const cancellation = observeCancellation(manager, dependencies, {
        runId,
        parentSessionId,
      });
      const onUserDeclined = () =>
        manager.endForegroundTurn(
          { runId, parentSessionId },
          { kind: 'user-declined' }
        );
      const bridge = {
        dispatchTool: (
          ...[dispatchDependencies, call, options]: Parameters<
            typeof dispatchReplTool
          >
        ) =>
          dispatchReplTool(dispatchDependencies, call, {
            ...options,
            onUserDeclined,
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
          onForegroundStop: cancellation.onForegroundStop,
          ...(window && { window }),
          operation: async () => {
            const startup = await cancellation.finish(
              manager.start(
                {
                  runId,
                  ...runInput,
                  bindings,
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
      const cancellation = observeCancellation(manager, dependencies, {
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
          onForegroundStop: cancellation.onForegroundStop,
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
