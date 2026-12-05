import { z } from 'zod';

import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';

import { DecisionModelId } from '../api/decision-models/enums';
import { SUB_ORGANIZATION_MAX_COUNT } from '../api/organization/sub-organizations/constants';
import { ORG_KEY_ROLE_FLAGS } from '../factoryApiKeys/constants';
import { IntegrationType } from '../integrations/enums';
import { ManagedSettingsSchema } from '../settings/schema';
import { FactoryRegion } from '../shared/enums';
import { AmbientMode, AmbientSurface } from './enums';
import {
  FreeComputePolicySchema,
  OpenAiPspTermsConfigSchema,
  ProviderRoutingOrderingSchema,
} from './schema';

import type { FactoryExperiment, FactoryFeatureFlag } from './types';

export const FEATURE_FLAG_ENABLED_EXPLANATION =
  'Determines whether the feature flag is enabled for your user. When not overriden, this value is determined by statsig.';
/** Confidential hosted-writer configuration; never expose raw definitions. */
export const MODEL_REGISTRY_EXTENSIONS = 'model_registry_extensions';
export const FEATURE_FLAG_OVERRIDE_EXPLANATION =
  'Determines whether to override the feature flag value returned by statsig. This will only affect your user on this browser/device combo.';

const FACTORY_FEATURE_FLAG_DEFINITIONS = {
  OrganizationBrainHome: {
    displayName: 'Organization Brain Home',
    statsigName: 'organization_brain_home',
    defaultValue: false,
  },
  E2bBuildProxy: {
    displayName: 'Managed E2B Build Egress Proxy',
    statsigName: 'e2b_build_proxy',
    defaultValue: false,
  },
  E2bEgressProxy: {
    displayName: 'Managed E2B Egress Proxy',
    statsigName: 'e2b_egress_proxy',
    defaultValue: false,
  },
  // Organization policy for S3-backed Computer transfers. Missing policy fails closed.
  ComputerFileTransfer: {
    displayName: 'Computer File Transfer',
    statsigName: 'computer_file_transfer',
    defaultValue: false,
  },
  ComplianceSessionExport: ORG_KEY_ROLE_FLAGS.ComplianceExport,
  SessionMetadataApiKeys: ORG_KEY_ROLE_FLAGS.SessionMetadata,
  // One gate for every MCP Cloud feature. Targeted by organization only:
  // Global evaluates it for `/api/internal/prem/me` and sends it to Prem as
  // `orgMcpServersEnabled`, `mcpOAuthVaultEnabled` and
  // `userMcpServersEnabled` in the managed settings context. While it is
  // off, the organization MCP server editor is hidden, members receive no
  // organization servers, the vault and user servers (cloud) routes answer
  // 404, so the CLI uses local sign-in, and the catalog route answers 404, so
  // clients use the catalog compiled into them. While Global cannot read it,
  // the vault and user servers routes answer 503 instead, so clients keep
  // their last answer. Turning it off does not delete stored servers,
  // entries or grants.
  McpCloud: {
    displayName: 'MCP Cloud',
    statsigName: 'mcp_cloud',
    defaultValue: false,
  },
  /**
   * @deprecated New code reads `McpCloud`. Older desktop and web builds read
   * this gate for the organization MCP server editor and delivery, so
   * `/api/feature-flags` keeps serving it with its own Statsig targeting
   * until those builds age out.
   */
  OrgMcpServers: {
    displayName: 'Organization MCP Servers',
    statsigName: 'mcp_org_servers',
    defaultValue: false,
  },
  AgentHubApiKeys: ORG_KEY_ROLE_FLAGS.AgentHub,
  AgentHubApproveApiKeys: ORG_KEY_ROLE_FLAGS.AgentHubApprove,
  /**
   * @deprecated New code reads `McpCloud`. Older desktop and web builds read
   * this gate for MCP OAuth vault sign-in, so `/api/feature-flags` keeps
   * serving it with its own Statsig targeting until those builds age out.
   */
  McpOAuthVault: {
    displayName: 'MCP OAuth Vault',
    statsigName: 'mcp_oauth_vault',
    defaultValue: false,
  },
  UnifiedModelFallbacks: {
    displayName: 'Custom Model Launch Refusal',
    statsigName: 'unified_model_fallbacks',
    defaultValue: false,
  },
  AnthropicLinkedBilling: {
    displayName: 'Anthropic Linked Billing',
    statsigName: 'anthropic_linked_billing',
    defaultValue: false,
  },
  // Refuses a self-serve org a card another org already uses. While off, the
  // backend still logs each card it would refuse.
  BlockSharedSelfServeCards: {
    displayName: 'Block Shared Self-Serve Cards',
    statsigName: 'block_shared_self_serve_cards',
    defaultValue: false,
  },
  ClaudeFable52: {
    displayName: 'Fable 5.2',
    statsigName: 'claude_fable_5_2',
    defaultValue: false,
  },
  EnterpriseServiceAccountSeatMetering: {
    displayName: 'Enterprise Service Account Seat Metering',
    statsigName: 'enterprise_service_account_seat_metering',
    defaultValue: false,
  },
  // Admits an org's WorkOS seat sync on a contract seat price; plan-price
  // subscriptions sync regardless. The sync only raises the billed quantity,
  // so turning this off stops increases but does not lower a written count.
  EnterpriseContractSeatSync: {
    displayName: 'Enterprise Contract Seat Sync',
    statsigName: 'enterprise_contract_seat_sync',
    defaultValue: false,
  },
  RepositoryCheckoutCollisionHandling: {
    displayName: 'Repository Checkout Collision Handling',
    statsigName: 'repository_checkout_collision_handling',
    defaultValue: false,
  },
  DaemonCgroupIsolation: {
    displayName: 'Managed Computer Tools Isolation',
    statsigName: 'daemon_cgroup_isolation',
    defaultValue: false,
  },
  EncryptedRelayTransport: {
    displayName: 'Encrypted Relay Transport',
    statsigName: 'encrypted_relay_transport',
    defaultValue: false,
  },
  // UNSUPPORTED: gates a user's compute override for delegations from
  // standard channels (not DMs). On only for a few Factory engineers; not a
  // customer feature.
  PersonalDelegationExecutionTemplates: {
    displayName: 'Personal Delegation Execution Templates',
    statsigName: 'personal_delegation_execution_templates',
    defaultValue: false,
  },
  BitbucketIntegration: {
    displayName: 'Bitbucket Integration',
    statsigName: 'bitbucket_integration',
    defaultValue: false,
  },
  AzureDevOpsIntegration: {
    displayName: 'Azure DevOps Integration',
    statsigName: 'azure_devops_integration',
    defaultValue: false,
  },
  ServiceAccountGithubToken: {
    displayName: 'Service Account GitHub Token',
    statsigName: 'service_account_github_token',
    defaultValue: false,
  },
  /**
   * Lists each attached GitHub App installation in the GitHub dialog, and lets
   * Managers remove one or restrict which GitHub accounts may attach new ones.
   * Customer-hosted Prem has no Statsig and follows `defaultValue`.
   */
  GithubInstallationsManagement: {
    displayName: 'GitHub Installations Management',
    statsigName: 'github_installations_management',
    defaultValue: false,
  },
  DisableV0IpAllowlist: {
    displayName: 'Disable Org IP Allowlist on v0 API Routes',
    statsigName: 'disable_v0_ip_allowlist',
    defaultValue: false,
  },
  DroidShield20: {
    displayName: 'Droid Shield 2.0',
    statsigName: 'droid_shield_2.0',
    defaultValue: false,
  },
  SharedProcessAgents: {
    displayName: 'Shared-Process Agents',
    statsigName: 'shared_process_agents',
    defaultValue: false,
  },
  DesktopAutoSSHConfig: {
    displayName: 'Desktop Auto SSH Config',
    statsigName: 'desktop_auto_ssh_config',
    defaultValue: false,
  },
  DesktopMenuBar: {
    displayName: 'Desktop Menu Bar',
    statsigName: 'desktop_menu_bar',
    defaultValue: false,
  },
  AdvancedAnalytics: {
    displayName: 'Advanced Analytics',
    statsigName: 'advanced_analytics',
    defaultValue: false,
  },
  // Private Preview allowlist for the Analytics API exports built on session
  // attribution: GET /api/v1/analytics/sessions (the list route only; its
  // /projects, /intents, /spend and /me siblings serve the product UI and do
  // not check this gate), GET /api/v1/analytics/prs,
  // GET /api/v1/analytics/projects and GET /api/v1/analytics/tickets. Off →
  // API-key callers of these routes answer 403 "The Analytics API is not
  // enabled for this organization.". The product UI (access tokens) skips this
  // allowlist and is admitted on the customer's Advanced Analytics consent. API
  // keys need that consent too, except on /sessions, which exports existing
  // billing data without opting into classification and nulls its Local
  // Signals fields (intent, issues, PRs) unless the org has consent.
  // Independent of the AdvancedAnalytics product flag.
  AdvancedAnalyticsApi: {
    displayName: 'Advanced Analytics API',
    statsigName: 'advanced_analytics_api',
    defaultValue: false,
  },
  // Pilot API-key access to GET /api/v1/analytics/tool-usage/users and
  // GET /api/v1/analytics/tool-usage/users/items, which otherwise serve only the
  // product UI. Off → API keys get the product-only 404 body (service-account
  // keys included), so the routes stay hidden from every org not allowlisted
  // in Statsig. Access tokens never check this gate. Not part of the public
  // Analytics API.
  ToolUsageAnalyticsApi: {
    displayName: 'Tool Usage Analytics API',
    statsigName: 'tool_usage_analytics_api',
    defaultValue: false,
  },
  SignalsAsync: {
    displayName: 'Signals Async',
    statsigName: 'signals_async',
    defaultValue: false,
  },
  // Agent Effectiveness historical-backfill banner. On by default; a per-org
  // fail rule hides it for orgs whose sweep never settles.
  AgentEffectivenessBackfillBanner: {
    displayName: 'Agent Effectiveness Backfill Banner',
    statsigName: 'aef_backfill_banner',
    defaultValue: true,
  },
  SignalsAsyncReclassification: {
    displayName: 'Signals Async Reclassification',
    statsigName: 'signals_async_reclassification',
    defaultValue: false,
  },
  SignalsAsyncPaidBilling: {
    displayName: 'Signals Async Paid Billing',
    statsigName: 'signals_async_paid_billing',
    defaultValue: false,
  },
  LocalSignalsInferenceEnabled: {
    displayName: 'Local Signals Inference Enabled',
    statsigName: 'local_signals_inference_enabled',
    defaultValue: false,
  },
  SignalsSpendCapDisabled: {
    displayName: 'Signals Spend Cap Disabled',
    statsigName: 'signals_spend_cap_disabled',
    defaultValue: false,
  },
  // Kill switch: on sends coalesced cloud sync writes over the
  // single-operation session routes instead of the session batch route.
  CloudSyncBatchTransportDisabled: {
    displayName: 'Cloud Sync Batch Transport Disabled',
    statsigName: 'cloud_sync_batch_transport_disabled',
    defaultValue: false,
  },
  // One-release kill switch: on lets Script programs run without the contract
  // preflight. Inverse so a missing or unreachable gate keeps the check on.
  ScriptContractPreflightDisabled: {
    displayName: 'Script Contract Preflight Disabled',
    statsigName: 'script_contract_preflight_disabled',
    defaultValue: false,
  },
  // Opt-in: on makes the CLI check the metadata `issuer` and the RFC 9207
  // `iss` parameter of MCP OAuth authorization responses. Missing or off
  // keeps the behavior from before the check, because web and desktop
  // builds that do not forward the redirect's `iss` are still out.
  McpOAuthIssValidationEnabled: {
    displayName: 'MCP OAuth Iss Validation Enabled',
    statsigName: 'mcp_oauth_iss_validation_enabled',
    defaultValue: false,
  },
  // Opt-in rollout gate for ACP v2 protocol negotiation. Read once at ACP
  // daemon startup before building the protocol router; off or missing serves
  // v1 only and downgrades v2 initialize requests to v1.
  AcpV2: {
    displayName: 'ACP v2',
    statsigName: 'acp_v2',
    defaultValue: false,
  },
  LocalSignalsIssueTrackerContext: {
    displayName: 'Local Signals Issue Tracker Context',
    statsigName: 'local_signals_issue_tracker_context',
    defaultValue: false,
  },
  // Independent client-side rollout gates keep secondary classifier spend off
  // by default without disabling intent-completeness for Effectiveness.
  LocalSignalsFriction: {
    displayName: 'Local Signals Friction',
    statsigName: 'local_signals_friction',
    defaultValue: false,
  },
  LocalSignalsExpertise: {
    displayName: 'Local Signals Expertise',
    statsigName: 'local_signals_expertise',
    defaultValue: false,
  },
  // Per-organization cutover of the live Local Signals writer from Firestore
  // to Prem; off keeps the direct Firestore write.
  LocalSignalsPremWrite: {
    displayName: 'Local Signals Prem Write',
    statsigName: 'local_signals_prem_write',
    defaultValue: false,
  },
  // Per-organization cutover of the live client's Local Signals coverage read
  // to Prem, turned on only after the organization's historical import; off
  // keeps the read on Global's Firestore copy. Never effective without the
  // write gate.
  LocalSignalsPremRead: {
    displayName: 'Local Signals Prem Read',
    statsigName: 'local_signals_prem_read',
    defaultValue: false,
  },
  // Per-organization host of the Signals Async workflow: on, together with
  // `local_signals_prem_read`, places the loop on the org's Factory-hosted
  // Prem and hands Global's loop off; off keeps it on Global.
  SignalsAsyncPremHost: {
    displayName: 'Signals Async Prem Host',
    statsigName: 'signals_async_prem_host',
    defaultValue: false,
  },
  BugAttributionAnalytics: {
    displayName: 'Bug Attribution Analytics',
    statsigName: 'bug_attribution_analytics',
    defaultValue: false,
  },
  LinkWork: {
    displayName: 'Link Work',
    statsigName: 'link_work',
    defaultValue: false,
  },
  PersonalSessionUsage: {
    displayName: 'Personal Session Usage',
    statsigName: 'personal_session_usage',
    defaultValue: false,
  },
  ProductivityAnalytics: {
    displayName: 'Productivity Analytics',
    statsigName: 'productivity_analytics',
    defaultValue: false,
  },
  EnterpriseConsumption: {
    displayName: 'Enterprise Consumption',
    statsigName: 'enterprise_consumption',
    defaultValue: false,
  },
  ProductExperience: {
    displayName: 'Product Experience',
    statsigName: 'product_experience',
    defaultValue: false,
  },
  RouterTransparencyAnalytics: {
    displayName: 'Router Transparency Analytics',
    statsigName: 'router_transparency_analytics',
    defaultValue: false,
  },
  AutoProviderRouting: {
    displayName: 'Auto Provider Routing',
    statsigName: 'auto_provider_routing',
    defaultValue: false,
  },
  Atlas0721: {
    displayName: 'Atlas 07/21 (Preview)',
    statsigName: 'atlas_0721',
    defaultValue: false,
  },
  MistralLarge4: {
    displayName: 'Mistral Large 4',
    statsigName: 'mistral_large_4',
    defaultValue: false,
  },
  ClaudeSonnet55: {
    displayName: 'Claude Sonnet 5.5',
    statsigName: 'claude_sonnet_5_5',
    defaultValue: false,
  },
  ClaudeHaiku55: {
    displayName: 'Claude Haiku 5.5',
    statsigName: 'claude_haiku_5_5',
    defaultValue: false,
  },
  Aster0715: {
    displayName: 'Aster 07/15 (Preview)',
    statsigName: 'aster_0715',
    defaultValue: false,
  },
  Garnet0715: {
    displayName: 'Garnet 07/15 (Preview)',
    statsigName: 'garnet_0715',
    defaultValue: false,
  },
  Gemini4Neon: {
    displayName: 'Gemini 4 Neon',
    statsigName: 'gemini_4_neon',
    defaultValue: false,
  },
  Gemini4Hydrogen: {
    displayName: 'Gemini 4 Hydrogen',
    statsigName: 'gemini_4_hydrogen',
    defaultValue: false,
  },
  Gemini4Carbon: {
    displayName: 'Gemini 4 Carbon',
    statsigName: 'gemini_4_carbon',
    defaultValue: false,
  },
  Gemini4Argon: {
    displayName: 'Gemini 4 Argon',
    statsigName: 'gemini_4_argon',
    defaultValue: false,
  },
  Nemotron35Super: {
    displayName: 'Nemotron 3.5 Super (Droid Core)',
    statsigName: 'nemotron_3_5_super',
    defaultValue: false,
  },
  MuseSparkOpen: {
    displayName: 'Muse Spark Open',
    statsigName: 'muse_spark_open',
    defaultValue: false,
  },
  Beam10: {
    displayName: 'Beam 1.0',
    statsigName: 'beam_1_0',
    defaultValue: false,
  },
  AmazonErgo10: {
    displayName: 'Amazon Ergo 1.0',
    statsigName: 'amazon_ergo_1_0',
    defaultValue: false,
  },
  MinimaxM31Flash: {
    displayName: 'MiniMax M3.1 Flash (Droid Core)',
    statsigName: 'minimax_m3_1_flash',
    defaultValue: false,
  },
  Glm52Fast: {
    displayName: 'GLM-5.2 Fast (Droid Core)',
    statsigName: 'glm_5_2_fast',
    defaultValue: false,
  },
  KimiK31Pro: {
    displayName: 'Kimi K3.1 Pro (Droid Core)',
    statsigName: 'kimi_k3_1_pro',
    defaultValue: false,
  },
  DeepSeekV41Flash1017: {
    displayName: 'DeepSeek V4.1 Flash 1017 (Droid Core)',
    statsigName: 'deepseek_v4_1_flash_1017',
    defaultValue: false,
  },
  DeprecateClaudeOpus48Fast: {
    displayName: 'Deprecate Opus 4.8 Fast Mode',
    statsigName: 'deprecate_claude_opus_4_8_fast',
    defaultValue: false,
  },
  DeprecateClaudeSonnet45: {
    displayName: 'Deprecate Sonnet 4.5',
    statsigName: 'deprecate_claude_sonnet_4_5',
    defaultValue: false,
  },
  DeprecateGemini36Flash: {
    displayName: 'Deprecate Gemini 3.6 Flash',
    statsigName: 'deprecate_gemini_3_6_flash',
    defaultValue: false,
  },
  DeprecateDeepSeekV4Flash0731: {
    displayName: 'Deprecate DeepSeek V4 Flash 0731 (Droid Core)',
    statsigName: 'deprecate_deepseek_v4_flash_0731',
    defaultValue: false,
  },
  DeprecateDeepSeekV4Pro: {
    displayName: 'Deprecate DeepSeek V4 Pro (Droid Core)',
    statsigName: 'deprecate_deepseek_v4_pro',
    defaultValue: false,
  },
  // Keep this flag in the active registry. It is intentionally used by
  // feature-flag UI tests and stories as a stable test fixture.
  DummyFrontendFeatureFlag: {
    displayName: 'Dummy Frontend Feature Flag',
    statsigName: 'dummy_frontend_feature_flag',
    defaultValue: false,
  },
  ClaudeProgressUpdates: {
    displayName: 'Claude Progress Updates',
    statsigName: 'claude_progress_updates',
    defaultValue: false,
  },
  ClaudeProgressUpdateCadence: {
    displayName: 'Claude Progress Update Cadence',
    statsigName: 'claude_progress_update_cadence',
    defaultValue: false,
  },
  UseParallelSearchApi: {
    displayName: 'Use Parallel Search API',
    statsigName: 'use_parallel_search_api',
    defaultValue: false,
  },
  UseYouKnowledgeSearch: {
    displayName: 'You.com Knowledge Search',
    statsigName: 'use_you_knowledge_search',
    defaultValue: false,
  },
  ReportByokInferenceFee: {
    displayName: 'Report BYOK Inference Fee',
    statsigName: 'report_byok_inference_fee',
    defaultValue: false,
  },
  ReportBYOKUsageToOrb: {
    displayName: 'Report BYOK Usage to Orb',
    statsigName: 'report_byok_usage_to_orb',
    defaultValue: false,
  },
  BYOKUsageLimitEnforcement: {
    displayName: 'BYOK Usage Limit Enforcement',
    statsigName: 'byok_usage_limit_enforcement',
    defaultValue: false,
  },
  ByokOnlyInferenceEnforcement: {
    displayName: 'BYOK Only Inference Enforcement',
    statsigName: 'byok_only_inference_enforcement',
    defaultValue: false,
  },
  TeamsPlan: {
    displayName: 'Teams Plan',
    statsigName: 'teams_plan',
    defaultValue: false,
  },
  HideBillableTokens: {
    displayName: 'Hide Billable Tokens',
    statsigName: 'hide_billable_tokens',
    defaultValue: false,
  },
  AnalyticsShowRawTokenCounts: {
    displayName: 'Analytics Show Raw Token Counts',
    statsigName: 'analytics_show_raw_token_counts',
    defaultValue: false,
  },
  TokenAnalyticsPresentation: {
    displayName: 'Token Analytics Presentation',
    statsigName: 'token_analytics_presentation',
    defaultValue: false,
  },
  TokenAnalyticsCanonicalSource: {
    displayName: 'Token Analytics Canonical Source',
    statsigName: 'token_analytics_canonical_source',
    defaultValue: false,
  },
  AnalyticsApiCacheTokens: {
    displayName: 'Analytics API Cache Tokens',
    statsigName: 'analytics_api_cache_tokens',
    defaultValue: false,
  },
  ForceEnterpriseControls: {
    displayName: 'Force Enterprise Controls',
    statsigName: 'force_enterprise_controls',
    defaultValue: false,
  },
  ComplianceRestrictionsView: {
    displayName: 'Compliance Restrictions View',
    statsigName: 'compliance_restrictions_view',
    defaultValue: false,
  },
  OpenAiPspConsent: {
    displayName: 'OpenAI PSP Consent',
    statsigName: 'openai_psp_consent',
    defaultValue: false,
  },
  SelfServeExplicitOptInDefaultAllow: {
    displayName: 'Self-Serve Explicit Opt-In Default Allow',
    statsigName: 'self_serve_explicit_opt_in_default_allow',
    defaultValue: false,
  },
  SelfServeNoMonthlyLimit: {
    displayName: 'Self-Serve No Monthly Limit',
    statsigName: 'self_serve_no_monthly_limit',
    defaultValue: false,
  },
  /**
   * Per-model reasoning level restrictions set by an org admin: the
   * Enterprise Controls section, the client step-down, and the LLM proxy
   * rejection of a disabled level.
   */
  OrgReasoningEffortPolicy: {
    displayName: 'Org Reasoning Effort Policy',
    statsigName: 'org_reasoning_effort_policy',
    defaultValue: false,
  },
  HideOrgDisabledModels: {
    displayName: 'Hide Org Disabled Models',
    statsigName: 'hide_org_disabled_models',
    defaultValue: false,
  },
  AdminUsageAlerts: {
    displayName: 'Admin Usage Alerts',
    statsigName: 'admin_usage_alerts',
    defaultValue: false,
  },
  UsageCapAlertEmails: {
    displayName: 'Usage Cap Alert Emails',
    statsigName: 'usage_cap_alert_emails',
    defaultValue: false,
  },
  UsageLongerRangePrompt: {
    displayName: 'Usage: longer-range export prompt',
    statsigName: 'usage_longer_range_prompt',
    defaultValue: false,
  },
  OrganizationMonthlyUsageAlerts: {
    displayName: 'Organization Monthly Usage Alerts',
    statsigName: 'organization_monthly_usage_limit',
    defaultValue: false,
  },
  CommitmentDashboard: {
    displayName: 'Commitment Dashboard',
    statsigName: 'commitment_dashboard',
    defaultValue: false,
  },
  SubOrganizations: {
    displayName: 'Sub Organizations',
    statsigName: 'sub_organizations',
    defaultValue: false,
  },
  TopLevelOrganizationSwitcher: {
    displayName: 'Top-Level Organization Switcher',
    statsigName: 'top_level_organization_switcher',
    defaultValue: false,
  },
  SubOrganizationLifecycle: {
    displayName: 'Sub-organization lifecycle actions',
    statsigName: 'sub_organization_lifecycle',
    defaultValue: false,
  },
  OpenComputeEnabled: {
    displayName: 'OpenCompute',
    statsigName: 'opencompute_enabled',
    defaultValue: false,
  },
  OpenComputeBeta: {
    displayName: 'OpenCompute Beta',
    statsigName: 'opencompute_beta',
    defaultValue: false,
  },
  /**
   * Makes Prem Postgres the authority for an organization's OpenCompute
   * deployments, including their enrollment and registration state: Global
   * forwards the organization's deployment requests to its Factory-hosted
   * Prem and keeps Firestore current from Prem's replicated snapshots. CMEK
   * organizations stay on Firestore regardless. An unevaluated gate reads as
   * off only for an organization never routed to Prem; once routed, its
   * deployment requests are refused rather than fall back to Firestore.
   */
  OpenComputePremAuthority: {
    displayName: 'OpenCompute Prem Authority',
    statsigName: 'opencompute_prem_authority',
    defaultValue: false,
  },
  OpenComputeBuildWarmingPublisher: {
    displayName: 'OpenCompute Build Warming Publisher',
    statsigName: 'opencompute_build_warming_publisher',
    defaultValue: false,
  },
  /** Lets an organization launch Factory-managed (E2B) computers at sizes other than medium. */
  ConfigurableManagedComputerSizes: {
    displayName: 'Configurable managed computer sizes',
    statsigName: 'configurable_managed_computer_sizes',
    defaultValue: false,
  },
  /** Lets an organization ask its OpenCompute driver for a computer size. */
  ConfigurableOpenComputeComputerSizes: {
    displayName: 'Configurable OpenCompute computer sizes',
    statsigName: 'configurable_opencompute_computer_sizes',
    defaultValue: false,
  },
  /**
   * Importing sessions from Claude Code, Codex and Cursor into Factory. Off
   * (and missing) means: no import entry in the app, every
   * `daemon.external_import.*` request is refused, `droid import` is an
   * unknown command, and the import library starts no run. Sessions imported
   * while it was on stay as they are.
   */
  ExternalImport: {
    displayName: 'External Import',
    statsigName: 'external_import',
    defaultValue: false,
  },
  /**
   * Desktop-first onboarding for the Free plan: the web plan screen leads with
   * Factory Free and a desktop download, and model setup moves to the desktop
   * app. Linux browsers are offered the desktop app on release channels that
   * publish one, and keep the web app and the CLI. Off keeps the current web
   * onboarding.
   */
  OnboardingRevamp: {
    displayName: 'Onboarding Revamp',
    statsigName: 'onboarding_revamp',
    defaultValue: false,
  },
  /**
   * Kill switch for the onboarding email sequence, on top of
   * `OnboardingRevamp`. The backend enrolls and sends only while both are on,
   * and checks again before each send, so turning this off skips every email
   * not yet sent.
   */
  OnboardingRevampEmails: {
    displayName: 'Onboarding Revamp Emails',
    statsigName: 'onboarding_revamp_emails',
    defaultValue: false,
  },
  /**
   * Finish setup after onboarding: the sidebar's Finish setup card, the
   * GitHub prompt and dialog that create a first environment, and that
   * environment's build status under the new session composer. Shows only
   * with `OnboardingRevamp` on as well.
   */
  OnboardingFinishSetup: {
    displayName: 'Onboarding Finish Setup',
    statsigName: 'onboarding_finish_setup',
    defaultValue: false,
  },
  /**
   * Lets each member of an organization connect their own ChatGPT plan and
   * bill their sessions to it.
   */
  ChatGptPlanLinking: {
    displayName: 'ChatGPT Plan Linking',
    statsigName: 'chatgpt_plan_linking',
    defaultValue: false,
  },
  /**
   * Lets each member of an organization connect their own OpenRouter account
   * and bill their sessions to its credits.
   */
  OpenRouterAccountLinking: {
    displayName: 'OpenRouter Account Linking',
    statsigName: 'openrouter_account_linking',
    defaultValue: false,
  },
  /**
   * Lets each member of an organization connect their own GitHub account and
   * run sessions on its GitHub Copilot plan.
   */
  GitHubCopilotAccountLinking: {
    displayName: 'GitHub Copilot Account Linking',
    statsigName: 'github_copilot_account_linking',
    defaultValue: false,
  },
  /**
   * Lets each member of an organization connect their own Vercel account and
   * bill their sessions to its AI Gateway credits.
   */
  VercelAiGatewayAccountLinking: {
    displayName: 'Vercel AI Gateway Account Linking',
    statsigName: 'vercel_ai_gateway_account_linking',
    defaultValue: false,
  },
  /**
   * Kill switch for model provider connections. On refuses every model
   * provider sign-in, connection check, listing, and credential lease with a
   * 403, whatever the per-provider rollout gates say.
   */
  ModelProviderConnectionsBlocked: {
    displayName: 'Model Provider Connections Blocked',
    statsigName: 'model_provider_connections_blocked',
    defaultValue: false,
  },
  /** Moves managed-settings checks to capable Prem deployments with an authoritative source. */
  PremLocalManagedSettingsPolicy: {
    displayName: 'Prem Local Managed Settings Policy',
    statsigName: 'prem_local_managed_settings_policy',
    defaultValue: false,
  },
  // Per-organization cutover of the routes that serve managed settings (`whoami`
  // and `GET /api/organization/managed-settings`) from the Firestore replica
  // to Prem reads. Off, unset or unreachable keeps the replica.
  ManagedSettingsPremReads: {
    displayName: 'Managed Settings Prem Reads',
    statsigName: 'managed_settings_prem_reads',
    defaultValue: false,
  },
  ConfigItemSync: {
    displayName: 'Versioned Configuration Items',
    statsigName: 'config_item_sync',
    defaultValue: false,
  },
  UserPreferencesSync: {
    displayName: 'User Preferences Cloud Sync',
    statsigName: 'user_preferences_sync',
    defaultValue: false,
  },
  /**
   * Allows a Prem org to declare customer-hosted accounting, which bypasses
   * Factory quota gating and Orb billing because provider credentials are
   * customer-owned. Kept separate from the general on-prem rollout so an
   * untrusted mode declaration cannot silently turn off authoritative billing.
   */
  OnPremCustomerHosted: {
    displayName: 'Customer-Hosted On-Prem Deployment',
    statsigName: 'on_prem_customer_hosted',
    defaultValue: false,
  },
  PremDataDualWrite: {
    displayName: 'Prem Data Dual Write',
    statsigName: 'prem_data_dual_write',
    defaultValue: false,
  },
  /**
   * Moves Factory-managed enterprise HTTP and decision-model admission from
   * global's check-usage counters to Prem's local usage ledger. Enterprise
   * Responses WebSockets and customer-hosted requests already use the ledger.
   */
  PremLocalEnterpriseUsageAdmission: {
    displayName: 'Prem Local Enterprise Usage Admission',
    statsigName: 'prem_local_enterprise_usage_admission',
    defaultValue: false,
  },
  /**
   * Per-organization kill switch for extended LLM stream deadlines and their
   * progress watchdogs (`stream-deadline/`); off keeps every stream at 600s.
   * Prem reads the backend's value from its managed inference context.
   */
  LlmProxyExtendedStreamDeadline: {
    displayName: 'LLM Proxy Extended Stream Deadline',
    statsigName: 'llm_proxy_extended_stream_deadline',
    defaultValue: false,
  },
  /**
   * Per-organization rollout of LLM proxy usage redaction: for organizations
   * that cannot view managed-inference token counts (enterprise), proxy
   * responses carry zeroed provider usage plus `factory_credits` and
   * `factory_context_percent`. Enable only after the org's MIN_CLI_VERSION
   * floor is at a CLI release that reads those fields. Prem reads the
   * backend's value from its managed inference context.
   */
  HideProxyTokenUsage: {
    displayName: 'Hide Proxy Token Usage',
    statsigName: 'hide_proxy_token_usage',
    defaultValue: false,
  },
  /**
   * Per-organization: rejects self-serve LLM proxy requests that declare a
   * tool listed in the `proxy_banned_tool_names` config, with the
   * content-policy 403. Off, listed names are only logged (shadow mode), so
   * turning it off is the kill switch. Prem reads the backend's value from its
   * managed inference context.
   */
  ProxyBannedToolNamesEnforce: {
    displayName: 'Proxy Banned Tool Names (Enforce)',
    statsigName: 'proxy_banned_tool_names_enforce',
    defaultValue: false,
  },
  /**
   * Per-organization: matches the `banned_substrings` config's `substrings`
   * only in the system slot of self-serve LLM proxy requests (system blocks,
   * system and developer messages, instructions, and a first user message
   * that opens with the Droid identity), so conversation text, tool results
   * and file content cannot trigger them. Its `bodySubstrings` stay matched
   * anywhere. Off, both lists are matched anywhere in the body, as before.
   * Prem reads the split from its managed inference context's
   * `bannedSubstringScopes`; a Prem without it keeps matching every entry
   * body-wide. The key, name and Statsig gate are deliberately opaque because
   * this module ships in clients.
   */
  ProxyTuningP1: {
    displayName: 'Proxy Tuning P1',
    statsigName: 'proxy_tuning_p1',
    defaultValue: false,
  },
  /**
   * Per-organization: rejects self-serve LLM proxy requests that pass the
   * Droid system-prompt check but carry a line listed in the
   * PROXY_SYSTEM_SLOT_IDENTITY_LINES config at the start of a line of their
   * system slot, with the content-policy 403. Off, matches are only logged
   * (shadow mode), so turning it off is the kill switch. Prem reads the
   * backend's value from its managed inference context. The key, name and
   * Statsig gate are deliberately opaque because this module ships in clients.
   */
  ProxyTuningP2: {
    displayName: 'Proxy Tuning P2',
    statsigName: 'proxy_tuning_p2',
    defaultValue: false,
  },
  /**
   * Per-organization kill switch: on stops the LLM proxies from labeling
   * managed Vertex Gemini requests with the organization's `safety_identifier`.
   * Inverse so a missing or unreachable gate keeps the label on. Prem reads
   * the backend's value from its managed inference context.
   */
  VertexGeminiSafetyIdentifierDisabled: {
    displayName: 'Vertex Gemini Safety Identifier Disabled',
    statsigName: 'vertex_gemini_safety_identifier_disabled',
    defaultValue: false,
  },
  /**
   * Per-organization cutover for workflows on Factory-hosted Prem's Vercel
   * deployment. Global evaluates it in Prem's managed inference context and
   * in workflow placement, which also requires the surface to be ready and
   * its data to live on Prem. Customer-hosted Prem runs workflows on its
   * Postgres worker and never reads this gate.
   */
  PremVercelWorkflows: {
    displayName: 'Prem Vercel Workflows',
    statsigName: 'prem_vercel_workflows',
    defaultValue: false,
  },
  /**
   * Makes Prem's stored usage-limit caps, instead of the caps in global's
   * `/prem/me` snapshot, decide enterprise admission on Factory-hosted Prem.
   * Applies only where Prem also counts usage locally; requests admitted by
   * global's check-usage keep global's caps. The backend carries the value on
   * the enterprise token-limit snapshot so every Prem admission path sees it.
   */
  PremUsageLimitCaps: {
    displayName: 'Prem Usage Limit Caps',
    statsigName: 'prem_usage_limit_caps',
    defaultValue: false,
  },
  /** Root-scoped rollout for Prem-owned shared caps. */
  SharedOrganizationUsageLimits: {
    displayName: 'Shared Organization Usage Limits',
    statsigName: 'shared_organization_usage_limits',
    defaultValue: false,
  },
  /**
   * Moves an organization's usage-limit writes from Firestore to Prem
   * Postgres. Firestore keeps serving every read: Prem replicates each
   * committed document back. Opposite direction, and a different blast
   * radius, from `prem_data_dual_write`, so the two roll out separately.
   */
  UsageLimitPremWriteSwitch: {
    displayName: 'Usage Limit Prem Write Switch',
    statsigName: 'usage_limit_prem_write_switch',
    defaultValue: false,
  },
  /**
   * Gates the admin surfaces for directory-group token limits: the Group tab
   * in the user-limits UI and the `PUT /usage/limits/groups` write. Limit
   * resolution (`individual → highest mapped group → global`) and the
   * profile group projection always run, so an org with no mappings is
   * unaffected and an org that was mapped while on keeps enforcing if
   * turned off.
   */
  GroupUserLimits: {
    displayName: 'Group User Limits',
    statsigName: 'group_user_limits',
    defaultValue: false,
  },
  /**
   * Gates custom agent profiles: creating, editing, and deleting profiles
   * other than the built-in ones, and restricting them to directory groups.
   * Off hides custom profiles from every list and rejects their writes;
   * built-in profiles are unaffected.
   */
  AgentProfileUserGroups: {
    displayName: 'Agent Profile User Groups',
    statsigName: 'agent_profile_user_groups',
    defaultValue: false,
  },
  /**
   * Moves Agent Profiles out of the Delegations settings page into the
   * Identity settings page at `/settings/identity#agent-profile`. Off keeps
   * it as a section of Delegations. Independent of `AgentProfileUserGroups`.
   */
  AgentProfilesSettingsPage: {
    displayName: 'Agent Profiles Settings Page',
    statsigName: 'agent_profiles_settings_page',
    defaultValue: false,
  },
  /**
   * Lets Managers name owners on service accounts and custom agent profiles.
   * Owners who are not Managers may view, edit, and delete what they own,
   * change its owners, and create its service account keys; an agent
   * profile's owners also own its service account. Off, only Managers manage
   * either, as before.
   */
  ServiceAccountOwners: {
    displayName: 'Service Account Owners',
    statsigName: 'service_account_owners',
    defaultValue: false,
  },
  /**
   * Makes the service account the place access is set and checked: Managers
   * and owners can restrict who may run as or act as a standalone account,
   * and a custom agent profile's access is read from its account once the
   * `copy-agent-profile-access-to-service-accounts` org migration has copied
   * it. Off, access on standalone accounts is neither editable nor enforced
   * and profiles keep reading their own copy. Turn it on per organization
   * only after that migration ran clean.
   */
  ServiceAccountAccess: {
    displayName: 'Service Account Access',
    statsigName: 'service_account_access',
    defaultValue: false,
  },
  /**
   * Lets a Jira comment that starts a delegation pick an agent profile:
   * `@Factory !profile <handle> <task>`. The handle is the profile's name in
   * lowercase with dashes, shown in the Jira command on the profile's
   * Delegations tab, and profile writes refuse a name whose handle another
   * profile already has.
   * Off, `!profile` is ordinary task text and names are not checked. Takes
   * effect only where `AgentProfileUserGroups` is on. Targeted by org id.
   */
  CustomJiraAgentProfiles: {
    displayName: 'Custom Jira Agent Profiles',
    statsigName: 'custom_jira_agent_profiles',
    defaultValue: false,
  } /**
   * Gives Org Default's editor a Delegations tab that points to the
   * Delegations settings page, where the organization's delegation apps are
   * set up either way, and, with `SlackProfileApps`, shows each custom
   * profile's own Slack app on its Delegations tab. Takes effect only where
   * `AgentProfilesSettingsPage` is on.
   */,
  DelegationsInAgentProfiles: {
    displayName: 'Delegations in Agent Profiles',
    statsigName: 'delegations_in_agent_profiles',
    defaultValue: false,
  },
  /**
   * Gives each custom agent profile its own Slack app, so the organization's
   * Slack app serves Org Default only: its mentions and DMs no longer walk
   * the profiles assigned to Slack. Off, Slack resolves profiles as before.
   * Targeted by org id.
   */
  SlackProfileApps: {
    displayName: 'Slack Profile Apps',
    statsigName: 'slack_profile_apps',
    defaultValue: false,
  },
  /**
   * Makes Prem Postgres the authority for an organization's automation
   * records (the nine tables listed in `apps/prem/SETUP.md`): Global reads and
   * writes them through Prem and accepts Prem's replicated snapshots into
   * Firestore, which the cross-organization sweeps still scan as a discovery
   * index. CMEK organizations stay on Firestore regardless. An unevaluated
   * gate reads as off only for an organization never routed to Prem; once
   * routed, its automation reads and writes are refused rather than fall
   * back to Firestore. Follow the automation cutover and rollback steps in
   * `apps/prem/SETUP.md` before turning it on or off.
   */
  AutomationPremWriteSwitch: {
    displayName: 'Automation Prem Write Switch',
    statsigName: 'automation_prem_write_switch',
    defaultValue: false,
  },
  /**
   * Forwards an organization's Firestore automation writes to Prem Postgres
   * through the `prem_data_dual_write` outbox while Firestore is still the
   * automation authority (`automation_prem_write_switch` off), so Prem holds
   * current rows before the switch is turned on. Separate from
   * `prem_data_dual_write`, which may already be on for an organization, so
   * automation forwarding rolls out one organization at a time; both must be
   * on for automation records to be forwarded.
   */
  AutomationPremDualWrite: {
    displayName: 'Automation Prem Dual Write',
    statsigName: 'automation_prem_dual_write',
    defaultValue: false,
  },
  /**
   * Forwards an organization's audit writes through the `prem_data_dual_write`
   * outbox. Separate from `prem_data_dual_write`, which is already on for some
   * organizations and other domains, so audit capture rolls out independently;
   * both gates must be on for audit capture.
   */
  AuditPremDualWrite: {
    displayName: 'Audit Prem Dual Write',
    statsigName: 'audit_prem_dual_write',
    defaultValue: false,
  },
  /** Readiness capture requires its own approved scope and the shared outbox gate. */
  AgentReadinessPremDualWrite: {
    displayName: 'Agent Readiness Prem Dual Write',
    statsigName: 'agent_readiness_prem_dual_write',
    defaultValue: false,
  },
  /**
   * Forwards an organization's App Permissions (`disabledUserIntegrations`)
   * as whole-organization snapshots through the `prem_data_dual_write`
   * outbox; both must be on for snapshots. This flag alone gates the Prem
   * mirror purge on organization deletion, so turning it off never holds a
   * deletion on Prem.
   */
  AppPermissionsPremDualWrite: {
    displayName: 'App Permissions Prem Dual Write',
    statsigName: 'app_permissions_prem_dual_write',
    defaultValue: false,
  },
  /**
   * Makes Prem Postgres the authority for an organization's App Permissions.
   * While it is on, Global forwards hosted availability writes to Factory Prem,
   * Factory Prem accepts them, and Global projects Prem's per-app snapshots
   * into the organization's `disabledUserIntegrations`, which Global readers
   * keep using. While it is off, Firestore is the authority: Global writes it
   * directly, Factory Prem refuses writes, and snapshots are refused as
   * retryable. An unevaluated gate refuses writes and snapshots alike. CMEK
   * and customer-hosted organizations stay on their current store.
   */
  AppPermissionsPremAuthority: {
    displayName: 'App Permissions Prem Authority',
    statsigName: 'app_permissions_prem_authority',
    defaultValue: false,
  },
  /**
   * SCM_MIGRATION_TEMP(bitbucket): see
   * `apps/backend/src/features/prem-dual-write/scm-capture.ts`.
   *
   * Forwards an organization's Firestore Bitbucket Cloud and Data Center
   * connections, repositories, and personal Bitbucket grants, credentials
   * included, through the `prem_data_dual_write` outbox. Separate from
   * `prem_data_dual_write` so credential forwarding rolls out one
   * organization at a time; both must be on. The copy is additive: Firestore
   * stays authoritative and nothing is deleted from it.
   *
   * Before relying on the copy:
   * - Backfill and reconciliation: only changes captured after enablement are
   *   forwarded; pre-existing connections and uncaptured changes (logged and
   *   counted as capture dead letters) are not repaired by the outbox sweep.
   * - If an organization is later deleted through the admin route, its copied
   *   Bitbucket credentials in Prem are not removed; that needs handling
   *   separately.
   * Before Prem serves or owns mirrored connections:
   * - Repository ID mapping: mirrored rows keep Firestore IDs
   *   (`{integration}_{workspace}_{slug}`), while Prem's own sync uses
   *   `bitbucket_{uuid}` / `bitbucket-dc_{id}`.
   * - Coverage of omitted state: App Permissions, `reviewEnabled`,
   *   `droidConfigCreated`, webhook IDs, and the issuing app of personal
   *   grants are not forwarded.
   * - A single refresh-token authority, and resolution of the hosted Factory
   *   Cloud consumer.
   */
  BitbucketPremDualWrite: {
    displayName: 'Bitbucket Prem Dual Write',
    statsigName: 'bitbucket_prem_dual_write',
    defaultValue: false,
  },
  /**
   * SCM_MIGRATION_TEMP(github): see
   * `apps/backend/src/features/prem-dual-write/scm-capture.ts`.
   *
   * Forwards an organization's Firestore GitHub App installations, GitHub
   * Enterprise Server connection, their repositories, and personal GitHub
   * grants, credentials included, through the `prem_data_dual_write` outbox.
   * Both must be on. Additive like `bitbucket_prem_dual_write`: Firestore
   * stays authoritative and nothing is deleted from it. Pre-existing
   * connections need the SCM backfill.
   */
  GithubPremDualWrite: {
    displayName: 'GitHub Prem Dual Write',
    statsigName: 'github_prem_dual_write',
    defaultValue: false,
  },
  /**
   * SCM_MIGRATION_TEMP(gitlab): see
   * `apps/backend/src/features/prem-dual-write/scm-capture.ts`.
   *
   * Forwards an organization's Firestore GitLab and GitLab Self-Managed
   * connections, their repositories, and personal GitLab grants, credentials
   * included, through the `prem_data_dual_write` outbox. Both must be on.
   * Additive like `bitbucket_prem_dual_write`.
   */
  GitlabPremDualWrite: {
    displayName: 'GitLab Prem Dual Write',
    statsigName: 'gitlab_prem_dual_write',
    defaultValue: false,
  },
  /**
   * SCM_MIGRATION_TEMP(azure-devops): see
   * `apps/backend/src/features/prem-dual-write/scm-capture.ts`.
   *
   * Forwards an organization's Firestore Azure DevOps Services and Server
   * connections, their repositories, and personal Azure DevOps grants,
   * credentials included, through the `prem_data_dual_write` outbox. Both
   * must be on. Additive like `bitbucket_prem_dual_write`.
   */
  AzureDevopsPremDualWrite: {
    displayName: 'Azure DevOps Prem Dual Write',
    statsigName: 'azure_devops_prem_dual_write',
    defaultValue: false,
  },
  /**
   * SCM_MIGRATION_TEMP(github): see
   * `apps/backend/src/services/integrations/scm/prem-reads.ts`.
   *
   * Serves an organization's stored GitHub and GitHub Enterprise Server
   * repository rows from Factory-hosted Prem in the repository picker list.
   * Takes effect only while `github_prem_dual_write` and
   * `prem_data_dual_write` are on too, since Prem holds nothing else for
   * the organization. Global still applies repository access, review state
   * and every provider-calling read; Firestore stays authoritative for writes.
   */
  GithubPremReads: {
    displayName: 'GitHub Prem Reads',
    statsigName: 'github_prem_reads',
    defaultValue: false,
  },
  /**
   * SCM_MIGRATION_TEMP(gitlab): like `github_prem_reads`, for GitLab and
   * GitLab Self-Managed repository rows. Requires `gitlab_prem_dual_write`
   * and `prem_data_dual_write`.
   */
  GitlabPremReads: {
    displayName: 'GitLab Prem Reads',
    statsigName: 'gitlab_prem_reads',
    defaultValue: false,
  },
  /**
   * SCM_MIGRATION_TEMP(azure-devops): like `github_prem_reads`, for Azure
   * DevOps Services and Server repository rows. Requires
   * `azure_devops_prem_dual_write` and `prem_data_dual_write`.
   */
  AzureDevopsPremReads: {
    displayName: 'Azure DevOps Prem Reads',
    statsigName: 'azure_devops_prem_reads',
    defaultValue: false,
  },
  /**
   * SCM_MIGRATION_TEMP(bitbucket): like `github_prem_reads`, for Bitbucket
   * Cloud and Data Center repository rows. Requires
   * `bitbucket_prem_dual_write` and `prem_data_dual_write`.
   */
  BitbucketPremReads: {
    displayName: 'Bitbucket Prem Reads',
    statsigName: 'bitbucket_prem_reads',
    defaultValue: false,
  },
  /**
   * SCM_MIGRATION_TEMP(shared): the freeze around an organization's SCM owner
   * cutover; see `apps/backend/src/features/prem-dual-write/scm-authority.ts`.
   *
   * Whichever side owns the organization starts no new SCM token refresh and
   * refuses user-initiated SCM writes (connect, disconnect, configuration)
   * with a retryable 503, while refreshes already started finish and webhooks
   * keep applying so they drain to Prem through the outbox. Evaluated with
   * the organization ID as the Statsig user ID.
   */
  ScmPremRefreshPause: {
    displayName: 'SCM Prem Refresh Pause',
    statsigName: 'scm_prem_refresh_pause',
    defaultValue: false,
  },
  /**
   * SCM_MIGRATION_TEMP(shared): the owner of an organization's SCM writes and
   * token refresh. Factory-hosted Prem owns them while this gate and
   * `prem_data_dual_write` are on, Backend otherwise; nothing else records
   * the owner. Flip it only while `scm_prem_refresh_pause` has been on long
   * enough to reach every server (see the cutover runbook in
   * `apps/prem/SETUP.md`), then lift the pause.
   */
  ScmPremAuthority: {
    displayName: 'SCM Prem Authority',
    statsigName: 'scm_prem_authority',
    defaultValue: false,
  },
  FreeComputeAllowance: {
    displayName: 'Free Compute Allowance',
    statsigName: 'free_compute_allowance',
    // Targeted by organization only: the backend evaluates it without a
    // member email. Off, unpaid orgs cannot use Factory-hosted compute, even
    // ones granted the allowance while it was on.
    defaultValue: false,
  },
  ExecutionTemplatesComputersOnly: {
    displayName: 'Execution Templates Only for Droid Computers',
    statsigName: 'execution_templates_computers_only',
    // Fail-open: off until explicitly enabled, so orgs outside the rollout
    // keep today's behavior of launching New Sessions from templates.
    defaultValue: false,
  },
  Automations: {
    displayName: 'Automations',
    statsigName: 'automations',
    defaultValue: false,
  },
  MicrosoftTeamsDelegation: {
    displayName: 'Microsoft Teams Delegation',
    statsigName: 'microsoft_teams_delegation',
    defaultValue: false,
  },
  GoogleChatDelegation: {
    displayName: 'Google Chat Delegation',
    statsigName: 'google_chat_delegation',
    defaultValue: false,
  },
  TextDelegation: {
    displayName: 'Text Delegation',
    statsigName: 'text_delegation',
    defaultValue: false,
  },
  DelegationSharedSessions: {
    displayName: 'Delegation Shared Sessions',
    statsigName: 'delegation_shared_sessions',
    defaultValue: false,
  },
  // Lets an org give shared session members roles other than collaborator:
  // inviting as a viewer or owner, changing a member's role, and setting what
  // a session's link gives. Org-targeted. Roles already stored are enforced
  // whether this is on or off; it only takes effect where
  // DelegationSharedSessions is also on. Except for one part, which applies
  // with or without it: web and desktop stop offering a personal session's
  // view-only link. Share explains why where no shared copy can be created,
  // and the session menu has no view-only link item, even for a link that is
  // already on.
  SharedSessionRoles: {
    displayName: 'Shared Session Roles',
    statsigName: 'shared_session_roles',
    defaultValue: false,
  },
  // Keeps a chat-bound session and its thread in sync both ways, so turns
  // started in the app also post to the thread. Separate from
  // DelegationSharedSessions so turning it on never changes existing threads.
  SurfaceSync: {
    displayName: 'Surface Sync',
    statsigName: 'surface_sync',
    defaultValue: false,
  },
  // Only the posting half of SurfaceSync, for Slack: work done in the app on a
  // Slack-started session posts to its thread. SurfaceSync also turns it on.
  BidirectionalSlackSync: {
    displayName: 'Bidirectional Slack Sync',
    statsigName: 'bidirectional_slack_sync',
    defaultValue: false,
  },
  // Lets a Manager move their own workstream onto an agent profile in place.
  WorkstreamMoveToAgentProfile: {
    displayName: 'Workstream Move To Agent Profile',
    statsigName: 'workstream_move_to_agent_profile',
    defaultValue: false,
  },
  // Offers a shared copy of a personal session from its Share dialog. Only
  // takes effect where DelegationSharedSessions is also on.
  DelegationSharedSessionCopies: {
    displayName: 'Delegation Shared Session Copies',
    statsigName: 'delegation_shared_session_copies',
    defaultValue: false,
  },
  // Makes Prem the authority for an org's delegation states instead of the
  // Firestore delegationStates documents, which become a mirror; targeted by
  // org id.
  DelegationStatesPremAuthority: {
    displayName: 'Delegation States Prem Authority',
    statsigName: 'delegation_states_prem_authority',
    defaultValue: false,
  },
  AutomationRunOutcomeRule: {
    displayName: 'Automation Run Outcome Rule',
    statsigName: 'automation_run_outcome_rule',
    defaultValue: false,
  },
  TriageAutomation: {
    displayName: 'Triage Automation',
    statsigName: 'triage_automation',
    defaultValue: false,
  },
  SlackAutomationsMigration: {
    displayName: 'Slack Automations Migration',
    statsigName: 'slack_automations_migration',
    defaultValue: false,
  },
  /**
   * Lets Slack automations start on emoji reactions: the Trigger on field
   * offers them, the automations API lets a trigger add them, and the Slack
   * webhook runs them. Off, reactions start nothing and message triggers run
   * as they did before reaction triggers. Needs `SlackAutomationsMigration`.
   * Targeted by org id.
   */
  SlackReactionTriggers: {
    displayName: 'Slack Reaction Triggers',
    statsigName: 'slack_reaction_triggers',
    defaultValue: false,
  },
  /**
   * Lets new Slack automations follow the organization's default delegation
   * config (`AutomationRunConfig.OrgDefault`): the create flow offers it, the
   * create and fork routes accept it, and Slack dispatch runs it.
   * Off refuses those runs with `org_default_unavailable`. On also makes
   * every Slack automation run as a service account: create, fork, and a
   * switch onto the Slack trigger refuse one that would run as its creator,
   * and Slack dispatch refuses an older one with `sa_required`.
   */
  SlackAutomationOrgDefault: {
    displayName: 'Slack Automation Org Default',
    statsigName: 'slack_automation_org_default',
    defaultValue: false,
  },
  /**
   * Starts a Slack automation that runs as a service account chosen for it
   * through the delegation resolver (`resolveRemoteDelegationStart`), the
   * path mentions and automations on the organization default take, instead
   * of Slack dispatch's own service-account branch. Evaluated per
   * organization. Off keeps that branch.
   */
  SlackAutomationDelegationResolver: {
    displayName: 'Slack Automation Delegation Resolver',
    statsigName: 'slack_automation_delegation_resolver',
    defaultValue: false,
  },
  /**
   * Renders `<json-render>` cards in Slack delegation final replies as
   * Block Kit (tables, fields, headers) with a plain-text fallback, and
   * teaches the cards in the Slack delegation prompt. Evaluated per
   * organization. Off posts and prompts exactly as before.
   */
  SlackRichCards: {
    displayName: 'Slack Rich Cards',
    statsigName: 'slack_rich_cards',
    defaultValue: false,
  },
  /**
   * Slack PR follow-through: a Slack thread remembers the pull requests its
   * session created (from the session's created-PR artifacts, not only reply
   * text) and follows them. Evaluated per organization. Off keeps the
   * thread's PR memory to the PRs its replies link.
   */
  SlackPullRequestFollow: {
    displayName: 'Slack Pull Request Follow',
    statsigName: 'slack_pull_request_follow',
    defaultValue: false,
  },
  /**
   * PR auto-fix for Slack delegations: a pull request a Slack-delegated
   * session opens is subscribed to PR auto-fix unless the person who
   * delegated opted out, the woken turns reply in the thread, and the Slack
   * prompt says Droid keeps watching the PR. Evaluated per organization and
   * the delegating person's email. Off subscribes nothing and prompts
   * exactly as before.
   */
  SlackDelegationPrAutofix: {
    displayName: 'Slack Delegation PR Auto-fix',
    statsigName: 'slack_delegation_pr_autofix',
    defaultValue: false,
  },
  /**
   * Global forwards an EU-region org's integration webhooks to the EU
   * backend. Evaluated per organization. Off keeps the region refusal.
   */
  EuDelegations: {
    displayName: 'EU Delegations',
    statsigName: 'eu_delegations',
    defaultValue: false,
  },
  WebhookAutomations: {
    displayName: 'Webhook Automations',
    statsigName: 'webhook_automations',
    defaultValue: false,
  },
  /**
   * Native automation chaining: the "Chained automation" template, its
   * "Triggered by" picker on create and edit, and the "Chained" trigger
   * filter. Detail pages of existing chained automations render
   * regardless, since the data may already exist.
   */
  ChainedAutomations: {
    displayName: 'Chained Automations',
    statsigName: 'chained_automations',
    defaultValue: false,
  },
  /**
   * GitHub triggers on automations. The GitHub App webhook receiver evaluates
   * it for the default Statsig user (`DEFAULT_STATSIG_USER_ID`), since it
   * learns which organizations a delivery concerns only once automations
   * match it, and hands deliveries to automations only while that evaluation
   * is on. Organization rules alone keep the receiver closed.
   */
  GithubTriggers: {
    displayName: 'GitHub Triggers',
    statsigName: 'github_triggers',
    defaultValue: false,
  },
  /**
   * Server-only. On, the GitHub Actions token exchange and PR risk reports
   * refuse an OIDC token unless GitHub reports the job it names as running
   * (see assertWorkflowRunLive). Off or unreadable, the check still runs and
   * every refusal it would make is logged with its reason. Read for the
   * default Statsig user, since the exchange knows no Factory organization.
   */
  GithubTokenExchangeEnforceLiveRun: {
    displayName: 'GitHub Token Exchange Enforce Live Run',
    statsigName: 'github_token_exchange_enforce_live_run',
    defaultValue: false,
  },
  /**
   * The Droid tools that read and edit an automation's `memory/` and
   * `skills/` files and change a finished run's outcome
   * (ReadAutomationFiles, EditAutomationFiles, SetAutomationRunOutcome),
   * plus the automation-memory skill that guides their use, the run guard
   * that routes a run's writes under both directories through them, and the
   * run prompt's file tool rule. Off leaves them unregistered in every
   * session.
   */
  AutomationMemoryTools: {
    displayName: 'Automation Memory Tools',
    statsigName: 'automation_memory_tools',
    defaultValue: false,
  },
  /**
   * Org entitlement for running a BYOK (`custom:*`) model on an automation
   * whose model the *backend* resolves: managed-computer runs, Slack auto-run,
   * and the Slack settings save that validates them. Off means those paths
   * drop the configured model and the run proceeds on the daemon default.
   *
   * Deliberately narrower than "BYOK automations work". An automation that
   * resolves its own model on the machine that runs it never reaches this
   * check, so turning the gate off does not disable BYOK there -- the key and
   * the compute both already belong to the user. What this grants is the right
   * to spend an org's own key on hardware Factory operates.
   */
  ByokAutomationModels: {
    displayName: 'BYOK Automation Models',
    statsigName: 'byok_automation_models',
    defaultValue: false,
  },
  PullRequestReviewPage: {
    displayName: 'Pull Request Review Page',
    statsigName: 'pr_review_page',
    defaultValue: false,
  },
  /**
   * Moved-code hints on the review page: on, Files changed and Walkthrough
   * find the code a pull request moves and mark both ends. Off, missing, or
   * not yet loaded, the page never runs that detection.
   */
  PullRequestMovedCodeHints: {
    displayName: 'Pull Request Moved Code Hints',
    statsigName: 'pull_request_moved_code_hints',
    defaultValue: false,
  },
  /**
   * Emoji reactions on a shared session's messages in web and desktop: the
   * react button, its picker, and the reactions already left. Off, missing,
   * or not yet loaded, the transcript shows none of them; reactions stay
   * stored, so turning it back on shows them again. Until the Statsig gate
   * exists, reactions are off for everyone.
   */
  MessageReactions: {
    displayName: 'Message Reactions',
    statsigName: 'message_reactions',
    defaultValue: false,
  },
  /**
   * Opens links to a session, automation, or wiki run in the desktop app: a
   * browser tab hands them off while the user's "Open links in the desktop
   * app" preference is on, and the desktop app opens them in place instead of
   * in the browser.
   */
  OpenSharedLinksInDesktop: {
    displayName: 'Open Shared Links in Desktop',
    statsigName: 'open_shared_links_in_desktop',
    defaultValue: false,
  },
  SoftwareFactory: {
    displayName: 'Software Factory',
    statsigName: 'software_factory',
    defaultValue: false,
  },
  /** Desktop right-pane tab that streams a remote computer's desktop over VNC. */
  RemoteDesktopViewer: {
    displayName: 'Remote Desktop Viewer',
    statsigName: 'remote_desktop_viewer',
    defaultValue: false,
  },
  GlobalInbox: {
    displayName: 'Global Inbox',
    statsigName: 'global_inbox',
    defaultValue: false,
  },
  /**
   * Makes the Global Inbox a notification center: a bell beside the sidebar
   * toggle lists what is waiting, in place of the sidebar's Inbox entry, and
   * a row or a link to an inbox item (an email, a desktop notification) goes
   * to the item's source, the session or Mission, instead of the inbox page.
   * An agent's message, which is read in the inbox itself, opens in a dialog
   * from the bell and still lands on the page from a link. Has no effect
   * without `GlobalInbox`.
   */
  InboxV2: {
    displayName: 'Inbox V2',
    statsigName: 'inbox_v2',
    defaultValue: false,
  },
  /** Shows the Keyboard navigation setting, which turns on navigation mode (Cmd+; on macOS, Ctrl+; elsewhere) in web and desktop. */
  KeyboardNavigation: {
    displayName: 'Keyboard Navigation',
    statsigName: 'keyboard_navigation',
    defaultValue: false,
  },
  AdaptiveCompactionPrompt: {
    displayName: 'Adaptive Compaction Prompt',
    statsigName: 'adaptive_compaction_prompt',
    defaultValue: false,
  },
  OutputStyleSetting: {
    displayName: 'Output Style Setting',
    statsigName: 'output_style_setting',
    defaultValue: false,
  },
  CliIncrementalRendering: {
    displayName: 'CLI Incremental Rendering',
    statsigName: 'cli_incremental_rendering',
    defaultValue: false,
  },
  CliInlineImages: {
    displayName: 'CLI Inline Images',
    statsigName: 'cli_inline_images',
    defaultValue: false,
  },
  /**
   * Lets the TUI use the Concise and Minimal tool output modes and the
   * two-level Ctrl+O view. Off: stored Concise/Minimal values render as
   * Compact (without being rewritten) and Ctrl+O keeps its single level.
   */
  TuiConciseToolOutput: {
    displayName: 'TUI Concise Tool Output',
    statsigName: 'tui_concise_tool_output',
    defaultValue: false,
  },
  TuiFullscreen: {
    displayName: 'TUI Fullscreen',
    statsigName: 'tui_fullscreen',
    defaultValue: false,
  },
  /**
   * Execute's risk rubric rates a plain git push and gh pr create Medium
   * (force pushes stay High), and its Git rule no longer waits for the user
   * to ask before pushing.
   */
  ExecutePushMediumRisk: {
    displayName: 'Execute Push Medium Risk',
    statsigName: 'execute_push_medium_risk',
    defaultValue: false,
  },
  ExecuteBackgroundCompletionWake: {
    displayName: 'Execute Background Completion Wake',
    statsigName: 'execute_background_completion_wake',
    defaultValue: false,
  },
  RollSearchIntoExecute: {
    displayName: 'Roll Search Into Execute',
    statsigName: 'roll_search_into_execute',
    defaultValue: false,
  },
  MissionsV2: {
    displayName: 'Missions 2.0',
    statsigName: 'missions_v2',
    defaultValue: false,
  },
  /**
   * One proactive check-in for a workstream orchestrator, sent by its daemon
   * 24 hours after the orchestrator's first clean end-turn following a human
   * message. Read when the timer is armed and again when it fires.
   */
  WorkstreamCheckIn: {
    displayName: 'Workstream Check-In',
    statsigName: 'workstream_check_in',
    defaultValue: false,
  },
  /**
   * "Continue as workstream" on a Missions 1.0 mission's page in the web and
   * desktop apps: starts a workstream on the mission's machine and folder
   * that carries the mission on. Also needs `missions_v2` and workstream
   * access.
   */
  MissionToWorkstream: {
    displayName: 'Mission to Workstream',
    statsigName: 'mission_to_workstream',
    defaultValue: false,
  },
  /**
   * New workstreams whose orchestrator reaches the human only through
   * MessageUser, with threaded replies. Read when a workstream starts and
   * stamped on its tag, so turning it off leaves running workstreams as they
   * started.
   */
  MissionsV2MessageUser: {
    displayName: 'Missions 2.0 MessageUser',
    statsigName: 'missions_v2_message_user',
    defaultValue: false,
  },
  /**
   * Lets Factory-hosted Prem start storing an organization's context session
   * transcripts as records, when PREM_CONTEXT_SESSION_RECORDS_ENABLED is also
   * on. Global evaluates it per organization for Prem `/me`; customer-hosted
   * Prem ignores it.
   */
  ContextSessionRecords: {
    displayName: 'Context Session Records',
    statsigName: 'context_session_records',
    defaultValue: false,
  },
  /**
   * Sets up a new workstream in its own thread instead of the New Workstream
   * dialog: the orchestrator's machine and a starter for the user's role come
   * first, then follow-up questions, then a suggested name and Start.
   */
  WorkstreamSetupInThread: {
    displayName: 'Workstream setup in thread',
    statsigName: 'workstream_setup_in_thread',
    defaultValue: false,
  },
  /**
   * Missions 2.0 entry points in the CLI TUI, so it can roll out separately
   * from desktop and web, which stay on `missions_v2`. Mission turns, tools,
   * and shared folders, which the daemon runs for every client, need either
   * gate; backend mission routes accept it only from CLI callers.
   */
  MissionsV2Tui: {
    displayName: 'Missions 2.0 (TUI)',
    statsigName: 'missions_v2_tui',
    defaultValue: false,
  },
  /**
   * `droid exec --workstream`, targeted by organization. Off, missing or
   * unavailable, exec refuses the flag exactly as it refuses an unknown
   * option, so it stays invisible to organizations the gate does not target.
   * Workstreams access still applies. Eval trials run on a key minted for the
   * organization that submits the run, so that organization must be targeted.
   */
  ExecWorkstream: {
    displayName: 'Exec Workstream',
    statsigName: 'exec_workstream',
    defaultValue: false,
  },
  /**
   * Hides Missions 1.0 entry points and Mission Control. Workstreams
   * (Missions 2.0) use `missions_v2` and `missions_v2_tui` independently.
   * Off, missing, or unavailable = Missions 1.0 shown. Existing sessions
   * stay openable and running missions are not stopped.
   */
  HideMissions: {
    displayName: 'Hide Missions',
    statsigName: 'hide_missions',
    defaultValue: false,
  },
  /** Sidebar "All Sessions" button and the full-page sessions table it opens. */
  AllSessionsPage: {
    displayName: 'All Sessions Page',
    statsigName: 'all_sessions_page',
    defaultValue: false,
  },
  /**
   * Draws the desktop session browser from one window-level layer placed
   * over its tools pane, instead of inside the pane, for single-session
   * layouts outside missions. Read once per window when its first browser
   * mounts. Off = the browser renders inside the tools pane.
   */
  BrowserWindowPageHost: {
    displayName: 'Browser Window Page Host',
    statsigName: 'browser_window_page_host',
    defaultValue: false,
  },
  /**
   * Gives each session its own browser tabs, kept in memory for the window's
   * life. Takes effect only where BrowserWindowPageHost hosts the browser,
   * and is read once per window when its first browser mounts. Off = one
   * browser URL per session layout.
   *
   * On desktop it also lets browser panel pages sign in with passkeys, with or
   * without BrowserWindowPageHost: the account chooser for a sign-in that
   * finds several passkeys, and the Touch ID authenticator on production
   * macOS builds signed with the WebAuthn provisioning profile. Off =
   * Electron's default, where such a sign-in fails and Touch ID is
   * unavailable. Touch ID turns on as soon as the flag does; turning the flag
   * off reaches Touch ID only at the next launch.
   */
  BrowserTabs: {
    displayName: 'Browser Tabs',
    statsigName: 'browser_tabs',
    defaultValue: false,
  },
  /**
   * Desktop: a session on a computer loads `localhost` in the browser panel
   * at its real URL, from a browser partition whose loopback traffic goes to
   * that computer through the relay, and offers to forward the computer's
   * ports to this machine. Off = localhost links in those sessions are
   * rewritten to the `/browser-proxy/...` preview URL.
   */
  ComputerLocalhostTunnel: {
    displayName: 'Computer Localhost Tunnel',
    statsigName: 'computer_localhost_tunnel',
    defaultValue: false,
  },
  /**
   * Desktop on macOS, with BrowserTabs: wraps navigator.credentials.get() and
   * create() in browser panel pages to see how their passkey requests go, and
   * shows a hint when one finds no passkey made in Factory. Read as each page
   * loads. Off = pages load with the browser's own methods and no hint shows.
   */
  BrowserPasskeyHint: {
    displayName: 'Browser Passkey Hint',
    statsigName: 'browser_passkey_hint',
    defaultValue: false,
  },
  /**
   * Workstream tasks: `tasks/<id>/task.json` records in a Missions 2.0
   * shared space, managed by the CreateTask, ReadTask, UpdateTask and
   * DeleteTask tools. `cve_remediation_skill` turns them on too.
   */
  WorkstreamTasks: {
    displayName: 'Workstream Tasks',
    statsigName: 'workstream_tasks',
    defaultValue: false,
  },
  /**
   * Workstream Insights: a third layout in a workstream's Tasks tab, beside
   * List and Board, that counts and charts its tasks. Shown only where the
   * Tasks tab itself shows.
   */
  WorkstreamInsights: {
    displayName: 'Workstream Insights',
    statsigName: 'workstream_insights',
    defaultValue: false,
  },
  /**
   * Autoresearch in workstreams: the autoresearch built-in skill and
   * experiment links on CreateTask and UpdateTask, offered only where
   * workstream tasks are on.
   */
  WorkstreamsAutoresearch: {
    displayName: 'Workstreams Autoresearch',
    statsigName: 'workstreams_autoresearch',
    defaultValue: false,
  },
  /**
   * SpawnAgent requires the `taskId` of an existing workstream task, except
   * for an unattended agent, where workstream tasks are on and the workstream
   * can hold tasks (`getSpawnAgentTaskIdMode` in the CLI). On: the SpawnAgent
   * description and the orchestrator's task reminder say so, the executor
   * refuses a call without a `taskId`, an unknown `taskId` gets an error
   * that says to create the task, and a done or canceled task adds a note.
   * Both refusals count on the spawn metrics as `task_required` and
   * `task_not_found`. Off or missing: unchanged.
   */
  WorkstreamSpawnRequiresTask: {
    displayName: 'Workstream SpawnAgent Requires Task',
    statsigName: 'workstream_spawn_requires_task',
    defaultValue: false,
  },
  /**
   * Workstream doc collaboration M2: the RequestAttention tool and the
   * steering that names it. Needs `missions_v2` too.
   */
  WorkstreamDocCollabM2: {
    displayName: 'Workstream doc collaboration M2',
    statsigName: 'workstream_doc_collab_m2',
    defaultValue: false,
  },
  /**
   * Workstream doc review: who has commented on a shared doc, and where
   * each person stands, in the doc's toolbar. Shown only on multiplayer
   * workstreams.
   */
  WorkstreamDocReview: {
    displayName: 'Workstream doc review',
    statsigName: 'workstream_doc_review',
    defaultValue: false,
  },
  /**
   * Top-Level Droid: a `mission-v2` session of the top-level kind that sits
   * above all of a user's sessions and workstreams. Needs `missions_v2` too.
   */
  TopLevelDroid: {
    displayName: 'Top-Level Droid',
    statsigName: 'top_level_droid',
    defaultValue: false,
  },
  OneHourAnthropicCaching: {
    displayName: '1hr Anthropic Caching',
    statsigName: 'one_hour_anthropic_caching',
    defaultValue: false,
  },
  AnthropicUserProfileAttribution: {
    displayName: 'Anthropic User Profile Attribution',
    statsigName: 'anthropic_user_profile_attribution',
    defaultValue: false,
  },
  /**
   * Gives a Workstreams orchestrator's conversation cache breakpoints
   * Anthropic's one-hour TTL instead of five minutes, so its prefix survives
   * the idle gaps between agent hand-offs. Anthropic models only, managed or
   * custom; off = every request keeps five-minute breakpoints.
   */
  OrchestratorOneHourCache: {
    displayName: 'Orchestrator 1hr Cache',
    statsigName: 'orchestrator_one_hour_cache',
    defaultValue: false,
  },
  /**
   * `OrchestratorOneHourCache` for Workstreams agents, as a separate
   * experiment: fewer agent sessions idle past five minutes, so the one-hour
   * write premium may cost more than the rewrites it saves.
   */
  WorkstreamAgentOneHourCache: {
    displayName: 'Workstream Agent 1hr Cache',
    statsigName: 'workstream_agent_one_hour_cache',
    defaultValue: false,
  },
  /**
   * While the user asks /btw side questions, replays the idle main session's
   * last Anthropic request prefix so its five-minute cache entry stays warm.
   */
  PromptCacheKeepWarm: {
    displayName: 'Prompt Cache Keep-Warm',
    statsigName: 'prompt_cache_keep_warm',
    defaultValue: false,
  },
  /**
   * Routes the CLI Execute-command permission gate through the structured
   * rules engine instead of the legacy allow/deny/block lists. Off = exact
   * legacy behavior.
   */
  CliRulesEngine: {
    displayName: 'CLI Rules Engine',
    statsigName: 'cli_rules_engine',
    defaultValue: false,
  },
  /**
   * Hands a finished session's `prompt_cache_key` to the user's next fresh
   * session on the same machine when both share the same prompt prefix
   * (model, system prompt, tools), so the new session's first OpenAI-family
   * Responses request reads the prefix the earlier one cached. Each key has
   * one live owner. Off = every session keys requests by its own id.
   */
  PromptCacheKeyHandoff: {
    displayName: 'Prompt Cache Key Handoff',
    statsigName: 'prompt_cache_key_handoff',
    defaultValue: false,
  },
  /**
   * Honors the `azure` block on custom models (Azure AI Foundry endpoints,
   * API key or Entra ID through the Azure CLI). Off = such models are dropped
   * from the resolved model list; Azure endpoints configured as plain
   * `anthropic` / `openai` models are unaffected either way.
   */
  AzureFoundryByok: {
    displayName: 'Azure AI Foundry BYOK',
    statsigName: 'azure_foundry_byok',
    defaultValue: false,
  },
  BedrockByok: {
    displayName: 'Bedrock BYOK Custom Models',
    statsigName: 'bedrock_byok',
    defaultValue: false,
  },
  /**
   * Bedrock BYOK clients authenticate only with the resolved config, ignoring
   * auth variables in process.env. Off = the SDKs may still apply them, and
   * the first such request per client logs a warning. On by default: it is a
   * safeguard, so a missing or unreachable gate must not weaken it. Turning
   * the gate off remains the kill switch.
   */
  BedrockPinConfiguredAuth: {
    displayName: 'Bedrock Pin Configured Auth',
    statsigName: 'bedrock_pin_configured_auth',
    defaultValue: true,
  },
  BuildIosAppsSkill: {
    displayName: 'Build iOS Apps Skill',
    statsigName: 'build_ios_apps_skill',
    defaultValue: false,
  },
  /**
   * A BYOK Chat Completions stream that ends with neither `finish_reason` nor
   * `data: [DONE]` is retried as cut. On by default, so a missing gate keeps
   * the guard; turning it off is the kill switch for endpoints that stream
   * complete replies without either marker.
   */
  ByokChatCompletionsTerminalEvent: {
    displayName: 'BYOK Chat Completions Terminal Event',
    statsigName: 'byok_chat_completions_terminal_event',
    defaultValue: true,
  },
  /**
   * Gates the `cve-remediation` builtin skill (the /cve-remediation command),
   * which also needs MissionsV2. Off in code so a Statsig outage
   * does not offer it.
   */
  CveRemediationSkill: {
    displayName: 'CVE Remediation Skill',
    statsigName: 'cve_remediation_skill',
    defaultValue: false,
  },
  /**
   * Gates the `fault-line` builtin skill (the /fault-line command). Off in
   * code so a Statsig outage does not offer it.
   */
  FaultLine: {
    displayName: 'Fault Line',
    statsigName: 'fault_line',
    defaultValue: false,
  },
  /**
   * Resolves `modelProviders` settings entries into BYOK models. Off = the key
   * is parsed and ignored, so the model catalog is unchanged.
   */
  ByokProviders: {
    displayName: 'BYOK Providers',
    statsigName: 'byok_providers',
    defaultValue: false,
  },
  /**
   * Enforces the endpoint allowlist for `${VAR}` expansion in custom models
   * that come from repository settings (project, folder and similar). Off =
   * those models still expand every reference and a bounded warning plus a
   * counter record which ones would have been withheld. On = a model whose
   * `baseUrl` is not a known provider endpoint, an organization-allowlisted
   * URL or an AWS Bedrock endpoint keeps its references literal and fails
   * closed with an actionable error. Flip it only after a user-level
   * allowlist exists for people who use their own gateway from repo settings.
   */
  EnforceCustomModelEnvBaseUrlAllowlist: {
    displayName: 'Enforce Custom Model Env Base URL Allowlist',
    statsigName: 'enforce_custom_model_env_base_url_allowlist',
    defaultValue: false,
  },
  /** Refuses untrusted Bedrock destinations at initialization; off warns only. */
  EnforceBedrockEndpointForUntrustedOrigins: {
    displayName: 'Enforce Bedrock Endpoint For Untrusted Origins',
    statsigName: 'enforce_bedrock_endpoint_for_untrusted_origins',
    defaultValue: false,
  },
  /**
   * Off = a custom-model request that its endpoint redirects to another origin
   * still follows the redirect exactly as before, and a bounded warning plus a
   * counter record it. On = such a redirect is never followed: the request is
   * not sent to the other origin, so no credential header (`x-api-key`,
   * `api-key`, `x-amz-security-token`, user `extraHeaders`) and no prompt
   * reach it, and the call fails with an actionable error. Same-origin
   * redirects keep working.
   */
  BlockCustomModelCrossOriginRedirectCredentials: {
    displayName: 'Block Custom Model Cross-Origin Redirect Credentials',
    statsigName: 'block_custom_model_cross_origin_redirect_credentials',
    defaultValue: false,
  },
  /**
   * On = the CLI gzips the request body of every Factory-hosted managed LLM
   * proxy request (Anthropic Messages, OpenAI Responses and Chat Completions,
   * Gemini, decision models) and sends `content-encoding: gzip`. Off = bodies
   * go out uncompressed. Customer deployments are never compressed, because
   * their Prem upgrades on its own schedule, and neither is BYOK, whose
   * endpoint need not decode gzip.
   */
  GzipLlmProxyRequests: {
    displayName: 'Gzip LLM Proxy Requests',
    statsigName: 'gzip_llm_proxy_requests',
    defaultValue: false,
  },
  FactoryRouterFast: {
    displayName: 'Auto Model Fast Mode',
    statsigName: 'alloy_fast',
    defaultValue: false,
  },
  /**
   * Surfaces the concrete model behind an Auto Model session on model labels
   * (CLI TUI + web/desktop composer). Off = routed fields never emitted.
   */
  FactoryRouterPickVisibility: {
    displayName: 'Auto Model Pick Visibility',
    statsigName: 'alloy_pick_visibility',
    defaultValue: false,
  },
  /**
   * Auto Model ranks the candidates that clear the quality bar by their cost
   * per task (`ROUTER_RELATIVE_TASK_COST`). Off = by the registry's input
   * token multiplier, with an organization custom model at a neutral 1.
   * Defaults on so airgapped clients, which never read Statsig, use cost per
   * task.
   */
  FactoryRouterTaskCostWeights: {
    displayName: 'Auto Model Task Cost Weights',
    statsigName: 'alloy_task_cost_weights',
    defaultValue: true,
  },
  /** Styles markdown (code blocks, inline code, emphasis) in the composer as it is typed. */
  ComposerMarkdownPreview: {
    displayName: 'Composer Markdown Preview',
    statsigName: 'composer_markdown_preview',
    defaultValue: false,
  },
  ConnectorsOrgToolPackSuperset: {
    displayName: 'Connectors Org Tool Pack Superset',
    statsigName: 'connectors_org_tool_pack_superset',
    defaultValue: false,
  },
  /**
   * Internal testing: routes CLI connector traffic to the dev backend when
   * FACTORY_CONNECTORS_DEV_API_KEY is also set. All other traffic stays on
   * the configured backend.
   */
  ConnectorDevBackendOverride: {
    displayName: 'Connector Dev Backend Override',
    statsigName: 'connector_dev_backend_override',
    defaultValue: false,
  },
  MergeVpcDeployment: {
    displayName: 'Merge VPC Deployment',
    statsigName: 'merge_vpc_deployment',
    defaultValue: false,
  },
  MidConversationToolChanges: {
    displayName: 'Mid-Conversation Tool Changes',
    statsigName: 'mid_conversation_tool_changes',
    defaultValue: false,
  },
  // Read when a reminder row is written, never when a request is built: rows
  // already written keep their role, so switching it never changes a cached
  // prefix.
  HarnessAuthoredSystemReminders: {
    displayName: 'Harness-Authored System Reminders',
    statsigName: 'harness_authored_system_reminders',
    defaultValue: false,
  },
  SensitiveCustomerOtel: {
    displayName: 'Sensitive Customer OTEL',
    statsigName: 'sensitive_customer_otel',
    defaultValue: false,
  },
  AggregatedProductMetrics: {
    displayName: 'Aggregated Product Metrics',
    statsigName: 'aggregated_product_metrics',
    defaultValue: false,
  },
  // Rollout gate for enterprise Lessons, checked alongside the root org's
  // opt-in on both the client and every live lessons endpoint.
  Lessons: {
    displayName: 'Lessons',
    statsigName: 'lessons',
    defaultValue: false,
  },
  // Lets lesson authors preview this build's catalog in non-production
  // deployments; requires the Lessons gate too.
  LessonPreviews: {
    displayName: 'Lesson Previews',
    statsigName: 'lesson_previews',
    defaultValue: false,
  },
  AutoEvalPipeline: {
    displayName: 'Auto-Eval Pipeline',
    statsigName: 'auto_eval_pipeline',
    defaultValue: false,
  },
  // Gates both the decision-model API routes and the client DecisionModel tool.
  DecisionModels: {
    displayName: 'Decision Models',
    statsigName: 'decision_models',
    defaultValue: false,
  },
  // Enforcement rolls out per org, so the default keeps it off: enabled plugins
  // load without checking their marketplace registration or recorded source
  // hash until the gate passes. Clients that cannot reach the feature-flag API
  // fall back to this value, so it has to match the conservative side.
  MarketplaceProvenanceEnforcement: {
    displayName: 'Marketplace Provenance Enforcement',
    statsigName: 'marketplace_provenance_enforcement',
    defaultValue: false,
  },
  // `archive` plugin sources install only while this passes. Off, an archive
  // entry is an unknown source type everywhere, as on clients that predate it.
  ArchivePluginSource: {
    displayName: 'Archive Plugin Source',
    statsigName: 'archive_plugin_source',
    defaultValue: false,
  },
  // Kill switch for strict `enabledPlugins` enforcement. Defaults on: the
  // policy applies only where an org or project explicitly authored
  // `strictEnabledPlugins`, and clients that cannot reach the feature-flag API
  // (airgap, e2e snapshots) must still honor an authored policy. Set the gate
  // to false in Statsig to disable enforcement fleet-wide if resolution
  // misbehaves.
  StrictEnabledPluginsEnforcement: {
    displayName: 'Strict Enabled Plugins Enforcement',
    statsigName: 'strict_enabled_plugins_enforcement',
    defaultValue: true,
  },
  // Local session search on the session index, and the search projection it
  // reads: each session's spans and term filter, and the embeddings that
  // follow them. Every caller of the index's search requires it; search by
  // meaning also needs `session_index_vector`. Off, nothing searches the
  // index, and refreshes build and schedule nothing and keep what is built,
  // except that a refresh reading a session's new lines deletes its term
  // filter, so a search opens that transcript instead of trusting a stale
  // filter.
  SessionIndexSearch: {
    displayName: 'Session Index Search',
    statsigName: 'session_index_search',
    defaultValue: false,
  },
  // The SearchSessions tool, apart from the index's own rollout gates, so it can roll
  // out and be turned off without turning off the index.
  SearchSessionsTool: {
    displayName: 'SearchSessions Tool',
    statsigName: 'recall_tool',
    defaultValue: false,
  },
  // Hosted transcript uploads require a separate explicit user opt-in and
  // organization policy; this rollout gate alone never authorizes uploads.
  SessionIndexVector: {
    displayName: 'Session Index Vector',
    statsigName: 'session_index_vector',
    defaultValue: false,
  },
  // Lets `general.sessionVisibleOrganizationIds` widen the local-session
  // tenancy filter to the listed organizations. Off in code because the
  // filter must stay exactly active-org-only until Statsig enables it.
  ShowCrossOrgSessions: {
    displayName: 'Show Cross-Org Sessions',
    statsigName: 'show_cross_org_sessions',
    defaultValue: false,
  },
  // Kill switch of PR risk assessment, evaluated by
  // `POST /api/internal/pr-risk/begin` and `/settle`. Off means no judge
  // runs and no comment or review is touched. Off in code so a Statsig
  // outage assesses nothing rather than everything. Also gates the
  // `pr-risk-assessment` builtin skill in the CLI.
  RiskAssessment: {
    displayName: 'PR Risk Assessment',
    statsigName: 'risk_assessment',
    defaultValue: false,
  },
  // Who receives the bot's approval review, evaluated alongside the kill
  // switch with the PR's `author` and `repo` as custom attributes so its
  // rules name the GitHub logins whose PRs qualify. Off keeps the assessment
  // and comment but never creates the approval (and dismisses any left
  // earlier). Off in code so nobody is approved on a Statsig outage.
  RiskAssessmentAutoApprove: {
    displayName: 'PR Risk Assessment Auto-Approve',
    statsigName: 'risk_assessment_auto_approve',
    defaultValue: false,
  },
  // Which of the two PR risk decisions stands, evaluated like the
  // auto-approve gate with the PR's `author` and `repo`. Off: the judge's
  // verdict decides and the level-based decision (`rule.approveUpTo`) is
  // recorded beside it as a shadow. On: the level-based decision stands and
  // the verdict's is the shadow. Off in code so a Statsig outage keeps the
  // decision the pipeline has always made. A level-only judge config
  // (`verdictField: "omitted"`) is decided by level whatever this says.
  RiskAssessmentLevelApproval: {
    displayName: 'PR Risk Assessment Level-Based Approval',
    statsigName: 'risk_assessment_level_approval',
    defaultValue: false,
  },
  RiskAssessmentSlackMessage: {
    displayName: 'PR Risk Assessment Slack Message',
    statsigName: 'risk_assessment_slack_message',
    defaultValue: false,
  },
  // Second gate on the "Human review needed" DM only, checked after
  // RiskAssessmentSlackMessage. The approval DM ignores it, so that message
  // keeps flowing while this one is paused. Off in code so a Statsig outage
  // sends no not-approved DMs.
  RiskAssessmentNotApprovedSlackMessage: {
    displayName: 'PR Risk Assessment Not-Approved Slack Message',
    statsigName: 'risk_assessment_not_approved_slack_message',
    defaultValue: false,
  },
  // Swaps the builtin `review` skill's content for the recall-oriented
  // pipeline in `review/SKILL.recall.md`. Off keeps the existing skill, so a
  // Statsig outage reviews exactly as before.
  ReviewRecallSkill: {
    displayName: 'Review Recall Skill',
    statsigName: 'review_recall_skill',
    defaultValue: false,
  },
  // Gates the `learn-review-guidelines` builtin skill and the Code Review
  // automation's "Learn review guidelines" option, including the server routes
  // that enable it, report its status, and start a refresh. Independent of
  // ReviewRecallSkill so the recall review can roll out on its own.
  LearnedReviewGuidelines: {
    displayName: 'Learned Review Guidelines',
    statsigName: 'learned_review_guidelines',
    defaultValue: false,
  },
  WebEnterpriseOnly: {
    displayName: 'Enterprise-only Web App',
    statsigName: 'web_enterprise_only',
    defaultValue: false,
  },
  // The TUI Droids view: a list of the droids this terminal started, opened
  // with Left on an empty prompt. Off keeps today's single-conversation TUI,
  // including closing a session when another one is opened.
  DroidsView: {
    displayName: 'Droids View',
    statsigName: 'droids_view',
    defaultValue: false,
  },
  // Backend-only and fleet-wide (evaluated for the default Statsig user). On,
  // proxied SCM requests share pooled proxy tunnels and one signed proxy
  // token; off, each request opens its own tunnel with a fresh token.
  ScmProxyTunnelReuse: {
    displayName: 'SCM Proxy Tunnel Reuse',
    statsigName: 'scm_proxy_tunnel_reuse',
    defaultValue: false,
  },
  // Off hides the sidebar's visible-fields menu, renders rows without their
  // optional metadata even when fields were saved, and asks daemons for no
  // branch or pull request status, except while the one-list sidebar is on
  // (SessionSidebarSettled). It also keeps the sidebar's default
  // section order and navigation buttons, ignores any saved layout and custom
  // sections, and hides the sidebar's Edit mode, the row menu's Move to
  // Section and Remove from Section, and the + on custom section headers.
  SessionSidebarFields: {
    displayName: 'Session Sidebar Fields',
    statsigName: 'session_sidebar_fields',
    defaultValue: false,
  },
  // On gives the sidebar the session-first layout: the organization and New
  // session at the top, search, the pages, then the list led by Workstreams,
  // with Analytics, Settings, and the user menu pinned at the bottom.
  SessionSidebarSessionFirst: {
    displayName: 'Session Sidebar Session-First',
    statsigName: 'session_sidebar_session_first',
    defaultValue: false,
  },
  // Off hides the sidebar's one-list toggle and shows the sectioned sidebar
  // even for a user who turned one list on. On, the toggle lists every session
  // in one list with a Settled shelf under it; while one list is on, the
  // sidebar reads branches and pull request status for its rows even with
  // SessionSidebarFields off.
  SessionSidebarSettled: {
    displayName: 'Session Sidebar Settled',
    statsigName: 'session_sidebar_settled',
    defaultValue: false,
  },
  // Off gives every user the standard sidebar default, including users this
  // device already remembered as new, and keeps the sidebar from asking
  // whether Droid has answered the user. On, a user Droid has not answered yet
  // starts with their sessions grouped by updated time, with branch, pull
  // request, and updated time on each row.
  SessionSidebarNewUserDefault: {
    displayName: 'Session Sidebar New-User Default',
    statsigName: 'session_sidebar_new_user_default',
    defaultValue: false,
  },
  // Off leaves the Mentioned and Outputs sections out of the session
  // environment panel, keeps the Environment header a static label, and stops
  // recorded artifacts from making the panel available outside a repository.
  // In the CLI, off stops recording links the user typed, web pages the
  // session fetched, the documents and images it wrote, and records in
  // connected apps outside GitHub, GitLab, Linear, Jira, and Notion.
  OutputsPanel: {
    displayName: 'Outputs Panel',
    statsigName: 'outputs_panel',
    defaultValue: false,
  },
  // Desktop only. Off sends a plain click on a web link in a session's chat or
  // artifacts to the system browser and hides the Preferences switch that
  // routes those clicks to the session's Browser panel instead.
  WebLinksBrowserPanel: {
    displayName: 'Web Links Browser Panel',
    statsigName: 'web_links_browser_panel',
    defaultValue: false,
  },
  EnvironmentAutoSetup: {
    displayName: 'Environment Auto Setup',
    statsigName: 'environment_auto_setup',
    defaultValue: false,
  },
  // Off omits resource.sandboxEnvironment.update from the chat settings
  // catalog, which also suppresses the CLI setup-update reminder.
  EnvironmentAutoFix: {
    displayName: 'Environment Auto Fix',
    statsigName: 'environment_auto_fix',
    defaultValue: false,
  },
  // Off leaves the subagents row out of the session environment panel and
  // skips counting a session's subagents for it.
  EnvironmentPanelSubagents: {
    displayName: 'Environment Panel Subagents',
    statsigName: 'environment_panel_subagents',
    defaultValue: false,
  },
  // Off keeps the session pane's empty state to its list of tools; on shows
  // the launcher with the tools and the session's recent artifacts.
  ToolPanelV3: {
    displayName: 'Tool Panel V3',
    statsigName: 'tool_panel_v3',
    defaultValue: false,
  },
  Gpt62Astra: {
    displayName: 'GPT-6.2 Astra',
    statsigName: 'gpt_6_2_astra',
    defaultValue: false,
  },
  Gpt62AstraFast: {
    displayName: 'GPT-6.2 Astra Fast Mode',
    statsigName: 'gpt_6_2_astra_fast',
    defaultValue: false,
  },
  Gpt62AstraUltrafast: {
    displayName: 'GPT-6.2 Astra Ultra Fast',
    statsigName: 'gpt_6_2_astra_ultrafast',
    defaultValue: false,
  },
  Gpt62Sol: {
    displayName: 'GPT-6.2 Sol',
    statsigName: 'gpt_6_2_sol',
    defaultValue: false,
  },
  Gpt62SolFast: {
    displayName: 'GPT-6.2 Sol Fast Mode',
    statsigName: 'gpt_6_2_sol_fast',
    defaultValue: false,
  },
  Gpt62SolUltrafast: {
    displayName: 'GPT-6.2 Sol Ultra Fast',
    statsigName: 'gpt_6_2_sol_ultrafast',
    defaultValue: false,
  },
  Gpt6AstraUltrafast: {
    displayName: 'GPT-6 Astra Ultra Fast',
    statsigName: 'gpt_6_astra_ultrafast',
    defaultValue: false,
  },
  Gpt61Terra: {
    displayName: 'GPT-6.1 Terra',
    statsigName: 'gpt_6_1_terra',
    defaultValue: false,
  },
  // Off, the CLI connects every MCP server with the 2025 `initialize`
  // handshake: no 2026-07-28 probe, no stdio probe process, and no use of the
  // protocol-era cache. A change applies from each server's next connect.
  Mcp20260728: {
    displayName: 'MCP 2026-07-28 Protocol Negotiation',
    statsigName: 'mcp_2026_07_28',
    defaultValue: false,
  },
  OrgSettingsCleanup: {
    displayName: 'Org Settings Cleanup',
    statsigName: 'org_settings_cleanup',
    defaultValue: false,
  },
  // Off, archiving a session that resolves to this device's daemon fails
  // unless that daemon archives it, and daemon archive reconcile reads only a
  // registered machine's archived list. On, a session no connected daemon has
  // (a session without a recorded host, or one from another device) is
  // archived on the backend alone, and reconcile asks the backend about every
  // listed session by id, so its own daemon follows on next sync.
  ArchiveSessionsMissingFromLocalDaemon: {
    displayName: 'Archive Sessions Missing From Local Daemon',
    statsigName: 'archive_sessions_missing_from_local_daemon',
    defaultValue: false,
  },
  // On, AskUser offers queued (non-blocking) questions in JSON-RPC sessions
  // that have /migrate active or are Missions 2.0 sessions. Off, no session
  // offers them.
  QueuedAskUser: {
    displayName: 'Queued AskUser',
    statsigName: 'queued_ask_user',
    defaultValue: false,
  },
  // The admin onboarding flow for Owners of enterprise organizations: the
  // full-page setup steps, their automatic first open and the Settings entry.
  // Read only by the web and desktop app; no server route checks it.
  AdminOnboarding: {
    displayName: 'Admin Onboarding',
    statsigName: 'admin_onboarding',
    defaultValue: false,
  },
  // Lets an organization's members into the native iOS app; without it they
  // see "not available yet". The app reads it from /api/app/auth/me and treats
  // a missing value as off, so it must stay registered while the app ships.
  MobileAppAccess: {
    displayName: 'Mobile App Access (iOS)',
    statsigName: 'mobile_app_access',
    defaultValue: false,
  },
  /**
   * Kill switch for API-key `lastAuthenticatedAt` output. On, every personal,
   * organization, and service-account key list response on Global and Prem
   * omits the timestamp entirely (absent, never `null`). Off, missing, or
   * unreachable keeps the current responses. Auth-timestamp tracking still
   * records while the output is hidden, and the `createdWithAuthTracking`
   * marker is unchanged. Customer-hosted Prem has no Statsig and follows
   * `defaultValue`.
   */
  HideApiKeyLastUsed: {
    displayName: 'Hide API Key Last Used',
    statsigName: 'hide_api_key_last_used',
    defaultValue: false,
  },
  /** Offers Opus 5.5 Fusion in the model pickers and exec; never activates Fusion by itself. */
  SubagentOpus55Fusion: {
    displayName: 'Subagent Opus 5.5 Fusion',
    statsigName: 'subagent_opus_5_5_fusion',
    defaultValue: false,
  },
} satisfies Record<string, FactoryFeatureFlag>;

export const FactoryFeatureFlags: {
  [K in keyof typeof FACTORY_FEATURE_FLAG_DEFINITIONS]: FactoryFeatureFlag;
} = FACTORY_FEATURE_FLAG_DEFINITIONS;

/**
 * Statsig experiments (A/B/n tests). Unlike feature gates these return a value
 * from the assigned group. Assignment and exposure are resolved separately so
 * callers can log exposure only when treatment is delivered.
 */
export const FactoryExperiments = {
  // Keyed on the `pullRequestID` custom ID so every push to a PR meets the
  // same judge. Each group's `judgeConfig` names a `risk_assessment_config`
  // (`_vN`) Dynamic Config holding that judge (`PrRiskJudgeConfigSchema`); an
  // empty value means the PR is unassigned and nothing runs.
  RiskAssessmentJudge: {
    displayName: 'Risk Assessment Judge',
    statsigName: 'risk_assessment_judge',
    variantParam: 'judgeConfig',
    defaultVariant: '',
  },
  // Keyed on the org. Wording and placement of the free cloud hours upsell;
  // the defaults are the control group, served when the experiment isn't
  // running.
  ComputeUpsell: {
    displayName: 'Compute Upsell',
    statsigName: 'compute_upsell',
    variantParam: 'copyVariant',
    defaultVariant: 'control',
    extraParams: {
      ctaLabel: 'upgrade_to_pro',
      showSessionNotice80: 'true',
    },
  },
  // Keyed on the org. How often the new session page invites someone to
  // connect a tool when it does not always invite them: each group's
  // `showPercent` is the chance, from 0 to 100, that a new session shows the
  // invitation. Statsig must hold it as a string. The default never shows
  // it, and is served when the experiment isn't running.
  ConnectorsPrompt: {
    displayName: 'Connectors Prompt',
    statsigName: 'connectors_prompt',
    variantParam: 'showPercent',
    defaultVariant: '0',
  },
} as const satisfies Record<string, FactoryExperiment>;

/**
 * Recently retired feature flags whose CLI/UI gating has been removed but whose
 * `statsigName` must still be served (with the post-launch or retirement default)
 * so older clients keep the intended behavior. The backend feature
 * flag route iterates this map alongside `FactoryFeatureFlags`, and the
 * `factory/no-unused-feature-flags` ESLint rule only inspects
 * `FactoryFeatureFlags`, so entries here do not need an eslint-disable.
 *
 * Once all clients have rolled past the version that referenced the flag, the
 * entry can be deleted from this map outright.
 */
export const DEPRECATED_FEATURE_FLAGS = {
  // Prem is the only hosted audit read authority. Keep the old wire key static;
  // server admission no longer evaluates the tier-wide rollout gate.
  AuditPremAuthority: {
    displayName: 'Audit Prem Authority',
    statsigName: 'audit_prem_authority',
    defaultValue: true,
  },
  // Public-on in production (unrestricted 100% public rule, last modified
  // 2026-10-29). Shared-session delivery is always available; older CLI and
  // desktop clients still read this key with a false default.
  AutomationSharedSessionDelivery: {
    displayName: 'Automation Shared Session Delivery',
    statsigName: 'automation_shared_session_delivery',
    defaultValue: true,
  },
  // Launched. Organization build secrets always reach E2B and OpenCompute
  // setup scripts; older desktop clients still read this key to offer the
  // Build usage, so they receive the launched value.
  SandboxEnvironmentBuildSecrets: {
    displayName: 'Environment Build Secrets',
    statsigName: 'sandbox_environment_build_secrets',
    defaultValue: true,
  },
  // GA; introduced by PR #19337. Jira delegation and the analytics sync now
  // always use the Forge app's system token and the Jira app links sites
  // itself, so the install walkthrough is gone. Retained so older clients
  // receive the launched value.
  JiraForgeSystemTokens: {
    displayName: 'Jira Forge System Tokens',
    statsigName: 'jira_forge_system_tokens',
    defaultValue: true,
  },
  // Launched in production; static true first introduced by this cleanup
  // (2026-10-30, CLI source v1.0.0; main v0.244.0). Setup and replay no
  // longer consult the rollout gate; retain its key for older clients.
  OnboardingEnvironmentSetup: {
    displayName: 'Onboarding Environment Setup',
    statsigName: 'onboarding_environment_setup',
    defaultValue: true,
  },
  // Introduced by PR #28525 (CLI v1.6.0 source). A Missions 2.0 orchestrator
  // always offers /migrate to turn on Ledger and shows the /migrate hint;
  // static true keeps older CLI, desktop and web clients on the same behavior.
  MissionLedger: {
    displayName: 'Mission Ledger',
    statsigName: 'mission_ledger',
    defaultValue: true,
  },
  // Introduced by PR #30935 (CLI v1.20.0 source). The Files tab always shows
  // a Markdown doc's comment threads and `droid space` always has `comment`;
  // older CLI, desktop and web clients still read this key with a false
  // default, so they receive the launched value.
  WorkstreamDocComments: {
    displayName: 'Workstream Doc Comments',
    statsigName: 'workstream_doc_comments',
    defaultValue: true,
  },
  // GA; introduced by PR #28701. Web and desktop always render the V3 chat
  // composer and new session layout; older desktop clients still read this
  // key with a false default, so they receive the launched value.
  ChatComposerV3: {
    displayName: 'Chat Composer V3',
    statsigName: 'chat_composer_v3',
    defaultValue: true,
  },
  // Launched in production; static true first introduced by this cleanup
  // (2026-10-30, CLI source v1.0.0; main v0.244.0). The model registry gate
  // is gone; keep serving the launched value to older clients.
  MuseSpark13: {
    displayName: 'Muse Spark 1.3',
    statsigName: 'muse_spark_1_3',
    defaultValue: true,
  },

  // Introduced by PR #25858. Sessions now always use the tabbed right pane;
  // static true keeps older web and desktop clients on the same pane.
  SessionRightPaneTabs: {
    displayName: 'Session Right Pane Tabs',
    statsigName: 'session_right_pane_tabs',
    defaultValue: true,
  },
  // GA; introduced by PR #23134 (CLI v0.244.0). The skill now ships to every
  // desktop and web session. Retained so older clients receive the launched
  // value.
  VisualizeSkill: {
    displayName: 'Visualize Skill',
    statsigName: 'visualize_skill',
    defaultValue: true,
  },
  // Managed Prem is the post-launch default. Keep the wire key static for
  // older clients; server routing no longer evaluates the rollout gate.
  OnPrem: {
    displayName: 'On-Prem Deployment',
    statsigName: 'on_prem',
    defaultValue: true,
  },
  // Public-on in production (unrestricted 100% public rule, last modified
  // 2026-09-29). Diff content loading still requires session and cwd data;
  // preserve the launched default for older clients.
  DiffHunkExpansion: {
    displayName: 'Diff Hunk Expansion',
    statsigName: 'diff_hunk_expansion',
    defaultValue: true,
  },
  // Public-on in production (unrestricted 100% public rule, last modified
  // 2026-09-24). Hosted, Enterprise, non-Teams and Manager checks still
  // protect this panel; older clients receive the launched value.
  OrganizationUsageLimitProgress: {
    displayName: 'Organization Usage Limit Progress',
    statsigName: 'organization_usage_limit_progress',
    defaultValue: true,
  },
  // Public-on in production (unrestricted 100% public rule, last modified
  // 2026-10-05). Enterprise tier, PAYG, sub-org and Manager checks still
  // protect the usage breakdown; older clients receive the launched value.
  CommitUsageBreakdown: {
    displayName: 'Commit Usage Breakdown',
    statsigName: 'commit_usage_breakdown',
    defaultValue: true,
  },
  // Public-on in production (unrestricted 100% public rule, last modified
  // 2026-10-02); introduced by PR #15404. Static true first ships with this
  // cleanup (audit base Desktop v0.203.0 defaulted false). Retained for older
  // web and desktop clients.
  ProductAnalyticsV2: {
    displayName: 'Product Analytics V2',
    statsigName: 'product_analytics_v2',
    defaultValue: true,
  },
  // Public-on since 2026-06-15; introduced by PR #14736. Static true first
  // ships with this cleanup (audit base CLI v0.244.0 defaulted false).
  // Keep older clients and Prem binaries compatible. The launched model
  // and its existing unconditional hard deprecation remain unchanged.
  KimiK27Code: {
    displayName: 'Kimi K2.7 Code (Droid Core)',
    statsigName: 'kimi_k2_7_code',
    defaultValue: true,
  },
  // Public-on in production since 2026-10-13; introduced by PR #22681.
  // Static true first ships with this cleanup (audit base CLI v0.244.0
  // still defaulted false). Retained for older clients and Prem binaries.
  MuseSpark12: {
    displayName: 'Muse Spark 1.2',
    statsigName: 'muse_spark_1_2',
    defaultValue: true,
  },
  // Public-on in production since 2026-10-17; introduced by PR #26040.
  // Static true first ships with this cleanup (audit base CLI v0.244.0
  // defaulted false). Keep older clients and Prem compatible. Model pricing,
  // high-cost opt-in requirements and the separate Astra Ultra Fast gate stay.
  Gpt6FastModes: {
    displayName: 'GPT-6 Fast Modes',
    statsigName: 'gpt_6_fast_modes',
    defaultValue: true,
  },
  // Public-on in production since 2026-10-08. Static true first ships with
  // this cleanup (audit base CLI v0.244.0 defaulted false). Retained for
  // older web and desktop clients after removing the pre-launch ordering.
  SessionActivityOrdering: {
    displayName: 'Session Activity Ordering',
    statsigName: 'session_activity_ordering',
    defaultValue: true,
  },
  // Public-on in production since 2026-09-19; introduced by PR #14622.
  // Static true first ships with this cleanup (audit base CLI v0.244.0
  // defaulted false). Keep the historical key for older clients.
  DisableAutoUpdateControl: {
    displayName: 'Disable Auto Update Control',
    statsigName: 'disable_auto_update_control',
    defaultValue: true,
  },
  // Public-on in production since 2026-10-12; introduced by PR #23732.
  // Static true first ships with this cleanup (audit base CLI v0.244.0
  // defaulted false). Keep older clients compatible; the user's vimMode
  // setting remains opt-in and continues controlling modal editing.
  VimMode: {
    displayName: 'Vim Mode',
    statsigName: 'vim_mode',
    defaultValue: true,
  },
  // Public-on in production (unrestricted 100% public rule since at least
  // 2026-09-13). Thinking display defaults on; older clients receive true.
  EnableThinkingDisplayTuiByDefault: {
    displayName: 'Enable Thinking Display TUI by Default',
    statsigName: 'enable_thinking_disply_tui_by_default',
    defaultValue: true,
  },
  // Public-on in production (unrestricted 100% public rule since at least
  // 2026-09-12). Streaming is the default; retain true for older clients.
  EnableStreamingTuiByDefault: {
    displayName: 'Enable Streaming TUI by Default',
    statsigName: 'enable_streaming_tui_by_default',
    defaultValue: true,
  },
  // Public-on in production since 2026-09-23; the model registry now offers
  // Opus 5.5 Fast Mode without a rollout gate. Preserve the launched value
  // for older CLI clients that still consult this flag.
  ClaudeOpus55Fast: {
    displayName: 'Claude Opus 5.5 Fast Mode',
    statsigName: 'claude_opus_5_5_fast',
    defaultValue: true,
  },
  // Hard deprecation is public-on in production; older clients still
  // request this flag. Serve true even if Statsig becomes unavailable.
  DeprecateKimiK26: {
    displayName: 'Deprecate Kimi K2.6 (Droid Core)',
    statsigName: 'deprecate_kimi_k2_6',
    defaultValue: true,
  },
  // Hard deprecation is public-on in production; the separate availability
  // gate remains active. Serve true to older clients during rollout.
  DeprecateKimiK27Code: {
    displayName: 'Deprecate Kimi K2.7 Code (Droid Core)',
    statsigName: 'deprecate_kimi_k2_7_code',
    defaultValue: true,
  },
  // Public-on in production (unrestricted 100% public rule, last modified
  // 2026-06-12). The model rollout gate is removed after CLI v0.237.0;
  // preserve the launched value for older clients and keep region checks.
  MinimaxM3: {
    displayName: 'MiniMax M3 (Droid Core)',
    statsigName: 'minimax_m3',
    defaultValue: true,
  },
  // Public-on in production (unrestricted 100% public rule, last modified
  // 2026-09-30). The rollout gate was removed from the model registry after
  // CLI v0.237.0; older clients still receive the launched value.
  Gpt61Sol: {
    displayName: 'GPT-6.1 Sol',
    statsigName: 'gpt_6_1_sol',
    defaultValue: true,
  },
  // Launched publicly on 2026-08-11; v1 forks retired. Keep the post-launch
  // value for older clients that still request the gate.
  CoreUiV2: {
    displayName: 'Core UI V2',
    statsigName: 'coreui_v2',
    defaultValue: true,
  },
  // Public-on in production since 2026-09-24 (introduced by PR #21393).
  // The model registry no longer gates DeepSeek V4.1 Flash; preserve the
  // post-launch value for older clients that still request this flag.
  DeepSeekV41Flash: {
    displayName: 'DeepSeek V4.1 Flash (Droid Core)',
    statsigName: 'deepseek_v4_1_flash',
    defaultValue: true,
  },
  // Default-on for new clients; retained so released CLIs receive the new default.
  OpenAIResponsesWebSocketMode: {
    displayName: 'OpenAI Responses WebSocket Mode',
    statsigName: 'openai_responses_websocket_mode',
    defaultValue: true,
  },
  // Launched in production; the model registry gate was removed in CLI
  // v0.226.2. Retained so older clients receive the post-launch default.
  ClaudeOpus55: {
    displayName: 'Claude Opus 5.5',
    statsigName: 'claude_opus_5_5',
    defaultValue: true,
  },
  // Launched in production; the model registry gate was removed in CLI
  // v0.226.2. Retained so older clients receive the post-launch default.
  Grok47: {
    displayName: 'Grok 4.7',
    statsigName: 'grok_4_7',
    defaultValue: true,
  },
  // Launched in production; the model registry gate was removed in CLI
  // v0.226.2. Retained so older clients receive the post-launch default.
  MistralMedium35: {
    displayName: 'Mistral Medium 3.5',
    statsigName: 'mistral_medium_3_5',
    defaultValue: true,
  },
  // Launched in production; the model registry gate was removed in CLI
  // v0.226.2. Retained so older clients receive the post-launch default.
  Qwen38Max: {
    displayName: 'Qwen3.8 Max (Droid Core)',
    statsigName: 'qwen_3_8_max',
    defaultValue: true,
  },
  // Launched in production; the model registry gate was removed after CLI
  // v0.228.0. Retained so older clients receive the post-launch default.
  Gpt6Sol: {
    displayName: 'GPT-6 Sol',
    statsigName: 'gpt_6_sol',
    defaultValue: true,
  },
  // Launched in production (Statsig GA rule public 100% since 2026-07-07);
  // defaulted to true and every client gate removed after CLI v0.230.0.
  // Before that, a flag fetch that fell back to compiled defaults read Auto
  // Model as off and migrated resumed Auto sessions to a concrete model.
  // Retained so older clients receive the post-launch default.
  FactoryRouter: {
    displayName: 'Auto Model',
    statsigName: 'alloy',
    defaultValue: true,
  },
  // Launched in production (Statsig GA rule public 100%); defaulted to true
  // and every client and backend gate removed after CLI v0.231.0. Full-BYOK
  // Auto Model (BYOK classifier dispatch, BYOK-only enforcement, the
  // managed-inference carve-out) is now unconditional. Retained so older
  // clients receive the post-launch default.
  FactoryRouterByok: {
    displayName: 'Auto Model Full BYOK',
    statsigName: 'alloy_byok',
    defaultValue: true,
  },
  // Launched in production; worktrees no longer depend on a rollout gate.
  // Retained for older clients.
  DesktopWorktrees: {
    displayName: 'Desktop Worktrees',
    statsigName: 'desktop_worktrees_v2',
    defaultValue: true,
  },
  // Launched in production; origin sync now follows the user's preferences.
  // Retained so older clients continue to receive the post-launch default.
  BranchOriginSync: {
    displayName: 'Branch Origin Sync',
    statsigName: 'branch_origin_sync',
    defaultValue: true,
  },
  // Launched in production; retained for older clients.
  Connectors: {
    displayName: 'Connectors',
    statsigName: 'connectors',
    defaultValue: true,
  },
  // Launched in production; retained for older clients.
  Wiki: {
    displayName: 'Wiki',
    statsigName: 'wiki',
    defaultValue: true,
  },
  // Launched in production; retained for older clients.
  PersonaEnterpriseControls: {
    displayName: 'Persona Enterprise Controls',
    statsigName: 'persona_enterprise_controls',
    defaultValue: true,
  },
  // Launched in production; supported sessions now expose the Files panel
  // unconditionally. Retained for older clients.
  FilesPanel: {
    displayName: 'Files Panel',
    statsigName: 'files_panel',
    defaultValue: true,
  },
  // Compatibility default for callers that still request `enable_baseten`;
  // dynamic provider-routing configs and weights remain authoritative. No
  // versioned client consumed this backend-only gate. This static value first
  // ships in #19342 (2026-08-27).
  EnableBaseten: {
    displayName: 'Enable Baseten',
    statsigName: 'enable_baseten',
    defaultValue: true,
  },
  // Launched in production; Model Router analytics remain restricted to
  // enterprise Managers. Static true first ships in #19342 (2026-08-27),
  // alongside Desktop v0.162.1; older clients keep the launched compatibility
  // value.
  RouterSavingsAnalytics: {
    displayName: 'Router Savings Analytics',
    statsigName: 'router_savings_analytics',
    defaultValue: true,
  },
  // Compatibility default for clients that still request `incident_response`;
  // template and built-in skill availability no longer depends on this value.
  // This static value first ships in #19342 (2026-08-27), alongside CLI
  // v0.205.1 and Desktop v0.162.1.
  IncidentResponse: {
    displayName: 'Incident Response',
    statsigName: 'incident_response',
    defaultValue: true,
  },
  // Compatibility-only response for
  // `slack_assistant_thread_set_status`; Slack attempts supported thread status
  // updates unconditionally. No versioned client consumed this backend-only
  // gate. This static value first ships in #19342 (2026-08-27).
  SlackAssistantThreadSetStatus: {
    displayName: 'Slack Assistant Thread Set Status',
    statsigName: 'slack_assistant_thread_set_status',
    defaultValue: true,
  },
  // Compatibility-only response for `slack_user_session_defaults`; Slack
  // applies saved defaults and exposes session settings unconditionally. No
  // versioned client consumed this backend-only gate. This static value first
  // ships in #19342 (2026-08-27).
  SlackUserSessionDefaults: {
    displayName: 'Slack User Session Defaults',
    statsigName: 'slack_user_session_defaults',
    defaultValue: true,
  },
  // Compatibility-only response for `slack_ask_user`; supported Slack AskUser
  // interactions are handled unconditionally. No versioned client consumed
  // this backend-only gate. This static value first ships in #19342
  // (2026-08-27).
  SlackAskUser: {
    displayName: 'Slack AskUser',
    statsigName: 'slack_ask_user',
    defaultValue: true,
  },
  // Compatibility default for Desktop clients that still request
  // `service_accounts`; backend enterprise entitlement and Manager
  // authorization remain authoritative. This static value first ships in
  // #19342 (2026-08-27), alongside Desktop v0.162.1.
  ServiceAccounts: {
    displayName: 'Service Accounts',
    statsigName: 'service_accounts',
    defaultValue: true,
  },
  // Launched in production; Academy entry points and certification progress
  // are now always available. Retained for older clients.
  Academy: {
    displayName: 'Factory Academy',
    statsigName: 'factory_academy',
    defaultValue: true,
  },
  // Launched in production; queued-message controls are now always available
  // in app sessions. Retained for older clients.
  AppQueuedMessages: {
    displayName: 'App Queued Messages',
    statsigName: 'app_queued_messages',
    defaultValue: true,
  },
  // Launched in production; the refactored model selector is now standard.
  // Retained so older clients continue to receive the post-launch default.
  NewModelSelector: {
    displayName: 'New Model Selector',
    statsigName: 'new_model_selector',
    defaultValue: true,
  },
  // Launched in production; desktop multi-window support is now always enabled.
  // Retained so older clients continue to receive the post-launch default.
  DesktopMultipleWindows: {
    displayName: 'Desktop Multiple Windows',
    statsigName: 'desktop_multiple_windows',
    defaultValue: true,
  },
  // Launched in production; rich file previews are now standard outside
  // mission sessions. Retained for older clients.
  RichFilePreviews: {
    displayName: 'Rich File Previews',
    statsigName: 'rich_file_previews',
    defaultValue: true,
  },
  // Launched in production; Mission Control and Mission mode entry points are
  // now standard. Retained for older clients.
  MissionUiEntrypoints: {
    displayName: 'Mission UI Entrypoints',
    statsigName: 'mission_ui_entrypoints',
    defaultValue: true,
  },
  // Launched in production; voice dictation is now controlled by deployment
  // and enterprise policy only. Retained for older clients.
  VoiceDictation: {
    displayName: 'Voice Dictation',
    statsigName: 'voice_dictation',
    defaultValue: true,
  },
  // Launched in production; the org-managed `imageGenerationEnabled` setting
  // now governs `generate_image` tool registration, so the model rollout
  // gates are gone from the code. Served as true for older clients, whose
  // tool registration still reads these flags; the feature-flags route keeps
  // clamping them to false for orgs that disable image generation.
  Gemini3ProImage: {
    displayName: 'Gemini 3 Pro Image (Preview)',
    statsigName: 'gemini_3_pro_image',
    defaultValue: true,
  },
  GptImage2: {
    displayName: 'GPT Image 2 (Preview)',
    statsigName: 'gpt_image_2',
    defaultValue: true,
  },
  // Launched in production; desktop session tiling is now always enabled.
  // Retained so older clients continue to receive the post-launch default.
  DesktopTiling: {
    displayName: 'Desktop Tiling',
    statsigName: 'desktop_tiling',
    defaultValue: true,
  },
  // Launched in production; mission artifact write validation is now always
  // enforced. Introduced in CLI v0.109.0 (PR #12430) and retained here so
  // older clients continue to receive the post-launch default.
  ValidateMissionArtifactWrites: {
    displayName: 'Validate Mission Artifact Writes',
    statsigName: 'validate_mission_artifact_writes',
    defaultValue: true,
  },
  // Launched in production; desktop daemon IPC is now always enabled.
  // Retained so older clients continue to receive the post-launch default.
  DesktopDaemonIpc: {
    displayName: 'Desktop Daemon IPC',
    statsigName: 'desktop_daemon_ipc',
    defaultValue: true,
  },
  // Launched in production via Statsig (100% public, PR #17518 introduced the
  // gate); the flag-off foreground-default branches were removed from the CLI
  // in this PR, which is also where `defaultValue` flipped to true. Retained
  // here so the backend `/feature-flags` route keeps returning the post-launch
  // background default to older CLI clients that still consult this flag.
  BackgroundSubagentsByDefault: {
    displayName: 'Background Subagents by Default',
    statsigName: 'background_subagents_by_default',
    defaultValue: true,
  },
  // Launched in production via Statsig (100% public); the legacy pre-V2
  // subagent code path was removed from the CLI in v0.176.1. Retained here so
  // the backend `/feature-flags` route keeps returning the post-launch default
  // to any older client that still consults this flag.
  SubAgentsV2: {
    displayName: 'Sub-Agents V2',
    statsigName: 'sub_agents_v2',
    defaultValue: true,
  },
  // Launched in production; desktop browser pane gating has been removed.
  // Retained so older clients continue to receive the post-launch default.
  EmbeddedBrowserPane: {
    displayName: 'Embedded Browser Pane',
    statsigName: 'embedded_browser_pane',
    defaultValue: true,
  },
  // Launched in production; frontend pre-launch branches were removed in this
  // PR. Kept here so the backend `/feature-flags` route keeps returning the
  // post-launch default to older clients that still consult this flag.
  DiffViewer: {
    displayName: 'Diff Viewer',
    statsigName: 'diff_viewer',
    defaultValue: true,
  },
  // Launched in production; frontend pre-launch branches were removed in this
  // PR. Kept here so the backend `/feature-flags` route keeps returning the
  // post-launch default to older clients that still consult this flag.
  DesktopReskin: {
    displayName: 'Desktop Reskin',
    statsigName: 'desktop_reskin',
    defaultValue: true,
  },
  // Launched in production; sidebar V2 is now the only session sidebar UI.
  // Kept here so older clients continue to receive the post-launch default.
  SessionSidebarV2: {
    displayName: 'Session Sidebar V2',
    statsigName: 'session_sidebar_v2',
    defaultValue: true,
  },
  // Re-added after removal in #11933. The reskin is now the only UI, so this
  // flag defaults to true. Kept so the backend continues returning it for
  // older CLI versions that still gate on it.
  CliReskinV1: {
    displayName: 'CLI Reskin V1',
    statsigName: 'cli_reskin_v1',
    defaultValue: true,
  },
  // Launched in production; defaulted to true in CLI v0.104.0 (2026-04-27).
  // Backend gate retained until older CLI clients have upgraded past this version.
  Gpt53CodexFast: {
    displayName: 'GPT-5.3-Codex Fast Mode',
    statsigName: 'gpt_5_3_codex_fast',
    defaultValue: true,
  },
  Gpt54Fast: {
    displayName: 'GPT-5.4 Fast Mode',
    statsigName: 'gpt_5_4_fast',
    defaultValue: true,
  },
  Gpt54Mini: {
    displayName: 'GPT-5.4 Mini',
    statsigName: 'gpt_5_4_mini',
    defaultValue: true,
  },
  // Launched in production; defaulted to true in CLI v0.104.0 (2026-04-27).
  // Backend gate retained until older CLI clients have upgraded past this version.
  Glm51: {
    displayName: 'GLM-5.1 (Droid Core)',
    statsigName: 'glm_5_1',
    defaultValue: true,
  },
  // Launched in production; defaulted to true in CLI v0.104.0 (2026-04-27).
  // Backend gate retained until older CLI clients have upgraded past this version.
  MinimaxM27: {
    displayName: 'MiniMax M2.7 (Droid Core)',
    statsigName: 'minimax_m2_7',
    defaultValue: true,
  },
  // Launched in production; pre-launch branch removed from the Slack event
  // processor in this PR. Kept here so the backend `/feature-flags` route
  // keeps returning the post-launch default to any older clients that still
  // surface this flag value (CLI/web telemetry snapshots, settings UIs).
  SlackAutobacklinking: {
    displayName: 'Slack Auto-backlinking',
    statsigName: 'slack_autobacklinking',
    defaultValue: true,
  },
  // Launched in production; pre-launch branch removed from the Slack event
  // processor in this PR. Kept here so the backend `/feature-flags` route
  // keeps returning the post-launch default to any older clients that still
  // surface this flag value.
  SlackAutoRunHeadless: {
    displayName: 'Slack Auto-Run Headless Sessions',
    statsigName: 'slack_auto_run_headless',
    defaultValue: true,
  },
  // Launched in production; defaulted to true in CLI v0.104.0 (2026-04-27).
  // Pre-launch branch removed from `delegationHandler` in this PR (the
  // workspace selection modal is now always shown). Kept here so the backend
  // `/feature-flags` route keeps returning the post-launch default to any
  // older clients that still surface this flag value.
  SlackAlwaysShowWorkspaceModal: {
    displayName: 'Slack Always Show Workspace Modal',
    statsigName: 'slack_always_show_workspace_modal',
    defaultValue: true,
  },
  // Launched in production; `defaultValue` was flipped to true in CLI
  // v0.105.1 (PR #12377, 2026-04-21). Latest CLI on main as of this PR is
  // v0.112.0. Model registry no longer carries a `featureFlag`, but the
  // entry is retained here so the backend `/feature-flags` route keeps
  // returning the post-launch default to any older client that might still
  // consult this flag (e.g. fresh installs that haven't yet refreshed
  // remote flags from Statsig).
  ClaudeOpus47: {
    displayName: 'Opus 4.7',
    statsigName: 'claude_opus_4_7',
    defaultValue: true,
  },
  // Launched in production; model registry no longer carries a `featureFlag`.
  // Retained so the backend `/feature-flags` route keeps returning the
  // post-launch default to older clients that still consult this flag.
  ClaudeOpus47Fast: {
    displayName: 'Opus 4.7 Fast Mode',
    statsigName: 'claude_opus_4_7_fast',
    defaultValue: true,
  },
  // Launched in production; model registry no longer carries a `featureFlag`.
  // Retained so older clients continue to receive the post-launch default.
  Gpt55: {
    displayName: 'GPT-5.5',
    statsigName: 'gpt_5_5',
    defaultValue: true,
  },
  // Launched in production; model registry no longer carries a `featureFlag`.
  // Retained so older clients continue to receive the post-launch default.
  Gpt55Fast: {
    displayName: 'GPT-5.5 Fast Mode',
    statsigName: 'gpt_5_5_fast',
    defaultValue: true,
  },
  // Launched in production; model registry no longer carries a `featureFlag`.
  // Retained so older clients continue to receive the post-launch default.
  Gpt55Pro: {
    displayName: 'GPT-5.5 Pro',
    statsigName: 'gpt_5_5_pro',
    defaultValue: true,
  },
  // Launched in production; model registry no longer carries a `featureFlag`.
  // Retained so older clients continue to receive the post-launch default.
  KimiK26: {
    displayName: 'Kimi K2.6 (Droid Core)',
    statsigName: 'kimi_k2_6',
    defaultValue: true,
  },
  // Launched in production; model registry no longer carries a `featureFlag`.
  // Retained so older clients continue to receive the post-launch default.
  DeepSeekV4Pro: {
    displayName: 'DeepSeek V4 Pro (Droid Core)',
    statsigName: 'deepseek_v4_pro',
    defaultValue: true,
  },
  // Launched in production; no runtime consumers remain. Retained so older
  // clients continue to receive the post-launch default.
  AnalyticsApi: {
    displayName: 'Analytics API',
    statsigName: 'analytics_api',
    defaultValue: true,
  },
  // Launched in production; no runtime consumers remain. Retained so older
  // clients continue to receive the post-launch default.
  AnalyticsDashboards: {
    displayName: 'Analytics Dashboards',
    statsigName: 'analytics_dashboards',
    defaultValue: true,
  },
  // Launched in production; no runtime consumers remain. Retained so older
  // clients continue to receive the post-launch default.
  DroidComputers: {
    displayName: 'Droid Computers',
    statsigName: 'droid_computers',
    defaultValue: true,
  },
  // Launched in production; Slack status messages now always include session
  // view buttons. Retained so older clients continue to receive the
  // post-launch default.
  SlackSessionViewButtons: {
    displayName: 'Slack Session View Buttons',
    statsigName: 'slack_session_view_buttons',
    defaultValue: true,
  },
  // The legacy first-party Figma integration was never launched and has been
  // removed. Retained so older clients keep receiving the safe disabled value.
  FigmaIntegration: {
    displayName: 'Figma Integration',
    statsigName: 'figma_integration',
    defaultValue: false,
  },
  // Launched in production; enterprise owners can now always access their
  // organization's audit log. Retained for older clients.
  AuditLogViewer: {
    displayName: 'Audit Log Viewer',
    statsigName: 'audit_log_viewer',
    defaultValue: true,
  },
  // Launched in production; branch selection is now available whenever the
  // current session and machine can support it. Retained for older clients.
  GitBranchSelector: {
    displayName: 'Git Branch Selector',
    statsigName: 'git_branch_selector',
    defaultValue: true,
  },
  // Launched in production; supported sessions now always expose their
  // workspace environment and Git actions. Retained for older clients.
  WorkspacePanel: {
    displayName: 'Workspace Panel',
    statsigName: 'workspace_panel',
    defaultValue: true,
  },
  // Legacy provider-routing rollout flags. Provider selection now comes from
  // the assembled provider_routing dynamic config, but older clients still ask
  // for these flag names and should receive the previous safe defaults.
  UseAnthropicBedrock: {
    displayName: 'Use Anthropic Bedrock',
    statsigName: 'use_anthropic_bedrock',
    defaultValue: false,
  },
  UseAnthropicVertex: {
    displayName: 'Use Anthropic Vertex',
    statsigName: 'use_anthropic_vertex',
    defaultValue: false,
  },
  UseAzureGPT51: {
    displayName: 'Use Azure GPT-5.1',
    statsigName: 'use_azure_gpt-5.1',
    defaultValue: false,
  },
  UseAzureGPT51Codex: {
    displayName: 'Use Azure GPT-5.1-Codex',
    statsigName: 'use_azure_gpt-5.1-codex',
    defaultValue: false,
  },
  // Launched in production; defaulted to true in CLI v0.104.0 (2026-04-27).
  // Pre-launch CLI/web gating removed; the backend gate is retained for
  // older clients that still consult it.
  PluginsCommand: {
    displayName: 'Plugins Command',
    statsigName: 'plugins_command',
    defaultValue: true,
  },

  // Launched in production; defaulted to true in CLI v0.104.0 (2026-04-27).
  // CLI-side gate replaced with OTEL_CUSTOMER_ENABLED-aware always-on init.
  // Backend gate retained for older CLI clients.
  OtelTelemetryCollection: {
    displayName: 'OTEL Telemetry Collection',
    statsigName: 'otel_telemetry_collection',
    defaultValue: true,
  },
  // Launched in production; defaulted to true in CLI v0.104.0 (2026-04-27).
  // CLI-side gate removed so repo metadata is always emitted alongside OTEL.
  // Backend gate retained for older CLI clients.
  RepoMetadataTelemetry: {
    displayName: 'Repo Metadata Telemetry',
    statsigName: 'repo_metadata_telemetry',
    defaultValue: true,
  },
  // Launched in production; defaulted to true in CLI v0.104.0 (2026-04-27).
  // CLI-side gate removed so the install-qa skill is always advertised.
  // Backend gate retained for older CLI clients.
  InstallQa: {
    displayName: 'Install QA',
    statsigName: 'install_qa',
    defaultValue: true,
  },
  // Launched in production; defaulted to true in CLI v0.104.0 (2026-04-27).
  // CLI-side gate removed so the security-review skill is always advertised.
  // Backend gate retained for older CLI clients.
  SecurityReview: {
    displayName: 'Security Review',
    statsigName: 'security_review',
    defaultValue: true,
  },
  // Launched in production; defaulted to true in CLI v0.104.0 (2026-04-27).
  // CLI-side flag fetch removed; the freeform path is always taken from CLI.
  // Backend gate retained for older clients.
  ApplyPatchFreeform: {
    displayName: 'Apply Patch Freeform',
    statsigName: 'apply_patch_freeform',
    defaultValue: true,
  },
  // Frontend gates removed; retained so `/feature-flags` keeps serving the
  // post-launch default to older desktop clients that still read this flag.
  SandboxEnterpriseControls: {
    displayName: 'Sandbox Enterprise Controls',
    statsigName: 'sandbox_enterprise_controls',
    defaultValue: true,
  },
  // Launched in production via Statsig (100% public); the CLI now always
  // uses slim subagent prompts and disables TodoWrite in subagent,
  // mission-worker, and non-interactive exec sessions (gate removed from
  // the CLI in this PR). Retained so the backend `/feature-flags` route
  // keeps returning the post-launch default to any older client that still
  // consults this flag.
  SlimPromptForAgents: {
    displayName: 'Slim Prompt for Agents',
    statsigName: 'slim_prompt_for_agents',
    defaultValue: true,
  },

  // Public-on in Statsig; deferred MCP tool search is now always enabled. Retained for older clients.
  McpToolSearch: {
    displayName: 'MCP Tool Search',
    statsigName: 'mcp_tool_search',
    defaultValue: true,
  },

  // Public-on in Statsig; queued messages and queue placement are now always enabled. Retained for older clients.
  CliQueuedMessages: {
    displayName: 'CLI Queued Messages',
    statsigName: 'cli_queued_messages',
    defaultValue: true,
  },
  // Model registry gates for these launched models are gone. Keep their
  // post-launch defaults for older clients that still request these keys.
  Grok45: {
    displayName: 'Grok 4.5',
    statsigName: 'grok_4_5',
    defaultValue: true,
  },

  Grok46: {
    displayName: 'Grok 4.6',
    statsigName: 'grok_4_6',
    defaultValue: true,
  },

  ClaudeOpus48: {
    displayName: 'Opus 4.8',
    statsigName: 'claude_opus_4_8',
    defaultValue: true,
  },

  ClaudeOpus48Fast: {
    displayName: 'Opus 4.8 Fast Mode',
    statsigName: 'claude_opus_4_8_fast',
    defaultValue: true,
  },

  ClaudeOpus5Fast: {
    displayName: 'Opus 5 Fast Mode',
    statsigName: 'claude_opus_5_fast',
    defaultValue: true,
  },

  ClaudeSonnet5: {
    displayName: 'Sonnet 5',
    statsigName: 'claude_sonnet_5',
    defaultValue: true,
  },

  Gemini35Flash: {
    displayName: 'Gemini 3.5 Flash',
    statsigName: 'gemini_3_5_flash',
    defaultValue: true,
  },

  Gemini36Flash: {
    displayName: 'Gemini 3.6 Flash',
    statsigName: 'gemini_3_6_flash',
    defaultValue: true,
  },

  Gemini37Flash: {
    displayName: 'Gemini 3.7 Flash',
    statsigName: 'gemini_3_7_flash',
    defaultValue: true,
  },

  DeepSeekV4Flash0731: {
    displayName: 'DeepSeek V4 Flash 0731 (Droid Core)',
    statsigName: 'deepseek_v4_flash_0731',
    defaultValue: true,
  },

  Inkling: {
    displayName: 'Inkling (Droid Core)',
    statsigName: 'inkling',
    defaultValue: true,
  },

  Nemotron3Ultra: {
    displayName: 'Nemotron 3 Ultra (Droid Core)',
    statsigName: 'nemotron_3_ultra',
    defaultValue: true,
  },

  KimiK3: {
    displayName: 'Kimi K3 (Droid Core)',
    statsigName: 'kimi_k3',
    defaultValue: true,
  },

  ClaudeOpus5: {
    displayName: 'Opus 5',
    statsigName: 'claude_opus_5',
    defaultValue: true,
  },

  ClaudeFable5: {
    displayName: 'Fable 5',
    statsigName: 'claude_fable_5',
    defaultValue: true,
  },

  // Launched in production via Statsig; model registry gate removed in CLI
  // v0.214.0. Retained for older clients.
  ClaudeFable51: {
    displayName: 'Fable 5.1',
    statsigName: 'claude_fable_5_1',
    defaultValue: true,
  },

  Gpt56Sol: {
    displayName: 'GPT-5.6 Sol',
    statsigName: 'gpt_5_6_sol',
    defaultValue: true,
  },

  Gpt56Terra: {
    displayName: 'GPT-5.6 Terra',
    statsigName: 'gpt_5_6_terra',
    defaultValue: true,
  },

  Gpt56Luna: {
    displayName: 'GPT-5.6 Luna',
    statsigName: 'gpt_5_6_luna',
    defaultValue: true,
  },

  // Public-on in production since 2026-09-23 (gate introduced by PR #21970).
  // The model and its Flex variant no longer carry a rollout gate. Older
  // clients still receive this post-launch value from the backend.
  Gpt6Luna: {
    displayName: 'GPT-6 Luna',
    statsigName: 'gpt_6_luna',
    defaultValue: true,
  },

  // Launched in production via Statsig; model registry gate removed in CLI
  // v0.214.0. The independent `unreleased` marker remains unchanged.
  // Retained for older clients.
  Gpt56SolFast: {
    displayName: 'GPT-5.6 Sol Fast Mode',
    statsigName: 'gpt_5_6_sol_fast',
    defaultValue: true,
  },

  // Launched in production via Statsig; model registry gate removed in CLI
  // v0.214.0. Retained for older clients.
  Gpt6Astra: {
    displayName: 'GPT-6 Astra',
    statsigName: 'gpt_6_astra',
    defaultValue: true,
  },

  // Launched in production via Statsig; model registry gate removed in CLI
  // v0.214.0. Retained for older clients.
  Gemini38Flash: {
    displayName: 'Gemini 3.8 Flash',
    statsigName: 'gemini_3_8_flash',
    defaultValue: true,
  },

  // Launched in production via Statsig; model registry gate removed in CLI
  // v0.214.0. Retained for older clients.
  Glm53: {
    displayName: 'GLM-5.3 (Droid Core)',
    statsigName: 'glm_5_3',
    defaultValue: true,
  },

  // Launched in production via Statsig; model registry gate removed in CLI
  // v0.214.0. Retained for older clients.
  Glm53Flash: {
    displayName: 'GLM-5.3-Flash (Droid Core)',
    statsigName: 'glm_5_3_flash',
    defaultValue: true,
  },

  // Launched in production via Statsig; backend requests now always use the
  // DeepSeek V4 Pro 0813 endpoint. Retained for older clients.
  DeepSeekV4Pro0813Endpoint: {
    displayName: 'DeepSeek V4 Pro 0813 Endpoint',
    statsigName: 'deepseek_v4_pro_0813_endpoint',
    defaultValue: true,
  },

  Glm52: {
    displayName: 'GLM-5.2 (Droid Core)',
    statsigName: 'glm_5_2',
    defaultValue: true,
  },

  // Launched in production; onboarding now runs unconditionally. Retained for older clients.
  FirstRunOnboarding: {
    displayName: 'First Run Onboarding',
    statsigName: 'first_run_onboarding',
    defaultValue: true,
  },
  // Launched in production; the /loop command is now always available. Retained for older clients.
  LoopCommand: {
    displayName: 'Loop Command',
    statsigName: 'loop_command',
    defaultValue: true,
  },
  // Launched in production; spec approval now always offers new-session handoff. Retained for older clients.
  SpecNewSessionHandoff: {
    displayName: 'Spec New Session Handoff',
    statsigName: 'spec_new_session_handoff',
    defaultValue: true,
  },
  // Launched in production; folder trust now applies unconditionally. Retained for older clients.
  FolderTrustPrompt: {
    displayName: 'CLI Folder Trust Prompt',
    statsigName: 'folder_trust_prompt',
    defaultValue: true,
  },
  // Launched in production; desktop folder trust now applies unconditionally. Retained for older clients.
  DesktopFolderTrustPrompt: {
    displayName: 'Desktop Folder Trust Prompt',
    statsigName: 'desktop_folder_trust_prompt',
    defaultValue: true,
  },
  // Launched in production; the multi-file ApplyPatch contract is now always exposed. Retained for older clients.
  MultiFileApplyPatch: {
    displayName: 'Multi-file Apply Patch',
    statsigName: 'multi_file_apply_patch',
    defaultValue: true,
  },
  // Launched in production; plugin sync stamp skipping now always runs. Retained for older clients.
  PluginSyncSkipGuard: {
    displayName: 'Plugin Sync Skip Guard',
    statsigName: 'plugin_sync_skip_guard',
    defaultValue: true,
  },
  // Launched in production; secure credential storage now defaults on unless explicitly disabled. Retained for older clients.
  SecureAuthStorage: {
    displayName: 'Secure Auth Storage',
    statsigName: 'secure_auth_storage',
    defaultValue: true,
  },
  // Launched; the unified tool gateway is now always on outside airgap. Retained for older clients.
  UnifiedToolGateway: {
    displayName: 'Unified Tool Gateway',
    statsigName: 'unified_tool_gateway',
    defaultValue: true,
  },
  // No current runtime consumers remain; retained with its public-on value for older clients.
  ChatInputV1Point1: {
    displayName: 'Chat Input v1.1',
    statsigName: 'chat_input_v1.1',
    defaultValue: true,
  },

  // Public-on in Statsig; Slack events now always fan out across connected orgs. Retained for older clients.
  SlackAutomationFanout: {
    displayName: 'Slack Automation Fanout',
    statsigName: 'slack_automation_fanout',
    defaultValue: true,
  },

  // Public-on in Statsig; You.com is now the default web-search provider with Exa fallback. Retained for older clients.
  UseYouSearchApi: {
    displayName: 'Use You Search API',
    statsigName: 'use_you_search_api',
    defaultValue: true,
  },

  // Public-on in production since 2026-04-30; BYOK chat-completions requests now always include stream usage. Retained for older clients.
  ByokIncludeStreamUsage: {
    displayName: 'BYOK Include Stream Usage',
    statsigName: 'byok_include_stream_usage',
    defaultValue: true,
  },

  // Public-on in production; GLM-4.7 hard deprecation is now unconditional.
  // Static true first ships in CLI v0.226.2. Retained for older clients.
  DeprecateGlm47: {
    displayName: 'Deprecate GLM-4.7 (Droid Core)',
    statsigName: 'deprecate_glm_4_7',
    defaultValue: true,
  },

  // Public-on in production; GLM-5 hard deprecation is now unconditional.
  // Static true first ships in CLI v0.226.2. Retained for older clients.
  DeprecateGlm5: {
    displayName: 'Deprecate GLM-5 (Droid Core)',
    statsigName: 'deprecate_glm_5',
    defaultValue: true,
  },

  // Public-on in production; GLM-5.1 hard deprecation and alias forwarding
  // are now unconditional. Static true first ships in CLI v0.226.2.
  // Retained for older clients.
  DeprecateGlm51: {
    displayName: 'Deprecate GLM-5.1 (Droid Core)',
    statsigName: 'deprecate_glm_5_1',
    defaultValue: true,
  },

  // Public-on in production; Kimi K2.5 hard deprecation is now unconditional.
  // Static true first ships in CLI v0.226.2. Retained for older clients.
  DeprecateKimiK25: {
    displayName: 'Deprecate Kimi K2.5 (Droid Core)',
    statsigName: 'deprecate_kimi_k2_5',
    defaultValue: true,
  },

  // Public-on in production; Opus 4.6 Fast hard deprecation is now
  // unconditional. Static true first ships in CLI v0.226.2. Retained for
  // older clients.
  DeprecateClaudeOpus46Fast: {
    displayName: 'Deprecate Opus 4.6 Fast Mode',
    statsigName: 'deprecate_claude_opus_4_6_fast',
    defaultValue: true,
  },

  // Public-on in production; Opus 4.7 Fast hard deprecation is now
  // unconditional. Static true first ships in CLI v0.226.2. Retained for
  // older clients.
  DeprecateClaudeOpus47Fast: {
    displayName: 'Deprecate Opus 4.7 Fast Mode',
    statsigName: 'deprecate_claude_opus_4_7_fast',
    defaultValue: true,
  },

  // Public-on in production; GPT-5-Codex hard deprecation is now
  // unconditional. Static true first ships in CLI v0.226.2. Retained for
  // older clients.
  DeprecateGpt5Codex: {
    displayName: 'Deprecate GPT-5-Codex',
    statsigName: 'deprecate_gpt_5_codex',
    defaultValue: true,
  },

  // Public-on in production; GPT-5.1-Codex hard deprecation is now
  // unconditional. Static true first ships in CLI v0.226.2. Retained for
  // older clients.
  DeprecateGpt51Codex: {
    displayName: 'Deprecate GPT-5.1-Codex',
    statsigName: 'deprecate_gpt_5_1_codex',
    defaultValue: true,
  },

  // Public-on in production; GPT-5.1-Codex-Max hard deprecation is now
  // unconditional. Static true first ships in CLI v0.226.2. Retained for
  // older clients.
  DeprecateGpt51CodexMax: {
    displayName: 'Deprecate GPT-5.1-Codex-Max',
    statsigName: 'deprecate_gpt_5_1_codex_max',
    defaultValue: true,
  },

  // Public-on in production; GPT-5.2-Codex hard deprecation is now
  // unconditional. Static true first ships in CLI v0.226.2. Retained for
  // older clients.
  DeprecateGpt52Codex: {
    displayName: 'Deprecate GPT-5.2-Codex',
    statsigName: 'deprecate_gpt_5_2_codex',
    defaultValue: true,
  },

  // Launched in production; the V2 chat transcript was removed from desktop
  // and web. Retained so older desktop and web clients keep rendering V3.
  ChatReskinV3: {
    displayName: 'Chat Reskin V3',
    statsigName: 'chat_reskin_v3',
    defaultValue: true,
  },

  // Launched in production; desktop and web always virtualize the chat
  // transcript. Retained so older desktop and web clients keep virtualizing.
  VirtualizedChatTranscript: {
    displayName: 'Virtualized Chat Transcript',
    statsigName: 'virtualized_chat_transcript',
    defaultValue: true,
  },

  // Launched in production; the Appearance settings page and theme overrides
  // are now always enabled on desktop and web. Retained for older clients.
  AppearanceThemes: {
    displayName: 'Appearance Themes',
    statsigName: 'appearance_themes',
    defaultValue: true,
  },

  // Launched; desktop and web always follow the saved or system language and
  // show the Language picker. Retained so older clients stop pinning English.
  AppLocalization: {
    displayName: 'App Localization',
    statsigName: 'app_localization',
    defaultValue: true,
  },

  // Launched; Jira delegation is available to every org. Retained so older
  // desktop and web clients keep showing the Jira app install section.
  JiraDelegation: {
    displayName: 'Jira Delegation',
    statsigName: 'jira_delegation',
    defaultValue: true,
  },

  // Launched; Automations is available to every org. Retained so older
  // daemons keep dispatching and older CLI, desktop, and web clients keep
  // showing Automations.
  AutomationsV2: {
    displayName: 'Automations V2',
    statsigName: 'automations_v2',
    defaultValue: true,
  },

  // Launched; Delegations is available to every org. Retained so older
  // desktop and web clients keep showing Delegations settings. The Statsig
  // key predates the rename to Delegations.
  RemoteDelegations: {
    displayName: 'Remote Delegations',
    statsigName: 'droid_workers',
    defaultValue: true,
  },

  // Launched in production (Statsig status "Launched" 2026-10-12; introduced
  // by PR #17493). The Droid Execution API, Environments, and Environment
  // launches are available wherever hosted services are. Retained so older
  // CLI, desktop, and web clients keep receiving the launched value.
  DroidExecutionApi: {
    displayName: 'Droid Execution API',
    statsigName: 'droid_execution_api',
    defaultValue: true,
  },

  // Launched in production (Statsig status "Launched" since 2026-04-10;
  // introduced by PR #11322, defaulted to true in PR #12742). No code reads
  // it; retained so older clients keep receiving the launched value.
  ManagedComputers: {
    displayName: 'Managed Computers',
    statsigName: 'managed_computers',
    defaultValue: true,
  },
} satisfies Record<string, FactoryFeatureFlag>;

/**
 * Tombstoned flags older clients still read to register the `generate_image`
 * tool. The feature-flags route clamps these served flags to false for orgs
 * that disable image generation; current clients gate on the org-managed
 * `imageGenerationEnabled` setting instead. Delete together with the
 * tombstones above once no released client reads them.
 */
export const IMAGE_GENERATION_COMPAT_FLAGS: readonly FactoryFeatureFlag[] = [
  DEPRECATED_FEATURE_FLAGS.Gemini3ProImage,
  DEPRECATED_FEATURE_FLAGS.GptImage2,
];

/**
 * Workstream tasks are on when any of these flags is on. CVE remediation runs
 * on workstream tasks, so `cve_remediation_skill` turns them on alongside
 * `workstream_tasks`. Each surface still applies its own Missions 2.0 gate.
 */
export const WORKSTREAM_TASKS_FLAGS: readonly FactoryFeatureFlag[] = [
  FactoryFeatureFlags.WorkstreamTasks,
  FactoryFeatureFlags.CveRemediationSkill,
];

// Dynamic Config
/** Server-only legal copy. Missing configuration never publishes a disclosure. */
export const OPENAI_PSP_TERMS_CONFIG = 'openai_psp_terms' as const;

const AllowedDroidModeToolsSchema = z.object({
  enableAll: z.boolean().default(false),
  enabledTools: z.array(z.string()).default([]),
});

const FactoryPsaBannerSchema = z.object({
  message: z.string().default(''),
  severity: z.enum(['info', 'warning']).default('info'),
  link: z.string().default(''),
  linkText: z.string().default(''),
});

// A unique `id` identifies each announcement; publishing a new id makes the
// card reappear for users who dismissed a previous one.
const SmallAppAnnouncementSchema = z.object({
  id: z.string().default(''),
  imageUrl: z.string().default(''),
  title: z.string().default(''),
  description: z.string().default(''),
  linkUrl: z.string().default(''),
  linkText: z.string().default('Learn more'),
});

// A unique `id` identifies each announcement; publishing a new id makes the
// dialog reappear for users who dismissed a previous one. Ids are shared with
// the small announcement surface, so they must be unique across both configs.
const LargeAppAnnouncementSchema = z.object({
  id: z.string().default(''),
  imageUrl: z.string().default(''),
  title: z.string().default(''),
  description: z.string().default(''),
  linkUrl: z.string().default(''),
  linkText: z.string().default('Learn more'),
});

// Replaces the "What should we work on?" prompt on an empty new session, e.g.
// for a launch. Blank keeps the localized default. Length is left uncapped
// because released clients parse this schema too, and the header wraps long
// text.
const NewSessionGreetingSchema = z.object({
  text: z.string().trim().default('').catch(''),
});

const ModelDeprecationSchema = z.object({
  deprecatedModelId: z.string(),
  deprecationDate: z.string().default(''),
  replacementModelId: z.string().default(''),
});

const ModelDeprecationsSchema = z.object({
  deprecations: z.array(ModelDeprecationSchema).default([]),
});

const DefaultModelOverrideSchema = z.object({
  modelId: z.string().optional(),
  reasoningEffort: z
    .enum(['none', 'dynamic', 'off', 'low', 'medium', 'high'])
    .optional(),
});

const BannedSubstringsSchema = z.object({
  substrings: z.array(z.string()).default([]),
  // Stay matched anywhere in the body while FactoryFeatureFlags.ProxyTuningP1
  // scopes `substrings` to the system slot.
  bodySubstrings: z.array(z.string()).default([]),
});

const ProxyBannedToolNamesSchema = z.object({
  toolNames: z.array(z.string()).default([]),
});

const ProxySystemSlotIdentityLinesSchema = z.object({
  entries: z.array(z.string()).default([]),
});

const MinIdeExtensionVersionSchema = z.object({
  version: z.string().default('0.2.0'),
});

const ALLOWED_DROID_MODE_TOOLS = 'allowed_droid_mode_tools' as const;
export const FACTORY_PSA_BANNER = 'factory_psa_banner' as const;
export const SMALL_APP_ANNOUNCEMENT = 'small_app_announcement' as const;
export const LARGE_APP_ANNOUNCEMENT = 'large_app_announcement' as const;
export const NEW_SESSION_GREETING = 'new_session_greeting' as const;
export const MODEL_DEPRECATIONS = 'model_deprecations' as const;
const DEFAULT_MODEL_OVERRIDE = 'default_model_override' as const;
export const BANNED_SUBSTRINGS = 'banned_substrings' as const;
/**
 * Tool names the LLM proxies watch for self-serve orgs: exact names, or
 * prefixes ending in `*`. A match is only logged unless
 * FactoryFeatureFlags.ProxyBannedToolNamesEnforce is on for the org, which
 * rejects it.
 */
export const PROXY_BANNED_TOOL_NAMES = 'proxy_banned_tool_names' as const;
/**
 * Other harnesses' identity lines ("You are Codex") the LLM proxies watch for
 * at the start of a system-slot line of self-serve requests, in `entries`. A
 * match is only logged unless FactoryFeatureFlags.ProxyTuningP2 is on for the
 * org, which rejects it. The Statsig key is deliberately opaque because this
 * module ships in clients.
 */
export const PROXY_SYSTEM_SLOT_IDENTITY_LINES = 'proxy_tuning_p3' as const;
export const MIN_IDE_EXTENSION_VERSION = 'min_ide_extension_version' as const;
export const MAX_STANDARD_OVERAGE_LIMIT_OVERRIDE =
  'max_standard_overage_limit_override' as const;
export const DESKTOP_VERSION_REQUIREMENTS =
  'desktop_version_requirements' as const;
export const IOS_VERSION_REQUIREMENTS = 'ios_version_requirements' as const;
export const CLI_DEFAULT_SETTINGS = 'cli_default_settings' as const;
export const FACTORY_CLI_BANNER = 'factory_cli_banner' as const;
const DesktopVersionRequirementsSchema = z.object({
  minimumVersion: z.string().default('0.0.0'),
});

// Unlike desktop, the value must be an App Store marketing version (1 to 3
// dot-separated integers). Anything else fails the config, which then serves
// the default, so a typo in Statsig never blocks an iOS build.
const IosVersionRequirementsSchema = z.object({
  minimumVersion: z
    .string()
    .regex(/^\d+(\.\d+){0,2}$/)
    .default('0.0.0'),
});

const FactoryCliBannerSchema = z.object({
  headerTitle: z.string().default(''),
  headerBody: z.string().default(''),
  footerTitle: z.string().default(''),
  footerBody: z.string().default(''),
});

const MinCliVersionSchema = z.object({
  version: z.string().default(''),
});

const MaxStandardOverageLimitOverrideSchema = z.record(
  z.string(),
  z.number().int().nonnegative()
);

/**
 * Schema for individual provider routing configs (provider_routing_anthropic, etc.).
 * Each config returns an ordered list of API providers for that family or model.
 * The first provider is the primary; the rest are fallbacks for error rotation.
 */
const ProviderRoutingConfigSchema = z.object({
  providers: z.array(z.nativeEnum(ApiProvider)).default([]),
});

/** Shared family keys used by backend assembly and client routing. */
export const PROVIDER_FAMILY_KEYS = {
  anthropic: 'anthropic',
  openai: 'openai',
  factory: 'factory',
} as const;

const withUniqueProviders = <
  T extends z.ZodType<ApiProvider[], z.ZodTypeDef, unknown>,
>(
  schema: T
) =>
  schema.refine(
    (providers) => new Set(providers).size === providers.length,
    'Blocked providers must be unique'
  );

export const BlockedProviderListSchema = withUniqueProviders(
  z.array(z.nativeEnum(ApiProvider))
);

/**
 * Assembled provider routing config returned to the CLI. The backend evaluates
 * the percentage config as the complete routing source. Only when that entire
 * config is absent does it fall back to the legacy per-family and per-model
 * configs.
 */
export const PROVIDER_ROUTING = 'provider_routing' as const;
export const PROVIDER_ROUTING_ANTHROPIC = 'provider_routing_anthropic' as const;
export const PROVIDER_ROUTING_OPENAI = 'provider_routing_openai' as const;
export const PROVIDER_ROUTING_DROID_CORE =
  'provider_routing_droid_core' as const;
export const IP_OWNERSHIP_CLAIMS = 'ip_ownership_claims' as const;

// Each `ips` entry may be a literal IPv4 or a CIDR.
const IpOwnershipClaimSchema = z.object({
  orgId: z.string(),
  ips: z.array(z.string()),
});

export const IpOwnershipClaimsSchema = z.object({
  claims: z.array(IpOwnershipClaimSchema).default([]),
});

export const MULTI_IP_OWNERSHIP = 'multi_ip_ownership' as const;

/**
 * Per-org dynamic config that designates another org whose IP ownership
 * claims should be used instead of the requesting org's own. When
 * `ownerOrgId` is non-empty, IP-ownership enforcement compares the client
 * IP against the global claims registry as if the request came from
 * `ownerOrgId`. This supports sub-org and prod/test-org scenarios where
 * the same egress IP legitimately belongs to multiple orgs — the sub-org
 * inherits the root org's ownership list rather than maintaining its own.
 * Empty `ownerOrgId` (the default) means the org uses its own identity, so
 * behavior is unchanged when the config is absent or misconfigured.
 */
const MultiIpOwnershipSchema = z.object({
  ownerOrgId: z.string().optional(),
});

export const BACKEND_EGRESS_IPS = 'backend_egress_ips' as const;

// The Factory backend's own Vercel static egress IPs, keyed by FactoryRegion.
// These are always allowed through an org's IP allowlist so backend-to-backend
// traffic (e.g. automations calling the sessions API) is not blocked by a
// customer's network policy. Region keys are validated against FactoryRegion;
// IP entries are plain strings validated and matched by `compileIpRanges`
// (literal IPv4 or CIDR), which skips malformed entries per-entry rather than
// failing the whole config (mirrors `ip_ownership_claims`).
export const BackendEgressIpsSchema = z.object({
  byRegion: z
    .record(z.nativeEnum(FactoryRegion), z.array(z.string()))
    .default({}),
});

export const MIN_CLI_VERSION = 'min_cli_version' as const;

// Retain this transport key for released CLI compatibility. It is distinct
// from the Statsig Dynamic Config ID because Statsig already reserves
// `local_signals_v0`.
export const LOCAL_SIGNALS_CLASSIFIER = 'local_signals_v0' as const;
export const LOCAL_SIGNALS_CONFIG = 'local_signals_config_v0' as const;
/**
 * Local Signals settings resolved per organization. The server overwrites
 * `enabled` with the full Advanced Analytics entitlement decision before
 * serving this config to clients. The CLI's `resolveClassifierModel` decides
 * when an unusable `model` falls back to a compiled-in classifier; see
 * docs/feature-flags.md. `triggers` maps a rubric id (e.g.
 * `intent_completeness`) to the triggers it runs on: a listed rubric runs on
 * exactly the listed triggers, including ones outside its compiled-in
 * defaults, a rubric absent from the map keeps its compiled-in triggers, and
 * `[]` turns it off. Trigger names are plain strings so a map naming a trigger
 * this client does not know yet still parses (an unknown name never fires),
 * and a malformed map degrades to the compiled-in triggers rather than
 * invalidating the whole config. `toolPayloads`
 * maps a rubric id to whether its classifier window shows artifact-bearing
 * tool payloads; a rubric absent from the map keeps its compiled-in setting,
 * and a malformed map degrades the same way. `multipleArtifacts` maps a
 * rubric id to whether its prompt asks for, and its parser keeps, the
 * `additionalPrs` / `additionalTickets` arrays beyond the single primary
 * artifact slots, with the same absent-key and malformed-map behavior.
 * `reasoningEffort`
 * pairs with `model` and is a plain string for the same reason; the CLI drops
 * a value the model does not support. The remaining string-valued settings
 * are consumed only by the server-side signals-async engine. Backfills run on
 * OpenAI's Flex tier, so `backfillModel` is tried first only when it names a
 * Flex model, and it no longer falls back to `model`. `backfillReasoningEffort`
 * is the effort the backfill runs at: an empty or unsupported value keeps each
 * model's default. `backfillRubrics` lists the rubric ids the backfill runs,
 * independent of the live `triggers` map and rollout gates: absent (or
 * malformed) means every compiled-in backfill rubric, and `[]` means none.
 * `asyncClassifierModels` is the ordered classifier ladder signals-async runs
 * when `asyncNonFlexEnabled` is `"true"`; ids outside the server's
 * signals-async allowlist (the built-in Flex and standard-tier OpenAI
 * ladder) are dropped, and an absent, malformed, or empty list (or the
 * switch off) keeps the built-in ladder.
 * `asyncTailEnabled` (default `"false"`) opts an org into the continuous
 * tail: the signals-async engine follows new sessions, while and after its
 * history sweeps run, only when this is the String `"true"`; any other value (or
 * the default) keeps the org sweeps-only. `asyncTailSessionConcurrency` is
 * the tail's sessions per wave, parsed like `backfillSessionConcurrency`,
 * which bounds the sweeps separately. `asyncFlexRetryBudgetMs` and
 * `asyncFlexRetryBaseDelayMs` are positive integer strings that set how long
 * into a classifier call a Flex-tier model's retry may still be sent and the
 * base of its backoff rungs; empty or malformed values keep the server's
 * defaults, and standard-tier models never read them. `backfillFromDate`
 * is an ISO 8601 date string: the `updatedAt` floor the org's signals-async
 * sweeps cover down to; empty or malformed means all history.
 */
const LocalSignalsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  // Server-derived from org integrations, never trusted from Statsig config.
  issueTracker: z
    .enum([IntegrationType.LINEAR, IntegrationType.JIRA])
    .optional()
    .catch(undefined),
  model: z.string().default(''),
  reasoningEffort: z.string().default(''),
  triggers: z.record(z.string(), z.array(z.string())).catch({}),
  toolPayloads: z.record(z.string(), z.boolean()).catch({}),
  multipleArtifacts: z.record(z.string(), z.boolean()).catch({}),
  backfillModel: z.string().default(''),
  backfillReasoningEffort: z.string().default(''),
  backfillRubrics: z.array(z.string()).optional().catch(undefined),
  asyncClassifierModels: z.array(z.string()).optional().catch(undefined),
  asyncNonFlexEnabled: z.string().default(''),
  backfillSessionConcurrency: z.string().default(''),
  backfillSweepCleanupEnabled: z.string().default(''),
  asyncTailEnabled: z.string().default('false'),
  asyncTailSessionConcurrency: z.string().default(''),
  asyncFlexRetryBudgetMs: z.string().default(''),
  asyncFlexRetryBaseDelayMs: z.string().default(''),
  backfillFromDate: z.string().default(''),
});

/**
 * @deprecated No longer maintained. The compiled-in
 * `FACTORY_ROUTER_CANDIDATE_MODEL_IDS` pool (with its candidate fallbacks) is
 * the source of truth; do not add new consumers or update the Statsig value.
 */
export const FACTORY_ROUTER_CANDIDATES = 'factory_router_candidates' as const;
/**
 * Ordered pool of built-in model IDs the Auto Model router may choose between.
 * Resolved per org server-side; the CLI validates each id against its own model
 * registry, drops unknown or org-disallowed entries, and falls back to the
 * compiled-in default candidate pool when the list is absent, empty, or leaves
 * no usable candidates. Per-candidate metadata (capability card, cost) is
 * derived client-side from the model registry, so only the id list is served.
 */
const FactoryRouterCandidatesSchema = z.object({
  modelIds: z.array(z.string()).default([]),
});

export const SCRIPT_TOOL_MODELS = 'script_tool_models' as const;
/**
 * Model ids eligible for Script. An unlisted model always uses direct tools,
 * whatever mode was requested. A listed model runs tools through Script only
 * by default, or through the explicit tool execution mode the session was
 * given. Built-in ids and custom model ids are matched exactly.
 */
const ScriptToolModelsSchema = z.object({
  models: z.array(z.string()).default([]),
});

export const EXECUTE_RISK_CLASSIFIER_SHADOW =
  'execute_risk_classifier_shadow' as const;
/**
 * Which independent classifier labels Execute-style tool calls for comparison
 * with the acting model's own risk label, and the share of calls it labels.
 * The label is only observed and never enforced. Statsig buckets by org, so
 * `sampleRate` is the only way to sample calls within one org. CLIs that do
 * not know a `classifier` value fail the parse and run none, and CLIs older
 * than `sampleRate` ignore it and label every call. The backend
 * re-parses this config with its own compiled schema: an older backend drops
 * `sampleRate` (so new CLIs label every call) and serves `off` for a
 * `classifier` it does not know. Set `openai_decisions` or a `sampleRate`
 * below 1 only after a backend that knows them is deployed.
 */
const ExecuteRiskClassifierShadowSchema = z.object({
  classifier: z.enum(['off', 'openai_decisions']).default('off'),
  sampleRate: z.number().min(0).max(1).default(1),
});

export const SUB_ORGANIZATION_LIMITS = 'sub_organization_limits' as const;
/**
 * Per-org sub-organization limits, evaluated against the root org so the cap can
 * be raised for specific customers via Statsig targeting. `maxCount` is the
 * number of sub-organizations allowed under one root, excluding the root itself;
 * it defaults to the compiled-in {@link SUB_ORGANIZATION_MAX_COUNT} so behavior
 * is unchanged when the config is absent or misconfigured.
 */
const SubOrganizationLimitsSchema = z.object({
  maxCount: z.number().int().positive().default(SUB_ORGANIZATION_MAX_COUNT),
});

export const OPENCOMPUTE_TEMPLATE = 'opencompute_template' as const;
/** Per-org default template used when creating an OpenCompute computer. */
const OpenComputeTemplateSchema = z.object({
  templateId: z.string().uuid().optional(),
});

/**
 * Retired with the `nested_task_delegation` gate: only clients from before the
 * daemon session pool read it, for the Task caps that gate turns on. Delete
 * the two together; see "Retired Gates Still Served" in docs/feature-flags.md.
 */
export const NESTED_TASK_DELEGATION_LIMITS =
  'nested_task_delegation_limits' as const;

const NESTED_TASK_DELEGATION_DEFAULT_LIMITS = {
  max_depth: 1,
  max_active_descendants_per_root: 5,
  max_active_task_subagents_per_daemon: 10,
} as const;

const NESTED_TASK_DELEGATION_ABSOLUTE_LIMITS = {
  // Keep one root-to-child edge until nested capacity reservation and fair
  // queueing exist. If this ceiling is raised, snapshot max_depth per root so
  // a live config change cannot alter an existing delegation tree.
  max_depth: 1,
  max_active_descendants_per_root: 25,
  max_active_task_subagents_per_daemon: 100,
} as const;

const boundedPositiveInteger = ({
  defaultValue,
  maximum,
}: {
  defaultValue: number;
  maximum: number;
}) =>
  z
    .number()
    .finite()
    .transform((value) => Math.min(maximum, Math.max(1, Math.trunc(value))))
    .default(defaultValue);

const NestedTaskDelegationLimitsSchema = z.object({
  max_depth: boundedPositiveInteger({
    defaultValue: NESTED_TASK_DELEGATION_DEFAULT_LIMITS.max_depth,
    maximum: NESTED_TASK_DELEGATION_ABSOLUTE_LIMITS.max_depth,
  }),
  max_active_descendants_per_root: boundedPositiveInteger({
    defaultValue:
      NESTED_TASK_DELEGATION_DEFAULT_LIMITS.max_active_descendants_per_root,
    maximum:
      NESTED_TASK_DELEGATION_ABSOLUTE_LIMITS.max_active_descendants_per_root,
  }),
  max_active_task_subagents_per_daemon: boundedPositiveInteger({
    defaultValue:
      NESTED_TASK_DELEGATION_DEFAULT_LIMITS.max_active_task_subagents_per_daemon,
    maximum:
      NESTED_TASK_DELEGATION_ABSOLUTE_LIMITS.max_active_task_subagents_per_daemon,
  }),
});

export const MAX_DAEMON_SESSIONS = 'max_daemon_sessions' as const;

export const DEFAULT_MAX_DAEMON_SESSIONS = 50;

/**
 * Ceiling on live sessions (root sessions and Task subagents together) one
 * daemon hosts. A user's `maxDaemonSessions` setting can lower it, never raise
 * it.
 */
const MaxDaemonSessionsSchema = z.object({
  max_sessions: z
    .number()
    .int()
    .positive()
    .default(DEFAULT_MAX_DAEMON_SESSIONS),
});

/**
 * Dynamic config with the free compute settings. Evaluated by the backend
 * per organization only; never sent to clients.
 */
export const FREE_COMPUTE_POLICY = 'free_compute_policy' as const;

export const MULTIPLAYER_AMBIENT_MODE = 'multiplayer_ambient_mode' as const;

/**
 * Thumbs up and down Droid adds to its own proactive answer, and how long
 * after posting it reads the votes back. Off by default; an org turns it on
 * with `enabled: true`.
 */
const AmbientProactiveFeedbackConfigSchema = z.object({
  enabled: z.boolean().default(false),
  readAfterMs: z
    .number()
    .int()
    .positive()
    .max(7 * 24 * 60 * 60_000)
    .default(24 * 60 * 60_000),
});

const AMBIENT_PROACTIVE_FEEDBACK_OFF = {
  ...AmbientProactiveFeedbackConfigSchema.parse({}),
  enabled: false,
};

/**
 * Droid answering top-level channel messages nobody tagged it in. Off by
 * default; watch-only (`shadow`) runs and logs the decision but never posts.
 */
const AmbientProactiveConfigSchema = z.object({
  mode: z.nativeEnum(AmbientMode).default(AmbientMode.Off),
  /** Lowest model confidence on both proactive questions that counts as yes. */
  threshold: z.number().min(0).max(1).default(0.6),
  /** Earlier channel messages the model reads before the newest one. */
  contextMessages: z.number().int().min(0).max(20).default(5),
  timeoutMs: z.number().int().positive().default(10_000),
  /** Older events are late deliveries, such as Slack's retries, and are skipped. */
  maxEventAgeMs: z
    .number()
    .int()
    .positive()
    .default(2 * 60_000),
  /**
   * Its own fallback keeps a bad value from failing proactive replies: it
   * turns off only the feedback.
   */
  feedback: AmbientProactiveFeedbackConfigSchema.default({}).catch(
    AMBIENT_PROACTIVE_FEEDBACK_OFF
  ),
});

const AMBIENT_PROACTIVE_OFF = AmbientProactiveConfigSchema.parse({});

const AmbientSurfaceConfigSchema = z.object({
  mode: z.nativeEnum(AmbientMode).default(AmbientMode.Off),
  /** Lowest model confidence that the message is for Droid that counts as yes. */
  threshold: z.number().min(0).max(1).default(0.5),
  timeoutMs: z.number().int().positive().default(10_000),
  /** Earlier messages the model reads before the newest one. */
  contextMessages: z.number().int().min(5).max(10).default(8),
  /** Idle time after which Droid needs an @mention again in a conversation. */
  idleTtlMs: z
    .number()
    .int()
    .positive()
    .default(24 * 60 * 60_000),
  /**
   * Read by Slack and Teams. Its own fallback keeps a bad value from
   * failing the whole config: it turns off proactive replies, not thread
   * replies.
   */
  proactive: AmbientProactiveConfigSchema.default({}).catch(
    AMBIENT_PROACTIVE_OFF
  ),
});

/** Multiplayer sessions in the Factory app. */
const AppSurfaceConfigSchema = AmbientSurfaceConfigSchema.extend({
  threshold: AmbientSurfaceConfigSchema.shape.threshold
    .removeDefault()
    .default(0.3),
  /**
   * Whether a message ambient mode holds gets the notice clients draw the
   * eye under it from. On unless the org turns it off: the session worker
   * then never stores the notice, so no app version shows it; Droid still
   * reads the held message as not meant for it, and an @mention still gets
   * a reply.
   */
  showNotices: z.boolean().default(true),
});

/**
 * The Workstreams orchestrator's surface. Unsure answers wake it, so its
 * threshold is low; its timeout is short because a wake waits on it. An
 * agent's message it defers waits at most `maxDeferralMs`, and at most
 * `maxDeferred` wait at once.
 */
const WorkstreamSurfaceConfigSchema = AmbientSurfaceConfigSchema.omit({
  idleTtlMs: true,
  proactive: true,
}).extend({
  threshold: AmbientSurfaceConfigSchema.shape.threshold
    .removeDefault()
    .default(0.3),
  timeoutMs: AmbientSurfaceConfigSchema.shape.timeoutMs
    .removeDefault()
    .default(3_000),
  contextMessages: AmbientSurfaceConfigSchema.shape.contextMessages
    .removeDefault()
    .default(6),
  maxDeferred: z.number().int().positive().default(3),
  /** At most the longest delay a timer accepts; a longer one fires at once. */
  maxDeferralMs: z
    .number()
    .int()
    .positive()
    .max(2_147_483_647)
    .default(15 * 60_000),
});

/**
 * Ambient mode lets Droid decide whether a group-conversation message is meant
 * for it without an @mention. Resolved per organization on the server and
 * served to the CLI through /api/feature-flags, which gates app sessions in
 * the session worker. Any invalid field outside `proactive` fails the whole
 * parse, so a misconfigured value turns ambient mode off on every surface
 * rather than running with a partial config.
 */
const MultiplayerAmbientModeSchema = z.object({
  model: z.nativeEnum(DecisionModelId).default(DecisionModelId.Gpt6Luna),
  surfaces: z
    .object({
      [AmbientSurface.Slack]: AmbientSurfaceConfigSchema.default({}),
      [AmbientSurface.Teams]: AmbientSurfaceConfigSchema.default({}),
      [AmbientSurface.GoogleChat]: AmbientSurfaceConfigSchema.default({}),
      [AmbientSurface.App]: AppSurfaceConfigSchema.default({}),
      [AmbientSurface.Workstream]: WorkstreamSurfaceConfigSchema.default({}),
    })
    .default({}),
});

/**
 * Backend-only switch for the connector read cache: `ttlMs` is how long a
 * read-only connector tool result is reused and identical in-flight calls are
 * shared. 0, the default when the config is missing or Statsig is
 * unavailable, turns the cache off.
 */
export const CONNECTOR_READ_CACHE_CONFIG =
  'connector_read_cache_config' as const;
/** Keeps a misconfigured TTL from serving minutes-old third-party reads. */
export const CONNECTOR_READ_CACHE_MAX_TTL_MS = 60_000;
const ConnectorReadCacheConfigSchema = z.object({
  ttlMs: z
    .number()
    .finite()
    .transform((value) =>
      Math.min(CONNECTOR_READ_CACHE_MAX_TTL_MS, Math.max(0, Math.trunc(value)))
    )
    .default(0),
});

/**
 * Backend-only billing tuning value; see `getNewOrgFiveHourLimitMultiplier`.
 * The Statsig key is deliberately opaque because this module ships in clients.
 * The multiplier must be at least 0.01 so a misconfigured value cannot floor a
 * token limit to zero; anything else falls back to the default of 1.
 */
export const NEW_ORG_FIVE_HOUR_LIMIT_MULTIPLIER = 'billing_tuning_b2' as const;
const NewOrgFiveHourLimitMultiplierSchema = z.object({
  multiplier: z.number().finite().min(0.01).default(1),
});

export const DYNAMIC_CONFIG_SCHEMAS = {
  [OPENAI_PSP_TERMS_CONFIG]: OpenAiPspTermsConfigSchema,
  [NESTED_TASK_DELEGATION_LIMITS]: NestedTaskDelegationLimitsSchema,
  [MAX_DAEMON_SESSIONS]: MaxDaemonSessionsSchema,
  [OPENCOMPUTE_TEMPLATE]: OpenComputeTemplateSchema,
  [SUB_ORGANIZATION_LIMITS]: SubOrganizationLimitsSchema,
  [FACTORY_ROUTER_CANDIDATES]: FactoryRouterCandidatesSchema,
  [SCRIPT_TOOL_MODELS]: ScriptToolModelsSchema,
  [EXECUTE_RISK_CLASSIFIER_SHADOW]: ExecuteRiskClassifierShadowSchema,
  [LOCAL_SIGNALS_CLASSIFIER]: LocalSignalsConfigSchema,
  [LOCAL_SIGNALS_CONFIG]: LocalSignalsConfigSchema,
  [ALLOWED_DROID_MODE_TOOLS]: AllowedDroidModeToolsSchema,
  [FACTORY_PSA_BANNER]: FactoryPsaBannerSchema,
  [SMALL_APP_ANNOUNCEMENT]: SmallAppAnnouncementSchema,
  [LARGE_APP_ANNOUNCEMENT]: LargeAppAnnouncementSchema,
  [NEW_SESSION_GREETING]: NewSessionGreetingSchema,
  [MODEL_DEPRECATIONS]: ModelDeprecationsSchema,
  [DEFAULT_MODEL_OVERRIDE]: DefaultModelOverrideSchema,
  [BANNED_SUBSTRINGS]: BannedSubstringsSchema,
  [PROXY_BANNED_TOOL_NAMES]: ProxyBannedToolNamesSchema,
  [PROXY_SYSTEM_SLOT_IDENTITY_LINES]: ProxySystemSlotIdentityLinesSchema,
  [MIN_IDE_EXTENSION_VERSION]: MinIdeExtensionVersionSchema,
  [MAX_STANDARD_OVERAGE_LIMIT_OVERRIDE]: MaxStandardOverageLimitOverrideSchema,
  [DESKTOP_VERSION_REQUIREMENTS]: DesktopVersionRequirementsSchema,
  [IOS_VERSION_REQUIREMENTS]: IosVersionRequirementsSchema,
  [CLI_DEFAULT_SETTINGS]: ManagedSettingsSchema,
  [FACTORY_CLI_BANNER]: FactoryCliBannerSchema,
  [MIN_CLI_VERSION]: MinCliVersionSchema,
  [PROVIDER_ROUTING]: ProviderRoutingOrderingSchema,
  [PROVIDER_ROUTING_ANTHROPIC]: ProviderRoutingConfigSchema,
  [PROVIDER_ROUTING_OPENAI]: ProviderRoutingConfigSchema,
  [PROVIDER_ROUTING_DROID_CORE]: ProviderRoutingConfigSchema,
  [IP_OWNERSHIP_CLAIMS]: IpOwnershipClaimsSchema,
  [MULTI_IP_OWNERSHIP]: MultiIpOwnershipSchema,
  [BACKEND_EGRESS_IPS]: BackendEgressIpsSchema,
  [FREE_COMPUTE_POLICY]: FreeComputePolicySchema,
  [MULTIPLAYER_AMBIENT_MODE]: MultiplayerAmbientModeSchema,
  [CONNECTOR_READ_CACHE_CONFIG]: ConnectorReadCacheConfigSchema,
  [NEW_ORG_FIVE_HOUR_LIMIT_MULTIPLIER]: NewOrgFiveHourLimitMultiplierSchema,
} as const;
