/**
 * Default settings constants for hierarchical settings resolution
 */
import {
  ModelID,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  AnthropicConversationCacheMode,
  AutonomyLevel,
  AutonomyMode,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';

import { McpCatalogCategory } from '../api/mcp-catalog/enums';
import { OutputStyle, ToolResultDisplay, TuiDisplay } from '../cli/enums';
import {
  DEFAULT_COMMAND_BLOCKLIST,
  DEFAULT_COMMAND_DENYLIST,
} from '../policy/constants';
import { BuiltInThemeName } from '../theme/enums';
import {
  DiffMode,
  SoundFocusMode,
  SubagentSoundMode,
  TodoDisplayMode,
} from './enums';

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
export const AZURE_PUBLIC_ENTRA_ORIGIN = 'https://login.microsoftonline.com';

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

/** Seconds a hook command may run when its entry sets no `timeout`. */
export const HOOK_DEFAULT_TIMEOUT_SECONDS = 60;
/**
 * Largest hook `timeout`, in seconds. Node clamps timer delays above
 * 2^31 - 1 ms to 1 ms, so a longer timeout would kill the hook immediately.
 */
export const HOOK_TIMEOUT_MAX_SECONDS = Math.floor(2 ** 31 / 1000);

/**
 * The managed-settings write error for an org allow list naming no recognized
 * model. The admin raw editor matches it to show a translation; HTTP
 * responses carry it as is.
 */
export const MODEL_ALLOW_LIST_NAMES_NO_RECOGNIZED_MODEL_MESSAGE =
  'Allowed models must include at least one model this server recognizes. To allow every model, leave the allowed models list empty.';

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
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Sentry', domain: 'sentry.dev' },
    docsUrl: 'https://mcp.sentry.dev/',
    featuredRank: 4,
  },
  {
    name: 'socket',
    displayName: 'Socket',
    description: 'Security analysis for dependencies.',
    type: 'http',
    url: 'https://mcp.socket.dev/',
    categories: [McpCatalogCategory.Security],
    publisher: { name: 'Socket', domain: 'socket.dev' },
    docsUrl: 'https://docs.socket.dev/docs/guide-to-socket-mcp',
  },
  {
    name: 'hugging-face',
    displayName: 'Hugging Face',
    description:
      'Access Hugging Face Hub information and Gradio AI Applications.',
    type: 'http',
    url: 'https://huggingface.co/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Hugging Face', domain: 'huggingface.co' },
    docsUrl: 'https://huggingface.co/docs/hub/agents-mcp',
  },
  {
    name: 'jam',
    displayName: 'Jam',
    description:
      'Debug faster with AI agents that can access Jam recordings like video, console logs, network requests, and errors.',
    type: 'http',
    url: 'https://mcp.jam.dev/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Jam', domain: 'jam.dev' },
    docsUrl: 'https://jam.dev/docs/jam-mcp',
  },
  {
    name: 'context7',
    displayName: 'Context7',
    description: 'Up-to-date code documentation.',
    type: 'http',
    url: 'https://mcp.context7.com/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Context7', domain: 'context7.com' },
    docsUrl: 'https://context7.com/docs/installation',
  },
  {
    name: 'braintrust',
    displayName: 'Braintrust',
    description:
      'Access to the documentation, experiments, and logs in Braintrust.',
    type: 'http',
    url: 'https://api.braintrust.dev/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Braintrust', domain: 'braintrust.dev' },
    docsUrl: 'https://docs.braintrust.dev/integrations/developer-tools/mcp',
  },
  {
    name: 'honeycomb',
    displayName: 'Honeycomb',
    description: 'Query observability data and SLOs.',
    type: 'http',
    url: 'https://mcp.honeycomb.io/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Honeycomb', domain: 'honeycomb.io' },
    docsUrl: 'https://docs.honeycomb.io/integrations/mcp/configuration-guide',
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
    endpoints: ['https://api.endorlabs.com', 'https://api.oss.endorlabs.com'],
    note: 'Requires endorctl CLI to be installed',
  },
  {
    name: 'semgrep',
    displayName: 'Semgrep',
    description: 'Scan code for security vulnerabilities.',
    type: 'http',
    url: 'https://mcp.semgrep.ai/mcp',
    categories: [McpCatalogCategory.Security],
  },
  {
    name: 'snyk',
    displayName: 'Snyk',
    description: 'Vulnerability scanning of your codebase.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'snyk@latest', 'mcp', '-t', 'stdio'],
    endpoints: [
      'https://api.snyk.io',
      // The CLI binary the package downloads when it installs, and its fallback.
      'https://downloads.snyk.io',
      'https://static.snyk.io',
    ],
    // The other regions `snyk config environment` selects.
    alternateEndpoints: [
      'https://api.us.snyk.io',
      'https://api.eu.snyk.io',
      'https://api.au.snyk.io',
      'https://api.snykgov.io',
    ],
    note: 'Requires npx (Node.js) to be installed',
  },
  {
    name: 'wiz',
    displayName: 'Wiz',
    description: 'Query cloud security issues, vulnerabilities, and threats.',
    type: 'http',
    url: 'https://mcp.app.wiz.io',
    note: 'A Wiz admin must first turn on Remote MCP Server (Settings > Tenant > AI Features). For Wiz for Gov (FedRAMP), add https://mcp.app.wiz.us manually instead.',
    categories: [McpCatalogCategory.Security],
    publisher: { name: 'Wiz', domain: 'wiz.io' },
  },
  {
    name: 'intercom',
    displayName: 'Intercom',
    description:
      'Access real-time customer conversations, tickets, and user data.',
    type: 'http',
    url: 'https://mcp.intercom.com/mcp',
    categories: [McpCatalogCategory.SalesAndSupport],
    publisher: { name: 'Intercom', domain: 'intercom.com' },
    docsUrl: 'https://developers.intercom.com/docs/guides/mcp',
  },
  {
    name: 'linear',
    displayName: 'Linear',
    description: 'Issue tracking and project management for development teams.',
    type: 'http',
    url: 'https://mcp.linear.app/mcp',
    categories: [McpCatalogCategory.IssuesAndProjects],
    publisher: { name: 'Linear', domain: 'linear.app' },
    docsUrl: 'https://linear.app/docs/mcp',
    featuredRank: 1,
  },
  {
    name: 'notion',
    displayName: 'Notion',
    description: 'Search, read and update your Notion workspace.',
    type: 'http',
    url: 'https://mcp.notion.com/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Notion', domain: 'notion.com' },
    docsUrl: 'https://developers.notion.com/guides/mcp/get-started-with-mcp',
    featuredRank: 2,
  },
  {
    name: 'box',
    displayName: 'Box',
    description:
      'Ask questions about your enterprise content, get insights from unstructured data, automate content workflows.',
    type: 'http',
    url: 'https://mcp.box.com/',
    categories: [McpCatalogCategory.DocsAndKnowledge],
  },
  {
    name: 'fireflies',
    displayName: 'Fireflies',
    description:
      'Extract valuable insights from meeting transcripts and summaries.',
    type: 'http',
    url: 'https://api.fireflies.ai/mcp',
    categories: [
      McpCatalogCategory.Productivity,
      McpCatalogCategory.Communication,
    ],
    publisher: { name: 'Fireflies', domain: 'fireflies.ai' },
    docsUrl: 'https://docs.fireflies.ai/getting-started/mcp-configuration',
  },
  {
    name: 'monday',
    displayName: 'monday.com',
    description:
      'Manage monday.com boards by creating items, updating columns, assigning owners, setting timelines, adding CRM activities, and writing summaries.',
    type: 'http',
    url: 'https://mcp.monday.com/mcp',
    categories: [McpCatalogCategory.IssuesAndProjects],
    publisher: { name: 'monday.com', domain: 'monday.com' },
    docsUrl:
      'https://developer.monday.com/api-reference/docs/integrate-with-monday-mcp',
  },
  {
    name: 'axiom',
    displayName: 'Axiom',
    description:
      'Query observability data stored in Axiom, inspect metrics, traces, and logs.',
    type: 'http',
    url: 'https://mcp.axiom.co/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Axiom', domain: 'axiom.co' },
    docsUrl: 'https://axiom.co/docs/console/intelligence/mcp-server',
  },
  {
    name: 'clickup',
    displayName: 'ClickUp',
    description: 'Project management and collaboration for teams & agents.',
    type: 'http',
    url: 'https://mcp.clickup.com/mcp',
    categories: [McpCatalogCategory.IssuesAndProjects],
    publisher: { name: 'ClickUp', domain: 'clickup.com' },
    docsUrl:
      'https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server',
  },
  {
    name: 'astro-docs',
    displayName: 'Astro Docs',
    description:
      'This server provides up-to-date access to the official Astro documentation.',
    type: 'http',
    url: 'https://mcp.docs.astro.build/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Astro', domain: 'astro.build' },
    docsUrl: 'https://docs.astro.build/en/guides/build-with-ai/',
  },
  {
    name: 'apify',
    displayName: 'Apify',
    description:
      'Extract data from any website with thousands of scrapers, crawlers, and automations.',
    type: 'http',
    url: 'https://mcp.apify.com',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Apify', domain: 'apify.com' },
    docsUrl: 'https://docs.apify.com/mcp',
  },
  {
    name: 'atlassian',
    displayName: 'Atlassian',
    description: 'Search, create and manage work in Jira, Confluence and Loom.',
    type: 'http',
    url: 'https://mcp.atlassian.com/v2/mcp',
    categories: [
      McpCatalogCategory.IssuesAndProjects,
      McpCatalogCategory.DocsAndKnowledge,
    ],
    publisher: { name: 'Atlassian', domain: 'atlassian.com' },
    docsUrl:
      'https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/',
    featuredRank: 3,
  },
  {
    name: 'daloopa',
    displayName: 'Daloopa',
    description:
      'Supplies high quality fundamental financial data sourced from SEC Filings, investor presentations.',
    type: 'http',
    url: 'https://mcp.daloopa.com/server/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Daloopa', domain: 'daloopa.com' },
    docsUrl: 'https://docs.daloopa.com/docs/daloopa-mcp',
  },
  {
    name: 'supabase',
    displayName: 'Supabase',
    description: 'Create and manage Supabase projects.',
    type: 'http',
    url: 'https://mcp.supabase.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Supabase', domain: 'supabase.com' },
    docsUrl: 'https://supabase.com/docs/guides/ai-tools/mcp',
    featuredRank: 8,
  },
  {
    name: 'prisma',
    displayName: 'Prisma',
    description:
      'Manage Prisma Postgres databases, including creating new instances and running schema migrations.',
    type: 'http',
    url: 'https://mcp.prisma.io/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Prisma', domain: 'prisma.io' },
    docsUrl: 'https://www.prisma.io/docs/ai/tools/mcp-server',
  },
  {
    name: 'mongodb',
    displayName: 'MongoDB',
    description: 'Manage MongoDB data and deployments.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'mongodb-mcp-server'],
    endpoints: [
      // The Atlas API, which also takes its usage telemetry, sent by default.
      'https://cloud.mongodb.com',
      // The knowledge tools' default base URL.
      'https://knowledge.mongodb.com',
    ],
    note: 'Requires npx (Node.js) to be installed',
  },
  {
    name: 'instantdb',
    displayName: 'InstantDB',
    description: 'Query and manage InstantDB.',
    type: 'http',
    url: 'https://mcp.instantdb.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'InstantDB', domain: 'instantdb.com' },
    docsUrl: 'https://www.instantdb.com/docs/using-llms',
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
    endpoints: [
      'https://checkout-test.adyen.com',
      'https://management-test.adyen.com',
      'https://kyc-test.adyen.com',
      'https://balanceplatform-api-test.adyen.com',
    ],
    // With `--env=LIVE`. LIVE checkout goes to a host the merchant's
    // `--livePrefix` names.
    alternateEndpoints: [
      'https://management-live.adyen.com',
      'https://kyc-live.adyen.com',
      'https://balanceplatform-api-live.adyen.com',
    ],
    note: "Requires npx (Node.js) to be installed. Replace ADYEN_API_KEY before use; for LIVE also add '--livePrefix=YOUR_PREFIX_URL'.",
  },
  {
    name: 'paypal',
    displayName: 'PayPal',
    description: 'Work with PayPal payments, orders and other PayPal services.',
    type: 'http',
    url: 'https://mcp.paypal.com/mcp',
    categories: [McpCatalogCategory.PaymentsAndCommerce],
    publisher: { name: 'PayPal', domain: 'paypal.com' },
    docsUrl: 'https://developer.paypal.com/ai-tools/mcp-server',
  },
  {
    name: 'stripe',
    displayName: 'Stripe',
    description: 'Work with Stripe customers, products, payments and more.',
    type: 'http',
    url: 'https://mcp.stripe.com',
    categories: [McpCatalogCategory.PaymentsAndCommerce],
    publisher: { name: 'Stripe', domain: 'stripe.com' },
    docsUrl: 'https://docs.stripe.com/mcp',
    featuredRank: 9,
  },
  {
    name: 'shopify',
    displayName: 'Shopify',
    description: 'Shopify app development tools.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@shopify/dev-mcp@latest'],
    endpoints: ['https://shopify.dev'],
    note: 'Requires npx (Node.js) to be installed',
  },
  {
    name: 'figma',
    displayName: 'Figma',
    description: 'Bring Figma design context into your coding agent.',
    type: 'http',
    url: 'https://mcp.figma.com/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Figma', domain: 'figma.com' },
    docsUrl:
      'https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/',
    featuredRank: 6,
  },
  {
    name: 'canva',
    displayName: 'Canva',
    description:
      'Browse, summarize, autofill, and even generate new Canva designs.',
    type: 'http',
    url: 'https://mcp.canva.com/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Canva', domain: 'canva.com' },
    docsUrl: 'https://www.canva.com/help/mcp-agent-setup/',
  },
  {
    name: 'wix',
    displayName: 'Wix',
    description: 'Build and manage Wix sites.',
    type: 'http',
    url: 'https://mcp.wix.com/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Wix', domain: 'wix.com' },
    docsUrl:
      'https://dev.wix.com/docs/sdk/articles/use-the-wix-mcp/about-the-wix-mcp',
  },
  {
    name: 'sanity',
    displayName: 'Sanity',
    description:
      'Create, query, and manage Sanity content, releases, datasets, and schemas.',
    type: 'http',
    url: 'https://mcp.sanity.io',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Sanity', domain: 'sanity.io' },
    docsUrl: 'https://www.sanity.io/docs/ai/mcp-server',
  },
  {
    name: 'netlify',
    displayName: 'Netlify',
    description: 'Build and deploy web projects.',
    type: 'http',
    url: 'https://netlify-mcp.netlify.app/mcp',
    categories: [McpCatalogCategory.CloudAndDeploy],
    docsUrl:
      'https://docs.netlify.com/build/build-with-ai/agent-setup-guides/agent-setup-overview/',
  },
  {
    name: 'stytch',
    displayName: 'Stytch',
    description:
      'Configure and manage Stytch authentication services, redirect URLs, email templates, and workspace settings.',
    type: 'http',
    url: 'https://mcp.stytch.dev/mcp',
    categories: [McpCatalogCategory.Security],
    publisher: { name: 'Stytch', domain: 'stytch.dev' },
    docsUrl:
      'https://stytch.com/docs/resources/workspace-management/stytch-mcp-server',
  },
  {
    name: 'railway',
    displayName: 'Railway',
    description: 'Deploy apps, databases, and services.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@railway/mcp-server'],
    endpoints: [
      'https://mcp.railway.com',
      'https://backboard.railway.com',
      // The Railway CLI's update check.
      'https://api.github.com',
    ],
    note: 'Requires npx (Node.js) to be installed',
  },
  {
    name: 'graphite',
    displayName: 'Graphite',
    description: 'Create and manage stacked PRs.',
    type: 'stdio',
    command: 'gt',
    args: ['mcp'],
    endpoints: [
      'https://api.graphite.com',
      // gt's update check.
      'https://registry.npmjs.org',
    ],
    note: 'Requires Graphite CLI (gt) to be installed',
  },
  {
    name: 'vercel',
    displayName: 'Vercel',
    description: 'Manage projects and deployments on Vercel.',
    type: 'http',
    url: 'https://mcp.vercel.com/',
    categories: [McpCatalogCategory.CloudAndDeploy],
    publisher: { name: 'Vercel', domain: 'vercel.com' },
    docsUrl: 'https://vercel.com/docs/agent-resources/vercel-mcp',
    featuredRank: 7,
  },
  {
    name: 'amplitude',
    displayName: 'Amplitude',
    description: 'Search and get insights from your Amplitude product data.',
    type: 'http',
    url: 'https://mcp.amplitude.com/mcp',
    note: 'For Amplitude EU, add https://mcp.eu.amplitude.com/mcp manually instead.',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Amplitude', domain: 'amplitude.com' },
    docsUrl: 'https://amplitude.com/docs/amplitude-ai/amplitude-mcp',
  },
  {
    name: 'tableau-cloud',
    displayName: 'Tableau Cloud',
    description:
      'Query published data sources and explore workbooks, views, and Pulse metrics.',
    type: 'http',
    url: 'https://mcp.tableau.com',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Tableau', domain: 'tableau.com' },
    note: 'Tableau Cloud only. A connection stays on the site you approve at sign-in. For Tableau Server, self-host Tableau MCP (@tableau/mcp-server) and add it manually.',
  },
  {
    name: 'microsoft-learn',
    displayName: 'Microsoft Learn',
    description: 'Search Microsoft Learn docs and code samples.',
    type: 'http',
    url: 'https://learn.microsoft.com/api/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Microsoft', domain: 'microsoft.com' },
    docsUrl: 'https://learn.microsoft.com/en-us/training/support/mcp',
  },
  {
    name: 'azure',
    displayName: 'Azure',
    description:
      'Manage Azure resources including storage, cosmos DB, app config, and more.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@azure/mcp@latest', 'server', 'start'],
    endpoints: [
      AZURE_PUBLIC_ENTRA_ORIGIN,
      'https://management.azure.com',
      'https://prices.azure.com',
      // The remote MCP servers Azure MCP Server proxies.
      'https://learn.microsoft.com',
      'https://mcp.ai.azure.com',
      'https://mcp.management.azure.com',
      'https://mcp.dashboard.azure.com',
      // Its usage telemetry, sent by default.
      'https://centralus-2.in.applicationinsights.azure.com',
      'https://westus-0.in.applicationinsights.azure.com',
    ],
    // The Azure US Government and Azure China clouds.
    alternateEndpoints: [
      'https://login.microsoftonline.us',
      'https://management.usgovcloudapi.net',
      'https://prices.azure.us',
      'https://login.chinacloudapi.cn',
      'https://management.chinacloudapi.cn',
      'https://prices.azure.cn',
    ],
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
    // Its usage statistics and update check, sent by default, and the CrUX
    // field data its performance tools read by default. It finds an
    // installed Chrome and downloads none.
    endpoints: [
      'https://play.googleapis.com',
      'https://registry.npmjs.org',
      'https://chromeuxreport.googleapis.com',
    ],
    note: "Requires npx (Node.js) to be installed. In Mission mode, add '--isolated' manually to args to prevent session intervention",
  },
  {
    name: 'granola',
    displayName: 'Granola',
    description:
      'Access meeting notes and transcripts from the Granola notepad platform.',
    type: 'http',
    url: 'https://mcp.granola.ai/mcp',
    categories: [McpCatalogCategory.Productivity],
    publisher: { name: 'Granola', domain: 'granola.ai' },
    docsUrl: 'https://docs.granola.ai/help-center/sharing/integrations/mcp',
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
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'You.com', domain: 'you.com' },
    docsUrl: 'https://you.com/docs/agents/mcp-server',
  },
  {
    name: '21st-dev',
    displayName: '21st.dev',
    description:
      'Find UI components and themes and get their code from 21st.dev.',
    type: 'http',
    url: 'https://21st.dev/api/mcp',
    categories: [McpCatalogCategory.CodeAndRepos],
    publisher: { name: '21st.dev', domain: '21st.dev' },
    docsUrl: 'https://21st.dev/mcp',
  },
  {
    name: 'abstract-api',
    displayName: 'Abstract API',
    description:
      'Validate email addresses, phone numbers and IP addresses with Abstract API.',
    type: 'http',
    url: 'https://mcp.abstractapi.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Abstract API', domain: 'abstractapi.com' },
    docsUrl: 'https://docs.abstractapi.com/integrations/ai-assistants',
  },
  {
    name: 'agentmail',
    displayName: 'AgentMail',
    description:
      'Give AI agents email inboxes to send, receive and search mail.',
    type: 'http',
    url: 'https://mcp.agentmail.to/mcp',
    categories: [McpCatalogCategory.Communication],
    publisher: { name: 'AgentMail', domain: 'agentmail.to' },
    docsUrl: 'https://docs.agentmail.to/integrations/mcp',
  },
  {
    name: 'ahrefs',
    displayName: 'Ahrefs',
    description:
      'Research backlinks, keywords and competitors with Ahrefs SEO data.',
    type: 'http',
    url: 'https://api.ahrefs.com/mcp/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Ahrefs', domain: 'ahrefs.com' },
    docsUrl: 'https://ahrefs.com/mcp',
  },
  {
    name: 'airbridge',
    displayName: 'Airbridge',
    description:
      'Read ad results and create paused campaigns on Google, Meta and Apple Ads.',
    type: 'http',
    url: 'https://mcp.go.airbridge.io/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Airbridge', domain: 'airbridge.io' },
    docsUrl: 'https://go.airbridge.io/mcp',
  },
  {
    name: 'airtable',
    displayName: 'Airtable',
    description: 'Read and update Airtable bases, tables and records.',
    type: 'http',
    url: 'https://mcp.airtable.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Airtable', domain: 'airtable.com' },
    docsUrl:
      'https://support.airtable.com/articles/9897799762-using-the-airtable-mcp-server',
    featuredRank: 11,
  },
  {
    name: 'apollo-io',
    displayName: 'Apollo.io',
    description:
      'Find and enrich leads, load sequences and read sales analytics in Apollo.io.',
    type: 'http',
    url: 'https://mcp.apollo.io/mcp',
    categories: [McpCatalogCategory.SalesAndSupport],
    publisher: { name: 'Apollo.io', domain: 'apollo.io' },
    docsUrl: 'https://docs.apollo.io/docs/apollo-mcp',
  },
  {
    name: 'appsflyer',
    displayName: 'AppsFlyer',
    description:
      'Query mobile app attribution and campaign results in AppsFlyer.',
    type: 'http',
    url: 'https://mcp.appsflyer.com/auth/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'AppsFlyer', domain: 'appsflyer.com' },
    docsUrl:
      'https://support.appsflyer.com/hc/en-us/articles/36349070304785--Beta-AppsFlyer-MCP',
  },
  {
    name: 'assemblyai',
    displayName: 'AssemblyAI',
    description: 'Transcribe and analyze audio with AssemblyAI.',
    type: 'http',
    url: 'https://mcp.assemblyai.com/mcp',
    categories: [McpCatalogCategory.Communication],
    publisher: { name: 'AssemblyAI', domain: 'assemblyai.com' },
    docsUrl: 'https://www.assemblyai.com/docs/mcp-server',
  },
  {
    name: 'avalara-avatax',
    displayName: 'Avalara AvaTax',
    description:
      'Calculate sales tax and manage transactions and nexus in Avalara AvaTax.',
    type: 'http',
    url: 'https://mcp.avalara.com/avatax',
    categories: [McpCatalogCategory.PaymentsAndCommerce],
    publisher: { name: 'Avalara', domain: 'avalara.com' },
    docsUrl: 'https://developer.avalara.com/mcp-servers/avatax',
  },
  {
    name: 'basecamp',
    displayName: 'Basecamp',
    description:
      'Work with Basecamp projects, to-dos, cards, messages and docs.',
    type: 'http',
    url: 'https://mcp.basecamp.com/mcp',
    categories: [McpCatalogCategory.IssuesAndProjects],
    publisher: { name: 'Basecamp', domain: 'basecamp.com' },
    docsUrl: 'https://basecamp.com/ai',
  },
  {
    name: 'beehiiv',
    displayName: 'beehiiv',
    description:
      'Manage beehiiv newsletters, posts, subscribers and analytics.',
    type: 'http',
    url: 'https://mcp.beehiiv.com/mcp',
    categories: [McpCatalogCategory.Communication],
    publisher: { name: 'beehiiv', domain: 'beehiiv.com' },
    docsUrl:
      'https://www.beehiiv.com/support/article/39255979546263-getting-started-with-the-beehiiv-mcp',
  },
  {
    name: 'bird',
    displayName: 'Bird',
    description:
      'Send and receive email, SMS, WhatsApp and voice messages through Bird.',
    type: 'http',
    url: 'https://mcp.bird.com',
    categories: [McpCatalogCategory.Communication],
    publisher: { name: 'Bird', domain: 'bird.com' },
    docsUrl: 'https://bird.com/docs/ai/mcp-server',
  },
  {
    name: 'bitly',
    displayName: 'Bitly',
    description: 'Shorten links, make QR codes and track clicks in Bitly.',
    type: 'http',
    url: 'https://api-ssl.bitly.com/v4/mcp',
    categories: [McpCatalogCategory.Productivity],
    publisher: { name: 'Bitly', domain: 'bitly.com' },
    docsUrl: 'https://dev.bitly.com/bitly-mcp/',
  },
  {
    name: 'buffer',
    displayName: 'Buffer',
    description: 'Plan, schedule and analyze social media posts in Buffer.',
    type: 'http',
    url: 'https://mcp.buffer.com/mcp',
    categories: [McpCatalogCategory.Communication],
    publisher: { name: 'Buffer', domain: 'buffer.com' },
    docsUrl: 'https://developers.buffer.com/guides/integrations/mcp.html',
  },
  {
    name: 'bugherd',
    displayName: 'BugHerd',
    description: 'Read and manage BugHerd website feedback and bug reports.',
    type: 'http',
    url: 'https://mcp.bugherd.com/mcp',
    categories: [McpCatalogCategory.IssuesAndProjects],
    publisher: { name: 'BugHerd', domain: 'bugherd.com' },
    docsUrl: 'https://bugherd.com/feature/mcp',
  },
  {
    name: 'capgo',
    displayName: 'Capgo',
    description:
      'Ship live updates and manage channels and builds for Capacitor apps.',
    type: 'http',
    url: 'https://api.capgo.app/mcp',
    categories: [McpCatalogCategory.CloudAndDeploy],
    publisher: { name: 'Capgo', domain: 'capgo.app' },
    docsUrl: 'https://capgo.app/docs/ai/mcp/',
  },
  {
    name: 'cdata-connect-ai',
    displayName: 'CData Connect AI',
    description: 'Query enterprise data sources through CData Connect AI.',
    type: 'http',
    url: 'https://mcp.cloud.cdata.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'CData', domain: 'cdata.com' },
    docsUrl: 'https://docs.cloud.cdata.com/en/API/MCP',
  },
  {
    name: 'chatbase',
    displayName: 'Chatbase',
    description:
      'Manage Chatbase support agents, sources, conversations and tickets.',
    type: 'http',
    url: 'https://mcp.chatbase.co/api/mcp',
    categories: [McpCatalogCategory.SalesAndSupport],
    publisher: { name: 'Chatbase', domain: 'chatbase.co' },
    docsUrl: 'https://www.chatbase.co/docs/developer-guides/mcp',
  },
  {
    name: 'chatfuel',
    displayName: 'Chatfuel',
    description:
      'Build AI agents that answer customers on WhatsApp, Instagram and web chat.',
    type: 'http',
    url: 'https://mcp.chatfuel.com/panel',
    categories: [McpCatalogCategory.SalesAndSupport],
    publisher: { name: 'Chatfuel', domain: 'chatfuel.com' },
    docsUrl: 'https://mcp.chatfuel.com/',
  },
  {
    name: 'cisco-thousandeyes',
    displayName: 'Cisco ThousandEyes',
    description:
      'Investigate network outages, alerts and test results in ThousandEyes.',
    type: 'http',
    url: 'https://api.thousandeyes.com/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Cisco', domain: 'thousandeyes.com' },
    docsUrl:
      'https://docs.thousandeyes.com/product-documentation/integration-guides/thousandeyes-mcp-server',
  },
  {
    name: 'claude-platform-docs',
    displayName: 'Claude Platform Docs',
    description: 'Search the Claude Platform documentation and API reference.',
    type: 'http',
    url: 'https://platform.claude.com/docs/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Anthropic', domain: 'claude.com' },
    docsUrl: 'https://platform.claude.com/llms.txt',
  },
  {
    name: 'clerk',
    displayName: 'Clerk',
    description:
      'Manage Clerk applications, users and domains, and get Clerk SDK snippets.',
    type: 'http',
    url: 'https://mcp.clerk.com/mcp',
    categories: [McpCatalogCategory.Security],
    publisher: { name: 'Clerk', domain: 'clerk.com' },
    docsUrl: 'https://clerk.com/docs/guides/ai/mcp/clerk-mcp-server',
  },
  {
    name: 'close',
    displayName: 'Close',
    description: 'Manage leads, deals and activities in Close CRM.',
    type: 'http',
    url: 'https://mcp.close.com/mcp',
    categories: [McpCatalogCategory.SalesAndSupport],
    publisher: { name: 'Close', domain: 'close.com' },
    docsUrl: 'https://help.close.com/integrations/close-mcp-server',
  },
  {
    name: 'cloudinary',
    displayName: 'Cloudinary',
    description:
      'Upload, search, organize and transform images and videos in Cloudinary.',
    type: 'http',
    url: 'https://asset-management.mcp.cloudinary.com/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Cloudinary', domain: 'cloudinary.com' },
    docsUrl: 'https://cloudinary.com/documentation/cloudinary_llm_mcp',
  },
  {
    name: 'cookieyes',
    displayName: 'CookieYes',
    description:
      'Manage cookie consent banners and run cookie scans for GDPR and CCPA.',
    type: 'http',
    url: 'https://app.cookieyes.com/mcp',
    categories: [McpCatalogCategory.Security],
    publisher: { name: 'CookieYes', domain: 'cookieyes.com' },
    docsUrl: 'https://www.cookieyes.com/documentation/mcp-server/',
  },
  {
    name: 'culture-amp',
    displayName: 'Culture Amp',
    description: 'Read Culture Amp engagement, performance and feedback data.',
    type: 'http',
    url: 'https://mcp.cultureamp.com/mcp',
    categories: [McpCatalogCategory.Productivity],
    publisher: { name: 'Culture Amp', domain: 'cultureamp.com' },
    docsUrl:
      'https://support.cultureamp.com/en/articles/17605430-use-culture-amp-mcp-with-your-ai-assistant',
  },
  {
    name: 'cypress-cloud',
    displayName: 'Cypress Cloud',
    description: 'Read Cypress Cloud test results and accessibility reports.',
    type: 'http',
    url: 'https://mcp.cypress.io/mcp',
    categories: [McpCatalogCategory.CodeAndRepos],
    publisher: { name: 'Cypress', domain: 'cypress.io' },
    docsUrl: 'https://docs.cypress.io/cloud/integrations/cloud-mcp',
  },
  {
    name: 'devcycle',
    displayName: 'DevCycle',
    description: 'Manage DevCycle feature flags, targeting and environments.',
    type: 'http',
    url: 'https://mcp.devcycle.com/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'DevCycle', domain: 'devcycle.com' },
    docsUrl: 'https://docs.devcycle.com/cli-mcp/mcp-getting-started',
  },
  {
    name: 'digitalocean',
    displayName: 'DigitalOcean',
    description:
      'Deploy and manage DigitalOcean apps, Droplets, databases and other resources.',
    type: 'http',
    url: 'https://mcp.digitalocean.com/mcp',
    categories: [McpCatalogCategory.CloudAndDeploy],
    publisher: { name: 'DigitalOcean', domain: 'digitalocean.com' },
    docsUrl: 'https://docs.digitalocean.com/reference/mcp/configure-mcp/',
  },
  {
    name: 'egnyte',
    displayName: 'Egnyte',
    description: 'Search, read, upload and manage files in Egnyte.',
    type: 'http',
    url: 'https://mcp-server.egnyte.com/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Egnyte', domain: 'egnyte.com' },
    docsUrl:
      'https://developers.egnyte.com/integration/cfs/api-docs/remote-mcp-server',
  },
  {
    name: 'elevenlabs',
    displayName: 'ElevenLabs',
    description:
      'Generate speech, music and sound, and manage ElevenLabs voice agents.',
    type: 'http',
    url: 'https://api.us.elevenlabs.io/v1/mcp',
    categories: [McpCatalogCategory.Communication],
    publisher: { name: 'ElevenLabs', domain: 'elevenlabs.io' },
    docsUrl: 'https://elevenlabs.io/mcp',
  },
  {
    name: 'exa',
    displayName: 'Exa',
    description: 'Search the web, fetch pages and run research with Exa.',
    type: 'http',
    url: 'https://mcp.exa.ai/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Exa', domain: 'exa.ai' },
    docsUrl: 'https://exa.ai/docs/get-started/exa-mcp',
  },
  {
    name: 'fly-io',
    displayName: 'Fly.io',
    description: 'Manage Fly.io apps, Machines, volumes, secrets and Postgres.',
    type: 'http',
    url: 'https://mcp.fly.io',
    categories: [McpCatalogCategory.CloudAndDeploy],
    publisher: { name: 'Fly.io', domain: 'fly.io' },
    docsUrl: 'https://mcp.fly.io',
  },
  {
    name: 'frame-io',
    displayName: 'Frame.io',
    description: 'Search, share and review creative media in Adobe Frame.io.',
    type: 'http',
    url: 'https://mcp.frame.io/v1/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Adobe', domain: 'frame.io' },
    docsUrl: 'https://developer.frame.io/platform/v4/docs/mcp/frame-io-mcp',
  },
  {
    name: 'geckoboard',
    displayName: 'Geckoboard',
    description:
      'Query live metrics and data lists from your Geckoboard dashboards.',
    type: 'http',
    url: 'https://gateway.geckoboard.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Geckoboard', domain: 'geckoboard.com' },
    docsUrl: 'https://www.geckoboard.com/product/metrics-mcp/',
  },
  {
    name: 'gitlab',
    displayName: 'GitLab',
    description:
      'Work with GitLab projects, issues, merge requests and CI pipelines.',
    type: 'http',
    url: 'https://gitlab.com/api/v4/mcp',
    categories: [McpCatalogCategory.CodeAndRepos],
    publisher: { name: 'GitLab', domain: 'gitlab.com' },
    docsUrl: 'https://docs.gitlab.com/user/model_context_protocol/mcp_server/',
    featuredRank: 5,
  },
  {
    name: 'gocardless',
    displayName: 'GoCardless',
    description:
      'Manage GoCardless payments, mandates, subscriptions and payouts.',
    type: 'http',
    url: 'https://mcp.gocardless.com/mcp',
    categories: [McpCatalogCategory.PaymentsAndCommerce],
    publisher: { name: 'GoCardless', domain: 'gocardless.com' },
    docsUrl: 'https://docs.gocardless.com/docs/developer-resources/mcp',
  },
  {
    name: 'gtmetrix',
    displayName: 'GTmetrix',
    description:
      'Run web page speed tests and read GTmetrix performance reports.',
    type: 'http',
    url: 'https://gtmetrix.com/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'GTmetrix', domain: 'gtmetrix.com' },
    docsUrl: 'https://gtmetrix.com/blog/how-to-set-up-the-gtmetrix-mcp/',
  },
  {
    name: 'guru',
    displayName: 'Guru',
    description: 'Search and use your company knowledge in Guru.',
    type: 'http',
    url: 'https://mcp.api.getguru.com/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Guru', domain: 'getguru.com' },
    docsUrl: 'https://developer.getguru.com/docs/guru-mcp-server-overview',
  },
  {
    name: 'hive',
    displayName: 'Hive',
    description:
      'Plan and track projects, actions, approvals and time in Hive.',
    type: 'http',
    url: 'https://hive-mind.hive.com/mcp',
    categories: [McpCatalogCategory.IssuesAndProjects],
    publisher: { name: 'Hive', domain: 'hive.com' },
    docsUrl:
      'https://help.hive.com/en/articles/17757201-connect-your-own-ai-tool-to-hive-with-the-hive-mcp-server',
  },
  {
    name: 'hostinger',
    displayName: 'Hostinger',
    description: 'Manage Hostinger hosting, domains, DNS and VPS.',
    type: 'http',
    url: 'https://mcp.hostinger.com',
    categories: [McpCatalogCategory.CloudAndDeploy],
    publisher: { name: 'Hostinger', domain: 'hostinger.com' },
    docsUrl: 'https://www.hostinger.com/connector',
  },
  {
    name: 'icons8',
    displayName: 'Icons8',
    description: 'Search and download Icons8 icons and illustrations.',
    type: 'http',
    url: 'https://mcp.icons8.com/mcp/',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Icons8', domain: 'icons8.com' },
    docsUrl: 'https://icons8.com/mcp',
  },
  {
    name: 'ifttt',
    displayName: 'IFTTT',
    description: 'Run IFTTT actions and build Applets across many services.',
    type: 'http',
    url: 'https://ifttt.com/mcp',
    categories: [McpCatalogCategory.Productivity],
    publisher: { name: 'IFTTT', domain: 'ifttt.com' },
    docsUrl: 'https://ifttt.ai/mcp',
  },
  {
    name: 'imagekit',
    displayName: 'ImageKit',
    description: 'Search, upload, tag and share media in the ImageKit library.',
    type: 'http',
    url: 'https://imagekit.io/mcp/dam',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'ImageKit', domain: 'imagekit.io' },
    docsUrl: 'https://imagekit.io/docs/build-with-ai',
  },
  {
    name: 'infobip',
    displayName: 'Infobip',
    description: 'Send SMS and other messages through Infobip.',
    type: 'http',
    url: 'https://mcp.infobip.com/sms',
    note: 'This is the Infobip SMS server. Infobip runs separate servers for its other channels; add those manually.',
    categories: [McpCatalogCategory.Communication],
    publisher: { name: 'Infobip', domain: 'infobip.com' },
    docsUrl: 'https://www.infobip.com/docs/mcp',
  },
  {
    name: 'instatus',
    displayName: 'Instatus',
    description:
      'Manage Instatus status pages, incidents, monitors and maintenance.',
    type: 'http',
    url: 'https://mcp.instatus.com/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Instatus', domain: 'instatus.com' },
    docsUrl: 'https://instatus.com/help/mcp',
  },
  {
    name: 'jitsu',
    displayName: 'Jitsu',
    description:
      'Manage Jitsu data pipelines, destinations, streams and functions.',
    type: 'http',
    url: 'https://use.jitsu.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Jitsu', domain: 'jitsu.com' },
    docsUrl: 'https://jitsu.com/docs/mcp',
  },
  {
    name: 'jotform',
    displayName: 'Jotform',
    description: 'Create forms and read form submissions in Jotform.',
    type: 'http',
    url: 'https://mcp.jotform.com/',
    categories: [McpCatalogCategory.Productivity],
    publisher: { name: 'Jotform', domain: 'jotform.com' },
    docsUrl: 'https://www.jotform.com/developers/mcp/',
  },
  {
    name: 'jumpcloud',
    displayName: 'JumpCloud',
    description: 'Manage JumpCloud users, devices, groups and access.',
    type: 'http',
    url: 'https://mcp.jumpcloud.com/v1',
    categories: [McpCatalogCategory.Security],
    publisher: { name: 'JumpCloud', domain: 'jumpcloud.com' },
    docsUrl: 'https://jumpcloud.com/support/get-started-jumpcloud-mcp-server',
  },
  {
    name: 'leadfeeder',
    displayName: 'Leadfeeder',
    description:
      'See which companies visit your website and read their contact data.',
    type: 'http',
    url: 'https://mcp.leadfeeder.com/mcp',
    categories: [McpCatalogCategory.SalesAndSupport],
    publisher: { name: 'Leadfeeder', domain: 'leadfeeder.com' },
    docsUrl: 'https://www.leadfeeder.com/features/mcp-server/',
  },
  {
    name: 'logo-dev',
    displayName: 'Logo.dev',
    description: 'Find company logos and brand data with Logo.dev.',
    type: 'http',
    url: 'https://mcp.logo.dev/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Logo.dev', domain: 'logo.dev' },
    docsUrl: 'https://www.logo.dev/docs/mcp/introduction',
  },
  {
    name: 'lottiefiles-creator',
    displayName: 'LottieFiles Creator',
    description: 'Build animations and export them as Lottie, MP4 or WebM.',
    type: 'http',
    url: 'https://creator.mcp.lottiefiles.com/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'LottieFiles', domain: 'lottiefiles.com' },
    docsUrl: 'https://docs.lottiefiles.com/en/creator-mcp',
  },
  {
    name: 'lucid',
    displayName: 'Lucid',
    description: 'Create, search and edit Lucid diagrams and documents.',
    type: 'http',
    url: 'https://mcp.lucid.app/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Lucid', domain: 'lucid.app' },
    docsUrl:
      'https://help.lucid.co/hc/en-us/articles/42578801807508-Integrate-Lucid-with-AI-tools-using-the-Lucid-MCP-server',
  },
  {
    name: 'make',
    displayName: 'Make',
    description: 'Build, run and debug Make automation scenarios.',
    type: 'http',
    url: 'https://mcp.make.com/v2',
    categories: [McpCatalogCategory.Productivity],
    publisher: { name: 'Make', domain: 'make.com' },
    docsUrl: 'https://developers.make.com/mcp-server/make-cloud-mcp-server',
  },
  {
    name: 'mapbox',
    displayName: 'Mapbox',
    description:
      'Geocode, search places, and get directions and isochrones with Mapbox.',
    type: 'http',
    url: 'https://mcp.mapbox.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Mapbox', domain: 'mapbox.com' },
    docsUrl: 'https://docs.mapbox.com/location-ai/mcp-servers/mcp-server/',
  },
  {
    name: 'mintlify',
    displayName: 'Mintlify',
    description: 'Edit, publish and manage Mintlify docs sites.',
    type: 'http',
    url: 'https://mcp.mintlify.com',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Mintlify', domain: 'mintlify.com' },
    docsUrl: 'https://www.mintlify.com/docs/ai/mintlify-mcp',
  },
  {
    name: 'miro',
    displayName: 'Miro',
    description: 'Read and create Miro boards, diagrams, docs and tables.',
    type: 'http',
    url: 'https://mcp.miro.com/',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Miro', domain: 'miro.com' },
    docsUrl: 'https://developers.miro.com/docs/miro-mcp',
  },
  {
    name: 'mobbin',
    displayName: 'Mobbin',
    description: 'Search real app and web UI design references in Mobbin.',
    type: 'http',
    url: 'https://api.mobbin.com/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Mobbin', domain: 'mobbin.com' },
    docsUrl: 'https://docs.mobbin.com/mcp/introduction',
  },
  {
    name: 'mux',
    displayName: 'Mux',
    description: 'Manage Mux video assets, live streams and playback data.',
    type: 'http',
    url: 'https://mcp.mux.com',
    categories: [McpCatalogCategory.CloudAndDeploy],
    publisher: { name: 'Mux', domain: 'mux.com' },
    docsUrl: 'https://www.mux.com/docs/integrations/mcp-server',
  },
  {
    name: 'nestjs-observe',
    displayName: 'NestJS Observe',
    description: 'Read traces, errors and alerts for NestJS apps.',
    type: 'http',
    url: 'https://observe-api.nestjs.com/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'NestJS', domain: 'nestjs.com' },
    docsUrl: 'https://www.observe.nestjs.com/documentation/mcp',
  },
  {
    name: 'nvidia-cuda-docs',
    displayName: 'NVIDIA CUDA Docs',
    description: 'Search NVIDIA CUDA documentation and code samples.',
    type: 'http',
    url: 'https://api.copilot.nsight.ngc.nvidia.com/mcp/cuda-docs',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'NVIDIA', domain: 'nvidia.com' },
    docsUrl: 'https://developer.nvidia.com/nsight-ai',
  },
  {
    name: 'openalex',
    displayName: 'OpenAlex',
    description: 'Search research papers, citations and authors in OpenAlex.',
    type: 'http',
    url: 'https://mcp.openalex.org/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'OpenAlex', domain: 'openalex.org' },
    docsUrl: 'https://help.openalex.org/access/connector/',
  },
  {
    name: 'paddle',
    displayName: 'Paddle',
    description:
      'Manage Paddle Billing prices, subscriptions, payments and reports.',
    type: 'http',
    url: 'https://mcp.paddle.com/mcp',
    categories: [McpCatalogCategory.PaymentsAndCommerce],
    publisher: { name: 'Paddle', domain: 'paddle.com' },
    docsUrl: 'https://developer.paddle.com/sdks/ai/paddle-mcp/',
  },
  {
    name: 'pandadoc',
    displayName: 'PandaDoc',
    description: 'Create, send and track PandaDoc documents and e-signatures.',
    type: 'http',
    url: 'https://mcp.pandadoc.com/v1/mcp',
    categories: [McpCatalogCategory.SalesAndSupport],
    publisher: { name: 'PandaDoc', domain: 'pandadoc.com' },
    docsUrl: 'https://developers.pandadoc.com/docs/getting-started-with-mcp',
  },
  {
    name: 'parallel-search',
    displayName: 'Parallel Search',
    description: 'Search the web for AI agents with Parallel.',
    type: 'http',
    url: 'https://search-mcp.parallel.ai/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Parallel Web Systems', domain: 'parallel.ai' },
    docsUrl: 'https://docs.parallel.ai/integrations/mcp/quickstart',
  },
  {
    name: 'parse-ly',
    displayName: 'Parse.ly',
    description:
      'Query Parse.ly content analytics: top posts, referrers, campaigns and trends.',
    type: 'http',
    url: 'https://dash.parsely.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Parse.ly', domain: 'parsely.com' },
    docsUrl: 'https://docs.parse.ly/mcp-server/',
  },
  {
    name: 'porkbun',
    displayName: 'Porkbun',
    description: 'Manage Porkbun domains, DNS records and SSL certificates.',
    type: 'http',
    url: 'https://mcp.porkbun.com/mcp',
    categories: [McpCatalogCategory.CloudAndDeploy],
    publisher: { name: 'Porkbun', domain: 'porkbun.com' },
    docsUrl: 'https://porkbun.com/mcp',
  },
  {
    name: 'posthog',
    displayName: 'PostHog',
    description:
      'Query product analytics, feature flags, experiments and errors in PostHog.',
    type: 'http',
    url: 'https://mcp.posthog.com/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'PostHog', domain: 'posthog.com' },
    docsUrl: 'https://posthog.com/docs/model-context-protocol',
    featuredRank: 10,
  },
  {
    name: 'postman',
    displayName: 'Postman',
    description:
      'Work with Postman collections, APIs, environments and monitors.',
    type: 'http',
    url: 'https://mcp.postman.com/mcp',
    categories: [McpCatalogCategory.CodeAndRepos],
    publisher: { name: 'Postman', domain: 'postman.com' },
    docsUrl: 'https://www.postman.com/product/mcp-server/',
  },
  {
    name: 'product-hunt',
    displayName: 'Product Hunt',
    description:
      'Find products and tools, and manage your launches on Product Hunt.',
    type: 'http',
    url: 'https://mcp.producthunt.com/mcp',
    categories: [McpCatalogCategory.Productivity],
    publisher: { name: 'Product Hunt', domain: 'producthunt.com' },
    docsUrl: 'https://www.producthunt.com/mcp/install',
  },
  {
    name: 'productboard',
    displayName: 'Productboard',
    description:
      'Analyze customer feedback and manage the roadmap in Productboard.',
    type: 'http',
    url: 'https://mcp.productboard.com',
    categories: [McpCatalogCategory.IssuesAndProjects],
    publisher: { name: 'Productboard', domain: 'productboard.com' },
    docsUrl: 'https://developer.productboard.com/reference/mcp-server',
  },
  {
    name: 'pydantic-logfire',
    displayName: 'Pydantic Logfire',
    description:
      'Query Logfire traces and metrics with SQL, and manage alerts and dashboards.',
    type: 'http',
    url: 'https://logfire-us.pydantic.dev/mcp',
    note: 'For the Logfire EU region, add https://logfire-eu.pydantic.dev/mcp manually instead.',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Pydantic', domain: 'pydantic.dev' },
    docsUrl: 'https://pydantic.dev/docs/logfire/guides/mcp-server/',
  },
  {
    name: 'railway-remote',
    displayName: 'Railway (Remote)',
    description: 'Deploy and debug Railway projects, services and deployments.',
    type: 'http',
    url: 'https://mcp.railway.com/',
    categories: [McpCatalogCategory.CloudAndDeploy],
    publisher: { name: 'Railway', domain: 'railway.com' },
    docsUrl: 'https://docs.railway.com/ai/mcp-server',
  },
  {
    name: 'redpanda-docs',
    displayName: 'Redpanda Docs',
    description: 'Search Redpanda documentation and API references.',
    type: 'http',
    url: 'https://docs.redpanda.com/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Redpanda', domain: 'redpanda.com' },
    docsUrl: 'https://docs.redpanda.com/home/how-to-use-these-docs/',
  },
  {
    name: 'resend',
    displayName: 'Resend',
    description:
      'Send email and manage contacts, domains, templates and webhooks in Resend.',
    type: 'http',
    url: 'https://mcp.resend.com/mcp',
    categories: [McpCatalogCategory.Communication],
    publisher: { name: 'Resend', domain: 'resend.com' },
    docsUrl: 'https://resend.com/docs/mcp-server',
  },
  {
    name: 'roboflow',
    displayName: 'Roboflow',
    description:
      'Manage computer vision datasets, labels, workflows and inference in Roboflow.',
    type: 'http',
    url: 'https://mcp.roboflow.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Roboflow', domain: 'roboflow.com' },
    docsUrl: 'https://docs.roboflow.com/agents/mcp-server',
  },
  {
    name: 'runway',
    displayName: 'Runway',
    description: 'Generate and edit video, images and audio with Runway.',
    type: 'http',
    url: 'https://mcp.runwayml.com/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Runway', domain: 'runwayml.com' },
    docsUrl: 'https://runway.com/mcp',
  },
  {
    name: 'scite',
    displayName: 'Scite',
    description: 'Search scientific papers and see how each one is cited.',
    type: 'http',
    url: 'https://api.scite.ai/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Scite', domain: 'scite.ai' },
    docsUrl: 'https://scite.ai/mcp',
  },
  {
    name: 'singular',
    displayName: 'Singular',
    description: 'Read marketing campaign results and analytics from Singular.',
    type: 'http',
    url: 'https://mcp.singular.net/mcp-server/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Singular', domain: 'singular.net' },
    docsUrl:
      'https://support.singular.net/hc/en-us/articles/37923459892507-Singular-MCP',
  },
  {
    name: 'sisense',
    displayName: 'Sisense',
    description: 'Query Sisense data and build charts and dashboards.',
    type: 'http',
    url: 'https://mcp.sisense.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Sisense', domain: 'sisense.com' },
    docsUrl: 'https://docs.sisense.com/main/SisenseLinux/mcp-server.htm',
  },
  {
    name: 'smartling',
    displayName: 'Smartling',
    description: 'Manage translation projects, strings and jobs in Smartling.',
    type: 'http',
    url: 'https://mcp.smartling.com/mcp',
    categories: [McpCatalogCategory.Productivity],
    publisher: { name: 'Smartling', domain: 'smartling.com' },
    docsUrl:
      'https://help.smartling.com/en-us/articles/16965748-smartling-mcp-server-connect-your-ai-chat-tools-to-smartling',
  },
  {
    name: 'spline',
    displayName: 'Spline',
    description: 'Build and edit Spline 3D scenes.',
    type: 'http',
    url: 'https://mcp.spline.design/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Spline', domain: 'spline.design' },
    docsUrl: 'https://docs.spline.design/generate/spline-mcp-server',
  },
  {
    name: 'statsig',
    displayName: 'Statsig',
    description: 'Manage Statsig feature gates, experiments and analytics.',
    type: 'http',
    url: 'https://api.statsig.com/v1/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Statsig', domain: 'statsig.com' },
    docsUrl: 'https://docs.statsig.com/integrations/mcp/manual-setup',
  },
  {
    name: 'supermetrics',
    displayName: 'Supermetrics',
    description:
      'Query marketing data from ad and analytics platforms through Supermetrics.',
    type: 'http',
    url: 'https://mcp.supermetrics.com/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Supermetrics', domain: 'supermetrics.com' },
    docsUrl: 'https://docs.supermetrics.com/docs/supermetrics-mcp-server',
  },
  {
    name: 'suprsend',
    displayName: 'SuprSend',
    description: 'Manage SuprSend notification workflows, templates and users.',
    type: 'http',
    url: 'https://mcp.suprsend.com/mcp',
    categories: [McpCatalogCategory.Communication],
    publisher: { name: 'SuprSend', domain: 'suprsend.com' },
    docsUrl: 'https://docs.suprsend.com/reference/mcp-overview',
  },
  {
    name: 'swagger',
    displayName: 'Swagger',
    description: 'Design, document and test APIs in SmartBear Swagger.',
    type: 'http',
    url: 'https://swagger.mcp.smartbear.com/mcp',
    categories: [McpCatalogCategory.CodeAndRepos],
    publisher: { name: 'SmartBear', domain: 'smartbear.com' },
    docsUrl:
      'https://support.smartbear.com/swagger/docs/studio/ai-features-in-studio/swagger-mcp-server/',
  },
  {
    name: 'talkjs',
    displayName: 'TalkJS',
    description: 'Configure and manage TalkJS chat in your app.',
    type: 'http',
    url: 'https://mcp.talkjs.com/mcp',
    categories: [McpCatalogCategory.Communication],
    publisher: { name: 'TalkJS', domain: 'talkjs.com' },
    docsUrl: 'https://talkjs.com/resources/talkjs-mcp-server/',
  },
  {
    name: 'tigris',
    displayName: 'Tigris',
    description: 'Manage Tigris storage buckets and objects.',
    type: 'http',
    url: 'https://mcp.storage.dev/mcp',
    categories: [McpCatalogCategory.CloudAndDeploy],
    publisher: { name: 'Tigris', domain: 'storage.dev' },
    docsUrl: 'https://www.tigrisdata.com/docs/mcp/',
  },
  {
    name: 'todoist',
    displayName: 'Todoist',
    description: 'Manage tasks and projects in Todoist.',
    type: 'http',
    url: 'https://ai.todoist.net/mcp',
    categories: [McpCatalogCategory.IssuesAndProjects],
    publisher: { name: 'Todoist', domain: 'todoist.net' },
    docsUrl:
      'https://www.todoist.com/help/todoist/todoist-and-ai/connect-todoist-to-an-ai-assistant-xMSzFfHng',
  },
  {
    name: 'uptimerobot',
    displayName: 'UptimeRobot',
    description:
      'Create uptime monitors, triage incidents and read uptime stats.',
    type: 'http',
    url: 'https://mcp.uptimerobot.com/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'UptimeRobot', domain: 'uptimerobot.com' },
    docsUrl:
      'https://help.uptimerobot.com/en/articles/12928342-uptimerobot-mcp-integration-guide',
  },
  {
    name: 'userpilot',
    displayName: 'Userpilot',
    description:
      'Read product analytics, user insights, surveys and NPS from Userpilot.',
    type: 'http',
    url: 'https://mcp.userpilot.io/mcp',
    categories: [McpCatalogCategory.Observability],
    publisher: { name: 'Userpilot', domain: 'userpilot.io' },
    docsUrl: 'https://docs.userpilot.com/ai/userpilot-mcp-server',
  },
  {
    name: 'visa-developer',
    displayName: 'Visa Developer',
    description:
      'Search Visa Developer docs and get OpenAPI specs for Visa APIs.',
    type: 'http',
    url: 'https://developer.visa.com/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Visa', domain: 'visa.com' },
    docsUrl: 'https://developer.visa.com/resources/mcp-get-started',
  },
  {
    name: 'webflow',
    displayName: 'Webflow',
    description: 'Design and manage Webflow sites, pages and CMS content.',
    type: 'http',
    url: 'https://mcp.webflow.com/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Webflow', domain: 'webflow.com' },
    docsUrl: 'https://developers.webflow.com/mcp/reference/getting-started',
  },
  {
    name: 'whimsical',
    displayName: 'Whimsical',
    description:
      'Create and edit Whimsical flowcharts, mind maps, wireframes and docs.',
    type: 'http',
    url: 'https://mcp.whimsical.com/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Whimsical', domain: 'whimsical.com' },
    docsUrl: 'https://whimsical.com/mcp',
  },
  {
    name: 'windsor-ai',
    displayName: 'Windsor.ai',
    description:
      'Query marketing and sales data from many platforms through Windsor.ai.',
    type: 'http',
    url: 'https://mcp.windsor.ai/',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Windsor.ai', domain: 'windsor.ai' },
    docsUrl: 'https://windsor.ai/documentation/mcp/any-ai-client/',
  },
  {
    name: 'workos',
    displayName: 'WorkOS',
    description:
      'Manage WorkOS organizations, users, SSO, Directory Sync and AuthKit.',
    type: 'http',
    url: 'https://mcp.workos.com/mcp',
    categories: [McpCatalogCategory.Security],
    publisher: { name: 'WorkOS', domain: 'workos.com' },
    docsUrl: 'https://workos.com/docs/mcp',
  },
  {
    name: 'zapier',
    displayName: 'Zapier',
    description:
      'Run Zapier actions and build automations across thousands of apps.',
    type: 'http',
    url: 'https://mcp.zapier.com/api/v1/connect',
    categories: [McpCatalogCategory.Productivity],
    publisher: { name: 'Zapier', domain: 'zapier.com' },
    docsUrl: 'https://docs.zapier.com/mcp/home',
    featuredRank: 12,
  },
  {
    name: 'zyte',
    displayName: 'Zyte',
    description:
      'Fetch web pages, extract data and manage Scrapy Cloud jobs with Zyte.',
    type: 'http',
    url: 'https://mcp.zyte.com/v1/mcp',
    categories: [McpCatalogCategory.DataAndDatabases],
    publisher: { name: 'Zyte', domain: 'zyte.com' },
    docsUrl: 'https://docs.zyte.com/zyte-web-data/mcp.html',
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
  enableDroidShield: false,
  anthropicConversationCacheMode: AnthropicConversationCacheMode.FiveMinutes,
  todoDisplayMode: TodoDisplayMode.Pinned,
  toolResultDisplay: ToolResultDisplay.Expanded,
  outputStyle: OutputStyle.Default,
  showThinkingInMainView: true,
  inlineImages: true,
  tuiDisplay: TuiDisplay.Scrollback,
  streamAssistantResponses: true,
  keepSystemAwakeDuringMissions: true,
  ideAutoConnect: false,
  theme: BuiltInThemeName.Auto,
  overrideTerminalColors: false,
  subagentSounds: SubagentSoundMode.Off,
};
