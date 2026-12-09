import { ScriptFailureCategory } from '@factory/common/session';
import { TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT } from '@factory/common/sessionV2';
import { scriptPathKey } from '@factory/droid-core/tools/utils';
import { modelResultBudget } from '@factory/droid-core/tools/utils/large-output';
import {
  type FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  type ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { TOOL_LLM_ID_READ } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { toolResultText } from '@factory/utils/messages';
import { scrubToolOutputForSession } from '@/sandbox/hackbotAirgap';

import { boundedRow } from '@/agent/toolOutcome';
import { formatPostToolUseFeedback } from '@/agent/tools';
import type { DirectResultView } from '@/agent/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { HookStopError, ToolFeedbackError } from '@/hooks/errors';
import type { ForegroundStopCause } from '@/repl/lifecycle/types';
import { ScriptRunStatus } from '@/repl/protocol/enums';
import { encodePayload } from '@/repl/protocol/frame';
import type {
  FramePayload,
  ReplDispatchedToolResult,
  ReplQueuedToolCall,
  ReplRunIdentity,
  ReplToolReply,
  ReplWorkerInnerToolCall,
} from '@/repl/protocol/types';
import {
  retainedLogSection,
  type RetainedResults,
} from '@/repl/RetainedResults';
import {
  fileReadRecord,
  nestedPayloadOverCap,
  retainedResultLabel,
} from '@/repl/ScriptRunPolicy';
import type {
  LiveEvaluation,
  RetainedEntry,
  ScriptBinding,
  ScriptRunToolBridge,
  TranscriptToolCall,
} from '@/repl/types';
import { ScriptRunError } from '@/repl/worker/errors';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import { SessionAppendDropReason } from '@/services/enums';
import { getSessionService } from '@/services/SessionService';
import type { AppendMessageToSessionResult } from '@/services/types';
import { getTUIToolRegistry } from '@/tools/registry';
import type { CliClientToolDependencies } from '@/tools/types';
import { hookStopResultText } from '@/utils/error-messages';

import type { FactoryTool } from '@factory/droid-core/tools/types';

/**
 * Run states a detached Task's launch row may still be written in: an
 * interrupt keeps the Task, a kill closes it as interrupted.
 */
const DETACHED_TASK_RESULT_STATES: ReadonlySet<`${ScriptRunStatus}`> = new Set([
  ScriptRunStatus.Running,
  ScriptRunStatus.Interrupting,
]);

/** Run states a call whose side effect landed may still record its result in. */
const COMMITTED_CALL_RESULT_STATES: ReadonlySet<`${ScriptRunStatus}`> = new Set(
  [
    ScriptRunStatus.Running,
    ScriptRunStatus.Interrupting,
    ScriptRunStatus.Killing,
  ]
);

export function transcriptMessageId(
  kind: 'call' | 'result',
  toolUseId: string
): string {
  return `repl-tool-${kind}:${toolUseId}`;
}

type InvocationContext = {
  bridge: ScriptRunToolBridge;
  handle: LiveEvaluation;
  toolDependencies: CliClientToolDependencies;
  /** The tool each binding of the evaluation names, by Script path key. */
  allowedToolBindings: ReadonlyMap<string, ScriptBinding['selector']>;
  call: ReplWorkerInnerToolCall;
};

/**
 * Whether the Script's owning session was in Fusion, or a Fusion helper, when
 * it launched. Read only from the launch capture: a run outlives the turn,
 * and the ambient session may no longer be its owner.
 */
export function launchedInFusionContext(
  dependencies: CliClientToolDependencies
): boolean {
  const context = dependencies.sessionExecutionContext;
  return context?.fusionActive === true || context?.fusionHelper === true;
}

export function errorMessage(error: unknown): string {
  return scrubToolOutputForSession(error instanceof Error ? error.message : String(error));
}

/** The text a refused call's row shows in place of the message the program catches, if the refusal gave one. */
function rowErrorMessage(error: unknown): string | undefined {
  // Matched by name: ToolExecutionControlError does not restore its prototype.
  if (
    !(error instanceof Error) ||
    error.name !== 'ToolExecutionControlError' ||
    !('userMessage' in error) ||
    typeof error.userMessage !== 'string'
  ) {
    return undefined;
  }
  return scrubToolOutputForSession(error.userMessage);
}

export function isToolAbortError(error: unknown): boolean {
  return (
    error instanceof ToolAbortError ||
    (error instanceof Error && error.name === 'ToolAbortError')
  );
}

export function createCallMessage(
  handle: LiveEvaluation,
  call: ReplQueuedToolCall
): FactoryDroidMessage {
  const now = Date.now();
  return {
    id: transcriptMessageId('call', call.toolUseId),
    role: MessageRole.Assistant,
    content: [
      {
        type: MessageContentBlockType.ToolUse,
        id: call.toolUseId,
        name: call.toolName,
        input: call.input,
        scriptExecution: {
          runId: handle.runId,
          outerToolUseId: handle.toolUseId,
          ...(call.site === undefined ? {} : { site: call.site }),
          ...(call.step === undefined ? {} : { step: call.step }),
          seen: call.seen,
        },
      },
    ],
    createdAt: now,
    updatedAt: now,
    visibility: MessageVisibility.UserOnly,
  };
}

/**
 * Where a row's cut bytes live: the result's section in the Script log, or
 * why the log does not hold it. A result that is not retained (a policy
 * refusal, a detached Task's handle) is small by construction and is never
 * cut.
 */
function rowWhole(
  handle: LiveEvaluation,
  entry: RetainedEntry | undefined,
  logged: boolean
): string {
  return entry === undefined
    ? 'not retained'
    : handle.log.whole(`## ${entry.handle}`, logged);
}

/**
 * A nested call's error as the host dispatches it: a message the program
 * catches, shown in the row as it is unless the refusal gave the row its own
 * text. The per-call cap holds for an error as for a result, in its text and
 * in the JSON the worker parses: a message over either is replaced by the
 * cap's own refusal.
 */
function errorResult(
  error: string,
  input: Readonly<Record<string, unknown>>,
  shown?: string
): ReplDispatchedToolResult {
  const payload = encodePayload(error);
  const over = nestedPayloadOverCap(payload);
  const message = over ?? error;
  const row = over ?? shown ?? message;
  return {
    isError: true,
    input,
    mayHaveMutated: false,
    value: message,
    direct: {
      content: row,
      ...(row === message ? {} : { modelText: message }),
      isError: true,
    },
    payload: over === undefined ? payload : encodePayload(over),
  };
}

/**
 * A Read's view with its record in place of what the Read returned. A text's
 * or an image's view is one string, a hook's warning beside it. A PDF's is
 * blocks that end with the Read's own, a hook's warning the block before them
 * (`directView`): the warning stays and the record follows it.
 */
function recordedView(
  { direct, value }: ReplDispatchedToolResult,
  record: string
): DirectResultView {
  if (typeof direct.content === 'string' || !Array.isArray(value)) {
    return { ...direct, content: record };
  }
  return {
    ...direct,
    content: [
      ...direct.content.slice(0, direct.content.length - value.length),
      { type: MessageContentBlockType.Text, text: record },
    ],
  };
}

async function createResultMessage(
  {
    toolUseId,
    toolName,
  }: Pick<ReplWorkerInnerToolCall, 'toolUseId' | 'toolName'>,
  tool: FactoryTool | undefined,
  result: ReplDispatchedToolResult,
  whole: string
): Promise<FactoryDroidMessage> {
  const now = Date.now();
  // The row is the direct call's row, bounded the same way; a cut names the
  // Script log section holding the whole, so no artifact is written for a
  // nested result.
  const row: ToolResultBlock = {
    type: MessageContentBlockType.ToolResult,
    toolUseId,
    ...(await boundedRow(
      { ...result.direct, whole },
      {
        toolId: toolName,
        toolCallId: toolUseId,
        tool,
      }
    )),
    ...(result.direct.isError ? { isError: true } : {}),
    ...(result.respondedBy ? { respondedBy: result.respondedBy } : {}),
  };
  return {
    id: transcriptMessageId('result', toolUseId),
    role: MessageRole.Tool,
    content: [row],
    createdAt: now,
    updatedAt: now,
    visibility: MessageVisibility.UserOnly,
  };
}

/** Show one Script transcript row on the live surfaces of its session. */
export function publishScriptTranscriptMessage(
  sessionId: string,
  message: FactoryDroidMessage
): void {
  if (getSessionService().getCurrentSessionId() === sessionId) {
    getConversationStateManager().appendScriptTranscriptMessage(message);
  }

  if (message.role !== MessageRole.Tool) {
    return;
  }
  const result = message.content.find(
    (block): block is ToolResultBlock =>
      block.type === MessageContentBlockType.ToolResult
  );
  if (!result || result.content === undefined) return;
  // The row goes out as persisted, already bounded where it was written:
  // tool renderers parse it, and a reload shows these same bytes.
  agentEventBus.emit(AgentEvent.ToolResult, {
    toolUseId: result.toolUseId,
    messageId: message.id,
    content: result.content,
    isError: result.isError === true,
    ...(result.respondedBy ? { respondedBy: result.respondedBy } : {}),
    sessionId,
  });
}

export async function appendScriptTranscriptMessage(params: {
  sessionId: string;
  transcriptPath: string;
  message: FactoryDroidMessage;
  publish?: boolean;
  fsync?: boolean;
}): Promise<void> {
  const sessionService = getSessionService();
  let appendResult: AppendMessageToSessionResult;
  try {
    appendResult = await sessionService.appendMessageToSession(params.message, {
      sessionId: params.sessionId,
      sessionPath: params.transcriptPath,
      id: params.message.id,
      fsync: params.fsync,
      publish: params.publish,
    });
  } catch (error) {
    throw new ScriptRunError(
      error instanceof Error ? error.message : String(error),
      ScriptFailureCategory.Persistence,
      { cause: error }
    );
  }
  if (!appendResult.appended) {
    // A frozen transcript drops the write silently, which would read as
    // durable; a terminal fence must record it as a repair owed to the next
    // session load, the same as a write the disk refused.
    if (appendResult.reason === SessionAppendDropReason.TranscriptFrozen) {
      throw new ScriptRunError(
        'Session transcript is frozen',
        ScriptFailureCategory.Persistence
      );
    }
    return;
  }
  if (params.publish === false) return;
  publishScriptTranscriptMessage(
    params.sessionId,
    appendResult.committedMessage
  );
}

/** What a nested call needs from the run that owns it. */
interface NestedCallHost {
  readonly retained: RetainedResults;
  /**
   * Throws unless the run still accepts this call or its result. A stop this
   * process has claimed refuses both before its fence lands. `afterAbort`
   * names the run states a result may land in once the run is stopping.
   */
  assertCanPersistResult(
    handle: LiveEvaluation,
    afterAbort?: ReadonlySet<`${ScriptRunStatus}`>
  ): void;
  /** Reports a detached Task launch that failed in the run's result. */
  admitDetachedTaskFailure(
    handle: LiveEvaluation,
    failure: string
  ): Promise<void>;
  /** End any foreground turn currently observing this run when a nested hook stops it. */
  endForegroundTurn(
    identity: ReplRunIdentity,
    cause: ForegroundStopCause
  ): void;
}

/**
 * The result path of one nested tool call: dispatch it, write its transcript
 * row, retain the result and hand it back to the program.
 */
export class NestedCalls {
  private readonly host: NestedCallHost;

  constructor(host: NestedCallHost) {
    this.host = host;
  }

  async invokeTool(params: InvocationContext): Promise<ReplToolReply> {
    const callAppend = params.handle.transcript.admissionFor(
      params.call.toolUseId
    );
    if (!callAppend) {
      throw new MetaError('Script tool call was not admitted durably', {
        toolUseId: params.call.toolUseId,
      });
    }
    await callAppend;
    this.host.assertCanPersistResult(params.handle);
    const selector = params.allowedToolBindings.get(
      scriptPathKey(params.call.path)
    );
    const call: TranscriptToolCall = {
      id: params.call.toolUseId,
      name: params.call.toolName,
      input: params.call.input,
    };
    if (selector === undefined) {
      const result = errorResult(
        `Script tool ${params.call.toolName} is no longer available in the current script environment`,
        call.input
      );
      const reply = this.reply(params, call, result, undefined);
      await this.appendResult(
        params,
        undefined,
        result,
        rowWhole(params.handle, undefined, false)
      );
      return reply;
    }
    return await this.executeAttempt(params, call, selector);
  }

  /**
   * The program never sees a detached Task's result (the guest drops the
   * promise it did not await), so a launch that fails is reported as host
   * output in the Script's result instead of vanishing.
   */
  private async noticeDetachedTaskFailure(
    handle: LiveEvaluation,
    signal: AbortSignal,
    dispatch: Promise<ReplDispatchedToolResult>
  ): Promise<ReplDispatchedToolResult> {
    let failure: string | undefined;
    try {
      const result = await dispatch;
      if (result.isError) {
        failure =
          result.direct.modelText ??
          (typeof result.direct.content === 'string'
            ? result.direct.content
            : JSON.stringify(result.direct.content));
      }
      return result;
    } catch (error) {
      if (!signal.aborted && !isToolAbortError(error)) {
        failure = errorMessage(error);
      }
      throw error;
    } finally {
      if (failure !== undefined) {
        await this.host.admitDetachedTaskFailure(handle, failure);
      }
    }
  }

  private async executeAttempt(
    params: InvocationContext,
    call: TranscriptToolCall,
    selector: ScriptBinding['selector']
  ): Promise<ReplToolReply> {
    const isDetachedTask = params.call.detached === true;
    // Foreground interruption preserves a bare Task just like a direct
    // background Task. Explicit kill separately aborts this controller and
    // closes every durable Task invocation owned by the run.
    const signal = params.handle.tasks.signalFor(
      params.call,
      params.call.abortSignal
    );
    this.host.assertCanPersistResult(params.handle);
    let prepared:
      | {
          entry: RetainedEntry | undefined;
          logged: boolean;
          record: ReturnType<typeof fileReadRecord>;
        }
      | undefined;
    const prepareRetention = (data: {
      isError: boolean;
      input: Record<string, unknown>;
      value: unknown;
      payload: FramePayload;
    }) => {
      if (prepared !== undefined) return prepared;
      // The program, the echo policy and the log all see the same data the
      // Script code received, an error's message included. A detached Task has
      // no result yet to keep. The file is the record of a Read, of a text, an
      // image or a PDF alike: the transcript row and the log name what was read
      // and its size, and only the program holds the bytes. The record replaces
      // only what the Read returned (`recordedView`). The range, the label and
      // what a Read releases follow the input the call ran with: a hook may
      // have narrowed or redirected it.
      const record =
        !data.isError && call.name === TOOL_LLM_ID_READ
          ? fileReadRecord(data.input, data.value)
          : undefined;
      // The result is issued its handle and its log section before the row is
      // written, so the row's cut names only a section the log took (the write
      // itself lands behind the reply); the result is fingerprinted once the
      // program has it.
      const entry = isDetachedTask
        ? undefined
        : this.host.retained.issue(params.handle.parentSessionId, {
            toolName: call.name,
            input: data.input,
            bytes: data.payload.bytes,
            budgetBytes: modelResultBudget(
              getTUIToolRegistry().getToolByLlmId(call.name)
            ),
          });
      const logged =
        entry !== undefined &&
        params.handle.log.append(
          retainedLogSection(entry, record ?? data.value),
          entry
        );
      prepared = { entry, logged, record };
      return prepared;
    };
    const rawDispatch = params.bridge.dispatchTool(
      {
        ...params.toolDependencies,
        sessionId: params.handle.parentSessionId,
        toolCallId: call.id,
        abortSignal: signal,
        onRespondedBy: (author) => {
          params.handle.respondedBy.set(call.id, author);
        },
        onStatus: (text) => {
          params.handle.lastActivityAt = Date.now();
          params.handle.tasks.reportStatus(params.call, text);
        },
        onSideEffectCommitted: () => {
          params.handle.tasks.commit(params.call);
          params.toolDependencies.onSideEffectCommitted?.();
        },
        ...(params.handle.tasks.isTaskToolName(call.name)
          ? { runTaskInBackground: isDetachedTask }
          : {}),
      },
      {
        toolUseId: call.id,
        toolName: call.name,
        path: params.call.path,
        selector,
        input: call.input,
      },
      {
        parentToolUseId: params.handle.toolUseId,
        onToolUpdate: () => {
          params.handle.lastActivityAt = Date.now();
        },
        beginPendingUserAction: () => {
          params.handle.lastActivityAt = Date.now();
        },
        endPendingUserAction: () => {
          params.handle.lastActivityAt = Date.now();
        },
        ...(isDetachedTask
          ? { postToolUseAbortSignal: params.call.abortSignal }
          : {
              resolvePostToolUseWhole: async (dispatched, toolInput) => {
                const { entry, logged } = prepareRetention({
                  isError: false,
                  input: toolInput,
                  value: dispatched.value,
                  payload: dispatched.payload,
                });
                await params.handle.log.settled();
                return rowWhole(params.handle, entry, logged);
              },
            }),
      }
    );
    const dispatchPromise =
      isDetachedTask && launchedInFusionContext(params.toolDependencies)
        ? this.noticeDetachedTaskFailure(params.handle, signal, rawDispatch)
        : rawDispatch;
    params.handle.tasks.trackDispatch(params.call, dispatchPromise);
    let result: ReplDispatchedToolResult;
    let hookStoppedRun = false;
    try {
      result = await dispatchPromise;
    } catch (dispatchError) {
      // ToolExecutionControlError is a MetaError subclass that does not
      // restore its prototype, so match by name as bridge and ToolExecutor do.
      const preToolHookStop =
        dispatchError instanceof Error &&
        dispatchError.name === 'ToolExecutionControlError' &&
        dispatchError.cause instanceof HookStopError
          ? dispatchError.cause
          : undefined;
      // Only the selected run signal, a cancellation that stops this call, or
      // a foreground stop raised by this call's own PreToolUse hook owns
      // Script-level cancellation. A nested tool can be cancelled independently
      // while Promise.allSettled keeps the Script alive. Persist its ordinary
      // interrupted result so the transcript cannot retain a permanently
      // pending ToolUse. A call whose side effect landed keeps its own outcome.
      //
      // A run this call's hook stops answers the call with the hook's stop,
      // as a direct call reads, so the call is committed first: once the run
      // aborts, only a committed call still writes its own row. A run already
      // stopping keeps that stop's answer.
      const answersHookStop =
        preToolHookStop !== undefined &&
        !signal.aborted &&
        params.handle.cancellation === null &&
        !params.handle.controller.signal.aborted;
      if (answersHookStop) params.handle.tasks.commit(params.call);
      const preToolStoppedRun =
        preToolHookStop !== undefined &&
        this.stopForegroundTurn(params, preToolHookStop);
      const hookStopAnswer =
        preToolHookStop !== undefined && answersHookStop && preToolStoppedRun
          ? hookStopResultText(preToolHookStop.message)
          : undefined;
      hookStoppedRun = hookStopAnswer !== undefined;
      const runStoppedForCall =
        signal.aborted ||
        preToolStoppedRun ||
        (params.handle.cancellation !== null &&
          params.handle.tasks.isStoppedBy(
            params.call,
            params.handle.cancellation.kind
          ));
      if (
        runStoppedForCall &&
        !params.handle.tasks.mayRecordAfterAbort(params.call)
      ) {
        await this.awaitClaimedStop(params);
      }
      if (
        dispatchError instanceof ToolFeedbackError &&
        dispatchError.errorType
      ) {
        params.handle.callFailures.set(call.id, {
          category: ScriptFailureCategory.NestedTool,
          toolErrorType: dispatchError.errorType,
        });
      }
      result =
        hookStopAnswer !== undefined
          ? errorResult(hookStopAnswer, call.input)
          : isToolAbortError(dispatchError)
            ? errorResult(TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT, call.input)
            : errorResult(
                errorMessage(dispatchError),
                call.input,
                rowErrorMessage(dispatchError)
              );
    } finally {
      params.handle.tasks.finishDispatch(dispatchPromise);
    }
    if (result.mayHaveMutated) params.handle.mutations += 1;
    const respondedBy = params.handle.respondedBy.get(call.id);
    if (respondedBy) {
      result = { ...result, respondedBy };
    }
    const tool = getTUIToolRegistry().getToolByLlmId(call.name);

    const { entry, logged, record } = prepareRetention(result);
    const reminderCall = entry ?? {
      handle: '',
      toolName: call.name,
      label: retainedResultLabel(call.name, result.input),
    };
    if (result.llmReminders?.length) {
      params.handle.tally.reminded(reminderCall, result.llmReminders);
    }
    if (result.hookStop) {
      // The tool completed before its hook ended the turn, so its result
      // outlives the stop like any call whose side effect landed.
      params.handle.tasks.commit(params.call);
      hookStoppedRun = this.stopForegroundTurn(params, result.hookStop);
      // Unobserved run: no foreground stop took over, so carry the stop reason
      // as a framed model-only reminder beside the result while the run continues.
      if (!hookStoppedRun && result.hookStop.message) {
        params.handle.tally.reminded(reminderCall, [
          formatPostToolUseFeedback(result.hookStop.message),
        ]);
      }
    }
    const recorded =
      record === undefined
        ? result
        : { ...result, direct: recordedView(result, record) };
    // Built in the step the dispatch settles in, so a run that drains its
    // Task dispatches as it ends has every refusal they returned.
    const reply = this.reply(params, call, recorded, entry);
    try {
      await this.appendResult(
        params,
        tool,
        recorded,
        recorded.direct.whole ?? rowWhole(params.handle, entry, logged),
        isDetachedTask
          ? DETACHED_TASK_RESULT_STATES
          : params.handle.tasks.mayRecordAfterAbort(params.call)
            ? COMMITTED_CALL_RESULT_STATES
            : undefined
      );
    } finally {
      if (hookStoppedRun) await this.awaitClaimedStop(params);
    }
    return reply;
  }

  /**
   * Hand a nested hook's `continue: false` to the foreground turn observing
   * this run, in the step its verdict arrives: an observation that ends
   * while the call's row is written must not turn the stop into background
   * feedback. Returns whether the run is now stopping.
   */
  private stopForegroundTurn(
    params: InvocationContext,
    error: HookStopError
  ): boolean {
    this.host.endForegroundTurn(
      {
        runId: params.handle.runId,
        parentSessionId: params.handle.parentSessionId,
      },
      { kind: 'hook-stop', error }
    );
    return (
      params.handle.cancellation !== null ||
      params.handle.controller.signal.aborted
    );
  }

  /**
   * Settle the call so `cancelLiveEvaluation`'s committed drain does not stall,
   * then wait for the claimed cancellation to stop the worker before returning
   * any reply the guest program could catch. If persisting the cancellation
   * fence fails, abort the foreground controller and dispose the local worker
   * directly (leaving unrelated detached Tasks intact and durable state
   * recoverable) so the stopped worker cannot execute another tool.
   */
  private async awaitClaimedStop(params: InvocationContext): Promise<never> {
    const cancellation = params.handle.cancellation;
    if (cancellation) {
      params.handle.tasks.settle(params.call);
      try {
        await cancellation.promise;
      } catch {
        params.handle.controller.abort();
        await params.handle.worker?.dispose('abort').catch(() => {});
      }
    }
    throw new ToolAbortError();
  }

  /**
   * The worker's reply to `result`, as its row records it. A refused
   * detached Task is recorded as the reply is built, by the text its row
   * shows: the value is the program's, and a second read of it can throw or
   * answer differently. The work that follows the program's result waits
   * until the frame is queued for the worker: the fingerprints (a digest of
   * the whole value) and the tally, which count only what the program has.
   */
  private reply(
    params: InvocationContext,
    call: TranscriptToolCall,
    result: ReplDispatchedToolResult,
    entry: RetainedEntry | undefined
  ): ReplToolReply {
    const settled = { toolName: call.name, input: result.input };
    const errorText = result.isError
      ? (result.direct.modelText ?? toolResultText(result.direct.content))
      : undefined;
    if (result.isError) {
      params.handle.tasks.refuse(
        { toolUseId: call.id, ...settled },
        errorText ?? ''
      );
    }
    return {
      isError: result.isError,
      payload: result.payload,
      sent: () => {
        if (entry !== undefined) {
          this.host.retained.retain(entry, {
            input: result.input,
            value: result.value,
            payload: result.payload,
            isError: result.isError,
          });
        }
        params.handle.tally.settled({
          ...settled,
          ...(entry?.handle ? { handle: entry.handle } : {}),
          isError: result.isError,
          value: result.value,
          ...(errorText !== undefined ? { errorText } : {}),
        });
      },
    };
  }

  private async appendResult(
    params: InvocationContext,
    tool: FactoryTool | undefined,
    result: ReplDispatchedToolResult,
    whole: string,
    afterAbort?: ReadonlySet<`${ScriptRunStatus}`>
  ): Promise<void> {
    this.host.assertCanPersistResult(params.handle, afterAbort);
    await params.handle.transcript.settle(params.call.toolUseId, async () => {
      this.host.assertCanPersistResult(params.handle, afterAbort);
      const resultMessage = await createResultMessage(
        params.call,
        tool,
        result,
        whole
      );
      await appendScriptTranscriptMessage({
        sessionId: params.handle.parentSessionId,
        transcriptPath: params.handle.transcriptPath,
        message: resultMessage,
      });
      if (
        resultMessage.content[0]?.type !== MessageContentBlockType.ToolResult
      ) {
        throw new MetaError('Script result message is invalid');
      }
    });
  }
}
