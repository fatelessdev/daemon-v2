export enum SessionPlatform {
  Slack = 'slack',
  Web = 'web',
  Api = 'api',
  SessionsApi = 'sessions_api',
  Jira = 'jira',
  Linear = 'linear',
  MicrosoftTeams = 'microsoft-teams',
  GoogleChat = 'google-chat',
  IMessage = 'imessage',
  ReadinessRemediation = 'readiness-remediation',
  ReadinessEvaluation = 'readiness-evaluation',
  Automation = 'automation',
  WikiGeneration = 'wiki-generation',
  WikiCISetup = 'wiki-ci-setup',
  /** Local CLI terminal UI surface. */
  Tui = 'tui',
  /** Factory desktop app surface. */
  Desktop = 'desktop',
  /** CLI Agent Client Protocol (ACP) surface. */
  Acp = 'acp',
  /** Sentinel used when no source information is available. */
  Unknown = 'unknown',
}

export enum SessionOrigin {
  Web = 'web',
  Desktop = 'desktop',
  CliTui = 'cli_tui',
  CliExec = 'cli_exec',
  CliAcp = 'cli_acp',
  Slack = 'slack',
  Jira = 'jira',
  Linear = 'linear',
  MicrosoftTeams = 'microsoft-teams',
  GoogleChat = 'google-chat',
  IMessage = 'imessage',
  SessionsApi = 'sessions_api',
  Api = 'api',
  Sdk = 'sdk',
  Automation = 'automation',
  ReadinessRemediation = 'readiness-remediation',
  ReadinessEvaluation = 'readiness-evaluation',
  WikiGeneration = 'wiki-generation',
  WikiCiSetup = 'wiki-ci-setup',
  /** Factory iOS app. */
  Ios = 'ios',
}

/**
 * Named location a session was created from. Mirrors
 * `@factory/common`'s `SessionCreatedLocation` (kept value-identical via a
 * parity test there) so the protocol can validate the field with a real enum
 * without this package depending on `@factory/common`.
 */
export enum SessionLocation {
  LandingPageNewSession = 'Landing Page - New Session',
  LandingPageNewSessionFromRepo = 'Landing Page - New Session from Repo',
  LandingPageIssue = 'Landing Page - Issue',
  SidePanel = 'Side Panel',
  GeneratedFromWorkflowShortcut = 'Workflow - Landing Page Shortcut',
  GeneratedFromWorkflowPage = 'Workflow - Workflow Page',
  GeneratedFromThreadPage = 'Thread - Thread Page',
  LinearIssueAttachment = 'Linear - Issue Attachment',
  JiraRemoteIssueLink = 'Jira - Remote Issue Link',
  ReviewDroid = 'Review Droid',
  CopySession = 'copy_session',
  SlackThread = 'Slack Thread',
  JiraDelegation = 'Jira Delegation',
  SlackThreadDelegation = 'Slack Thread Delegation',
  LinearAgentDelegation = 'Linear Agent Delegation',
  MicrosoftTeamsDelegation = 'Microsoft Teams Delegation',
  GoogleChatDelegation = 'Google Chat Delegation',
  IMessageDelegation = 'iMessage Delegation',
  AgentReadinessDelegation = 'Agent Readiness - Delegation',
  ReadinessRemediationDelegation = 'Readiness Remediation - Delegation',
  WikiDelegation = 'Wiki - Delegation',
  ComputerSetup = 'Computer Setup',
  DroidExecutionApi = 'Droid Execution API',
  Unknown = 'Unknown',
}
