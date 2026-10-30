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
  ComputeDeploymentChange = 'compute_deployment_change',
  ComputerSecretsChange = 'computer_secrets_change',
  OrganizationMonthlyUsageSettingsChange = 'organization_monthly_usage_settings_change',
  DelegationActivity = 'delegation_activity',
  AgentProfileChange = 'remote_delegation_config_change',
  AgentReadinessReportChange = 'agent_readiness_report_change',
  SandboxEnvironmentChange = 'sandbox_environment_change',
}
