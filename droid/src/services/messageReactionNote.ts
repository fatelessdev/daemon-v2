import {
  foldMessageReactionChanges,
  MessageContentBlockType,
  MessageReactionAction,
  MessageRole,
  type FactoryDroidMessage,
  type MessageReactionChange,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { cleanMessage } from '@factory/utils/messages';

import type { LastSummaryMeta } from '@/hooks/compaction/types';
import { getMessageReactionChanges } from '@/services/sessionTranscriptEvents';
import { toSafeReminderLine } from '@/utils/escapeUserMessageSystemTags';
import {
  formatAnnouncedSetLine,
  isReminderWithSentinel,
  isTrustedReminderMessage,
  lastReminderTextMatching,
  parseAnnouncedSetLine,
  wrapInSystemReminder,
} from '@/utils/systemReminderUtils';

import type { MessageReactionEvent } from '@factory/common/session';

const MESSAGE_REACTION_NOTE_SENTINEL =
  'People reacted to messages since your last turn.';
const MAX_NOTED_REACTION_CHANGES = 20;
const MAX_QUOTED_MESSAGE_CHARS = 100;

function quoteMessage(message: FactoryDroidMessage): string {
  // Per block, so a reminder the CLI added to a user message (such as attached
  // image paths) is dropped whole and the quote starts with what the person
  // wrote. Droid's own text is quoted as written: tags in it are its words.
  const text = message.content
    .flatMap((block) =>
      block.type === MessageContentBlockType.Text
        ? [
            message.role === MessageRole.Assistant
              ? block.text
              : cleanMessage(block.text),
          ]
        : []
    )
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '') return '(an attachment)';
  // Code points, so a cut never splits an emoji's surrogate pair.
  const chars = Array.from(text);
  return chars.length > MAX_QUOTED_MESSAGE_CHARS
    ? `"${chars.slice(0, MAX_QUOTED_MESSAGE_CHARS).join('')}…"`
    : `"${text}"`;
}

function describeMessage(message: FactoryDroidMessage | undefined): string {
  if (!message) return 'a message no longer in this conversation';
  const owner =
    message.role === MessageRole.Assistant
      ? 'your message'
      : message.author?.name
        ? `${message.author.name}'s message`
        : "the user's message";
  return `${owner} ${quoteMessage(message)}`;
}

function describeChange(
  change: MessageReactionChange,
  findMessage: (messageId: string) => FactoryDroidMessage | undefined
): string {
  const who = change.name?.trim() || 'Someone';
  const target = describeMessage(findMessage(change.messageId));
  return change.action === MessageReactionAction.Add
    ? `- ${who} reacted ${change.emoji} to ${target}`
    : `- ${who} took back their ${change.emoji} on ${target}`;
}

/**
 * The note telling Droid how people's reactions changed since its last turn:
 * who, which emoji, and the start of the message, for at most
 * {@link MAX_NOTED_REACTION_CHANGES} changes and a count of the rest. Its
 * sentinel line names `toldThroughEventId`, the last reaction change the note
 * covers, so the note and what it told are saved in one write.
 */
export function formatMessageReactionNote(
  changes: readonly MessageReactionChange[],
  toldThroughEventId: string,
  findMessage: (messageId: string) => FactoryDroidMessage | undefined
): string {
  const lines = changes
    .slice(0, MAX_NOTED_REACTION_CHANGES)
    .map((change) => describeChange(change, findMessage));
  if (changes.length > MAX_NOTED_REACTION_CHANGES) {
    lines.push(`- and ${changes.length - MAX_NOTED_REACTION_CHANGES} more`);
  }
  return wrapInSystemReminder(
    [
      '',
      formatAnnouncedSetLine(MESSAGE_REACTION_NOTE_SENTINEL, [
        toldThroughEventId,
      ]),
      'Reactions are feedback, not requests: nobody is waiting for you to answer them.',
      // Names, emoji and quotes are people's input, so no line of it may
      // close the note or add a line.
      ...lines.map(toSafeReminderLine),
      '',
    ].join('\n')
  );
}

/** Whether a text block is a reaction note. */
export function isMessageReactionNoteText(text: string): boolean {
  return isReminderWithSentinel(text, MESSAGE_REACTION_NOTE_SENTINEL);
}

/**
 * The id of the last reaction change the latest note the CLI wrote in
 * `history` told Droid about, or undefined when `history` holds no note.
 */
export function findMessageReactionsToldThrough(
  history: readonly FactoryDroidMessage[]
): string | undefined {
  const note = lastReminderTextMatching(
    history.filter(isTrustedReminderMessage),
    isMessageReactionNoteText
  );
  if (note === null) return undefined;
  return parseAnnouncedSetLine(note, {
    status: MESSAGE_REACTION_NOTE_SENTINEL,
    update: MESSAGE_REACTION_NOTE_SENTINEL,
  })?.[0];
}

/**
 * The id of the last reaction change Droid was told about: the one the latest
 * note in `history` names, else the one `previousSummary` carries for the
 * notes it summarized away.
 */
export function resolveMessageReactionsToldThrough(
  history: readonly FactoryDroidMessage[],
  previousSummary:
    | Pick<LastSummaryMeta, 'messageReactionsToldThrough'>
    | undefined
): string | undefined {
  return (
    findMessageReactionsToldThrough(history) ??
    previousSummary?.messageReactionsToldThrough
  );
}

/**
 * The note owed for the reaction changes `events` records since Droid was
 * last told: through the change the latest note in `history` names, else
 * through the one `summary` carries for the notes it summarized away. Told
 * and current are both folded from `events`, so a change recorded after the
 * last note was built is owed whether or not the process restarted. Null
 * when nothing changed on net.
 */
export function planMessageReactionNote({
  events,
  history,
  summary,
}: {
  events: readonly MessageReactionEvent[];
  history: readonly FactoryDroidMessage[];
  summary?: Pick<LastSummaryMeta, 'messageReactionsToldThrough'>;
}): string | null {
  const last = events.at(-1);
  if (!last) return null;
  const toldThrough = resolveMessageReactionsToldThrough(history, summary);
  // An id the transcript no longer records told nothing that is still there.
  const toldCount = events.findIndex((event) => event.id === toldThrough) + 1;
  const changes = getMessageReactionChanges(
    foldMessageReactionChanges(events.slice(0, toldCount)),
    foldMessageReactionChanges(events)
  );
  if (changes.length === 0) return null;
  return formatMessageReactionNote(changes, last.id, (messageId) =>
    history.find((row) => row.id === messageId)
  );
}
