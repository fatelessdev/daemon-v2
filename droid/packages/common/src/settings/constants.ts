/**
 * Default settings constants for hierarchical settings resolution
 */
import {
  ModelID,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  AutonomyLevel,
  AutonomyMode,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';

import {
  DiffMode,
  SoundFocusMode,
  SubagentSoundMode,
  TodoDisplayMode,
} from './enums';
import { OutputStyle, ToolResultDisplay } from '../cli/enums';
import {
  DEFAULT_COMMAND_BLOCKLIST,
  DEFAULT_COMMAND_DENYLIST,
} from '../policy/constants';
import { BuiltInThemeName } from '../theme/enums';

import type {
  ConfigurableBuiltInToolName,
  GeneralSettings,
  RegistryServer,
  ToolAutonomyLevel,
} from './types';

export const CURRENT_COMPACTION_MODEL = 'current-model';
export const SETTINGS_STATE: unique symbol = Symbol('settings-state');
export const DEFAULT_ALLOW_SUBAGENTS_IN_SCRIPTS = false;
export const DEFAULT_DIFF_WRAP_LINES = true;
export const CUSTOM_MODEL_DOCUMENTATION_URL =
  'https://docs.factory.ai/model-independence/byok';

/** HTTP API formats shared by personal and organization BYOK editors. */
export const CUSTOM_MODEL_API_FORMATS = [
  { value: ModelProvider.ANTHROPIC, label: 'Anthropic Messages API' },
  { value: ModelProvider.OPENAI, label: 'OpenAI Responses API' },
  {
    value: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    label: 'OpenAI-compatible (Chat Completions)',
  },
];

export const CUSTOM_MODEL_BEDROCK_API_FORMATS = [
  ...CUSTOM_MODEL_API_FORMATS.filter(
    ({ value }) =>
      value === ModelProvider.ANTHROPIC || value === ModelProvider.OPENAI
  ),
  { value: ModelProvider.BEDROCK_CONVERSE, label: 'Bedrock Converse API' },
];

/**
 * Version of the consent attached to the unified Advanced Analytics control.
 * Version 1 adds billed live session classification to the existing bundle.
 */
export const ADVANCED_ANALYTICS_CONSENT_VERSION = 1;

/** Worktrees kept per repository before the oldest ones are auto-deleted. */
export const DEFAULT_WORKTREE_AUTO_DELETE_LIMIT = 15;

/** Sized comparably to a trimmed user message in the classifier context budget. */
export const FACTORY_ROUTER_GUIDANCE_MAX_LENGTH = 2000;
/** Characters per Auto Model candidate card; managed-settings writes refuse a longer one. */
export const FACTORY_ROUTER_CANDIDATE_CARD_MAX_LENGTH = 4000;
export const FACTORY_ROUTER_RULES_MAX_COUNT = 20;
export const FACTORY_ROUTER_RULE_WHEN_MAX_LENGTH = 300;
export const FACTORY_ROUTER_RULE_GUIDANCE_MAX_LENGTH = 600;

/** Maximum UTF-8 byte length of the complete injected output-style section. */
export const MAX_OUTPUT_STYLE_PROMPT_BYTES = 8192;

export const BUILT_IN_TOOL_AUTONOMY_DEFAULTS = {
  [TOOL_LLM_ID_WEB_SEARCH]: AutonomyLevel.Low,
  [TOOL_LLM_ID_FETCH_URL]: AutonomyLevel.Low,
} as const satisfies Record<ConfigurableBuiltInToolName, ToolAutonomyLevel>;

/** Former default value retained only for the existing daemon request adapter. */
export const LEGACY_FACTORY_DEFAULT_COMPACTION_MODEL =
  ModelID.CLAUDE_SONNET_4_5;

/**
 * Hard upper bound on a custom notification sound's byte size. Shared by
 * the renderer (IndexedDB blob store) and the desktop main process
 * (audioBridge allow-list) so both platforms reject the same files.
 */
export const CUSTOM_SOUND_MAX_BYTES = 25 * 1024 * 1024;

/** Notification volume as a percentage; preserves existing playback by default. */
export const DEFAULT_SOUND_VOLUME = 100;

/** Keyboard and pointer increments for notification volume controls. */
export const SOUND_VOLUME_STEP = 5;

/**
 * Allowed extensions for user-provided notification sounds. The leading
 * dot is included so callers can compare against `path.extname(...)` /
 * `'.' + ext` without re-prepending it.
 */
export const CUSTOM_SOUND_EXTENSIONS = [
  '.wav',
  '.mp3',
  '.ogg',
  '.m4a',
  '.aac',
  '.flac',
] as const;

/** MIME type for each allowed extension. */
export const CUSTOM_SOUND_MIME_BY_EXT: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};

/**
 * Terminal fallback region for sync Bedrock URL building (telemetry
 * pseudo-URLs and direct `buildBedrock*BaseUrl` calls without a resolved
 * region). Neither enforcement surface uses it: the request path resolves
 * the AWS default chain and fails fast, and policy derivation fails closed
 * with `undefined`, since a silent default would send traffic to (or
 * allowlist-check against) a region the workspace never chose.
 */
export const LLM_BEDROCK_DEFAULT_REGION = 'us-west-1';

/**
 * `${VAR}` environment-variable reference in settings values, with the
 * variable name captured. A regex source string rather than a RegExp so
 * consumers can apply their own flags/anchors (global expansion, unanchored
 * match, full-string mask). `@factory/droid-sdk-ext`'s managed custom-model
 * schema keeps a private copy: `common` depends on `droid-sdk-ext`, so it
 * cannot import this constant.
 */
export const ENV_VAR_REFERENCE_REGEX_SOURCE = String.raw`\$\{([A-Za-z_][A-Za-z0-9_]*)\}`;

/**
 * A `$`-sigil that `ENV_VAR_REFERENCE_REGEX_SOURCE` will never match, and so
 * that no expander can ever resolve: a malformed name (`${1BAD}`,
 * `${BAD-NAME}`), an unclosed brace, or shell-style `$VAR`. Intended for values
 * where a literal `$` carries no meaning, such as a URL -- do NOT apply it to
 * credentials, which may legitimately contain one. Write-time validation and the
 * runtime backstop must agree on this, hence one shared definition.
 */
export const UNRESOLVABLE_ENV_VAR_SIGIL_REGEX_SOURCE = String.raw`\$\{|\$[A-Za-z_]`;

/**
 * Default allowed commands - minimal safe commands
 */
export const DEFAULT_COMMAND_ALLOWLIST = [
  'ls',
  'pwd',
  'dir',
  'git status',
  'git diff',
  'git log',
  'git show',
  'git blame',
  'git ls-files',
];

// =============================================================================
// Default General Settings
// =============================================================================

/**
 * MCP registry servers available in the CLI and enterprise controls UI.
 * This is the single source of truth; CLI helpers and frontend derive from this.
 */
export const REGISTRY_SERVERS: RegistryServer[] = [
  {
    name: 'sentry',
    displayName: 'Sentry',
    description: 'Error tracking and performance monitoring.',
    type: 'http',
    url: 'https://mcp.sentry.dev/mcp',
  },
  {
    name: 'socket',
    displayName: 'Socket',
    description: 'Security analysis for dependencies.',
    type: 'http',
    url: 'https://mcp.socket.dev/',
  },
  {
    name: 'hugging-face',
    displayName: 'Hugging Face',
    description:
      'Access Hugging Face Hub information and Gradio AI Applications.',
    type: 'http',
    url: 'https://huggingface.co/mcp',
  },
  {
    name: 'jam',
    displayName: 'Jam',
    description:
      'Debug faster with AI agents that can access Jam recordings like video, console logs, network requests, and errors.',
    type: 'http',
    url: 'https://mcp.jam.dev/mcp',
  },
  {
    name: 'context7',
    displayName: 'Context7',
    description: 'Up-to-date code documentation.',
    type: 'http',
    url: 'https://mcp.context7.com/mcp',
  },
  {
    name: 'braintrust',
    displayName: 'Braintrust',
    description:
      'Access to the documentation, experiments, and logs in Braintrust.',
    type: 'http',
    url: 'https://api.braintrust.dev/mcp',
  },
  {
    name: 'honeycomb',
    displayName: 'Honeycomb',
    description: 'Query observability data and SLOs.',
    type: 'http',
    url: 'https://mcp.honeycomb.io/mcp',
  },
  {
    name: 'playwright',
    displayName: 'Playwright',
    description: 'End-to-end browser testing.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    note: "Requires npx (Node.js) to be installed. In Mission mode, add '--isolated' manually to args to prevent session intervention",
  },
  {
    name: 'endor-labs',
    displayName: 'Endor Labs',
    description: 'Security risk insights for code.',
    type: 'stdio',
    command: 'endorctl',
    args: ['ai-tools', 'mcp-server'],
    note: 'Requires endorctl CLI to be installed',
  },
  {
    name: 'semgrep',
    displayName: 'Semgrep',
    description: 'Scan code for security vulnerabilities.',
    type: 'http',
    url: 'https://mcp.semgrep.ai/mcp',
  },
  {
    name: 'snyk',
    displayName: 'Snyk',
    description: 'Vulnerability scanning of your codebase.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'snyk@latest', 'mcp', '-t', 'stdio'],
    note: 'Requires npx (Node.js) to be installed',
  },
  {
    name: 'intercom',
    displayName: 'Intercom',
    description:
      'Access real-time customer conversations, tickets, and user data.',
    type: 'http',
    url: 'https://mcp.intercom.com/mcp',
  },
  {
    name: 'linear',
    displayName: 'Linear',
    description: 'Issue tracking and project management for development teams.',
    type: 'http',
    url: 'https://mcp.linear.app/mcp',
  },
  {
    name: 'notion',
    displayName: 'Notion',
    description:
      'All-in-one workspace for notes, docs, and project management.',
    type: 'http',
    url: 'https://mcp.notion.com/mcp',
  },
  {
    name: 'box',
    displayName: 'Box',
    description:
      'Ask questions about your enterprise content, get insights from unstructured data, automate content workflows.',
    type: 'http',
    url: 'https://mcp.box.com/',
  },
  {
    name: 'fireflies',
    displayName: 'Fireflies',
    description:
      'Extract valuable insights from meeting transcripts and summaries.',
    type: 'http',
    url: 'https://api.fireflies.ai/mcp',
  },
  {
    name: 'monday',
    displayName: 'monday.com',
    description:
      'Manage monday.com boards by creating items, updating columns, assigning owners, setting timelines, adding CRM activities, and writing summaries.',
    type: 'http',
    url: 'https://mcp.monday.com/mcp',
  },
  {
    name: 'axiom',
    displayName: 'Axiom',
    description:
      'Query observability data stored in Axiom, inspect metrics, traces, and logs.',
    type: 'http',
    url: 'https://mcp.axiom.co/mcp',
  },
  {
    name: 'clickup',
    displayName: 'ClickUp',
    description: 'Project management and collaboration for teams & agents.',
    type: 'http',
    url: 'https://mcp.clickup.com/mcp',
  },
  {
    name: 'astro-docs',
    displayName: 'Astro Docs',
    description:
      'This server provides up-to-date access to the official Astro documentation.',
    type: 'http',
    url: 'https://mcp.docs.astro.build/mcp',
  },
  {
    name: 'apify',
    displayName: 'Apify',
    description:
      'Extract data from any website with thousands of scrapers, crawlers, and automations.',
    type: 'http',
    url: 'https://mcp.apify.com',
  },
  {
    name: 'atlassian',
    displayName: 'Atlassian',
    description:
      'Project management and collaboration tools including Jira and Confluence.',
    type: 'http',
    url: 'https://mcp.atlassian.com/v1/mcp',
  },
  {
    name: 'daloopa',
    displayName: 'Daloopa',
    description:
      'Supplies high quality fundamental financial data sourced from SEC Filings, investor presentations.',
    type: 'http',
    url: 'https://mcp.daloopa.com/server/mcp',
  },
  {
    name: 'supabase',
    displayName: 'Supabase',
    description: 'Create and manage Supabase projects.',
    type: 'http',
    url: 'https://mcp.supabase.com/mcp',
  },
  {
    name: 'prisma',
    displayName: 'Prisma',
    description:
      'Manage Prisma Postgres databases, including creating new instances and running schema migrations.',
    type: 'http',
    url: 'https://mcp.prisma.io/mcp',
  },
  {
    name: 'mongodb',
    displayName: 'MongoDB',
    description: 'Manage MongoDB data and deployments.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'mongodb-mcp-server'],
    note: 'Requires npx (Node.js) to be installed',
  },
  {
    name: 'instantdb',
    displayName: 'InstantDB',
    description: 'Query and manage InstantDB.',
    type: 'http',
    url: 'https://mcp.instantdb.com/mcp',
  },
  {
    name: 'neon',
    displayName: 'Neon',
    description: 'Manage Neon Postgres.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'mcp-remote', 'https://mcp.neon.tech/mcp'],
    note: 'Requires npx (Node.js) to be installed',
  },
  {
    name: 'adyen',
    displayName: 'Adyen',
    description:
      'Payment processing, merchant management, terminals, and webhooks for Adyen.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@adyen/mcp', '--adyenApiKey=ADYEN_API_KEY', '--env=TEST'],
    note: "Requires npx (Node.js) to be installed. Replace ADYEN_API_KEY before use; for LIVE also add '--livePrefix=YOUR_PREFIX_URL'.",
  },
  {
    name: 'paypal',
    displayName: 'PayPal',
    description: 'Payment APIs.',
    type: 'http',
    url: 'https://mcp.paypal.com/mcp',
  },
  {
    name: 'stripe',
    displayName: 'Stripe',
    description: 'Payment processing APIs.',
    type: 'http',
    url: 'https://mcp.stripe.com',
  },
  {
    name: 'shopify',
    displayName: 'Shopify',
    description: 'Shopify app development tools.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@shopify/dev-mcp@latest'],
    note: 'Requires npx (Node.js) to be installed',
  },
  {
    name: 'figma',
    displayName: 'Figma',
    description: 'Design and collaboration platform for teams.',
    type: 'http',
    url: 'https://mcp.figma.com/mcp',
  },
  {
    name: 'canva',
    displayName: 'Canva',
    description:
      'Browse, summarize, autofill, and even generate new Canva designs.',
    type: 'http',
    url: 'https://mcp.canva.com/mcp',
  },
  {
    name: 'wix',
    displayName: 'Wix',
    description: 'Build and manage Wix sites.',
    type: 'http',
    url: 'https://mcp.wix.com/mcp',
  },
  {
    name: 'sanity',
    displayName: 'Sanity',
    description:
      'Create, query, and manage Sanity content, releases, datasets, and schemas.',
    type: 'http',
    url: 'https://mcp.sanity.io',
  },
  {
    name: 'netlify',
    displayName: 'Netlify',
    description: 'Build and deploy web projects.',
    type: 'http',
    url: 'https://netlify-mcp.netlify.app/mcp',
  },
  {
    name: 'stytch',
    displayName: 'Stytch',
    description:
      'Configure and manage Stytch authentication services, redirect URLs, email templates, and workspace settings.',
    type: 'http',
    url: 'http://mcp.stytch.dev/mcp',
  },
  {
    name: 'railway',
    displayName: 'Railway',
    description: 'Deploy apps, databases, and services.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@railway/mcp-server'],
    note: 'Requires npx (Node.js) to be installed',
  },
  {
    name: 'graphite',
    displayName: 'Graphite',
    description: 'Create and manage stacked PRs.',
    type: 'stdio',
    command: 'gt',
    args: ['mcp'],
    note: 'Requires Graphite CLI (gt) to be installed',
  },
  {
    name: 'vercel',
    displayName: 'Vercel',
    description: 'Manage projects and deployments on Vercel.',
    type: 'http',
    url: 'https://mcp.vercel.com/',
  },
  {
    name: 'amplitude',
    displayName: 'Amplitude',
    description:
      'Behavior analytics and experimentation platform for product data insights.',
    type: 'http',
    url: 'https://mcp.amplitude.com/mcp',
  },
  {
    name: 'microsoft-learn',
    displayName: 'Microsoft Learn',
    description: 'Search Microsoft docs.',
    type: 'http',
    url: 'https://learn.microsoft.com/api/mcp',
  },
  {
    name: 'azure',
    displayName: 'Azure',
    description:
      'Manage Azure resources including storage, cosmos DB, app config, and more.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@azure/mcp@latest', 'server', 'start'],
    note: 'Requires npx (Node.js) to be installed',
  },
  {
    name: 'chrome-devtools',
    displayName: 'Chrome DevTools',
    description:
      'Control and inspect a live Chrome browser for automation and debugging.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'chrome-devtools-mcp@latest'],
    note: "Requires npx (Node.js) to be installed. In Mission mode, add '--isolated' manually to args to prevent session intervention",
  },
  {
    name: 'granola',
    displayName: 'Granola',
    description:
      'Access meeting notes and transcripts from the Granola notepad platform.',
    type: 'http',
    url: 'https://mcp.granola.ai/mcp',
  },
  {
    name: 'couchbase',
    displayName: 'Couchbase',
    description:
      'Interact with Couchbase clusters - query data, manage documents, and analyze performance.',
    type: 'stdio',
    command: 'uvx',
    args: ['couchbase-mcp-server'],
    note: 'Requires uvx (uv) and Couchbase cluster credentials (CB_CONNECTION_STRING, CB_USERNAME, CB_PASSWORD env vars)',
  },
  {
    name: 'you-com',
    displayName: 'You.com',
    description:
      'Web search, content extraction, and citation-backed research.',
    type: 'http',
    url: 'https://api.you.com/mcp',
  },
];

/**
 * Default general settings
 */
export const DEFAULT_GENERAL_SETTINGS: GeneralSettings = {
  sessionDefaultSettings: {
    reasoningEffort: ReasoningEffort.High,
    autonomyMode: AutonomyMode.AutoMedium,
  },
  allowSubagentsInScripts: DEFAULT_ALLOW_SUBAGENTS_IN_SCRIPTS,
  missionOrchestratorReasoningEffort: ReasoningEffort.High,
  modelFavorites: [
    ModelID.CLAUDE_OPUS_5_5,
    ModelID.GPT_6_1_SOL,
    ModelID.KIMI_K3,
    ModelID.GLM_5_3,
  ],
  missionModelSettings: {
    workerReasoningEffort: ReasoningEffort.High,
    // Daemon (factory-deviations row 199, the user's Q4 and session 39's
    // "same as validator"): no built-in worker or validator model. Unsaved,
    // each runs the mission orchestrator's model
    // (SettingsService.getMissionWorkerModel /
    // getMissionValidationWorkerModel, daemon-core
    // resolveMissionModelSettings), not Factory's CLAUDE_OPUS_5_5 /
    // GPT_6_1_SOL, which a BYOK Droid can't run.
    validationWorkerReasoningEffort: ReasoningEffort.High,
  },
  subagentModelSettings: {},
  cloudSessionSync: true,
  cloudConfigSync: true,
  cloudItemPull: false,
  compactionThresholdCheckEnabled: true,
  diffMode: DiffMode.Github,
  ideExtensionPromptedAt: {},
  ideActivationNudgedForVersion: {},
  enableCompletionBell: false,
  completionSound: 'fx-ok01',
  awaitingInputSound: 'fx-ack01',
  soundVolume: DEFAULT_SOUND_VOLUME,
  soundFocusMode: SoundFocusMode.Always,
  commandAllowlist: DEFAULT_COMMAND_ALLOWLIST,
  commandDenylist: [...DEFAULT_COMMAND_DENYLIST],
  commandBlocklist: [...DEFAULT_COMMAND_BLOCKLIST],
  // Our build: commits are the user's, not Factory's bot's.
  includeCoAuthoredByDroid: false,
  enableDroidShield: true,
  enableOneHourAnthropicCaching: false,
  todoDisplayMode: TodoDisplayMode.Pinned,
  toolResultDisplay: ToolResultDisplay.Expanded,
  outputStyle: OutputStyle.Default,
  showThinkingInMainView: false,
  streamAssistantResponses: false,
  keepSystemAwakeDuringMissions: true,
  ideAutoConnect: false,
  theme: BuiltInThemeName.Auto,
  overrideTerminalColors: false,
  subagentSounds: SubagentSoundMode.Off,
};
