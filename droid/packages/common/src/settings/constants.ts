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
  },
  {
    name: 'notion',
    displayName: 'Notion',
    description:
      'All-in-one workspace for notes, docs, and project management.',
    type: 'http',
    url: 'https://mcp.notion.com/mcp',
    categories: [McpCatalogCategory.DocsAndKnowledge],
    publisher: { name: 'Notion', domain: 'notion.com' },
    docsUrl: 'https://developers.notion.com/guides/mcp/get-started-with-mcp',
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
    description:
      'Project management and collaboration tools including Jira and Confluence.',
    type: 'http',
    url: 'https://mcp.atlassian.com/v1/mcp',
    categories: [
      McpCatalogCategory.IssuesAndProjects,
      McpCatalogCategory.DocsAndKnowledge,
    ],
    publisher: { name: 'Atlassian', domain: 'atlassian.com' },
    docsUrl:
      'https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/',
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
    description: 'Payment APIs.',
    type: 'http',
    url: 'https://mcp.paypal.com/mcp',
    categories: [McpCatalogCategory.PaymentsAndCommerce],
    publisher: { name: 'PayPal', domain: 'paypal.com' },
    docsUrl: 'https://developer.paypal.com/ai-tools/mcp-server',
  },
  {
    name: 'stripe',
    displayName: 'Stripe',
    description: 'Payment processing APIs.',
    type: 'http',
    url: 'https://mcp.stripe.com',
    categories: [McpCatalogCategory.PaymentsAndCommerce],
    publisher: { name: 'Stripe', domain: 'stripe.com' },
    docsUrl: 'https://docs.stripe.com/mcp',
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
    description: 'Design and collaboration platform for teams.',
    type: 'http',
    url: 'https://mcp.figma.com/mcp',
    categories: [McpCatalogCategory.Design],
    publisher: { name: 'Figma', domain: 'figma.com' },
    docsUrl:
      'https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/',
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
  },
  {
    name: 'amplitude',
    displayName: 'Amplitude',
    description:
      'Behavior analytics and experimentation platform for product data insights.',
    type: 'http',
    url: 'https://mcp.amplitude.com/mcp',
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
    description: 'Search Microsoft docs.',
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
