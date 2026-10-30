/**
 * Wildcard channel patterns for Slack automations.
 *
 * An automation normally targets channels by id. A pattern instead targets
 * them by name (`incident-*`), so channels created after the automation was
 * saved still route to it: the `channel_created` webhook matches the new
 * channel's name here, joins it, and appends its id to the automation's
 * denormalized `triggerChannelIds`. Message routing itself never sees a
 * pattern.
 *
 * Shared by the backend matcher and the automation editor's match preview so
 * the two can never disagree about what a pattern covers.
 */

import {
  SLACK_CHANNEL_PATTERN_MAX_LENGTH,
  SLACK_CHANNEL_PATTERN_MIN_LITERAL_LENGTH,
  SlackChannelPatternError,
} from '@factory/common/integrations';

/**
 * Validates a pattern's shape. Returns the failure reason, or `undefined`
 * when the pattern is usable.
 *
 * This is a usability gate, not a safety boundary: {@link
 * matchesSlackChannelPattern} escapes every regex metacharacter, so a
 * pattern can never be interpreted as a regular expression regardless of
 * what it contains.
 */
export function validateSlackChannelPattern(
  pattern: string
): SlackChannelPatternError | undefined {
  const trimmed = pattern.trim();
  if (!trimmed) return SlackChannelPatternError.Empty;
  if (trimmed.length > SLACK_CHANNEL_PATTERN_MAX_LENGTH) {
    return SlackChannelPatternError.TooLong;
  }
  if (!trimmed.includes('*')) return SlackChannelPatternError.NoWildcard;
  if (
    trimmed.replaceAll('*', '').length <
    SLACK_CHANNEL_PATTERN_MIN_LITERAL_LENGTH
  ) {
    return SlackChannelPatternError.TooBroad;
  }
  return undefined;
}

/**
 * Whether `channelName` matches `pattern`, where `*` is the only wildcard and
 * matches any run of characters (including none).
 *
 * An invalid pattern matches nothing. That matters most for the too-broad
 * case: treating `*` as "matches everything" would make a single malformed
 * stored pattern join every channel in the workspace.
 *
 * Deliberately not a regex. Translating `a*b*c` to `^a.*b.*c$` is the obvious
 * implementation, but it hands a user-typed pattern to a backtracking engine:
 * `a*a*a*a*a*a*a*a*a` against a long non-matching name is catastrophic, and
 * this runs both in the `channel_created` webhook and on every keystroke in
 * the automation editor. Scanning greedily instead is linear and needs no
 * backtracking, because `*` is the only metacharacter: each literal segment
 * can be claimed at its earliest occurrence without ever having to be given
 * back.
 */
export function matchesSlackChannelPattern(
  channelName: string,
  pattern: string
): boolean {
  if (validateSlackChannelPattern(pattern)) return false;
  // Slack lowercases channel names, but the pattern is user-typed.
  const name = channelName.trim().toLowerCase();
  const segments = pattern.trim().toLowerCase().split('*');

  const prefix = segments[0] ?? '';
  const suffix = segments.at(-1) ?? '';
  if (!name.startsWith(prefix)) return false;

  let cursor = prefix.length;
  for (const segment of segments.slice(1, -1)) {
    const found = name.indexOf(segment, cursor);
    if (found === -1) return false;
    cursor = found + segment.length;
  }

  // The suffix has to fit in what the middle segments left behind, or a
  // pattern like `a*a` would match the single-character name `a`.
  return name.length - cursor >= suffix.length && name.endsWith(suffix);
}
