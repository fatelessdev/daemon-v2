/**
 * Who is allowed to trigger an auto-run on an inbound Slack message.
 */
export enum SlackMessageSource {
  Anyone = 'anyone',
  Humans = 'humans',
  Bots = 'bots',
}

/**
 * Why a wildcard channel pattern was rejected (see `channelPatterns.ts`).
 */
export enum SlackChannelPatternError {
  /** Blank, or whitespace only. */
  Empty = 'empty',
  /** No `*`, which would be an exact channel name rather than a pattern. */
  NoWildcard = 'no_wildcard',
  /** Longer than a Slack channel name can be, so it can never match. */
  TooLong = 'too_long',
  /**
   * Too little of the rule is literal for it to name anything in particular,
   * so it would match (and join) most of the workspace. Covers a bare `*`,
   * and equally `*-*`, which is the same rule with a hyphen in it.
   */
  TooBroad = 'too_broad',
}
