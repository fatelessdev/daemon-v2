import { MissionV2SessionKind } from '../session/tags/enums';

import type { MessageSender } from './messages/types';

export const TOOL_RESULT_PENDING_MARKER = '__TOOL_RESULT_PENDING__';

/**
 * Sender kind of a note that tells a top-level session what changed in work
 * it watches. Not a mission session kind: the backend writes the note.
 */
export const WORK_UPDATE_SENDER_KIND = 'work-update';

/** The protocol version from which a daemon stores a work update sender. */
export const WORK_UPDATE_SENDER_PROTOCOL_VERSION = '1.377.0';

/** The most watched sessions one update note names. */
export const MAX_WORK_UPDATE_SENDER_SESSIONS = 20;

/** The longest session title a {@link MessageSender} carries. */
export const MAX_MESSAGE_SENDER_TITLE_LENGTH = 120;

/**
 * The protocol version from which a daemon stores a message with each
 * {@link MessageSender} kind that came after the first ones. An older daemon
 * rejects the sender, so it gets the sender's header in the text instead.
 */
export const MESSAGE_SENDER_KIND_PROTOCOL_VERSION: Partial<
  Record<MessageSender['kind'], string>
> = {
  [MissionV2SessionKind.TopLevel]: '1.372.0',
  [WORK_UPDATE_SENDER_KIND]: WORK_UPDATE_SENDER_PROTOCOL_VERSION,
};

/** The most mentions a user message keeps. */
export const MAX_MESSAGE_MENTIONS = 20;

/**
 * The mention `userId` that addresses Droid rather than a person. A daemon
 * that knows it replies without asking ambient mode; an older one keeps it
 * as an ordinary mention and decides from the text as before.
 */
export const DROID_MENTION_USER_ID = 'droid';

/** The name a Droid mention carries, as its `@Droid` chip shows. */
export const DROID_MENTION_NAME = 'Droid';

/**
 * Reserved mention id for `@here` (alias `@everyone`): one stored entry that
 * the server expands to every current member but the sender. Older readers
 * see an unknown id and just show the plain `@here` text.
 */
export const HERE_MENTION_USER_ID = 'here';

/** The name an `@here` mention shows in the message text. */
export const HERE_MENTION_NAME = 'here';

/**
 * Most people one assistant message mentions. Each mention can reach an
 * inbox and an email, so a reply that names more keeps the rest as text.
 */
export const MAX_AGENT_MESSAGE_MENTIONS = 3;

/** The longest user id a mention notification carries. */
export const MAX_MENTION_USER_ID_LENGTH = 128;

/**
 * The URL scheme of the link an assistant reply mentions a person with:
 * `[@Ada Lovelace](mention:user-ada)`. A link is Markdown every parser
 * already reads, never inside code, and its label names the person wherever
 * nothing converts it.
 */
export const MENTION_URL_SCHEME = 'mention:';

/**
 * The most different emoji one message carries; an emoji already on it can
 * still gain people.
 */
export const MAX_MESSAGE_REACTION_EMOJI = 20;

/** The longest emoji a reaction stores, in UTF-16 code units. */
export const MAX_MESSAGE_REACTION_EMOJI_LENGTH = 32;

/**
 * A reaction's emoji: emoji code points and their joiners, selectors, skin
 * tone and tag components only, with at least one pictograph, flag letter or
 * keycap, so no words travel as a reaction. Digits, `#` and `*` count as
 * emoji only as the base of a keycap, so each must be followed by the keycap
 * mark.
 */
export const MESSAGE_REACTION_EMOJI_PATTERN =
  /^(?=.*[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3])(?!.*[#*0-9](?!\ufe0f?\u20e3))[\p{Emoji}\p{Emoji_Component}\u200d]+$/u;

/**
 * The header a top-level session's message carries in stored text. It keeps
 * the header's earlier name, the only one older readers recognise.
 * TODO(DLG-796): Switch stored fallback writes to '[From Personal Partner]'
 * once daemons below protocol 1.372.0 age out.
 */
export const STORED_TOP_LEVEL_SENDER_HEADER = '[From Top-Level Droid]';
