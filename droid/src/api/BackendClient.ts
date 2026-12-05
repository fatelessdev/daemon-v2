import { BackendRoute } from '@factory/common/api/backend';
import { LlmProxyPath } from '@factory/common/api/llm-proxy';
import { McpCatalogPath } from '@factory/common/api/mcp-catalog';
import { McpOAuthVaultPath } from '@factory/common/api/mcp-oauth-vault';
import { UserMcpServersPath } from '@factory/common/api/mcp-servers/user';
import {
  PR_AUTOFIX_BRANCH_PULL_REQUESTS_ENDPOINT,
  PR_AUTOFIX_MISSIONS_ENDPOINT,
  PR_AUTOFIX_SUBSCRIPTIONS_ENDPOINT,
  PR_AUTOFIX_WRITE_SUBSCRIPTIONS_ENDPOINT,
} from '@factory/common/api/pr-autofix';
import {
  PREM_CLOUD_SYNC_SESSION_BATCH_PATH,
  PREM_COMPUTER_DELETE_SUPPORT_HEADER,
} from '@factory/common/api/prem/constants';
import { SESSION_BATCH_PATH } from '@factory/common/api/sessions';
import { fetch } from '@factory/droid-core/api/fetch';
import { logWarnOnce } from '@factory/logging';
import { isFetchError, MetaError } from '@factory/logging/errors';
import {
  getActiveOrganizationId,
  getAuthedUser,
  getTokenWithSource,
  isUserCacheReady,
  getCachedPremBaseHost,
  getPremBaseHost,
  getCustomerPremOrigin,
  TokenSourceType,
} from '@factory/runtime/auth';
import {
  buildAgentMentionsPath,
  buildInboxMessagesPath,
} from '@factory/utils/inbox';
import { buildWorkstreamInstructionsPath } from '@factory/utils/session';

import {
  getAuthHeadersOrThrow,
  getFactoryApiConfig,
  omitClientAttributionHeaders,
} from '@/api/config';
import type {
  BackendRouteDefinition,
  BackendRouteRequest,
  RequestIdentity,
  ResolveBackendUrlParams,
} from '@/api/types';
import { SESSION_WATCHES_UNAVAILABLE } from '@/constants/constants';
import { getRuntimeAuthConfig } from '@/environment';
import { OrganizationSwitchedError } from '@/utils/errors';

import type {
  BackendOperationResolver,
  BackendOperationTarget,
  BackendRouteParams,
} from '@factory/common/api/backend';
import type { FactoryApiConfig } from '@factory/droid-core/api/types';
import type { AuthedUser, RuntimeAuthConfig } from '@factory/runtime/auth';

/**
 * The organization requests go out as now. An API key authorizes as the
 * organization it belongs to whatever organization is selected, or none is,
 * so its organization is the one its account reports; when that cannot be
 * read this throws rather than fall back to the selection, which may name
 * another organization. `readUser` reads the account, for callers that bound
 * the read.
 */
export async function readRequestOrganizationId(
  config: RuntimeAuthConfig,
  readUser: () => Promise<AuthedUser | null> = () => getAuthedUser(config)
): Promise<string | null> {
  const credential = await getTokenWithSource(config);
  if (credential?.type !== TokenSourceType.ApiKey) {
    return getActiveOrganizationId(config);
  }
  const keyOrganizationId = (await readUser())?.orgId?.trim();
  if (!keyOrganizationId) {
    throw new MetaError(
      'The organization the API key belongs to could not be read'
    );
  }
  return keyOrganizationId;
}

/** The organization and account requests go out as now. */
export async function readRequestIdentity(
  config: RuntimeAuthConfig
): Promise<RequestIdentity> {
  const reading = getAuthedUser(config);
  const [organizationId, user] = await Promise.all([
    readRequestOrganizationId(config, () => reading),
    reading,
  ]);
  return user ? { organizationId, userId: user.userId } : { organizationId };
}

/**
 * How `active` relates to the identity a write is `bound` to: switched when
 * the organization or a known account differs; unknown when the bound
 * account cannot be confirmed because the active one could not be read.
 * A write bound without an account goes by its organization alone.
 */
export function compareRequestIdentity(
  bound: RequestIdentity,
  active: RequestIdentity
): 'same' | 'switched' | 'unknown' {
  if (bound.organizationId !== active.organizationId) return 'switched';
  if (bound.userId === undefined || bound.userId === active.userId) {
    return 'same';
  }
  return active.userId === undefined ? 'unknown' : 'switched';
}

const HOSTED_SESSIONS = '/api/sessions';
const PREM_SESSIONS = '/api/apps/cloud-sync/sessions';
const AUTOMATIONS = '/api/v0/automations';
const COMPUTERS = '/api/v0/computers';
const READINESS_REPORTS = '/api/organization/agent-readiness-reports';

function requireComputerId(params: BackendRouteParams): string {
  if (params.computerId === undefined) {
    throw new MetaError('Backend route requires a computer ID');
  }
  return encodeURIComponent(params.computerId);
}

function requireComputerName(params: BackendRouteParams): string {
  if (params.computerName === undefined) {
    throw new MetaError('Backend route requires a computer name');
  }
  return encodeURIComponent(params.computerName);
}

function requireServiceAccountId(params: BackendRouteParams): string {
  if (params.serviceAccountId === undefined) {
    throw new MetaError('Backend route requires a service account ID');
  }
  return encodeURIComponent(params.serviceAccountId);
}

const SANDBOX_ENVIRONMENTS = '/api/v0/environments';

function requireSandboxEnvironmentId(params: BackendRouteParams): string {
  if (params.sandboxEnvironmentId === undefined) {
    throw new MetaError('Backend route requires a Factory Environment ID');
  }
  return encodeURIComponent(params.sandboxEnvironmentId);
}

/** The raw session ID, for a path builder that encodes it itself. */
function requireUnencodedSessionId(params: BackendRouteParams): string {
  if (!params.sessionId) {
    throw new MetaError('Backend route requires a session ID');
  }
  return params.sessionId;
}

function requireSessionId(params: BackendRouteParams): string {
  return encodeURIComponent(requireUnencodedSessionId(params));
}

function localSignalsPath(params: BackendRouteParams): string {
  return `${HOSTED_SESSIONS}/${requireSessionId(params)}/local-signals`;
}

function requireModelProvider(params: BackendRouteParams): string {
  if (!params.modelProvider) {
    throw new MetaError('Backend route requires a model provider');
  }
  return encodeURIComponent(params.modelProvider);
}

function requireAutomationId(params: BackendRouteParams): string {
  if (!params.automationId) {
    throw new MetaError('Backend route requires an automation ID');
  }
  return encodeURIComponent(params.automationId);
}

function requireRunId(params: BackendRouteParams): string {
  if (!params.runId) {
    throw new MetaError('Backend route requires a run ID');
  }
  return encodeURIComponent(params.runId);
}

/**
 * Routes a customer deployment serves itself, on the same paths as the
 * hosted backend. Factory-managed deployments retain the compatible hosted
 * ingress (`customerPremOnly`), independently of managed Prem placement.
 */
function customerOwnedRoute(
  method: BackendRouteDefinition['method'],
  path: (params: BackendRouteParams) => string
): BackendRouteDefinition {
  return { method, hosted: path, prem: path, customerPremOnly: true };
}

/**
 * The hosted path of a route that becomes an inbox item. Inbox items live on
 * Prem alone and the hosted backend has no handler, so a client that has not
 * resolved its Prem host fails before sending instead of posting to a page
 * that is not there.
 */
function requirePremInbox(): never {
  throw new MetaError(
    'Inbox items need the Prem host, which this client has not resolved'
  );
}

/**
 * The hosted path of a route only Prem serves. A client that has not resolved
 * its Prem host fails before sending.
 */
function requirePremCatalog(): never {
  throw new MetaError(
    'The MCP catalog needs the Prem host, which this client has not resolved'
  );
}

/**
 * The hosted path of the vault token route. Only Prem serves the vault, so a
 * client that has not resolved its Prem host fails before sending.
 */
function requirePremVault(): never {
  throw new MetaError(
    'The MCP OAuth vault needs the Prem host, which this client has not resolved'
  );
}

/**
 * The hosted path of the user servers (cloud) list. Only Prem keeps a
 * member's user servers (cloud), so a client that has not resolved its Prem
 * host fails before sending.
 */
function requirePremUserMcpServers(): never {
  throw new MetaError(
    'The user servers (cloud) list needs the Prem host, which this client has not resolved'
  );
}

const BACKEND_ROUTES: Record<BackendRoute, BackendRouteDefinition> = {
  [BackendRoute.HostedEmbeddings]: {
    method: 'POST',
    hosted: () => LlmProxyPath.HostedEmbeddings,
    prem: null,
    headerPurpose: 'usage',
  },
  [BackendRoute.AnthropicMessages]: {
    method: 'POST',
    hosted: () => LlmProxyPath.AnthropicMessages,
    prem: () => LlmProxyPath.AnthropicMessages,
    sdkSuffix: '/v1/messages',
    managedTransport: 'http',
    headerPurpose: 'usage',
  },
  [BackendRoute.OpenAIResponses]: {
    method: 'POST',
    hosted: () => LlmProxyPath.OpenAIResponses,
    prem: () => LlmProxyPath.OpenAIResponses,
    sdkSuffix: '/responses',
    managedTransport: 'http',
    headerPurpose: 'usage',
  },
  [BackendRoute.OpenAIResponsesWebSocket]: {
    method: 'GET',
    hosted: () => LlmProxyPath.OpenAIResponsesWebSocket,
    prem: () => LlmProxyPath.OpenAIResponsesWebSocket,
    managedTransport: 'websocket',
    headerPurpose: 'usage',
  },
  [BackendRoute.OpenAIChatCompletions]: {
    method: 'POST',
    hosted: () => LlmProxyPath.OpenAIChatCompletions,
    prem: () => LlmProxyPath.OpenAIChatCompletions,
    sdkSuffix: '/chat/completions',
    managedTransport: 'http',
    headerPurpose: 'usage',
  },
  [BackendRoute.OpenAIImageGenerations]: {
    method: 'POST',
    hosted: () => LlmProxyPath.OpenAIImageGenerations,
    prem: () => LlmProxyPath.OpenAIImageGenerations,
    managedTransport: 'http',
    headerPurpose: 'usage',
  },
  [BackendRoute.OpenAIImageEdits]: {
    method: 'POST',
    hosted: () => LlmProxyPath.OpenAIImageEdits,
    prem: () => LlmProxyPath.OpenAIImageEdits,
    managedTransport: 'http',
    headerPurpose: 'usage',
  },
  [BackendRoute.GeminiGenerate]: {
    method: 'POST',
    hosted: () => LlmProxyPath.GeminiGenerate,
    prem: () => LlmProxyPath.GeminiGenerate,
    managedTransport: 'http',
    headerPurpose: 'usage',
  },
  [BackendRoute.CustomModelUsage]: {
    method: 'POST',
    hosted: () => LlmProxyPath.CustomModelUsage,
    prem: () => LlmProxyPath.CustomModelUsage,
    headerPurpose: 'usage',
  },
  [BackendRoute.CheckCustomModelUsage]: {
    method: 'GET',
    hosted: () => LlmProxyPath.CustomModelUsage,
    prem: () => LlmProxyPath.CustomModelUsage,
    headerPurpose: 'usage',
  },
  [BackendRoute.ModelProviderCredential]: {
    method: 'GET',
    // The hosted backend owns model provider connections.
    hosted: (params) =>
      `/api/integrations/${requireModelProvider(params)}/credential`,
    prem: null,
  },
  [BackendRoute.ConnectedModelProviders]: {
    method: 'GET',
    hosted: () => '/api/integrations/model-providers',
    prem: null,
  },
  [BackendRoute.McpCatalog]: {
    method: 'GET',
    hosted: requirePremCatalog,
    prem: () => McpCatalogPath.Catalog,
  },
  [BackendRoute.McpOAuthVaultToken]: {
    method: 'POST',
    hosted: requirePremVault,
    prem: () => McpOAuthVaultPath.Token,
    // Customer-hosted Prem keeps the vault off until it is supported there.
    managedPremOnly: true,
  },
  [BackendRoute.UserMcpServersList]: {
    method: 'GET',
    hosted: requirePremUserMcpServers,
    prem: () => UserMcpServersPath.Collection,
    // The same deployments as the vault, which signs in to these servers.
    managedPremOnly: true,
  },
  [BackendRoute.CreateSession]: {
    method: 'POST',
    hosted: () => `${HOSTED_SESSIONS}/create`,
    prem: () => PREM_SESSIONS,
  },
  [BackendRoute.ListSessions]: {
    method: 'GET',
    hosted: () => `${HOSTED_SESSIONS}/v2`,
    prem: () => PREM_SESSIONS,
  },
  [BackendRoute.ListArchivedSessions]: {
    method: 'GET',
    hosted: () => `${HOSTED_SESSIONS}/archived`,
    prem: () => `${PREM_SESSIONS}/archived`,
  },
  [BackendRoute.GetSession]: {
    method: 'GET',
    hosted: (params) => `${HOSTED_SESSIONS}/${requireSessionId(params)}`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}`,
  },
  [BackendRoute.ArchiveSession]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/archive`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/archive`,
  },
  [BackendRoute.UnarchiveSession]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/unarchive`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/unarchive`,
  },
  [BackendRoute.ListSessionMessages]: {
    method: 'GET',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/messages`,
    // Prem has no endpoint for synced messages.
    prem: null,
  },
  [BackendRoute.ListComputerSessionMessages]: {
    method: 'GET',
    hosted: (params) => `/api/v0/sessions/${requireSessionId(params)}/messages`,
    prem: null,
  },
  [BackendRoute.ListComputerSessions]: {
    method: 'GET',
    hosted: () => '/api/v0/sessions',
    prem: null,
  },
  [BackendRoute.UpdateDroidStatus]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/droid-status`,
    prem: (params) =>
      `${PREM_SESSIONS}/${requireSessionId(params)}/droid-status`,
  },
  [BackendRoute.UpdateTitle]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/update-title`,
    prem: (params) =>
      `${PREM_SESSIONS}/${requireSessionId(params)}/update-title`,
  },
  [BackendRoute.UpdateSettings]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/update-settings`,
    prem: (params) =>
      `${PREM_SESSIONS}/${requireSessionId(params)}/update-settings`,
  },
  [BackendRoute.UpdateMissionMetadata]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/mission/metadata`,
    prem: (params) =>
      `${PREM_SESSIONS}/${requireSessionId(params)}/mission/metadata`,
  },
  [BackendRoute.UpdateArtifacts]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/artifacts`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/artifacts`,
  },
  [BackendRoute.UpdatePullRequestLinks]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/pull-request-links`,
    prem: (params) =>
      `${PREM_SESSIONS}/${requireSessionId(params)}/pull-request-links`,
  },
  [BackendRoute.UpdatePrivacy]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/privacy`,
    // Use hosted until Prem supports session sharing.
    prem: null,
  },
  [BackendRoute.CreateMessage]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/message/create`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/messages`,
  },
  [BackendRoute.SearchSessions]: {
    method: 'GET',
    premMethod: 'POST',
    hosted: () => `${HOSTED_SESSIONS}/search`,
    prem: () => `${PREM_SESSIONS}/search`,
  },
  [BackendRoute.CloudSyncBatch]: {
    method: 'POST',
    hosted: () => SESSION_BATCH_PATH,
    prem: () => PREM_CLOUD_SYNC_SESSION_BATCH_PATH,
  },
  [BackendRoute.GetPinnedSessions]: {
    method: 'GET',
    hosted: () => `${HOSTED_SESSIONS}/pinned`,
    prem: () => `${PREM_SESSIONS}/pinned`,
  },
  [BackendRoute.PinSession]: {
    method: 'POST',
    hosted: (params) => `${HOSTED_SESSIONS}/${requireSessionId(params)}/pin`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/pin`,
  },
  [BackendRoute.UnpinSession]: {
    method: 'DELETE',
    hosted: (params) => `${HOSTED_SESSIONS}/${requireSessionId(params)}/pin`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/pin`,
  },
  // POST persists live results; GET reads the session's coverage. Prem
  // serves both on the hosted path and decides per organization whether it
  // answers or returns the request to the hosted backend.
  [BackendRoute.LocalSignals]: {
    method: 'POST',
    hosted: localSignalsPath,
    prem: localSignalsPath,
    managedPremOnly: true,
  },
  [BackendRoute.ListReadinessReports]: customerOwnedRoute(
    'GET',
    () => READINESS_REPORTS
  ),
  [BackendRoute.UploadReadinessReport]: customerOwnedRoute(
    'POST',
    () => READINESS_REPORTS
  ),
  [BackendRoute.ListReadinessCriteria]: customerOwnedRoute(
    'GET',
    () => `${READINESS_REPORTS}/custom-criteria`
  ),
  [BackendRoute.GetLocalSignals]: {
    method: 'GET',
    hosted: localSignalsPath,
    prem: localSignalsPath,
    managedPremOnly: true,
  },
  // Inbox items live on Prem alone; the hosted backend has no handler, so a
  // client that has not resolved its Prem host fails before sending instead
  // of posting the message to a page that is not there.
  [BackendRoute.SendInboxMessage]: {
    method: 'POST',
    hosted: requirePremInbox,
    prem: (params) => buildInboxMessagesPath(requireUnencodedSessionId(params)),
  },
  [BackendRoute.NotifyAgentMentions]: {
    method: 'POST',
    hosted: requirePremInbox,
    prem: (params) => buildAgentMentionsPath(requireUnencodedSessionId(params)),
  },
  // Watch lists live on Prem alone, so a client without a Prem host fails
  // before sending, with what the model tells the user.
  [BackendRoute.SetSessionWatch]: {
    method: 'POST',
    hosted: () => {
      throw new MetaError(SESSION_WATCHES_UNAVAILABLE);
    },
    prem: () => '/api/v0/sessions/work/watches',
  },
  // Agent profiles live on Prem alone. The hosted backend would answer 404,
  // which reads as a workstream with no instructions, so a client without a
  // Prem host fails before sending instead.
  [BackendRoute.ReadWorkstreamInstructions]: {
    method: 'GET',
    hosted: () => {
      throw new MetaError(
        'Workstream instructions need the Prem host, which this client has not resolved'
      );
    },
    prem: (params) =>
      buildWorkstreamInstructionsPath(requireUnencodedSessionId(params)),
  },
  [BackendRoute.RemoteDelegationEvent]: {
    method: 'POST',
    // The global integrations backend owns delegation lifecycle state.
    hosted: () => '/api/remote-delegations/events',
    prem: null,
  },
  [BackendRoute.RecordOnboardingEvent]: {
    method: 'POST',
    hosted: () => '/api/organization/onboarding/events',
    prem: null,
  },
  [BackendRoute.PrAutofixSubscriptions]: {
    method: 'POST',
    // GitHub webhooks land on the hosted backend, which owns subscriptions.
    hosted: () => PR_AUTOFIX_SUBSCRIPTIONS_ENDPOINT,
    prem: null,
  },
  [BackendRoute.GetPrAutofixMission]: {
    method: 'GET',
    hosted: () => PR_AUTOFIX_MISSIONS_ENDPOINT,
    prem: null,
  },
  [BackendRoute.UpdatePrAutofixMission]: {
    method: 'PUT',
    hosted: () => PR_AUTOFIX_MISSIONS_ENDPOINT,
    prem: null,
  },
  [BackendRoute.GetPrAutofixBranchPullRequests]: {
    method: 'GET',
    hosted: () => PR_AUTOFIX_BRANCH_PULL_REQUESTS_ENDPOINT,
    prem: null,
  },
  [BackendRoute.PrAutofixWriteSubscriptions]: {
    method: 'POST',
    hosted: () => PR_AUTOFIX_WRITE_SUBSCRIPTIONS_ENDPOINT,
    prem: null,
  },
  // Keep Factory Environment reads on the hosted backend. Prem cutover is separate.
  [BackendRoute.ListSandboxEnvironments]: {
    method: 'GET',
    hosted: () => SANDBOX_ENVIRONMENTS,
    prem: null,
  },
  [BackendRoute.GetSandboxEnvironment]: {
    method: 'GET',
    hosted: (params) =>
      `${SANDBOX_ENVIRONMENTS}/${requireSandboxEnvironmentId(params)}`,
    prem: null,
  },
  [BackendRoute.ListAutomations]: customerOwnedRoute('GET', () => AUTOMATIONS),
  [BackendRoute.CreateAutomation]: customerOwnedRoute(
    'POST',
    () => AUTOMATIONS
  ),
  [BackendRoute.GetAutomation]: customerOwnedRoute(
    'GET',
    (params) => `${AUTOMATIONS}/${requireAutomationId(params)}`
  ),
  [BackendRoute.UpdateAutomation]: customerOwnedRoute(
    'PATCH',
    (params) => `${AUTOMATIONS}/${requireAutomationId(params)}`
  ),
  [BackendRoute.DeleteAutomation]: customerOwnedRoute(
    'DELETE',
    (params) => `${AUTOMATIONS}/${requireAutomationId(params)}`
  ),
  // Run-now is dispatched by the hosted backend, and webhook receivers are
  // minted and delivered there; a customer deployment serves neither.
  [BackendRoute.RunAutomation]: {
    method: 'POST',
    hosted: (params) => `${AUTOMATIONS}/${requireAutomationId(params)}/run`,
    prem: null,
  },
  [BackendRoute.RotateAutomationWebhook]: {
    method: 'POST',
    hosted: (params) =>
      `${AUTOMATIONS}/${requireAutomationId(params)}/webhook/rotate`,
    prem: null,
  },
  [BackendRoute.ListAutomationWebhookDeliveries]: {
    method: 'GET',
    hosted: (params) =>
      `${AUTOMATIONS}/${requireAutomationId(params)}/webhook/deliveries`,
    prem: null,
  },
  [BackendRoute.ListAutomationRuns]: customerOwnedRoute(
    'GET',
    (params) => `${AUTOMATIONS}/${requireAutomationId(params)}/runs`
  ),
  // The run records are the hosted backend's; a customer deployment has
  // none to change.
  [BackendRoute.UpdateAutomationRunOutcome]: {
    method: 'PATCH',
    hosted: (params) =>
      `${AUTOMATIONS}/${requireAutomationId(params)}/runs/${requireRunId(params)}`,
    prem: null,
  },
  // The organization-shared list a read-scoped member falls back to is the
  // hosted backend's.
  [BackendRoute.ListSharedAutomations]: {
    method: 'GET',
    hosted: () => '/api/automations',
    prem: null,
  },
  // The cloud copy of an automation's memory is served by the hosted
  // backend, which also reaches the hosting computer's daemon for it; a
  // customer deployment serves neither.
  [BackendRoute.ListAutomationMemory]: {
    method: 'GET',
    hosted: (params) => `${AUTOMATIONS}/${requireAutomationId(params)}/memory`,
    prem: null,
  },
  [BackendRoute.GetAutomationMemoryFile]: {
    method: 'GET',
    hosted: (params) =>
      `${AUTOMATIONS}/${requireAutomationId(params)}/memory/file`,
    prem: null,
  },
  [BackendRoute.EditAutomationMemory]: {
    method: 'POST',
    hosted: (params) =>
      `${AUTOMATIONS}/${requireAutomationId(params)}/memory/edit`,
    prem: null,
  },
  // The cloud copy of an automation's skills, served like its memory.
  [BackendRoute.ListAutomationSkills]: {
    method: 'GET',
    hosted: (params) => `${AUTOMATIONS}/${requireAutomationId(params)}/skills`,
    prem: null,
  },
  [BackendRoute.GetAutomationSkillFile]: {
    method: 'GET',
    hosted: (params) =>
      `${AUTOMATIONS}/${requireAutomationId(params)}/skills/file`,
    prem: null,
  },
  [BackendRoute.EditAutomationSkill]: {
    method: 'POST',
    hosted: (params) =>
      `${AUTOMATIONS}/${requireAutomationId(params)}/skills/edit`,
    prem: null,
  },
  // Keep computer operations on their existing backend. Prem cutover is separate.
  [BackendRoute.ListComputers]: {
    method: 'GET',
    hosted: () => COMPUTERS,
    prem: null,
  },
  [BackendRoute.CreateComputer]: {
    method: 'POST',
    hosted: () => COMPUTERS,
    prem: null,
  },
  // A customer computer daemon reads its own record before Relay starts.
  [BackendRoute.GetComputer]: {
    method: 'GET',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}`,
    prem: (params) => `${COMPUTERS}/${requireComputerId(params)}`,
    customerPremOnly: true,
  },
  [BackendRoute.GetComputerByName]: {
    method: 'GET',
    hosted: (params) => `${COMPUTERS}/name/${requireComputerName(params)}`,
    prem: null,
  },
  // A customer computer daemon publishes its identity key before Relay starts.
  [BackendRoute.UpdateComputer]: {
    method: 'PATCH',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}`,
    prem: (params) => `${COMPUTERS}/${requireComputerId(params)}`,
    customerPremOnly: true,
  },
  [BackendRoute.DeleteComputer]: {
    method: 'DELETE',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}`,
    prem: (params) => `${COMPUTERS}/${requireComputerId(params)}`,
    customerPremOnly: true,
  },
  [BackendRoute.ListComputerProviders]: {
    method: 'GET',
    hosted: () => `${COMPUTERS}/providers`,
    prem: null,
  },
  [BackendRoute.RestartComputer]: {
    method: 'POST',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}/restart`,
    prem: (params) => `${COMPUTERS}/${requireComputerId(params)}/restart`,
    customerPremOnly: true,
  },
  [BackendRoute.ListServiceAccountComputers]: {
    method: 'GET',
    hosted: (params) =>
      `/api/service-accounts/${requireServiceAccountId(params)}/computers`,
    prem: null,
  },
  // A customer deployment answers for its own accounts. A Factory-hosted
  // Prem reads a copy that can lag, so its members keep asking the hosted
  // backend.
  [BackendRoute.ListRunAsServiceAccounts]: {
    method: 'GET',
    hosted: () => '/api/service-accounts/run-as',
    prem: () => '/api/service-accounts/run-as',
    customerPremOnly: true,
  },
  [BackendRoute.RefreshComputer]: {
    method: 'POST',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}/refresh`,
    prem: (params) => `${COMPUTERS}/${requireComputerId(params)}/refresh`,
    customerPremOnly: true,
  },
  // A computer's daemon reports activity to the deployment that owns the
  // computer, as does a TUI for the computer of the session open in it and
  // that session's mission lead's.
  [BackendRoute.RecordComputerActivity]: {
    method: 'POST',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}/activity`,
    prem: (params) => `${COMPUTERS}/${requireComputerId(params)}/activity`,
    customerPremOnly: true,
  },
  [BackendRoute.DaemonHeartbeat]: {
    method: 'POST',
    hosted: () => '/api/daemon/heartbeat',
    prem: null,
  },
};

function withQuery(path: string, query?: URLSearchParams): string {
  const serialized = query?.toString();
  return serialized ? `${path}?${serialized}` : path;
}

/** The Prem path this placement serves for a route, if it serves one at all. */
function premPathFor(
  definition: BackendRouteDefinition,
  customerPrem: boolean
): BackendRouteDefinition['prem'] {
  const excluded = customerPrem
    ? definition.managedPremOnly
    : definition.customerPremOnly;
  return excluded ? null : definition.prem;
}

function resolveRouteTarget({
  route,
  params,
  premBaseHost,
  customerPrem,
}: {
  route: BackendRoute;
  params: BackendRouteParams;
  premBaseHost: string | undefined;
  /** Whether `premBaseHost` is a customer deployment rather than Factory-managed placement. */
  customerPrem: boolean;
}): {
  path: string;
  premBaseHost: string | undefined;
  method: BackendOperationTarget['method'];
} {
  const definition = BACKEND_ROUTES[route];
  const prem = premPathFor(definition, customerPrem);
  if (premBaseHost && prem) {
    return {
      path: prem(params),
      method: definition.premMethod ?? definition.method,
      premBaseHost,
    };
  }
  return {
    path: definition.hosted(params),
    method: definition.method,
    premBaseHost: undefined,
  };
}

export class BackendClient {
  private readonly runtimeAuthConfig = getRuntimeAuthConfig();

  /** Resolves an explicit operation without replacing the caller's HTTP transport. */
  public resolveOperation(
    request: Parameters<BackendOperationResolver>[0]
  ): BackendOperationTarget {
    const target = this.resolveTarget(request);
    return { ...target, url: withQuery(target.url, request.query) };
  }

  /**
   * Whether this deployment serves `route`: a customer deployment serves only
   * the routes its Prem implements, and every other request is refused before
   * it is sent.
   */
  public isRouteAvailable(route: BackendRoute): boolean {
    return (
      !getCustomerPremOrigin(this.runtimeAuthConfig) ||
      !!premPathFor(BACKEND_ROUTES[route], true)
    );
  }

  /** Only this operation owner can authorize a customer application path. */
  public getRequestConfig(
    route: BackendRoute,
    params: BackendRouteParams = {}
  ): FactoryApiConfig {
    const origin = getCustomerPremOrigin(this.runtimeAuthConfig);
    const definition = BACKEND_ROUTES[route];
    if (!this.isRouteAvailable(route)) {
      throw new MetaError(
        'This operation is unavailable on customer deployments.'
      );
    }
    return getFactoryApiConfig({
      customerRequestPath: origin
        ? premPathFor(definition, true)?.(params)
        : undefined,
      headerPurpose: definition.headerPurpose,
    });
  }

  private premApiConfig:
    | { premBaseHost: string; config: FactoryApiConfig }
    | undefined;

  /** Resolve SDK route membership here; the final transport still validates authority. */
  public getManagedRequestConfig(
    url: URL,
    transport: 'http' | 'websocket'
  ): FactoryApiConfig {
    const route = Object.values(BackendRoute).find(
      (candidate) =>
        BACKEND_ROUTES[candidate].managedTransport === transport &&
        new URL(
          this.resolveUrl({
            route: candidate,
            hostedBaseUrl: this.runtimeAuthConfig.apiBaseUrl,
          })
        ).pathname === url.pathname
    );
    if (!route) throw new MetaError('Unsupported managed model request.');
    const config = this.getRequestConfig(route);
    const premBaseHost = this.cachedPremBaseHost;
    return !getCustomerPremOrigin(this.runtimeAuthConfig) && premBaseHost
      ? {
          ...this.getPremApiConfig(premBaseHost),
          getHeaders: config.getHeaders,
        }
      : config;
  }

  /**
   * A missing V2 direct host does not prove an organization is hosted: Prem
   * can route through the regional backend. Unknown identity fails closed.
   */
  public async isPremTarget(): Promise<boolean> {
    try {
      const user = await getAuthedUser(getRuntimeAuthConfig());
      return user?.isOnPrem !== false;
    } catch (error) {
      logWarnOnce(
        'hosted-embeddings-organization-unavailable',
        'Could not verify organization hosting for embeddings',
        { errorName: error instanceof Error ? 'Error' : 'NonError' }
      );
      return true;
    }
  }

  /**
   * Sync read of the Prem host from cache. Use in contexts that cannot
   * await (LLM SDK URL construction). Returns undefined when unresolved
   * or direct routing is not advertised, even for a Prem-backed organization.
   */
  private get cachedPremBaseHost(): string | undefined {
    return (
      getCustomerPremOrigin(this.runtimeAuthConfig) ?? getCachedPremBaseHost()
    );
  }

  /**
   * Resolves the Prem host from the whoami cache, fetching if unresolved.
   * Returns the V2 host or undefined to use the regional backend's proxy.
   */
  public async resolvePremBaseHost(): Promise<string | undefined> {
    const origin = getCustomerPremOrigin(this.runtimeAuthConfig);
    if (origin) return origin;
    const cachedHost = getCachedPremBaseHost();
    if (cachedHost) return cachedHost;

    if (isUserCacheReady()) return undefined;

    await getPremBaseHost(this.runtimeAuthConfig);
    return getCachedPremBaseHost();
  }

  private getPremApiConfig(premBaseHost: string): FactoryApiConfig {
    if (this.premApiConfig?.premBaseHost === premBaseHost) {
      return this.premApiConfig.config;
    }
    const config: FactoryApiConfig = {
      ...getFactoryApiConfig(),
      baseUrl: premBaseHost,
      getBaseUrl: async () => premBaseHost,
    };
    this.premApiConfig = { premBaseHost, config };
    return config;
  }

  private resolveTarget({
    route,
    hostedBaseUrl,
    params = {},
  }: ResolveBackendUrlParams): BackendOperationTarget {
    if (!this.isRouteAvailable(route)) {
      throw new MetaError(
        'This operation is unavailable on customer deployments.'
      );
    }
    const target = resolveRouteTarget({
      route,
      params,
      premBaseHost: this.cachedPremBaseHost,
      customerPrem: !!getCustomerPremOrigin(this.runtimeAuthConfig),
    });
    return {
      url: `${target.premBaseHost ?? hostedBaseUrl}${target.path}`,
      method: target.method,
    };
  }

  public resolveUrl(request: ResolveBackendUrlParams): string {
    return this.resolveTarget(request).url;
  }

  public resolveSdkBaseUrl(params: ResolveBackendUrlParams): string {
    const definition = BACKEND_ROUTES[params.route];
    const url = this.resolveUrl(params);
    return definition.sdkSuffix
      ? url.slice(0, -definition.sdkSuffix.length)
      : url;
  }

  private async requestForTarget(
    request: BackendRouteRequest,
    premBaseHost: string | undefined
  ): Promise<Response> {
    const { init, params = {}, query } = request;
    // First, so a route a customer deployment refuses never builds a path.
    let config = this.getRequestConfig(request.route, params);
    const target = resolveRouteTarget({
      route: request.route,
      params,
      premBaseHost,
      customerPrem: !!getCustomerPremOrigin(this.runtimeAuthConfig),
    });
    const path = withQuery(target.path, query);
    if (!getCustomerPremOrigin(this.runtimeAuthConfig) && target.premBaseHost) {
      config = {
        ...this.getPremApiConfig(target.premBaseHost),
        // The cached base URL is shared, not the operation's header role.
        getHeaders: config.getHeaders,
      };
    }
    if (request.identity) {
      config = this.bindIdentity(config, request.identity);
    }
    if (request.requireCredentials) {
      // Only a precondition: the config's own headers carry the credentials.
      await getAuthHeadersOrThrow();
    }
    try {
      const options = { ...init, method: target.method };
      // Hosted fetch lets caller headers outrank the config's, so a usage
      // route sends only the attribution its config projects.
      if (
        BACKEND_ROUTES[request.route].headerPurpose === 'usage' &&
        init?.headers
      ) {
        options.headers = omitClientAttributionHeaders(init.headers);
      }
      return await fetch(path, options, config);
    } catch (error) {
      if (
        getCustomerPremOrigin(this.runtimeAuthConfig) &&
        request.route === BackendRoute.DeleteComputer &&
        isFetchError(error) &&
        (error.response.status === 404 || error.response.status === 410) &&
        error.response.headers.get(PREM_COMPUTER_DELETE_SUPPORT_HEADER) !== '1'
      ) {
        // An unknown route is not evidence that the server registration is gone.
        throw new MetaError(
          'This Prem does not confirm computer deletion support. The local registration was kept.'
        );
      }
      throw error;
    }
  }

  /**
   * Checks the active identity once the request's credentials resolve, right
   * before it is sent: a token refresh or regional lookup can finish after
   * the user switched organizations or accounts.
   */
  private bindIdentity(
    config: FactoryApiConfig,
    identity: RequestIdentity
  ): FactoryApiConfig {
    return {
      ...config,
      getHeaders: async () => {
        const headers = (await config.getHeaders?.()) ?? {};
        const match = compareRequestIdentity(
          identity,
          await readRequestIdentity(this.runtimeAuthConfig)
        );
        if (match === 'switched') throw new OrganizationSwitchedError();
        if (match === 'unknown') {
          throw new MetaError('The signed-in account could not be read');
        }
        return headers;
      },
    };
  }

  public request(request: BackendRouteRequest): Promise<Response> {
    if (request.route === BackendRoute.HostedEmbeddings) {
      return this.isPremTarget().then((isPrem) => {
        if (isPrem) {
          throw new MetaError('Backend route is unavailable for Prem');
        }
        return this.requestForTarget(request, undefined);
      });
    }
    const origin = getCustomerPremOrigin(this.runtimeAuthConfig);
    if (origin) {
      return this.requestForTarget(request, origin);
    }
    // Every other placement sends a route without a Prem endpoint to hosted,
    // so it must not wait on Prem discovery.
    if (!premPathFor(BACKEND_ROUTES[request.route], false)) {
      return this.requestForTarget(request, undefined);
    }
    const cachedPremBaseHost = getCachedPremBaseHost();
    if (cachedPremBaseHost) {
      return this.requestForTarget(request, cachedPremBaseHost);
    }
    if (isUserCacheReady()) {
      return this.requestForTarget(request, undefined);
    }
    return this.resolvePremBaseHost().then((premBaseHost) =>
      this.requestForTarget(request, premBaseHost)
    );
  }
}
