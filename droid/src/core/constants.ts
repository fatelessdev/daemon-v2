import { ToolSourceSchema } from '@factory/droid-sdk-core/protocol/droid';
import { SYSTEM_REMINDER_MESSAGE_ID_PREFIX } from '@factory/utils/session';

import type { LateToolCatalogSource } from '@/core/types';

export const SPEC_MODE_EXITED_REMINDER = 'Spec mode has ended.';

/** Longest client-reported open-file path the agent is told about. */
export const APP_OPEN_FILE_MAX_PATH_LENGTH = 4096;

/**
 * Message id prefixes of the rosters persisted after a compaction, one per
 * kind of work still running when it summarized the calls away. The
 * compaction summary id follows the prefix.
 */
export const ACTIVE_SUBAGENTS_REMINDER_MESSAGE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}active-subagents__`;
export const RUNNING_SCRIPTS_REMINDER_MESSAGE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}running-scripts__`;
export const BACKGROUND_EXECUTES_REMINDER_MESSAGE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}background-executes__`;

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
 * Sent after an incomplete stop (output limit, context window, or pause) that
 * produced only reasoning. That response is not replayed, so telling the model
 * to "continue" would be false: it cannot see what it was doing. Re-deriving
 * the same reasoning tends to hit the same limit, so the nudge asks for work
 * whose result lands in the conversation instead. It names no particular tool
 * because what a session may run varies: exec without --auto allows only
 * low-risk commands, and a call that needs approval fails the exec.
 */
export const REASONING_DISCARDED_NUDGE =
  'Your previous response ended while you were still reasoning, before it produced any text or tool call. That reasoning was discarded and is not part of this conversation, so there is nothing to continue from. Do not redo it in your head: make your next step a tool call that does the work with the tools you have, and keep the reasoning before it brief. Answer in text only if no tool applies.';

/**
 * Delivered once when a tool catalog resolution the turn could not wait for
 * (connector or MCP) settles with tools the model could not call before.
 */
export const TOOL_CATALOG_SETTLED_REMINDER =
  'Tools that were unavailable earlier are available now; see the tool catalog update above. If they let you complete the most recent user request, continue that request with them (a deferred tool must be loaded with ToolSearch before it is called). If none of them is relevant to it, end your turn with no reply: no acknowledgement, no explanation.';

/**
 * The system-prompt guidance every `DROID_COMPRESS_TRIGGER` arm shares. It
 * names no tool, so the guidance arm is the same instruction without the
 * means to act on it.
 */
export const CONTEXT_COMPRESSION_GUIDANCE = `# Context management

Your context window is finite, and older conversation is compressed once it fills: a compression keeps a record of the work so far but drops raw tool output. Compression works best at a phase boundary, such as after an investigation and before the implementation it informs, once earlier tool output is no longer needed; compressing mid-phase loses detail you are still using. Before a phase ends, put what later work needs (the plan, decisions, file paths, open questions) in your todo list or in files, so it survives compression.`;
