import { createHash } from 'crypto';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  scriptCliTool,
  taskCliTool,
} from '@factory/droid-core/tools/definitions';
import { isDroidCommandTool } from '@factory/droid-core/tools/definitions/cli';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import { parseRiskLevel, scriptPathKey } from '@factory/droid-core/tools/utils';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
  ToolConfirmationOutcome,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  RiskLevel,
  TOOL_LLM_ID_EXECUTE,
} from '@factory/droid-sdk-core/protocol/tools';
import { getNameAndMessage, logInfo } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';

import { resolveConfirmationSessionPolicy } from '@/agent/autonomy';
import { ToolOutcomeKind } from '@/agent/enums';
import {
  getToolConfirmationInfo,
  persistMcpConfirmationOutcome,
} from '@/agent/tool-confirmation';
import { repairToolInput } from '@/agent/toolInputValidation';
import { postToolUseResponse } from '@/agent/toolOutcome';
import {
  admitToolCall,
  denyInvalidToolInput,
  executeToolForProgram,
  getToolSandboxViolations,
  isToolAllowedInSpecMode,
  runPostToolUseHooks,
  runSingleToolPolicyPreflight,
} from '@/agent/tools';
import type {
  AdmittedTool,
  CatalogToolDescriptor,
  ProgramToolResult,
  ToolOutcome,
} from '@/agent/types';
import { SPEC_MODE_FULL_ERROR } from '@/constants/constants';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { HookStopError, ToolExecutionControlError } from '@/hooks/errors';
import {
  FILE_MOD_TOOL_IDS,
  serializeIfFileMutation,
} from '@/hooks/segmentToolUsesByConcurrency';
import { isFusionActive } from '@/models/fusion';
import { isFusionHelperContext } from '@/models/fusionSidekick';
import { bindableDescriptors, buildReplToolBindings } from '@/repl/bindings';
import {
  REPL_SCRIPT_AND_TASK_COMPLETION_CONTRACT,
  REPL_SCRIPT_COMPLETION_CONTRACT,
  REPL_TASK_BACKGROUND_DELIVERY_CONTRACT,
  REPL_TASK_DELEGATED_CONTRACT,
} from '@/repl/constants';
import { UpfrontStandingKind } from '@/repl/enums';
import { buildNestedToolReference } from '@/repl/nestedToolDeclarations';
import { encodePayload } from '@/repl/protocol/frame';
import type { ReplDispatchedToolResult } from '@/repl/protocol/types';
import {
  fileMutationTargets,
  findApprovedScriptCallSite,
  upfrontApprovalStands,
} from '@/repl/scriptPermissions';
import {
  scriptClosingSessionGuidance,
  scriptInputClosingSessionGuidance,
} from '@/repl/ScriptRunPolicy';
import {
  getEffectiveToolExecutionMode,
  getToolExecutionSurfacePolicy,
} from '@/repl/settings';
import type {
  ApprovedScriptCallSite,
  NestedDeclarationContext,
  ScriptToolCall,
} from '@/repl/types';
import {
  requestToolSandboxAccess,
  untilAborted,
  withSandboxPromptLock,
} from '@/sandbox/sandboxGuard';
import { PromptCancelledError } from '@/services/askUser/errors';
import { formatScriptBindingsLoadedLine } from '@/services/deferredTools/reconstructLoadedTools';
import {
  shouldAutoRejectPermissionRequest,
  shouldAutoRejectPermissionRequestFor,
} from '@/services/delegatedSession/detection';
import { buildDelegatedDenialMessage } from '@/services/delegatedSession/permissionGate';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { emitNotificationHook } from '@/services/hook-utils';
import {
  getDecompSessionTypeFromTags,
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
import { innerPolicyRejection } from '@/utils/error-messages';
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
  pushIsMedium: getFlag(FactoryFeatureFlags.ExecutePushMediumRisk),
  fusionActive: isFusionActive(getSessionService()),
  fusionHelper: isFusionHelperContext(getSessionService()),
});

function isStreamingUpdate(update: unknown): update is ToolStreamingUpdate {
  return (
    typeof update === 'object' &&
    update !== null &&
    'type' in update &&
    typeof (update as { type?: unknown }).type === 'string'
  );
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
  if (!sessionService.isCurrentSession(dependencies.sessionId)) {
    return context?.isSpecMode ?? false;
  }
  const isSpecMode = sessionService.isSpecMode();
  if (context) context.isSpecMode = isSpecMode;
  return isSpecMode;
}

type NestedToolDecision = Pick<ToolSpanOptions, 'decisionSource' | 'blockedMs'>;

function assertInnerSpecModePolicy(
  dependencies: CliClientToolDependencies,
  call: ScriptToolCall,
  toolInput: Record<string, unknown>,
  decision: NestedToolDecision
): void {
  if (
    !isToolAllowedInSpecMode(call.toolName, toolInput, {
      isSpecMode: isScriptSessionInSpecMode(dependencies),
      workingDirectory: dependencies.workingDirectoryFullPath,
    })
  ) {
    // Policy even when a prompt or hook allowed the call before the session
    // entered Spec Mode.
    decision.decisionSource = ToolDecisionSource.Policy;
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
 * `announcedDeclarations` and the reminder's own record are keyed by Script
 * path, which is what a declaration is written against.
 */
export function buildDeferredScriptToolReminder(
  descriptors: readonly CatalogToolDescriptor[],
  loaded: ReadonlySet<string>,
  announcedDeclarations: ReadonlyMap<string, string>
): string | null {
  if (getEffectiveToolExecutionMode() !== ToolExecutionMode.ScriptOnly) {
    return null;
  }

  const context = declarationContext();
  const fingerprints = new Map<string, string>();
  const bound = bindableDescriptors(
    descriptors,
    getToolExecutionSurfacePolicy(),
    ({ deferred, selector }) => deferred === true && loaded.has(selector)
  ).filter((entry) => {
    const path = scriptPathKey(entry[1].path);
    const declaration = buildNestedToolReference([entry], context);
    const fingerprint = createHash('sha256')
      .update(declaration)
      .digest('hex')
      .slice(0, 16);
    if (announcedDeclarations.get(path) === fingerprint) {
      return false;
    }
    fingerprints.set(path, fingerprint);
    return true;
  });
  if (bound.length === 0) {
    return null;
  }

  const entries = canonicalizeAnnouncedSet(
    [...fingerprints].map(([path, fingerprint]) => `${path}:${fingerprint}`)
  );
  return `${SYSTEM_REMINDER_START}
${formatScriptBindingsLoadedLine(entries)}
Use the loaded bindings below in subsequent Script evaluations:

${escapeUserMessageSystemTags(buildNestedToolReference(bound, context))}
${SYSTEM_REMINDER_END}`;
}

const REPL_SCRIPT_CLOSING_SESSION_CONTRACT = `- ${scriptClosingSessionGuidance()}`;
const REPL_SCRIPT_INPUT_CLOSING_SESSION_CONTRACT = `- ${scriptInputClosingSessionGuidance()}`;

// A session that stays open gets one line for Scripts and Tasks alike; a
// closing session gets the Script line, then the Task line that differs.
function sessionContract({
  allowTasks,
  sessionTags,
}: {
  allowTasks: boolean;
  sessionTags: SessionTag[] | undefined;
}): string {
  // The host decides when a session closes, so its flag outranks tags a
  // resumed session carries from an earlier host.
  if (getExecRuntimeConfig().getClosesSessionAtInputEnd()) {
    return [
      REPL_SCRIPT_INPUT_CLOSING_SESSION_CONTRACT,
      ...(allowTasks ? [REPL_TASK_BACKGROUND_DELIVERY_CONTRACT] : []),
    ].join('\n');
  }
  if (isSessionClosedAfterTurn(sessionTags)) {
    const taskContract = isDelegatedTurnExitSession(sessionTags)
      ? REPL_TASK_DELEGATED_CONTRACT
      : REPL_TASK_BACKGROUND_DELIVERY_CONTRACT;
    return [
      REPL_SCRIPT_CLOSING_SESSION_CONTRACT,
      ...(allowTasks ? [taskContract] : []),
    ].join('\n');
  }
  return allowTasks
    ? REPL_SCRIPT_AND_TASK_COMPLETION_CONTRACT
    : REPL_SCRIPT_COMPLETION_CONTRACT;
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
  const stableBound = bindableDescriptors(
    params.allDescriptors,
    policy,
    ({ deferred, spec }) => !deferred && resolvedNames.has(spec.name)
  );
  const contract = sessionContract({
    allowTasks:
      policy.allowSubagentsInScripts &&
      stableBound.some(([, { toolName }]) => toolName === taskCliTool.llmId),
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
              stableBound,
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
  const resolvedNames = new Set(params.resolvedTools.map(({ name }) => name));
  return buildReplToolBindings(
    params.allDescriptors,
    getToolExecutionSurfacePolicy(),
    ({ spec }) => resolvedNames.has(spec.name)
  ).map(({ toolName }) => toolName);
}

type AdmittedPreflight = Exclude<
  Awaited<ReturnType<typeof runSingleToolPolicyPreflight>>,
  { kind: 'deny' }
>;

interface AdmitReplToolOptions {
  beginPendingUserAction?(): void;
  endPendingUserAction?(): void;
  /** Called when a prompt this call opened ends without approval or an answer: rejected, cancelled, or withdrawn by the host. */
  onUserDeclined?(): void;
  /** Tool use id of the Script run whose program issued this call. */
  parentToolUseId?: string;
  /** Whether the user cancelled this call before it settled. */
  isCallCancelled?(): boolean;
}

function parentToolUseIdOption(
  parentToolUseId: string | undefined
): Pick<ToolSpanOptions, 'parentToolUseId'> {
  return parentToolUseId === undefined ? {} : { parentToolUseId };
}

/**
 * One call's place in its Script run's write order: the barriers of the
 * writes to its files admitted before it, and its own barrier, which later
 * writes to those files wait on. Settled once the call is over, whatever its
 * outcome, and only after its predecessors, so a waiter cancelled while they
 * run never lets a third call overtake them.
 */
interface ScriptWrite {
  predecessors: Promise<void>[];
  barrier: Promise<void>;
  settle(): void;
}

function createScriptWrite(): ScriptWrite {
  const predecessors: Promise<void>[] = [];
  let resolve!: () => void;
  const barrier = new Promise<void>((settle) => {
    resolve = settle;
  });
  return {
    predecessors,
    barrier,
    settle: () => {
      void Promise.allSettled(predecessors).then(resolve);
    },
  };
}

/**
 * Whether the Script's session cancels permission prompts instead of
 * forwarding them: by the Script's snapshot of the session, or by the live
 * session while it is loaded.
 */
function shouldAutoRejectScriptPermissionRequest(
  dependencies: CliClientToolDependencies
): boolean {
  const context = dependencies.sessionExecutionContext;
  if (context) {
    const tags = context.sessionTags ?? [];
    const snapshotAutoRejects = shouldAutoRejectPermissionRequestFor({
      autoRejectPermissionRequests: context.autoRejectPermissionRequests,
      decompSessionType: getDecompSessionTypeFromTags(tags),
      tags,
    });
    if (
      snapshotAutoRejects ||
      !getSessionService().isCurrentSession(dependencies.sessionId)
    ) {
      return snapshotAutoRejects;
    }
  }
  return shouldAutoRejectPermissionRequest();
}

/**
 * Ask the user about the call's sandbox violations when it runs, as a direct
 * call asks before it runs. Resolves with the read paths approved for this
 * call only, and with the approval when someone answered a prompt. A user's
 * denial ends the foreground turn like a rejected permission prompt; a denial
 * nobody could approve only fails the call.
 */
async function requestInnerSandboxAccess(
  dependencies: CliClientToolDependencies,
  call: ScriptToolCall,
  toolInput: Record<string, unknown>,
  tool: FactoryTool,
  options: AdmitReplToolOptions,
  decision: NestedToolDecision
): Promise<{
  scopedReadPaths: string[];
  approval?: NestedToolDecision;
  approvedBy?: CliClientToolDependencies['approvedBy'];
}> {
  const getViolations = () =>
    getToolSandboxViolations({
      toolName: call.toolName,
      toolInput,
      tool,
      cwd: dependencies.workingDirectoryFullPath,
    });
  if (getViolations().length === 0) return { scopedReadPaths: [] };

  const signal = dependencies.abortSignal;
  if (signal.aborted) {
    throw new ToolAbortError();
  }
  const startedAtMs = Date.now();
  type SandboxAccess = Awaited<ReturnType<typeof requestToolSandboxAccess>>;
  let access: SandboxAccess;
  let prompted = false;
  options.beginPendingUserAction?.();
  try {
    access = await withSandboxPromptLock(async (): Promise<SandboxAccess> => {
      const violations = getViolations();
      if (violations.length === 0) {
        return { allowed: true, scopedReadPaths: [] };
      }
      prompted = true;
      return await requestToolSandboxAccess({
        toolUseId: dependencies.toolCallId,
        toolName: call.toolName,
        toolInput,
        violations,
        requestPermissionFn: dependencies.requestPermissionFn,
        abortSignal: signal,
      });
    }, signal);
  } finally {
    options.endPendingUserAction?.();
  }
  if (access.respondedBy) {
    dependencies.onRespondedBy?.(access.respondedBy);
  }
  if (signal.aborted) {
    throw new ToolAbortError();
  }
  if (access.allowed) {
    // Only an answered prompt allows a violation, so an approval after a
    // prompt came from whoever answers this Script's permission requests.
    return {
      scopedReadPaths: access.scopedReadPaths,
      approval: prompted
        ? {
            decisionSource:
              dependencies.requestPermissionDecisionSource ??
              ToolDecisionSource.Delegated,
            blockedMs: Date.now() - startedAtMs,
          }
        : undefined,
      approvedBy: access.respondedBy,
    };
  }
  if (access.permissionRequestDenied) {
    const autoRejected = shouldAutoRejectScriptPermissionRequest(dependencies);
    decision.decisionSource = autoRejected
      ? ToolDecisionSource.Auto
      : (dependencies.requestPermissionDecisionSource ??
        ToolDecisionSource.Delegated);
    decision.blockedMs = Date.now() - startedAtMs;
    if (!autoRejected) {
      options.onUserDeclined?.();
    }
  }
  // The rejection text is all the program sees; a cause never reaches it.
  throw new ToolExecutionControlError(
    `${access.message}. Work within the sandbox, or tell the user what access the task needs.`,
    { toolName: call.toolName }
  );
}

/** What let a nested call run, as the executor needs to know it. */
interface ReplToolApproval {
  confirmationAutonomyLevel?: CliClientToolDependencies['confirmationAutonomyLevel'];
  approvedConfirmation?: CliClientToolDependencies['approvedConfirmation'];
  /** Who answered this call's own prompt to let it run, when someone did. */
  approvedBy?: CliClientToolDependencies['approvedBy'];
}

/** A call's standing against its run's upfront approval, with the approved call the program wrote it as. */
type UpfrontStanding =
  | { kind: UpfrontStandingKind.None }
  | {
      kind:
        | UpfrontStandingKind.Standing
        | UpfrontStandingKind.Voided
        | UpfrontStandingKind.Rewritten;
      site: ApprovedScriptCallSite;
    };

/** An admitted nested call: what its gates settled, before anything decided it may run. */
interface AdmittedReplTool {
  toolInput: Record<string, unknown>;
  preflight: AdmittedPreflight;
  admitted: AdmittedTool;
  sandboxScopedReadPaths: string[];
  /** The call's standing against its run's upfront approval. */
  upfront: UpfrontStanding;
  /** What decided the call so far, which the approval step completes. */
  decision: NestedToolDecision;
  /** The sandbox prompt the user answered for this call, when one asked. */
  sandboxApproval?: NestedToolDecision;
  /** Who answered that sandbox prompt, when someone did. */
  sandboxApprovedBy?: CliClientToolDependencies['approvedBy'];
}

/**
 * Decide whether the call runs under a hook's allow, its run's upfront
 * approval, the session policy, or its own prompt, asking the user when none
 * of those allows it. The upfront approval stands only while the live policy
 * lets it ({@link upfrontApprovalStands}). A rejection, or a confirmation
 * that cannot be built, throws.
 */
async function approveReplTool(
  dependencies: CliClientToolDependencies,
  call: ScriptToolCall,
  options: AdmitReplToolOptions,
  admission: AdmittedReplTool
): Promise<ReplToolApproval> {
  const { admitted, toolInput, preflight, upfront, decision, sandboxApproval } =
    admission;
  // The session may have entered Spec Mode while a write waited in the
  // file-mutation queue: refused as admission refuses it, before anything
  // decides the call or asks about it.
  assertInnerSpecModePolicy(dependencies, call, toolInput, decision);
  // What a call no prompt asks about runs bound to.
  const bound =
    upfront.kind === UpfrontStandingKind.None
      ? undefined
      : upfront.site.confirmation;
  // A sandbox prompt the user answered is the human decision for a call no
  // confirmation prompt asks about.
  const unprompted = (
    source: ToolDecisionSource,
    approval: ReplToolApproval
  ): ReplToolApproval => {
    decision.decisionSource = sandboxApproval?.decisionSource ?? source;
    if (sandboxApproval) decision.blockedMs = sandboxApproval.blockedMs;
    return approval;
  };
  if (preflight.kind === 'allow-bypass') {
    return unprompted(preflight.source ?? ToolDecisionSource.Hook, {
      approvedConfirmation: bound,
    });
  }
  const signal = dependencies.abortSignal;
  const sessionExecutionContext = dependencies.sessionExecutionContext;
  const sessionPolicy = sessionExecutionContext && {
    autonomyLevel: sessionExecutionContext.autonomyLevel,
    autoApproveFileEdits: sessionExecutionContext.autoApproveFileEdits,
  };
  // Decided under the Script's current level, which an earlier "always
  // allow" may have raised since the Script itself was confirmed.
  const confirmationAutonomyLevel =
    resolveConfirmationSessionPolicy(sessionPolicy).autonomyLevel;
  const confirmation = await getToolConfirmationInfo(
    [
      {
        id: dependencies.toolCallId,
        name: call.toolName,
        input: toolInput,
        tool: admitted.tool,
        mcpInvocation: admitted.mcpInvocation,
      },
    ],
    {
      ...(sessionPolicy ? { sessionPolicy } : {}),
      abortSignal: signal,
      sessionId: dependencies.sessionId,
    }
  );
  const callConfirmation = confirmation.toolUses[0];
  const covered =
    upfront.kind === UpfrontStandingKind.Standing &&
    (callConfirmation === undefined ||
      (await upfrontApprovalStands(
        upfront.site,
        { toolName: call.toolName, input: toolInput },
        callConfirmation
      )));
  if (covered) {
    return unprompted(ToolDecisionSource.Auto, { approvedConfirmation: bound });
  }
  if (!callConfirmation) {
    // A call its upfront approval no longer covers, and that the session's
    // policy needs no approval for now, runs as the same direct call would.
    return unprompted(ToolDecisionSource.Allowlist, {
      confirmationAutonomyLevel,
      approvedConfirmation:
        upfront.kind === UpfrontStandingKind.Voided ? undefined : bound,
    });
  }

  const requestPermissionFn: NonNullable<
    CliClientToolDependencies['requestPermissionFn']
  > =
    dependencies.requestPermissionFn ??
    (async () => ({
      outcome: ToolConfirmationOutcome.Cancel,
      approvedToolIds: [],
    }));
  if (signal.aborted) {
    throw new ToolAbortError();
  }
  if (dependencies.requestPermissionFn) {
    // Hooks surface that the CLI is blocked on the user's permission
    // decision. No tool input in the message (CMEK policy). Stop ends the
    // hook as it ends the prompt the hook announces; a file edit holds the
    // session's file-edit queue meanwhile.
    await emitNotificationHook({
      message: `Factory CLI needs permission to execute ${confirmation.toolUses.length} tool(s)`,
      notificationType: 'permission_prompt',
      sessionId: dependencies.sessionId,
      abortSignal: signal,
    });
  }
  let permission: Awaited<ReturnType<typeof requestPermissionFn>>;
  const confirmationStartedAtMs = Date.now();
  options.beginPendingUserAction?.();
  try {
    permission = await untilAborted(
      requestPermissionFn(confirmation, signal),
      signal
    );
  } finally {
    options.endPendingUserAction?.();
  }
  if (permission.respondedBy) {
    dependencies.onRespondedBy?.(permission.respondedBy);
  }
  if (signal.aborted) {
    throw new ToolAbortError();
  }
  const sessionAutoRejects =
    shouldAutoRejectScriptPermissionRequest(dependencies);
  decision.decisionSource =
    dependencies.requestPermissionFn &&
    !(
      permission.outcome === ToolConfirmationOutcome.Cancel &&
      sessionAutoRejects
    )
      ? (dependencies.requestPermissionDecisionSource ??
        ToolDecisionSource.Delegated)
      : ToolDecisionSource.Auto;
  decision.blockedMs =
    (sandboxApproval?.blockedMs ?? 0) + Date.now() - confirmationStartedAtMs;
  const approvedToolIds: string[] =
    permission.approvedToolIds ??
    (permission.outcome === ToolConfirmationOutcome.Cancel
      ? []
      : confirmation.toolUses.map((toolUse) => toolUse.toolUseId));

  if (
    permission.outcome === ToolConfirmationOutcome.ProceedAlways &&
    sessionExecutionContext &&
    getSessionService().isCurrentSession(dependencies.sessionId)
  ) {
    const sessionService = getSessionService();
    sessionExecutionContext.autonomyMode =
      sessionService.getSessionAutonomyMode();
    sessionExecutionContext.autonomyLevel =
      sessionService.getSessionAutonomyLevel();
    sessionExecutionContext.requestedAutonomyLevel =
      sessionService.getRequestedAutonomyLevel();
    sessionExecutionContext.autoApproveFileEdits =
      sessionService.shouldAutoApproveFileEdits();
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
    if (dependencies.requestPermissionFn && !sessionAutoRejects) {
      options.onUserDeclined?.();
    }
    throw new ToolExecutionControlError(
      sessionAutoRejects
        ? buildDelegatedDenialMessage({
            autonomyLevel: confirmationAutonomyLevel,
            toolUse: { name: call.toolName, input: toolInput },
          })
        : 'Tool execution cancelled by user',
      {
        toolName: call.toolName,
      }
    );
  }
  return {
    confirmationAutonomyLevel,
    approvedConfirmation: callConfirmation.details,
    ...(permission.respondedBy ? { approvedBy: permission.respondedBy } : {}),
  };
}

function programCallContext(dependencies: CliClientToolDependencies) {
  return {
    baseDependencies: dependencies,
    sessionId: dependencies.sessionId,
    toolCallId: dependencies.toolCallId,
    abortSignal: dependencies.abortSignal,
    requestPermissionFn: dependencies.requestPermissionFn,
  };
}

/**
 * Admit the call once; every later check, the file-mutation queue and the
 * executor act on this registration, not whichever one the name resolves to
 * later. A refused call throws here, before any hook or prompt, as the policy
 * rejection a direct call's refusal is; the program reads the same refusal
 * text either way.
 */
async function admitProgramCall(
  dependencies: CliClientToolDependencies,
  call: ScriptToolCall
): Promise<AdmittedTool> {
  try {
    return await admitToolCall(
      call.toolName,
      programCallContext(dependencies),
      call
    );
  } catch (error) {
    throw new ToolExecutionControlError(
      error instanceof Error ? error.message : String(error),
      { cause: error, toolName: call.toolName }
    );
  }
}

async function admitReplToolDeciding(
  dependencies: CliClientToolDependencies,
  call: ScriptToolCall,
  options: AdmitReplToolOptions,
  decision: NestedToolDecision,
  write: ScriptWrite,
  admitted: AdmittedTool
): Promise<AdmittedReplTool> {
  const context = programCallContext(dependencies);
  const { tool } = admitted;
  const repairedInput = repairToolInput(call.input, tool);
  if (repairedInput !== call.input) {
    logInfo('[Script] Nested tool input repaired before validation', {
      toolCallId: call.toolUseId,
      toolName: call.toolName,
    });
  }
  let toolInput = repairedInput;

  assertInnerSpecModePolicy(dependencies, call, toolInput, decision);
  // The preflight denies a malformed input, so never prompt for its access.
  const {
    scopedReadPaths: sandboxScopedReadPaths,
    approval: sandboxApproval,
    approvedBy: sandboxApprovedBy,
  } = denyInvalidToolInput(call.toolName, toolInput, tool)
    ? { scopedReadPaths: [], approval: undefined, approvedBy: undefined }
    : await requestInnerSandboxAccess(
        dependencies,
        call,
        toolInput,
        tool,
        options,
        decision
      );
  let preflight: Awaited<ReturnType<typeof runSingleToolPolicyPreflight>>;
  try {
    preflight = await runSingleToolPolicyPreflight({
      toolName: call.toolName,
      toolInput,
      tool,
      surface: ToolExecutionSurface.Script,
      context,
    });
  } catch (error) {
    if (error instanceof ToolAbortError) {
      throw error;
    }
    if (error instanceof HookStopError) {
      decision.decisionSource = ToolDecisionSource.Hook;
    }
    // The model reads the error's name; the row shows only its own message.
    throw new ToolExecutionControlError(
      innerPolicyRejection(getNameAndMessage(error)),
      {
        cause: error,
        toolName: call.toolName,
      },
      innerPolicyRejection(
        error instanceof Error ? error.message : String(error)
      )
    );
  }
  if (preflight.kind === 'deny') {
    decision.decisionSource = preflight.source ?? ToolDecisionSource.Hook;
    // Awaited inner calls surface this rejection to the model as the Script
    // failure. Fire-and-forget calls inherit the worker runtime's rejection
    // suppression, so their denials reach only the user-facing transcript;
    // the denied command still never runs.
    throw new ToolExecutionControlError(
      innerPolicyRejection(preflight.reason),
      { toolName: call.toolName }
    );
  }
  // A hook rewrite was already sandbox-checked, and prompted for, inside
  // the preflight; checking again here would ask about the same access twice.
  toolInput = preflight.effectiveInput;

  // The upfront approval belongs to the call the program wrote, its input
  // repaired: the Script prompt showed its preview for that input. MCP
  // coverage additionally requires the same current definition and
  // connection used for the upfront prompt.
  const site = findApprovedScriptCallSite(
    dependencies.scriptApproval,
    call.toolName,
    repairedInput,
    admitted.mcpInvocation
  );
  const matchesInput =
    site !== undefined &&
    findApprovedScriptCallSite(
      dependencies.scriptApproval,
      call.toolName,
      toolInput,
      admitted.mcpInvocation
    ) === site;

  // Reserved in one step once the call's files are resolved, so calls
  // admitted together cannot both claim the first write to a file. An
  // upfront preview was computed against the files as the run found them,
  // so once an earlier call in the run has written one of this call's files
  // it no longer covers the call it showed.
  const { scriptWrites } = dependencies;
  if (scriptWrites && FILE_MOD_TOOL_IDS.has(tool.id)) {
    for (const key of await fileMutationTargets(tool.id, toolInput)) {
      const previous = scriptWrites.get(key);
      if (previous) write.predecessors.push(previous);
      scriptWrites.set(key, write.barrier);
    }
  }
  const voided = write.predecessors.length > 0;
  const upfront: UpfrontStanding =
    site === undefined
      ? { kind: UpfrontStandingKind.None }
      : {
          kind: !matchesInput
            ? UpfrontStandingKind.Rewritten
            : voided
              ? UpfrontStandingKind.Voided
              : UpfrontStandingKind.Standing,
          site,
        };
  if (voided) {
    // The preview built when the call starts must show the earlier writes,
    // and they settle whether or not they succeed; only this call's own
    // cancellation ends the wait early. Waited here, before the call joins
    // the session's file-mutation queue: an earlier write still waiting on
    // its own predecessors joins that queue later, behind this call.
    await untilAborted(
      Promise.allSettled(write.predecessors),
      dependencies.abortSignal
    );
  }
  return {
    toolInput,
    preflight,
    admitted,
    sandboxScopedReadPaths,
    upfront,
    decision,
    ...(sandboxApproval ? { sandboxApproval } : {}),
    ...(sandboxApprovedBy ? { sandboxApprovedBy } : {}),
  };
}

/**
 * Record a rejected-tool span, with the input the gate refused, for a gate
 * that refuses the call, as a direct call's refusal records one.
 */
async function recordingRejection<T>(
  dependencies: CliClientToolDependencies,
  call: ScriptToolCall,
  input: Record<string, unknown>,
  options: AdmitReplToolOptions,
  decision: NestedToolDecision,
  tool: FactoryTool | undefined,
  decide: () => Promise<T>
): Promise<T> {
  try {
    return await decide();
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
        tool,
        input,
        ...decision,
        ...parentToolUseIdOption(options.parentToolUseId),
      });
    }
    throw error;
  }
}

/**
 * Run the gates every inner call passes when the program issues it: Spec
 * Mode and sandbox policy, and the shared preflight (input shape, blocklist,
 * PreToolUse hooks). Resolves with the input the call runs with, which a
 * hook may have rewritten; the user's approval is decided when the call
 * starts ({@link approveReplTool}). A rejection throws and records a
 * rejected-tool span like a direct call's.
 */
async function admitReplTool(
  dependencies: CliClientToolDependencies,
  call: ScriptToolCall,
  options: AdmitReplToolOptions,
  write: ScriptWrite
): Promise<AdmittedReplTool> {
  // Gates before the approval step are policy refusals; each later gate
  // overwrites the source as it decides.
  const decision: NestedToolDecision = {
    decisionSource: ToolDecisionSource.Policy,
  };
  const admitted = await recordingRejection(
    dependencies,
    call,
    call.input,
    options,
    decision,
    undefined,
    () => admitProgramCall(dependencies, call)
  );
  return await recordingRejection(
    dependencies,
    call,
    call.input,
    options,
    decision,
    admitted.tool,
    () =>
      admitReplToolDeciding(
        dependencies,
        call,
        options,
        decision,
        write,
        admitted
      )
  );
}

/**
 * Run an admitted nested call under the same `droid.tool_execution` span and
 * tool metrics a direct call gets, labeled with the Script surface.
 */
async function runWithToolTelemetry(
  dependencies: CliClientToolDependencies,
  spanOptions: ToolSpanOptions,
  run: () => Promise<ProgramToolResult>
): Promise<ProgramToolResult> {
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
    // The span records what a direct call's would: the text the model reads.
    toolSpan.end({ result: result.direct.modelText ?? result.direct.content });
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
  resolvePostToolUseWhole?(
    result: ProgramToolResult,
    toolInput: Record<string, unknown>
  ): Promise<string | undefined>;
  /**
   * The lifetime of this call's PostToolUse hooks when it is not the call's
   * own: a detached Task runs on a signal an interrupt leaves alone, while
   * the hooks of its launch end with the foreground run.
   */
  postToolUseAbortSignal?: AbortSignal;
};

// Effects a retry repeats without harm: reading files and fetching.
const READ_EFFECTS: ReadonlySet<SandboxSideEffect> = new Set([
  SandboxSideEffect.FilesystemRead,
  SandboxSideEffect.Network,
]);

/**
 * Whether the tool itself declares that it only reads: a droid command tool
 * through its command's `readOnly`, the declaration that also admits it to
 * read-only sessions; a connector tool through its catalog entry's
 * `readOnly`; an MCP tool through the `readOnlyHint` its server listed it
 * with. The connector and MCP declarations are the ones the confirmation path
 * grades, read without the autonomy overrides it then applies, which express
 * trust rather than effect. All three come from the registration the call was
 * admitted under ({@link AdmittedTool}), so a catalog reconciled while the
 * call is admitted, waits or runs cannot reclassify it, and no server lookup
 * can hold the call behind another server's catalog refresh.
 */
function declaresReadOnly({ tool, connector }: AdmittedTool): boolean {
  if (isDroidCommandTool(tool)) return tool.droidCommand.readOnly === true;
  if (connector) return connector.readOnly === true;
  return tool.mcpIdentity?.readOnlyHint === true;
}

/**
 * Whether the call that ran may have changed something. Sandbox capability
 * is not intent: Execute declares Process, yet `pwd` changes nothing. An
 * Execute is judged by the risk level the model declared for the command
 * that ran (a hook rewrite drops the stale label, so the rewritten command
 * counts); any other tool is a read when every effect it declares is one a
 * retry repeats without harm and it runs unconfirmed, or when it declares
 * itself read-only ({@link declaresReadOnly}): connector and MCP tools all
 * declare [ExternalService] and confirmation, and a droid command that calls
 * the backend declares [ExternalService] whether it reads or writes, so only
 * that declaration separates `linear__get_issue` from `linear__create_issue`
 * and makes `computer_list` a read. Two known inaccuracies are accepted:
 * ListAutomations and ReadAutomation ([ExternalService], unconfirmed, the
 * same shape as SlackPostMessage, and built-ins declare no read-only flag)
 * are counted, and GenerateImage ([Network], unconfirmed) is not, although
 * it saves into the CLI-managed image store, where a repeat only adds
 * another image.
 */
function mayHaveMutated(
  call: ScriptToolCall,
  admitted: AdmittedTool,
  toolInput: Record<string, unknown>
): boolean {
  if (call.toolName === TOOL_LLM_ID_EXECUTE) {
    return parseRiskLevel(toolInput.riskLevel) !== RiskLevel.LOW;
  }
  const { tool } = admitted;
  const declaresWrite =
    tool.requiresConfirmation ||
    tool.sideEffects.some((effect) => !READ_EFFECTS.has(effect));
  return declaresWrite && !declaresReadOnly(admitted);
}

async function runAdmittedReplToolCall(
  dependencies: CliClientToolDependencies,
  call: ScriptToolCall,
  options: DispatchReplToolOptions,
  write: ScriptWrite
): Promise<ReplDispatchedToolResult> {
  const admission = await admitReplTool(dependencies, call, options, write);
  const { toolInput, preflight, admitted, sandboxScopedReadPaths, decision } =
    admission;

  let completedOutcome: ToolOutcome | undefined;
  const execute = (approval: ReplToolApproval) => {
    // The confirmation prompt, when it asked, is the later decision.
    const approvedBy = approval.approvedBy ?? admission.sandboxApprovedBy;
    return executeToolForProgram({
      toolName: call.toolName,
      toolInput,
      admitted,
      onCompletedOutcome: (outcome) => {
        completedOutcome = outcome;
      },
      context: {
        baseDependencies: dependencies,
        sessionId: dependencies.sessionId,
        toolCallId: dependencies.toolCallId,
        abortSignal: dependencies.abortSignal,
        isCallCancelled: options.isCallCancelled,
        confirmationAutonomyLevel: approval.confirmationAutonomyLevel,
        approvedConfirmation: approval.approvedConfirmation,
        // Unset leaves the call with whoever approved the Script itself.
        ...(approvedBy ? { confirmationRespondedBy: approvedBy } : {}),
        ...(sandboxScopedReadPaths.length > 0
          ? { sandboxScopedReadPaths }
          : {}),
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
    });
  };
  // Decided once, when the call starts: after any wait behind an earlier
  // file mutation, so a managed cap lowered or an ask policy widened while
  // the call waited reaches it, and it asks with its real input. A stop and
  // Spec Mode are read after the decision's last await, so a prompt answered
  // or a server resolved meanwhile cannot carry a call past either, and a
  // refusal there is recorded as policy. The span opens once the call is
  // decided, as a direct call's opens after its confirmation.
  const run = async () => {
    const approval = await recordingRejection(
      dependencies,
      call,
      toolInput,
      options,
      decision,
      admitted.tool,
      async () => {
        const decided = await approveReplTool(
          dependencies,
          call,
          options,
          admission
        );
        if (dependencies.abortSignal.aborted) throw new ToolAbortError();
        assertInnerSpecModePolicy(dependencies, call, toolInput, decision);
        return decided;
      }
    );
    return await runWithToolTelemetry(
      dependencies,
      {
        sessionId: dependencies.sessionId,
        toolUseId: call.toolUseId,
        toolName: call.toolName,
        tool: admitted.tool,
        input: toolInput,
        ...decision,
        ...parentToolUseIdOption(options.parentToolUseId),
      },
      () => execute(approval)
    );
  };
  let result: ProgramToolResult | undefined;
  let executionError: unknown;
  try {
    result = await serializeIfFileMutation(
      dependencies.sessionId,
      admitted.tool,
      run
    );
  } catch (error: unknown) {
    // A prompt the call opened that closes unanswered (Esc, a client's
    // cancel, or the host withdrawing it on a stop or close) rejects only
    // that call, so without this the program would carry on (and could
    // reopen the prompt), unlike a direct call, whose cancellation ends the
    // turn; a withdrawn permission prompt ends the run the same way. Any
    // other abort the call reports, such as a connector's transport abort,
    // closed no prompt.
    if (
      error instanceof PromptCancelledError &&
      !dependencies.abortSignal.aborted
    ) {
      options.onUserDeclined?.();
    }
    executionError = error;
  }

  const runCompletedPostHook = (
    resolveWhole?: () => Promise<string | undefined>
  ) => {
    const abortSignal =
      options.postToolUseAbortSignal ?? dependencies.abortSignal;
    const resolveToolResponse =
      completedOutcome !== undefined && !abortSignal.aborted
        ? postToolUseResponse(completedOutcome, resolveWhole)
        : undefined;
    if (resolveToolResponse === undefined) return undefined;
    return runPostToolUseHooks({
      toolName: call.toolName,
      toolInput,
      toolResponse: resolveToolResponse,
      tool: admitted.tool,
      context: {
        baseDependencies: dependencies,
        sessionId: dependencies.sessionId,
        toolCallId: dependencies.toolCallId,
        abortSignal,
      },
    });
  };

  if (result === undefined) {
    // A tool can complete successfully yet exceed the worker's 32 MiB frame
    // cap (or fail JSON serialization). Still run PostToolUse from the
    // completed outcome so hooks and continue=false verdicts cannot be
    // bypassed by an oversized payload.
    const postHook = await runCompletedPostHook();
    const toolReminders =
      completedOutcome?.kind === ToolOutcomeKind.Produced
        ? (completedOutcome.llmReminders ?? [])
        : [];
    const llmReminders = [...toolReminders, ...(postHook?.llmReminders ?? [])];
    if (
      postHook !== undefined &&
      (postHook.hookStop !== undefined || llmReminders.length > 0)
    ) {
      const message =
        executionError instanceof Error
          ? executionError.message
          : String(executionError);
      return {
        isError: true,
        input: toolInput,
        mayHaveMutated: mayHaveMutated(call, admitted, toolInput),
        value: message,
        direct: { content: message, isError: true },
        payload: encodePayload(message),
        ...(llmReminders.length > 0 ? { llmReminders } : {}),
        ...(postHook.hookStop ? { hookStop: postHook.hookStop } : {}),
      };
    }
    throw executionError;
  }

  const baseResult = {
    isError: false,
    input: toolInput,
    mayHaveMutated: mayHaveMutated(call, admitted, toolInput),
    ...result,
  };
  const postHook = await runCompletedPostHook(
    options.resolvePostToolUseWhole
      ? () => options.resolvePostToolUseWhole!(result, toolInput)
      : undefined
  );
  if (postHook === undefined) {
    return baseResult;
  }
  const llmReminders = [
    ...(result.llmReminders ?? []),
    ...postHook.llmReminders,
  ];
  return {
    ...baseResult,
    ...(llmReminders.length > 0 ? { llmReminders } : {}),
    ...(postHook.hookStop ? { hookStop: postHook.hookStop } : {}),
  };
}

async function runReplToolCall(
  dependencies: CliClientToolDependencies,
  call: ScriptToolCall,
  options: DispatchReplToolOptions
): Promise<ReplDispatchedToolResult> {
  const write = createScriptWrite();
  try {
    return await runAdmittedReplToolCall(dependencies, call, options, write);
  } finally {
    write.settle();
  }
}

/** Dispatch one inner call through the canonical tool pipeline. */
export async function dispatchReplTool(
  dependencies: CliClientToolDependencies,
  call: ScriptToolCall,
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
