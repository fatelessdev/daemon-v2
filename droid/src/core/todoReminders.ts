import { SESSION_TAG_BTW_FORK } from '@factory/common/session';
import { SYSTEM_REMINDER_START } from '@factory/droid-sdk-core/protocol/droid';
import {
  ContentBlock,
  FactoryDroidMessage,
  MessageContentBlockType,
  ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  isScriptLifecycleWrapper,
  shouldBeVisibleToLLM,
} from '@factory/utils/messages';
import { hasSubagentSessionTag } from '@factory/utils/session';

import {
  TODO_COMPLETION_REMINDER,
  TODO_COMPLETION_REMINDER_LEAD,
  TODO_STALE_REMINDER_LEAD,
  TODO_WRITE_NOT_CALLED_REMINDER,
  TODO_WRITE_NOT_CALLED_REMINDER_LEAD,
} from '@/hooks/constants';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';
import { parseTodosInput } from '@/utils/todo-utils';

import type { TodoWriteToolParams } from '@factory/droid-core/tools/definitions/todo';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';

/**
 * Plan nudges belong to the session that owns the plan. Subagents hand their
 * final message back as a result, and /btw side chats inherit the main
 * session's open plan without owning it, so a nudge there pushes the model
 * into continuing the main task.
 */
export function isExemptFromTodoNudges(
  sessionTags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return (
    hasSubagentSessionTag(sessionTags) ||
    (sessionTags?.some(({ name }) => name === SESSION_TAG_BTW_FORK) ?? false)
  );
}

function isToolUseBlock(block: ContentBlock): block is ToolUseBlock {
  return block.type === MessageContentBlockType.ToolUse;
}

function isReminderRelevantToolUse(
  message: FactoryDroidMessage,
  toolUse: ToolUseBlock
): boolean {
  const isScriptOwned = toolUse.scriptExecution !== undefined;
  return (
    !isScriptLifecycleWrapper(toolUse.name, isScriptOwned) &&
    (isScriptOwned || shouldBeVisibleToLLM(message))
  );
}

/**
 * Counts relevant tool calls since the last TodoWrite call in canonical
 * history. Direct LLM-visible calls and Script-owned nested calls count;
 * unrelated UserOnly calls and Script lifecycle wrappers do not. Returns the
 * count if TodoWrite was found, or the total count otherwise. `countCeiling` stops
 * the reverse scan once that many calls have been seen: callers comparing
 * against a threshold only need "at least N", and a long TodoWrite-free
 * session would otherwise pay a full-history walk every turn.
 */
export function countToolCallsSinceLastTodoWrite(
  conversationHistory: readonly FactoryDroidMessage[],
  countCeiling: number = Number.POSITIVE_INFINITY
): number {
  let toolCallCount = 0;
  for (let i = conversationHistory.length - 1; i >= 0; i--) {
    const msg = conversationHistory[i];
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      // Iterate blocks in reverse to correctly count tool calls that appear
      // after a TodoWrite within the same assistant message.
      for (let j = msg.content.length - 1; j >= 0; j--) {
        const block = msg.content[j];
        if (isToolUseBlock(block) && isReminderRelevantToolUse(msg, block)) {
          if (block.name === 'TodoWrite') {
            return toolCallCount;
          }
          toolCallCount++;
          if (toolCallCount >= countCeiling) {
            return toolCallCount;
          }
        }
      }
    }
  }
  return toolCallCount;
}

/**
 * Whether the most recent relevant tool call in canonical history is a TodoWrite.
 * Used to suppress the end-of-turn completion nudge right after a plan
 * refresh: nagging then adds nothing and, history being append-only, would be
 * paid for the rest of the session. False when there are no tool calls at all.
 */
export function isTodoPlanFreshlyUpdated(
  conversationHistory: readonly FactoryDroidMessage[]
): boolean {
  for (let i = conversationHistory.length - 1; i >= 0; i--) {
    const msg = conversationHistory[i];
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (let j = msg.content.length - 1; j >= 0; j--) {
      const block = msg.content[j];
      if (isToolUseBlock(block) && isReminderRelevantToolUse(msg, block)) {
        return block.name === 'TodoWrite';
      }
    }
  }
  return false;
}

/**
 * Checks if the todo list has any pending or in_progress items.
 * Handles both string format and array format for todos.
 */
export function hasPendingTodos(
  todos: TodoWriteToolParams | undefined
): boolean {
  if (!todos?.todos) return false;

  const parsedTodos = parseTodosInput(todos);

  if (!parsedTodos || parsedTodos.length === 0) return false;

  return parsedTodos.some(
    (todo) => todo.status === 'pending' || todo.status === 'in_progress'
  );
}

/**
 * Whether to nudge a session that has done real work without ever opening a
 * plan. Evaluated both at turn start and after each mid-turn tool batch, so
 * the two sites cannot drift apart on the gating rules.
 *
 * `alreadySuggested` keeps this to one delivery per visible transcript:
 * history is append-only, so a repeated nudge is paid for on every later
 * request. Callers must compute it over the post-summary slice, not the full
 * raw transcript: a copy behind the compaction anchor is excluded from every
 * request, so it must not suppress a re-announcement.
 */
export function shouldSuggestTodoWrite(params: {
  todoWriteEnabled: boolean;
  isNudgeExempt: boolean;
  hasTodoList: boolean;
  toolCallsSinceLastTodo: number;
  suggestThreshold: number;
  alreadySuggested: boolean;
}): boolean {
  return (
    params.todoWriteEnabled &&
    !params.isNudgeExempt &&
    !params.hasTodoList &&
    !params.alreadySuggested &&
    params.toolCallsSinceLastTodo >= params.suggestThreshold
  );
}

/** Shared eligibility policy for turn-start and mid-turn stale-plan nudges. */
export function shouldSendStaleTodoReminder(params: {
  todoWriteEnabled: boolean;
  isNudgeExempt: boolean;
  todoState:
    | {
        todos: TodoWriteToolParams;
      }
    | null
    | undefined;
  toolCallsSinceLastTodo: number;
  staleThreshold: number;
}): boolean {
  return (
    params.todoWriteEnabled &&
    !params.isNudgeExempt &&
    !!params.todoState &&
    hasPendingTodos(params.todoState.todos) &&
    params.toolCallsSinceLastTodo >= params.staleThreshold
  );
}

export function shouldSendTodoCompletionReminder(
  todoState:
    | {
        todos: TodoWriteToolParams;
      }
    | null
    | undefined,
  alreadySent: boolean,
  planFreshlyUpdated: boolean
): boolean {
  return (
    !alreadySent &&
    !planFreshlyUpdated &&
    !!todoState &&
    hasPendingTodos(todoState.todos)
  );
}

const TODO_WRITE_REMINDER_OPENINGS = [
  TODO_WRITE_NOT_CALLED_REMINDER_LEAD,
  TODO_STALE_REMINDER_LEAD,
  TODO_COMPLETION_REMINDER_LEAD,
  // Wordings older transcripts still carry.
  'IMPORTANT: TodoWrite was not called yet.',
  'This session has run several tool calls with no todo list.',
  "IMPORTANT: Your todo list has pending items but hasn't been updated",
  'IMPORTANT: It looks like you may have completed the user-facing turn, but the current TodoWrite plan still has pending or in-progress items.',
].map((lead) => `${SYSTEM_REMINDER_START}${lead}`);

export function buildTodoWriteSuggestion(mode: ToolExecutionMode): string {
  return wrapInSystemReminder(TODO_WRITE_NOT_CALLED_REMINDER[mode]);
}

export function buildStaleTodoReminder(toolCallCount: number): string {
  return wrapInSystemReminder(
    `${TODO_STALE_REMINDER_LEAD} ${toolCallCount} tool calls. Update it to reflect current progress.`
  );
}

export function buildTodoCompletionReminder(mode: ToolExecutionMode): string {
  return wrapInSystemReminder(TODO_COMPLETION_REMINDER[mode]);
}

/**
 * Whether a reminder block opens as a TodoWrite nudge (no plan yet, stale
 * plan, open plan at the end of a turn) in a wording the CLI writes or once
 * wrote. Each nudge is stated again from the live plan and never from an
 * earlier copy, so a copy can be dropped wherever it no longer applies.
 */
export function isTodoWriteReminder(text: string): boolean {
  return TODO_WRITE_REMINDER_OPENINGS.some((opening) =>
    text.startsWith(opening)
  );
}
