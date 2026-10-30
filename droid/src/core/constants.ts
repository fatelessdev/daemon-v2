import { ToolSourceSchema } from '@factory/droid-sdk-core/protocol/droid';

import type { LateToolCatalogSource } from '@/core/types';

export const SPEC_MODE_EXITED_REMINDER = 'Spec mode has ended.';

/** Every source whose catalog can settle after a turn's snapshot. */
export const LATE_TOOL_CATALOG_SOURCES: readonly LateToolCatalogSource[] =
  ToolSourceSchema.exclude(['native']).options;

/**
 * Continues a turn after messages that arrived while it was ending were
 * folded into it; they sit right above this reminder.
 */
export const QUEUED_MESSAGES_AT_TURN_END_CONTINUATION =
  'The messages above arrived while your turn was ending. Continue your work with them.';

/**
 * Sent after a length stop that produced only reasoning. That response is not
 * replayed, so telling the model to "continue" would be false: it cannot see
 * what it was doing.
 */
export const REASONING_DISCARDED_NUDGE =
  'Your previous response reached the output token limit while you were still reasoning, before it produced any text or tool call. That reasoning was discarded and is not part of this conversation, so there is nothing to continue from. Work from the conversation above: keep your reasoning much shorter and produce your answer or next tool call well within the output limit.';

/**
 * Delivered once when a tool catalog resolution the turn could not wait for
 * (connector or MCP) settles with tools the model could not call before.
 */
export const TOOL_CATALOG_SETTLED_REMINDER =
  'Tools that were unavailable earlier are available now; see the tool catalog update above. If they let you complete the most recent user request, continue that request with them (a deferred tool must be loaded with ToolSearch before it is called). If none of them is relevant to it, end your turn with no reply: no acknowledgement, no explanation.';
