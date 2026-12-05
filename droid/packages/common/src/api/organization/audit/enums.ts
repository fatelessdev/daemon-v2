export enum AuditSource {
  Scim = 'scim',
  WebSettingsUsage = 'web_settings_usage',
  WebSettingsMembers = 'web_settings_members',
  WebSettingsApiKeys = 'web_settings_api_keys',
  WebSettingsServiceAccounts = 'web_settings_service_accounts',
  WebSettingsIntegrations = 'web_settings_integrations',
  WebSettingsOrg = 'web_settings_org',
  WebSettingsBilling = 'web_settings_billing',
  WebSettingsAdminConsole = 'web_settings_admin_console',
  WebAnalyticsReadiness = 'web_analytics_readiness',
  PublicApiV0 = 'public_api_v0',
  OpenComputeEnrollment = 'opencompute_enrollment',
  WorkosEvent = 'workos_event',
  Admin = 'admin',
  LlmProxy = 'llm_proxy',
  Delegation = 'delegation',
  ContextSpaces = 'context_spaces',
  Workstreams = 'workstreams',
  Onboarding = 'onboarding',
  /** A tool call an agent session made for its principal. */
  Session = 'session',
  SessionStorage = 'session_storage',
  ScmStorage = 'scm_storage',
  Automations = 'automations',
}

/** Shared intent vocabulary for hosted and native IntegrationChange records. */
export enum IntegrationIntent {
  Connected = 'connected',
  Disconnected = 'disconnected',
  Configured = 'configured',
  AvailabilityChanged = 'availability_changed',
  Refreshed = 'refreshed',
}

/** Detailed nonsecret operation; IntegrationIntent remains the public category. */
export enum ScmCredentialOperation {
  AuthorizationStarted = 'authorization_started',
  AuthorizationClaimed = 'authorization_claimed',
  AuthorizationReleased = 'authorization_released',
  Connected = 'connected',
  Refreshed = 'refreshed',
  Disconnected = 'disconnected',
}

/**
 * Owner-facing vocabulary for the scope an audit event applies to. Backend
 * payloads spell this concept differently per event type (`IntegrationScope`
 * is `org` / `user`, `UserLimitScope` is `global` / `individual`), so the
 * audit log query maps a single `AuditScope` onto the payload values it
 * covers.
 */
export enum AuditScope {
  Organization = 'organization',
  User = 'user',
}

/** Whether an integration audit applies to the org or one user's connection. */
export enum IntegrationScope {
  Org = 'org',
  User = 'user',
}

/** Stable public problem codes shared by audit ingress, Prem and the UI. */
export enum AuditLogErrorCode {
  CursorRestartRequired = 'audit_cursor_restart_required',
  AuthorityUnavailable = 'audit_authority_unavailable',
  CaptureUnavailable = 'audit_capture_unavailable',
  HostingUnavailable = 'audit_hosting_unavailable',
  ScopeUnavailable = 'audit_scope_unavailable',
  ListingBudgetExceeded = 'audit_listing_budget_exceeded',
  ListingUnavailable = 'audit_listing_unavailable',
}

/** Why a GitHub App installation was detached from an organization. */
export enum GithubInstallationDetachReason {
  /** A manager removed it in Factory; it stays installed on GitHub. */
  Removed = 'removed',
  /** It was uninstalled or deleted on GitHub. */
  Uninstalled = 'uninstalled',
}

/** Sort direction of the employee support audit listing. */
export enum AuditLogOrder {
  Asc = 'asc',
  Desc = 'desc',
}

/** Server-resolved organization selection, including a one-org merged view. */
export enum AuditLogSelection {
  Own = 'own',
  Selected = 'selected',
  All = 'all',
}

/**
 * Sub-discriminator for `UserLimitChange` audit payloads: whether the changed
 * limit applies org-wide (`Global`), to a single user (`Individual`), or to
 * the members of one synced directory group (`Group`).
 */
export enum UserLimitScope {
  Global = 'global',
  Individual = 'individual',
  Group = 'group',
}

export enum AuditEventType {
  UserLifecycleChange = 'user_lifecycle_change',
  UserLimitChange = 'user_limit_change',
  MembershipChange = 'membership_change',
  ApiKeyLifecycleChange = 'api_key_lifecycle_change',
  ServiceAccountChange = 'service_account_change',
  IntegrationChange = 'integration_change',
  OrganizationLifecycleChange = 'organization_lifecycle_change',
  ManagedSettingsChange = 'managed_settings_change',
  ComplianceSettingsChange = 'compliance_settings_change',
  OrganizationSecuritySettingsChange = 'organization_security_settings_change',
  AnalyticsSettingsChange = 'analytics_settings_change',
  ConnectorAvailabilityChange = 'connector_availability_change',
  ConnectorToolInvoked = 'connector_tool_invoked',
  McpToolInvoked = 'mcp_tool_invoked',
  UserMcpServerChange = 'user_mcp_server_change',
  ComputeDeploymentChange = 'compute_deployment_change',
  ComputerSecretsChange = 'computer_secrets_change',
  ComputerProvisioningChange = 'computer_provisioning_change',
  OrganizationMonthlyUsageSettingsChange = 'organization_monthly_usage_settings_change',
  DelegationActivity = 'delegation_activity',
  AgentProfileChange = 'remote_delegation_config_change',
  AgentReadinessReportChange = 'agent_readiness_report_change',
  AgentReadinessCriterionChange = 'agent_readiness_criterion_change',
  SandboxEnvironmentChange = 'sandbox_environment_change',
  ContextSpaceMemberChange = 'context_space_member_change',
  /** A shared folder and everything stored in it were permanently deleted. */
  ContextSpaceDelete = 'context_space_delete',
  WorkstreamOwnershipTransfer = 'workstream_ownership_transfer',
  ComputerOwnerTransfer = 'computer_owner_transfer',
  ComputerCreated = 'computer_created',
  AutomationOwnerTransfer = 'automation_owner_transfer',
  AutomationRunRequested = 'automation_run_requested',
  WorkstreamMemberInvite = 'workstream_member_invite',
  WorkstreamMemberStart = 'workstream_member_start',
  WorkstreamMemberRemove = 'workstream_member_remove',
  WorkstreamMemberLeave = 'workstream_member_leave',
  SessionMemberInviteCreate = 'session_member_invite_create',
  SessionMemberInviteAccept = 'session_member_invite_accept',
  SessionMemberInviteDecline = 'session_member_invite_decline',
  SessionMemberInviteCancel = 'session_member_invite_cancel',
  SessionMemberInviteRoleChange = 'session_member_invite_role_change',
  SessionMemberInviteResend = 'session_member_invite_resend',
  /** A pending session invitation was automatically voided by the system; it has no actor. */
  SessionMemberInviteVoid = 'session_member_invite_void',
  /** A pending session invitation expired after its TTL elapsed; it has no actor. */
  SessionMemberInviteExpire = 'session_member_invite_expire',
  SessionMemberRoleChange = 'session_member_role_change',
  SessionLinkRoleChange = 'session_link_role_change',
  SessionMemberLinkJoin = 'session_member_link_join',
  /** A reply in a session's chat thread made the person a member; it has no actor. */
  SessionMemberThreadJoin = 'session_member_thread_join',
  ProviderCredentialChange = 'provider_credential_change',
  SessionCreated = 'session_created',
  SessionSurfaceSyncChange = 'session_surface_sync_change',
  DirectoryGroupChange = 'directory_group_change',
  /** Setting, changing or removing a workstream's FSC limit, directly or by approving a request. */
  WorkstreamLimitChange = 'workstream_limit_change',
  DatasetChange = 'dataset_change',
  /**
   * A read by an org key role (SessionMetadata reporting or Agent Hub Read).
   * Owners see names and IDs only, never what was read.
   */
  OrgKeyRoleRead = 'purpose_bound_api_key_read',
  /**
   * An Agent Hub Respond or Approve command and its outcome. Owners see names
   * and IDs only; the Hub user is the caller's unverified assertion.
   */
  OrgKeyRoleCommand = 'org_key_role_command',
  /** A member connected or disconnected their own MCP OAuth grant in Prem. */
  McpOAuthConnectionChange = 'mcp_oauth_connection_change',
  /** An admin set, changed or deleted the OAuth client of an MCP server in Prem. */
  McpOAuthClientChange = 'mcp_oauth_client_change',
}

/**
 * Prepared and Promoted record a database-stored revision being staged as
 * noncurrent or promoted to current. Activated and Abandoned record the
 * operator's outcome for an applied proposal, as Prem observed it.
 */
export enum ProviderCredentialAuditAction {
  Prepared = 'prepared',
  Promoted = 'promoted',
  Activated = 'activated',
  Abandoned = 'abandoned',
}

/** SCIM Group changes an identity provider pushed, with member counts only. */
export enum DirectoryGroupAuditAction {
  Created = 'created',
  Updated = 'updated',
  Deleted = 'deleted',
}

export enum DatasetAuditAction {
  Archived = 'archived',
  Renamed = 'renamed',
}

/** Native custom-criterion configuration changes, without definition contents. */
export enum AgentReadinessCriterionAuditAction {
  Created = 'created',
  Updated = 'updated',
  Deleted = 'deleted',
}
