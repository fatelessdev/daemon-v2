import { TODO_STATUSES } from './schema';

import type { TodoItem } from './schema';

// The prefix stays narrow so plain lines such as "[pending] Task", "[x] Task"
// or "{WIP} Task" are never mistaken for JSON.
const JSON_TODOS_PATTERN = /^(?:\[\s*[{"]|\{\s*["}])/;

// Status words models send, keyed after lowercasing and joining words with `_`.
const TODO_STATUS_ALIASES = new Map<string, TodoItem['status']>([
  ...TODO_STATUSES.map((status) => [status, status] as const),
  ['todo', 'pending'],
  ['not_started', 'pending'],
  ['open', 'pending'],
  ['active', 'in_progress'],
  ['complete', 'completed'],
  ['done', 'completed'],
  ['finished', 'completed'],
]);

// Keys models use for an item's text instead of `content`, in priority order.
const TODO_CONTENT_ALIAS_KEYS = ['task', 'title', 'text', 'description'];
const EMPTY_TODO_CONTENT = '(no description)';

// An LLM that double-escapes a multi-line list sends the separator as `\n`.
// It splits only before a listed marker, which keeps the lookahead bounded.
const TODO_LINE_SEPARATOR = new RegExp(
  `\\n|\\\\n(?=[ \\t]*\\d+[.)][ \\t]*\\[(?:[ x-]?|${[
    ...TODO_STATUS_ALIASES.keys(),
  ]
    .map((status) => status.replace(/_/g, '[ _-]'))
    .join('|')})\\])`,
  'i'
);

// A line led by a bracketed marker, optionally after a number or bullet.
// Only status words are length-bounded; an unchecked box keeps any padding.
// `[\s\S]` instead of `.` keeps a U+2028 or `\r` in a description from
// backtracking into the whitespace before it.
const TODO_STATUS_LINE_PATTERN =
  /^(?:(?:\d+[.)]\s*)|(?:[-*]\s+))?\[(\s*|[^\]\n]{0,32})\]\s*([\s\S]*)$/;

export function isTodoStatus(value: unknown): value is TodoItem['status'] {
  return TODO_STATUSES.some((status) => status === value);
}

function normalizeTodoStatus(status: unknown): TodoItem['status'] | undefined {
  if (typeof status !== 'string') return undefined;
  return TODO_STATUS_ALIASES.get(
    status
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, '_')
  );
}

/**
 * Returns true when a trimmed todos string starts like a JSON array of
 * objects or strings, or a JSON object. Such input that fails to parse as a
 * JSON array must not reach the plain-text fallback, which would turn the raw
 * JSON into a single pending item.
 */
export function isJsonShapedTodos(str: string): boolean {
  return JSON_TODOS_PATTERN.test(str);
}

/**
 * Splits a line led by a status marker ("1. [done] Task", "- [x] Task",
 * "[In Progress] Task") into its status and the text after the marker.
 * Undefined when the brackets name no status, so "[WIP] Task" stays text.
 */
function parseTodoStatusLine(
  line: string
): { status: TodoItem['status']; text: string } | undefined {
  const match = line.match(TODO_STATUS_LINE_PATTERN);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  const mark = match[1].trim();
  const status =
    mark === ''
      ? 'pending'
      : mark === 'x' || mark === 'X'
        ? 'completed'
        : mark === '-'
          ? 'in_progress'
          : normalizeTodoStatus(mark);
  return status && { status, text: match[2] };
}

/**
 * Normalizes a todo object a model sent: the first non-empty of `content`,
 * `task`, `title`, `text` or `description` is copied to `content`, a
 * status alias becomes its canonical status, and a missing status becomes
 * pending. An object with a valid status but no text gets `(no description)`,
 * as the executor stores it. Other keys are kept. An object with no text and
 * no valid status (such as a schema placeholder) is returned unchanged, so
 * validation still rejects it.
 */
export function normalizeTodoObject(item: unknown): unknown {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const record = item as Record<string, unknown>;
  const contentKey = ['content', ...TODO_CONTENT_ALIAS_KEYS].find((key) => {
    const value = record[key];
    return typeof value === 'string' && value.trim() !== '';
  });
  const hasStatus = record.status !== undefined && record.status !== null;
  if (contentKey === undefined && !hasStatus) return item;

  const status = hasStatus
    ? (normalizeTodoStatus(record.status) ?? record.status)
    : 'pending';
  if (contentKey === undefined && !isTodoStatus(status)) return item;
  if (contentKey === 'content' && status === record.status) return item;
  return {
    ...record,
    content: contentKey ? record[contentKey] : EMPTY_TODO_CONTENT,
    status,
  };
}

/**
 * Joins the text entries of an array of todo lines. Other entries a model
 * mixed in are skipped: stringifying them yields "[object Object]" tasks, or
 * throws for a decoded object whose own `toString` is not a function.
 */
export function joinTodoLines(lines: unknown[]): string {
  return lines.filter((line) => typeof line === 'string').join('\n');
}

/**
 * Parses a string format todo list into TodoItem array.
 * Supports formats like:
 * - "1. [pending] Task description"
 * - "1) [completed] Task description"
 * - "[in_progress] Task description"
 * - "- [pending] Task description" (bullet + bracket-status)
 * - "1. [done] Task" / "[In Progress] Task" (status aliases, any case)
 * - "1. Task description" (auto-assigns pending)
 * - "- [x] Task" / "- [ ] Task" / "- [-] Task" (markdown checkboxes)
 * - "1. [x] Task" / "1) [ ] Task" (numbered checkboxes)
 * - "- Task description" / "* Task description" (bullets)
 * - Plain text lines (auto-assigns pending)
 */
export function parseStringFormat(str: string): TodoItem[] {
  const lines = str
    .trim()
    .split(TODO_LINE_SEPARATOR)
    .filter((line) => line.trim());

  if (lines.length === 0) {
    return [];
  }

  return lines.map((line, index) => {
    const trimmed = line.trim();

    // Status marker or checkbox: "1. [status] Task", "- [x] Task", "[ ] Task"
    const statusLine = parseTodoStatusLine(trimmed);
    if (statusLine) {
      return {
        id: String(index + 1),
        status: statusLine.status,
        content: statusLine.text.trim() || EMPTY_TODO_CONTENT,
        priority: 'high' as const,
      };
    }

    // Numbered without status: "1. content" or "1) content"
    const numberedMatch = trimmed.match(/^\d+[.)]\s+([\s\S]+)$/);
    if (numberedMatch?.[1] !== undefined) {
      return {
        id: String(index + 1),
        status: 'pending' as const,
        content: numberedMatch[1].trim(),
        priority: 'high' as const,
      };
    }

    // Bullet without status: "- content" or "* content"
    const bulletMatch = trimmed.match(/^[-*]\s+([\s\S]+)$/);
    if (bulletMatch?.[1] !== undefined) {
      return {
        id: String(index + 1),
        status: 'pending' as const,
        content: bulletMatch[1].trim(),
        priority: 'high' as const,
      };
    }

    // Plain text fallback: treat as pending
    return {
      id: String(index + 1),
      status: 'pending' as const,
      content: trimmed,
      priority: 'high' as const,
    };
  });
}
/**
 * Type guard to validate if an unknown value is a valid TodoItem.
 */
export function isValidTodoItem(item: unknown): item is TodoItem {
  if (!item || typeof item !== 'object') return false;
  const obj = item as Record<string, unknown>;
  return typeof obj.content === 'string' && isTodoStatus(obj.status);
}
