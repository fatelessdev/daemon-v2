import { getConversationStateManager } from '@/services/ConversationStateManager';
import { getLocalSignalsService } from '@/services/LocalSignalsService';
import { getSessionService } from '@/services/SessionService';
import { parseTodosInput } from '@/utils/todo-utils';

import type { TodoWriteToolParams } from '@factory/droid-core/tools/definitions/todo';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Fires a LocalSignals pass when this update marks at least one todo item
 * completed that was not completed before - i.e. the agent just finished a
 * piece of the work it had laid out. Fires at most once per write, regardless
 * of how many items completed in it.
 *
 * Items are matched by `content` rather than `id`: the todo parser assigns
 * index-based ids for string/markdown plans, so ids are not stable across
 * writes, whereas the item text is.
 *
 * Fire-and-forget and isolated from the chat thread; the server gates whether
 * the org is opted in. Never throws: signalling must not interfere with todo
 * state updates.
 */
export function detectTodoCompletionSignal({
  previousTodos,
  nextTodos,
  history,
  sessionId,
}: {
  previousTodos: TodoWriteToolParams | null;
  nextTodos: TodoWriteToolParams;
  history: FactoryDroidMessage[];
  sessionId: string | null;
}): void {
  try {
    const nextItems = parseTodosInput(nextTodos);
    if (nextItems.length === 0) return;

    const previousItems = previousTodos ? parseTodosInput(previousTodos) : [];
    const previouslyCompleted = new Set(
      previousItems
        .filter((item) => item.status === 'completed')
        .map((item) => item.content)
    );

    const hasNewlyCompleted = nextItems.some(
      (item) =>
        item.status === 'completed' && !previouslyCompleted.has(item.content)
    );
    if (!hasNewlyCompleted) return;

    if (!sessionId) return;

    getLocalSignalsService().trigger({
      sessionId,
      messages: history,
      triggerReason: 'todo_completion',
    });
  } catch {
    // Never let signal triggering interfere with todo state updates.
  }
}

/**
 * TodoWrite-tool entry point. Gathers the previously persisted plan, the live
 * conversation history and the active session from the running services, then
 * runs {@link detectTodoCompletionSignal}. Lives with the signal (invoked from
 * the todo tool executor rather than ConversationStateManager) so the TodoWrite
 * tool owns its own completion signal. Never throws.
 */
export function maybeTriggerTodoCompletionSignal(
  nextTodos: TodoWriteToolParams
): void {
  try {
    const previousState = getSessionService().getLatestTodoState();
    detectTodoCompletionSignal({
      previousTodos: previousState?.todos ?? null,
      nextTodos,
      history: getConversationStateManager().getConversationHistory(),
      sessionId: getSessionService().getCurrentSessionId(),
    });
  } catch {
    // Never let signal triggering interfere with todo tool execution.
  }
}
