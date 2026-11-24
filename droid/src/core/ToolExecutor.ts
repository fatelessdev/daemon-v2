import { STRUCTURED_OUTPUT_TOOL_LLM_ID } from '@factory/droid-core/tools/definitions/cli/constants';
import { TOOL_ERROR_PREFIX } from '@factory/droid-core/tools/utils/constants';
import {
  SandboxOperationType,
  ToolConfirmationOutcome,
  ToolConfirmationType,
  ToolExecutionLifecyclePhase,
  type ScriptToolConfirmationDetails,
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
  AutonomyMode,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import {
  isNewSessionOutcome,
  newSessionOutcomeToAutonomyLevel,
} from '@factory/utils';
import { toolResultText } from '@factory/utils/messages';
import { hasSubagentSessionTag } from '@factory/utils/session';

import { resolveConfirmationAutonomyLevel } from '@/agent/autonomy';
import {
  getSystemExitSpecModeEditMessage,
  getSystemExitSpecModeMessage,
  getToolConfirmationInfo,
  isScriptConfirmation,
  persistMcpConfirmationOutcome,
  processConfirmationOutcome,
} from '@/agent/tool-confirmation';
import {
  admitToolCall,
  denyInvalidToolInput,
  executeTool,
  getDispatchableTool,
  getToolSandboxViolations,
  isScriptOnlyTool,
  isToolAllowedInSpecMode,
  runSingleToolPolicyPreflight,
} from '@/agent/tools';
import type {
  AdmittedTool,
  ApprovedSpecNewSessionPayload,
  ExitSpecModeResult,
  PermissionResponse,
  PreToolUsePreflightDenial,
  ResolvedPermissionResponse,
  PreToolUsePreflightResult,
  ToolExecutionContext,
} from '@/agent/types';
import {
  SPEC_MODE_FULL_ERROR_WITH_PREFIX,
  EXIT_SPEC_MODE_REJECTED,
  ERROR_PREFIX,
  INVALID_TOOL_ARGUMENTS_REJECTION,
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
import {
  ToolCallStatus,
  HookEventName,
  MessageRole,
  MessageType,
} from '@/hooks/enums';
import {
  AgentAbortError,
  HookStopError,
  ToolFeedbackError,
} from '@/hooks/errors';
import {
  orderSegmentsForProposalPhases,
  runHumanInputFirst,
  segmentToolUsesByConcurrency,
  segmentToolUsesForExecution,
  buildLlmidToIdMap,
  FILE_MOD_TOOL_IDS,
  serializeIfFileMutation,
} from '@/hooks/segmentToolUsesByConcurrency';
import { ToolExecutionResult, ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { ScriptRunError } from '@/repl/worker/errors';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { handleAllowAlways } from '@/sandbox/allowAlwaysPersistence';
import { SandboxPromptResult } from '@/sandbox/enums';
import { isHackbotAirgapSession } from '@/sandbox/hackbotAirgap';
import {
  setSandboxDomainRequestFn,
  requestSandboxPermission,
} from '@/sandbox/SandboxPermissionPrompt';
import { backgroundTaskManager } from '@/services/BackgroundTaskManager';
import {
  isReadOnlySession,
  shouldAutoRejectPermissionRequest,
} from '@/services/delegatedSession/detection';
import { buildDelegatedDenialMessage } from '@/services/delegatedSession/permissionGate';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import {
  emitNotificationHook,
  executeHooksWithDisplay,
} from '@/services/hook-utils';
import { withMissionAwaitingUserInput } from '@/services/mission/missionRunnerOperations';
import { getMissionApprovalReminder } from '@/services/mission/prompts';
import { processTracker } from '@/services/ProcessTracker';
import {
  getPermissionModeString,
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
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import {
  getDeferredToolsForSearch,
  markDeferredToolsLoadedFromNames,
} from '@/tools/executors/client/tool-search-cli';
import type { BatchToolConfirmationDetails } from '@/types/types';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import { playCompletionSound } from '@/utils/soundPlayer';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';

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
  isEdited?: boolean;
  llmGuidance?: string;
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
  /** Script-only tools the model called directly and that ran anyway. */
  scriptToolsCalledDirectly?: string[];
};

type ToolBatchExecutionState = {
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

  private _scriptConfirmationsByToolId = new Map<
    string,
    Omit<ScriptToolConfirmationDetails, 'onConfirm'>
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
   * Update mutable dependencies. Called by the React hook on each render
   * to keep callbacks in sync without recreating the ToolExecutor.
   */
  updateParams(params: Partial<ToolExecutorParams>): void {
    // Unconditionally assign all fields so explicit `undefined` clears them
    if ('updateToolResult' in params)
      this.onToolResult = params.updateToolResult!;
    if ('setToolError' in params) this.onToolError = params.setToolError!;
    if ('updateToolStatus' in params)
      this.updateToolStatus = params.updateToolStatus;
    if ('updateToolExecutionPhase' in params)
      this.updateToolExecutionPhase = params.updateToolExecutionPhase;
    if ('updateToolCallInput' in params)
      this.updateToolCallInput = params.updateToolCallInput;
    if ('context' in params) this.context = params.context;
    if ('updateAction' in params) this.updateAction = params.updateAction;
    if ('getToolExecutions' in params)
      this.getToolExecutions = params.getToolExecutions;
    if ('onToolStreamingUpdate' in params)
      this.onToolStreamingUpdate = params.onToolStreamingUpdate;
    if ('keypressCallbacks' in params)
      this.keypressCallbacks = params.keypressCallbacks ?? null;
    if ('onPendingConfirmationChange' in params)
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
      if (isScriptConfirmation(tool)) {
        this._scriptConfirmationsByToolId.set(tool.toolUseId, tool.details);
      }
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
    messageId: string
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
        getSessionService().setAutonomyMode(
          getExecRuntimeConfig().getTargetAutonomyMode() ?? AutonomyMode.AutoLow
        );
      }
    }

    const filteredToolUses = toolUses.filter((tool) =>
      isToolAllowedInSpecMode(tool.name, tool.input)
    );

    const sandboxDeniedToolIds = new Set<string>();

    for (const toolUse of filteredToolUses) {
      // Preflight denies a malformed input, so never prompt for its access.
      if (denyInvalidToolInput(toolUse.name, toolUse.input, toolUse.tool)) {
        continue;
      }
      const sandboxAllowed = await this.requestSandboxAccessForToolUse(
        toolUse,
        messageId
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
    messageId: string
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

    for (const violation of violations) {
      const result = await requestSandboxPermission(
        toolUse.id,
        toolUse.name,
        toolUse.input,
        violation,
        sandboxRequestFn
      );

      if (
        result === SandboxPromptResult.AllowOnce ||
        result === SandboxPromptResult.AllowAlways ||
        result === SandboxPromptResult.AllowAlwaysForExactPath
      ) {
        if (result === SandboxPromptResult.AllowAlways) {
          await handleAllowAlways(violation);
        } else if (result === SandboxPromptResult.AllowAlwaysForExactPath) {
          await handleAllowAlways(violation, true);
        }
        // Record a tool-call-scoped read grant so read executors (e.g. LS) can
        // list the just-approved path's children without persisting a carve-out.
        // The credential floor is non-overridable, so floor children stay hidden.
        if (
          violation.operation === SandboxOperationType.Read &&
          typeof violation.path === 'string'
        ) {
          const grants = this._sandboxScopedReadGrants.get(toolUse.id) ?? [];
          grants.push(violation.path);
          this._sandboxScopedReadGrants.set(toolUse.id, grants);
        }
        continue;
      }

      const target = violation.path ?? violation.domain ?? 'unknown';
      const denialMessage =
        violation.type === 'tool' || violation.promptable === false
          ? violation.message
          : violation.domain
            ? `Sandbox: network access denied to ${target}`
            : `Sandbox: ${violation.operation} denied to ${target}`;
      this._sandboxDenialMessages.set(toolUse.id, denialMessage);
      return false;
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

  private setToolError(toolId: string, error: string, llmError?: string): void {
    this.onToolError(
      toolId,
      error,
      llmError,
      this._respondedByByToolId.get(toolId)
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
    confirmationCandidates: ToolUseItem[],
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
        input: candidate.input,
        ...this.toolDecisionFor(candidate.id),
      });
    }
  }

  private async requestConfirmationForToolUses(
    filteredToolUses: DispatchToolUse[],
    messageId: string,
    batch: ToolBatchExecutionState
  ): Promise<string[]> {
    const isNonInteractiveExec =
      getDroidRuntimeService().isNonInteractiveCLIMode();
    const hasRequestPermissionFn = !!this.context?.requestPermissionFn;
    if (!hasRequestPermissionFn && batch.abortController.signal.aborted) {
      return [];
    }

    // An "always allow" answer raises the session's level before the calls
    // run, so keep the level their confirmation was decided under.
    const confirmationAutonomyLevel = resolveConfirmationAutonomyLevel();
    for (const toolUse of filteredToolUses) {
      this._confirmationAutonomyLevelsByToolId.set(
        toolUse.id,
        confirmationAutonomyLevel
      );
    }
    const confirmationBatch = await getToolConfirmationInfo(filteredToolUses);

    if (getExecRuntimeConfig().getSkipAllConfirmations()) {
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
      if (
        hasExecPermissionDenial &&
        !getExecRuntimeConfig().getSkipAllConfirmations()
      ) {
        this._immediateExit = true;
      }
      return nonConfirmationToolIds;
    }

    await emitNotificationHook({
      message: `Factory CLI needs permission to execute ${confirmationBatch.toolUses.length} tool(s)`,
      notificationType: 'permission_prompt',
      sessionId:
        this.context?.sessionId ||
        getSessionService().getCurrentSessionId() ||
        'unknown',
      updateAction: this.updateAction,
    });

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

  private static getExecModeGuidance(): string {
    const sessionService = getSessionService();
    const interactionMode = sessionService.getInteractionMode();
    const autonomyLevel = sessionService.getAutonomyLevel();
    const t = getI18n().t;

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

  private getExecModeCancellationMessage(toolUse: ToolUseItem): string | null {
    if (!this._immediateExit) {
      return null;
    }

    const deniedInfo = this._deniedConfirmationInfoByToolId.get(toolUse.id);
    if (!deniedInfo) {
      return null;
    }

    const t = getI18n().t;
    const guidance = ToolExecutor.getExecModeGuidance();

    if (deniedInfo.confirmationType === ToolConfirmationType.McpTool) {
      // Connector tools confirm as McpTool but are not MCP server tools, so
      // the MCP-specific denial wording would mislabel them.
      if (parseConnectorToolName(deniedInfo.toolName) !== null) {
        return `${ERROR_PREFIX} ${t('common:execMode.insufficientPermission', { guidance })}`;
      }
      return `${ERROR_PREFIX} ${t('common:execMode.mcpToolInsufficientPermission', { toolName: deniedInfo.toolName, guidance })}`;
    }

    if (
      deniedInfo.confirmationType === ToolConfirmationType.Execute ||
      deniedInfo.confirmationType === ToolConfirmationType.Script
    ) {
      return `${ERROR_PREFIX} ${t('common:execMode.insufficientPermission', { guidance })}`;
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
    batchToolIds: string[]
  ): ToolBatchExecutionState {
    this._immediateExit = false;
    this._permissionRejectionEndedTurn = false;
    this._exitSpecModeConfirmationOutcome = undefined;
    this._exitSpecModeComment = undefined;
    this._exitSpecModeEditedContent = undefined;
    this._missionProposalComment = undefined;
    this._confirmationOutcomesByToolId.clear();
    this._scriptConfirmationsByToolId.clear();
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
    // is settled as a correctable error through the injected path below
    // (no policy, permissions, hooks, or dispatch) while its siblings run.
    const invalidArgumentsDecision: ToolExecutionDecision = {
      kind: 'injected',
      content: `${ERROR_PREFIX} ${INVALID_TOOL_ARGUMENTS_REJECTION}`,
      isError: true,
    };
    const decisions = toolUses.map((toolUse) => ({
      toolUse,
      decision: toolUse.inputParseFailed
        ? invalidArgumentsDecision
        : policy.decideToolExecution({
            toolUseId: toolUse.id,
            toolName: toolUse.name,
            toolInput: toolUse.input,
          }),
    }));
    // A policy that leaves every use on the live path with untouched input
    // (production's live policy always does) takes the identical dispatch
    // path as before policies existed, including its result ordering, which
    // the request-order merge below does not reproduce for parallel live
    // execution.
    const allLiveUnchanged = decisions.every(
      ({ toolUse, decision }) =>
        decision.kind === 'live' && decision.toolInput === toolUse.input
    );
    if (allLiveUnchanged) {
      return this.executeToolBatchLive(toolUses, messageId, batch);
    }
    // A policy-driven batch can mix injected uses with uses that execute for
    // real (replay carves Task uses out of the injection plan at compile
    // time). Split, resolve each side, and merge in request order so the
    // tool_result blocks line up with the follow-up request.
    const liveToolUses: ToolUseItem[] = [];
    const injectedResults = new Map<string, ToolExecutionResult>();
    for (const { toolUse, decision } of decisions) {
      if (decision.kind === 'live') {
        liveToolUses.push({ ...toolUse, input: decision.toolInput });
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

      if (toolUse.inputParseFailed) {
        // The corrective reason is for the model; the user only needs to
        // see that the call failed and why.
        this.setToolError(
          toolUse.id,
          getI18n().t('common:toolExecution.invalidArguments'),
          INVALID_TOOL_ARGUMENTS_REJECTION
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
        this.setToolError(
          toolUse.id,
          typeof content === 'string' ? content : JSON.stringify(content)
        );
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

    const filteredToolUses = toolUses;
    const approvedToolIds: string[] = [];
    const scriptToolsCalledDirectly = new Set<string>();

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
          return FILE_MOD_TOOL_IDS.has(toolId);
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
          const blockedMessage = buildDelegatedDenialMessage({
            autonomyLevel: getSessionService().getAutonomyLevel(),
            toolUse,
          });
          this.setToolError(toolUse.id, blockedMessage);
          toolResultsMap.set(toolUse.id, {
            type: MessageContentBlockType.ToolResult,
            toolUseId: toolUse.id,
            content: `${ERROR_PREFIX} ${blockedMessage}`,
            isError: true,
          });
          return;
        }

        const sandboxDenial = this._sandboxDenialMessages.get(toolUse.id);
        if (sandboxDenial) {
          this.setToolError(toolUse.id, sandboxDenial);
          toolResultsMap.set(toolUse.id, {
            type: MessageContentBlockType.ToolResult,
            toolUseId: toolUse.id,
            content: sandboxDenial,
            isError: true,
          });
          return;
        }

        const permissionFailureMessage =
          this._permissionRequestFailedToolIds.has(toolUse.id)
            ? this._permissionRequestFailureMessage
            : undefined;
        const execModeCancellationMessage =
          this.getExecModeCancellationMessage(toolUse);

        const toolId = llmToId[toolUse.name] || toolUse.name;

        if (isReadOnlyMode && FILE_MOD_TOOL_IDS.has(toolId)) {
          const cancelMessage = SPEC_MODE_FULL_ERROR_WITH_PREFIX;
          this.setToolError(toolUse.id, cancelMessage);

          toolResultsMap.set(toolUse.id, {
            type: MessageContentBlockType.ToolResult,
            toolUseId: toolUse.id,
            content: cancelMessage,
            isError: true,
          });
        } else if (toolUse.name === 'ExitSpecMode') {
          const cancelMessage = EXIT_SPEC_MODE_REJECTED;
          this.setToolError(toolUse.id, cancelMessage);

          toolResultsMap.set(toolUse.id, {
            type: MessageContentBlockType.ToolResult,
            toolUseId: toolUse.id,
            content: cancelMessage,
            isError: true,
          });

          if (this.updateAction) {
            this.updateAction({
              type: 'ADD_MESSAGE',
              role: MessageRole.System,
              content: cancelMessage,
              options: {
                messageType: MessageType.SystemNotification,
                visibility: MessageVisibility.UserOnly,
              },
            });
          }
        } else if (getDroidRuntimeService().isNonInteractiveCLIMode()) {
          const cancelMessage = permissionFailureMessage
            ? `${ERROR_PREFIX} ${getI18n().t('common:toolExecution.cancelledWithReasonShort', { reason: permissionFailureMessage })}`
            : execModeCancellationMessage ||
              `${ERROR_PREFIX} ${getI18n().t('common:toolExecution.cancelledByUserShort')}`;
          this.setToolError(toolUse.id, cancelMessage);

          toolResultsMap.set(toolUse.id, {
            type: MessageContentBlockType.ToolResult,
            toolUseId: toolUse.id,
            content: cancelMessage,
            isError: true,
          });
        } else {
          const cancelMessage = permissionFailureMessage
            ? getI18n().t('common:toolExecution.cancelledWithReason', {
                reason: permissionFailureMessage,
              })
            : getI18n().t('common:toolExecution.cancelledByUser');
          this.setToolError(toolUse.id, cancelMessage);

          toolResultsMap.set(toolUse.id, {
            type: MessageContentBlockType.ToolResult,
            toolUseId: toolUse.id,
            content: cancelMessage,
            isError: true,
          });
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

        this.setToolError(
          toolUse.id,
          getI18n().t('common:toolExecution.cancelledByUser')
        );

        return {
          id: toolUse.id,
          name: toolUse.name,
          input: toolUse.input,
          result: null,
          error: getI18n().t('common:toolExecution.cancelledByUser'),
        };
      }

      const scriptOnlyDirectCall = isScriptOnlyTool(toolUse.name);
      let succeeded = false;
      let errorMessage: string | undefined;
      let toolResult: {
        id: string;
        name: string;
        input: Record<string, unknown>;
        result: ToolResultContent | null;
        error: string | null;
      };
      const toolStartTime = Date.now();
      // Opened once the effective input is known; ended explicitly wherever the
      // outcome is, and unconditionally in the `finally` so cancellations and
      // rethrown aborts still close it (with no status).
      let toolSpan: ToolExecutionSpanHandle | undefined;

      try {
        this._runningTools.add(toolUse.id);
        let executionStarted = false;
        const handleExecutionStarted = () => {
          if (executionStarted || toolResultsMap.has(toolUse.id)) {
            return;
          }
          executionStarted = true;
          // Recorded only once dispatch reaches the tool, so the reminder
          // never claims a denied, cancelled, or unavailable call ran.
          if (scriptOnlyDirectCall) {
            scriptToolsCalledDirectly.add(toolUse.name);
            // The reminder points the model at its `tools.<path>`, so a deferred
            // tool it reached without ToolSearch must be bound in its next
            // Script, not only after the next turn rebuilds the loaded set.
            const sessionId = this.resolveSessionId();
            markDeferredToolsLoadedFromNames(
              sessionId,
              getDeferredToolsForSearch(sessionId),
              [toolUse.name]
            );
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

        // `toolUse.input` is the preflighted effective input, including any
        // accepted hook rewrite. Conversation state is a streaming display
        // mirror and is never read here: an optimistic partial parse must
        // not outrank finalized, policy-checked arguments.
        const traceSessionId = this.resolveSessionId();
        if (traceSessionId) {
          toolSpan = startToolExecution({
            sessionId: traceSessionId,
            toolUseId: toolUse.id,
            toolName: toolUse.name,
            input: toolUse.input,
            ...this.toolDecisionFor(toolUse.id),
            scriptOnlyDirectCall,
          });
        }

        // Re-check after asynchronous preflight/approval, with the effective
        // input. A mode change must also stop an already-approved queued edit.
        if (!isToolAllowedInSpecMode(toolUse.name, toolUse.input)) {
          this.setToolError(toolUse.id, SPEC_MODE_FULL_ERROR_WITH_PREFIX);
          toolSpan?.end({
            errorMessage: SPEC_MODE_FULL_ERROR_WITH_PREFIX,
            errorType: ToolSpanErrorType.StaleApproval,
          });
          return {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: SPEC_MODE_FULL_ERROR_WITH_PREFIX,
            error: SPEC_MODE_FULL_ERROR_WITH_PREFIX,
          };
        }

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

        // Update SRT's domain prompt delegate so Execute tool's network
        // requests can trigger interactive prompts through the proxy.
        // Daemon (Hackbot ADR-0003): an airgapped session has no network to
        // ask for, and nobody answers its prompts; with no delegate a domain
        // ask is refused at once rather than after DOMAIN_PROMPT_TIMEOUT_MS.
        setSandboxDomainRequestFn(
          isHackbotAirgapSession() ? null : (requestPermissionFn ?? null)
        );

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
            },
            onCancellationResultClaimed: () => {
              wasCancelled = true;
              batch.committedToolIds.add(toolUse.id);
              this._cancelledTools.delete(toolUse.id);
            },
            sandboxScopedReadPaths: this._sandboxScopedReadGrants.get(
              toolUse.id
            ),
            confirmationOutcome:
              toolUse.name === 'ExitSpecMode'
                ? this._exitSpecModeConfirmationOutcome
                : this._confirmationOutcomesByToolId.get(toolUse.id),
            confirmationAutonomyLevel:
              this._confirmationAutonomyLevelsByToolId.get(toolUse.id),
            scriptConfirmation: this._scriptConfirmationsByToolId.get(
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
        // Script edits queue per session rather than per batch, so a direct
        // edit joins that queue or it can race a Script's edit of the same
        // file, including a Script that outlived a switch to direct tools.
        // Only the edit itself queues: the queue waits for the edit even
        // after the turn stops waiting for it, and the abort race below
        // also covers the time spent in line.
        const sessionId = this.resolveSessionId();
        const toolRun = sessionId
          ? serializeIfFileMutation(sessionId, toolUse.tool, () =>
              batch.abortController.signal.aborted
                ? Promise.reject(new ToolAbortError())
                : runTool()
            )
          : runTool();
        const { content: result, modelContent } =
          await this.raceToolWithBatchAbort(batch, toolUse.id, toolRun);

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

          this.setToolError(
            toolUse.id,
            getI18n().t('common:toolExecution.cancelledByUser')
          );

          return {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: null,
            error: getI18n().t('common:toolExecution.cancelledByUser'),
          };
        }

        if (toolUse.name === 'ProposeMission' && this.updateAction) {
          const parsedResult = parseProposeMissionResult(result);
          if (parsedResult?.accepted && parsedResult.missionDir) {
            if (parsedResult.isEdited && parsedResult.llmGuidance) {
              this.updateAction({
                type: 'ADD_SYSTEM_NOTIFICATION',
                content: parsedResult.llmGuidance,
              });
            } else {
              this.updateAction({
                type: 'ADD_SYSTEM_NOTIFICATION',
                content: getMissionApprovalReminder(parsedResult.missionDir),
              });
            }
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

          const cancelMessage = getI18n().t(
            'common:toolExecution.cancelledByUser'
          );
          this.setToolError(toolUse.id, cancelMessage);

          return {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: null,
            error: cancelMessage,
          };
        }

        // Execute PostToolUse hooks
        try {
          const currentMode = getSessionService().getCurrentAutonomyMode();
          const hookSessionId =
            this.context?.sessionId ||
            getSessionService().getCurrentSessionId() ||
            'unknown';
          const transcriptPath =
            getSessionService().getSessionTranscriptPath() || '';
          const hookResults = await executeHooksWithDisplay(
            HookEventName.PostToolUse,
            {
              session_id: hookSessionId,
              transcript_path: transcriptPath,
              cwd: getAgentWorkingDirectory(),
              permission_mode: getPermissionModeString(currentMode),
              hook_event_name: HookEventName.PostToolUse,
              tool_name: toolUse.name,
              tool_input: toolUse.input,
              tool_response: result,
            },
            toolUse.name,
            {
              ...this.context,
              updateAction: this.updateAction,
              sessionId: hookSessionId,
              toolCallId: toolUse.id,
              abortSignal: batch.abortController.signal,
            }
          );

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

            const cancelMessage = getI18n().t(
              'common:toolExecution.cancelledByUser'
            );
            this.setToolError(toolUse.id, cancelMessage);

            return {
              id: toolUse.id,
              name: toolUse.name,
              input: toolUse.input,
              result: null,
              error: cancelMessage,
            };
          }

          // Process hook results in priority order

          // 1. Check `continue` field first (highest priority)
          const stopResult = hookResults.find((r) => r.continue === false);
          if (stopResult) {
            const reason =
              stopResult.stopReason ||
              getI18n().t('common:toolExecution.hookRequestedStop');
            throw new HookStopError(reason);
          }

          // 2. Add additionalContext to conversation
          const contextResult = hookResults.find(
            (r) => r.hookSpecificOutput?.additionalContext
          );
          if (
            contextResult?.hookSpecificOutput?.additionalContext &&
            this.updateAction
          ) {
            this.updateAction({
              type: 'ADD_MESSAGE',
              role: MessageRole.System,
              content: contextResult.hookSpecificOutput.additionalContext,
              options: { visibility: MessageVisibility.LLMOnly },
            });
          }

          // 3. Display systemMessage if provided
          const systemMsgResult = hookResults.find((r) => r.systemMessage);
          if (systemMsgResult && this.updateAction) {
            this.updateAction({
              type: 'ADD_MESSAGE',
              role: MessageRole.System,
              content: `${getI18n().t('common:hooks.warningPrefix')} ${systemMsgResult.systemMessage}`,
              options: { visibility: MessageVisibility.UserOnly },
            });
          }

          // 4. Exit code 3: Abort agent entirely (custom droid behavior)
          const abortResult = hookResults.find((r) => r.exitCode === 3);
          if (abortResult) {
            const errorMsg =
              abortResult.stderr ||
              getI18n().t('common:toolExecution.agentAbortedByHook');
            throw new AgentAbortError(errorMsg);
          }

          // 5. Exit code 2: Show stderr to Droid (Claude Code standard)
          const blockingResult = hookResults.find((r) => r.exitCode === 2);
          if (blockingResult) {
            const message =
              blockingResult.stderr ||
              getI18n().t('common:toolExecution.hookReportedIssue');
            if (this.updateAction) {
              this.updateAction({
                type: 'ADD_MESSAGE',
                role: MessageRole.System,
                content: `${getI18n().t('common:hooks.postToolUseFeedbackPrefix')} ${message}`,
                options: { visibility: MessageVisibility.LLMOnly },
              });
            }
          }

          // 6. Exit code 1: Show stderr to user only (non-blocking)
          const errorResult = hookResults.find((r) => r.exitCode === 1);
          if (errorResult && errorResult.stderr) {
            if (this.updateAction) {
              this.updateAction({
                type: 'ADD_MESSAGE',
                role: MessageRole.System,
                content: `${getI18n().t('common:hooks.postToolUseWarningPrefix')} ${errorResult.stderr}`,
                options: { visibility: MessageVisibility.UserOnly },
              });
            }
          }
        } catch (hookError) {
          const hookErrorName =
            hookError instanceof Error ? hookError.name : '';
          if (
            hookErrorName === 'HookExecutionError' ||
            hookErrorName === 'HookStopError' ||
            hookErrorName === 'AgentAbortError' ||
            hookErrorName === 'ToolExecutionControlError'
          ) {
            throw hookError;
          }
          logException(hookError, '[Tool] PostToolUse hook execution failed');
        }

        if (!toolResultsMap.has(toolUse.id)) {
          this.updateToolResult(toolUse.id, result, modelContent);
        }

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

        // 1. AgentAbortError: Abort entire agent (most critical)
        if (errorName === 'AgentAbortError') {
          throw toolError;
        }

        // 2. HookStopError: Stop current execution flow
        if (errorName === 'HookStopError') {
          throw toolError;
        }

        // 2b. ToolAbortError: a tool aborted (e.g. user cancelled an AskUser
        // prompt). Treat it as a cancellation that ends the turn even when the
        // batch was not aborted, so the agent loop stops rather than feeding a
        // recoverable error result back to the model, and calls that have not
        // started yet never run.
        if (errorName === 'ToolAbortError') {
          wasCancelled = true;
          batch.abortController.abort();

          const cancelMessage = getI18n().t(
            'common:toolExecution.cancelledByUser'
          );
          if (!toolResultsMap.has(toolUse.id)) {
            this.setToolError(toolUse.id, cancelMessage);
          }

          return {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: null,
            error: cancelMessage,
          };
        }

        // 3. HookExecutionError / ToolExecutionControlError
        if (
          errorName === 'HookExecutionError' ||
          errorName === 'ToolExecutionControlError'
        ) {
          recordToolExecutionMetrics({
            toolName: toolUse.name,
            latencyMs: Date.now() - toolStartTime,
            succeeded: false,
            surface: ToolExecutionSurface.Direct,
            ...toolMetricsSessionAttributes(),
          });

          errorMessage =
            toolError instanceof Error ? toolError.message : String(toolError);
          if (!toolResultsMap.has(toolUse.id)) {
            this.setToolError(toolUse.id, errorMessage);
          }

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

          this.setToolError(
            toolUse.id,
            getI18n().t('common:toolExecution.cancelledByUser')
          );

          return {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            result: null,
            error: getI18n().t('common:toolExecution.cancelledByUser'),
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
        if (!toolResultsMap.has(toolUse.id)) {
          if (userErrorMessage === errorMessage) {
            this.setToolError(toolUse.id, errorMessage);
          } else {
            this.setToolError(toolUse.id, userErrorMessage, errorMessage);
          }
        }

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

        toolResult = {
          id: toolUse.id,
          name: toolUse.name,
          input: toolUse.input,
          result: errorValue,
          error: errorMessage ?? null,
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

      if (toolResultsMap.has(execResult.id)) {
        logWarn('[Tool] Skipping duplicate tool result', {
          toolId: execResult.id,
        });
        return;
      }
      const content =
        execResult.result ??
        (execResult.error ? `${TOOL_ERROR_PREFIX}${execResult.error}` : '');
      toolResultsMap.set(execResult.id, {
        type: MessageContentBlockType.ToolResult,
        toolUseId: execResult.id,
        content,
        isError: !!execResult.error,
        ...(execResult.modelContent === undefined
          ? {}
          : { modelContent: execResult.modelContent }),
      });
      if (
        !execResult.error &&
        TERMINAL_CHILD_OUTCOME_TOOL_NAMES.has(execResult.name)
      ) {
        shouldStopAfterTools = true;
      }

      // Add system message after ExitSpecMode tool completes
      if (execResult.name === 'ExitSpecMode') {
        if (execResult.error) {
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
              if (this.updateAction && !isNewSessionHandoff) {
                if (!resultObj.isEdited) {
                  this.updateAction({
                    type: 'ADD_SYSTEM_NOTIFICATION',
                    content: getSystemExitSpecModeMessage(),
                  });
                } else {
                  this.updateAction({
                    type: 'ADD_SYSTEM_NOTIFICATION',
                    content: getSystemExitSpecModeEditMessage(),
                  });
                }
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
          const batchResults = await Promise.all(
            seg.parallel.map(executeApprovedTool)
          );
          await Promise.all(batchResults.map(storeExecResult));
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
        notifyUser = true,
      }: PreToolUsePreflightDenial
    ): void => {
      this.setToolError(toolUse.id, userReason, reason);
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
      toolResultsMap.set(toolUse.id, {
        type: MessageContentBlockType.ToolResult,
        toolUseId: toolUse.id,
        content: `Error: ${reason}`,
        isError: true,
      });
      logInfo('[Tool] Tool execution denied by preflight hook', {
        name: toolUse.name,
        succeeded: false,
        modelId: getSessionService().getModel(),
      });
    };

    const recordAdmissionRefusal = (
      toolUse: ToolUseItem,
      reason: string
    ): void => {
      this.setToolError(toolUse.id, reason);
      toolResultsMap.set(toolUse.id, {
        type: MessageContentBlockType.ToolResult,
        toolUseId: toolUse.id,
        content: `${TOOL_ERROR_PREFIX}${reason}`,
        isError: true,
      });
      // A refusal is a decision like a preflight denial: without a rejected-
      // tool span the trace undercounts attempted tool calls.
      const sessionId = this.resolveSessionId();
      if (sessionId) {
        recordRejectedTool({
          sessionId,
          toolUseId: toolUse.id,
          toolName: toolUse.name,
          input: toolUse.input,
          decisionSource: ToolDecisionSource.Policy,
        });
      }
      logInfo('[Tool] Tool call refused at admission', {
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
        segmentToolUses.map(async (toolUse) => {
          try {
            return {
              ...toolUse,
              ...(await admitToolCall(toolUse.name, this.context)),
            };
          } catch (error) {
            if (error instanceof Error && error.name === 'ToolAbortError') {
              throw error;
            }
            recordAdmissionRefusal(
              toolUse,
              error instanceof Error ? error.message : String(error)
            );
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
              context,
            });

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
            if (
              errorName !== 'HookExecutionError' &&
              errorName !== 'ToolExecutionControlError'
            ) {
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
          const cancelMessage = getI18n().t(
            'common:toolExecution.cancelledByUser'
          );
          this.setToolError(toolUse.id, cancelMessage);
          toolResultsMap.set(toolUse.id, {
            type: MessageContentBlockType.ToolResult,
            toolUseId: toolUse.id,
            content: `Error: ${cancelMessage}`,
            isError: true,
          });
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
        messageId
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
      const autoApprovedToolIds = preflightedToolUses
        .filter(
          (toolUse) => toolUse.preToolUsePreflight.kind === 'allow-bypass'
        )
        .map((toolUse) => toolUse.id);
      this.recordToolDecisions(autoApprovedToolIds, {
        decisionSource: ToolDecisionSource.Hook,
      });
      const confirmationCandidates = preflightedToolUses
        .filter((toolUse) => toolUse.preToolUsePreflight.kind === 'proceed')
        .map(({ id, name, input, tool, executor }) => ({
          id,
          name,
          input,
          tool,
          executor,
        }));
      const confirmedToolIds =
        confirmationCandidates.length > 0
          ? await this.requestConfirmationForToolUses(
              confirmationCandidates,
              messageId,
              batch
            )
          : [];
      const segmentApprovedToolIds = [
        ...autoApprovedToolIds,
        ...confirmedToolIds,
      ];
      this.recordRejectedToolSpans(
        confirmationCandidates,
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
      // Orders segments only; no call is admitted or decided here. Classifies
      // with the tools the batch starts with, since a segment admits its own
      // after earlier segments ran. A call that resolves to nothing now stays
      // behind the proposal: approving it can switch the model, and with it
      // which file tools are enabled, so its admission is decided after the
      // proposal's. A call preflight will deny for its shape never reaches a
      // prompt and keeps its place.
      const unresolvedToolUseIds = new Set<string>();
      const confirmationBatch = await getToolConfirmationInfo(
        filteredToolUses.flatMap((toolUse) => {
          const tool = getDispatchableTool(toolUse.name, this.context);
          if (!tool) {
            unresolvedToolUseIds.add(toolUse.id);
            return [];
          }
          return denyInvalidToolInput(toolUse.name, toolUse.input, tool)
            ? []
            : [{ ...toolUse, tool }];
        })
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

    for (const segment of orderedSegments) {
      if (segment.parallel.length > 0) {
        await executePreflightedSegment(segment.parallel);
      }

      if (segment.sequential) {
        await executePreflightedSegment([segment.sequential]);
      }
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
    return {
      results: toolResults,
      wasCancelled,
      permissionRejected: this._permissionRejectionEndedTurn,
      shouldStopAfterTools,
      specHandoffPayload,
      ...(scriptToolsCalledDirectly.size === 0
        ? {}
        : { scriptToolsCalledDirectly: [...scriptToolsCalledDirectly] }),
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
    toolResultPublicationAborted?: AbortSignal
  ): Promise<ToolBatchExecutionResult> {
    const batchToolIds = toolUses.map((toolUse) => toolUse.id);
    const batch = this.resetBatchExecutionState(batchToolIds);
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

    // Mark all running tools with error status immediately (non-blocking)
    const runningToolIds = batch
      ? Array.from(this._runningTools).filter(
          (toolId) =>
            batch.toolIds.has(toolId) && !batch.committedToolIds.has(toolId)
        )
      : [];
    runningToolIds.forEach((toolId) => {
      this.setToolError(
        toolId,
        getI18n().t('common:toolExecution.cancelledByUser')
      );
      this.updateToolStatus?.(toolId, ToolCallStatus.Error);
      this._runningTools.delete(toolId);
    });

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
    return new Set(batch?.committedToolIds);
  }
}
