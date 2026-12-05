import {
  findToolAnswers,
  MessageContentBlockType,
  TOOL_RESULT_PENDING_MARKER,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { logWarn } from '../../deps';
import { isRecord } from '../../utils';

import type { SessionTodoItem, SessionTodoList } from './types';
import type {
  FactoryDroidMessage,
  ToolResultBlock,
  ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

const TODO_WRITE_TOOL_NAME = 'TodoWrite';
// Mirrors isJsonShapedTodos in @factory/utils/todo, which daemon-sdk cannot
// import because @factory/utils depends on this package.
const JSON_TODOS_PATTERN = /^(?:\[\s*[{"]|\{\s*["}])/;

interface AcceptedTodoItem {
  content: string;
  status: SessionTodoItem['status'];
  id?: unknown;
  priority?: unknown;
}

// Mirrors the acceptance rules of the canonical TodoWrite parser in
// @factory/droid-core (only content and a valid status are required);
// daemon-client cannot depend on droid-core, so the rules are duplicated
// here. Diverging would leave currentTodos stale for shapes the transcript
// fallback still accepts, and renders a plan the CLI parses differently:
// TODO_LINE_SEPARATOR below repeats its line-splitting rule.
function isAcceptedTodoItem(item: unknown): item is AcceptedTodoItem {
  return (
    isRecord(item) &&
    typeof item.content === 'string' &&
    (item.status === 'pending' ||
      item.status === 'in_progress' ||
      item.status === 'completed')
  );
}

// Mirrors normalizeTodoObject and the status aliases in @factory/utils/todo.
const TODO_STATUS_ALIASES = new Map<string, SessionTodoItem['status']>([
  ['pending', 'pending'],
  ['todo', 'pending'],
  ['not_started', 'pending'],
  ['open', 'pending'],
  ['in_progress', 'in_progress'],
  ['active', 'in_progress'],
  ['completed', 'completed'],
  ['complete', 'completed'],
  ['done', 'completed'],
  ['finished', 'completed'],
]);
const TODO_CONTENT_KEYS = ['content', 'task', 'title', 'text', 'description'];
const EMPTY_TODO_CONTENT = '(no description)';

function normalizeTodoStatus(
  status: unknown
): SessionTodoItem['status'] | undefined {
  if (typeof status !== 'string') return undefined;
  return TODO_STATUS_ALIASES.get(
    status
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, '_')
  );
}

function normalizeTodoObject(item: unknown): unknown {
  if (!isRecord(item)) return item;
  const contentKey = TODO_CONTENT_KEYS.find((key) => {
    const value = item[key];
    return typeof value === 'string' && value.trim() !== '';
  });
  const hasStatus = item.status !== undefined && item.status !== null;
  if (contentKey === undefined && !hasStatus) return item;
  return {
    ...item,
    content: contentKey ? item[contentKey] : EMPTY_TODO_CONTENT,
    status: hasStatus
      ? (normalizeTodoStatus(item.status) ?? item.status)
      : 'pending',
  };
}

function normalizeTodoItems(items: unknown[]): SessionTodoItem[] {
  return items
    .map(normalizeTodoObject)
    .filter(isAcceptedTodoItem)
    .map((item, index) => ({
      id: typeof item.id === 'string' ? item.id : String(index + 1),
      content: item.content,
      status: item.status,
      priority:
        item.priority === 'high' ||
        item.priority === 'medium' ||
        item.priority === 'low'
          ? item.priority
          : 'high',
    }));
}

// Mirrors parseStringFormat in @factory/utils/todo: an LLM that double-escapes
// a multi-line list sends the separator as `\n`, so it splits lines too.
const TODO_LINE_SEPARATOR = new RegExp(
  `\\n|\\\\n(?=[ \\t]*\\d+[.)][ \\t]*\\[(?:[ x-]?|${[
    ...TODO_STATUS_ALIASES.keys(),
  ]
    .map((status) => status.replace(/_/g, '[ _-]'))
    .join('|')})\\])`,
  'i'
);
const TODO_STATUS_LINE_PATTERN =
  /^(?:(?:\d+[.)]\s*)|(?:[-*]\s+))?\[(\s*|[^\]\n]{0,32})\]\s*([\s\S]*)$/;

function parseTodoString(input: string): SessionTodoItem[] {
  const lines = input
    .trim()
    .split(TODO_LINE_SEPARATOR)
    .filter((line) => line.trim().length > 0);

  return lines.map((line, index) => {
    const trimmed = line.trim();
    const statusMatch = trimmed.match(TODO_STATUS_LINE_PATTERN);
    const mark = statusMatch?.[1]?.trim();
    const status =
      mark === undefined
        ? undefined
        : mark === ''
          ? 'pending'
          : mark === 'x' || mark === 'X'
            ? 'completed'
            : mark === '-'
              ? 'in_progress'
              : normalizeTodoStatus(mark);
    const description = statusMatch?.[2];
    if (description !== undefined && status !== undefined) {
      return {
        id: String(index + 1),
        status,
        content: description.trim() || EMPTY_TODO_CONTENT,
        priority: 'high',
      };
    }

    const numberedMatch = trimmed.match(/^\d+[.)]\s+([\s\S]+)$/);
    const bulletMatch = trimmed.match(/^[-*]\s+([\s\S]+)$/);
    return {
      id: String(index + 1),
      status: 'pending',
      content: (numberedMatch?.[1] ?? bulletMatch?.[1] ?? trimmed).trim(),
      priority: 'high',
    };
  });
}

function parseTodos(todosParam: unknown): SessionTodoItem[] {
  if (Array.isArray(todosParam)) {
    if (todosParam.length > 0 && typeof todosParam[0] === 'string') {
      // Mirrors joinTodoLines in @factory/utils/todo.
      return parseTodoString(
        todosParam.filter((line) => typeof line === 'string').join('\n')
      );
    }
    return normalizeTodoItems(todosParam);
  }

  if (typeof todosParam !== 'string') {
    return [];
  }

  const trimmed = todosParam.trim();
  const looksLikeJson = JSON_TODOS_PATTERN.test(trimmed);
  // Mirrors readTodosJson in @factory/utils/todo.
  if (looksLikeJson || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const payload =
        isRecord(parsed) && !Array.isArray(parsed) && 'todos' in parsed
          ? parsed.todos
          : parsed;
      if (typeof payload === 'string' || Array.isArray(payload)) {
        return parseTodos(payload);
      }
    } catch (error) {
      // SyntaxError is the expected outcome for plain-text lists such as
      // "[pending] Task", and its message quotes the input.
      if (!(error instanceof SyntaxError)) {
        logWarn('[Daemon] Failed to parse TodoWrite todos as JSON', {
          cause: error,
        });
      }
    }
    // Unparseable JSON would otherwise become one pending item holding the
    // raw JSON; yield nothing so the previous todo state stays current.
    if (looksLikeJson) {
      return [];
    }
  }

  return parseTodoString(trimmed);
}

/**
 * Returns true when a tool-use block is a TodoWrite call.
 */
function isTodoWriteToolUse(toolUse: ToolUseBlock): boolean {
  return toolUse.name === TODO_WRITE_TOOL_NAME;
}

/**
 * Parses a TodoWrite tool use into daemon session Todo state.
 */
export function getTodoListFromToolUse(
  toolUse: ToolUseBlock
): SessionTodoList | null {
  if (toolUse.name !== TODO_WRITE_TOOL_NAME) {
    return null;
  }

  if (
    typeof toolUse.input !== 'object' ||
    toolUse.input === null ||
    !('todos' in toolUse.input)
  ) {
    return null;
  }

  const todos = parseTodos(toolUse.input.todos);
  return todos.length > 0 ? { todos } : null;
}

/**
 * The latest TodoWrite in session history whose answer applied its list: a
 * call still pending, or answered with an error, never became the plan.
 */
export function getLatestTodoWriteToolUse(
  messages: FactoryDroidMessage[]
): ToolUseBlock | null {
  const answers = findToolAnswers(messages);
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i]?.content ?? [];
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j];
      if (block?.type !== MessageContentBlockType.ToolUse) continue;
      const answer = answers.get(block.id);
      if (answer && !answer.block.isError && getTodoListFromToolUse(block)) {
        return block;
      }
    }
  }
  return null;
}

/**
 * The plan a session's TodoWrite calls set, kept current as the calls and
 * their results arrive.
 */
export class SessionTodoTracker {
  private readonly onChange: () => void;

  private currentTodos: SessionTodoList | null = null;

  // Index of TodoWrite tool-use blocks by tool-use id so todo state updates
  // on tool results are O(1) instead of rescanning the whole transcript.
  private todoToolUsesById: Map<string, ToolUseBlock> = new Map();

  // Recency guard: tool-use ids are assigned monotonically increasing
  // sequence numbers on first track, and currentTodos remembers the sequence
  // that produced it, so a re-delivered success result for an older TodoWrite
  // (notification replay, reconnect result overwrites) cannot regress the
  // list to an earlier state.
  private todoToolUseSequenceById: Map<string, number> = new Map();

  private nextTodoToolUseSequence = 0;

  private currentTodosSequence = -1;

  /** `onChange` runs each time the current list is set. */
  constructor(onChange: () => void) {
    this.onChange = onChange;
  }

  getCurrentTodos(): SessionTodoList | null {
    return this.currentTodos;
  }

  trackTodoToolUse(toolUse: ToolUseBlock): void {
    if (!isTodoWriteToolUse(toolUse)) {
      return;
    }
    this.todoToolUsesById.set(toolUse.id, toolUse);
    if (!this.todoToolUseSequenceById.has(toolUse.id)) {
      this.todoToolUseSequenceById.set(
        toolUse.id,
        this.nextTodoToolUseSequence++
      );
    }
  }

  trackTodoToolUses(message: FactoryDroidMessage): void {
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolUse) {
        this.trackTodoToolUse(block);
      }
    }
  }

  updateTodoStateForToolResult(toolResult: ToolResultBlock): void {
    const toolUse = this.todoToolUsesById.get(toolResult.toolUseId);
    if (!toolUse) {
      return;
    }

    if (toolResult.content === TOOL_RESULT_PENDING_MARKER) {
      return;
    }
    // Only an applied TodoWrite is ever the plan, so an error changes none.
    if (toolResult.isError) return;
    const sequence = this.todoToolUseSequenceById.get(toolUse.id) ?? -1;
    if (sequence < this.currentTodosSequence) {
      return;
    }

    const todoList = getTodoListFromToolUse(toolUse);
    if (!todoList) {
      return;
    }

    this.currentTodos = todoList;
    this.currentTodosSequence = sequence;
    this.onChange();
  }

  applyTodoStateFromMessage(message: FactoryDroidMessage): void {
    this.trackTodoToolUses(message);
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolResult) {
        this.updateTodoStateForToolResult(block);
      }
    }
  }

  rebuildTodoStateFromMessages(messages: FactoryDroidMessage[]): void {
    this.todoToolUsesById.clear();
    this.todoToolUseSequenceById.clear();
    this.nextTodoToolUseSequence = 0;
    for (const message of messages) {
      this.trackTodoToolUses(message);
    }
    this.projectTodoStateFromMessages(messages);
  }

  private projectTodoStateFromMessages(messages: FactoryDroidMessage[]): void {
    const latestTodoToolUse = getLatestTodoWriteToolUse(messages);
    this.currentTodos = latestTodoToolUse
      ? getTodoListFromToolUse(latestTodoToolUse)
      : null;
    this.currentTodosSequence = latestTodoToolUse
      ? (this.todoToolUseSequenceById.get(latestTodoToolUse.id) ?? -1)
      : -1;
    this.onChange();
  }
}
