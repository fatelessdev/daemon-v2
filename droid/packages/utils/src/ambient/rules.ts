import { AMBIENT_PROACTIVE_MIN_TEXT_LENGTH } from './constants';
import { AmbientParticipantKind, AmbientReason, AmbientVerdict } from './enums';

import type {
  AmbientDecisionInput,
  AmbientProactiveConfig,
  AmbientProactiveDecisionInput,
  AmbientRuleOutcome,
  AmbientSurfaceConfig,
} from './types';

function silent(reason: AmbientReason): AmbientRuleOutcome {
  return { verdict: AmbientVerdict.Silent, reason };
}

/**
 * The deterministic rules, in priority order. Undefined means no rule
 * applies and the model decides.
 */
export function applyAmbientRules(
  input: AmbientDecisionInput,
  config: AmbientSurfaceConfig,
  now: number
): AmbientRuleOutcome | undefined {
  if (input.mentionsDroid) {
    return { verdict: AmbientVerdict.Respond, reason: AmbientReason.Mentioned };
  }
  if (!input.thread.droidInThread) return silent(AmbientReason.NotInThread);
  if (now - input.thread.lastActivityAt >= config.idleTtlMs) {
    return silent(AmbientReason.Idle);
  }
  if (input.message.sender.kind === AmbientParticipantKind.Droid) {
    return silent(AmbientReason.FromDroid);
  }
  return undefined;
}

const URL_PATTERN = /https?:\/\/\S+/giu;
// Surface markup such as Slack's `<@U1>` or `<https://x|label>`.
const MARKUP_PATTERN = /<[^<>]*>/gu;
const EMOJI_SHORTCODE_PATTERN = /:[\w+'-]+:/gu;
// Slack sends a typed `<`, `>` or `&` as an entity; each is one character.
const ESCAPED_CHARACTER_PATTERN = /&(?:lt|gt|amp);/gu;
// Whole emoji sequences: skin tones, flags, keycaps, joiners and tag
// characters are not pictographic on their own.
const EMOJI_PATTERN =
  /[0-9#*]\ufe0f?\u20e3|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200d|\ufe0f|\u20e3|[\u{e0020}-\u{e007f}]/gu;

/** The message's length once mentions, links and emoji are removed. */
function meaningfulLength(
  input: Pick<AmbientProactiveDecisionInput, 'message' | 'aliases'>
): number {
  let text = input.message.text;
  for (const alias of input.aliases ?? []) {
    // A display name can be an ordinary word; only mention tokens go.
    if (alias.mention && alias.text.trim()) {
      text = text.split(alias.text).join(' ');
    }
  }
  return text
    .replace(MARKUP_PATTERN, ' ')
    .replace(ESCAPED_CHARACTER_PATTERN, '<')
    .replace(URL_PATTERN, ' ')
    .replace(EMOJI_SHORTCODE_PATTERN, ' ')
    .replace(EMOJI_PATTERN, ' ')
    .replace(/\s+/gu, ' ')
    .trim().length;
}

/**
 * The rules every surface shares for a proactive message, in priority order.
 * All of them keep Droid silent; undefined means the model decides.
 */
export function applyAmbientProactiveRules(
  input: Pick<
    AmbientProactiveDecisionInput,
    'message' | 'mentionsDroid' | 'mentionsOthers' | 'sentAt' | 'aliases'
  >,
  config: AmbientProactiveConfig,
  now: number
): AmbientRuleOutcome | undefined {
  const { kind } = input.message.sender;
  if (kind === AmbientParticipantKind.Droid) {
    return silent(AmbientReason.FromDroid);
  }
  if (kind === AmbientParticipantKind.Bot) return silent(AmbientReason.FromBot);
  // A tagged message goes down the mention path instead.
  if (input.mentionsDroid) return silent(AmbientReason.Mentioned);
  if (input.mentionsOthers) return silent(AmbientReason.MentionsOthers);
  if (now - input.sentAt > config.maxEventAgeMs) {
    return silent(AmbientReason.Stale);
  }
  if (meaningfulLength(input) < AMBIENT_PROACTIVE_MIN_TEXT_LENGTH) {
    return silent(AmbientReason.TooShort);
  }
  return undefined;
}
