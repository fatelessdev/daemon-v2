import {
  AgentTurnResultKind,
  ScriptFailureCategory,
} from '@factory/common/session';
import { taskCliTool } from '@factory/droid-core/tools/definitions/cli/taskCli';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { escapeSystemTags } from '@factory/utils/messages';
import { scrubToolOutputForSession } from '@/sandbox/hackbotAirgap';
import { buildTaskCompletionTurnMessageId } from '@factory/utils/session';

import { COMMITTED_CALL_SETTLE_MS } from '@/repl/constants';
import type {
  ReplInnerToolCall,
  ScriptBackgroundTask,
} from '@/repl/protocol/types';
import { retainedResultLabel } from '@/repl/ScriptRunPolicy';
import { ScriptRunError } from '@/repl/worker/errors';
import { getSessionService } from '@/services/SessionService';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import { getTaskInvocationOutcomeService } from '@/services/task-invocations/TaskInvocationOutcomeService';
import {
  announceTaskChildSettled,
  getTaskInvocation,
  getTaskInvocationById,
  getTaskInvocationByChildSessionId,
  getUnfinishedTaskInvocationsForParent,
  isResumableTaskInvocationStatus,
} from '@/services/task-invocations/taskInvocationStore';
import { getGraphemeSegmenter } from '@/utils/displayWidth';

/** The most graphemes a reported status keeps. */
const STATUS_MAX_GRAPHEMES = 80;

// Only this much of a report is read, so normalizing stays cheap however long
// the server's text is; a real status fills its line well before this.
const STATUS_SCAN_CHARS = 4096;

/**
 * A server's progress text as one short line: whitespace runs collapse to
 * one space, control and format characters (C1 controls, bidi overrides,
 * zero-width marks) are dropped, and at most `STATUS_MAX_GRAPHEMES` whole
 * graphemes are kept, so a cut never splits a combining sequence. Empty when
 * nothing visible is left.
 */
function statusLine(text: string): string {
  const line = text
    .slice(0, STATUS_SCAN_CHARS)
    .replace(/\s+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]+/gu, '')
    .replace(/ {2,}/gu, ' ')
    .trim();
  const graphemes: string[] = [];
  const safe = escapeSystemTags(scrubToolOutputForSession(line));
  for (const { segment } of getGraphemeSegmenter().segment(safe)) {
    if (graphemes.length === STATUS_MAX_GRAPHEMES) break;
    graphemes.push(segment);
  }
  return graphemes.join('').trimEnd();
}

/** Owns foreground waits and durable Task operations for one Script run. */
export class ScriptTasks {
  private readonly detachedController = new AbortController();

  private readonly dispatches = new Set<Promise<unknown>>();

  private readonly pendingToolUseIds = new Set<string>();

  /** Pending calls' newest status line, the latest report last. */
  private readonly statuses = new Map<string, string>();

  /** Nested calls whose side effect landed, settled ones included. */
  private readonly committedToolUseIds = new Set<string>();

  /** Set once an ending run stops waiting for committed calls. */
  private committedDrained = false;

  /** Committed calls not yet settled, by tool use id. */
  private readonly committedCalls = new Map<
    string,
    ReturnType<typeof Promise.withResolvers<void>>
  >();

  /**
   * Each detached Task whose promise the program has not taken, in call
   * order, with the failure that reports it once the host has refused its
   * launch.
   */
  private readonly launches = new Map<string, ScriptRunError | undefined>();

  /** Nested calls accepted and not yet settled; a detached Task is not counted. */
  get pendingCalls(): number {
    return this.pendingToolUseIds.size;
  }

  isTaskToolName(toolName: string): boolean {
    return toolName === taskCliTool.llmId;
  }

  accept(call: Pick<ReplInnerToolCall, 'toolUseId' | 'detached'>): void {
    if (call.detached) {
      this.launches.set(call.toolUseId, undefined);
      return;
    }
    this.pendingToolUseIds.add(call.toolUseId);
  }

  /**
   * Record the error the tool answered a nested call with, as soon as the
   * host has that answer and before the worker reads it, so a launch is
   * reported even when the worker dies first. A host failure after the
   * answer (a result row that cannot be written) is the run's own failure,
   * never a second verdict on the launch. Only a detached Task's is kept:
   * any other call's rejection reaches the program where it waits for the
   * call.
   */
  refuse(
    call: Pick<ReplInnerToolCall, 'toolUseId' | 'toolName' | 'input'>,
    reason: string
  ): void {
    if (!this.launches.has(call.toolUseId)) return;
    const label = retainedResultLabel(call.toolName, call.input);
    this.launches.set(
      call.toolUseId,
      new ScriptRunError(
        `Detached Task${label === '' ? '' : ` "${label}"`} was not launched: ${reason}`,
        ScriptFailureCategory.NestedTool,
        { toolUseId: call.toolUseId }
      )
    );
  }

  /**
   * The program took a detached Task's promise: a refusal of that launch,
   * received already or still to come, is its own to handle. False for a
   * call that is not a detached launch still unclaimed.
   */
  claim(toolUseId: string): boolean {
    return this.launches.delete(toolUseId);
  }

  /**
   * The refused launches nothing else reports, in call order: the program
   * never took the Task's promise, and `handoff` does not list the call. A
   * launch that failed after its invocation went live is handed back there
   * instead, which reports it.
   */
  unclaimedRefusals(handoff: ReadonlyMap<string, unknown>): ScriptRunError[] {
    return [...this.launches].flatMap(([toolUseId, refusal]) =>
      refusal === undefined || handoff.has(toolUseId) ? [] : [refusal]
    );
  }

  /** The status line the most recent report of a pending call carried. */
  get latestStatus(): string | undefined {
    return [...this.statuses.values()].at(-1);
  }

  /**
   * Record a pending call's progress text as its status line (see
   * `statusLine`). A settled call's report, and one with nothing visible,
   * is dropped.
   */
  reportStatus(call: Pick<ReplInnerToolCall, 'toolUseId'>, text: string): void {
    if (!this.pendingToolUseIds.has(call.toolUseId)) return;
    const line = statusLine(text);
    if (line === '') return;
    this.statuses.delete(call.toolUseId);
    this.statuses.set(call.toolUseId, line);
  }

  settle(call: Pick<ReplInnerToolCall, 'toolUseId'>): void {
    this.pendingToolUseIds.delete(call.toolUseId);
    this.statuses.delete(call.toolUseId);
    this.committedCalls.get(call.toolUseId)?.resolve();
    this.committedCalls.delete(call.toolUseId);
  }

  commit(call: Pick<ReplInnerToolCall, 'toolUseId'>): void {
    if (this.committedToolUseIds.has(call.toolUseId)) return;
    this.committedToolUseIds.add(call.toolUseId);
    this.committedCalls.set(call.toolUseId, Promise.withResolvers<void>());
  }

  isCommitted(call: Pick<ReplInnerToolCall, 'toolUseId'>): boolean {
    return this.committedToolUseIds.has(call.toolUseId);
  }

  /**
   * Whether a committed call may still record its own result once the run is
   * aborted. After the drain the ending run owns the row, so a call that
   * outlasts or misses it must not write a second one.
   */
  mayRecordAfterAbort(call: Pick<ReplInnerToolCall, 'toolUseId'>): boolean {
    return !this.committedDrained && this.isCommitted(call);
  }

  signalFor(
    call: Pick<ReplInnerToolCall, 'detached'>,
    foregroundSignal: AbortSignal
  ): AbortSignal {
    return call.detached ? this.detachedController.signal : foregroundSignal;
  }

  /**
   * Whether a run cancellation of `kind` stops `call`: an interrupt keeps
   * detached Tasks alive (matching a direct background Task), while a kill
   * aborts them too.
   */
  isStoppedBy(
    call: Pick<ReplInnerToolCall, 'detached'>,
    kind: 'interrupt' | 'kill'
  ): boolean {
    return !call.detached || kind === 'kill';
  }

  trackDispatch(
    call: Pick<ReplInnerToolCall, 'toolName'>,
    dispatch: Promise<unknown>
  ): void {
    if (this.isTaskToolName(call.toolName)) this.dispatches.add(dispatch);
  }

  finishDispatch(dispatch: Promise<unknown>): void {
    this.dispatches.delete(dispatch);
  }

  abortDetached(): void {
    this.detachedController.abort();
  }

  async drainAdmissions(): Promise<void> {
    await Promise.allSettled([...this.dispatches]);
  }

  /**
   * Wait, up to a bound, for calls whose side effect landed to settle, so an
   * ending run keeps their results instead of recording them interrupted, as
   * a direct turn keeps a committed call. A call that commits while the
   * earlier ones settle is waited for too.
   */
  async drainCommitted(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const expired = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, COMMITTED_CALL_SETTLE_MS);
    });
    try {
      while (this.committedCalls.size > 0 && !timedOut) {
        await Promise.race([
          Promise.allSettled(
            [...this.committedCalls.values()].map(({ promise }) => promise)
          ),
          expired,
        ]);
      }
    } finally {
      clearTimeout(timer);
      this.committedDrained = true;
    }
  }

  unfinishedToolUseIds(parentSessionId: string): ReadonlySet<string> {
    return new Set(
      getUnfinishedTaskInvocationsForParent(parentSessionId).map(
        ({ parentToolUseId }) => parentToolUseId
      )
    );
  }

  async closeForToolUse(params: {
    parentSessionId: string;
    toolUseId: string;
    includeBackground: boolean;
    seenInvocations: Set<string>;
  }): Promise<string | undefined> {
    const invocation = getTaskInvocation({
      parentSessionId: params.parentSessionId,
      parentToolUseId: params.toolUseId,
    });
    if (!invocation) return undefined;
    if (
      (!params.includeBackground && invocation.runInBackground) ||
      (!isResumableTaskInvocationStatus(invocation.status) &&
        !(
          params.includeBackground &&
          invocation.runInBackground &&
          invocation.completionReason === AgentTurnCompletionReason.Cancelled
        )) ||
      params.seenInvocations.has(invocation.taskInvocationId)
    ) {
      return invocation.childSessionId;
    }
    params.seenInvocations.add(invocation.taskInvocationId);
    const isStillLatest = () =>
      getTaskInvocationByChildSessionId(invocation.childSessionId)
        ?.taskInvocationId === invocation.taskInvocationId;
    const injector = invocation.runInBackground
      ? getBackgroundTaskCompletionInjector()
      : undefined;
    const completionWasOwed =
      injector?.isParentCompletionOwed(invocation.taskInvocationId) ?? false;
    const producer = injector?.untrackBackgroundChild({
      childSessionId: invocation.childSessionId,
      taskInvocationId: invocation.taskInvocationId,
    });
    try {
      const cancelled =
        await getTaskInvocationOutcomeService().closeIncompleteInvocation(
          invocation,
          isStillLatest
        );
      if (cancelled && invocation.runInBackground) {
        // Explicit cancellation, including an aborted admission, settles the
        // parent's owed turn. An exact child outcome still owes its normal wake.
        await getSessionService().appendAgentTurnOutcomes({
          sessionId: invocation.parentSessionId,
          outcomes: [
            {
              type: 'agent_turn_outcome',
              turnId: buildTaskCompletionTurnMessageId(
                invocation.taskInvocationId
              ),
              reason: AgentTurnCompletionReason.Cancelled,
              resultKind: AgentTurnResultKind.Null,
            },
          ],
        });
      } else if (completionWasOwed && isStillLatest()) {
        const completed = getTaskInvocationByChildSessionId(
          invocation.childSessionId
        );
        if (completed?.completionReason !== undefined) {
          // Exact completion won cleanup; keep its existing live owner instead
          // of requiring a parent reload to restore the completion wake.
          injector?.trackBackgroundChild({
            producer,
            parentSessionId: completed.parentSessionId,
            childSessionId: completed.childSessionId,
            parentToolUseId: completed.parentToolUseId,
            taskInvocationId: completed.taskInvocationId,
            deliveryEligible: true,
          });
        }
      }
      // Cleanup unsubscribed the injector, and an aborted Task executor does
      // not announce a child it could not confirm closed, so nothing else
      // tells the parent's clients this child settled.
      announceTaskChildSettled({
        invocation: getTaskInvocationById(invocation.taskInvocationId),
      });
    } catch (error) {
      if (isStillLatest()) {
        injector?.trackBackgroundChild({
          producer,
          parentSessionId: invocation.parentSessionId,
          childSessionId: invocation.childSessionId,
          parentToolUseId: invocation.parentToolUseId,
          taskInvocationId: invocation.taskInvocationId,
          deliveryEligible: false,
        });
      }
      throw error;
    }
    return invocation.childSessionId;
  }

  /**
   * The Tasks a Script hands back, by the tool use that started each: every
   * call whose invocation can still resume, a foreground one only when
   * `includeForeground`.
   */
  prepareHandoff(params: {
    parentSessionId: string;
    taskToolUseIds: readonly string[];
    includeForeground: boolean;
  }): ReadonlyMap<string, ScriptBackgroundTask> {
    const handoff = new Map<string, ScriptBackgroundTask>();
    for (const toolUseId of params.taskToolUseIds) {
      const invocation = getTaskInvocation({
        parentSessionId: params.parentSessionId,
        parentToolUseId: toolUseId,
      });
      if (
        invocation &&
        (params.includeForeground || invocation.runInBackground) &&
        isResumableTaskInvocationStatus(invocation.status)
      ) {
        handoff.set(toolUseId, {
          taskId: invocation.childSessionId,
          ...(invocation.description
            ? { description: invocation.description }
            : {}),
        });
      }
    }
    return handoff;
  }

  enableHandoff(params: {
    parentSessionId: string;
    backgroundTasks?: readonly ScriptBackgroundTask[];
  }): void {
    for (const task of params.backgroundTasks ?? []) {
      const invocation = getTaskInvocationByChildSessionId(task.taskId);
      if (
        invocation?.parentSessionId === params.parentSessionId &&
        invocation.runInBackground
      ) {
        getBackgroundTaskCompletionInjector().trackBackgroundChild({
          parentSessionId: invocation.parentSessionId,
          childSessionId: invocation.childSessionId,
          parentToolUseId: invocation.parentToolUseId,
          taskInvocationId: invocation.taskInvocationId,
          deliveryEligible: true,
        });
      }
    }
  }
}
