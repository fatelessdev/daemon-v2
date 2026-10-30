import { logWarn } from '@factory/logging';

import {
  isJsonShapedTodos,
  isValidTodoItem,
  parseStringFormat,
} from './todo-parsing-utils';

import type { TodoItem } from './schema';

/**
 * Parses various todo input formats into a normalized TodoItem array.
 * Supports:
 * - Array of TodoItem objects (old format)
 * - Array of strings (malformed LLM output)
 * - JSON string of array
 * - Plain text string format (new format)
 *
 * JSON-shaped strings that are not a valid JSON array yield no items.
 */
export function parseTodos(todosParam: unknown): TodoItem[] {
  if (Array.isArray(todosParam)) {
    // Check if it's an array of strings (malformed LLM output) vs array of TodoItems
    if (todosParam.length > 0 && typeof todosParam[0] === 'string') {
      return parseStringFormat(todosParam.join('\n'));
    }
    // Validate that items have required fields
    const validItems = todosParam.filter(isValidTodoItem);
    return validItems;
  }

  if (typeof todosParam === 'string') {
    const str = todosParam.trim();
    const looksLikeJson = isJsonShapedTodos(str);

    // Try JSON array first
    if (looksLikeJson || str.startsWith('[')) {
      try {
        const parsed = JSON.parse(str);
        if (Array.isArray(parsed)) {
          // Check if it's array of strings (malformed) vs array of objects (old format)
          if (parsed.length > 0 && typeof parsed[0] === 'string') {
            return parseStringFormat(parsed.join('\n'));
          }
          // Validate items from JSON
          const validItems = parsed.filter(isValidTodoItem);
          return validItems;
        }
      } catch (error) {
        // Invalid JSON is an expected input format; the text parser is the fallback.
        if (!(error instanceof SyntaxError)) {
          logWarn('Failed to parse todo input as JSON', { cause: error });
        }
        // Not valid JSON, fall through to string format
      }
      if (looksLikeJson) {
        return [];
      }
    }

    // Parse new string format
    return parseStringFormat(str);
  }

  return [];
}
