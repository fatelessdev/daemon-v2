import { getConversationStateManager } from '@/services/ConversationStateManager';
import { getLocalSignalsService } from '@/services/LocalSignalsService';
import { getSessionService } from '@/services/SessionService';
import { parseTodosInput } from '@/utils/todo-utils';

import type { TodoWriteToolParams } from '@factory/droid-core/tools/definitions/todo';

/**
 * TodoWrite-tool entry point, called before the new plan is persisted. Fires a
 * LocalSignals pass when this update marks at least one todo item completed
 * that was not completed in the previously persisted plan - i.e. the agent
 * just finished a piece of the work it had laid out. Fires at most once per
 * write, regardless of how many items completed in it.
 *
 * Items are matched by `content` rather than `id`: the todo parser assigns
 * index-based ids for string/markdown plans, so ids are not stable across
 * writes, whereas the item text is.
 *
 * Fire-and-forget and isolated from the chat thread; the server gates whether
 * the org is opted in. Never throws: signalling must not interfere with todo
 * tool execution.
 */
export function maybeTriggerTodoCompletionSignal(
  nextTodos: TodoWriteToolParams
): void {
  try {
    const nextItems = parseTodosInput(nextTodos);
    if (nextItems.length === 0) return;

    const sessionService = getSessionService();
    const previousTodos = sessionService.getLatestTodoState()?.todos;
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

    const sessionId = sessionService.getCurrentSessionId();
    if (!sessionId) return;

    getLocalSignalsService().trigger({
      sessionId,
      messages: getConversationStateManager().getConversationHistory(),
      triggerReason: 'todo_completion',
    });
  } catch {
    // Never let signal triggering interfere with todo tool execution.
  }
}
