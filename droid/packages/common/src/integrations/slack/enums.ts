/**
 * Who is allowed to trigger an auto-run on an inbound Slack message.
 */
export enum SlackMessageSource {
  Anyone = 'anyone',
  Humans = 'humans',
  Bots = 'bots',
}

/**
 * A Slack event that can start a Slack automation's run. A config lists the
 * ones it starts on in `triggerOn`.
 */
export enum SlackTriggerEvent {
  /** A message a person posts. */
  UserMessages = 'user_messages',
  /** A message a bot or app posts. */
  BotMessages = 'bot_messages',
  /** One of the config's `reactionEmojis` added to a message. */
  EmojiReactions = 'emoji_reactions',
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

/**
 * Lifecycle of the Slack app Factory creates for one agent profile.
 */
export enum SlackProfileAppState {
  /** Recorded; Slack has not created the app yet. */
  Creating = 'creating',
  /** Slack created the app; it is not installed in the workspace yet. */
  Created = 'created',
  /** The install is waiting for a workspace admin to approve it. */
  PendingApproval = 'pending_approval',
  /** Installed; the app can receive events and post. */
  Installed = 'installed',
  /** A step failed; `stateDetail` names it. A retry resumes from here. */
  Failed = 'failed',
  /** Removed from the workspace in Slack; the app itself still exists. */
  Uninstalled = 'uninstalled',
  /** Factory is deleting the app in Slack. */
  Deleting = 'deleting',
  /** Deleted in Slack and its secrets wiped; a new app may replace it. */
  Deleted = 'deleted',
}
