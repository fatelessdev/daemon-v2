import { SessionSearchDocKind } from '@factory/droid-sdk-core/protocol/daemon';
import { isSystemNotice } from '@factory/droid-sdk-core/protocol/sessionV2';

import { normalizeForIndex, stripSystemReminders } from '../normalization';
import { makeDocId } from './shared';

import type { BlockExtractor, SessionSearchDoc } from '../types';
import type { LocallyPersistedDroidMessage } from '@factory/common/session';

export function getSearchMessageRole(
  message: LocallyPersistedDroidMessage
): SessionSearchDoc['messageRole'] {
  return isSystemNotice(message)
    ? undefined
    : message.role === 'user'
      ? 'user'
      : 'assistant';
}

// Extracts user/assistant message text blocks.
// - `text` is normalized for indexing.
// - `snippets` preserves the original markdown for display. Injected reminders
//   are stripped from non-assistant text; assistant text is kept as-is.
export function createMessageTextExtractor(): BlockExtractor {
  return {
    kind: SessionSearchDocKind.MessageText,
    canExtract: (block: unknown) => {
      if (!block || typeof block !== 'object') return false;
      const type = (block as { type?: unknown }).type;
      return type === 'text';
    },
    extract: (ctx, block) => {
      const b = block as { id?: unknown; text?: unknown };
      if (typeof b.text !== 'string') return [];
      // Assistant text may legitimately contain a reminder tag, so it is never
      // stripped. Other roles strip injected reminders wherever they appear.
      const isAssistant = ctx.message.role === 'assistant';
      const normalized = isAssistant
        ? b.text.trim()
        : normalizeForIndex(b.text);
      if (!normalized) return [];

      const snippet = isAssistant ? b.text : stripSystemReminders(b.text);
      const blockKey = String(b.id ?? ctx.blockIndex);
      const doc: SessionSearchDoc = {
        id: makeDocId({
          sessionId: ctx.sessionId,
          kind: SessionSearchDocKind.MessageText,
          eventId: ctx.eventId,
          blockKey,
        }),
        text: normalized,
        snippets: [snippet],
        messageRole: getSearchMessageRole(ctx.message),
      };
      return [doc];
    },
  };
}

export function extractMessageTextFromStringContent(ctx: {
  sessionId: string;
  eventId: string;
  content: string;
  /** Absent for a harness notice. */
  messageRole: 'user' | 'assistant' | undefined;
}): SessionSearchDoc[] {
  const isAssistant = ctx.messageRole === 'assistant';
  const normalized = isAssistant
    ? ctx.content.trim()
    : normalizeForIndex(ctx.content);
  if (!normalized) return [];
  return [
    {
      id: makeDocId({
        sessionId: ctx.sessionId,
        kind: SessionSearchDocKind.MessageText,
        eventId: ctx.eventId,
        blockKey: '0',
      }),
      text: normalized,
      snippets: [isAssistant ? ctx.content : stripSystemReminders(ctx.content)],
      messageRole: ctx.messageRole,
    },
  ];
}
