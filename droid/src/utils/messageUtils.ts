import { isDeepStrictEqual } from 'node:util';

import {
  LocallyPersistedTextBlock,
  LocallyPersistedToolUseBlock,
  LocallyPersistedToolResultBlock,
} from '@factory/common/session';
import { QueuePlacement } from '@factory/droid-sdk-core/protocol/droid';
import {
  type ContentBlock,
  type FactoryDroidMessage,
  MessageContentBlockType,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { formatCompactedTokens } from '@factory/utils/format';
import {
  collapseMessageRevisions,
  getClientMessageWindow,
  isUnsafeWindowStart,
  parseCompactionNoticeMessageId,
  projectMessagesForDisplay,
  takeNewestWithinBytes,
} from '@factory/utils/messages';

import {
  COMPACTION_SESSION_START_MESSAGE_ID_PREFIX,
  CONTEXT_MESSAGE_ID_PREFIX,
  HOOK_CONTEXT_EVENTS,
} from '@/constants/constants';
import { MessageRole, ToolCallStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { convertDroidMessageContentToLocallyPersistedMessageContent } from '@/services/message-converters';
import { DroidMessageEvent } from '@/services/types';
import type { ToolExecution } from '@/types/types';
import { findLogicalBoundaryIndex } from '@/utils/uiProjection';

import type { LoadSessionParams } from '@factory/droid-sdk-core/protocol/droid';

export function resolveQueuePlacement(
  queuePlacement?: QueuePlacement
): QueuePlacement {
  return queuePlacement ?? QueuePlacement.EndOfTurn;
}

const PROMPT_OWNED_ROW_REVISION_PREFIX = 'prompt-row-r';
const HOOK_CONTEXT_ID_PREFIX = 'hook-context-';
const SYSTEM_NOTICE_ID_PREFIX = 'system-notice:';

/**
 * Id of a system notice of kind `key`, unique by `uniqueId`. The transcript
 * tells notices of different kinds apart by kind, not by their text, so a
 * notice whose wording matches one that has left the transcript still shows.
 */
export function getSystemNoticeId(key: string, uniqueId: string): string {
  return `${SYSTEM_NOTICE_ID_PREFIX}${key}:${uniqueId}`;
}

/** The kind {@link getSystemNoticeId} encodes in `id`, if it minted it. */
export function getSystemNoticeKey(id: string): string | undefined {
  if (!id.startsWith(SYSTEM_NOTICE_ID_PREFIX)) return undefined;
  const end = id.indexOf(':', SYSTEM_NOTICE_ID_PREFIX.length);
  return end > SYSTEM_NOTICE_ID_PREFIX.length
    ? id.slice(SYSTEM_NOTICE_ID_PREFIX.length, end)
    : undefined;
}

/** The ownership metadata the prompt-row predicates read from a row. */
type PromptRowMetadata = Pick<
  FactoryDroidMessage,
  'id' | 'role' | 'visibility'
>;

/**
 * Id of revision `revision` of a prompt-owned row: the base id itself for
 * revision 1, else `prompt-row-r<revision>:<base id>`. A later revision is
 * minted when a fresh delivery finds every earlier id taken in view or in the
 * transcript, whatever those rows carry, so the row keeps the prompt and kind
 * its base id names while staying unique.
 */
export function promptOwnedRowId(baseId: string, revision: number): string {
  return revision === 1
    ? baseId
    : `${PROMPT_OWNED_ROW_REVISION_PREFIX}${revision}:${baseId}`;
}

/**
 * The base id and revision `id` encodes under {@link promptOwnedRowId};
 * undefined for a malformed envelope (revision below 2, a leading zero, no
 * base). Exactly one envelope is removed: the base is taken literally.
 */
export function parsePromptOwnedRowId(
  id: string
): { baseId: string; revision: number } | undefined {
  let baseId = id;
  let revision = 1;
  if (id.startsWith(PROMPT_OWNED_ROW_REVISION_PREFIX)) {
    const separator = id.indexOf(':', PROMPT_OWNED_ROW_REVISION_PREFIX.length);
    if (separator < 0) return undefined;
    const digits = id.slice(PROMPT_OWNED_ROW_REVISION_PREFIX.length, separator);
    baseId = id.slice(separator + 1);
    revision = Number(digits);
    if (!/^[1-9][0-9]*$/.test(digits) || baseId.length === 0 || revision < 2) {
      return undefined;
    }
  }
  return { baseId, revision };
}

/**
 * Whether `id` lies in the namespace of rows the CLI assembles ahead of a
 * prompt: any revision envelope, or a context or hook-context base. Client
 * ingress refuses these ids, so only the CLI writes a row under one.
 */
export function isPromptOwnedRowId(id: string): boolean {
  return (
    id.startsWith(PROMPT_OWNED_ROW_REVISION_PREFIX) ||
    id.startsWith(CONTEXT_MESSAGE_ID_PREFIX) ||
    id.startsWith(HOOK_CONTEXT_ID_PREFIX)
  );
}

/** Id of the context message assembled ahead of a prompt as its model input. */
export function promptContextMessageId(
  userMessageId: string,
  revision = 1
): string {
  return promptOwnedRowId(
    `${CONTEXT_MESSAGE_ID_PREFIX}${userMessageId}`,
    revision
  );
}

/**
 * Id of the hook-context row persisted ahead of a user message, one per {@link
 * HOOK_CONTEXT_EVENTS}. Keyed to the prompt and hook event, so a fork before
 * the prompt drops the rows with it and a retry reuses its row. The base must
 * not start with `CONTEXT_MESSAGE_ID_PREFIX`, the context message's kind.
 */
export function hookContextMessageId(
  userMessageId: string,
  event: (typeof HOOK_CONTEXT_EVENTS)[number],
  revision = 1
): string {
  return promptOwnedRowId(
    `${HOOK_CONTEXT_ID_PREFIX}${userMessageId}-${event}`,
    revision
  );
}

/**
 * The base hook-context row ids of a prompt, one per
 * {@link HOOK_CONTEXT_EVENTS}; every revision of a row is owned under them.
 */
export function hookContextMessageIds(userMessageId: string): string[] {
  return HOOK_CONTEXT_EVENTS.map((event) =>
    hookContextMessageId(userMessageId, event)
  );
}

/**
 * The base ids of every row a prompt owns: its context message and its
 * hook-context rows. Every revision of a row is owned under its base id.
 */
export function promptOwnedRowIds(userMessageId: string): string[] {
  return [
    promptContextMessageId(userMessageId),
    ...hookContextMessageIds(userMessageId),
  ];
}

/**
 * The id of a row in the shape the CLI writes its model-input rows in:
 * user-role and LLM-only, under a string id; undefined for every other row.
 * A reader may hand over a transcript row as it was written, which is cast
 * rather than validated, so an id that is no string names none of these rows.
 */
function llmOnlyUserRowId(message: PromptRowMetadata): string | undefined {
  return message.role === MessageRole.User &&
    message.visibility === MessageVisibility.LLMOnly &&
    typeof message.id === 'string'
    ? message.id
    : undefined;
}

/**
 * The base id of a row the CLI assembled as model input ahead of a prompt,
 * under any revision; undefined for every other row. The ids are reserved at
 * client ingress ({@link isPromptOwnedRowId}).
 */
function promptOwnedRowBaseId(message: PromptRowMetadata): string | undefined {
  const id = llmOnlyUserRowId(message);
  return id === undefined ? undefined : parsePromptOwnedRowId(id)?.baseId;
}

/**
 * Whether `message` is a revision of a row a prompt owns under one of the
 * base ids `ownedIds`.
 */
export function isPromptOwnedRow(
  message: PromptRowMetadata,
  ownedIds: readonly string[]
): boolean {
  const baseId = promptOwnedRowBaseId(message);
  return baseId !== undefined && ownedIds.includes(baseId);
}

/** Whether `message` is a prompt's context message, under any revision. */
export function isPromptContextRow(message: PromptRowMetadata): boolean {
  return (
    promptOwnedRowBaseId(message)?.startsWith(CONTEXT_MESSAGE_ID_PREFIX) ===
    true
  );
}

/** Whether `message` is a prompt's hook-context row, under any revision. */
export function isHookContextRow(message: PromptRowMetadata): boolean {
  const baseId = promptOwnedRowBaseId(message);
  return (
    baseId?.startsWith(HOOK_CONTEXT_ID_PREFIX) === true &&
    HOOK_CONTEXT_EVENTS.some((event) => baseId.endsWith(`-${event}`))
  );
}

/**
 * Whether `message` is the SessionStart context a compaction saved: a row
 * under the compaction prefix in the shape the CLI writes it in, user-role
 * and LLM-only. A transcript import keeps the ids, roles and visibility of
 * its rows, so the prefix alone does not make a row that context.
 */
export function isCompactionContextRow(message: PromptRowMetadata): boolean {
  return (
    llmOnlyUserRowId(message)?.startsWith(
      COMPACTION_SESSION_START_MESSAGE_ID_PREFIX
    ) === true
  );
}

/**
 * The id this turn delivers a prompt-owned row under `baseId` as, or
 * undefined when nothing is owed: the newest revision in `retained` (the
 * history in view) is `reusable`, not `superseded` by the rows after it, and
 * already carries every one of `blocks`. Every block, not the exact content:
 * a block that revision delivered stays in view, so a later attempt omits it.
 * Blocks compare as persisted, since a reloaded row lost its block ids.
 * Otherwise the first revision `isTaken` does not claim is used, so the
 * transcript append never re-mints the id and local and persisted ids match.
 */
export function planPromptOwnedRowId({
  baseId,
  blocks,
  retained,
  superseded,
  reusable = true,
  isTaken,
}: {
  baseId: string;
  blocks: readonly ContentBlock[];
  retained: readonly FactoryDroidMessage[];
  superseded: (
    revision: FactoryDroidMessage,
    after: readonly FactoryDroidMessage[]
  ) => boolean;
  reusable?: boolean;
  isTaken: (id: string) => boolean;
}): string | undefined {
  const persisted = (block: ContentBlock) =>
    convertDroidMessageContentToLocallyPersistedMessageContent([block]);
  const newest = retained.findLastIndex((row) =>
    isPromptOwnedRow(row, [baseId])
  );
  const delivered =
    reusable &&
    newest >= 0 &&
    !superseded(retained[newest]!, retained.slice(newest + 1))
      ? retained[newest]!.content.map(persisted)
      : [];
  if (
    blocks.every((block) => {
      const candidate = persisted(block);
      return delivered.some((seen) => isDeepStrictEqual(seen, candidate));
    })
  ) {
    return undefined;
  }
  for (let revision = 1; ; revision++) {
    const id = promptOwnedRowId(baseId, revision);
    if (!isTaken(id)) return id;
  }
}

/**
 * The id this turn writes a prompt's `event` hook context under, planned as
 * {@link planPromptOwnedRowId} plans: a revision is superseded by a later
 * prompt's hook row or compaction's SessionStart row, since hook output is
 * not planned and the newer stands.
 */
export function planHookContextRowId({
  userMessageId,
  event,
  text,
  retained,
  isTaken,
}: {
  userMessageId: string;
  event: (typeof HOOK_CONTEXT_EVENTS)[number];
  text: string;
  retained: readonly FactoryDroidMessage[];
  isTaken: (id: string) => boolean;
}): string | undefined {
  const promptOwnedIds = promptOwnedRowIds(userMessageId);
  return planPromptOwnedRowId({
    baseId: hookContextMessageId(userMessageId, event),
    blocks: [{ type: MessageContentBlockType.Text, text }],
    retained,
    superseded: (_, after) =>
      after.some(
        (row) =>
          (isHookContextRow(row) && !isPromptOwnedRow(row, promptOwnedIds)) ||
          isCompactionContextRow(row)
      ),
    isTaken,
  });
}

/**
 * A row's images as text in the CLI's language, shown ahead of the row's
 * words or in their place.
 */
export function getUserMessageImagesMarker(imageCount: number): string {
  if (imageCount <= 0) return '';
  const images = getI18n().t('common:pendingMessages.imageAttachment', {
    count: imageCount,
  });
  return `[${images}] `;
}

/**
 * The protocol id behind a row: the stored message it draws a block of, or
 * the row's own id where no `sourceMessageId` is set (a whole message, a
 * hook, a row the TUI makes itself). Look a message up, or tell whether two
 * rows share one, with this and never with `id`, which names the row.
 */
export function getHistoryMessageSourceId(
  message: Pick<HistoryMessage, 'id' | 'sourceMessageId'>
): string {
  return message.sourceMessageId ?? message.id;
}

/**
 * The compaction a notice row marks, read from its id because its role can't
 * tell: the notice is a System message live and a User message once the
 * session reloads.
 */
export function getHistoryCompactionNotice(
  message: Pick<HistoryMessage, 'id' | 'sourceMessageId'>
): ReturnType<typeof parseCompactionNoticeMessageId> {
  return parseCompactionNoticeMessageId(getHistoryMessageSourceId(message));
}

/** The label a compaction notice's rule draws, as in the desktop transcript. */
export function getCompactionNoticeLabel(
  compactedTokens: number | undefined
): string {
  const i18n = getI18n();
  return compactedTokens === undefined
    ? i18n.t('common:compaction.compactedLabel')
    : i18n.t('common:compaction.compactedLabelWithTokens', {
        tokens: formatCompactedTokens(compactedTokens, i18n.language),
      });
}

/**
 * The index of each row that opens a user message, which draws a row per
 * text block. `getUserMessageId` names the user message a row draws a block
 * of, and nothing for any other row.
 */
export function findUserMessageStarts<Row>(
  rows: readonly Row[],
  getUserMessageId: (row: Row) => string | undefined
): number[] {
  const starts: number[] = [];
  let openMessageId: string | undefined;
  rows.forEach((row, index) => {
    const messageId = getUserMessageId(row);
    if (messageId === undefined) return;
    if (messageId !== openMessageId) starts.push(index);
    openMessageId = messageId;
  });
  return starts;
}

/**
 * Calculates session metrics from message events.
 * Converts raw message events to UI messages format and calculates logical boundary.
 */
export function calculateSessionMetrics(
  messageEvents: DroidMessageEvent[]
): { staticBoundaryIndex: number; totalMessages: number } | null {
  try {
    const uiMessages: Array<HistoryMessage | ToolExecution> = [];
    const pendingToolCalls = new Map<string, ToolExecution>();

    for (const event of messageEvents) {
      const message = event.message;
      let textContent = '';

      if (typeof message.content === 'string') {
        textContent = message.content;
      } else if (Array.isArray(message.content)) {
        textContent = message.content
          .filter((block) => block.type === 'text')
          .map((block) => (block as LocallyPersistedTextBlock).text || '')
          .join('\n');

        if (message.role === MessageRole.Assistant) {
          const toolUseBlocks = message.content.filter(
            (block) => block.type === 'tool_use'
          );
          for (const block of toolUseBlocks) {
            const toolBlock = block as LocallyPersistedToolUseBlock;
            const toolExec: ToolExecution = {
              id: toolBlock.id,
              toolName: toolBlock.name,
              toolInput: toolBlock.input || {},
              status: ToolCallStatus.Completed,
            };
            pendingToolCalls.set(toolBlock.id, toolExec);
            uiMessages.push(toolExec);
          }
        }

        const toolResultBlocks = message.content.filter(
          (block) => block.type === 'tool_result'
        );
        for (const block of toolResultBlocks) {
          const resultBlock = block as LocallyPersistedToolResultBlock;
          const toolExec = pendingToolCalls.get(resultBlock.tool_use_id);
          if (toolExec) {
            if (typeof resultBlock.content === 'string') {
              toolExec.result = resultBlock.content;
            } else if (Array.isArray(resultBlock.content)) {
              toolExec.result = resultBlock.content
                .filter((b) => b.type === 'text')
                .map((b) => (b as LocallyPersistedTextBlock).text || '')
                .join('\n');
            }
            toolExec.isError = resultBlock.is_error || false;
          }
        }
      }

      if (textContent || message.role === MessageRole.User) {
        const historyMessage: HistoryMessage = {
          id: event.id,
          role: message.role,
          content: textContent,
          visibility: message.visibility,
        };
        uiMessages.push(historyMessage);
      }
    }

    const staticBoundaryIndex = findLogicalBoundaryIndex(uiMessages);
    const totalMessages = uiMessages.length;

    return { staticBoundaryIndex, totalMessages };
  } catch {
    logWarn('Failed to calculate session metrics');
    return null;
  }
}

/**
 * Maximum number of most-recent messages included in a session snapshot sent to
 * a client on load. Long-running sessions can accumulate thousands of messages;
 * serializing the full history produces a payload too large to deliver over the
 * relay WebSocket in a single frame, which surfaces to the user as a spurious
 * "computer disconnected" (relay close code 4001). The client renders history
 * only, so a trailing window is sufficient; the agent's context is loaded
 * separately into the ConversationStateManager.
 */
const MAX_CLIENT_SESSION_MESSAGES = 100;

type ClientMessageLike = { role: string; content: unknown };

/**
 * Caps a session's messages to the trailing {@link MAX_CLIENT_SESSION_MESSAGES}
 * for delivery to a client, snapping to a clean message boundary.
 */
export function getClientSessionMessageWindow<T extends ClientMessageLike>(
  messages: T[],
  maxCount: number = MAX_CLIENT_SESSION_MESSAGES
): { messages: T[]; hasOlderMessages: boolean } {
  return getClientMessageWindow(messages, maxCount);
}

/**
 * The history a session snapshot sends a client, from the rows a transcript
 * reader returned: one record per message, as daemon pages and desktop file
 * reads give it, windowed for delivery.
 */
export function getClientSessionSnapshotWindow(
  rows: FactoryDroidMessage[],
  options: Pick<LoadSessionParams, 'display' | 'maxBytes' | 'messageLimit'>,
  hasPersistedMessage: (messageId: string) => boolean
): { messages: FactoryDroidMessage[]; hasOlderMessages: boolean } {
  const messages = collapseMessageRevisions(rows);
  const countWindow = getClientSessionMessageWindow(
    messages,
    options.messageLimit ?? MAX_CLIENT_SESSION_MESSAGES
  );
  const projected = options.display
    ? projectMessagesForDisplay(countWindow.messages, messages).map(
        (message, index) =>
          // Hydration reads disk, so live-only payloads must never become placeholders.
          hasPersistedMessage(message.id)
            ? message
            : countWindow.messages[index]!
      )
    : countWindow.messages;
  const window =
    options.maxBytes === undefined
      ? projected
      : takeNewestWithinBytes(projected, options.maxBytes);
  const hasOlderMessages = window.length < messages.length;
  // Clients page older history from the window's first row, and the daemon
  // finds that row in the transcript. A live-only row there, such as the
  // compaction notice, would end paging with nothing loaded, so the window
  // starts at its oldest persisted row instead. If the byte cut left it
  // none, as under an answer still streaming, it grows back, never past the
  // message limit, to the newest persisted row that is not a tool result;
  // with no such row it keeps the cut.
  const firstPersistedIndex = hasOlderMessages
    ? window.findIndex((message) => hasPersistedMessage(message.id))
    : 0;
  if (firstPersistedIndex === -1) {
    const start = countWindow.messages.findLastIndex(
      (message) =>
        hasPersistedMessage(message.id) && !isUnsafeWindowStart(message)
    );
    if (start !== -1) {
      return {
        messages: projected.slice(start),
        hasOlderMessages: projected.length - start < messages.length,
      };
    }
  }
  return {
    messages:
      firstPersistedIndex > 0 ? window.slice(firstPersistedIndex) : window,
    hasOlderMessages,
  };
}

export function limitClientSessionMessages<T extends ClientMessageLike>(
  messages: T[],
  maxCount: number = MAX_CLIENT_SESSION_MESSAGES
): T[] {
  return getClientSessionMessageWindow(messages, maxCount).messages;
}

/**
 * Caps persisted message events to the trailing
 * {@link MAX_CLIENT_SESSION_MESSAGES} for replay to a client, snapping to a
 * clean message boundary.
 */
export function limitClientMessageEvents(
  events: DroidMessageEvent[],
  maxCount: number = MAX_CLIENT_SESSION_MESSAGES
): DroidMessageEvent[] {
  const window = getClientMessageWindow(
    events.map((event) => event.message),
    maxCount
  );
  return events.slice(events.length - window.messages.length);
}
