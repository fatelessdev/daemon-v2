/**
 * Delivery channel a preference applies to. Inbox is the Global Inbox
 * itself: turning a category off there stops its items from being created
 * at all, which also silences every downstream surface for them. Inbox,
 * Email, and Desktop (native notifications shown by the running desktop app)
 * have adapters today; the rest are reserved so a later surface needs no
 * stored-data migration, and the preferences route rejects them until an
 * adapter ships.
 */
export enum NotificationSurface {
  Inbox = 'inbox',
  Email = 'email',
  Desktop = 'desktop',
  Web = 'web',
  Slack = 'slack',
  Teams = 'teams',
  Mobile = 'mobile',
}

/**
 * What a user turns on or off. A category groups inbox item types, so adding
 * an item type under an existing category never touches stored preferences.
 * `AgentMessages` covers the notes an agent composes on a member's request
 * (a summary, an alert, a reminder) for that member or their colleagues.
 * `WorkstreamMembership` covers being added to a workstream by a colleague.
 * `Reactions` covers teammates' emoji reactions to the user's messages in
 * shared sessions.
 */
export enum NotificationCategory {
  QuestionsAndApprovals = 'questions_and_approvals',
  AgentTurnComplete = 'agent_turn_complete',
  MissionNeedsInput = 'mission_needs_input',
  MissionComplete = 'mission_complete',
  WorkstreamReviews = 'workstream_reviews',
  WorkstreamChangeFailed = 'workstream_change_failed',
  WorkstreamErrors = 'workstream_errors',
  AgentMessages = 'agent_messages',
  WorkstreamMembership = 'workstream_membership',
  Reactions = 'reactions',
}
