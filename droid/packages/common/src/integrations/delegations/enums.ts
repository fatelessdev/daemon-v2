export enum DelegationSurface {
  /** A shared session a member starts from the Factory app. */
  App = 'app',
  DroidApi = 'droid-api',
  Jira = 'jira',
  Linear = 'linear',
  Slack = 'slack',
  MicrosoftTeams = 'microsoft-teams',
  GoogleChat = 'google-chat',
  /**
   * Texts to the Droid's phone number. One delegation per Factory user, so
   * the delegation id is the user id rather than a conversation id.
   */
  IMessage = 'imessage',
}

/**
 * Which link of a delegation message opened a session, sent as the link's
 * `utm_campaign`.
 */
export enum DelegationLinkType {
  /** The single link, which follows the user's desktop preference. */
  Session = 'session',
  /** The link that stays in the browser, shown next to a desktop link. */
  Web = 'web',
  Desktop = 'desktop',
}
