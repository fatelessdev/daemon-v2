import { createHash } from 'crypto';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  scriptCliTool,
  toolSearchCliTool,
} from '@factory/droid-core/tools/definitions';
import { BACKGROUND_TASK_YIELD_GUIDANCE } from '@factory/droid-core/tools/definitions/cli/constants';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
  ToolConfirmationOutcome,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import { getNameAndMessage } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';

import { resolveConfirmationAutonomyLevel } from '@/agent/autonomy';
import {
  getToolConfirmationInfo,
  persistMcpConfirmationOutcome,
} from '@/agent/tool-confirmation';
import {
  admitToolCall,
  executeToolForProgram,
  getToolSandboxViolations,
  isToolAllowedInSpecMode,
  runSingleToolPolicyPreflight,
} from '@/agent/tools';
import type { AdmittedTool, ToolExecutionResult } from '@/agent/types';
import { SPEC_MODE_FULL_ERROR } from '@/constants/constants';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { ToolExecutionControlError } from '@/hooks/errors';
import { serializeIfFileMutation } from '@/hooks/segmentToolUsesByConcurrency';
import { buildReplToolBindings } from '@/repl/bindings';
import { buildNestedToolReference } from '@/repl/nestedToolDeclarations';
import { REPL_INNER_RESULT_MAX_BYTES } from '@/repl/protocol/constants';
import type {
  ReplDispatchedToolResult,
  ReplInnerToolCall,
} from '@/repl/protocol/types';
import { isCoveredByScriptApproval } from '@/repl/scriptPermissions';
import {
  scriptClosingSessionGuidance,
  scriptInputClosingSessionGuidance,
} from '@/repl/ScriptRunPolicy';
import {
  getEffectiveToolExecutionMode,
  getToolExecutionSurfacePolicy,
} from '@/repl/settings';
import type { NestedDeclarationContext } from '@/repl/types';
import { formatScriptBindingsLoadedLine } from '@/services/deferredTools/reconstructLoadedTools';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { emitNotificationHook } from '@/services/hook-utils';
import {
  isDelegatedTurnExitSession,
  isSessionClosedAfterTurn,
} from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  recordRejectedTool,
  startToolExecution,
} from '@/telemetry/agent/AgentTelemetry';
import { ToolDecisionSource } from '@/telemetry/agent/enums';
import type { ToolSpanOptions } from '@/telemetry/agent/types';
import { recordToolExecutionMetrics } from '@/telemetry/agentTurnMetrics';
import { getTUIToolRegistry } from '@/tools/registry';
import type { CliClientToolDependencies } from '@/tools/types';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { getCachedRuntimeShell } from '@/utils/runtimeShell';
import { canonicalizeAnnouncedSet } from '@/utils/systemReminderUtils';
import { isToolNameAvailableOnExecutionSurface } from '@/utils/toolAvailability';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';

import type {
  FactoryTool,
  LLMToolDescriptor,
  LLMToolSpec,
} from '@factory/droid-core/tools/types';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

// The shell snapshot is the one the catalog build resolved, so nested Execute
// and direct Execute describe the same shell.
const declarationContext = (): NestedDeclarationContext => ({
  registryTool: (toolName) => getTUIToolRegistry().getToolByLlmId(toolName),
  runtimeShell: getCachedRuntimeShell().kind,
  includeCoAuthoredByDroid: getSettingsService().getIncludeCoAuthoredByDroid(),
  enableBackgroundCompletionWake: getFlag(
    FactoryFeatureFlags.ExecuteBackgroundCompletionWake
  ),
});

const SCRIPT_RESULT_VALIDATION_OPTIONS = {
  maxResultBytes: REPL_INNER_RESULT_MAX_BYTES,
  maxResultSizeDescription: '5 MiB',
  resultDescription: 'Script tool result',
} as const;
function isStreamingUpdate(update: unknown): update is ToolStreamingUpdate {
  return (
    typeof update === 'object' &&
    update !== null &&
    'type' in update &&
    typeof (update as { type?: unknown }).type === 'string'
  );
}

function assertInnerSandboxPolicy(
  dependencies: CliClientToolDependencies,
  call: ReplInnerToolCall,
  toolInput: Record<string, unknown>,
  tool: FactoryTool
): void {
  const violation = getToolSandboxViolations({
    toolName: call.toolName,
    toolInput,
    tool,
    cwd: dependencies.workingDirectoryFullPath,
  })[0];
  if (violation) {
    const remedy = isToolNameAvailableOnExecutionSurface({
      toolName: call.toolName,
      surface: ToolExecutionSurface.Direct,
      policy: getToolExecutionSurfacePolicy(),
    })
      ? 'Call the tool directly instead.'
      : 'Work within the sandbox, or tell the user what access the task needs.';
    // The rejection text is all the program sees; a cause never reaches it.
    throw new ToolExecutionControlError(
      `Sandbox policy rejected this inner tool call: ${violation.message}. ${remedy}`,
      { toolName: call.toolName }
    );
  }
}

/**
 * A durable Script can outlive a session switch, so Spec Mode is read for the
 * Script's own session: live while it is loaded, otherwise its last known mode.
 */
function isScriptSessionInSpecMode(
  dependencies: CliClientToolDependencies
): boolean {
  const sessionService = getSessionService();
  const context = dependencies.sessionExecutionContext;
  if (sessionService.getCurrentSessionId() !== dependencies.sessionId) {
    return context?.isSpecMode ?? false;
  }
  const isSpecMode = sessionService.isSpecMode();
  if (context) context.isSpecMode = isSpecMode;
  return isSpecMode;
}

function assertInnerSpecModePolicy(
  dependencies: CliClientToolDependencies,
  call: ReplInnerToolCall,
  toolInput: Record<string, unknown>
): void {
  if (
    !isToolAllowedInSpecMode(call.toolName, toolInput, {
      isSpecMode: isScriptSessionInSpecMode(dependencies),
      workingDirectory: dependencies.workingDirectoryFullPath,
    })
  ) {
    throw new ToolExecutionControlError(SPEC_MODE_FULL_ERROR, {
      toolName: call.toolName,
    });
  }
}

/**
 * One reminder declaring every loaded deferred tool the retained transcript
 * has not announced at their current declaration, or null when unchanged.
 * New and changed tools share a single `declare const tools` block, so two
 * tools of one server are declared under one namespace. It stays its own
 * LLM-only message rather than riding the ToolSearch result: compaction
 * summarizes tool results away, while the reminder is replayed after the summary.
 */
export function buildDeferredScriptToolReminder(
  descriptors: readonly LLMToolDescriptor[],
  loadedToolNames: ReadonlySet<string>,
  announcedDeclarations: ReadonlyMap<string, string>
): string | null {
  if (getEffectiveToolExecutionMode() !== ToolExecutionMode.ScriptOnly) {
    return null;
  }

  const byName = new Map(
    descriptors
      .filter(
        ({ deferred, spec }) => deferred && loadedToolNames.has(spec.name)
      )
      .map((descriptor) => [descriptor.spec.name, descriptor])
  );
  const context = declarationContext();
  const fingerprints = new Map<string, string>();
  const bindings = buildReplToolBindings(
    descriptors.map(({ spec }) => spec.name),
    getToolExecutionSurfacePolicy(),
    new Set(byName.keys())
  ).filter((binding) => {
    const declaration = buildNestedToolReference(
      [byName.get(binding.toolName)!],
      [binding],
      context
    );
    const fingerprint = createHash('sha256')
      .update(declaration)
      .digest('hex')
      .slice(0, 16);
    if (announcedDeclarations.get(binding.toolName) === fingerprint) {
      return false;
    }
    fingerprints.set(binding.toolName, fingerprint);
    return true;
  });
  if (bindings.length === 0) {
    return null;
  }

  const entries = canonicalizeAnnouncedSet(
    [...fingerprints].map(([name, fingerprint]) => `${name}:${fingerprint}`)
  );
  return `${SYSTEM_REMINDER_START}
${formatScriptBindingsLoadedLine(entries)}
Use the loaded bindings below in subsequent Script evaluations:

${escapeUserMessageSystemTags(
  buildNestedToolReference(descriptors, bindings, context)
)}
${SYSTEM_REMINDER_END}`;
}

// A session that closes after the turn still receives background Task
// completions as further turns, unlike a running Script, which it stops.
const REPL_TASK_BACKGROUND_DELIVERY_CONTRACT = `- Background Tasks are the exception. ${BACKGROUND_TASK_YIELD_GUIDANCE}`;
const REPL_TASK_DELEGATED_CONTRACT =
  '- This delegated session exits after its turn, so it cannot receive a detached Task completion. Await tools.Task(...) in the Script foreground instead.';
const REPL_SCRIPT_COMPLETION_CONTRACT =
  "- A running Script's completion wakes you in a new turn with its result. Once no other work remains, end your turn; call WaitForScript only when your next step needs that result now, never repeatedly to wait.";
const REPL_SCRIPT_AND_TASK_COMPLETION_CONTRACT =
  "- A running Script's or background Task's completion wakes you in a new turn with its result. Once no other work remains, end your turn; do not poll, sleep, or keep this turn open just to wait, and call WaitForScript only when your next step needs that Script's result now.";
const REPL_SCRIPT_CLOSING_SESSION_CONTRACT = `- ${scriptClosingSessionGuidance()}`;
const REPL_SCRIPT_INPUT_CLOSING_SESSION_CONTRACT = `- ${scriptInputClosingSessionGuidance()}`;
// Only when ToolSearch is bound: the deferred-tools reminder names ToolSearch
// as a direct call, and nothing else says a loaded tool binds one Script later.
const REPL_TOOL_SEARCH_CONTRACT =
  '- A tool listed as deferred is not on `tools` until it is loaded: call `tools.ToolSearch` in one Script, then call the loaded tool from a later Script.';

// A session that stays open gets one line for Scripts and Tasks alike; a
// closing session gets the Script line, then the Task line that differs.
function sessionContract({
  allowTasks,
  hasToolSearch,
  sessionTags,
}: {
  allowTasks: boolean;
  hasToolSearch: boolean;
  sessionTags: SessionTag[] | undefined;
}): string {
  const toolSearchLines = hasToolSearch ? [REPL_TOOL_SEARCH_CONTRACT] : [];
  // The host decides when a session closes, so its flag outranks tags a
  // resumed session carries from an earlier host.
  if (getExecRuntimeConfig().getClosesSessionAtInputEnd()) {
    return [
      REPL_SCRIPT_INPUT_CLOSING_SESSION_CONTRACT,
      ...toolSearchLines,
      ...(allowTasks ? [REPL_TASK_BACKGROUND_DELIVERY_CONTRACT] : []),
    ].join('\n');
  }
  if (isSessionClosedAfterTurn(sessionTags)) {
    const taskContract = isDelegatedTurnExitSession(sessionTags)
      ? REPL_TASK_DELEGATED_CONTRACT
      : REPL_TASK_BACKGROUND_DELIVERY_CONTRACT;
    return [
      REPL_SCRIPT_CLOSING_SESSION_CONTRACT,
      ...toolSearchLines,
      ...(allowTasks ? [taskContract] : []),
    ].join('\n');
  }
  return [
    allowTasks
      ? REPL_SCRIPT_AND_TASK_COMPLETION_CONTRACT
      : REPL_SCRIPT_COMPLETION_CONTRACT,
    ...toolSearchLines,
  ].join('\n');
}

/**
 * Apply the effective mode without changing how direct tools are resolved.
 *
 * `resolvedTools` may be the full deferred catalog (the mid-conversation
 * tool-changes path declares every tool with `defer_loading` so the provider
 * withholds unloaded ones). Script has no provider-side deferral: whatever is
 * bound gets inlined verbatim into its description, so these declarations
 * cover only non-deferred tools and stay stable as deferred tools load;
 * `buildDeferredScriptToolReminder` declares loaded deferred tools instead.
 */
export function applyToolExecutionMode(params: {
  allDescriptors: readonly LLMToolDescriptor[];
  resolvedTools: readonly LLMToolSpec[];
}): LLMToolSpec[] {
  if (getEffectiveToolExecutionMode() === ToolExecutionMode.DirectOnly) {
    return [...params.resolvedTools];
  }

  const policy = getToolExecutionSurfacePolicy();
  const resolvedNames = new Set(params.resolvedTools.map(({ name }) => name));
  const stableResolvedNames = new Set(
    params.allDescriptors
      .filter(({ deferred, spec }) => !deferred && resolvedNames.has(spec.name))
      .map(({ spec }) => spec.name)
  );
  const stableBindings = buildReplToolBindings(
    params.allDescriptors.map(({ spec }) => spec.name),
    policy,
    stableResolvedNames
  );
  const contract = sessionContract({
    allowTasks: policy.allowSubagentsInScripts,
    hasToolSearch: stableBindings.some(
      ({ toolName }) => toolName === toolSearchCliTool.llmId
    ),
    sessionTags: getSessionService().getCurrentSessionTags?.(),
  });
  const context = declarationContext();
  return params.resolvedTools
    .filter((tool) =>
      isToolNameAvailableOnExecutionSurface({
        toolName: tool.name,
        surface: ToolExecutionSurface.Direct,
        policy,
      })
    )
    .map((tool) =>
      tool.name === scriptCliTool.llmId
        ? {
            ...tool,
            description: `${tool.description}\n\n${contract}\n\nNested tool reference:\n\n${buildNestedToolReference(
              params.allDescriptors,
              stableBindings,
              context
            )}`,
          }
        : tool
    );
}

/**
 * Names a Script evaluation binds for a turn that resolved `resolvedTools`,
 * the same set {@link getReplBindingSnapshot} hands each evaluation. Empty in
 * direct-only mode.
 */
export function getNestedToolNames(params: {
  allDescriptors: readonly LLMToolDescriptor[];
  resolvedTools: readonly LLMToolSpec[];
}): string[] {
  if (getEffectiveToolExecutionMode() === ToolExecutionMode.DirectOnly) {
    return [];
  }
  return buildReplToolBindings(
    params.allDescriptors.map(({ spec }) => spec.name),
    getToolExecutionSurfacePolicy(),
    new Set(params.resolvedTools.map(({ name }) => name))
  ).map(({ toolName }) => toolName);
}

type AdmittedPreflight = Exclude<
  Awaited<ReturnType<typeof runSingleToolPolicyPreflight>>,
  { kind: 'deny' }
>;

interface AdmitReplToolOptions {
  beginPendingUserAction?(): void;
  endPendingUserAction?(): void;
  /** Called when the user rejects this call's permission prompt. */
  onPermissionRejected?(): void;
  /** Tool use id of the Script run whose program issued this call. */
  parentToolUseId?: string;
  /** Whether the user cancelled this call before it settled. */
  isCallCancelled?(): boolean;
}

type NestedToolDecision = Pick<ToolSpanOptions, 'decisionSource' | 'blockedMs'>;

function parentToolUseIdOption(
  parentToolUseId: string | undefined
): Pick<ToolSpanOptions, 'parentToolUseId'> {
  return parentToolUseId === undefined ? {} : { parentToolUseId };
}

async function admitReplToolDeciding(
  dependencies: CliClientToolDependencies,
  call: ReplInnerToolCall,
  options: AdmitReplToolOptions,
  decision: NestedToolDecision
): Promise<{
  toolInput: Record<string, unknown>;
  preflight: AdmittedPreflight;
  admitted: AdmittedTool;
  confirmationAutonomyLevel?: CliClientToolDependencies['confirmationAutonomyLevel'];
}> {
  let toolInput = call.input;
  const context = {
    baseDependencies: dependencies,
    sessionId: dependencies.sessionId,
    toolCallId: dependencies.toolCallId,
    abortSignal: dependencies.abortSignal,
    requestPermissionFn: dependencies.requestPermissionFn,
  };
  // Admitted once; every check below, the file-mutation queue and the
  // executor act on this registration, not whichever one the name resolves
  // to later. A refused call throws here, before any hook or prompt, as the
  // policy rejection a direct call's refusal is; the program reads the same
  // refusal text either way.
  let admitted: AdmittedTool;
  try {
    admitted = await admitToolCall(call.toolName, context);
  } catch (error) {
    throw new ToolExecutionControlError(
      error instanceof Error ? error.message : String(error),
      { cause: error, toolName: call.toolName }
    );
  }
  const { tool } = admitted;

  assertInnerSpecModePolicy(dependencies, call, toolInput);
  assertInnerSandboxPolicy(dependencies, call, toolInput, tool);
  let preflight: Awaited<ReturnType<typeof runSingleToolPolicyPreflight>>;
  try {
    preflight = await runSingleToolPolicyPreflight({
      toolName: call.toolName,
      toolInput,
      tool,
      context,
    });
  } catch (error) {
    if (error instanceof ToolAbortError) {
      throw error;
    }
    // MetaError subclasses do not keep their prototype; match the name.
    if (error instanceof Error && error.name === 'HookStopError') {
      decision.decisionSource = ToolDecisionSource.Hook;
    }
    throw new ToolExecutionControlError(
      `Script policy rejected this inner tool call: ${getNameAndMessage(error)}`,
      {
        cause: error,
        toolName: call.toolName,
      }
    );
  }
  if (preflight.kind === 'deny') {
    decision.decisionSource = preflight.source ?? ToolDecisionSource.Hook;
    // Awaited inner calls surface this rejection to the model as the Script
    // failure. Fire-and-forget calls inherit the worker runtime's rejection
    // suppression, so their denials reach only the user-facing transcript;
    // the denied command still never runs.
    throw new ToolExecutionControlError(
      `Script policy rejected this inner tool call: ${preflight.reason}`,
      { toolName: call.toolName }
    );
  }
  toolInput = preflight.effectiveInput;
  assertInnerSandboxPolicy(dependencies, call, toolInput, tool);

  // A call the user approved upfront runs without another check. A hook
  // rewrite that leaves the approved call sites gets its own prompt with the
  // new input, like a direct call.
  const approvedUpfront = isCoveredByScriptApproval(
    dependencies.scriptApproval,
    call.toolName,
    toolInput
  );

  decision.decisionSource =
    preflight.kind === 'allow-bypass'
      ? ToolDecisionSource.Hook
      : approvedUpfront
        ? ToolDecisionSource.Auto
        : ToolDecisionSource.Allowlist;
  let confirmationAutonomyLevel: CliClientToolDependencies['confirmationAutonomyLevel'];
  if (preflight.kind !== 'allow-bypass' && !approvedUpfront) {
    const sessionExecutionContext = dependencies.sessionExecutionContext;
    const sessionPolicy = sessionExecutionContext && {
      autonomyLevel: sessionExecutionContext.autonomyLevel,
      isMissionMode: sessionExecutionContext.isMissionMode,
      autoApproveFileEdits: sessionExecutionContext.autoApproveFileEdits,
    };
    // Decided under the Script's current level, which an earlier "always
    // allow" may have raised since the Script itself was confirmed.
    confirmationAutonomyLevel = resolveConfirmationAutonomyLevel(sessionPolicy);
    const confirmation = await getToolConfirmationInfo(
      [
        {
          id: dependencies.toolCallId,
          name: call.toolName,
          input: toolInput,
          tool,
        },
      ],
      sessionPolicy ? { sessionPolicy } : {}
    );
    if (confirmation.toolUses.length > 0) {
      const requestPermissionFn: NonNullable<
        CliClientToolDependencies['requestPermissionFn']
      > =
        dependencies.requestPermissionFn ??
        (async () => ({
          outcome: ToolConfirmationOutcome.Cancel,
          approvedToolIds: [],
        }));
      const signal = dependencies.abortSignal;
      if (signal.aborted) {
        throw new ToolAbortError();
      }
      if (dependencies.requestPermissionFn) {
        // Hooks surface that the CLI is blocked on the user's permission
        // decision, matching the permission_prompt emit in ToolExecutor. No
        // tool input in the message (CMEK policy).
        await emitNotificationHook({
          message: `Factory CLI needs permission to execute ${confirmation.toolUses.length} tool(s)`,
          notificationType: 'permission_prompt',
          sessionId: dependencies.sessionId,
        });
      }
      let abortListener: () => void = () => undefined;
      const aborted = new Promise<never>((_, reject) => {
        abortListener = () => reject(new ToolAbortError());
        signal.addEventListener('abort', abortListener, { once: true });
      });
      let permission: Awaited<ReturnType<typeof requestPermissionFn>>;
      const confirmationStartedAtMs = Date.now();
      options.beginPendingUserAction?.();
      try {
        permission = await Promise.race([
          requestPermissionFn(confirmation, signal),
          aborted,
        ]);
      } finally {
        signal.removeEventListener('abort', abortListener);
        options.endPendingUserAction?.();
      }
      if (permission.respondedBy) {
        dependencies.onRespondedBy?.(permission.respondedBy);
      }
      if (signal.aborted) {
        throw new ToolAbortError();
      }
      decision.decisionSource =
        dependencies.requestPermissionFn &&
        !(
          permission.outcome === ToolConfirmationOutcome.Cancel &&
          sessionExecutionContext?.autoRejectPermissionRequests
        )
          ? (dependencies.requestPermissionDecisionSource ??
            ToolDecisionSource.Delegated)
          : ToolDecisionSource.Auto;
      decision.blockedMs = Date.now() - confirmationStartedAtMs;
      const approvedToolIds: string[] =
        permission.approvedToolIds ??
        (permission.outcome === ToolConfirmationOutcome.Cancel
          ? []
          : confirmation.toolUses.map((toolUse) => toolUse.toolUseId));

      if (
        permission.outcome === ToolConfirmationOutcome.ProceedAlways &&
        sessionExecutionContext
      ) {
        const sessionService = getSessionService();
        if (sessionService.getCurrentSessionId() === dependencies.sessionId) {
          sessionExecutionContext.autonomyMode =
            sessionService.getCurrentAutonomyMode();
          sessionExecutionContext.autonomyLevel =
            sessionService.getAutonomyLevel();
        }
      }

      await persistMcpConfirmationOutcome({
        outcome: permission.outcome,
        approvedToolIds,
        toolUses: confirmation.toolUses,
      });
      if (
        permission.outcome === ToolConfirmationOutcome.Cancel ||
        !approvedToolIds.includes(dependencies.toolCallId)
      ) {
        if (
          dependencies.requestPermissionFn &&
          !sessionExecutionContext?.autoRejectPermissionRequests
        ) {
          options.onPermissionRejected?.();
        }
        throw new ToolExecutionControlError(
          'Tool execution cancelled by user',
          {
            toolName: call.toolName,
          }
        );
      }
    }
  }
  return { toolInput, preflight, admitted, confirmationAutonomyLevel };
}

/**
 * Run the gates every inner call passes before it executes: Spec Mode and
 * sandbox policy, the shared preflight (input shape, blocklist, PreToolUse
 * hooks) and the user's approval. Resolves with the input the call runs
 * with, which a hook may have rewritten, and what approved it; a rejection
 * throws and records a rejected-tool span like a direct call's.
 */
async function admitReplTool(
  dependencies: CliClientToolDependencies,
  call: ReplInnerToolCall,
  options: AdmitReplToolOptions = {}
): Promise<{
  toolInput: Record<string, unknown>;
  preflight: AdmittedPreflight;
  admitted: AdmittedTool;
  confirmationAutonomyLevel?: CliClientToolDependencies['confirmationAutonomyLevel'];
  decision: NestedToolDecision;
}> {
  // Gates before the approval step are policy refusals; each later gate
  // overwrites the source as it decides.
  const decision: NestedToolDecision = {
    decisionSource: ToolDecisionSource.Policy,
  };
  try {
    const admitted = await admitReplToolDeciding(
      dependencies,
      call,
      options,
      decision
    );
    return { ...admitted, decision };
  } catch (error) {
    // Cancellations and failed permission round-trips are not decisions.
    // MetaError subclasses do not keep their prototype, so match the name as
    // ToolExecutor does.
    if (
      error instanceof Error &&
      error.name === 'ToolExecutionControlError' &&
      !dependencies.abortSignal.aborted
    ) {
      recordRejectedTool({
        sessionId: dependencies.sessionId,
        toolUseId: call.toolUseId,
        toolName: call.toolName,
        input: call.input,
        ...decision,
        ...parentToolUseIdOption(options.parentToolUseId),
      });
    }
    throw error;
  }
}

/**
 * Run an admitted nested call under the same `droid.tool_execution` span and
 * tool metrics a direct call gets, labeled with the Script surface.
 */
async function runWithToolTelemetry(
  dependencies: CliClientToolDependencies,
  spanOptions: ToolSpanOptions,
  run: () => Promise<ToolExecutionResult>
): Promise<ToolExecutionResult> {
  const { abortSignal } = dependencies;
  const toolSpan = startToolExecution(spanOptions);
  const startedAtMs = Date.now();
  const recordMetrics = (succeeded: boolean) =>
    recordToolExecutionMetrics({
      toolName: spanOptions.toolName,
      latencyMs: Date.now() - startedAtMs,
      succeeded,
      surface: ToolExecutionSurface.Script,
      autonomyMode:
        dependencies.sessionExecutionContext?.autonomyMode ??
        getSessionService().getCurrentAutonomyMode(),
      environmentType: getDroidRuntimeService().getDroidMode(),
    });
  try {
    const result = await run();
    recordMetrics(true);
    toolSpan.end({
      // `userValue` is the text a direct call would have returned.
      result:
        result.userValue ??
        (typeof result.value === 'string'
          ? result.value
          : (JSON.stringify(result.value) ?? '')),
    });
    return result;
  } catch (error) {
    // A cancelled call closes its span with no outcome and records no
    // metrics, as a direct one does.
    if (!(error instanceof ToolAbortError) && !abortSignal.aborted) {
      recordMetrics(false);
      toolSpan.end({
        errorMessage: error instanceof Error ? error.message : String(error),
        errorType: error instanceof Error ? error.name : undefined,
      });
    }
    throw error;
  } finally {
    toolSpan.end();
  }
}

type DispatchReplToolOptions = AdmitReplToolOptions & {
  onToolUpdate?(): void;
};

async function runReplToolCall(
  dependencies: CliClientToolDependencies,
  call: ReplInnerToolCall,
  options: DispatchReplToolOptions
): Promise<ReplDispatchedToolResult> {
  const {
    toolInput,
    preflight,
    admitted,
    confirmationAutonomyLevel,
    decision,
  } = await admitReplTool(dependencies, call, options);

  // Re-check with the effective input when the call actually starts: hooks may
  // rewrite it, and the session may enter Spec Mode while approval is pending
  // or while a file mutation waits behind an earlier one.
  const execute = () => {
    assertInnerSpecModePolicy(dependencies, call, toolInput);
    return executeToolForProgram({
      toolName: call.toolName,
      toolInput,
      admitted,
      context: {
        baseDependencies: dependencies,
        sessionId: dependencies.sessionId,
        toolCallId: dependencies.toolCallId,
        abortSignal: dependencies.abortSignal,
        isCallCancelled: options.isCallCancelled,
        confirmationAutonomyLevel,
        preToolUsePreflight: {
          ...preflight,
          effectiveInput: toolInput,
        },
        onToolUpdate: (update) => {
          if (!isStreamingUpdate(update)) return;
          options.onToolUpdate?.();
          agentEventBus.emit(AgentEvent.ToolStreamingUpdate, {
            id: dependencies.toolCallId,
            name: call.toolName,
            update: {
              ...update,
              timestamp: update.timestamp ?? Date.now(),
            },
            sessionId: dependencies.sessionId,
          });
        },
      },
      ...SCRIPT_RESULT_VALIDATION_OPTIONS,
    });
  };
  // The span opens when the call starts running, after any wait behind an
  // earlier file mutation, as a direct call's opens after its batch admits it.
  const executeWithTelemetry = () =>
    runWithToolTelemetry(
      dependencies,
      {
        sessionId: dependencies.sessionId,
        toolUseId: call.toolUseId,
        toolName: call.toolName,
        input: toolInput,
        ...decision,
        ...parentToolUseIdOption(options.parentToolUseId),
      },
      execute
    );
  const { value, userValue, llmReminders } = await serializeIfFileMutation(
    dependencies.sessionId,
    admitted.tool,
    executeWithTelemetry
  );

  return {
    isError: false,
    content: value,
    ...(userValue === undefined ? {} : { userContent: userValue }),
    ...(llmReminders === undefined ? {} : { llmReminders }),
  };
}

/** Dispatch one inner call through the canonical tool pipeline. */
export async function dispatchReplTool(
  dependencies: CliClientToolDependencies,
  call: ReplInnerToolCall,
  options: DispatchReplToolOptions = {}
): Promise<ReplDispatchedToolResult> {
  // The Script's abort signal outlives each of its calls, so only an abort
  // before this call settles cancels it.
  const signal = dependencies.abortSignal;
  let cancelled = signal.aborted;
  const onAbort = () => {
    cancelled = true;
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await runReplToolCall(dependencies, call, {
      ...options,
      isCallCancelled: () => cancelled,
    });
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
