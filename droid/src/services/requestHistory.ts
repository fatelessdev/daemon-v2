import {
  TOOL_EXECUTION_CANCELLED_RESULT_TEXT,
  TOOL_RESULT_PENDING_MARKER,
} from '@factory/common/sessionV2';
import {
  ContentBlock,
  FactoryDroidMessage,
  findToolAnswers,
  isVisibleProgressUpdate,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  ToolAnswer,
  ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  hasUsableTextContent,
  shouldBeVisibleToLLM,
  toolResultErrorMessage,
} from '@factory/utils/messages';

import { rewriteRemindersForToolExecutionMode } from '@/agent/deferredTools';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import {
  isSyntheticMessage,
  projectScriptRunsAsDirectToolCalls,
  ScriptRunIndex,
  syntheticMessage,
} from '@/repl/toolExecutionMode';

/**
 * Validates tool_use / tool_result pairing and inserts synthetic results
 * for any tool_use blocks that lack completed tool_results. Each call takes
 * its answer in `answers`, usually in the tool message right after it; a
 * call answered elsewhere (an unrun call's UserOnly record, a replayed
 * AskUser's later visible answer) takes that answer, so a reload sends what
 * the live process did; a call with none gets a generic cancellation. Only the messages at `sentIndexes` are returned.
 *
 * IMPORTANT: This function never mutates the input messages. When a tool
 * message has incomplete results, a new message object is created instead
 * of overwriting the original (which would corrupt in-flight tool execution).
 */
function validateToolUsePairing(
  history: readonly FactoryDroidMessage[],
  sentIndexes: readonly number[],
  answers: ReadonlyMap<string, ToolAnswer>
): FactoryDroidMessage[] {
  const result: FactoryDroidMessage[] = [];

  for (let i = 0; i < sentIndexes.length; i++) {
    const msg = history[sentIndexes[i]];
    result.push(msg);
    if (msg.role !== MessageRole.Assistant) continue;
    const toolUseIds = msg.content.flatMap((block) =>
      block.type === MessageContentBlockType.ToolUse ? [block.id] : []
    );
    if (toolUseIds.length === 0) continue;

    const nextIndex = sentIndexes.at(i + 1);
    const nextMessage = nextIndex === undefined ? null : history[nextIndex];
    const carried: readonly ContentBlock[] =
      nextMessage?.role === MessageRole.Tool ? nextMessage.content : [];
    if (
      toolUseIds.every((id) => {
        const answer = answers.get(id)?.block;
        return answer !== undefined && carried.includes(answer);
      })
    ) {
      continue;
    }

    // Only calls without an answer get a cancellation placeholder; real
    // results from siblings (e.g. resolved AskUser) are kept verbatim so
    // the LLM still sees them.
    const mergedToolResults: ToolResultBlock[] = toolUseIds.map(
      (id) =>
        answers.get(id)?.block ?? {
          type: MessageContentBlockType.ToolResult,
          toolUseId: id,
          content: toolResultErrorMessage(TOOL_EXECUTION_CANCELLED_RESULT_TEXT),
        }
    );

    if (nextMessage && nextMessage.role === 'tool') {
      // Create a replacement message instead of mutating the original.
      // The original message in conversationHistory retains its pending
      // markers so updateToolResult() can still fill them in.
      result.push({
        ...nextMessage,
        content: mergedToolResults,
      });
      // Skip the original nextMessage so it isn't pushed again
      i++;
    } else {
      result.push(
        syntheticMessage(`tool-result:${msg.id}`, {
          role: MessageRole.Tool,
          content: mergedToolResults,
          visibility: MessageVisibility.LLMOnly,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
      );
    }
  }

  return result;
}
/** Whether an LLM request carries `msg` (system reminders included). */
export function isSentInRequest(msg: FactoryDroidMessage): boolean {
  // Filter out messages that should not be visible to the LLM
  if (!shouldBeVisibleToLLM(msg)) {
    return false;
  }

  // Filter out empty assistant messages to prevent API validation errors
  if (msg.role === 'assistant') {
    // Check if array has any meaningful content
    const hasTextContent = hasUsableTextContent(msg.content);
    const hasToolUse = msg.content.some((block) => block.type === 'tool_use');
    // A reply that ended on progress updates alone was the user's answer.
    const hasProgressUpdate = msg.content.some(isVisibleProgressUpdate);

    // Filter out if no meaningful content
    if (
      msg.content.length === 0 ||
      (!hasTextContent && !hasToolUse && !hasProgressUpdate)
    ) {
      return false;
    }
  }

  // Filter out user messages that only contain pending tool_results (never executed)
  if (msg.role === 'user' && Array.isArray(msg.content)) {
    const hasOnlyPendingToolResults =
      msg.content.length > 0 &&
      msg.content.every(
        (block) =>
          block.type === 'tool_result' &&
          (block as ToolResultBlock).content === TOOL_RESULT_PENDING_MARKER
      );

    if (hasOnlyPendingToolResults) {
      return false;
    }
  }

  return true;
}

/**
 * The rows an LLM request carries for `messages`, in order. Request assembly
 * resolves summary anchors against this projection, so every anchor is a
 * stored row of it (see {@link findRequestAnchor} and
 * {@link anchorSummaryInRequestHistory}). `scriptRunIndex` is a caller-kept
 * index of `messages` (see {@link projectScriptRunsAsDirectToolCalls}).
 */
export function projectRequestHistory(
  messages: readonly FactoryDroidMessage[],
  toolExecutionMode?: ToolExecutionMode,
  scriptRunIndex?: ScriptRunIndex
): FactoryDroidMessage[] {
  const mode = toolExecutionMode ?? getEffectiveToolExecutionMode();
  const history = rewriteRemindersForToolExecutionMode(
    mode === ToolExecutionMode.DirectOnly
      ? projectScriptRunsAsDirectToolCalls(messages, { index: scriptRunIndex })
      : messages,
    mode
  );
  // Answers are taken in transcript order: the projection shows a Script
  // batch where it closes, after rows stored later, so a later duplicate
  // result of a nested call would come first in `history`. Projection keeps
  // each result block, so the answers found here are the blocks it carries.
  return validateToolUsePairing(
    history,
    history.flatMap((msg, index) => (isSentInRequest(msg) ? [index] : [])),
    findToolAnswers(messages)
  );
}

/**
 * The row a summary of `messages` anchors on: the last stored row of
 * {@link projectRequestHistory}, its `index` in `messages`, and how many
 * request rows the summary covers, which includes the
 * {@link isSyntheticMessage} rows after the anchor that belong with it.
 * Projection keeps stored row ids, and `messages` may itself be a request
 * view that carries synthetic rows.
 */
export function findRequestAnchor(
  messages: readonly FactoryDroidMessage[],
  toolExecutionMode?: ToolExecutionMode
): { id: string; index: number; sentCount: number } | undefined {
  const sent = projectRequestHistory(messages, toolExecutionMode);
  const anchor = sent.findLast((row) => !isSyntheticMessage(row));
  if (!anchor) return undefined;
  return {
    id: anchor.id,
    index: messages.findLastIndex((message) => message.id === anchor.id),
    sentCount: sent.length,
  };
}

/**
 * `summary` anchored on a stored row of {@link projectRequestHistory}. A
 * stored anchor the projection drops (a summary written before anchors came
 * from {@link findRequestAnchor}, or one picked under another tool mode)
 * resolves nowhere in request history, which resends every summarized row; it
 * moves back to the last stored request row at or before it in `messages`,
 * the transcript. Whether the projection keeps a row can depend on rows
 * stored after it (a Script call projects as the nested calls that follow
 * it), so the whole transcript is projected, never the prefix up to the
 * anchor. A caller that already holds that projection passes it as
 * `requestRows`, so it is not built twice.
 */
export function anchorSummaryInRequestHistory<
  T extends { anchorId?: string; anchorIndex: number },
>(
  summary: T,
  messages: readonly FactoryDroidMessage[],
  toolExecutionMode?: ToolExecutionMode,
  requestRows?: readonly FactoryDroidMessage[]
): T {
  const storedIndex = messages.findIndex(
    (message) => message.id === summary.anchorId
  );
  if (storedIndex < 0) return summary;
  const sent = new Set(
    (requestRows ?? projectRequestHistory(messages, toolExecutionMode)).map(
      (row) => row.id
    )
  );
  const index = messages.findLastIndex(
    (message, position) =>
      position <= storedIndex &&
      !isSyntheticMessage(message) &&
      sent.has(message.id)
  );
  return index < 0 || index === storedIndex
    ? summary
    : { ...summary, anchorId: messages[index]!.id, anchorIndex: index };
}
