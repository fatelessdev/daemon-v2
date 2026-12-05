/** A command an org key role can send into a session. */
export enum OrgKeyCommandOperation {
  MessageSend = 'message.send',
  ElicitationAnswer = 'elicitation.answer',
}

/**
 * The outcome an `org_key_role_command` audit row records. Prem writes
 * `attempted` (or `session_not_found`) with the scope and placement read,
 * before anything is delivered; Global reports one of the others afterwards.
 * `outcome_unknown` means the command was sent but its result was lost.
 */
export enum AgentHubCommandOutcome {
  Attempted = 'attempted',
  SessionNotFound = 'session_not_found',
  Applied = 'applied',
  Rejected = 'rejected',
  Failed = 'failed',
  OutcomeUnknown = 'outcome_unknown',
}
