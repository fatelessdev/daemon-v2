import { ToolExecutionErrorType } from '@factory/common/session';
import {
  TODO_MAX_ITEMS_LENGTH,
  TODO_ITEM_MAX_CHAR_LENGTH,
  TODO_WRITE_INPUT_FORMAT,
} from '@factory/droid-core/tools/definitions/todo';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import {
  isJsonShapedTodos,
  isTodoStatus,
  joinTodoLines,
  normalizeTodoObject,
  parseStringFormat,
  readTodosJson,
} from '@factory/utils/todo';

import { getConversationStateManager } from '@/services/ConversationStateManager';
import { maybeTriggerTodoCompletionSignal } from '@/services/local-signals/todoCompletionSignal';
import { getSessionService } from '@/services/SessionService';
import type {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';

import type {
  TodoItem,
  TodoWriteToolInput,
  TodoWriteToolResult,
} from '@factory/droid-core/tools/definitions/todo';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

const MALFORMED_JSON_TODOS_ERROR = `todos must be plain text, not JSON.\n\n${TODO_WRITE_INPUT_FORMAT}`;
const NO_TASK_ENTRIES_ERROR = `todos lists no task entries.\n\n${TODO_WRITE_INPUT_FORMAT}`;

export function parseTodos(input: string | unknown[]): TodoItem[] {
  if (Array.isArray(input)) {
    // Check if it's an array of strings (malformed LLM output) vs array of TodoItems
    if (input.length > 0 && typeof input[0] === 'string') {
      // Array of strings - join and parse as string format. Only an
      // explicitly empty list clears the plan, so blank lines do not.
      const todos = parseStringFormat(joinTodoLines(input));
      if (todos.length === 0) throw new MetaError(NO_TASK_ENTRIES_ERROR);
      return todos;
    }
    return input.map(normalizeTodoObject) as TodoItem[];
  }

  const str = String(input).trim();
  const payload = readTodosJson(str);
  if (payload !== undefined) return parseTodos(payload);
  if (isJsonShapedTodos(str)) {
    throw new MetaError(MALFORMED_JSON_TODOS_ERROR);
  }

  return parseStringFormat(str);
}

export class TodoWriteCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  TodoWriteToolResult,
  never,
  TodoWriteToolInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: TodoWriteToolInput
  ): AsyncGenerator<DraftToolFeedback<TodoWriteToolResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    let todos: TodoItem[];
    try {
      todos = parseTodos(parameters.todos);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid format';
      yield this.error(message);
      return;
    }

    // Truncate to max items instead of erroring
    if (todos.length > TODO_MAX_ITEMS_LENGTH) {
      todos = todos.slice(0, TODO_MAX_ITEMS_LENGTH);
    }

    // Filter out non-object entries (e.g. null, numbers, booleans) to avoid runtime crashes
    const parsedCount = todos.length;
    todos = todos.filter(
      (item): item is TodoItem => !!item && typeof item === 'object'
    );
    // Only an explicitly empty list clears the plan.
    if (parsedCount > 0 && todos.length === 0) {
      yield this.error(NO_TASK_ENTRIES_ERROR);
      return;
    }

    for (const [i, todo] of todos.entries()) {
      // Normalization gives every object with text a status, so one without
      // has neither (such as a schema placeholder).
      if (todo.status === undefined || todo.status === null) {
        yield this.error(
          `Todo item ${i + 1}: missing content and status\n\n${TODO_WRITE_INPUT_FORMAT}`
        );
        return;
      }

      // Auto-fill empty or non-string content instead of erroring
      if (
        !todo.content ||
        typeof todo.content !== 'string' ||
        !todo.content.trim()
      ) {
        todo.content = '(no description)';
      }

      if (todo.content.length > TODO_ITEM_MAX_CHAR_LENGTH) {
        yield this.error(
          `Todo item ${i + 1}: content cannot exceed ${TODO_ITEM_MAX_CHAR_LENGTH} characters`
        );
        return;
      }

      if (!isTodoStatus(todo.status)) {
        yield this.error(
          `Todo item ${i + 1}: status must be pending, in_progress, or completed\n\n${TODO_WRITE_INPUT_FORMAT}`
        );
        return;
      }

      if (todo.priority && !['high', 'medium', 'low'].includes(todo.priority)) {
        yield this.error(
          `Todo item ${i + 1}: priority must be high, medium, or low`
        );
        return;
      }
    }

    // Store normalized todos back in parameters for downstream consumers
    (parameters as { todos: TodoItem[] }).todos = todos;

    // Fire the LocalSignals todo-completion pass when this write newly completes
    // an item. This must read the previous plan before the new state is
    // persisted. Owned by the todo tool, fire-and-forget, server-gated.
    maybeTriggerTodoCompletionSignal({ todos });

    this.persistTodoState(dependencies, todos);

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: 'TODO List Updated',
    };
  }

  private persistTodoState(
    dependencies: CliClientToolDependencies,
    todos: TodoItem[]
  ): void {
    const sessionService = getSessionService();
    if (sessionService.getCurrentSessionId() !== dependencies.sessionId) return;

    sessionService.appendTodoState(
      { todos },
      getConversationStateManager().getVisibleUserMessageCount()
    );
  }

  private error(llmError: string): DraftToolFeedback<TodoWriteToolResult> {
    return {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType: ToolExecutionErrorType.InvalidParameterLLMError,
      llmError,
      userError: 'Invalid TODO parameters',
    };
  }
}
