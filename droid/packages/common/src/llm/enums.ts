export enum VariantBadge {
  ResearchPreview = 'Research Preview',
}

/** Operation labels for LLM request logging, independent of billing call types. */
export enum LLMOperation {
  MainTurn = 'main turn',
  Title = 'title',
  RiskClassifier = 'risk classifier',
  AutoClassifier = 'auto classifier',
  Signals = 'signals',
  Shield = 'shield',
  Image = 'image',
  Other = 'other',
  VoiceTranscription = 'voice transcription',
  RealtimeVoice = 'realtime voice',
  GenerateDroid = 'generate droid',
  DecisionModel = 'decision model',
  LlmProxyAdmission = 'llm proxy admission',
}

/**
 * OpenAI `service_tier` values on the wire. `Priority` and `Fast` name the same
 * Fast service on supported models; `Ultrafast` is Ultra Fast and `Flex` is
 * discounted, slower service.
 */
export enum OpenAIServiceTier {
  Auto = 'auto',
  Default = 'default',
  Flex = 'flex',
  Scale = 'scale',
  Priority = 'priority',
  Fast = 'fast',
  Ultrafast = 'ultrafast',
}

/**
 * Billing call type sent on the proxy `x-message-call-type` header and recorded
 * on the turn's usage event, so spend can be attributed/priced per type. Shared
 * by the backend proxy (which parses the header) and CLI callers (which set
 * it); the proxy defaults to `UserCreated` when the header is absent.
 */
export enum LLMMessageCallType {
  UserCreated = 'user-created', // user message as final message
  AssistantFollowup = 'assistant-followup', // tool results as the final message
  ToolCall = 'tool-call',
  LocalSignalsClassification = 'local-signals-classification', // localSignals pass
  // Server-side historical Local Signals pass. Never accepted from the proxy
  // header: the backend downgrades a client claim to UserCreated.
  SignalsAsync = 'signals-async',
  /** Server-minted zero-FSC embedding spend; never accepted from a proxy header. */
  HostedSessionEmbeddings = 'hosted-session-embeddings',
  SessionTitleGeneration = 'session-title-generation', // background session-title pass
  DroidShieldClassification = 'droid-shield-classification', // droid shield 2.0 pass
  ModelRouting = 'model-routing', // Auto Model router task-classifier pass
  CommandRiskClassification = 'command-risk-classification',
  SideChat = 'side-chat', // /btw side-chat turns
  SideChatKeepWarm = 'side-chat-keep-warm', // one-token requests that keep an idle session's prompt cache warm: /btw side-chat and Task-wait replays, and one-hour keepalive promotions
}

/**
 * What started the turn an LLM request belongs to, sent on
 * `TURN_TRIGGER_HEADER` and recorded on the usage event for analytics. It
 * states the mechanism the starting message's structured markers show and
 * makes no judgement about the work. A closed set: a request that carries no
 * value, or one outside it, is recorded with none, which reads as unknown.
 */
export enum TurnTrigger {
  /** A prompt from web, desktop, the CLI terminal, iOS or an ACP client (an editor or any other). */
  UserApp = 'user_app',
  /** A person on a relayed surface: Slack or iMessage, and Linear, Jira, Teams or Google Chat when the requester is not the session's owner. */
  UserExternal = 'user_external',
  /** A message from a workstream agent. */
  AgentMessage = 'agent_message',
  /** A message from the workstream orchestrator. */
  OrchestratorMessage = 'orchestrator_message',
  /** A message from a top-level session leading agents of its own. */
  TopLevelMessage = 'top_level_message',
  /** An automation run delivery or a scheduled wake. */
  Automation = 'automation',
  /** A PR auto-fix event delivered by the backend. */
  PrAutofix = 'pr_autofix',
  /** A queued AskUser answer that woke the session. */
  QueuedAnswer = 'queued_answer',
  /** A Task, background Execute or Script completion, or a workstream wake deadline. */
  BackgroundCompletion = 'background_completion',
  /** The sessions API. */
  SessionsApi = 'sessions_api',
  /** An SDK client. */
  Sdk = 'sdk',
  /** A `droid exec` invocation. */
  Exec = 'exec',
  /** A parent agent's Task call, in the sub-agent session it launched. */
  SubagentTask = 'subagent_task',
}

/**
 * Request-time routing attribution reported on `x-provider-routing-source`.
 * This describes lock/config membership, not assignment or failover provenance.
 *
 * Registry- and region-eligible locks win over served-list omission. Explicit
 * empty routes and server-owned organization admission still apply.
 */
export enum ProviderRoutingSource {
  DrawnOrdering = 'drawn_ordering', // CLI 0.243.0 can resume persisted draw claims.
  SessionLock = 'session_lock', // selected provider matches the session lock
  ConfiguredOrder = 'configured_order', // selected provider appears in the served order, weighted or configured
  RegistryDefault = 'registry_default', // selected provider is absent from the served order
  CallerPinned = 'caller_pinned', // caller requested a provider outright instead of consulting routing
  BYOK = 'byok', // custom-model credentials bypassed Factory-managed routing
}

/**
 * Scope of the `prompt_cache_key` a managed Responses request carried,
 * recorded as a label on the turn's usage metric so cache reads under keys
 * continued from another session can be compared with session-scoped
 * traffic. The key itself is never recorded.
 */
export enum PromptCacheKeyScope {
  Session = 'session', // the request's own session id
  Inherited = 'inherited', // another session's id: a fork's source, or a finished session's key handed off to a new one
  Explicit = 'explicit', // any other key, such as a one-shot classifier's
}

// Currently only used for OpenAI Responses API
export enum Verbosity {
  Low = 'low',
  Medium = 'medium',
  High = 'high',
}
