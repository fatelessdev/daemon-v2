import {
  isJsonShapedTodos,
  isTodoStatus,
  joinTodoLines,
  normalizeTodoObject,
  parseStringFormat,
  readTodosJson,
} from '@factory/utils/todo';

import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type {
  TodoItem,
  TodoWriteToolInput,
  TodoWriteToolParams,
} from '@factory/droid-core/tools/definitions/todo';

const EMPTY_TODO_CONTENT = '(no description)';

function normalizeTodoDisplayContent(content: string): string {
  const singleLineContent = content.replace(/[\r\n]+/g, ' ');
  const normalized = sanitizeTerminalDisplayText(singleLineContent, {
    stripSgr: true,
  })
    .replace(/[\r\n]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();

  return normalized || EMPTY_TODO_CONTENT;
}

function parseDisplayText(str: string): TodoItem[] {
  return parseStringFormat(str).map((item) => ({
    ...item,
    content: normalizeTodoDisplayContent(item.content),
  }));
}

/**
 * Parses todo input from either string format or array format
 * @param input - Raw input that may be string or array
 * @returns Array of TodoItem objects
 */
function coerceTodoItem(raw: unknown, index: number): TodoItem | null {
  const normalized = normalizeTodoObject(raw);
  if (!normalized || typeof normalized !== 'object') return null;
  const item = normalized as Record<string, unknown>;

  const content =
    typeof item.content === 'string' && item.content.trim().length > 0
      ? item.content
      : null;
  if (!content) return null;

  const id =
    typeof item.id === 'string' && item.id.length > 0
      ? item.id
      : String(index + 1);

  const rawStatus =
    typeof item.status === 'string' ? item.status.toLowerCase() : '';
  const status = isTodoStatus(rawStatus) ? rawStatus : 'pending';

  const rawPriority =
    typeof item.priority === 'string' ? item.priority.toLowerCase() : '';
  const priority: TodoItem['priority'] =
    rawPriority === 'low' || rawPriority === 'high' ? rawPriority : 'medium';

  return {
    id,
    content: normalizeTodoDisplayContent(content),
    status,
    priority,
  };
}

function coerceTodoItemArray(items: unknown[]): TodoItem[] {
  const result: TodoItem[] = [];
  items.forEach((item, index) => {
    const coerced = coerceTodoItem(item, index);
    if (coerced) result.push(coerced);
  });
  return result;
}

export function parseTodosInput(input: TodoWriteToolInput): TodoItem[] {
  const { todos } = input;

  if (Array.isArray(todos)) {
    // Check if it's an array of strings (malformed LLM output) vs array of TodoItems
    if (todos.length > 0 && typeof todos[0] === 'string') {
      return parseDisplayText(joinTodoLines(todos));
    }
    return coerceTodoItemArray(todos);
  }

  if (typeof todos !== 'string') {
    return [];
  }

  const str = todos.trim();
  const payload = readTodosJson(str);
  if (payload !== undefined) return parseTodosInput({ todos: payload });
  if (isJsonShapedTodos(str)) return [];

  // Parse new string format
  return parseDisplayText(str);
}

/**
 * Formats TODO list into a concise summary string
 * @param todos - TodoWriteToolParams containing the todo items
 * @returns Formatted summary string like "3 total (2 pending, 1 in progress, 0 completed)"
 */
export function formatTodoSummary(todos: TodoWriteToolParams): string {
  const { todos: todoItems } = todos;

  const items = Array.isArray(todoItems) ? todoItems : [];

  const pending = items.filter((t) => t.status === 'pending').length;
  const inProgress = items.filter((t) => t.status === 'in_progress').length;
  const completed = items.filter((t) => t.status === 'completed').length;

  return `${items.length} total (${pending} pending, ${inProgress} in progress, ${completed} completed)`;
}
