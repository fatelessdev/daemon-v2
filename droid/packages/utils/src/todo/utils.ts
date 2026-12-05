import { logWarn } from '@factory/logging';

import { todoWriteInputSchema } from './schema';
import {
  isJsonShapedTodos,
  isValidTodoItem,
  joinTodoLines,
  normalizeTodoObject,
  parseStringFormat,
} from './todo-parsing-utils';

import type { TodoItem } from './schema';

/**
 * The list a JSON todos string holds, as an array or under a
 * `{ "todos": ... }` wrapper; undefined when it holds none. Only a string
 * shaped like JSON reaches JSON.parse, so plain text such as
 * "[completed] Task" never throws there.
 */
export function readTodosJson(str: string): unknown[] | string | undefined {
  if (!isJsonShapedTodos(str) && !(str.startsWith('[') && str.endsWith(']'))) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(str);
  } catch (error) {
    // Invalid JSON is an expected input format; the text parser is the fallback.
    if (!(error instanceof SyntaxError)) {
      logWarn('Failed to parse todo input as JSON', { cause: error });
    }
    return undefined;
  }
  if (Array.isArray(parsed)) return parsed;
  const wrapper = todoWriteInputSchema.safeParse(parsed);
  return wrapper.success ? wrapper.data.todos : undefined;
}

// Models often omit `id` and `priority`; renderers key rows on `id`.
function withTodoDefaults(item: TodoItem, index: number): TodoItem {
  const { id, priority }: Record<string, unknown> = item;
  return {
    ...item,
    id: typeof id === 'string' && id !== '' ? id : String(index + 1),
    priority:
      priority === 'high' || priority === 'medium' || priority === 'low'
        ? priority
        : 'high',
  };
}

/**
 * Parses various todo input formats into a normalized TodoItem array.
 * Supports:
 * - Array of TodoItem objects (old format), with model aliases normalized
 * - Array of strings (malformed LLM output)
 * - JSON string of array, or of a `{ "todos": ... }` wrapper
 * - Plain text string format (new format)
 *
 * JSON-shaped strings that are not a valid JSON array yield no items.
 */
export function parseTodos(todosParam: unknown): TodoItem[] {
  if (Array.isArray(todosParam)) {
    // Check if it's an array of strings (malformed LLM output) vs array of TodoItems
    if (todosParam.length > 0 && typeof todosParam[0] === 'string') {
      return parseStringFormat(joinTodoLines(todosParam));
    }
    // Validate that items have required fields
    return todosParam
      .map(normalizeTodoObject)
      .filter(isValidTodoItem)
      .map(withTodoDefaults);
  }

  if (typeof todosParam === 'string') {
    const str = todosParam.trim();
    const payload = readTodosJson(str);
    if (payload !== undefined) return parseTodos(payload);
    if (isJsonShapedTodos(str)) return [];

    // Parse new string format
    return parseStringFormat(str);
  }

  return [];
}
