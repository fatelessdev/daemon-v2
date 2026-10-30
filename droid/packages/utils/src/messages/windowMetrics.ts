import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import type { LocalSignalsWindowMetrics } from '@factory/common/api/v0/local-signals';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * A prompt is a user-role message a human actually authored. The session
 * transcript also carries user-role messages nobody typed:
 * - injected context (ADD_CONTEXT_MESSAGE) marked `visibility: llm_only`
 * - hook batches, marked by `hookEventName` (and often `hiddenFromUserViews`)
 * - `user_only` notices that never reach the LLM, so they drive no actions
 * - legacy messages flagged not-user-visible via the deprecated `isUserVisible`
 */
function isHumanPrompt(message: FactoryDroidMessage): boolean {
  if (
    message.visibility !== undefined &&
    message.visibility !== MessageVisibility.Both
  ) {
    return false;
  }
  if (message.hookEventName !== undefined) return false;
  if (message.hiddenFromUserViews) return false;
  if (message.isUserVisible === false) return false;
  return message.content.some(
    (block) => block.type === 'text' && block.text.length > 0
  );
}

/**
 * Deterministic per-window collaboration counts (no LLM involved), the raw
 * inputs for the actions-per-prompt and output-per-prompt measures from
 * Anthropic's "returns to expertise" framework:
 * - userPromptCount: user messages carrying actual human text input. Tool
 *   results also arrive as `user`-role messages, so a user message whose
 *   content is only tool_result blocks is not a prompt. Injected user-role
 *   messages are excluded too (see isHumanPrompt), since they would inflate
 *   the actions-per-prompt denominator with turns no human authored.
 * - assistantActionCount: tool_use blocks across assistant messages.
 * - assistantOutputChars: characters of assistant-visible text output
 *   (text blocks only; thinking and tool payloads excluded).
 * Content-free by construction: counts and lengths only, never content.
 *
 * Shared between the CLI live path and the backend backfill engine (like
 * `serializeConversation`) so both count with identical rules: if the two
 * paths drifted, autonomy cohorts would silently mix incompatible measures.
 */
export function computeWindowMetrics(
  messages: readonly FactoryDroidMessage[]
): LocalSignalsWindowMetrics {
  let userPromptCount = 0;
  let assistantActionCount = 0;
  let assistantOutputChars = 0;

  for (const message of messages) {
    const { role, content } = message;
    if (!Array.isArray(content)) continue;

    if (role === 'user') {
      if (isHumanPrompt(message)) userPromptCount += 1;
      continue;
    }

    if (role === 'assistant') {
      for (const block of content) {
        if (block.type === 'tool_use') assistantActionCount += 1;
        if (block.type === 'text') assistantOutputChars += block.text.length;
      }
    }
  }

  return { userPromptCount, assistantActionCount, assistantOutputChars };
}
