import { TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT } from '@factory/common/sessionV2';
import { ToolInputParseFailureKind } from '@factory/droid-core/llms/client/enums';
import { STRUCTURED_OUTPUT_TOOL_LLM_ID } from '@factory/droid-core/tools/definitions/cli/constants';
import {
  InterruptReason,
  ToolConfirmationOutcome,
  ToolConfirmationType,
  ToolExecutionLifecyclePhase,
  type ToolConfirmationInfo,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageVisibility,
  ToolResultSchema,
  type MessageAuthor,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { TOOL_LLM_ID_SCRIPT } from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import {
  isNewSessionOutcome,
  newSessionOutcomeToAutonomyLevel,
  parseAutonomyMode,
} from '@factory/utils';
import { assertNever } from '@factory/utils/errors';
import {
  toolResultDisplayText,
  toolResultErrorMessage,
  toolResultText,
} from '@factory/utils/messages';
import { hasSubagentSessionTag } from '@factory/utils/session';

import {
  getRequiredAutonomyLevel,
  resolveConfirmationSessionPolicy,
} from '@/agent/autonomy';
import {
  getSystemExitSpecModeEditMessage,
  getSystemExitSpecModeMessage,
  getToolConfirmationInfo,
  isMcpToolConfirmationInfo,
  persistMcpConfirmationOutcome,
  processConfirmationOutcome,
} from '@/agent/tool-confirmation';
import {
  admitToolUse,
  buildToolDependencies,
  denyInvalidToolInput,
  executeTool,
  getDispatchableTool,
  getToolSandboxViolations,
  isRefusedInSideChat,
  isScriptOnlyTool,
  isSpecModeRestrictedTool,
  isToolAllowedInSpecMode,
  runPostToolUseHooks,
  runSingleToolPolicyPreflight,
  withRepairedInputs,
} from '@/agent/tools';
import { addTurnContributors } from '@/agent/turnContext';
import type {
  AdmittedTool,
  AdvertisedMcpTools,
  ApprovedSpecNewSessionPayload,
  ExitSpecModeResult,
  PermissionResponse,
  PreToolUsePreflightDenial,
  ResolvedPermissionResponse,
  PreToolUsePreflightResult,
  ToolExecutionContext,
} from '@/agent/types';
import {
  SPEC_MODE_FULL_ERROR,
  EXIT_SPEC_MODE_REJECTED,
  INCOMPLETE_TOOL_ARGUMENTS_GUIDANCE,
  INVALID_TOOL_ARGUMENTS_REJECTION,
  MALFORMED_TOOL_ARGUMENTS_GUIDANCE,
  NON_OBJECT_TOOL_ARGUMENTS_GUIDANCE,
  TOOL_CANCELLED_PREFIX,
} from '@/constants/constants';
import { getExecutionPolicy } from '@/core/executionPolicy';
import type {
  KeypressCallbacks,
  ToolExecutionDecision,
  ToolExecutorParams,
  ToolUseItem,
} from '@/core/types';
import {
  AgentEvent,
  type AgentEventPayloads,
  agentEventBus,
  subscribeToAgentEvents,
} from '@/events/AgentEventBus';
import { ToolCallStatus, MessageRole, MessageType } from '@/hooks/enums';
import { HookStopError, ToolFeedbackError } from '@/hooks/errors';
import {
  orderSegmentsForProposalPhases,
  runHumanInputFirst,
  segmentToolUsesByConcurrency,
  segmentToolUsesForExecution,
  buildLlmidToIdMap,
  serializeIfFileMutation,
} from '@/hooks/segmentToolUsesByConcurrency';
import { ToolExecutionResult, ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { exactSelector } from '@/mcp/utils';
import { getReplBindingSnapshot } from '@/repl/bindings';
import { getScriptToolsCalledDirectlyText } from '@/repl/toolExecutionMode';
import { ScriptRunError } from '@/repl/worker/errors';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { isHackbotAirgapSession } from '@/sandbox/hackbotAirgap';
import { requestToolSandboxAccess } from '@/sandbox/sandboxGuard';
import { setSandboxDomainRequestFn } from '@/sandbox/SandboxPermissionPrompt';
import { backgroundTaskManager } from '@/services/BackgroundTaskManager';
import {
  isReadOnlySession,
  shouldAutoRejectPermissionRequest,
} from '@/services/delegatedSession/detection';
import { buildDelegatedDenialMessage } from '@/services/delegatedSession/permissionGate';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { emitNotificationHook } from '@/services/hook-utils';
import { withMissionAwaitingUserInput } from '@/services/mission/missionRunnerOperations';
import { getMissionApprovalReminder } from '@/services/mission/prompts';
import { processTracker } from '@/services/ProcessTracker';
import {
  clampToManagedMaxAutonomyLevel,
  getSessionService,
} from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getTerminalService } from '@/services/TerminalService';
import {
  recordRejectedTool,
  startToolExecution,
  withAgentWait,
} from '@/telemetry/agent/AgentTelemetry';
import {
  AgentWaitKind,
  ToolDecisionSource,
  ToolSpanErrorType,
} from '@/telemetry/agent/enums';
import type {
  ToolExecutionSpanHandle,
  ToolSpanOptions,
} from '@/telemetry/agent/types';
import { recordToolExecutionMetrics } from '@/telemetry/agentTurnMetrics';
import { refuseScriptCallBeforePrompt } from '@/tools/executors/client/script-cli';
import type { ShownToolConfirmation } from '@/tools/types';
import type { BatchToolConfirmationDetails } from '@/types/types';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import { playCompletionSound } from '@/utils/soundPlayer';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';

import type { ToolInputParseFailure } from '@factory/droid-core/llms/client/types';
import type { FactoryTool } from '@factory/droid-core/tools/types';

type ToolApprovalDecision = Pick<
  ToolSpanOptions,
  'decisionSource' | 'blockedMs'
>;

// After a batch abort, how long an executor gets to settle or claim its
// cancellation result before the batch stops waiting for it.
const TOOL_ABORT_SETTLE_GRACE_MS = 5000;

function isStreamingUpdate(update: unknown): update is ToolStreamingUpdate {
  return (
    typeof update === 'object' &&
    update !== null &&
    'type' in update &&
    typeof (update as { type?: unknown }).type === 'string'
  );
}

type ProposeMissionResult = {
  accepted?: boolean;
  missionDir?: string;
};

function parseProposeMissionResult(
  result: ToolResultContent
): ProposeMissionResult | null {
  const text = toolResultText(result);
  if (!text) {
    return null;
  }

  try {
    const parsed = JSON.parse(text) as ProposeMissionResult;
    if (typeof parsed === 'object' && parsed !== null) {
      return parsed;
    }
  } catch (error) {
    logWarn('[Tool] Failed to parse ProposeMission result', {
      cause: error,
    });
    return null;
  }

  return null;
}

/**
 * A tool use with the registration its admission resolved and the executor
 * bound to it. Admitted once per segment, after any earlier segment ran, and
 * carried through the sandbox, preflight, confirmation and execution so they
 * all act on the registration that will run; a call admission refused never
 * becomes one of these.
 */
type DispatchToolUse = ToolUseItem & AdmittedTool;

/** A refused call, with the registration it was refused on when it had one. */
type RefusedToolUse = ToolUseItem & Partial<Pick<AdmittedTool, 'tool'>>;

type PreflightedToolUse = DispatchToolUse & {
  preToolUsePreflight: Exclude<PreToolUsePreflightResult, { kind: 'deny' }>;
};

const TERMINAL_CHILD_OUTCOME_TOOL_NAMES = new Set([
  STRUCTURED_OUTPUT_TOOL_LLM_ID,
]);

type ToolBatchExecutionResult = {
  results: ToolExecutionResult[];
  wasCancelled: boolean;
  permissionRejected: boolean;
  shouldStopAfterTools: boolean;
  specHandoffPayload?: ApprovedSpecNewSessionPayload;
  /**
   * What the batch says to the model alone, in the order it was said: hook
   * feedback, approval reminders, and last the correction for Script-only
   * tools it called directly that ran anyway. Each is persisted behind
   * `results`.
   */
  llmOnlyReminders?: string[];
  /**
   * The hook verdict that ended the turn. `results` still answers every call:
   * persist it, then throw this.
   */
  hookTurnEnd?: HookStopError;
};

type ToolBatchExecutionState = {
  /** The MCP tools the request these calls came from declared. */
  advertisedMcpTools: AdvertisedMcpTools;
  abortController: AbortController;
  committedToolIds: Set<string>;
  /**
   * Calls `cancelAllTools()` cancelled. Unlike `_cancelledTools`, it is not
   * cleared when the batch ends, so work that outlives a call can still read
   * the call's outcome.
   */
  cancelledToolIds: Set<string>;
  toolIds: ReadonlySet<string>;
};

function toolMetricsSessionAttributes() {
  return {
    autonomyMode: getSessionService().getCurrentAutonomyMode(),
    environmentType: getDroidRuntimeService().getDroidMode(),
  };
}

/**
 * Model-facing rejection for a call whose arguments never parsed. The generic
 * "re-send valid JSON" left models resending the same oversized call, so name
 * what went wrong and what to change when the reason is known.
 */
export function invalidToolArgumentsRejection(
  failure: ToolInputParseFailure
): string {
  switch (failure.kind) {
    case ToolInputParseFailureKind.Incomplete:
      return `Tool call rejected, nothing was run: its arguments stopped after ${failure.length} characters, before the JSON object was complete. ${INCOMPLETE_TOOL_ARGUMENTS_GUIDANCE}`;
    case ToolInputParseFailureKind.Malformed:
      return `Tool call rejected, nothing was run: its arguments (${failure.length} characters) were complete but not valid JSON. ${MALFORMED_TOOL_ARGUMENTS_GUIDANCE}`;
    case ToolInputParseFailureKind.NotObject:
      return `Tool call rejected, nothing was run: its arguments were valid JSON but not an object. ${NON_OBJECT_TOOL_ARGUMENTS_GUIDANCE}`;
    case ToolInputParseFailureKind.Restored:
      return INVALID_TOOL_ARGUMENTS_REJECTION;
    default:
      return assertNever(failure);
  }
}

/**
 * Settles a call whose arguments never parsed as a correctable error, without
 * policy, permissions, hooks or dispatch.
 */
function invalidArgumentsDecision(
  failure: ToolInputParseFailure
): ToolExecutionDecision {
  return {
    kind: 'injected',
    content: toolResultErrorMessage(invalidToolArgumentsRejection(failure)),
    isError: true,
  };
}

export class ToolExecutor {
  // Dependencies
  private onToolResult: ToolExecutorParams['updateToolResult'];

  private onToolError: ToolExecutorParams['setToolError'];

  private updateToolStatus: ToolExecutorParams['updateToolStatus'];

  private updateToolExecutionPhase: ToolExecutorParams['updateToolExecutionPhase'];

  private updateToolCallInput: ToolExecutorParams['updateToolCallInput'];

  private context: ToolExecutorParams['context'];

  private updateAction: ToolExecutorParams['updateAction'];

  private getToolExecutions: ToolExecutorParams['getToolExecutions'];

  private onToolStreamingUpdate: ToolExecutorParams['onToolStreamingUpdate'];

  private keypressCallbacks: KeypressCallbacks | null;

  private onPendingConfirmationChange: ToolExecutorParams['onPendingConfirmationChange'];

  // State (replaces useRef)
  private _pendingConfirmation: {
    details: BatchToolConfirmationDetails;
    requestId: string;
    sessionId: string;
    unsubscribe?: () => void;
  } | null = null;

  private _tuiPermissionTail: Promise<void> = Promise.resolve();

  private _runningTools = new Set<string>();

  private _cancelledTools = new Set<string>();

  // Tool calls whose execution started, over this executor's life. A reader
  // takes the difference across the span it measures: when a hook ends the
  // turn, the loop's tool step throws after it stores the batch's results, so
  // no return value could carry the count to the turn's wrap-up.
  private _startedExecutionCount = 0;

  private _activeBatch: ToolBatchExecutionState | undefined;

  private _immediateExit = false;

  // Set when a permission rejection ends the delegated turn instead of
  // producing a recoverable per-tool denial.
  private _permissionRejectionEndedTurn = false;

  // One-shot suppression for auto-resumed permission prompts.
  private _suppressNextAwaitingSound = false;

  private _exitSpecModeComment: string | undefined = undefined;

  private _exitSpecModeEditedContent: string | undefined = undefined;

  private _exitSpecModeConfirmationOutcome:
    | ToolConfirmationOutcome
    | undefined = undefined;

  private _missionProposalComment: string | undefined = undefined;

  private _confirmationOutcomesByToolId = new Map<
    string,
    ToolConfirmationOutcome
  >();

  private _approvedConfirmationsByToolId = new Map<
    string,
    ShownToolConfirmation
  >();

  private _confirmationAutonomyLevelsByToolId = new Map<
    string,
    AutonomyLevel
  >();

  private _permissionRequestFailureMessage: string | undefined = undefined;

  private _permissionRequestFailedToolIds = new Set<string>();

  private _deniedConfirmationInfoByToolId = new Map<
    string,
    ToolConfirmationInfo
  >();

  /**
   * Tool IDs that were cancelled by an auto-reject from a delegated
   * session (mission worker or subagent). Tracked separately from
   * regular user cancellations so we can surface a more instructive
   * tool-level error that matches the <system-reminder> injected by
   * the gate.
   */
  private _delegatedAutoDeniedToolIds = new Set<string>();

  private _sandboxDenialMessages = new Map<string, string>();

  // Tool-call-scoped read grants from Allow Once approvals, keyed by tool-use id.
  // Threaded into read executors (e.g. LS) so a just-approved directory's
  // children still list without persisting an allowRead carve-out.
  private _sandboxScopedReadGrants = new Map<string, string[]>();

  // How each tool call of the current batch was approved or denied, keyed by
  // tool-use id. Read by the agent trace when the call's span opens.
  private _toolDecisions = new Map<string, ToolApprovalDecision>();

  // Who answered the permission or AskUser prompt for each tool call of the
  // current batch, when not the session's account. Stamped onto the
  // tool_result for display.
  private _respondedByByToolId = new Map<string, MessageAuthor>();

  constructor(params: ToolExecutorParams) {
    this.onToolResult = params.updateToolResult;
    this.onToolError = params.setToolError;
    this.updateToolStatus = params.updateToolStatus;
    this.updateToolExecutionPhase = params.updateToolExecutionPhase;
    this.updateToolCallInput = params.updateToolCallInput;
    this.context = params.context;
    this.updateAction = params.updateAction;
    this.getToolExecutions = params.getToolExecutions;
    this.onToolStreamingUpdate = params.onToolStreamingUpdate;
    this.keypressCallbacks = params.keypressCallbacks ?? null;
    this.onPendingConfirmationChange = params.onPendingConfirmationChange;
  }

  /**
   * Cleanup resources (replaces useEffect cleanup).
   */
  dispose(): void {
    // Clear the SRT domain-request delegate so the stale session's
    // requestPermissionFn is not called from a detached sandbox callback.
    setSandboxDomainRequestFn(null);

    const pending = this._pendingConfirmation;
    if (pending) {
      // Resolve the in-flight confirmation promise with empty approvals
      // to unblock any awaiting executeTools call.
      agentEventBus.emit(AgentEvent.PermissionResponse, {
        requestId: pending.requestId,
        approvedToolIds: [],
        sessionId: pending.sessionId,
      });
      pending.unsubscribe?.();
      this._pendingConfirmation = null;
      this.onPendingConfirmationChange?.(null);
    }
  }

  /**
   * Get the current pending confirmation details for UI rendering.
   */
  getPendingConfirmation(): BatchToolConfirmationDetails | null {
    return this._pendingConfirmation?.details ?? null;
  }

  getStartedExecutionCount(): number {
    return this._startedExecutionCount;
  }

  setSuppressNextAwaitingSound(value: boolean): void {
    this._suppressNextAwaitingSound = value;
  }

  private getCancellableToolIds(): string[] {
    const toolIds = new Set<string>();

    // Streamed tool calls are registered in conversation state as Pending
    // before confirmation/execution, so this also covers approved tools that
    // have not started running yet.
    this.getToolExecutions?.().forEach((execution, toolId) => {
      if (
        execution.status === ToolCallStatus.Pending ||
        execution.status === ToolCallStatus.Executing
      ) {
        toolIds.add(toolId);
      }
    });

    this._pendingConfirmation?.details.tools.forEach((tool) => {
      toolIds.add(tool.toolUseId);
    });

    this._runningTools.forEach((toolId) => {
      toolIds.add(toolId);
    });

    return Array.from(toolIds);
  }

  private applyPermissionResponseMetadata(
    tools: ToolConfirmationInfo[],
    outcome: ToolConfirmationOutcome,
    comment?: string,
    editedSpecContent?: string
  ): void {
    for (const tool of tools) {
      this._confirmationOutcomesByToolId.set(tool.toolUseId, outcome);
      this._approvedConfirmationsByToolId.set(tool.toolUseId, tool.details);
    }
    const hasExitSpecMode = tools.some(
      (tool) => tool.confirmationType === ToolConfirmationType.ExitSpecMode
    );
    if (hasExitSpecMode) {
      this._exitSpecModeConfirmationOutcome = outcome;
      this._exitSpecModeComment = comment;
      this._exitSpecModeEditedContent = editedSpecContent;
      logInfo('[Tool] applyPermissionResponseMetadata ExitSpecMode', {
        outcome,
        hasInput: !!comment,
      });
    }

    const hasProposeMission = tools.some(
      (tool) => tool.confirmationType === ToolConfirmationType.ProposeMission
    );
    if (hasProposeMission) {
      this._missionProposalComment = comment;
    }
  }

  private isActiveTuiPermission(requestId: string, sessionId: string): boolean {
    const pending = this._pendingConfirmation;
    return pending?.requestId === requestId && pending.sessionId === sessionId;
  }

  private handleConfirmation(
    outcome: ToolConfirmationOutcome,
    approvedToolIds?: string[],
    comment?: string,
    editedSpecContent?: string
  ): void {
    const pending = this._pendingConfirmation;
    if (!pending) {
      return;
    }

    const { details } = pending;

    // Only set edit-mode for the specific tool type present in this confirmation
    const hasExitSpecMode = details.tools.some(
      (t) => t.confirmationType === ToolConfirmationType.ExitSpecMode
    );

    const hasProposeMission = details.tools.some(
      (t) => t.confirmationType === ToolConfirmationType.ProposeMission
    );

    this._exitSpecModeConfirmationOutcome = hasExitSpecMode
      ? outcome
      : undefined;

    // Use comment from onConfirm directly, falling back to keypressCallbacks
    if (comment && hasExitSpecMode) {
      this._exitSpecModeComment = comment;
    } else {
      this._exitSpecModeComment =
        this.keypressCallbacks?.getExitSpecModeComment();
    }
    if (hasExitSpecMode) {
      this._exitSpecModeEditedContent = editedSpecContent;
    }

    if (comment && hasProposeMission) {
      this._missionProposalComment = comment;
    } else {
      this._missionProposalComment =
        this.keypressCallbacks?.getMissionProposalComment();
    }

    // Use shared business logic to process outcome
    const approvedIds = processConfirmationOutcome({
      outcome,
      tools: details.tools,
      approvedToolIds,
    });

    // Emit permission-response event to AgentEventBus
    // The centralized listener will resolve the promise and clean up state
    agentEventBus.emit(AgentEvent.PermissionResponse, {
      requestId: pending.requestId || `local-${Date.now()}`,
      approvedToolIds: approvedIds,
      outcome,
      comment: this._exitSpecModeComment ?? this._missionProposalComment,
      editedSpecContent: this._exitSpecModeEditedContent,
      sessionId: pending.sessionId,
    });
  }

  private async prepareToolUsesForConfirmation(
    toolUses: DispatchToolUse[],
    messageId: string,
    abortSignal: AbortSignal
  ): Promise<DispatchToolUse[]> {
    const isNonInteractiveExec =
      getDroidRuntimeService().isNonInteractiveCLIMode();

    // Auto-approve ExitSpecMode in non-interactive exec mode without permission capabilities
    const isSpecMode = getSessionService().isSpecMode();
    if (
      isSpecMode &&
      isNonInteractiveExec &&
      !this.context?.requestPermissionFn
    ) {
      // Preflight denies a malformed ExitSpecMode, so it must not leave
      // spec mode either.
      const hasExitSpecMode = toolUses.some(
        (toolUse) =>
          toolUse.name === 'ExitSpecMode' &&
          !denyInvalidToolInput(toolUse.name, toolUse.input, toolUse.tool)
      );
      if (hasExitSpecMode) {
        // Exec leaves Spec as a change of mode only: a run does not enter
        // Spec through the Auto-to-Spec effort carry, so there is none to
        // return.
        getSessionService().setInteractionMode(DroidInteractionMode.Auto, {
          carryReasoningEffort: false,
        });
      }
    }

    const filteredToolUses = toolUses.filter((tool) =>
      isToolAllowedInSpecMode(tool.name, tool.input)
    );

    const sandboxDeniedToolIds = new Set<string>();

    for (const toolUse of filteredToolUses) {
      // Preflight denies a malformed input and a call a side chat may not
      // make, so never prompt for their access.
      if (
        denyInvalidToolInput(toolUse.name, toolUse.input, toolUse.tool) ||
        isRefusedInSideChat(toolUse.name, toolUse.input, this.context)
      ) {
        continue;
      }
      const sandboxAllowed = await this.requestSandboxAccessForToolUse(
        toolUse,
        messageId,
        abortSignal
      );
      if (!sandboxAllowed) {
        sandboxDeniedToolIds.add(toolUse.id);
      }
    }

    if (sandboxDeniedToolIds.size === 0) {
      return filteredToolUses;
    }

    return filteredToolUses.filter(
      (toolUse) => !sandboxDeniedToolIds.has(toolUse.id)
    );
  }

  private async requestSandboxAccessForToolUse(
    toolUse: DispatchToolUse,
    messageId: string,
    abortSignal: AbortSignal
  ): Promise<boolean> {
    const isNonInteractiveExec =
      getDroidRuntimeService().isNonInteractiveCLIMode();
    const sandboxRequestFn = isNonInteractiveExec
      ? this.context?.requestPermissionFn
      : (this.context?.requestPermissionFn ??
        this.createTuiRequestPermissionFn(messageId));
    const violations = getToolSandboxViolations({
      toolName: toolUse.name,
      toolInput: toolUse.input,
      tool: toolUse.tool,
      cwd: getAgentWorkingDirectory(),
    });
    if (violations.length === 0) return true;

    const access = await requestToolSandboxAccess({
      toolUseId: toolUse.id,
      toolName: toolUse.name,
      toolInput: toolUse.input,
      violations,
      requestPermissionFn: sandboxRequestFn,
      abortSignal,
    });
    this.recordRespondedBy([toolUse.id], access.respondedBy);
    if (!access.allowed) {
      this._sandboxDenialMessages.set(toolUse.id, access.message);
      return false;
    }
    // Tool-call-scoped read grants let read executors (e.g. LS) list the
    // just-approved path's children without persisting a carve-out. The
    // credential floor is non-overridable, so floor children stay hidden.
    if (access.scopedReadPaths.length > 0) {
      this._sandboxScopedReadGrants.set(toolUse.id, access.scopedReadPaths);
    }
    return true;
  }

  private resolveSessionId(): string | undefined {
    return (
      this.context?.sessionId ||
      getSessionService().getCurrentSessionId() ||
      undefined
    );
  }

  /** A Script call's {@link AdmittedTool.scriptBindings}; nothing for any other call. */
  private async scriptBindingsFor(
    toolName: string,
    advertisedMcpTools: AdvertisedMcpTools
  ): Promise<Pick<AdmittedTool, 'scriptBindings'>> {
    if (toolName !== TOOL_LLM_ID_SCRIPT) return {};
    const sessionId = this.resolveSessionId();
    if (!sessionId) {
      throw new MetaError('Script execution requires an active parent session');
    }
    return {
      scriptBindings: await getReplBindingSnapshot(
        sessionId,
        advertisedMcpTools
      ),
    };
  }

  private recordToolDecisions(
    toolUseIds: Iterable<string>,
    decision: ToolApprovalDecision
  ): void {
    for (const toolUseId of toolUseIds) {
      this._toolDecisions.set(toolUseId, decision);
    }
  }

  private recordRespondedBy(
    toolUseIds: Iterable<string>,
    respondedBy: MessageAuthor | undefined
  ): void {
    if (!respondedBy) return;
    for (const toolUseId of toolUseIds) {
      this._respondedByByToolId.set(toolUseId, respondedBy);
    }
  }

  private updateToolResult(
    toolId: string,
    content: ToolResultContent,
    modelContent: string | undefined
  ): void {
    this.onToolResult(
      toolId,
      content,
      modelContent,
      this._respondedByByToolId.get(toolId)
    );
  }

  /**
   * Settle a failed tool with the content the model reads, shaped by the caller
   * that holds what the call produced: content blocks as they are, or a message
   * already carrying the `Error:` envelope.
   */
  private setToolError(
    toolId: string,
    error: string,
    modelContent: ToolResultContent,
    modelOnly?: boolean
  ): void {
    const respondedBy = this._respondedByByToolId.get(toolId);
    this.onToolError(
      toolId,
      error,
      modelContent,
      respondedBy || modelOnly
        ? {
            ...(respondedBy && { respondedBy }),
            ...(modelOnly && { modelOnly }),
          }
        : undefined
    );
  }

  /**
   * The recorded approval decision for a tool call, as the span attributes want
   * it. A call nobody was asked about has no record, which is itself the `auto`
   * source.
   */
  private toolDecisionFor(toolUseId: string): ToolApprovalDecision {
    const decision = this._toolDecisions.get(toolUseId);
    return {
      decisionSource: decision?.decisionSource ?? ToolDecisionSource.Auto,
      blockedMs: decision?.blockedMs,
    };
  }

  /**
   * Emit a rejected-tool span for every candidate an approver turned down.
   * Cancellations are excluded: an aborted batch or a permission round-trip
   * that never reached an approver is not a decision.
   */
  private recordRejectedToolSpans(
    confirmationCandidates: DispatchToolUse[],
    approvedToolIds: string[],
    batch: ToolBatchExecutionState
  ): void {
    const sessionId = this.resolveSessionId();
    if (!sessionId || batch.abortController.signal.aborted) return;

    const approved = new Set(approvedToolIds);
    for (const candidate of confirmationCandidates) {
      if (
        approved.has(candidate.id) ||
        this._cancelledTools.has(candidate.id) ||
        this._permissionRequestFailedToolIds.has(candidate.id)
      ) {
        continue;
      }
      recordRejectedTool({
        sessionId,
        toolUseId: candidate.id,
        toolName: candidate.name,
        tool: candidate.tool,
        input: candidate.input,
        ...this.toolDecisionFor(candidate.id),
      });
    }
  }

  private async requestConfirmationForToolUses(
    initialToolUses: DispatchToolUse[],
    messageId: string,
    batch: ToolBatchExecutionState,
    onRefusal: (toolUse: RefusedToolUse, error: unknown) => void
  ): Promise<string[]> {
    const isNonInteractiveExec =
      getDroidRuntimeService().isNonInteractiveCLIMode();
    const hasRequestPermissionFn = !!this.context?.requestPermissionFn;
    if (!hasRequestPermissionFn && batch.abortController.signal.aborted) {
      return [];
    }

    // An "always allow" answer raises the session's level before the calls
    // run, so keep the level their confirmation was decided under.
    const confirmationAutonomyLevel =
      resolveConfirmationSessionPolicy().autonomyLevel;
    for (const toolUse of initialToolUses) {
      this._confirmationAutonomyLevelsByToolId.set(
        toolUse.id,
        confirmationAutonomyLevel
      );
    }
    const refusedToolIds = new Set<string>();
    const confirmationBatch = await getToolConfirmationInfo(
      initialToolUses,
      {
        abortSignal: batch.abortController.signal,
        sessionId: this.resolveSessionId(),
      },
      (toolUse, error) => {
        onRefusal(toolUse, error);
        refusedToolIds.add(toolUse.id);
      }
    );
    const filteredToolUses = initialToolUses.filter(
      (toolUse) => !refusedToolIds.has(toolUse.id)
    );

    if (getSessionService().skipsConfirmations()) {
      const approvedToolIds = filteredToolUses.map((tool) => tool.id);
      this.recordToolDecisions(approvedToolIds, {
        decisionSource: ToolDecisionSource.Auto,
      });
      return approvedToolIds;
    }

    const confirmationToolIds = new Set(
      confirmationBatch.toolUses.map((info) => info.toolUseId)
    );
    const nonConfirmationToolIds = filteredToolUses
      .filter((tool) => !confirmationToolIds.has(tool.id))
      .map((tool) => tool.id);
    this.recordToolDecisions(nonConfirmationToolIds, {
      decisionSource: ToolDecisionSource.Allowlist,
    });

    if (confirmationBatch.toolUses.length === 0) {
      return filteredToolUses.map((tool) => tool.id);
    }

    if (isNonInteractiveExec && !hasRequestPermissionFn) {
      this.recordToolDecisions(confirmationToolIds, {
        decisionSource: ToolDecisionSource.Auto,
      });
      confirmationBatch.toolUses.forEach((info) => {
        this._deniedConfirmationInfoByToolId.set(info.toolUseId, info);
      });

      const hasExecPermissionDenial = confirmationBatch.toolUses.some(
        (info) =>
          info.confirmationType === ToolConfirmationType.Execute ||
          info.confirmationType === ToolConfirmationType.McpTool ||
          info.confirmationType === ToolConfirmationType.Script
      );
      if (hasExecPermissionDenial) {
        this._immediateExit = true;
      }
      return nonConfirmationToolIds;
    }

    // A batch this session auto-denies never waits on anyone, so there is
    // no prompt to announce; the Script path skips it the same way.
    if (!shouldAutoRejectPermissionRequest()) {
      await emitNotificationHook({
        message: `Factory CLI needs permission to execute ${confirmationBatch.toolUses.length} tool(s)`,
        notificationType: 'permission_prompt',
        sessionId:
          this.context?.sessionId ||
          getSessionService().getCurrentSessionId() ||
          'unknown',
        updateAction: this.updateAction,
        abortSignal: batch.abortController.signal,
      });
    }

    const confirmationStartedAtMs = Date.now();

    if (hasRequestPermissionFn) {
      try {
        const signal = batch.abortController.signal;
        let abortListener: (() => void) | undefined;
        const abortPromise = new Promise<never>((_, reject) => {
          if (signal.aborted) {
            reject(new Error('Batch cancelled'));
            return;
          }

          abortListener = () => reject(new Error('Batch cancelled'));
          signal.addEventListener('abort', abortListener, { once: true });
        });
        let result: PermissionResponse;
        try {
          // A mission orchestrator turn flips the mission to AwaitingInput for
          // the duration of the wait so clients surface that the run is blocked
          // on the user's permission decision.
          result = await withMissionAwaitingUserInput(() =>
            Promise.race([
              this.context!.requestPermissionFn!(confirmationBatch, signal),
              abortPromise,
            ])
          );
        } finally {
          if (abortListener) {
            signal.removeEventListener('abort', abortListener);
          }
        }
        // A cancel from a no-approver session is the gate's own auto-denial,
        // not a delegated approver's decision.
        const decisionSource =
          result.outcome === ToolConfirmationOutcome.Cancel &&
          shouldAutoRejectPermissionRequest()
            ? ToolDecisionSource.Auto
            : ToolDecisionSource.Delegated;
        this.recordToolDecisions(confirmationToolIds, {
          decisionSource,
          blockedMs: Date.now() - confirmationStartedAtMs,
        });
        this.recordRespondedBy(confirmationToolIds, result.respondedBy);

        const approvedToolIds =
          result.approvedToolIds ??
          (result.outcome === ToolConfirmationOutcome.Cancel
            ? []
            : confirmationBatch.toolUses.map((tool) => tool.toolUseId));
        this.applyPermissionResponseMetadata(
          confirmationBatch.toolUses,
          result.outcome,
          result.comment,
          result.editedSpecContent
        );

        await persistMcpConfirmationOutcome({
          outcome: result.outcome,
          approvedToolIds,
          toolUses: confirmationBatch.toolUses,
        });

        if (result.outcome === ToolConfirmationOutcome.Cancel) {
          if (shouldAutoRejectPermissionRequest()) {
            if (
              getSessionService().getAutonomyLevel() === AutonomyLevel.High ||
              isReadOnlySession()
            ) {
              // High-autonomy delegated sessions have historically recovered
              // from rejection. Read-only sessions recover from every
              // auto-denied prompt so Explorer can try a permitted alternative.
              confirmationBatch.toolUses.forEach((info) => {
                if (approvedToolIds.includes(info.toolUseId)) {
                  return;
                }

                this._delegatedAutoDeniedToolIds.add(info.toolUseId);
                this._deniedConfirmationInfoByToolId.set(info.toolUseId, info);
              });
            } else {
              // Preserve the existing below-High behavior for no-approver
              // workers and automations that do not carry a subagent tag.
              this._permissionRejectionEndedTurn = true;
            }
          } else if (
            hasSubagentSessionTag(
              getSessionService().getCurrentSessionTags() ?? []
            )
          ) {
            // A real user rejection in an approver-backed read/write subagent
            // ends the turn so the caller/TaskOutput stops waiting.
            this._permissionRejectionEndedTurn = true;
          }
        }

        return [...approvedToolIds, ...nonConfirmationToolIds];
      } catch (error) {
        const failureMessage =
          error instanceof Error ? error.message : String(error);
        this._permissionRequestFailureMessage = failureMessage;
        this._permissionRequestFailedToolIds = new Set(
          confirmationBatch.toolUses.map((info) => info.toolUseId)
        );

        logWarn('[Tool] Batch permission request failed', {
          cause: error,
        });
        return nonConfirmationToolIds;
      }
    }

    const requestId = messageId;
    const sessionId =
      this.context?.sessionId ||
      getSessionService().getCurrentSessionId() ||
      'unknown';
    const batchDetails: BatchToolConfirmationDetails = {
      tools: confirmationBatch.toolUses,
      options: confirmationBatch.options,
      onConfirm: (
        outcome: ToolConfirmationOutcome,
        approvedToolIds?: string[],
        comment?: string,
        editedSpecContent?: string
      ) => {
        if (!this.isActiveTuiPermission(requestId, sessionId)) {
          return;
        }
        this.handleConfirmation(
          outcome,
          approvedToolIds,
          comment,
          editedSpecContent
        );
      },
    };

    const confirmationResult =
      await this.enqueueTuiPermission<ResolvedPermissionResponse>(() => {
        if (batch.abortController.signal.aborted) {
          return Promise.resolve({
            approvedToolIds: [],
            outcome: ToolConfirmationOutcome.Cancel,
          });
        }

        return this.waitForTuiPermission({
          details: batchDetails,
          playAwaitingSound: true,
          requestId,
          sessionId,
        });
      });

    this.recordToolDecisions(confirmationToolIds, {
      decisionSource: ToolDecisionSource.User,
      blockedMs: Date.now() - confirmationStartedAtMs,
    });
    this.recordRespondedBy(confirmationToolIds, confirmationResult.respondedBy);

    this.applyPermissionResponseMetadata(
      confirmationBatch.toolUses,
      confirmationResult.outcome,
      confirmationResult.comment,
      confirmationResult.editedSpecContent
    );

    await persistMcpConfirmationOutcome({
      outcome: confirmationResult.outcome,
      approvedToolIds: confirmationResult.approvedToolIds,
      toolUses: confirmationBatch.toolUses,
    });

    // Return both approved confirmation tools AND all non-confirmation tools
    return [...confirmationResult.approvedToolIds, ...nonConfirmationToolIds];
  }

  /**
   * The next step for a run that exec ends on a denied confirmation. When
   * the denied calls need a level the organization's maximum does not admit,
   * no flag can grant it, so the maximum is named instead of a flag to raise.
   */
  getExecModeGuidance(): string {
    const sessionService = getSessionService();
    const interactionMode = sessionService.getInteractionMode();
    const autonomyLevel = sessionService.getAutonomyLevel();
    const t = getI18n().t;

    const denied = [...this._deniedConfirmationInfoByToolId.values()];
    if (denied.length > 0) {
      const required = parseAutonomyMode(
        getRequiredAutonomyLevel(denied)
      ).level;
      const max = clampToManagedMaxAutonomyLevel(required);
      if (max !== required) {
        return t('common:execMode.guidanceMaxAutonomy', { required, max });
      }
    }

    if (interactionMode === DroidInteractionMode.Spec) {
      return t('common:execMode.guidanceSpec');
    }

    if (
      interactionMode === DroidInteractionMode.Mission ||
      autonomyLevel === AutonomyLevel.High
    ) {
      return t('common:execMode.guidanceHigh');
    }

    if (autonomyLevel === AutonomyLevel.Medium) {
      return t('common:execMode.guidanceMedium');
    }

    if (autonomyLevel === AutonomyLevel.Low) {
      return t('common:execMode.guidanceLow');
    }

    return t('common:execMode.guidanceDefault');
  }

  /** Why an exec-mode run could not proceed, as the model reads it. */
  private getExecModeCancellationMessage(toolUse: ToolUseItem): string | null {
    if (!this._immediateExit) {
      return null;
    }

    const deniedInfo = this._deniedConfirmationInfoByToolId.get(toolUse.id);
    if (!deniedInfo) {
      return null;
    }

    const t = getI18n().t;
    const guidance = this.getExecModeGuidance();

    if (deniedInfo.confirmationType === ToolConfirmationType.McpTool) {
      // A connector's or an editor's tool confirms as McpTool but names no
      // MCP server, so the MCP-specific denial wording would mislabel it.
      if (
        !isMcpToolConfirmationInfo(deniedInfo) ||
        deniedInfo.details.serverName === undefined
      ) {
        return t('common:execMode.insufficientPermission', { guidance });
      }
      return t('common:execMode.mcpToolInsufficientPermission', {
        toolName: deniedInfo.toolName,
        guidance,
      });
    }

    if (
      deniedInfo.confirmationType === ToolConfirmationType.Execute ||
      deniedInfo.confirmationType === ToolConfirmationType.Script
    ) {
      return t('common:execMode.insufficientPermission', { guidance });
    }

    return null;
  }

  /**
   * Create a requestPermissionFn for TUI mode that uses the same
   * pendingConfirmation mechanism as standard tool confirmations.
   * This allows sandbox prompts to display in the TUI.
   */
  private createTuiRequestPermissionFn(
    messageId: string
  ): NonNullable<ToolExecutionContext['requestPermissionFn']> {
    const sessionId =
      this.context?.sessionId ??
      getSessionService().getCurrentSessionId() ??
      'unknown';
    return (batch, signal) => {
      const requestId = `sandbox-${messageId}-${crypto.randomUUID()}`;
      if (signal?.aborted) {
        return Promise.reject(new ToolAbortError());
      }

      return this.enqueueTuiPermission(() => {
        if (signal?.aborted) {
          throw new ToolAbortError();
        }

        const batchDetails: BatchToolConfirmationDetails = {
          tools: batch.toolUses,
          options: batch.options,
          onConfirm: (outcome, approvedToolIds, comment, editedSpecContent) => {
            if (!this.isActiveTuiPermission(requestId, sessionId)) {
              return;
            }
            this.handleConfirmation(
              outcome,
              approvedToolIds,
              comment,
              editedSpecContent
            );
          },
        };

        return this.waitForTuiPermission({
          details: batchDetails,
          requestId,
          sessionId,
          signal,
        });
      });
    };
  }

  private async waitForTuiPermission({
    details,
    playAwaitingSound = false,
    requestId,
    sessionId,
    signal,
  }: {
    details: BatchToolConfirmationDetails;
    playAwaitingSound?: boolean;
    requestId: string;
    sessionId: string;
    signal?: AbortSignal;
  }): Promise<ResolvedPermissionResponse> {
    return await withAgentWait({
      sessionId,
      kind: AgentWaitKind.Permission,
      toolCount: details.tools.length,
      successOutcome: (result) => result.outcome,
      run: () =>
        new Promise<ResolvedPermissionResponse>((resolve, reject) => {
          let unsubscribeAgentEvents: (() => void) | undefined;
          let handleAbort = () => undefined;
          const cleanup = () => {
            unsubscribeAgentEvents?.();
            signal?.removeEventListener('abort', handleAbort);
          };
          const clearPending = () => {
            if (this._pendingConfirmation?.requestId !== requestId) {
              return false;
            }
            cleanup();
            this._pendingConfirmation = null;
            this.onPendingConfirmationChange?.(null);
            return true;
          };
          handleAbort = () => {
            if (clearPending()) {
              reject(new ToolAbortError());
            }
          };
          const handlePermissionResponse = (
            payload: AgentEventPayloads[AgentEvent.PermissionResponse]
          ) => {
            if (
              payload.requestId === requestId &&
              payload.sessionId === sessionId &&
              clearPending()
            ) {
              resolve({
                approvedToolIds: payload.approvedToolIds,
                outcome: payload.outcome ?? ToolConfirmationOutcome.ProceedOnce,
                comment: payload.comment,
                editedSpecContent: payload.editedSpecContent,
                respondedBy: payload.respondedBy,
              });
            }
          };

          this._pendingConfirmation = {
            details,
            requestId,
            sessionId,
            unsubscribe: cleanup,
          };
          this.onPendingConfirmationChange?.(details);
          unsubscribeAgentEvents = subscribeToAgentEvents(
            AgentEvent.PermissionResponse,
            handlePermissionResponse
          );
          signal?.addEventListener('abort', handleAbort, { once: true });
          if (signal?.aborted) {
            handleAbort();
            return;
          }

          agentEventBus.emit(AgentEvent.PermissionRequest, {
            requestId,
            toolUses: details.tools,
            options: details.options,
            sessionId,
          });

          if (playAwaitingSound) {
            if (this._suppressNextAwaitingSound) {
              this._suppressNextAwaitingSound = false;
            } else {
              const awaitingSound =
                getSettingsService().getAwaitingInputSound();
              if (awaitingSound !== 'off') {
                const focusMode = getSettingsService().getSoundFocusMode();
                playCompletionSound(awaitingSound, {}, focusMode).catch(
                  () => {}
                );
              }
            }
          }
        }),
    });
  }

  private async enqueueTuiPermission<T>(request: () => Promise<T>): Promise<T> {
    const previous = this._tuiPermissionTail;
    let release: () => void = () => undefined;
    this._tuiPermissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await request();
    } finally {
      release();
    }
  }

  private resetBatchExecutionState(
    batchToolIds: string[],
    advertisedMcpTools: AdvertisedMcpTools
  ): ToolBatchExecutionState {
    this._immediateExit = false;
    this._permissionRejectionEndedTurn = false;
    this._exitSpecModeConfirmationOutcome = undefined;
    this._exitSpecModeComment = undefined;
    this._exitSpecModeEditedContent = undefined;
    this._missionProposalComment = undefined;
    this._confirmationOutcomesByToolId.clear();
    this._approvedConfirmationsByToolId.clear();
    this._confirmationAutonomyLevelsByToolId.clear();
    this.keypressCallbacks?.setExitSpecModeComment(undefined);
    this.keypressCallbacks?.setMissionProposalComment(undefined);
    this._permissionRequestFailureMessage = undefined;
    this._permissionRequestFailedToolIds.clear();
    this._deniedConfirmationInfoByToolId.clear();
    this._delegatedAutoDeniedToolIds.clear();
    this._sandboxDenialMessages.clear();
    this._sandboxScopedReadGrants.clear();
    this._toolDecisions.clear();
    this._respondedByByToolId.clear();
    const batch = {
      advertisedMcpTools,
      abortController: new AbortController(),
      committedToolIds: new Set<string>(),
      cancelledToolIds: new Set<string>(),
      toolIds: new Set(batchToolIds),
    };
    this._activeBatch = batch;
    return batch;
  }

  private cleanupBatchExecutionState(batch: ToolBatchExecutionState): void {
    batch.toolIds.forEach((toolId) => {
      this._cancelledTools.delete(toolId);
    });
    if (this._activeBatch === batch) {
      this._activeBatch = undefined;
    }
  }

  private async executeToolBatch(
    toolUses: ToolUseItem[],
    messageId: string,
    batch: ToolBatchExecutionState
  ): Promise<ToolBatchExecutionResult> {
    const policy = getExecutionPolicy();
    // A call whose arguments never parsed carries a placeholder input, so it
    // is settled through the injected path below while its siblings run.
    const decisions = toolUses.map((toolUse) => ({
      toolUse,
      decision: toolUse.inputParseFailure
        ? invalidArgumentsDecision(toolUse.inputParseFailure)
        : policy.decideToolExecution({
            toolUseId: toolUse.id,
            toolName: toolUse.name,
          }),
    }));
    // A batch that is live throughout (production's live policy always
    // decides so) takes the identical dispatch path as before policies
    // existed, including its result ordering, which the request-order merge
    // below does not reproduce for parallel live execution.
    if (decisions.every(({ decision }) => decision.kind === 'live')) {
      return this.executeToolBatchLive(toolUses, messageId, batch);
    }
    // A batch can mix injected uses with uses that execute for real: a call
    // whose arguments never parsed settles as an injected error beside its
    // live siblings. Split, resolve each side, and merge in request order so
    // the tool_result blocks line up with the follow-up request.
    const liveToolUses: ToolUseItem[] = [];
    const injectedResults = new Map<string, ToolExecutionResult>();
    for (const { toolUse, decision } of decisions) {
      if (decision.kind === 'live') {
        liveToolUses.push(toolUse);
        continue;
      }
      // Publish the same Executing transition real dispatch does, so the
      // lifecycle settles as SettledAfterExecution and an injected error
      // renders as an executed failure rather than NotExecuted.
      this.updateToolStatus?.(toolUse.id, ToolCallStatus.Executing);
      this.publishToolExecutionPhase(
        toolUse,
        ToolExecutionLifecyclePhase.Executing
      );
      const parsed = ToolResultSchema.parse({
        type: MessageContentBlockType.ToolResult,
        toolUseId: toolUse.id,
        content: decision.content,
        isError: decision.isError,
      });
      // A recorded tool_result can legitimately carry no content (the
      // corpus compiler notes it as a fidelity issue); the injected result
      // still needs a concrete ToolResultContent.
      const content = parsed.content ?? '';

      if (toolUse.inputParseFailure) {
        // The corrective reason is for the model; the user only needs to
        // see that the call failed and why.
        this.setToolError(
          toolUse.id,
          getI18n().t('common:toolExecution.invalidArguments'),
          content
        );
        const sessionId = this.resolveSessionId();
        if (sessionId) {
          recordRejectedTool({
            sessionId,
            toolUseId: toolUse.id,
            toolName: toolUse.name,
            // Unparsed arguments have no input; never record a partial one.
            input: {},
            decisionSource: ToolDecisionSource.Policy,
          });
        }
      } else if (parsed.isError) {
        this.setToolError(toolUse.id, toolResultDisplayText(content), content);
      } else {
        // A recorded result carries no model text: its content is what the
        // model read.
        this.updateToolResult(toolUse.id, content, undefined);
      }

      injectedResults.set(toolUse.id, {
        type: parsed.type,
        toolUseId: parsed.toolUseId,
        content,
        isError: parsed.isError,
      });
    }
    const injectedShouldStop = toolUses.some((toolUse) => {
      const result = injectedResults.get(toolUse.id);
      return (
        result !== undefined &&
        !result.isError &&
        TERMINAL_CHILD_OUTCOME_TOOL_NAMES.has(toolUse.name)
      );
    });
    if (liveToolUses.length === 0) {
      return {
        results: toolUses.flatMap((toolUse) => {
          const result = injectedResults.get(toolUse.id);
          return result === undefined ? [] : [result];
        }),
        wasCancelled: false,
        permissionRejected: false,
        shouldStopAfterTools: injectedShouldStop,
        specHandoffPayload: undefined,
      };
    }
    // Cancellation accounting in the live canon is batch-scoped. Give it
    // only the ids it owns: injected uses already settled above and must not
    // be misclassified as unapproved/cancelled merely because they are
    // absent from the live subset. Share the controller + committed set so
    // cancellation and dispatch state remain one physical batch.
    const liveBatch: ToolBatchExecutionState = {
      advertisedMcpTools: batch.advertisedMcpTools,
      abortController: batch.abortController,
      committedToolIds: batch.committedToolIds,
      cancelledToolIds: batch.cancelledToolIds,
      toolIds: new Set(liveToolUses.map((toolUse) => toolUse.id)),
    };
    const live = await this.executeToolBatchLive(
      liveToolUses,
      messageId,
      liveBatch
    );
    const liveResults = new Map(
      live.results.map((result) => [result.toolUseId, result])
    );
    return {
      ...live,
      results: toolUses.flatMap((toolUse) => {
        const result =
          injectedResults.get(toolUse.id) ?? liveResults.get(toolUse.id);
        return result === undefined ? [] : [result];
      }),
      shouldStopAfterTools: live.shouldStopAfterTools || injectedShouldStop,
    };
  }

  private async executeToolBatchLive(
    toolUses: ToolUseItem[],
    messageId: string,
    batch: ToolBatchExecutionState
  ): Promise<ToolBatchExecutionResult> {
    const toolResultsMap = new Map<string, ToolExecutionResult>();
    let wasCancelled = false;
    let shouldStopAfterTools = false;
    let specHandoffPayload: ApprovedSpecNewSessionPayload | undefined;

    /**
     * The one writer of a batch tool's result: it publishes the result live
     * (history and `tool_result` notification) and records it as what the
     * model reads, from one value. Every way a call ends (its own run, a
     * cancellation, a refusal, a sibling or the user aborting the batch)
     * reaches here, and a call's first result is its result. `error` is the
     * user's copy of a failure; `content` is what the model reads.
     */
    const settle = (
      toolUseId: string,
      {
        content,
        modelContent,
        error,
        modelOnly,
      }: {
        content: ToolResultContent;
        modelContent?: string;
        error?: string;
        /** See `ToolResultSchema.modelOnly`; only a failure can be one. */
        modelOnly?: boolean;
      }
    ): boolean => {
      if (toolResultsMap.has(toolUseId)) {
        logWarn('[Tool] Skipping duplicate tool result', { toolId: toolUseId });
        return false;
      }
      if (error === undefined) {
        this.updateToolResult(toolUseId, content, modelContent);
      } else {
        this.setToolError(toolUseId, error, content, modelOnly);
      }
      toolResultsMap.set(toolUseId, {
        type: MessageContentBlockType.ToolResult,
        toolUseId,
        content,
        isError: error !== undefined,
        ...(modelContent === undefined ? {} : { modelContent }),
        ...(modelOnly && { modelOnly }),
      });
      return true;
    };

    /**
     * Settle a call whose whole failure is one message: the model reads
     * `message` under the `Error:` envelope. `userMessage` is what the user
     * reads when it differs, for example a localized copy of a hook's English
     * reason.
     */
    const settleFromMessage = (
      toolUse: ToolUseItem,
      message: string,
      userMessage = message
    ): void => {
      settle(toolUse.id, {
        content: toolResultErrorMessage(message),
        error: userMessage,
      });
    };

    const recordPolicyRefusal = (
      toolUse: RefusedToolUse,
      error: unknown
    ): void => {
      if (batch.abortController.signal.aborted) return;
      if (error instanceof Error && error.name === 'ToolAbortError')
        throw error;
      const reason = error instanceof Error ? error.message : String(error);
      settleFromMessage(toolUse, reason);
      // A refusal is a decision like a preflight denial: without a rejected-
      // tool span the trace undercounts attempted tool calls.
      const sessionId = this.resolveSessionId();
      if (sessionId) {
        recordRejectedTool({
          sessionId,
          toolUseId: toolUse.id,
          toolName: toolUse.name,
          tool: toolUse.tool,
          input: toolUse.input,
          decisionSource: ToolDecisionSource.Policy,
        });
      }
      logInfo('[Tool] Tool call refused by policy', {
        name: toolUse.name,
        succeeded: false,
        modelId: getSessionService().getModel(),
      });
    };

    let hookTurnEnd: HookStopError | undefined;
    /**
     * A hook ended the turn. This only aborts the batch's signal: running
     * calls are cut off, later segments never start, and the calls this
     * leaves without a result read `cancellationMessage`. Unlike
     * `cancelAllTools` it claims no call, answers no pending confirmation and
     * kills no tracked process or background task. The end is reported beside
     * the results. After the user's cancel the hook's end is that cancellation
     * and reports nothing.
     */
    const endTurn = (error: HookStopError): void => {
      logInfo('[Tool] Hook ended the turn, keeping the batch results', {
        errorName: error.name,
      });
      wasCancelled = true;
      if (!batch.abortController.signal.aborted) {
        hookTurnEnd = error;
        batch.abortController.abort();
      }
    };

    /**
     * What the model reads for a call the batch cut off: the hook's reason
     * when a hook ended the turn, the turn's stop otherwise. The hook's text
     * takes its cancel prefix here and not from a translation: tool displays
     * match that prefix to show the call as cancelled instead of failed.
     */
    const cancellationMessage = (): string =>
      hookTurnEnd === undefined
        ? this.stoppedCallText()
        : `${TOOL_CANCELLED_PREFIX} ${getI18n().t(
            'common:toolExecution.cancelledByHookStop',
            { reason: hookTurnEnd.message }
          )}`;

    const filteredToolUses = toolUses;
    const approvedToolIds: string[] = [];
    const scriptToolsCalledDirectly = new Set<string>();
    const llmOnlyReminders: string[] = [];

    const recordCancelledTools = (cancelledToolIds: string[]): void => {
      const nonAutoDeniedCancelledToolIds = cancelledToolIds.filter(
        (id) => !this._delegatedAutoDeniedToolIds.has(id)
      );
      const isExec = getDroidRuntimeService().isNonInteractiveCLIMode();

      const isReadOnlyMode = getSessionService().isSpecMode();
      const llmToId = buildLlmidToIdMap();
      const allCancelledDueToReadOnlyMode =
        isReadOnlyMode &&
        nonAutoDeniedCancelledToolIds.length > 0 &&
        nonAutoDeniedCancelledToolIds.every((id) => {
          const toolUse = toolUses.find((tool) => tool.id === id);
          if (!toolUse) {
            return false;
          }
          const toolId = llmToId[toolUse.name] || toolUse.name;
          return isSpecModeRestrictedTool(toolId);
        });

      wasCancelled =
        wasCancelled ||
        (nonAutoDeniedCancelledToolIds.length > 0 &&
          !allCancelledDueToReadOnlyMode &&
          (!isExec || this._immediateExit));

      const cancelledTools = toolUses.filter((toolUse) =>
        cancelledToolIds.includes(toolUse.id)
      );

      cancelledTools.forEach((toolUse) => {
        if (toolResultsMap.has(toolUse.id)) {
          logWarn(
            '[Tool] Tool result already exists, skipping update (cancelled)',
            {
              toolId: toolUse.id,
              toolName: toolUse.name,
            }
          );
          return;
        }

        if (this._delegatedAutoDeniedToolIds.has(toolUse.id)) {
          settleFromMessage(
            toolUse,
            buildDelegatedDenialMessage({
              autonomyLevel: getSessionService().getAutonomyLevel(),
              toolUse,
            })
          );
          return;
        }

        const sandboxDenial = this._sandboxDenialMessages.get(toolUse.id);
        if (sandboxDenial) {
          settleFromMessage(toolUse, sandboxDenial);
          return;
        }

        const permissionFailureMessage =
          this._permissionRequestFailedToolIds.has(toolUse.id)
            ? this._permissionRequestFailureMessage
            : undefined;
        const execModeCancellationMessage =
          this.getExecModeCancellationMessage(toolUse);

        const toolId = llmToId[toolUse.name] || toolUse.name;
        // A decision that turned the call down, or a permission request that
        // failed, answered it before the hook spoke: it keeps that answer.
        const refused =
          permissionFailureMessage !== undefined ||
          (this._toolDecisions.has(toolUse.id) &&
            !approvedToolIds.includes(toolUse.id));

        if (isReadOnlyMode && isSpecModeRestrictedTool(toolId)) {
          settleFromMessage(toolUse, SPEC_MODE_FULL_ERROR);
        } else if (hookTurnEnd !== undefined && !refused) {
          settleFromMessage(toolUse, cancellationMessage());
        } else if (this.stopCause === InterruptReason.Shutdown) {
          // A shutdown answers no prompt: the cancel it gives a pending
          // approval and the abort that ends a pending permission request are
          // the stop, not a refusal, so what it cut off reads as interrupted.
          settleFromMessage(toolUse, TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT);
        } else if (toolUse.name === 'ExitSpecMode') {
          settleFromMessage(toolUse, EXIT_SPEC_MODE_REJECTED);

          if (this.updateAction) {
            this.updateAction({
              type: 'ADD_MESSAGE',
              role: MessageRole.System,
              content: EXIT_SPEC_MODE_REJECTED,
              options: {
                messageType: MessageType.SystemNotification,
                visibility: MessageVisibility.UserOnly,
              },
            });
          }
        } else if (getDroidRuntimeService().isNonInteractiveCLIMode()) {
          settleFromMessage(
            toolUse,
            permissionFailureMessage
              ? getI18n().t('common:toolExecution.cancelledWithReasonShort', {
                  reason: permissionFailureMessage,
                })
              : (execModeCancellationMessage ??
                  getI18n().t('common:toolExecution.cancelledByUserShort'))
          );
        } else {
          settleFromMessage(
            toolUse,
            permissionFailureMessage
              ? getI18n().t('common:toolExecution.cancelledWithReason', {
                  reason: permissionFailureMessage,
                })
              : getI18n().t('common:toolExecution.cancelledByUser')
          );
        }
      });
    };

    type ExecOneResult = {
      id: string;
      name: string;
      input: Record<string, unknown>;
      result: ToolResultContent | null;
      modelContent?: string;
      error: string | null;
      /** The user's copy of `error`, when it is worded differently. */
      userError?: string;
    } | null;

    const executeOne = async (
      toolUse: PreflightedToolUse
    ): Promise<ExecOneResult> => {
      if (toolResultsMap.has(toolUse.id)) {
        logWarn('[Tool] Tool result already exists', {
          toolId: toolUse.id,
          toolName: toolUse.name,
        });
        return null;
      }

      // Check if tool was cancelled before starting execution
      if (
        batch.abortController.signal.aborted &&
        !batch.committedToolIds.has(toolUse.id)
      ) {
        this._cancelledTools.add(toolUse.id);
      }

      if (this._cancelledTools.has(toolUse.id)) {
        logWarn('[Tool] Tool was cancelled, skipping execution', {
          toolId: toolUse.id,
          toolName: toolUse.name,
        });
        wasCancelled = true;

        return {
          id: toolUse.id,
          name: toolUse.name,
          input: toolUse.input,
          result: null,
          error: cancellationMessage(),
        };
      }

      const scriptOnlyDirectCall = isScriptOnlyTool(toolUse.name);
      let succeeded = false;
      let errorMessage: string | undefined;
      let toolResult: NonNullable<ExecOneResult>;
      const toolStartTime = Date.now();
      // Opened once the call starts; ended explicitly wherever the
      // outcome is, and unconditionally in the `finally` so cancellations and
      // rethrown aborts still close it (with no status).
      let toolSpan: ToolExecutionSpanHandle | undefined;

      try {
        this._runningTools.add(toolUse.id);
        let executionStarted = false;
        const handleExecutionStarted = (tool: FactoryTool) => {
          if (executionStarted || toolResultsMap.has(toolUse.id)) {
            return;
          }
          executionStarted = true;
          this._startedExecutionCount += 1;
          // Recorded only once dispatch reaches the tool, so the reminder
          // never claims a denied, cancelled, or unavailable call ran.
          if (scriptOnlyDirectCall) {
            scriptToolsCalledDirectly.add(toolUse.name);
          }
          // A deferred tool reached without ToolSearch is loaded from here
          // on when its load can be recorded, so the next request offers its
          // schema and the next Script binds it.
          if (tool.deferred) {
            getSessionService().preloadDeferredTools(this.resolveSessionId(), [
              exactSelector(tool),
            ]);
          }
          this.updateToolStatus?.(toolUse.id, ToolCallStatus.Executing);
          this.publishToolExecutionPhase(
            toolUse,
            ToolExecutionLifecyclePhase.Executing
          );
        };

        const handleToolUpdate = (update: unknown) => {
          if (!isStreamingUpdate(update)) {
            return;
          }

          if (this._cancelledTools.has(toolUse.id)) {
            return;
          }

          const normalizedUpdate: ToolStreamingUpdate = {
            ...update,
            timestamp: update.timestamp ?? Date.now(),
          };

          if (this.updateAction) {
            this.updateAction({
              type: 'UPDATE_TOOL_PROGRESS',
              id: toolUse.id,
              update: normalizedUpdate,
            });
          }

          this.onToolStreamingUpdate?.({
            toolId: toolUse.id,
            toolName: toolUse.name,
            update: normalizedUpdate,
          });
        };

        // Provide requestPermissionFn for sandbox prompts in TUI mode.
        // Always inject regardless of autonomy mode — sandbox violations
        // must always show an interactive prompt, even at Auto High.
        // In non-interactive (exec) mode, do NOT synthesize a TUI callback:
        // the sandbox guard auto-denies when requestPermissionFn is undefined.
        const isNonInteractive =
          getDroidRuntimeService().isNonInteractiveCLIMode();
        const requestPermissionFn = isNonInteractive
          ? this.context?.requestPermissionFn
          : (this.context?.requestPermissionFn ??
            this.createTuiRequestPermissionFn(messageId));

        const runTool = () =>
          executeTool(toolUse.name, toolUse.input, toolUse, {
            ...this.context,
            preToolUsePreflight: toolUse.preToolUsePreflight,
            requestPermissionFn,
            requestPermissionDecisionSource: this.context?.requestPermissionFn
              ? ToolDecisionSource.Delegated
              : ToolDecisionSource.User,
            toolCallId: toolUse.id,
            abortSignal: batch.abortController.signal,
            isCallCancelled: () => batch.cancelledToolIds.has(toolUse.id),
            updateAction: this.updateAction,
            onToolUpdate: handleToolUpdate,
            onExecutionStarted: handleExecutionStarted,
            onSideEffectCommitted: () => {
              batch.committedToolIds.add(toolUse.id);
              this._cancelledTools.delete(toolUse.id);
            },
            onRespondedBy: (respondedBy) => {
              this._respondedByByToolId.set(toolUse.id, respondedBy);
              // Tool calls dispatched later in the turn may act on the answer.
              addTurnContributors([respondedBy]);
            },
            onCancellationResultClaimed: () => {
              wasCancelled = true;
              batch.committedToolIds.add(toolUse.id);
              this._cancelledTools.delete(toolUse.id);
            },
            endTurnOnHookStop: endTurn,
            sandboxScopedReadPaths: this._sandboxScopedReadGrants.get(
              toolUse.id
            ),
            confirmationOutcome:
              toolUse.name === 'ExitSpecMode'
                ? this._exitSpecModeConfirmationOutcome
                : this._confirmationOutcomesByToolId.get(toolUse.id),
            // Set when the call's permission request was answered, which
            // happens before it executes; the call's own answers come later.
            confirmationRespondedBy: this._respondedByByToolId.get(toolUse.id),
            confirmationAutonomyLevel:
              this._confirmationAutonomyLevelsByToolId.get(toolUse.id),
            approvedConfirmation: this._approvedConfirmationsByToolId.get(
              toolUse.id
            ),
            exitSpecModeComment:
              toolUse.name === 'ExitSpecMode'
                ? this._exitSpecModeComment
                : undefined,
            editedSpecContent:
              toolUse.name === 'ExitSpecMode'
                ? this._exitSpecModeEditedContent
                : undefined,
            missionProposalComment:
              toolUse.name === 'ProposeMission'
                ? this._missionProposalComment
                : undefined,
          });
        const sessionId = this.resolveSessionId();
        // Read before the call joins the file-edit queue and again right
        // before dispatch, with the effective input: the session can stop or
        // enter Spec Mode after approval, including while an approved edit
        // waits in that queue. A refused call changes nothing, opens no
        // execution span, and is recorded as a policy rejection.
        const mayStart = () => {
          if (batch.abortController.signal.aborted) {
            throw new ToolAbortError();
          }
          return isToolAllowedInSpecMode(toolUse.name, toolUse.input);
        };
        const startTool = async () => {
          if (!mayStart()) return undefined;
          // `toolUse.input` is the preflighted effective input, including any
          // accepted hook rewrite. Conversation state is a streaming display
          // mirror and is never read here: an optimistic partial parse must
          // not outrank finalized, policy-checked arguments.
          if (sessionId) {
            toolSpan = startToolExecution({
              sessionId,
              toolUseId: toolUse.id,
              toolName: toolUse.name,
              tool: toolUse.tool,
              input: toolUse.input,
              ...this.toolDecisionFor(toolUse.id),
              scriptOnlyDirectCall,
            });
          }
          // Update SRT's domain prompt delegate so Execute tool's network
          // requests can trigger interactive prompts through the proxy.
          // Daemon (Hackbot ADR-0003): an airgapped session has no network to
          // ask for, and nobody answers its prompts; with no delegate a domain
          // ask is refused at once rather than after DOMAIN_PROMPT_TIMEOUT_MS.
          setSandboxDomainRequestFn(
            isHackbotAirgapSession() ? null : (requestPermissionFn ?? null)
          );
          return await runTool();
        };
        // Script edits queue per session rather than per batch, so a direct
        // edit joins that queue or it can race a Script's edit of the same
        // file, including a Script that outlived a switch to direct tools.
        // A direct edit queues only to run, its prompt already answered, but
        // may wait in line on a Script edit's start-time prompt. The queue
        // waits for the edit even after the turn stops waiting for it, and
        // the abort race below also covers the time spent in line.
        const output = mayStart()
          ? await this.raceToolWithBatchAbort(
              batch,
              toolUse.id,
              sessionId
                ? serializeIfFileMutation(sessionId, toolUse.tool, startTool)
                : startTool()
            )
          : undefined;
        if (output === undefined) {
          recordPolicyRefusal(toolUse, SPEC_MODE_FULL_ERROR);
          return null;
        }
        const { content: result, modelContent } = output;

        // Reset state after ExitSpecMode execution
        if (toolUse.name === 'ExitSpecMode') {
          this._exitSpecModeComment = undefined;
          this._exitSpecModeEditedContent = undefined;
          this.keypressCallbacks?.setExitSpecModeComment(undefined);
        }

        // Reset edit mode flag after ProposeMission execution
        if (toolUse.name === 'ProposeMission') {
          this._missionProposalComment = undefined;
          this.keypressCallbacks?.setMissionProposalComment(undefined);
        }

        recordToolExecutionMetrics({
          toolName: toolUse.name,
          latencyMs: Date.now() - toolStartTime,
          succeeded: true,
          surface: ToolExecutionSurface.Direct,
          ...toolMetricsSessionAttributes(),
        });

        succeeded = true;

        // Check if tool was cancelled during execution
        if (this._cancelledTools.has(toolUse.id)) {
          logWarn(
            '[Tool] Tool was cancelled during execution, discarding result',
            {
              toolId: toolUse.id,
              toolName: toolUse.name,
            }
          );
          wasCancelled = true;

          return {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: null,
            error: cancellationMessage(),
          };
        }

        if (toolUse.name === 'ProposeMission') {
          const parsedResult = parseProposeMissionResult(result);
          if (parsedResult?.accepted && parsedResult.missionDir) {
            llmOnlyReminders.push(
              getMissionApprovalReminder(parsedResult.missionDir)
            );
          }
        }

        // Check again if tool was cancelled before running PostToolUse hooks
        if (this._cancelledTools.has(toolUse.id)) {
          logWarn(
            '[Tool] Tool was cancelled before PostToolUse hooks, skipping hooks',
            {
              toolId: toolUse.id,
              toolName: toolUse.name,
            }
          );
          wasCancelled = true;

          return {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: null,
            error: cancellationMessage(),
          };
        }

        // Execute PostToolUse hooks
        const hookResult = await runPostToolUseHooks({
          toolName: toolUse.name,
          toolInput: toolUse.input,
          toolResponse: result,
          tool: toolUse.tool,
          context: {
            ...this.context,
            updateAction: this.updateAction,
            toolCallId: toolUse.id,
            abortSignal: batch.abortController.signal,
          },
        });

        if (
          !batch.committedToolIds.has(toolUse.id) &&
          (this._cancelledTools.has(toolUse.id) ||
            batch.abortController.signal.aborted)
        ) {
          logWarn(
            '[Tool] Tool was cancelled during PostToolUse hooks, discarding result',
            {
              toolId: toolUse.id,
              toolName: toolUse.name,
            }
          );
          wasCancelled = true;

          return {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: null,
            error: cancellationMessage(),
          };
        }

        // A hook that ends the turn does not take back the result this tool
        // produced.
        if (hookResult.hookStop) {
          endTurn(hookResult.hookStop);
        }

        llmOnlyReminders.push(...hookResult.llmReminders);

        toolSpan?.end({ result });

        toolResult = {
          id: toolUse.id,
          name: toolUse.name,
          input: toolUse.input,
          result,
          ...(modelContent === undefined ? {} : { modelContent }),
          error: null,
        };
      } catch (toolError) {
        this._runningTools.delete(toolUse.id);

        const errorName = toolError instanceof Error ? toolError.name : '';

        // 1. ToolAbortError: a tool aborted (e.g. user cancelled an AskUser
        // prompt). Treat it as a cancellation that ends the turn even when the
        // batch was not aborted, so the agent loop stops rather than feeding a
        // recoverable error result back to the model, and calls that have not
        // started yet never run.
        if (errorName === 'ToolAbortError') {
          wasCancelled = true;
          batch.abortController.abort();

          return {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: null,
            error: cancellationMessage(),
          };
        }

        // 2. ToolExecutionControlError
        if (errorName === 'ToolExecutionControlError') {
          recordToolExecutionMetrics({
            toolName: toolUse.name,
            latencyMs: Date.now() - toolStartTime,
            succeeded: false,
            surface: ToolExecutionSurface.Direct,
            ...toolMetricsSessionAttributes(),
          });

          errorMessage =
            toolError instanceof Error ? toolError.message : String(toolError);

          if (this.updateAction) {
            this.updateAction({
              type: 'ADD_MESSAGE',
              role: MessageRole.System,
              content: getI18n().t('errors:agent.toolExecutionError', {
                message: errorMessage,
              }),
              options: { visibility: MessageVisibility.UserOnly },
            });
          }

          toolSpan?.end({ errorMessage, errorType: errorName });

          toolResult = {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: null,
            error: errorMessage,
          };

          logInfo('[Tool] Tool execution blocked by hook', {
            name: toolUse.name,
            succeeded: false,
            modelId: getSessionService().getModel(),
          });

          return toolResult;
        }

        // Check if tool was cancelled during execution
        if (this._cancelledTools.has(toolUse.id)) {
          logWarn(
            '[Tool] Tool was cancelled during execution (error path), discarding error',
            {
              toolId: toolUse.id,
              toolName: toolUse.name,
            }
          );
          wasCancelled = true;

          return {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: null,
            error: cancellationMessage(),
          };
        }

        recordToolExecutionMetrics({
          toolName: toolUse.name,
          latencyMs: Date.now() - toolStartTime,
          succeeded: false,
          surface: ToolExecutionSurface.Direct,
          ...toolMetricsSessionAttributes(),
        });

        errorMessage =
          toolError instanceof Error
            ? toolError.message
            : getI18n().t('common:toolExecution.unknownError');
        const userErrorMessage =
          errorName === 'ToolFeedbackError' &&
          toolError instanceof Error &&
          'userMessage' in toolError &&
          typeof toolError.userMessage === 'string'
            ? toolError.userMessage
            : errorMessage;
        const parsedErrorValue =
          errorName === 'ToolFeedbackError' &&
          toolError instanceof Error &&
          'value' in toolError &&
          toolError.value !== undefined
            ? ToolResultSchema.safeParse({
                type: MessageContentBlockType.ToolResult,
                toolUseId: toolUse.id,
                content: toolError.value,
                isError: true,
              })
            : undefined;
        const errorValue =
          parsedErrorValue?.success === true
            ? (parsedErrorValue.data.content ?? null)
            : null;
        const scriptFailure =
          toolError instanceof ToolFeedbackError
            ? toolError.scriptFailure
            : toolError instanceof ScriptRunError
              ? toolError.failure()
              : undefined;
        toolSpan?.end({
          errorMessage,
          errorType: errorName || ToolSpanErrorType.ToolError,
          ...(scriptFailure ? { scriptFailure } : {}),
        });

        // The model reads the call's own message (`errorMessage`), under the
        // envelope when the call produced no content of its own; a
        // ToolFeedbackError may word the user's copy differently.
        toolResult = {
          id: toolUse.id,
          name: toolUse.name,
          input: toolUse.input,
          result: errorValue,
          error: errorMessage ?? null,
          ...(userErrorMessage === errorMessage
            ? {}
            : { userError: userErrorMessage }),
        };
      } finally {
        this._runningTools.delete(toolUse.id);
        // No-op when an outcome already closed the span; a cancelled or
        // rethrown run reaches here with the span still open and ends it
        // without a status.
        toolSpan?.end();
        logInfo('[Tool] Tool execution', {
          name: toolUse.name,
          succeeded,
          modelId: getSessionService().getModel(),
        });
      }

      return toolResult;
    };

    const storeExecResult = async (execResult: ExecOneResult) => {
      if (!execResult) return;

      const settled = settle(execResult.id, {
        content:
          execResult.result ??
          (execResult.error === null
            ? ''
            : toolResultErrorMessage(execResult.error)),
        modelContent: execResult.modelContent,
        ...(execResult.error === null
          ? {}
          : { error: execResult.userError ?? execResult.error }),
      });
      if (!settled) return;
      if (
        execResult.error === null &&
        TERMINAL_CHILD_OUTCOME_TOOL_NAMES.has(execResult.name)
      ) {
        shouldStopAfterTools = true;
      }

      // Add system message after ExitSpecMode tool completes
      if (execResult.name === 'ExitSpecMode') {
        if (execResult.error !== null) {
          if (this.updateAction) {
            this.updateAction({
              type: 'ADD_MESSAGE',
              role: MessageRole.System,
              content: getI18n().t(
                'common:specModeConfirmation.failedToFinishSpec',
                { error: execResult.error }
              ),
              options: {
                messageType: MessageType.SystemNotification,
                visibility: MessageVisibility.UserOnly,
              },
            });
          }
        } else if (execResult.result) {
          try {
            let resultObj: ExitSpecModeResult | null = null;

            if (typeof execResult.result === 'string') {
              try {
                resultObj = JSON.parse(execResult.result);
              } catch {
                // Not JSON, skip
              }
            } else if (
              typeof execResult.result === 'object' &&
              execResult.result !== null &&
              'approved' in execResult.result &&
              'filePath' in execResult.result
            ) {
              resultObj = execResult.result as unknown as ExitSpecModeResult;
            }

            logInfo('[Tool] ExitSpecMode storeExecResult', {
              found: !!resultObj,
              isUpdate: !!this.updateAction,
              // eslint-disable-next-line factory/no-nested-log-metadata -- spec-mode result flags consumed as a unit
              value: {
                approved: resultObj?.approved,
                isEdited: resultObj?.isEdited,
              },
            });

            if (resultObj && resultObj.approved) {
              const isNewSessionHandoff = Boolean(
                resultObj.handoff?.isNewSession && resultObj.handoff.plan
              );
              // A handed-off plan is implemented in the new session; telling
              // this session to proceed makes any later turn here build it too.
              if (!isNewSessionHandoff) {
                llmOnlyReminders.push(
                  resultObj.isEdited
                    ? getSystemExitSpecModeEditMessage()
                    : getSystemExitSpecModeMessage()
                );
              }

              if (resultObj.handoff?.isNewSession && resultObj.handoff.plan) {
                shouldStopAfterTools = true;

                const handoffAutonomyLevel =
                  this._exitSpecModeConfirmationOutcome &&
                  isNewSessionOutcome(this._exitSpecModeConfirmationOutcome)
                    ? newSessionOutcomeToAutonomyLevel(
                        this._exitSpecModeConfirmationOutcome
                      )
                    : AutonomyLevel.Off;

                specHandoffPayload = {
                  plan: resultObj.handoff.plan,
                  title: resultObj.handoff.title,
                  filePath: resultObj.filePath,
                  userComment:
                    resultObj.userComment ?? resultObj.handoff.userComment,
                  autonomyLevel: handoffAutonomyLevel,
                };
              } else if (
                resultObj.isEdited &&
                resultObj.editStatus === 'in_progress'
              ) {
                shouldStopAfterTools = true;
              } else {
                // Regular spec approval (not new-session handoff):
                // Switch interaction mode from Spec to Auto so the agent continues
                const sessionService = getSessionService();
                if (sessionService.isSpecMode()) {
                  sessionService.setInteractionMode(DroidInteractionMode.Auto);
                }
              }

              if (execResult.name === 'ExitSpecMode') {
                this._exitSpecModeConfirmationOutcome = undefined;
              }
            }
          } catch (error) {
            logWarn(
              '[Tool] Failed to process ExitSpecMode result for system message',
              {
                error,
              }
            );
          }
        }
      }
    };

    const executeApprovedTools = async (
      approvedTools: PreflightedToolUse[]
    ) => {
      if (approvedTools.length === 0) {
        return;
      }

      const approvedToolsById = new Map(
        approvedTools.map((toolUse) => [toolUse.id, toolUse])
      );
      const executeApprovedTool = (toolUse: ToolUseItem) => {
        const approvedTool = approvedToolsById.get(toolUse.id);
        if (!approvedTool) {
          throw new MetaError('Missing preflight for approved tool', {
            toolId: toolUse.id,
          });
        }
        return executeOne(approvedTool);
      };
      const segments = segmentToolUsesForExecution(approvedTools);
      await segments.reduce<Promise<void>>(async (prev, seg) => {
        await prev;
        if (seg.parallel.length > 0) {
          // Each call settles as it ends, so a sibling still running (or one
          // that aborts the batch) cannot hold back or drop its result.
          await Promise.all(
            seg.parallel.map(async (toolUse) =>
              storeExecResult(await executeApprovedTool(toolUse))
            )
          );
        }
        if (seg.sequential) {
          const result = await executeApprovedTool(seg.sequential);
          await storeExecResult(result);
        }
      }, Promise.resolve());
    };

    const recordPreflightDenial = (
      toolUse: ToolUseItem,
      {
        reason,
        userReason = reason,
        modelOnly,
        notifyUser = !modelOnly,
      }: PreToolUsePreflightDenial
    ): void => {
      // `reason` is model-facing prose and `userReason` the user's, so the two
      // surfaces differ by wording, not by envelope.
      settle(toolUse.id, {
        content: toolResultErrorMessage(reason),
        error: userReason,
        modelOnly,
      });
      if (notifyUser && this.updateAction) {
        this.updateAction({
          type: 'ADD_MESSAGE',
          role: MessageRole.System,
          content: getI18n().t('errors:agent.toolExecutionError', {
            message: userReason,
          }),
          options: { visibility: MessageVisibility.UserOnly },
        });
      }
      logInfo('[Tool] Tool execution denied by preflight hook', {
        name: toolUse.name,
        succeeded: false,
        modelId: getSessionService().getModel(),
      });
    };

    // Admission is the one lookup for a call. The registration it returns is
    // what every later check and the executor receive, so a registration that
    // appears while a sibling awaits approval cannot run under this segment's
    // decisions. A refused call gets its result here and never reaches a
    // hook, a sandbox prompt or a confirmation.
    const admitSegment = async (
      segmentToolUses: ToolUseItem[]
    ): Promise<DispatchToolUse[]> => {
      const admissions = await Promise.all(
        segmentToolUses
          .filter((toolUse) => !toolResultsMap.has(toolUse.id))
          .map(async (toolUse) => {
            try {
              return {
                ...toolUse,
                ...(await admitToolUse(toolUse, {
                  ...this.context,
                  advertisedMcpTools: batch.advertisedMcpTools,
                  abortSignal: batch.abortController.signal,
                })),
                ...(await this.scriptBindingsFor(
                  toolUse.name,
                  batch.advertisedMcpTools
                )),
              };
            } catch (error) {
              // Leave the result to the batch's cancellation accounting, not
              // the policy-refusal path, regardless of the abort reason type.
              recordPolicyRefusal(toolUse, error);
              return undefined;
            }
          })
      );
      return admissions.filter((toolUse) => toolUse !== undefined);
    };

    const runPreflightForSegment = async (
      segmentToolUses: DispatchToolUse[]
    ): Promise<PreflightedToolUse[]> => {
      if (batch.abortController.signal.aborted) {
        return [];
      }

      const isNonInteractive =
        getDroidRuntimeService().isNonInteractiveCLIMode();
      const requestPermissionFn = isNonInteractive
        ? this.context?.requestPermissionFn
        : (this.context?.requestPermissionFn ??
          this.createTuiRequestPermissionFn(messageId));

      const preflightResults = await Promise.all(
        segmentToolUses.map(async (toolUse) => {
          // Command policy (input shape, blocklist, then missing risk params) runs inside
          // the shared preflight; its typed denials carry
          // `tool.decision_source: policy` through the same result shape as
          // hook denials.
          try {
            const context = {
              ...this.context,
              requestPermissionFn,
              updateAction: this.updateAction,
              toolCallId: toolUse.id,
              abortSignal: batch.abortController.signal,
            };
            const preflight = await runSingleToolPolicyPreflight({
              toolName: toolUse.name,
              toolInput: toolUse.input,
              tool: toolUse.tool,
              surface: ToolExecutionSurface.Direct,
              context,
            });
            const scriptRefusal =
              preflight.kind !== 'deny' && toolUse.scriptBindings
                ? await refuseScriptCallBeforePrompt(
                    buildToolDependencies(
                      context,
                      context.confirmationAutonomyLevel
                    ),
                    preflight.effectiveInput,
                    toolUse.scriptBindings
                  )
                : undefined;
            if (scriptRefusal) {
              return {
                toolUse,
                preflight: {
                  kind: 'deny' as const,
                  reason: scriptRefusal,
                  modelOnly: true,
                  source: ToolDecisionSource.Policy,
                },
              };
            }

            // Only an accepted hook rewrite yields a new effective input; a
            // denial carries none, so the live card keeps the model's input.
            if (
              preflight.kind !== 'deny' &&
              preflight.effectiveInput !== toolUse.input
            ) {
              this.updateToolCallInput?.(toolUse.id, preflight.effectiveInput);
              logInfo('[Tool] Tool input modified by preflight hook', {
                toolId: toolUse.id,
                toolName: toolUse.name,
              });
              const sessionId = this.resolveSessionId();
              if (sessionId) {
                agentEventBus.emit(AgentEvent.ToolCallProgress, {
                  id: toolUse.id,
                  partialInput: preflight.effectiveInput,
                  replaceInput: true,
                  sessionId,
                });
              }
            }

            return { toolUse, preflight };
          } catch (error) {
            const errorName = error instanceof Error ? error.name : '';
            if (errorName === 'ToolAbortError') {
              return { toolUse, cancelled: true as const };
            }
            if (errorName !== 'ToolExecutionControlError') {
              throw error;
            }

            return {
              toolUse,
              preflight: {
                kind: 'deny' as const,
                reason: error instanceof Error ? error.message : String(error),
              },
            };
          }
        })
      );

      const preflightedToolUses: PreflightedToolUse[] = [];
      for (const preflightResult of preflightResults) {
        const { toolUse } = preflightResult;
        if ('cancelled' in preflightResult) {
          wasCancelled = true;
          settleFromMessage(toolUse, cancellationMessage());
          continue;
        }

        const { preflight } = preflightResult;
        if (preflight.kind === 'deny') {
          recordPreflightDenial(toolUse, preflight);
          // A preflight denial is a decision like an approver's "no": without
          // a rejected-tool span the trace undercounts attempted tool calls.
          const sessionId = this.resolveSessionId();
          if (sessionId) {
            recordRejectedTool({
              sessionId,
              toolUseId: toolUse.id,
              toolName: toolUse.name,
              tool: toolUse.tool,
              input: toolUse.input,
              decisionSource: preflight.source ?? ToolDecisionSource.Hook,
            });
          }
          continue;
        }
        preflightedToolUses.push({
          ...toolUse,
          input: preflight.effectiveInput,
          preToolUsePreflight: preflight,
        });
      }
      return preflightedToolUses;
    };

    const executePreflightedSegment = async (
      segmentToolUses: ToolUseItem[]
    ): Promise<void> => {
      if (batch.abortController.signal.aborted) {
        recordCancelledTools(segmentToolUses.map((tool) => tool.id));
        return;
      }

      // A refused call already holds its answer; only an admitted call the
      // gate below turns away counts as cancelled.
      const admittedToolUses = await admitSegment(segmentToolUses);
      // Earlier tools and permission prompts can outlive a mode toggle. Gate
      // each segment using live state rather than filtering the whole batch.
      const allowedToolUses = await this.prepareToolUsesForConfirmation(
        admittedToolUses,
        messageId,
        batch.abortController.signal
      );
      const allowedToolIds = new Set(allowedToolUses.map((tool) => tool.id));
      if (
        admittedToolUses.some((tool) =>
          this._sandboxDenialMessages.has(tool.id)
        )
      ) {
        wasCancelled =
          wasCancelled ||
          !getDroidRuntimeService().isNonInteractiveCLIMode() ||
          this._immediateExit;
      }
      recordCancelledTools(
        admittedToolUses
          .filter((tool) => !allowedToolIds.has(tool.id))
          .map((tool) => tool.id)
      );
      const preflightedToolUses = await runPreflightForSegment(allowedToolUses);
      const autoApprovedToolUses = preflightedToolUses.filter(
        (toolUse) => toolUse.preToolUsePreflight.kind === 'allow-bypass'
      );
      const autoApprovedToolIds = autoApprovedToolUses.map(
        (toolUse) => toolUse.id
      );
      for (const toolUse of autoApprovedToolUses) {
        this.recordToolDecisions([toolUse.id], {
          decisionSource:
            toolUse.preToolUsePreflight.source ?? ToolDecisionSource.Hook,
        });
      }
      const confirmationCandidates = preflightedToolUses
        .filter((toolUse) => toolUse.preToolUsePreflight.kind === 'proceed')
        .map(
          ({
            id,
            name,
            input,
            tool,
            executor,
            mcpInvocation,
            scriptBindings,
          }) => ({
            id,
            name,
            input,
            tool,
            executor,
            mcpInvocation,
            scriptBindings,
          })
        );
      const confirmedToolIds =
        confirmationCandidates.length > 0
          ? await this.requestConfirmationForToolUses(
              confirmationCandidates,
              messageId,
              batch,
              recordPolicyRefusal
            )
          : [];
      const segmentApprovedToolIds = [
        ...autoApprovedToolIds,
        ...confirmedToolIds,
      ];
      this.recordRejectedToolSpans(
        confirmationCandidates.filter(
          (toolUse) => !toolResultsMap.has(toolUse.id)
        ),
        segmentApprovedToolIds,
        batch
      );
      approvedToolIds.push(...segmentApprovedToolIds);
      await executeApprovedTools(
        preflightedToolUses.filter((toolUse) =>
          segmentApprovedToolIds.includes(toolUse.id)
        )
      );
    };

    const hasApprovalProposal = filteredToolUses.some(
      (toolUse) =>
        toolUse.name === 'ExitSpecMode' || toolUse.name === 'ProposeMission'
    );
    const filteredSegments = segmentToolUsesByConcurrency(filteredToolUses);
    let orderedSegments = runHumanInputFirst(filteredSegments);
    if (hasApprovalProposal) {
      // Orders segments; confirmation failures are per-call refusals. Classifies
      // with the tools the batch starts with, since a segment admits its own
      // after earlier segments ran. A call that resolves to nothing now stays
      // behind the proposal: approving it can switch the model, and with it
      // which file tools are enabled, so its admission is decided after the
      // proposal's. A call preflight will deny for its shape never reaches a
      // prompt and keeps its place.
      const unresolvedToolUseIds = new Set<string>();
      const repaired = withRepairedInputs(filteredToolUses, this.context);
      const classified = await Promise.all(
        repaired.map(async (toolUse) => {
          const tool = getDispatchableTool(toolUse.name, this.context);
          if (!tool) {
            unresolvedToolUseIds.add(toolUse.id);
            return [];
          }
          if (denyInvalidToolInput(toolUse.name, toolUse.input, tool)) {
            return [];
          }
          try {
            return [
              {
                ...toolUse,
                tool,
                ...(await this.scriptBindingsFor(
                  toolUse.name,
                  batch.advertisedMcpTools
                )),
              },
            ];
          } catch (error) {
            recordPolicyRefusal({ ...toolUse, tool }, error);
            return [];
          }
        })
      );
      const confirmationBatch = await getToolConfirmationInfo(
        classified.flat(),
        {
          abortSignal: batch.abortController.signal,
          sessionId: this.resolveSessionId(),
        },
        recordPolicyRefusal
      );
      const confirmationToolIds = new Set(
        confirmationBatch.toolUses.map((info) => info.toolUseId)
      );
      orderedSegments = orderSegmentsForProposalPhases(
        orderedSegments,
        (toolUse) =>
          unresolvedToolUseIds.has(toolUse.id) ||
          confirmationToolIds.has(toolUse.id)
      );
    }

    try {
      for (const segment of orderedSegments) {
        if (segment.parallel.length > 0) {
          await executePreflightedSegment(segment.parallel);
        }

        if (segment.sequential) {
          await executePreflightedSegment([segment.sequential]);
        }
      }
    } catch (error) {
      // A PreToolUse hook ended the turn before its call ran. The calls left
      // without a result settle below instead of the end escaping past the
      // results the batch owes.
      if (!(error instanceof HookStopError)) {
        throw error;
      }
      endTurn(error);
    }

    const cancelledToolIds = Array.from(
      new Set([
        ...Array.from(batch.toolIds).filter(
          (id) => !approvedToolIds.includes(id)
        ),
        ...approvedToolIds.filter((id) => this._cancelledTools.has(id)),
      ])
    ).filter((id) => !toolResultsMap.has(id));
    recordCancelledTools(cancelledToolIds);

    // Results answer in request order however the segments ran.
    const toolResults = toolUses.flatMap((toolUse) => {
      const result = toolResultsMap.get(toolUse.id);
      if (!result) return [];
      const respondedBy = this._respondedByByToolId.get(toolUse.id);
      return [respondedBy ? { ...result, respondedBy } : result];
    });
    if (scriptToolsCalledDirectly.size > 0) {
      llmOnlyReminders.push(
        wrapInSystemReminder(
          getScriptToolsCalledDirectlyText([...scriptToolsCalledDirectly])
        )
      );
    }
    return {
      results: toolResults,
      wasCancelled,
      permissionRejected: this._permissionRejectionEndedTurn,
      shouldStopAfterTools,
      specHandoffPayload,
      ...(llmOnlyReminders.length === 0 ? {} : { llmOnlyReminders }),
      ...(hookTurnEnd === undefined ? {} : { hookTurnEnd }),
    };
  }

  private publishToolExecutionPhase(
    toolUse: ToolUseItem,
    phase: ToolExecutionLifecyclePhase
  ): void {
    this.updateToolExecutionPhase?.(toolUse.id, phase);

    const sessionId = this.resolveSessionId();
    if (!sessionId) {
      return;
    }

    agentEventBus.emit(AgentEvent.ToolExecutionPhaseChanged, {
      toolUseId: toolUse.id,
      toolName: toolUse.name,
      phase,
      sessionId,
    });
  }

  async executeTools(
    toolUses: ToolUseItem[],
    messageId: string,
    toolResultPublicationAborted: AbortSignal | undefined,
    advertisedMcpTools: AdvertisedMcpTools,
    replaysPendingCalls = false
  ): Promise<ToolBatchExecutionResult> {
    const batchToolIds = toolUses.map((toolUse) => toolUse.id);
    const batch = this.resetBatchExecutionState(
      batchToolIds,
      advertisedMcpTools
    );
    for (const toolUse of toolUses) {
      this.publishToolExecutionPhase(
        toolUse,
        ToolExecutionLifecyclePhase.Queued
      );
    }

    try {
      const previousContext = this.context;
      this.context = {
        ...previousContext,
        toolResultPublicationAborted,
        replaysPendingCall: replaysPendingCalls,
      };
      try {
        return await this.executeToolBatch(toolUses, messageId, batch);
      } finally {
        this.context = previousContext;
      }
    } finally {
      this.cleanupBatchExecutionState(batch);
    }
  }

  /**
   * Settle with the tool's own outcome, but stop waiting after a batch
   * abort so an executor that ignores the abort signal (e.g. an in-flight
   * MCP call) cannot wedge the turn. The grace period lets cooperative
   * executors settle or claim their cancellation result (the claim marks
   * the tool committed); a committed tool is exempt and keeps running to
   * publish its final result. An exiting process has no later turn to
   * settle for, so the grace ends with the exit: the tool is recorded
   * cancelled before the process (or its owner) is gone, however long its
   * executor takes to stop (a Windows process-tree kill takes hundreds of
   * ms).
   */
  private raceToolWithBatchAbort<T>(
    batch: ToolBatchExecutionState,
    toolUseId: string,
    toolPromise: Promise<T>
  ): Promise<T> {
    const signal = batch.abortController.signal;
    const exitSignal = getShutdownCoordinator().exitSignal;
    return new Promise<T>((resolve, reject) => {
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const abandon = () => {
        if (!batch.committedToolIds.has(toolUseId)) {
          reject(new ToolAbortError());
        }
      };
      const onAbort = () => {
        if (exitSignal.aborted) {
          // A microtask, so an executor's own abort listener can still claim
          // its cancellation result first.
          queueMicrotask(abandon);
          return;
        }
        graceTimer = setTimeout(abandon, TOOL_ABORT_SETTLE_GRACE_MS);
        exitSignal.addEventListener('abort', abandon, { once: true });
      };
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
        exitSignal.removeEventListener('abort', abandon);
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      toolPromise.then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error) => {
          cleanup();
          reject(error);
        }
      );
      if (signal.aborted) {
        onAbort();
      }
    });
  }

  /**
   * The result a call cut off by its turn's stop, if any, reports. Readers
   * recognize an interrupted call by the verbatim persisted literal, so only
   * a user's stop is localized.
   */
  private stoppedCallText(): string {
    const cause = this.stopCause;
    switch (cause) {
      case InterruptReason.User:
        return getI18n().t('common:toolExecution.cancelledByUser');
      case InterruptReason.Shutdown:
        return TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT;
      default:
        return assertNever(cause);
    }
  }

  /** The cause of the turn's stop; a cancel with none recorded is the user's. */
  private get stopCause(): InterruptReason {
    return this.context?.interruptReason?.() ?? InterruptReason.User;
  }

  /**
   * Cancel the active batch and return every tool id it owns. After the abort
   * the batch settles each of them itself: committed tools through their own
   * run, the rest (a tool still waiting for approval, running, or in its
   * PostToolUse hook included) through its cancelled results, so no other
   * writer should give them a result.
   */
  async cancelAllTools(): Promise<ReadonlySet<string>> {
    const sessionId =
      this.context?.sessionId ||
      getSessionService().getCurrentSessionId() ||
      undefined;

    const batch = this._activeBatch;
    const cancellableToolIds = batch
      ? this.getCancellableToolIds().filter(
          (toolId) =>
            batch.toolIds.has(toolId) && !batch.committedToolIds.has(toolId)
        )
      : [];
    cancellableToolIds.forEach((toolId) => {
      this._cancelledTools.add(toolId);
      batch?.cancelledToolIds.add(toolId);
    });

    // Cancel any pending confirmations by emitting empty response
    const pending = this._pendingConfirmation;
    if (pending) {
      agentEventBus.emit(AgentEvent.PermissionResponse, {
        requestId: pending.requestId,
        approvedToolIds: [],
        sessionId: sessionId ?? 'unknown',
      });
    }

    // Abort the batch controller to signal all running tools
    batch?.abortController.abort();

    const runningToolIds = batch
      ? Array.from(this._runningTools).filter(
          (toolId) =>
            batch.toolIds.has(toolId) && !batch.committedToolIds.has(toolId)
        )
      : [];

    // Kill processes and terminals in background (fire-and-forget)
    // This avoids blocking cancellation on slow process cleanup
    const terminalService = getTerminalService();
    void Promise.allSettled(
      runningToolIds.flatMap((toolId) => [
        processTracker.killToolProcesses(toolId, 'SIGTERM'),
        terminalService.killByToolId(toolId),
      ])
    );

    try {
      await backgroundTaskManager.killAllTasks(sessionId, process.pid);
    } catch (error) {
      logWarn('[Tool] Failed to kill background tasks', {
        sessionId,
        cause: error,
      });
    }
    return new Set(batch?.toolIds);
  }
}
