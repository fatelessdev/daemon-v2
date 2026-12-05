import { z } from 'zod';

import { SessionPlatform } from './enums';

// -------------------------------------------------------------
// Platform source schemas (used for messages and sessions)
// -------------------------------------------------------------

const SlackSourceSchema = z.object({
  platform: z.literal(SessionPlatform.Slack),
  teamId: z.string().nullish(),
  channel: z.string().nullish(),
  threadTs: z.string().nullish(),
  userId: z.string().nullish(),
});

const WebSourceSchema = z.object({
  platform: z.literal(SessionPlatform.Web),
});

const ApiSourceSchema = z.object({
  platform: z.literal(SessionPlatform.Api),
});

const SessionsApiSourceSchema = z.object({
  platform: z.literal(SessionPlatform.SessionsApi),
});

const LinearSourceSchema = z.object({
  platform: z.literal(SessionPlatform.Linear),
  agentSessionId: z.string(),
  issueId: z.string().nullish(),
  issueUrl: z.string().nullish(),
  issueIdentifier: z.string().nullish(),
  organizationId: z.string().nullish(),
  userId: z.string().nullish(),
});

const JiraSourceSchema = z.object({
  platform: z.literal(SessionPlatform.Jira),
  cloudId: z.string(),
  issueId: z.string(),
  issueKey: z.string().nullish(),
  siteId: z.string().nullish(),
  projectId: z.string().nullish(),
  commentId: z.string().nullish(),
  userId: z.string().nullish(),
  /**
   * The A2A task that started this session. The session-level
   * delegationSessionId carries the A2A contextId (one session per
   * context); taskId pins the specific spawning task for traceability.
   */
  taskId: z.string().nullish(),
});

export const MicrosoftTeamsConversationTypeSchema = z.enum([
  'personal',
  'groupChat',
  'channel',
]);

export const GoogleChatSpaceTypeSchema = z.enum([
  'SPACE',
  'GROUP_CHAT',
  'DIRECT_MESSAGE',
]);

const MicrosoftTeamsSourceSchema = z.object({
  platform: z.literal(SessionPlatform.MicrosoftTeams),
  tenantId: z.string(),
  /**
   * Bare conversation id, never the threaded `;messageid=<root>` form
   * (inbound activities from inside a channel thread carry the suffix;
   * strip it before storing). Thread anchoring lives in rootMessageId.
   */
  conversationId: z.string(),
  /**
   * Regional Bot Connector base URL (e.g.
   * `https://smba.trafficmanager.net/amer/`) captured from the inbound
   * activity. Required: outbound posts are addressed to it, and it is
   * not derivable from any other field.
   */
  serviceUrl: z.string(),
  /** Bot Framework conversation type from the inbound activity. */
  conversationType: MicrosoftTeamsConversationTypeSchema.nullish(),
  /**
   * Root message id of the channel thread the session is anchored to
   * (`threadTs` analogue). Null in personal and group chats, which have
   * no threads.
   */
  rootMessageId: z.string().nullish(),
  teamId: z.string().nullish(),
  channelId: z.string().nullish(),
  /**
   * Bot Framework channel-scoped user id (`29:...`) of the initiating
   * user. This is the wire address needed for outbound @mentions and
   * proactive 1:1 conversation creation; it is bot-scoped and useless
   * outside the bot protocol. Durable identity lives in aadObjectId.
   */
  userId: z.string().nullish(),
  /** Entra object id of the initiating user, for Factory user mapping. */
  aadObjectId: z.string().nullish(),
});

const GoogleChatSourceSchema = z.object({
  platform: z.literal(SessionPlatform.GoogleChat),
  /** Google Workspace customer ID (`user.domainId` on inbound events). */
  customerId: z.string(),
  /** Chat space resource name (`spaces/{space}`). */
  spaceName: z.string(),
  spaceType: GoogleChatSpaceTypeSchema.nullish(),
  /** Thread resource name (`spaces/{space}/threads/{thread}`). */
  threadName: z.string().nullish(),
  /** Chat user resource name (`users/{user}`) of the initiating user. */
  userId: z.string().nullish(),
});

const IMessageSourceSchema = z.object({
  platform: z.literal(SessionPlatform.IMessage),
});

const ReadinessRemediationSourceSchema = z.object({
  platform: z.literal(SessionPlatform.ReadinessRemediation),
  reportId: z.string(),
  repoUrl: z.string(),
  criterionId: z.string(),
});

const ReadinessEvaluationSourceSchema = z.object({
  platform: z.literal(SessionPlatform.ReadinessEvaluation),
  repoUrl: z.string(),
});

const AutomationSourceSchema = z.object({
  platform: z.literal(SessionPlatform.Automation),
  automationId: z.string(),
  computerId: z.string(),
});

const WikiGenerationSourceSchema = z.object({
  platform: z.literal(SessionPlatform.WikiGeneration),
  repoUrl: z.string(),
});

const WikiCISetupSourceSchema = z.object({
  platform: z.literal(SessionPlatform.WikiCISetup),
  repoUrl: z.string(),
});

const TuiSourceSchema = z.object({
  platform: z.literal(SessionPlatform.Tui),
});

const DesktopSourceSchema = z.object({
  platform: z.literal(SessionPlatform.Desktop),
});

const AcpSourceSchema = z.object({
  platform: z.literal(SessionPlatform.Acp),
});

const UnknownSourceSchema = z.object({
  platform: z.literal(SessionPlatform.Unknown),
});

// -------------------------------------------------------------
// Session-specific source schemas (adds delegationSessionId)
// -------------------------------------------------------------

const SlackSessionSourceSchema = SlackSourceSchema.extend({
  delegationSessionId: z.string(),
  /**
   * Automation that triggered this run, for Slack automation auto-runs.
   * Stamped so the automation runs endpoint can find Slack runs with the
   * same indexed `sessionSource.automationId` lookup that scheduled
   * (platform: automation) runs use, instead of the bounded in-memory
   * tag scan over recent sessions.
   */
  automationId: z.string().nullish(),
});

const WebSessionSourceSchema = WebSourceSchema.extend({
  delegationSessionId: z.string(),
});

const ApiSessionSourceSchema = ApiSourceSchema.extend({
  delegationSessionId: z.string(),
});

const SessionsApiSessionSourceSchema = SessionsApiSourceSchema.extend({
  delegationSessionId: z.string(),
});

const LinearSessionSourceSchema = LinearSourceSchema.extend({
  delegationSessionId: z.string(),
});

const JiraSessionSourceSchema = JiraSourceSchema.extend({
  delegationSessionId: z.string(),
});

const MicrosoftTeamsSessionSourceSchema = MicrosoftTeamsSourceSchema.extend({
  /**
   * Reverse-lookup key, derivable from any inbound activity:
   * `<conversationId>;messageid=<rootMessageId>` for channel threads,
   * bare `<conversationId>` for personal/group chats (which are flat).
   * Message ids are only unique per conversation, so the composite form
   * is required for channels.
   */
  delegationSessionId: z.string(),
});

const GoogleChatSessionSourceSchema = GoogleChatSourceSchema.extend({
  /** Thread resource name; unique across spaces, so it keys the lookup. */
  delegationSessionId: z.string(),
});

const IMessageSessionSourceSchema = IMessageSourceSchema.extend({
  /**
   * The Factory user id of the person texting, never the provider's chat
   * id. One iMessage delegation per user in an organization: the provider
   * can move a recipient to another line, which changes the chat id, and
   * the texts must still land in the same session.
   */
  delegationSessionId: z.string(),
});

export const SessionSourceSchema = z.discriminatedUnion('platform', [
  SlackSessionSourceSchema,
  WebSessionSourceSchema,
  ApiSessionSourceSchema,
  SessionsApiSessionSourceSchema,
  JiraSessionSourceSchema,
  LinearSessionSourceSchema,
  MicrosoftTeamsSessionSourceSchema,
  GoogleChatSessionSourceSchema,
  IMessageSessionSourceSchema,
  ReadinessRemediationSourceSchema, // No delegationSessionId needed
  ReadinessEvaluationSourceSchema, // No delegationSessionId needed
  AutomationSourceSchema, // No delegationSessionId needed
  WikiGenerationSourceSchema, // No delegationSessionId needed
  WikiCISetupSourceSchema, // No delegationSessionId needed
  TuiSourceSchema, // No delegationSessionId needed
  DesktopSourceSchema, // No delegationSessionId needed
  AcpSourceSchema, // No delegationSessionId needed
  UnknownSourceSchema, // No delegationSessionId needed
]);

// -------------------------------------------------------------
// Inferred types (single source of truth)
// -------------------------------------------------------------

export type SlackSource = z.infer<typeof SlackSourceSchema>;
export type WebSource = z.infer<typeof WebSourceSchema>;
export type ApiSource = z.infer<typeof ApiSourceSchema>;
export type SessionsApiSource = z.infer<typeof SessionsApiSourceSchema>;
export type LinearSource = z.infer<typeof LinearSourceSchema>;
export type JiraSource = z.infer<typeof JiraSourceSchema>;
export type MicrosoftTeamsSource = z.infer<typeof MicrosoftTeamsSourceSchema>;
export type GoogleChatSource = z.infer<typeof GoogleChatSourceSchema>;
export type IMessageSource = z.infer<typeof IMessageSourceSchema>;
export type ReadinessRemediationSource = z.infer<
  typeof ReadinessRemediationSourceSchema
>;
export type ReadinessEvaluationSource = z.infer<
  typeof ReadinessEvaluationSourceSchema
>;
export type AutomationSource = z.infer<typeof AutomationSourceSchema>;
export type WikiGenerationSource = z.infer<typeof WikiGenerationSourceSchema>;
export type WikiCISetupSource = z.infer<typeof WikiCISetupSourceSchema>;
export type TuiSource = z.infer<typeof TuiSourceSchema>;
export type DesktopSource = z.infer<typeof DesktopSourceSchema>;
export type AcpSource = z.infer<typeof AcpSourceSchema>;
export type UnknownSource = z.infer<typeof UnknownSourceSchema>;
export type PlatformSource =
  | SlackSource
  | WebSource
  | ApiSource
  | SessionsApiSource
  | JiraSource
  | LinearSource
  | MicrosoftTeamsSource
  | GoogleChatSource
  | IMessageSource
  | ReadinessRemediationSource
  | ReadinessEvaluationSource
  | AutomationSource
  | WikiGenerationSource
  | WikiCISetupSource
  | TuiSource
  | DesktopSource
  | AcpSource
  | UnknownSource;
export type SessionSource = z.infer<typeof SessionSourceSchema>;
