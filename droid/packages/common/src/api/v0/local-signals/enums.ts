/**
 * Top-level session intent taxonomy. Mirrors the data-eng "cuvier"
 * session-tagging pipeline (`functions/session-tagger/src/taxonomy.ts`) so
 * classifications here line up 1:1 with the warehouse `primary_intent`. Values
 * must stay exactly equal to the warehouse strings.
 */
export enum SessionIntent {
  CodeGeneration = 'code_generation',
  Debugging = 'debugging',
  CodeReview = 'code_review',
  KnowledgeQa = 'knowledge_qa',
  Devops = 'devops',
  Data = 'data',
  Documentation = 'documentation',
  Research = 'research',
  Planning = 'planning',
  Automation = 'automation',
  AgentConfig = 'agent_config',
  Noise = 'noise',
  Other = 'other',
}

/** Confidence in the visible transcript evidence. */
export enum EvidenceConfidence {
  High = 'High',
  Medium = 'Medium',
  Low = 'Low',
}

/** Three-way outcome label shared by intentSuccess and requestFulfillment. */
export enum IntentSuccessLabel {
  Complete = 'Complete',
  Partial = 'Partial',
  Failed = 'Failed',
}

/** Whether workflow / format / tool / posting constraints held. */
export enum ProcessCompliance {
  Ok = 'OK',
  MinorIssues = 'MinorIssues',
  MaterialViolation = 'MaterialViolation',
}

/**
 * Severity of a friction finding. Mirrors the classical (server-side) friction
 * signal's `severity` (see `signal-core/src/signals/friction.ts`) so the local
 * and warehouse friction values line up.
 */
export enum FrictionSeverity {
  High = 'High',
  Medium = 'Medium',
  Low = 'Low',
}

/**
 * Primary cause of a friction finding. Values must stay exactly equal to the
 * classical (server-side) friction signal's `FRICTION_CATEGORIES` (see
 * `signal-core/src/signals/friction.ts`) so local and warehouse friction
 * categories line up.
 */
export enum FrictionCategory {
  UsageLimitBilling = 'usage_limit_billing',
  ProviderError = 'provider_error',
  PlatformGate = 'platform_gate',
  ToolDefect = 'tool_defect',
  Environment = 'environment',
  AgentBehavior = 'agent_behavior',
  Interruption = 'interruption',
  Orchestration = 'orchestration',
  ExternalService = 'external_service',
  Other = 'other',
}

/**
 * Who can act on a friction finding, rolled up from its category (see
 * `LOCAL_SIGNALS_FRICTION_OWNER_BY_CATEGORY`). Values are warehouse strings and
 * must not change.
 */
export enum FrictionOwner {
  Model = 'model',
  Product = 'product',
  Billing = 'billing',
  CustomerEnvironment = 'customer_environment',
}

/**
 * Task-specific expertise the user exhibits in a session, on the five-point
 * novice-to-expert scale from Anthropic's "Agentic coding and persistent
 * returns to expertise" framework. Judged from how precisely the user frames
 * directions, what they ask the assistant to verify, and whether the user
 * tends to correct the assistant or vice versa. Task-specific, not a user
 * profile: the same person can be expert on one task and novice on the next.
 */
export enum ExpertiseLevel {
  Novice = 'novice',
  AdvancedBeginner = 'advanced_beginner',
  Intermediate = 'intermediate',
  Advanced = 'advanced',
  Expert = 'expert',
}

/**
 * Document kinds the intent rubric can attribute as worked on (created,
 * edited, updated, or exported — never merely read). Bounded enum rather than
 * free text so warehouse cardinality stays fixed; values are the warehouse
 * strings and must not change.
 */
export enum WorkedOnDocumentKind {
  GoogleDocs = 'google_docs',
  GoogleSheets = 'google_sheets',
  GoogleSlides = 'google_slides',
  Excel = 'excel',
  Powerpoint = 'powerpoint',
  Word = 'word',
}

/**
 * Provider kinds for the `otherArtifacts` catch-all: worked-on artifacts with
 * no first-class rubric field (AUT-1582 tiering by org prevalence). The URL on
 * each artifact carries the specifics; this enum keeps kind cardinality
 * bounded and doubles as the promotion pipeline — a kind showing broad org
 * adoption graduates to a first-class field in a future rubric bump. Values
 * are the warehouse strings and must not change.
 */
export enum OtherArtifactKind {
  Youtrack = 'youtrack',
  Confluence = 'confluence',
  Figma = 'figma',
  Clickup = 'clickup',
  Sharepoint = 'sharepoint',
  AzureDevops = 'azure_devops',
  Asana = 'asana',
  Monday = 'monday',
  Trello = 'trello',
  Miro = 'miro',
  Servicenow = 'servicenow',
  Wiki = 'wiki',
  Design = 'design',
  Other = 'other',
}

/**
 * Intent-specific sub-category. Mirrors cuvier's `SUB_INTENTS` map; the
 * per-intent grouping of these values lives in `SUB_INTENTS_BY_INTENT`. Values
 * must stay exactly equal to the warehouse strings.
 */
export enum SubIntent {
  Feature = 'feature',
  BugFix = 'bug_fix',
  Refactor = 'refactor',
  TestWriting = 'test_writing',
  Migration = 'migration',
  SecurityFix = 'security_fix',
  ErrorDiagnosis = 'error_diagnosis',
  Performance = 'performance',
  FlakyTest = 'flaky_test',
  Review = 'review',
  AddressFeedback = 'address_feedback',
  CiCd = 'ci_cd',
  Infrastructure = 'infrastructure',
  Environment = 'environment',
  Query = 'query',
  Visualization = 'visualization',
  Pipeline = 'pipeline',
  Ml = 'ml',
  Analysis = 'analysis',
}
