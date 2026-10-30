import { z } from 'zod';

import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';

import {
  FreeComputePolicySchema,
  ProviderRoutingOrderingSchema,
} from './schema';
import { SUB_ORGANIZATION_MAX_COUNT } from '../api/organization/sub-organizations/constants';
import { IntegrationType } from '../integrations/enums';
import { FactoryTier } from '../organization/enums';
import { ManagedSettingsSchema } from '../settings/schema';
import { FactoryRegion } from '../shared/enums';

import type { FactoryExperiment, FactoryFeatureFlag } from './types';

export const FEATURE_FLAG_ENABLED_EXPLANATION =
  'Determines whether the feature flag is enabled for your user. When not overriden, this value is determined by statsig.';
export const FEATURE_FLAG_OVERRIDE_EXPLANATION =
  'Determines whether to override the feature flag value returned by statsig. This will only affect your user on this browser/device combo.';

const FACTORY_FEATURE_FLAG_DEFINITIONS = {
  DaemonCgroupIsolation: {
    displayName: 'Managed E2B Daemon Cgroup Isolation',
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
  DisableV0IpAllowlist: {
    displayName: 'Disable Org IP Allowlist on v0 API Routes',
    statsigName: 'disable_v0_ip_allowlist',
    defaultValue: false,
  },
  WorkspacesEnabled: {
    displayName: 'Cloud Workspaces (Sandboxes)',
    statsigName: 'workspaces_enabled',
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
  AnalyticsDashboards: {
    displayName: 'Analytics Dashboards',
    statsigName: 'analytics_dashboards',
    defaultValue: false,
  },
  AgentEffectivenessReport: {
    displayName: 'Agent Effectiveness Report',
    statsigName: 'agent_effectiveness_report',
    defaultValue: false,
  },
  AdvancedAnalytics: {
    displayName: 'Advanced Analytics',
    statsigName: 'advanced_analytics',
    defaultValue: false,
  },
  // Preview of the Analytics API exports: GET /api/v1/analytics/session-attribution
  // (the list route only; its /projects, /intents, /spend and /me siblings serve the
  // product UI and do not check this gate), GET /api/v1/analytics/prs,
  // GET /api/v1/analytics/projects and GET /api/v1/analytics/tickets. Off → the gated
  // routes answer 404 so the preview is invisible to every org not allowlisted in
  // Statsig. Requires AdvancedAnalytics to be on as well.
  AdvancedAnalyticsApi: {
    displayName: 'Advanced Analytics API',
    statsigName: 'advanced_analytics_api',
    defaultValue: false,
  },
  // Preview of GET /api/v1/analytics/cost/by-user-trigger, which splits each
  // billed user's spend by the person who triggered it. Off → the route answers
  // 404, so it stays invisible to every org not allowlisted in Statsig.
  DelegationUserTriggerAnalytics: {
    displayName: 'Delegation User Trigger Analytics',
    statsigName: 'delegation_user_trigger_analytics',
    defaultValue: false,
  },
  AgentEffectivenessWorkRoleFilter: {
    displayName: 'Agent Effectiveness Work Role Filter',
    statsigName: 'agent_effectiveness_work_role_filter',
    defaultValue: false,
  },
  SignalsAsync: {
    displayName: 'Signals Async',
    statsigName: 'signals_async',
    defaultValue: false,
  },
  SignalsAsyncPrem: {
    displayName: 'Signals Async Prem Inputs',
    statsigName: 'signals_async_prem',
    defaultValue: false,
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
  MuseSpark13: {
    displayName: 'Muse Spark 1.3',
    statsigName: 'muse_spark_1_3',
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
  DeepSeekV41Flash1017: {
    displayName: 'DeepSeek V4.1 Flash 1017 (Droid Core)',
    statsigName: 'deepseek_v4_1_flash_1017',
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
  LogFailedLLMRequestsToS3: {
    displayName: 'Log Failed LLM Requests to S3',
    statsigName: 'log_failed_llm_requests_to_s3',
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
  UltraPlan: {
    displayName: 'Ultra Plan',
    statsigName: 'ultra_plan',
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
  SelfServeExplicitOptInDefaultAllow: {
    displayName: 'Self-Serve Explicit Opt-In Default Allow',
    statsigName: 'self_serve_explicit_opt_in_default_allow',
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
  OpenComputeBuildWarmingPublisher: {
    displayName: 'OpenCompute Build Warming Publisher',
    statsigName: 'opencompute_build_warming_publisher',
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
  /** Moves managed-settings checks to capable Prem deployments with an authoritative source. */
  PremLocalManagedSettingsPolicy: {
    displayName: 'Prem Local Managed Settings Policy',
    statsigName: 'prem_local_managed_settings_policy',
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
  DisablePremSessionFirestoreMirroring: {
    displayName: 'Disable Prem Session Firestore Mirroring',
    statsigName: 'disable_prem_session_firestore_mirroring',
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
   * progress watchdogs (`stream-deadline.ts`); off keeps every stream at 600s.
   * Prem reads the backend's value from its managed inference context.
   */
  LlmProxyExtendedStreamDeadline: {
    displayName: 'LLM Proxy Extended Stream Deadline',
    statsigName: 'llm_proxy_extended_stream_deadline',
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
  // Delegation app setup and credentials only; OAuth integrations are independent.
  JiraForgeSystemTokens: {
    displayName: 'Jira Forge System Tokens',
    statsigName: 'jira_forge_system_tokens',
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
  DelegationSharedSessions: {
    displayName: 'Delegation Shared Sessions',
    statsigName: 'delegation_shared_sessions',
    defaultValue: false,
  },
  // Routes persistent remote delegation pools through the Prem capacity queue
  // instead of the Firestore slot ledger; targeted by org id.
  DelegationCapacityQueue: {
    displayName: 'Delegation Capacity Queue',
    statsigName: 'delegation_capacity_queue',
    defaultValue: false,
  },
  // Makes Prem the authority for an org's agent profiles instead of the
  // Firestore remoteDelegationConfigs documents; targeted by org id.
  AgentProfilesPremAuthority: {
    displayName: 'Agent Profiles Prem Authority',
    statsigName: 'agent_profiles_prem_authority',
    defaultValue: false,
  },
  AutomationRunOutcomeRule: {
    displayName: 'Automation Run Outcome Rule',
    statsigName: 'automation_run_outcome_rule',
    defaultValue: false,
  },
  // Forwards GitHub events on agent-created PRs back to the creating session.
  PrAutofix: {
    displayName: 'PR Auto-fix',
    statsigName: 'pr_autofix',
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
   * Lets an automation deliver every run into one existing session
   * (`targetSessionId`) instead of starting a new session per run. While
   * off, create and edit reject the field.
   */
  AutomationSharedSessionDelivery: {
    displayName: 'Automation Shared Session Delivery',
    statsigName: 'automation_shared_session_delivery',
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
   * Opens links to a session, automation, Software Factory change or
   * workstream, or wiki run in the desktop app: a browser tab hands them off
   * while the user's "Open links in the desktop app" preference is on, and
   * the desktop app opens them in place instead of in the browser.
   */
  OpenSharedLinksInDesktop: {
    displayName: 'Open Shared Links in Desktop',
    statsigName: 'open_shared_links_in_desktop',
    defaultValue: false,
  },
  /** Sidebar "Customize" page that groups skills, connectors, and plugins. */
  CustomizePage: {
    displayName: 'Customize Page',
    statsigName: 'customize_page',
    defaultValue: false,
  },
  SoftwareFactory: {
    displayName: 'Software Factory',
    statsigName: 'software_factory',
    defaultValue: false,
  },
  SoftwareFactoryV2: {
    displayName: 'Software Factory V2',
    statsigName: 'software_factory_v2',
    defaultValue: false,
  },
  SoftwareFactoryV2Backend: {
    displayName: 'Software Factory V2 Backend',
    statsigName: 'software_factory_v2_backend',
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
  SoftwareFactoryExecutionApi: {
    displayName: 'Software Factory Execution API',
    statsigName: 'software_factory_execution_api',
    defaultValue: false,
  },
  ExperimentLedger: {
    displayName: 'Experiment Ledger',
    statsigName: 'experiment_ledger',
    defaultValue: false,
  },
  SlackPullRequestCiMonitoringPrompt: {
    displayName: 'Slack Pull Request CI Monitoring Prompt',
    statsigName: 'slack_pull_request_ci_monitoring_prompt',
    defaultValue: false,
  },
  CommunicationPromptV2: {
    displayName: 'Communication Prompt V2',
    statsigName: 'communication_prompt_v2',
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
  SubagentsRemoteExecution: {
    displayName: 'Subagents Remote Execution',
    statsigName: 'subagents_remote_execution',
    defaultValue: false,
  },
  NestedTaskDelegation: {
    displayName: 'Nested Task Delegation',
    statsigName: 'nested_task_delegation',
    defaultValue: false,
  },
  CliIncrementalRendering: {
    displayName: 'CLI Incremental Rendering',
    statsigName: 'cli_incremental_rendering',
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
   * Lets a Missions 2.0 orchestrator turn Ledger on with /migrate and shows
   * the /migrate hint in the mission intro. A mission that already runs with
   * Ledger keeps it, and shows it, either way.
   */
  MissionLedger: {
    displayName: 'Mission Ledger',
    statsigName: 'mission_ledger',
    defaultValue: false,
  },
  /**
   * Removes Missions (1.0 and 2.0) from the CLI TUI and hides Mission Control
   * and every Missions entry point in the web and desktop apps. Off, missing,
   * or unavailable = Missions shown. Overrides `missions_v2` while on. Hides
   * client entry points only; existing mission sessions stay openable and
   * running missions are not stopped.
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
   * Listeners: long-running agents inside Missions 2.0 that poll sources and
   * spawn an agent per item, tracked by `listenerId` on mission session tags.
   * Replaces the Software Factory workstream entry points while on.
   */
  Listeners: {
    displayName: 'Listeners',
    statsigName: 'workstreams_v2',
    defaultValue: false,
  },
  OneHourAnthropicCaching: {
    displayName: '1hr Anthropic Caching',
    statsigName: 'one_hour_anthropic_caching',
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
  BedrockByok: {
    displayName: 'Bedrock BYOK Custom Models',
    statsigName: 'bedrock_byok',
    defaultValue: false,
  },
  /**
   * Bedrock BYOK clients authenticate only with the resolved config, ignoring
   * auth variables in process.env. Off = the SDKs may still apply them, and
   * the first such request per client logs a warning.
   */
  BedrockPinConfiguredAuth: {
    displayName: 'Bedrock Pin Configured Auth',
    statsigName: 'bedrock_pin_configured_auth',
    defaultValue: false,
  },
  BuildIosAppsSkill: {
    displayName: 'Build iOS Apps Skill',
    statsigName: 'build_ios_apps_skill',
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
  DisableSlackAutoRunRetryBudget: {
    displayName: 'Disable Slack Auto-Run Retry Budget',
    statsigName: 'disable_slack_auto_run_retry_budget',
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
   */
  FactoryRouterTaskCostWeights: {
    displayName: 'Auto Model Task Cost Weights',
    statsigName: 'alloy_task_cost_weights',
    defaultValue: false,
  },
  ChatComposerV3: {
    displayName: 'Chat Composer V3',
    statsigName: 'chat_composer_v3',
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
  AdvancedPermissionsUi: {
    displayName: 'Advanced Permissions UI',
    statsigName: 'advanced_permissions_ui',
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
    displayName: 'Decision Models (Jev)',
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
  // Kill switch of the PR risk assessment workflow, evaluated by
  // `GET /api/internal/pr-risk/judge`. Off means no judge runs and no comment
  // or review is touched. Off in code so a Statsig outage assesses nothing
  // rather than everything. Also gates the `pr-risk-assessment` builtin skill
  // in the CLI.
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
  // branch or pull request status. It also keeps the sidebar's default
  // section order and navigation buttons, ignores any saved layout and custom
  // sections, and hides the sidebar's Edit mode, the row menu's Move to
  // Section and Remove from Section, and the + on custom section headers.
  SessionSidebarFields: {
    displayName: 'Session Sidebar Fields',
    statsigName: 'session_sidebar_fields',
    defaultValue: false,
  },
  // Off leaves the Mentioned and Outputs sections out of the session
  // environment panel, keeps the Environment header a static label, and stops
  // recorded artifacts from making the panel available outside a repository.
  // In the CLI, off stops recording links the user typed.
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
  // Per-org rollout of the empty new-session setup: the web environment setup
  // card, desktop repo picker, SCM connect card, role starter suggestions, and
  // the setup welcome message. Off, the new-session screen matches the
  // pre-setup layout; the first-run role pick still applies.
  OnboardingEnvironmentSetup: {
    displayName: 'Onboarding Environment Setup',
    statsigName: 'onboarding_environment_setup',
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
  // Launched in production; authentication, computer access, region, path,
  // size, and overwrite protections remain enforced. Static true first ships
  // in #19342 (2026-08-27), alongside Desktop v0.162.1; older clients keep the
  // launched compatibility value.
  ComputerFileTransfer: {
    displayName: 'Computer File Transfer',
    statsigName: 'computer_file_transfer',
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
  // Conjure is the only dashboard transport now that the Lakebed capsule is
  // retired, so the gate is gone from the code. Clients shipped while it was
  // live still ask for it, and Droid computers pin their binary rather than
  // auto-updating, so a missing answer would leave them reading the compiled
  // `false` and silently skipping `dashboard-publish`. Drop this entry once
  // no released client references the flag.
  SoftwareFactoryConjureDashboard: {
    displayName: 'Software Factory Conjure Dashboard',
    statsigName: 'software_factory_conjure_dashboard',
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

// Dynamic Config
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
});

const MinIdeExtensionVersionSchema = z.object({
  version: z.string().default('0.2.0'),
});

const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;

const WorkspaceRebuildCutoffSchema = z.object({
  // Unix timestamp in milliseconds - workspaces built before this need rebuild
  // Default: 60 days ago
  cutoffMilliseconds: z.number().default(Date.now() - SIXTY_DAYS_MS),
});

const PerUserSandboxLimitsSchema = z.record(
  z.nativeEnum(FactoryTier),
  z.number().int().positive().default(20)
);

const ALLOWED_DROID_MODE_TOOLS = 'allowed_droid_mode_tools' as const;
export const FACTORY_PSA_BANNER = 'factory_psa_banner' as const;
export const SMALL_APP_ANNOUNCEMENT = 'small_app_announcement' as const;
export const LARGE_APP_ANNOUNCEMENT = 'large_app_announcement' as const;
export const MODEL_DEPRECATIONS = 'model_deprecations' as const;
const DEFAULT_MODEL_OVERRIDE = 'default_model_override' as const;
export const BANNED_SUBSTRINGS = 'banned_substrings' as const;
export const MIN_IDE_EXTENSION_VERSION = 'min_ide_extension_version' as const;
export const WORKSPACE_REBUILD_CUTOFF_UTC_MILLISECONDS =
  'workspace_rebuild_cutoff_utc_milliseconds' as const;
export const PER_USER_SANDBOX_LIMITS =
  'per_user_sandbox_limits_by_tier' as const;
export const MAX_STANDARD_OVERAGE_LIMIT_OVERRIDE =
  'max_standard_overage_limit_override' as const;
export const DESKTOP_VERSION_REQUIREMENTS =
  'desktop_version_requirements' as const;
export const CLI_DEFAULT_SETTINGS = 'cli_default_settings' as const;
export const FACTORY_CLI_BANNER = 'factory_cli_banner' as const;
const DesktopVersionRequirementsSchema = z.object({
  minimumVersion: z.string().default('0.0.0'),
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
 * docs/feature-flags.md. An empty `rubric` selects the default rubric set.
 * `triggers` maps a rubric id (e.g. `intent_completeness`) to the triggers it
 * runs on: a listed rubric runs on exactly the listed triggers, including ones
 * outside its compiled-in defaults (e.g. `session_end`), a rubric absent from
 * the map keeps its compiled-in triggers, and `[]` turns it off. Trigger names
 * are plain strings so a map naming a trigger this client does not know yet
 * still parses (an unknown name never fires), and a malformed map degrades to
 * the compiled-in triggers rather than invalidating the whole config. `toolPayloads`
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
 * signals-async allowlist (Flex and standard-tier OpenAI, Anthropic Haiku,
 * GLM Flash) are dropped, and an absent, malformed, or empty list (or the
 * switch off) keeps the built-in Flex-only ladder.
 * `asyncTailEnabled` (default `"false"`) opts an org into the continuous
 * tail: once its history sweeps complete, the signals-async engine follows
 * new sessions only when this is the String `"true"`; any other value (or
 * the default) keeps the org sweeps-only. `asyncFlexRetryBudgetMs` and
 * `asyncFlexRetryBaseDelayMs` are positive integer strings that set how long
 * into a classifier call a Flex-tier model's retry may still be sent and the
 * base of its backoff rungs; empty or malformed values keep the server's
 * defaults, and standard-tier models never read them.
 * `serviceTier` is deprecated and no longer read.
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
  rubric: z.string().default(''),
  triggers: z.record(z.string(), z.array(z.string())).catch({}),
  // Server-derived: the trigger reasons this backend's persist route accepts,
  // never trusted from Statsig config. Older backends omit it.
  supportedTriggers: z.array(z.string()).catch([]),
  toolPayloads: z.record(z.string(), z.boolean()).catch({}),
  multipleArtifacts: z.record(z.string(), z.boolean()).catch({}),
  serviceTier: z.string().default(''),
  backfillModel: z.string().default(''),
  backfillReasoningEffort: z.string().default(''),
  backfillRubrics: z.array(z.string()).optional().catch(undefined),
  asyncClassifierModels: z.array(z.string()).optional().catch(undefined),
  asyncNonFlexEnabled: z.string().default(''),
  backfillSessionConcurrency: z.string().default(''),
  backfillSweepCleanupEnabled: z.string().default(''),
  asyncTailEnabled: z.string().default('false'),
  asyncFlexRetryBudgetMs: z.string().default(''),
  asyncFlexRetryBaseDelayMs: z.string().default(''),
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

export const NESTED_TASK_DELEGATION_LIMITS =
  'nested_task_delegation_limits' as const;

export const NESTED_TASK_DELEGATION_DEFAULT_LIMITS = {
  max_depth: 1,
  max_active_descendants_per_root: 5,
  max_active_task_subagents_per_daemon: 10,
} as const;

export const NESTED_TASK_DELEGATION_ABSOLUTE_LIMITS = {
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

/**
 * Dynamic config with the free compute settings. Evaluated by the backend
 * per organization only; never sent to clients.
 */
export const FREE_COMPUTE_POLICY = 'free_compute_policy' as const;

export const DYNAMIC_CONFIG_SCHEMAS = {
  [NESTED_TASK_DELEGATION_LIMITS]: NestedTaskDelegationLimitsSchema,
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
  [MODEL_DEPRECATIONS]: ModelDeprecationsSchema,
  [DEFAULT_MODEL_OVERRIDE]: DefaultModelOverrideSchema,
  [BANNED_SUBSTRINGS]: BannedSubstringsSchema,
  [MIN_IDE_EXTENSION_VERSION]: MinIdeExtensionVersionSchema,
  [WORKSPACE_REBUILD_CUTOFF_UTC_MILLISECONDS]: WorkspaceRebuildCutoffSchema,
  [PER_USER_SANDBOX_LIMITS]: PerUserSandboxLimitsSchema,
  [MAX_STANDARD_OVERAGE_LIMIT_OVERRIDE]: MaxStandardOverageLimitOverrideSchema,
  [DESKTOP_VERSION_REQUIREMENTS]: DesktopVersionRequirementsSchema,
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
} as const;
