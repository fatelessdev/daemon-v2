/**
 * Which Slack events start a run for a Slack automation, and the emoji names
 * a reaction trigger listens for.
 *
 * Shared by the backend matcher, the API validation, the CLI tools and the
 * automation editor, so they agree on what a stored trigger config means.
 */

import {
  SlackMessageSource,
  SlackTriggerEvent,
} from '@factory/common/integrations';

import { SLACK_EMOJI_NAME_ALIASES } from './constants';
import { SlackTriggerConfigProblem } from './enums';

const MESSAGE_SOURCE_TRIGGER_EVENTS: Record<
  SlackMessageSource,
  SlackTriggerEvent[]
> = {
  [SlackMessageSource.Anyone]: [
    SlackTriggerEvent.UserMessages,
    SlackTriggerEvent.BotMessages,
  ],
  [SlackMessageSource.Humans]: [SlackTriggerEvent.UserMessages],
  [SlackMessageSource.Bots]: [SlackTriggerEvent.BotMessages],
};

/**
 * Slack emoji names, built-in and custom: lowercase letters (any script),
 * digits, `_`, `-`, `+` and `'`. Checked after normalization, so colons, skin
 * tones and capitals are already gone.
 */
const SLACK_EMOJI_NAME_PATTERN = /^[\p{L}\p{M}\p{N}_+'-]+$/u;

/**
 * The events a Slack trigger config starts runs on. A stored `triggerOn` is
 * authoritative, even when a reader dropped every entry it did not know; a
 * config saved before it existed reads its `messageSource`, which only ever
 * covered messages.
 */
export function resolveSlackTriggerEvents(
  config:
    | { triggerOn?: SlackTriggerEvent[]; messageSource?: SlackMessageSource }
    | undefined
): SlackTriggerEvent[] {
  if (config?.triggerOn) {
    return config.triggerOn;
  }
  return MESSAGE_SOURCE_TRIGGER_EVENTS[
    config?.messageSource ?? SlackMessageSource.Anyone
  ];
}

/**
 * The `messageSource` that covers the message events in `triggerOn`, which
 * readers that predate `triggerOn` still show. Undefined when no message
 * event is enabled, since `messageSource` cannot express that.
 */
export function slackMessageSourceForTriggerEvents(
  triggerOn: SlackTriggerEvent[]
): SlackMessageSource | undefined {
  const users = triggerOn.includes(SlackTriggerEvent.UserMessages);
  const bots = triggerOn.includes(SlackTriggerEvent.BotMessages);
  if (users && bots) return SlackMessageSource.Anyone;
  if (users) return SlackMessageSource.Humans;
  if (bots) return SlackMessageSource.Bots;
  return undefined;
}

/**
 * The name Slack reports a reaction by in `reaction_added`: `:Ticket:`,
 * `ticket::skin-tone-2` and `ticket` all read as `ticket`, so a skin tone
 * still matches the emoji it modifies, and an alias such as `thumbsup` reads
 * as Slack's `+1`. A custom emoji's name stays as typed.
 */
export function normalizeSlackEmojiName(raw: string): string {
  const withoutColons = raw.trim().replace(/^:+|:+$/g, '');
  const name = (withoutColons.split('::')[0] ?? '').toLowerCase();
  return Object.hasOwn(SLACK_EMOJI_NAME_ALIASES, name)
    ? (SLACK_EMOJI_NAME_ALIASES[name] ?? name)
    : name;
}

/** Whether a normalized name could be a Slack emoji name (`ticket!` cannot). */
export function isValidSlackEmojiName(name: string): boolean {
  return SLACK_EMOJI_NAME_PATTERN.test(name);
}

/**
 * Why a Slack trigger config could never start the run it describes, or
 * undefined when it can. `reactionEmojis` are checked after normalization,
 * including names kept while reactions are off. An absent `triggerOn` is a
 * config written before it existed, which runs on messages.
 */
export function slackTriggerConfigProblem({
  triggerOn,
  reactionEmojis,
}: {
  triggerOn?: SlackTriggerEvent[];
  reactionEmojis?: string[];
}): SlackTriggerConfigProblem | undefined {
  if (triggerOn?.length === 0) {
    return SlackTriggerConfigProblem.EmptyTriggerEvents;
  }
  const names = (reactionEmojis ?? [])
    .map(normalizeSlackEmojiName)
    .filter((name) => name.length > 0);
  if (!names.every(isValidSlackEmojiName)) {
    return SlackTriggerConfigProblem.InvalidReactionEmoji;
  }
  if (
    triggerOn?.includes(SlackTriggerEvent.EmojiReactions) &&
    names.length === 0
  ) {
    return SlackTriggerConfigProblem.MissingReactionEmojis;
  }
  return undefined;
}
