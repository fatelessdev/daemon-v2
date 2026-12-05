import crypto from 'crypto';
import EventEmitter from 'events';
import fs, { type FSWatcher } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'path';

import {
  SdkError,
  SdkErrorCode,
  type CallToolResult,
} from '@modelcontextprotocol/client';
import { z } from 'zod';

import { type McpPolicy, type McpServerConfig } from '@factory/common/settings';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import { MCP_SCRIPT_PATH_ROOT } from '@factory/droid-core/tools/utils/constants';
import {
  McpAuthOutcome,
  type SubmitMcpAuthCodeRequest,
  type SubmitMcpAuthErrorRequest,
} from '@factory/droid-sdk-core/protocol/droid';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';
import {
  EnvironmentVariable,
  resolveEnvAsPositiveInt,
} from '@factory/environment';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { SpanAttribute } from '@factory/logging/tracing';
import { StartupPhase } from '@factory/logging/tracing/startup';
import { McpOAuthCredentialStore } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  McpSettingsManager,
  SettingsManager,
  SettingsOrigin,
  trackFileWatcher,
  untrackFileWatcher,
} from '@factory/runtime/settings';
import { getFactoryDirName } from '@factory/utils/environment';
import {
  canonicalizeMcpServerNameMap,
  normalizeServerName,
} from '@factory/utils/mcp';

import type { AdmittedTool } from '@/agent/types';
import { getI18n } from '@/i18n';
import { MCP_STDIO_SERVER_CONNECT_TIMEOUT_MS } from '@/mcp/constants';
import {
  ClosedStdioTransportPhase,
  McpAdmissionListingFailure,
  type McpToolListRejection,
} from '@/mcp/enums';
import { McpStdioTransportClosedError } from '@/mcp/errors';
import { McpCatalogStore, resolveMcpCatalogScope } from '@/mcp/McpCatalogStore';
import { getMcpListToolsTimeoutMs, McpHub } from '@/mcp/McpHub';
import { McpProtocolEraStore } from '@/mcp/protocolEra';
import { resolveMcpSecretReference } from '@/mcp/resolveMcpSecretReferences';
import { createSandboxedMcpFetch } from '@/mcp/sandbox';
import type { McpTool } from '@/mcp/schema';
import type {
  McpReloadResult,
  McpReloadServerSettleEvent,
  McpSelector,
  McpSubserver,
  McpToolCallAuthFailure,
  McpServerRegistration,
  McpServerRegistrationPlan,
  McpToolListing,
  McpToolNames,
  McpPreparedInvocation,
} from '@/mcp/types';
import {
  buildServerToolSegmentResolver,
  planServerRegistrations,
  createMcpLogger,
  foldServerName,
  getMcpClientInfo,
  getMcpToolListRejection,
  mcpServerMatcher,
  settleUnlessAborted,
  toInputJsonSchema,
} from '@/mcp/utils';
import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { getAgentMcpSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getFolderTrustService } from '@/services/FolderTrustService';
import {
  connectionIdentitiesOf,
  connectionIdentityOf,
  isSameConnectionIdentity,
  isSameMcpServerConfig,
} from '@/services/mcp/connectionIdentity';
import {
  MCP_VAULT_GUIDANCE_MESSAGES,
  MCP_VAULT_GUIDANCE_REASONS,
  MCP_VAULT_RECONNECT_IN_ACCOUNT_MESSAGE,
  MCP_VAULT_RECONNECT_ON_WEB_MESSAGE,
} from '@/services/mcp/credentials/constants';
import {
  McpCredentialMode,
  McpVaultCacheState,
} from '@/services/mcp/credentials/enums';
import {
  connectInAccountGuidance,
  premVaultSource,
} from '@/services/mcp/credentials/PremVaultSource';
import type {
  McpVaultBinding,
  McpVaultServer,
  McpVaultSource,
} from '@/services/mcp/credentials/types';
import {
  McpReadinessHoldReason,
  McpServiceEventType,
  SettledOAuthFlowReason,
} from '@/services/mcp/enums';
import { persistPluginMcpServerNames } from '@/services/mcp/mcpConfigPresence';
import { OAuthCallbackServer } from '@/services/mcp/oauth/CallbackServer';
import { McpOAuthDriver } from '@/services/mcp/oauth/core/driver';
import { McpOAuthGuidanceError } from '@/services/mcp/oauth/core/errors';
import { OAuthDiscovery } from '@/services/mcp/oauth/OAuthDiscovery';
import type { OAuthDiscoveryResult } from '@/services/mcp/oauth/types';
import { getUrlOrigin } from '@/services/mcp/oauth/url';
import type {
  McpAuthCompletedInfo,
  McpAuthRequiredInfo,
  McpConnectionIdentity,
  McpServiceEventMap,
} from '@/services/mcp/types';
import { getSandboxService } from '@/services/SandboxService';
import { getSettingsService } from '@/services/SettingsService';
import { McpToolExecutor } from '@/tools/executors/client/mcp/McpToolExecutor';
import { getTUIToolRegistry } from '@/tools/registry';
import type { CliClientToolDependencies } from '@/tools/types';
import { runBlockingStartupPhase } from '@/utils/startupLatency';

import type {
  McpOAuthAuthorizationChallenge,
  McpOAuthServerCredential,
} from '@factory/common/mcp-oauth';
import type {
  FactoryTool,
  InputJSONSchema,
  ToolImplementation,
} from '@factory/droid-core/tools/types';
import type { McpOAuthTokenEndpointAuthMethod } from '@factory/droid-sdk-core/protocol/mcp-oauth';
import type {
  McpServerOwner,
  SettingsChangedEvent,
} from '@factory/runtime/settings';
import type { OAuthClientInformationMixed } from '@modelcontextprotocol/sdk/shared/auth.js';

/**
 * The tool's declared output as an object schema, which is what a program
 * is typed against. 2026-07-28 lets a tool declare any JSON Schema output; a
 * non-object one gives programs the text rendering, as an undeclared output
 * does.
 */
function toObjectOutputSchema(
  schema: McpTool['outputSchema']
): InputJSONSchema | undefined {
  if (schema?.type !== 'object') {
    return undefined;
  }
  const { properties } = schema;
  return {
    ...schema,
    type: 'object',
    properties:
      typeof properties === 'object' &&
      properties !== null &&
      !Array.isArray(properties)
        ? { ...properties }
        : {},
  };
}

interface CallToolParams {
  serverName: string;
  toolName: string;
  args: Record<string, unknown>;
  sessionId?: string;
  signal?: AbortSignal;
  prepared?: McpPreparedInvocation;
  /**
   * Called once, when the tools/call request is first sent to the server.
   * A call that fails or is aborted before that never calls it.
   */
  onDispatched?: () => void;
  /** Receives the server's progress text while the call runs. */
  onStatus?: (text: string) => void;
}

interface DisconnectServerWithErrorParams {
  serverName: string;
  error: Error;
  metricsContext: 'clear authentication' | 'tool call authentication failure';
}

/** Same-direction tool toggles for one server, written as one settings change. */
interface ToolToggleRun {
  enabled: boolean;
  toolNames: string[];
}

interface ToolToggleBatch {
  runs: ToolToggleRun[];
  /** Settles when the batch is committed, keyed by the runs whose write failed. */
  failures: Promise<Map<ToolToggleRun, unknown>>;
}

/**
 * Every user-configured OAuth option a driver needs, resolved from server
 * config in one place.
 *
 * These travel together: each driver must see the same set, and forwarding them
 * field-by-field let `oauth.resource` reach the config path but not
 * user-initiated authentication (CLI-1327). Passing one object means a new
 * option cannot be wired at some construction sites and dropped at others.
 */
interface ConfiguredOAuthOptions {
  /** User-configured OAuth scopes from the MCP server config */
  scopes?: string[];
  resource?: string | false;
  clientInformation?: OAuthClientInformationMixed;
  authorizationServerIssuer?: string;
  clientMetadataUrl?: string;
  tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod;
  useLocalhostCallback?: boolean;
  skipOfflineAccessConsentPrompt?: boolean;
}

interface CreateOAuthDriverParams {
  serverName: string;
  /** The identity of the connection the driver serves. */
  identity: McpConnectionIdentity;
  showNotifications?: boolean;
  discovery?: OAuthDiscoveryResult;
  configuredOAuth: ConfiguredOAuthOptions;
  authorizationChallenge?: McpOAuthAuthorizationChallenge;
  replaceClientOnConnect?: boolean;
  /** Invoked when the driver starts waiting on the user to authorize in the browser. */
  onAuthorizationRequired?: () => void;
  onAuthorizationReceived?: () => void;
}

interface OAuthServerParams {
  serverName: string;
  serverUrl: string;
}

/** Where an MCP tool registers: registry id, provider and Claude Code names, and Script path. */
type McpToolRegistrationNames = McpToolNames &
  Pick<FactoryTool, 'id' | 'scriptPath'>;

interface SetOAuthSupportCacheParams extends OAuthServerParams {
  result: OAuthDiscoveryResult;
}

function isRemoteMcpServer(
  config: McpServerConfig | undefined
): config is Extract<McpServerConfig, { type: 'http' | 'sse' }> {
  return !!config && (config.type === 'http' || config.type === 'sse');
}

function isOAuthEnabledRemoteMcpServer(
  config: McpServerConfig | undefined
): config is Extract<McpServerConfig, { type: 'http' | 'sse' }> {
  return isRemoteMcpServer(config) && config.oauth !== false;
}

function hasConfiguredAuthorizationHeader(
  config: Extract<McpServerConfig, { type: 'http' | 'sse' }>
): boolean {
  return Object.keys(config.headers ?? {}).some(
    (header) => header.toLowerCase() === 'authorization'
  );
}

/**
 * Config origins whose MCP servers the Prem vault serves: the organization
 * catalog and the member's user servers (cloud). A local entry with the same
 * name owns it instead and keeps local sign-in.
 */
const VAULT_CONFIG_ORIGINS: ReadonlySet<SettingsOrigin> = new Set([
  SettingsOrigin.OrgRemote,
  SettingsOrigin.UserCloud,
]);

/**
 * Ends the connect of a server whose credential mode is not known, as an
 * outage: no settings snapshot named it, so neither a device grant nor a
 * vault token is safe to send.
 */
function credentialModeUnknown(serverName: string): McpOAuthGuidanceError {
  const errorMessage =
    MCP_VAULT_GUIDANCE_MESSAGES[McpVaultCacheState.Unavailable];
  return new McpOAuthGuidanceError(errorMessage, {
    name: serverName,
    reason: MCP_VAULT_GUIDANCE_REASONS[McpVaultCacheState.Unavailable],
    errorMessage,
  });
}

/** The credential mode the row that owns `serverName` gives it. */
export function credentialModeOf(
  serverName: string,
  owner: McpServerOwner | undefined
): McpCredentialMode {
  if (owner?.name !== serverName || !VAULT_CONFIG_ORIGINS.has(owner.origin)) {
    return McpCredentialMode.Device;
  }
  return owner.origin === SettingsOrigin.UserCloud
    ? McpCredentialMode.AccountVault
    : McpCredentialMode.OrganizationVault;
}

/**
 * Whether only the vault may hold credentials under `mode`, so a vault
 * binding refuses every device sign-in and grant.
 */
function isVaultOnlyCredentialMode(mode: McpCredentialMode): boolean {
  return mode === McpCredentialMode.AccountVault;
}

/**
 * The vault for one remote server connection, or none when its config sets
 * an Authorization header or its mode takes only the device grant. The mode
 * is the one the connection was built under, so the credential source never
 * changes for the connection. A user server (cloud) is vault-only: no answer
 * leads to a sign-in on this device. With no grant its requests go without a
 * token, and a sign-in that its server asks for ends at `checkLocalSignIn`
 * with the guidance.
 *
 * `onReconnect` runs when the vault ends a request with the Reconnect
 * guidance. That guidance offers a sign-in here, but it ends the request
 * before any 401 that would mark the server as needing one. While
 * `isConnected` says the server is connected, its /mcp menu offers no
 * sign-in, so the guidance names only the reconnect on the web. A
 * vault-only server offers no sign-in here at all.
 */
function bindVault({
  serverName,
  config,
  mode,
  vault,
  assertLive,
  onReconnect,
  isConnected,
}: {
  serverName: string;
  config: Extract<McpServerConfig, { type: 'http' | 'sse' }>;
  mode: McpCredentialMode;
  vault: McpVaultSource;
  assertLive?: () => void;
  onReconnect?: () => void;
  isConnected?: () => boolean;
}): McpVaultBinding | undefined {
  if (
    mode === McpCredentialMode.Device ||
    hasConfiguredAuthorizationHeader(config)
  ) {
    return undefined;
  }
  const vaultOnly = isVaultOnlyCredentialMode(mode);
  const server: McpVaultServer = {
    serverName,
    serverUrl: config.url,
    vaultOnly,
  };
  const reconnectReason =
    MCP_VAULT_GUIDANCE_REASONS[McpVaultCacheState.Reconnect];
  const reconnectGuidance = (message: string, cause: unknown) =>
    new McpOAuthGuidanceError(message, {
      name: serverName,
      reason: reconnectReason,
      errorMessage: message,
      cause,
    });
  const toGuidance = (error: unknown): unknown => {
    if (
      !(error instanceof McpOAuthGuidanceError) ||
      error.metadata?.reason !== reconnectReason
    ) {
      return error;
    }
    if (vaultOnly) {
      return reconnectGuidance(MCP_VAULT_RECONNECT_IN_ACCOUNT_MESSAGE, error);
    }
    onReconnect?.();
    return isConnected?.()
      ? reconnectGuidance(MCP_VAULT_RECONNECT_ON_WEB_MESSAGE, error)
      : error;
  };
  return {
    vaultOnly,
    answer: async () => {
      assertLive?.();
      try {
        return await vault.answer(server);
      } catch (error) {
        throw toGuidance(error);
      }
    },
    refused: async (sent) => {
      assertLive?.();
      try {
        return await vault.refused(server, sent);
      } catch (error) {
        throw toGuidance(error);
      }
    },
    checkLocalSignIn: () => {
      vault.checkLocalSignIn(server);
    },
  };
}
function getOAuthOptions(
  config: Extract<McpServerConfig, { type: 'http' | 'sse' }>
): Exclude<typeof config.oauth, false> {
  return config.oauth === false ? undefined : config.oauth;
}

function getConfiguredOAuthClientInformation(
  serverName: string,
  config: Extract<McpServerConfig, { type: 'http' | 'sse' }>
): OAuthClientInformationMixed | undefined {
  const oauth = getOAuthOptions(config);
  const clientId = oauth?.clientId;
  if (!clientId) {
    return undefined;
  }

  return {
    client_id: resolveMcpSecretReference({ serverName, value: clientId }),
    ...(oauth?.clientSecret
      ? {
          client_secret: resolveMcpSecretReference({
            serverName,
            value: oauth.clientSecret,
          }),
        }
      : {}),
    ...(oauth?.tokenEndpointAuthMethod
      ? { token_endpoint_auth_method: oauth.tokenEndpointAuthMethod }
      : {}),
  } satisfies OAuthClientInformationMixed;
}

/**
 * Resolve every user-configured OAuth option for a server.
 *
 * The single place server config becomes driver options, so all drivers for a
 * server are configured identically no matter which flow builds them.
 */
function resolveConfiguredOAuthOptions(
  serverName: string,
  config: Extract<McpServerConfig, { type: 'http' | 'sse' }>
): ConfiguredOAuthOptions {
  const oauth = getOAuthOptions(config);

  return {
    scopes: oauth?.scopes,
    resource: oauth?.resource,
    clientInformation: getConfiguredOAuthClientInformation(serverName, config),
    authorizationServerIssuer: oauth?.authorizationServerIssuer,
    clientMetadataUrl: oauth?.clientMetadataUrl,
    tokenEndpointAuthMethod: oauth?.tokenEndpointAuthMethod,
    useLocalhostCallback: oauth?.useLocalhostCallback,
    skipOfflineAccessConsentPrompt: oauth?.skipOfflineAccessConsentPrompt,
  };
}

/** The driver options that come from the server configuration. */
function configuredOAuthDriverOptions(configuredOAuth: ConfiguredOAuthOptions) {
  return {
    configuredScopes: configuredOAuth.scopes,
    configuredResource: configuredOAuth.resource,
    configuredClientInformation: configuredOAuth.clientInformation,
    configuredAuthorizationServerIssuer:
      configuredOAuth.authorizationServerIssuer,
    configuredClientMetadataUrl: configuredOAuth.clientMetadataUrl,
    configuredTokenEndpointAuthMethod: configuredOAuth.tokenEndpointAuthMethod,
    configuredUseLocalhostCallback: configuredOAuth.useLocalhostCallback,
    skipOfflineAccessConsentPrompt:
      configuredOAuth.skipOfflineAccessConsentPrompt,
  };
}

/**
 * An OAuth driver that sends the stored credential and refreshes it as a
 * session does, but never starts a sign-in: with interactive auth off, an
 * unauthorized connect fails instead of binding the callback listener or
 * opening a browser.
 */
export function createNonInteractiveOAuthDriver({
  serverName,
  config,
  mode,
  storage,
}: {
  serverName: string;
  config: McpServerConfig;
  mode: McpCredentialMode;
  storage: McpOAuthCredentialStore;
}): McpOAuthDriver | undefined {
  if (!isOAuthEnabledRemoteMcpServer(config)) {
    return undefined;
  }
  return new McpOAuthDriver({
    serverName,
    serverUrl: config.url,
    storage,
    callbackServer: new OAuthCallbackServer(),
    autoOpenBrowser: false,
    ...configuredOAuthDriverOptions(
      resolveConfiguredOAuthOptions(serverName, config)
    ),
    vault: bindVault({
      serverName,
      config,
      mode,
      vault: premVaultSource,
    }),
  });
}

function hasOAuthEnabledRemoteMcpServers(
  configs: Record<string, McpServerConfig>
): boolean {
  return Object.values(configs).some(isOAuthEnabledRemoteMcpServer);
}

function getConfiguredOAuthCallbackPort(
  configs: Record<string, McpServerConfig>
): number | undefined {
  const callbackPorts = Object.values(configs)
    .filter(isOAuthEnabledRemoteMcpServer)
    .map((config) => getOAuthOptions(config)?.callbackPort)
    .filter((port): port is number => typeof port === 'number');

  const [firstCallbackPort, ...otherCallbackPorts] = callbackPorts;
  if (
    firstCallbackPort &&
    otherCallbackPorts.some((port) => port !== firstCallbackPort)
  ) {
    logWarn(
      '[McpService] Multiple MCP OAuth callback ports configured; using first port',
      { port: firstCallbackPort }
    );
  }

  return firstCallbackPort;
}

function isAuthenticationRequiredError(error: Error | undefined): boolean {
  return error?.message === 'Authentication required';
}

const ATOMIC_TEMP_SUFFIX = /\.tmp-\d{10}[0-9a-f]{6}$/;

function stripAtomicTempSuffix(filename: string): string {
  return filename.replace(ATOMIC_TEMP_SUFFIX, '');
}

const NON_DEFERRED_MCP_SERVER_KEYS = ['github', 'agentbrowser'] as const;

function normalizeMcpDeferPolicyKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function shouldDeferMcpTool(serverName: string): boolean {
  const serverKey = normalizeMcpDeferPolicyKey(serverName);

  return !NON_DEFERRED_MCP_SERVER_KEYS.some(
    (key) => serverKey.startsWith(key) || serverKey.includes(key)
  );
}

function toolsByServer(
  listings: Record<string, McpToolListing>
): Record<string, McpTool[]> {
  return Object.fromEntries(
    Object.entries(listings).map(([serverName, { tools }]) => [
      serverName,
      tools,
    ])
  );
}

/**
 * McpService manages the lifecycle of MCP servers and provides an interface for interacting with
 * them.
 */
export class McpService extends EventEmitter<McpServiceEventMap> {
  private settingsManager: SettingsManager;

  private mcpSettingsManager: McpSettingsManager;

  private readonly vault: McpVaultSource;

  private readonly workingDirectory: string | undefined;

  private mcpHub: McpHub | null = null;

  private sandboxReinitUnsubscribe: (() => void) | null = null;

  private cleanupPromise: Promise<void> | undefined;

  /** The epoch's shared {@link whenStartupSettles} promise, until it settles. */
  private startupSettlement: Promise<ReadonlySet<string> | null> | null = null;

  /**
   * Registered MCP tools by server name, with whether they came from a
   * persisted seed rather than the server's live list. A seeded registration
   * is the settled snapshot for that server until its first live list
   * replaces it (or drops it on failure).
   */
  private registeredToolsByServer = new Map<string, McpServerRegistration>();

  /** Where each server's settled catalog persists between sessions. */
  private readonly catalogStore: McpCatalogStore;

  private readonly protocolEras: McpProtocolEraStore;

  /** OAuth infrastructure */
  private oauthStorage: McpOAuthCredentialStore;

  private callbackServer: OAuthCallbackServer;

  private oauthDrivers: Map<string, McpOAuthDriver> = new Map();

  /**
   * Servers whose CIMD URL client was demoted this process (preflight
   * rejection, callback timeout, or user cancellation during a URL client
   * attempt). Seeds newly created drivers so a user-initiated retry goes
   * straight to dynamic registration instead of repeating the dead end.
   */
  private readonly cimdRejectedServers = new Set<string>();

  /**
   * The identity each server's connections are built under now, by
   * normalized name, from the settings snapshot the hub's configs came
   * from. Replacing or deleting an entry retires every driver built under
   * the old one: they read, refresh and send no credential again.
   */
  private connectionIdentities = new Map<string, McpConnectionIdentity>();

  /** Bumped each time identities are recorded. */
  private identityRecords = 0;

  /** The identity each cached OAuth driver was built under. */
  private readonly driverIdentities = new WeakMap<
    McpOAuthDriver,
    McpConnectionIdentity
  >();

  private oauthSupportCache: Map<string, OAuthDiscoveryResult> = new Map();

  private oauthSupportWarmups: Map<string, Promise<void>> = new Map();

  private oauthServersRequiringAuth: Set<string> = new Set();

  // Bumped on every OAUTH_SUPPORT_UPDATED emission. All emit sites dedupe
  // first, so each increment is a genuine OAuth support/credential change;
  // see emitOAuthSupportUpdated.
  private oauthStateEpoch = 0;

  private pendingAuthByServer: Map<string, McpAuthRequiredInfo> = new Map();

  /** Callback to add OAuth notifications to the conversation */
  private addMessageCallback?: (content: string) => void;

  /** Track if service has been initialized to make start() idempotent */
  private initialized = false;

  private disposed = false;

  // Disposal and SDK callbacks need not run in this agent's ambient context.
  private readonly toolRegistry = getTUIToolRegistry();

  /** Track if initialization is in progress */
  private initializing = false;

  /**
   * Whether the start sequence has handed its configured servers to the hub.
   * From that point {@link connectingServers} is the complete picture of
   * what is still unknown, so the snapshot can settle on seeds while start
   * itself is still awaiting live connections. Reset when start fails.
   */
  private startupReloadRequested = false;

  /**
   * When the latest hub (re)connect operation began (`performance.now()`
   * ms): a bulk reload, a single-server retry, or a sandbox restart. Null
   * until the first one. Startup waiters created earlier anchor the hub's
   * worst-case bound here ({@link startupSettlementDeadlineAt}), so the
   * configuration, principal and seed phases before a reload do not eat into
   * the transport budget it promises. Never cleared: a waiter whose timer
   * fires after the operation ended still owes it the full budget, which a
   * settle refresh the operation started may still be spending.
   */
  private reconnectStartedAt: number | null = null;

  /**
   * Whether the last start attempt threw, with nothing having retried since.
   * Diagnostic only: it deliberately does NOT feed {@link isStartupSettled},
   * so callers keep treating the snapshot as unknown. Nothing retries
   * automatically, so a failed start stays degraded until the next explicit
   * start(); this flag makes that visible in logs instead of silent.
   */
  private startFailed = false;

  /** Track the in-flight initialization so concurrent callers can await the same work */
  private startPromise: Promise<void> | null = null;

  /**
   * Resolves once the in-flight start has handed its configured servers to
   * the hub (or has ended without doing so), well before their connections
   * settle. Null when no start is in flight.
   */
  private startupHandoff: Promise<void> | null = null;

  /**
   * In-flight user-initiated authentication attempts, keyed by normalized
   * server name. Doubles as the config-reload gate while any attempt runs,
   * and as the shared-credential reconnect gate for each server it holds.
   */
  private readonly inFlightAuthAttempts = new Map<string, Promise<void>>();

  /**
   * Restarts of exited stdio servers, keyed by normalized server name, so the
   * parallel calls that all fail when one process exits share one restart.
   */
  private readonly stdioRestarts = new Map<
    string,
    Promise<Error | undefined>
  >();

  /**
   * Admission listing failures already recorded. Concurrent admissions, and
   * admissions within the hub's failure TTL, observe one shared error object.
   */
  private readonly recordedAdmissionListingFailures = new WeakSet<object>();

  /**
   * Last queued targeted operation per server. Disable and remove publish
   * their status before the old process exits, so the next operation on that
   * server must wait for the stop instead of racing the exiting entry.
   * Doubles as the config-reload gate while any server has an entry.
   */
  private readonly targetedOperationTails = new Map<string, Promise<void>>();

  /** Track server errors from last reload */
  private lastServerErrors: Map<string, Error> = new Map();

  /** Track servers that are currently connecting */
  private connectingServers: Set<string> = new Set();

  /**
   * Depth of in-flight reloads and targeted server operations that update
   * the tool registry. Held for the whole window so {@link isStartupSettled}
   * reports "unknown" even when `connectingServers` is incidentally empty:
   * reloading an already-present server unregisters its tools without ever
   * marking it connecting, which would read as a settled empty snapshot.
   */
  private postStartupReloadDepth = 0;

  /** Serialize settings reloads from file events and plugin reconciliation. */
  private settingsReloadTail: Promise<void> = Promise.resolve();

  /**
   * Open toggle batch per server. Toggles join it until its commit seals it
   * or a later targeted operation on the server closes it.
   */
  private readonly pendingToolToggles = new Map<string, ToolToggleBatch>();

  private pluginServerNamesPersistTail: Promise<void> = Promise.resolve();

  /**
   * In-memory client configuration retained after settings watching stops.
   * Filesystem settings still take precedence when plugin installation adds
   * configuration to the detached session scope.
   */
  private clientMcpConfigs: Record<string, McpServerConfig> | undefined;

  /**
   * The inputs of the last config comparison that found nothing to reload.
   * Every input is an identity: the manager's resolved revision (which every
   * settings change bumps) and the two config maps the comparison reads. A
   * settings-changed event and an explicit reload for the same generation
   * therefore compare once, not once each.
   */
  private unchangedMcpConfigsAt:
    | {
        settingsRevision: number;
        clientConfigs: Record<string, McpServerConfig> | undefined;
        hubConfigs: Record<string, McpServerConfig>;
      }
    | undefined;

  /**
   * Settle-triggered tools refreshes still in flight, keyed by server name.
   * Bulk reloads no longer await registry population per server, so this is
   * folded into {@link isStartupSettled}: "settled" keeps meaning "registry
   * complete" while refreshes land in the background. Entries are bounded by
   * the tools/list deadline, so a wedged server exits within seconds.
   */
  private pendingSettleRefreshes = new Map<string, Promise<void>>();

  /**
   * Running servers whose last tools/list failed: connected, but their tools
   * are unavailable. Each maps to why the response was invalid, or undefined
   * when the request itself failed. Owns the SERVER_TOOLS_UNAVAILABLE
   * transition dedup. Cleared on refresh success, (re)connect success, and
   * stop.
   */
  private toolsUnavailableServers = new Map<
    string,
    McpToolListRejection | undefined
  >();

  /** Shared-credential reconnect attempts already issued by this process. */
  private sharedCredentialReconnects: Set<string> = new Set();

  private toolCallAuthFailures: Set<string> = new Set();

  private sharedCredentialReconnectFingerprints: Map<string, string> =
    new Map();

  /** Watches OAuth storage files for cross-process credential edits. */
  private oauthCredentialWatcher: FSWatcher | null = null;

  /** Debounce handle for OAuth file-change reconciliations. */
  private oauthCredentialSyncTimeout: NodeJS.Timeout | null = null;

  /** Last seen fingerprint per server from shared OAuth storage. */
  private oauthCredentialFingerprints: Map<string, string> = new Map();

  /** Track settings change listener for cleanup */
  private settingsChangeListener: (() => void) | null = null;

  /** Set by stopWatching: only organization settings changes still reload. */
  private reloadsOnlyOrgSettingsChanges = false;

  /**
   * A settings change landed while the start ran, and the reload that
   * applies it is not queued yet.
   */
  private settingsChangedDuringStart = false;

  /**
   * A settings reload skipped because an OAuth flow or a targeted operation
   * was in flight, replayed once neither is.
   */
  private deferredSettingsReload = false;

  /** Override redirect URI for remote/daemon sessions */
  private remoteCallbackUri?: string;

  /** The `oauth.callbackPort` this session's callback registry was built for. */
  private configuredCallbackPort?: number;

  /**
   * Execute an operation with targeted server operation handling.
   * Disables file watching during the operation to prevent global reloads,
   * and runs after any earlier targeted operation on the same server.
   */
  private async withTargetedOperation<T>(
    serverName: string,
    operation: () => Promise<T>
  ): Promise<T> {
    // The registry update spans the queue wait too, so startup does not read
    // as settled between an operation and the next one queued on its server.
    return await this.withToolRegistryUpdate(async () => {
      const run = async (): Promise<T> => {
        this.settingsManager.disableWatching();
        try {
          return await operation();
        } finally {
          this.settingsManager.enableWatching();
        }
      };
      // A later operation on the server closes its open toggle batch, so no
      // toggle overtakes it.
      this.pendingToolToggles.delete(serverName);
      const previous = this.targetedOperationTails.get(serverName);
      const queued = previous ? previous.then(run) : run();
      const tail = queued.then(
        () => undefined,
        () => undefined
      );
      this.targetedOperationTails.set(serverName, tail);
      try {
        return await queued;
      } finally {
        if (this.targetedOperationTails.get(serverName) === tail) {
          this.targetedOperationTails.delete(serverName);
        }
        void this.replayDeferredSettingsReload();
      }
    });
  }

  private async withToolRegistryUpdate<T>(
    operation: () => Promise<T>
  ): Promise<T> {
    // Cover the connection-to-tools handoff too, including synchronous
    // SERVER_STARTED listeners, rather than tracking only tools/list.
    this.postStartupReloadDepth += 1;
    try {
      return await operation();
    } finally {
      this.postStartupReloadDepth -= 1;
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
    }
  }

  /**
   * Start a server and emit the appropriate result event.
   * Handles connecting state and error tracking.
   */
  private async startServerAndEmitResult(serverName: string): Promise<void> {
    if (!this.mcpHub) {
      const serverError = new MetaError('MCP service not initialized');
      this.lastServerErrors.set(serverName, serverError);
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      this.emit(McpServiceEventType.SERVER_STARTED, {
        serverName,
        success: false,
        error: serverError,
      });
      return;
    }

    // Check if server is blocked by organization's MCP policy
    const allServers = canonicalizeMcpServerNameMap(
      await this.mcpSettingsManager.getMcpServers()
    );
    const serverConfig = allServers[serverName];
    if (serverConfig) {
      const isAllowed =
        await this.mcpSettingsManager.checkServerAgainstPolicy(serverConfig);
      if (!isAllowed) {
        const serverError = new MetaError(
          "Server is not on your organization's allowlist. Contact your admin to allow it.",
          { name: serverName }
        );
        this.lastServerErrors.set(serverName, serverError);
        this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
        this.emit(McpServiceEventType.SERVER_STARTED, {
          serverName,
          success: false,
          error: serverError,
        });
        return;
      }
    }

    this.connectingServers.add(serverName);
    const mcpHub = this.mcpHub;
    try {
      await this.runReconnect(() => mcpHub.retryServer(serverName));

      this.connectingServers.delete(serverName);
      this.lastServerErrors.delete(serverName);
      this.toolCallAuthFailures.delete(normalizeServerName(serverName));
      // Fresh connection, fresh slate: a user-initiated retry that wedges
      // again legitimately re-notices.
      this.toolsUnavailableServers.delete(serverName);
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      this.emit(McpServiceEventType.SERVER_STARTED, {
        serverName,
        success: true,
      });
    } catch (error) {
      this.connectingServers.delete(serverName);
      const serverError =
        error instanceof Error ? error : new Error(String(error));
      this.lastServerErrors.set(serverName, serverError);
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      this.emit(McpServiceEventType.SERVER_STARTED, {
        serverName,
        success: false,
        error: serverError,
      });
    }
  }

  /** Runs one hub (re)connect operation, marking {@link reconnectStartedAt}. */
  private runReconnect<T>(operation: () => Promise<T>): Promise<T> {
    this.reconnectStartedAt = performance.now();
    return operation();
  }

  private async refreshServerToolsAfterStart(
    serverName: string
  ): Promise<void> {
    if (this.lastServerErrors.has(serverName)) {
      this.unregisterServerTools(serverName);
      return;
    }

    await this.refreshServerTools([serverName]);
  }

  /**
   * Track a settle-triggered refresh without letting it block the reload loop.
   *
   * The identity guard prevents an older refresh from clearing a newer
   * refresh for the same server. The catch enforces the detached-work
   * boundary: refreshServerTools handles expected tools/list failures itself,
   * while any later metrics, registry, or event-listener failure is logged
   * rather than surfacing as an unhandled rejection.
   */
  private trackSettleRefresh(serverName: string): void {
    let trackedRefresh!: Promise<void>;
    const isCurrent = () =>
      this.pendingSettleRefreshes.get(serverName) === trackedRefresh;
    const refresh = this.refreshServerTools([serverName], { isCurrent }).catch(
      (error) => {
        logException(
          error,
          '[McpService] Settle-triggered tools refresh failed',
          { name: serverName }
        );
      }
    );
    trackedRefresh = refresh.finally(() => {
      if (this.pendingSettleRefreshes.get(serverName) === trackedRefresh) {
        this.pendingSettleRefreshes.delete(serverName);
        this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      }
    });
    this.pendingSettleRefreshes.set(serverName, trackedRefresh);
  }

  private static getEnabledServerConfigs(
    configs: Record<string, McpServerConfig>
  ): Record<string, McpServerConfig> {
    return Object.fromEntries(
      Object.entries(configs).filter(([, config]) => !config.disabled)
    );
  }

  private static getChangedServerNames(
    currentServers: Record<string, McpServerConfig>,
    updatedServers: Record<string, McpServerConfig>
  ): string[] {
    const enabledCurrentServers =
      McpService.getEnabledServerConfigs(currentServers);
    const allServerNames = new Set([
      ...Object.keys(enabledCurrentServers),
      ...Object.keys(updatedServers),
    ]);

    return Array.from(allServerNames).filter(
      (serverName) =>
        !isSameMcpServerConfig(
          enabledCurrentServers[serverName],
          updatedServers[serverName]
        )
    );
  }

  private static getEnabledServerConfigsAllowedByPolicy(
    configs: Record<string, McpServerConfig>,
    mcpPolicy: McpPolicy | undefined
  ): Record<string, McpServerConfig> {
    return Object.fromEntries(
      Object.entries(configs).filter(([_, config]) => {
        if (config.disabled) {
          return false;
        }
        return McpSettingsManager.isServerAllowedByPolicy(config, mcpPolicy);
      })
    );
  }

  /**
   * Stop a server and emit the appropriate result event.
   */
  private async stopServerAndEmitResult(serverName: string): Promise<void> {
    if (!this.mcpHub) return;

    // Status reads the saved settings, so repaint it now: the stop below
    // waits for the process to exit, which takes seconds for a server that
    // outlives stdin EOF.
    this.emit(McpServiceEventType.SERVERS_RELOADING);
    const servers = this.mcpHub.getServers();
    if (servers[serverName]) {
      await this.mcpHub.removeServer(serverName);
    }
    this.toolsUnavailableServers.delete(serverName);
    this.emit(McpServiceEventType.SERVER_STOPPED, {
      serverName,
      success: true,
    });
  }

  /**
   * Per-server callback invoked by {@link McpHub.reloadServers} as each
   * server finishes its stop or start attempt during a bulk reload.
   *
   * Mirrors the bookkeeping that {@link startServerAndEmitResult} and
   * {@link stopServerAndEmitResult} do for single-server operations so that
   * `connectingServers`, `lastServerErrors`, the tool registry, and
   * subscribers of `SERVER_STARTED` / `SERVER_STOPPED` stay in sync while
   * a bulk reload is still in flight.
   */
  private handleServerSettled = async (
    event: McpReloadServerSettleEvent
  ): Promise<void> => {
    const { phase, serverName, success, error } = event;

    // Stop-phase unregisters suppress their own TOOLS_UPDATED; the caller
    // emits one consolidated update at the reload tail to cover them.
    if (phase === 'stop') {
      this.unregisterServerTools(serverName, { emitToolsUpdated: false });
      this.toolsUnavailableServers.delete(serverName);
      if (success) {
        this.lastServerErrors.delete(serverName);
      } else if (error) {
        this.lastServerErrors.set(serverName, error);
      }
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      this.emit(McpServiceEventType.SERVER_STOPPED, {
        serverName,
        success,
        error,
      });
      return;
    }

    // phase === 'start'
    this.connectingServers.delete(serverName);
    if (success) {
      this.lastServerErrors.delete(serverName);
      this.toolCallAuthFailures.delete(normalizeServerName(serverName));
      this.toolsUnavailableServers.delete(serverName);
      // Registry population must not hold the sequential reload loop hostage
      // to one wedged server's tools/list: refresh in the background and let
      // each refresh emit its own per-server TOOLS_UPDATED as it lands (the
      // tools/list_changed canon). pendingSettleRefreshes keeps
      // isStartupSettled() false until every refresh resolves, so "settled"
      // still means the registry is complete.
      this.trackSettleRefresh(serverName);
    } else {
      if (error) {
        this.lastServerErrors.set(serverName, error);
      }
      // Only a seed can be registered for a server that never connected;
      // dropping one changes the catalog now, not at the reload tail.
      this.unregisterServerTools(serverName, {
        emitToolsUpdated: this.isServerSeeded(serverName),
      });
    }
    this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
    this.emit(McpServiceEventType.SERVER_STARTED, {
      serverName,
      success,
      error,
    });
  };

  /**
   * The startup header cannot wait for plugin settings, so it counts the
   * plugin servers this records for the next launch in this directory. Runs are
   * chained so a slower settings read cannot record older names last.
   */
  private persistPluginServerNamesForStartup(): Promise<void> {
    this.pluginServerNamesPersistTail = this.pluginServerNamesPersistTail.then(
      () => this.persistPluginServerNamesForStartupNow()
    );
    return this.pluginServerNamesPersistTail;
  }

  private async persistPluginServerNamesForStartupNow(): Promise<void> {
    try {
      const serverNames =
        await this.mcpSettingsManager.getEnabledPluginMcpServerNames();
      if (this.disposed) return;
      await persistPluginMcpServerNames(
        this.workingDirectory ?? getAgentWorkingDirectory(),
        serverNames
      );
    } catch (error) {
      logWarn('[McpService] Failed to record plugin MCP servers for startup', {
        cause: error,
      });
    }
  }

  /**
   * Bring one server's hub config and credential mode in line with settings
   * without reloading. Only that server changes: a settings change for
   * another server deferred during a targeted operation must still differ
   * from the hub when the deferred reload compares them, or that reload
   * would find nothing to start. Returns whether the server's connection
   * identity changed, which retires the drivers of its running connection.
   */
  private async syncConfigWithoutReload(serverName: string): Promise<boolean> {
    // A resolution that began before a settings change still answers with
    // the older settings, possibly after a reload recorded the newer ones,
    // so one that saw identities recorded meanwhile reads them again.
    let records = this.identityRecords;
    let snapshot = await this.resolveEffectiveMcpConfigs();
    while (records !== this.identityRecords) {
      records = this.identityRecords;
      snapshot = await this.resolveEffectiveMcpConfigs();
    }
    const { effectiveServers: configs, modes } = snapshot;
    const key = normalizeServerName(serverName);
    const previous = this.connectionIdentities.get(key);
    if (this.mcpHub) {
      const hubConfigs: Record<string, McpServerConfig> = {};
      const identities: Record<string, McpConnectionIdentity> = {};
      for (const [name, config] of Object.entries(
        this.mcpHub.getUserMcpConfigs()
      )) {
        if (name === serverName) continue;
        hubConfigs[name] = config;
        identities[name] =
          this.connectionIdentities.get(normalizeServerName(name)) ??
          connectionIdentityOf(config, undefined);
      }
      if (Object.hasOwn(configs, serverName)) {
        hubConfigs[serverName] = configs[serverName];
        identities[serverName] = connectionIdentityOf(
          configs[serverName],
          modes[serverName]
        );
      }
      this.applyConnectionIdentities(this.mcpHub, hubConfigs, identities);
    }
    this.scheduleOAuthCredentialSync();
    void this.persistPluginServerNamesForStartup();
    return this.connectionIdentities.get(key) !== previous;
  }

  private closeOAuthCredentialWatcher(): void {
    if (this.oauthCredentialSyncTimeout) {
      clearTimeout(this.oauthCredentialSyncTimeout);
      this.oauthCredentialSyncTimeout = null;
    }

    if (!this.oauthCredentialWatcher) {
      this.oauthCredentialFingerprints.clear();
      return;
    }

    try {
      untrackFileWatcher(this.oauthCredentialWatcher);
      this.oauthCredentialWatcher.close();
    } catch (error) {
      logWarn('[McpService] Failed closing MCP OAuth credential watcher', {
        cause: error,
      });
    } finally {
      this.oauthCredentialWatcher = null;
      this.oauthCredentialFingerprints.clear();
    }
  }

  private startOAuthCredentialWatcher(): void {
    if (this.oauthCredentialWatcher) {
      return;
    }

    const { dataPath, keyPath } = this.oauthStorage.getStoragePaths();
    const watchDir = path.dirname(dataPath);
    if (!fs.existsSync(watchDir)) {
      return;
    }

    const watchedFileNames = new Set([
      path.basename(dataPath),
      path.basename(keyPath),
    ]);

    try {
      this.oauthCredentialWatcher = fs.watch(
        watchDir,
        (_eventType, filename) => {
          const changedName = stripAtomicTempSuffix(filename?.toString() ?? '');
          if (changedName && !watchedFileNames.has(changedName)) {
            return;
          }
          this.scheduleOAuthCredentialSync();
        }
      );
      trackFileWatcher(this.oauthCredentialWatcher);
      this.oauthCredentialWatcher.on('error', (error) => {
        logWarn('[McpService] MCP OAuth credential watcher error', {
          cause: error,
        });
        this.closeOAuthCredentialWatcher();
      });
    } catch (error) {
      logWarn('[McpService] Failed to watch MCP OAuth credential storage', {
        cause: error,
      });
      return;
    }

    this.scheduleOAuthCredentialSync();
  }

  private scheduleOAuthCredentialSync(): void {
    if (this.oauthCredentialSyncTimeout) {
      return;
    }

    this.oauthCredentialSyncTimeout = setTimeout(() => {
      this.oauthCredentialSyncTimeout = null;
      void this.syncOAuthCredentialState();
    }, 120);
    this.oauthCredentialSyncTimeout.unref?.();
  }

  private async syncOAuthCredentialState(): Promise<void> {
    if (!this.mcpHub) {
      return;
    }

    try {
      const configs = canonicalizeMcpServerNameMap(
        await this.mcpSettingsManager.getMcpServers()
      );
      const oauthServers: Array<
        [string, Extract<McpServerConfig, { type: 'http' | 'sse' }>]
      > = [];
      for (const [serverName, config] of Object.entries(configs)) {
        if (isOAuthEnabledRemoteMcpServer(config)) {
          oauthServers.push([serverName, config]);
        }
      }

      const nextFingerprints = new Map<string, string>();
      for (const [serverName, config] of oauthServers) {
        const normalizedName = normalizeServerName(serverName);
        // A vault-only connection never reads the device grant, so a grant
        // left at its URL says nothing about it.
        if (this.canSignInOnDevice(normalizedName) === false) continue;
        const fingerprint =
          await this.getValidOAuthCredentialFingerprintForConfig(
            normalizedName,
            config
          );
        if (fingerprint) {
          nextFingerprints.set(normalizedName, fingerprint);
        }
      }

      const previousFingerprints = this.oauthCredentialFingerprints;
      const changedServers = new Set<string>();
      for (const serverName of previousFingerprints.keys()) {
        if (
          previousFingerprints.get(serverName) !==
          nextFingerprints.get(serverName)
        ) {
          changedServers.add(serverName);
        }
      }
      for (const serverName of nextFingerprints.keys()) {
        if (
          nextFingerprints.get(serverName) !==
          previousFingerprints.get(serverName)
        ) {
          changedServers.add(serverName);
        }
      }

      this.oauthCredentialFingerprints = nextFingerprints;
      if (changedServers.size === 0) {
        return;
      }

      const runningServers = new Set(
        Object.keys(this.listServers()).map(normalizeServerName)
      );

      for (const serverName of changedServers) {
        this.emitOAuthSupportUpdated(serverName);
        const previousFingerprint = previousFingerprints.get(serverName);
        const fingerprint = this.oauthCredentialFingerprints.get(serverName);
        if (this.canSignInOnDevice(serverName) === false) continue;

        if (runningServers.has(serverName)) {
          // Credentials were externally removed/invalidated while this process
          // still has an active connection. Disconnect this server so status
          // accurately transitions to auth-required instead of stale connected.
          if (previousFingerprint && !fingerprint) {
            this.callbackServer.cancelPendingCallbacksForServer(serverName);
            this.pendingAuthByServer.delete(serverName);
            this.oauthDrivers.delete(serverName);

            let stopError: Error | undefined;
            try {
              await this.mcpHub.removeServer(serverName);
              this.unregisterServerTools(serverName);
              this.lastServerErrors.set(
                serverName,
                new Error('Authentication required')
              );
            } catch (error) {
              stopError =
                error instanceof Error ? error : new Error(String(error));
              this.lastServerErrors.set(serverName, stopError);
            }

            const result: McpReloadResult = stopError
              ? {
                  stoppedServers: [],
                  startedServers: [],
                  erroredServers: [serverName],
                  unchangedServers: [],
                  serverErrors: new Map([[serverName, stopError]]),
                  startAttempts: 0,
                  stopAttempts: 1,
                  startErrors: 0,
                  stopErrors: 1,
                }
              : {
                  stoppedServers: [serverName],
                  startedServers: [],
                  erroredServers: [serverName],
                  unchangedServers: [],
                  serverErrors: new Map([
                    [serverName, new Error('Authentication required')],
                  ]),
                  startAttempts: 0,
                  stopAttempts: 1,
                  startErrors: 0,
                  stopErrors: 0,
                };
            this.emit(McpServiceEventType.SERVERS_RELOADED, result);
          }
          continue;
        }

        if (
          fingerprint &&
          isAuthenticationRequiredError(this.lastServerErrors.get(serverName))
        ) {
          this.scheduleReconnectWithSharedOAuthCredentials(
            serverName,
            fingerprint
          );
        }
      }
    } catch (error) {
      logWarn(
        '[McpService] Failed syncing MCP OAuth credentials from shared storage',
        { cause: error }
      );
    }
  }

  constructor(
    settingsManager = SettingsManager.getInstance(),
    mcpSettingsManager = McpSettingsManager.getInstance(),
    workingDirectory: string | undefined = undefined,
    vault: McpVaultSource = premVaultSource
  ) {
    super();

    this.settingsManager = settingsManager;
    this.mcpSettingsManager = mcpSettingsManager;
    this.vault = vault;
    this.workingDirectory = workingDirectory;

    const storageDir = path.join(getFactoryHome(), getFactoryDirName());
    this.oauthStorage = new McpOAuthCredentialStore(storageDir);
    this.catalogStore = new McpCatalogStore(storageDir);
    this.protocolEras = new McpProtocolEraStore(storageDir);
    this.callbackServer = new OAuthCallbackServer();
  }

  getSettingsManager(): McpSettingsManager {
    return this.mcpSettingsManager;
  }

  /**
   * Set the callback for adding OAuth notifications to the conversation.
   * Should be called during app initialization.
   */
  public setAddMessageCallback(callback: (content: string) => void): void {
    this.addMessageCallback = callback;
  }

  /**
   * Log MCP server startup metrics from a reload result.
   * @param result - The reload result from McpHub
   * @param context - Context string to identify where the reload happened
   */
  private static logMcpServerMetrics(
    result: McpReloadResult,
    context?: string,
    durationMs?: number
  ): void {
    const startAttempts = result.startAttempts;
    const startErrors = result.startErrors;

    const stopAttempts = result.stopAttempts;
    const stopErrors = result.stopErrors;

    // Log raw counts to Axiom - percentages can be calculated via Axiom queries
    const labels = {
      ...(context && { context }),
      outcome: result.erroredServers.length > 0 ? 'error' : 'success',
    };

    Metrics.addToCounter(
      Metric.MCP_SERVERS_TO_START_COUNT,
      startAttempts,
      labels
    );
    Metrics.addToCounter(
      Metric.MCP_SERVERS_START_ERRORED_COUNT,
      startErrors,
      labels
    );
    Metrics.addToCounter(
      Metric.MCP_SERVERS_TO_STOP_COUNT,
      stopAttempts,
      labels
    );
    Metrics.addToCounter(
      Metric.MCP_SERVERS_STOP_ERRORED_COUNT,
      stopErrors,
      labels
    );
    Metrics.addToCounter(
      Metric.MCP_SERVERS_UNCHANGED_COUNT,
      result.unchangedServers.length,
      labels
    );

    Metrics.addToCounter(Metric.MCP_RELOAD_COUNT, 1, labels);
    Metrics.addToCounter(
      Metric.MCP_RELOAD_WITH_ERRORS_COUNT,
      result.erroredServers.length > 0 ? 1 : 0,
      labels
    );
    if (durationMs !== undefined) {
      Metrics.addToCounter(Metric.MCP_RELOAD_LATENCY_MS, durationMs, labels);
    }

    // Also log a human-readable message with details for debugging
    const message = context
      ? `MCP servers reload completed (${context})`
      : 'MCP servers reload completed';

    const mcpServerErrors: Record<string, string> = {};
    result.serverErrors.forEach((error, serverName) => {
      // Store a scrubbed, human-readable error summary per server
      mcpServerErrors[serverName] = error?.message ?? String(error);
    });

    logInfo(message, {
      mcpServersStarted: result.startedServers,
      mcpServersErrored: result.erroredServers,
      mcpServerErrors,
    });
  }

  public async start(): Promise<void> {
    if (this.disposed || this.initialized) {
      return;
    }

    // Folder trust gate (CLI-897): MCP configs are resolved from merged
    // settings, which include attacker-controlled project settings. Do not
    // start servers while the interactive trust prompt is unresolved; a
    // later start() proceeds normally once the folder is trusted.
    if (getFolderTrustService().isTrustGateActive()) {
      logInfo('[McpService] Skipping MCP start: folder not trusted yet');
      return;
    }

    if (!this.startPromise) {
      this.initializing = true;
      this.startFailed = false;
      const handoff = Promise.withResolvers<void>();
      this.startupHandoff = handoff.promise;
      this.startPromise = this.runStartSequence(handoff.resolve).finally(() => {
        handoff.resolve();
        this.startupHandoff = null;
        this.initializing = false;
        this.startPromise = null;
        this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      });
    }

    await this.startPromise;
  }

  /**
   * Point this session's OAuth flows at the configured callback port and
   * host, if any. Nothing is bound here: the loopback listener is
   * process-wide and the driver binds it on the first flow that needs a
   * redirect. A port or host change swaps the registry, so flows aimed at
   * the old redirect URI are cancelled and the next flow uses the new one.
   */
  private configureOAuthCallbackPort(
    servers: Record<string, McpServerConfig>
  ): void {
    if (this.remoteCallbackUri || !hasOAuthEnabledRemoteMcpServers(servers)) {
      return;
    }
    const callbackPort = getConfiguredOAuthCallbackPort(servers);
    if (!callbackPort || callbackPort === this.configuredCallbackPort) {
      return;
    }
    this.configuredCallbackPort = callbackPort;
    this.callbackServer.cancelAllPendingCallbacks();
    this.callbackServer.close();
    logInfo('[McpService] MCP OAuth callback port configured', {
      port: callbackPort,
    });
    this.callbackServer = new OAuthCallbackServer({
      startPort: callbackPort,
      maxAttempts: 1,
    });
  }

  private async runStartSequence(onHandoff: () => void): Promise<void> {
    // Subscribed before the first settings read: the first reload applies
    // what that read returned, so a change that lands while it runs (the
    // organization load replacing its saved copy) is noted here and applied
    // by one reload after the start.
    const settingsChangeHandler = async (event: SettingsChangedEvent) => {
      if (!this.initialized) {
        this.settingsChangedDuringStart = true;
        return;
      }
      // The user servers (cloud) come from the Factory account like the
      // organization's, so a client's merged configs do not cover them.
      if (
        this.reloadsOnlyOrgSettingsChanges &&
        event.level !== SettingsLevel.Org &&
        !event.fromFactoryAccount
      ) {
        return;
      }
      await this.queueSettingsReload();
    };
    const stopListening = () => {
      this.settingsManager.off('settings-changed', settingsChangeHandler);
    };
    this.settingsManager.on('settings-changed', settingsChangeHandler);
    this.settingsChangeListener = stopListening;

    try {
      const [{ effectiveServers: servers, modes }, catalogScope] =
        await Promise.all([
          this.resolveEffectiveMcpConfigs(),
          resolveMcpCatalogScope(),
        ]);
      if (this.disposed) return;
      const identities = this.recordConnectionIdentities(
        connectionIdentitiesOf(servers, modes)
      );
      void this.persistPluginServerNamesForStartup();

      this.configureOAuthCallbackPort(servers);
      if (this.disposed) return;

      this.subscribeToSandboxReinitialization();

      this.mcpHub = new McpHub({
        userMcpConfigs: servers,
        userConnectionIdentities: identities,
        ...(this.workingDirectory ? { cwd: this.workingDirectory } : {}),
        ...(catalogScope
          ? { catalog: { store: this.catalogStore, scope: catalogScope } }
          : {}),
        logger: createMcpLogger('McpHub'),
        clientInfo: getMcpClientInfo(),
        protocolEras: this.protocolEras,
        getOAuthDriver: (serverName, config) => {
          const driver = this.getOrCreateOAuthDriver(serverName, config);
          logInfo('[McpService] getOAuthDriver called', {
            name: serverName,
            found: !!driver,
            serverIds: Array.from(this.oauthDrivers.keys()),
          });
          return driver;
        },
        onAuthFlowCompleted: (info) => {
          this.emitAuthFlowCompleted(info);
        },
        onToolsListChanged: async (serverName) => {
          await this.refreshServerTools([serverName]);
        },
        onToolCallAuthFailure: async (info) => {
          await this.handleToolCallAuthFailure(info);
        },
        onRemoteToolCallSucceeded: (serverName) => {
          this.handleRemoteToolCallSucceeded(serverName);
        },
        onServerSessionChanged: () => {
          this.emit(McpServiceEventType.SERVER_ROWS_MAY_HAVE_CHANGED);
        },
      });

      // Mark configured servers as connecting before reload
      const configs = this.getUserMcpConfigs();
      const runningServers = this.listServers();
      for (const name of Object.keys(configs)) {
        if (!runningServers[name] && !configs[name].disabled) {
          this.connectingServers.add(name);
        }
      }
      this.emit(McpServiceEventType.SERVERS_RELOADING);
      // From here the connecting set is the whole unknown, so the snapshot
      // settles as soon as every still-connecting server holds a seed: the
      // seed phase registers them, in one plan, before the reload connects
      // anything.
      this.startupReloadRequested = true;
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      onHandoff();
      const mcpHub = this.mcpHub;
      await runBlockingStartupPhase(
        StartupPhase.McpCatalogSeed,
        async () => {
          const seeds = await mcpHub.seedServers();
          await this.refreshServerTools(seeds.seeded);
          return seeds;
        },
        {
          attributes: ({ seeded, unseeded }) => ({
            [SpanAttribute.FACTORY_MCP_CATALOG_SEED_HITS]: seeded.length,
            [SpanAttribute.FACTORY_MCP_CATALOG_SEED_MISSES]: unseeded.length,
          }),
        }
      );
      if (this.disposed) return;
      const reloadStart = performance.now();
      const result = await this.runReconnect(() =>
        mcpHub.reloadServers({
          onServerSettled: this.handleServerSettled,
        })
      );
      if (this.disposed) return;
      const reloadDurationMs = performance.now() - reloadStart;
      // Defensive cleanup: handleServerSettled already trims these per-server
      // as each one completes, but any server that never emits (e.g. an
      // unchanged server) is cleared here.
      this.connectingServers.clear();
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      this.emit(McpServiceEventType.SERVERS_RELOADED, result);

      // Log MCP server startup metrics
      McpService.logMcpServerMetrics(result, '', reloadDurationMs);

      // Consolidated tail update covering the stop-phase unregisters, which
      // suppress their own emission. Settle refreshes run in the background
      // and emit their own per-server TOOLS_UPDATED as each lands.
      this.emit(McpServiceEventType.TOOLS_UPDATED);

      void this.warmOAuthSupportForConfiguredServers();

      // Mark as successfully initialized
      this.initialized = true;
    } catch (error) {
      this.startFailed = true;
      this.startupReloadRequested = false;
      this.settingsChangedDuringStart = false;
      stopListening();
      this.settingsChangeListener = null;
      // Cleanup callback server on error
      this.callbackServer.close();
      logWarn('[McpService] Error reloading MCP servers', {
        cause: error,
      });
      this.emit(
        McpServiceEventType.ERROR,
        new MetaError('[McpService] Error reloading MCP servers', {
          cause: error,
        })
      );
      throw error;
    }

    this.reloadsOnlyOrgSettingsChanges = false;

    if (this.settingsChangedDuringStart) {
      // Queued in the same step that clears the latch, so the live catalog
      // stays unsettled from the change to the end of its reload.
      this.settingsChangedDuringStart = false;
      void this.queueSettingsReload().catch((error) => {
        logWarn('[McpService] Config reload after start failed', {
          cause: error,
        });
      });
    }

    // Enable file watching
    this.settingsManager.enableWatching();
    this.startOAuthCredentialWatcher();
  }

  private queueMcpMutation<T>(mutation: () => Promise<T>): Promise<T> {
    this.postStartupReloadDepth += 1;
    const queuedMutation = this.settingsReloadTail.then(mutation);
    this.settingsReloadTail = queuedMutation.then(
      () => undefined,
      () => undefined
    );
    return queuedMutation.finally(() => {
      this.postStartupReloadDepth -= 1;
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
    });
  }

  private queueSettingsReload(opts?: {
    waitForAuthentication?: boolean;
  }): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }

    return this.queueMcpMutation(async () => {
      if (this.disposed) return;
      await this.reloadServersFromSettings(opts);
    });
  }

  /**
   * The servers to run and the credential mode of each, from one settings
   * snapshot: the enabled, policy-allowed settings servers over the client
   * configs whose names no organization row or user server (cloud) owns.
   */
  private async resolveEffectiveMcpConfigs(
    clientConfigs = this.clientMcpConfigs
  ): Promise<{
    canonicalSettingsServers: Record<string, McpServerConfig>;
    effectiveServers: Record<string, McpServerConfig>;
    modes: Record<string, McpCredentialMode>;
  }> {
    const clientEntries = Object.entries(clientConfigs ?? {});
    const { servers, mcpPolicy, owners } =
      await this.mcpSettingsManager.getMcpServerIdentities(
        clientEntries.map(([name]) => name)
      );
    const ownerOf = (name: string) => owners.get(normalizeServerName(name));
    const canonicalSettingsServers = canonicalizeMcpServerNameMap(servers);
    const enabledSettingsServers =
      McpService.getEnabledServerConfigsAllowedByPolicy(
        canonicalSettingsServers,
        mcpPolicy
      );
    // An organization row or a user server (cloud) keeps its name when the
    // member turns it off or policy blocks it, so a client config cannot
    // start under that name, where the vault would answer for it as that row.
    const allowedClientConfigs = Object.fromEntries(
      clientEntries.filter(([name]) => {
        const owner = ownerOf(name);
        return (
          !owner ||
          (owner.source !== SettingsLevel.Org &&
            !VAULT_CONFIG_ORIGINS.has(owner.origin))
        );
      })
    );
    const effectiveServers = canonicalizeMcpServerNameMap({
      ...allowedClientConfigs,
      ...enabledSettingsServers,
    });

    return {
      canonicalSettingsServers,
      effectiveServers,
      modes: Object.fromEntries(
        Object.keys(effectiveServers).map((name) => [
          name,
          credentialModeOf(name, ownerOf(name)),
        ])
      ),
    };
  }

  /**
   * Records `next`, keeping the recorded identity of a server where `next`
   * builds the same one. Any other server's identity is replaced, or dropped
   * when the server is gone, which retires every driver built under the old
   * one. Callers run it before the hub gets the same configs, so a
   * connection being replaced is handed no credential while the hub stops
   * it. Returns the identities recorded, by the names in `next`.
   */
  private recordConnectionIdentities(
    next: Record<string, McpConnectionIdentity>
  ): Record<string, McpConnectionIdentity> {
    this.identityRecords += 1;
    const recorded = new Map<string, McpConnectionIdentity>();
    const identities: Record<string, McpConnectionIdentity> = {};
    for (const [name, identity] of Object.entries(next)) {
      const key = normalizeServerName(name);
      const current = this.connectionIdentities.get(key);
      const kept =
        current && isSameConnectionIdentity(current, identity)
          ? current
          : identity;
      recorded.set(key, kept);
      identities[name] = kept;
    }
    this.connectionIdentities = recorded;
    return identities;
  }

  /** Records the identities of `servers` and hands both to the hub. */
  private applyConnectionIdentities(
    hub: McpHub,
    servers: Record<string, McpServerConfig>,
    next: Record<string, McpConnectionIdentity>
  ): void {
    hub.setUserMcpConfigsWithoutReload(
      servers,
      this.recordConnectionIdentities(next)
    );
  }

  /**
   * Whether a device sign-in may start for the server's connection: false
   * exactly when the vault binding of its mode refuses one. That is the
   * running connection, else the one the hub builds next. Undefined when no
   * settings snapshot named the server.
   */
  public canSignInOnDevice(serverName: string): boolean | undefined {
    const key = normalizeServerName(serverName);
    const mode = (
      this.mcpHub?.getServers()[key]?.identity ??
      this.connectionIdentities.get(key)
    )?.mode;
    return mode ? !isVaultOnlyCredentialMode(mode) : undefined;
  }

  private async reloadServersFromSettings(opts?: {
    waitForAuthentication?: boolean;
  }): Promise<void> {
    if (!this.mcpHub || this.disposed) {
      return;
    }

    // Folder trust gate (CLI-897): a mid-session cwd change can refresh
    // settings into an untrusted workspace; do not pick up its MCP configs
    // until the trust prompt is resolved.
    if (getFolderTrustService().isTrustGateActive()) {
      logInfo('[McpService] Skipping config reload: folder not trusted yet');
      return;
    }

    if (this.inFlightAuthAttempts.size > 0) {
      if (!opts?.waitForAuthentication) {
        logInfo(
          '[McpService] Deferring config reload - authentication in progress for',
          { name: Array.from(this.inFlightAuthAttempts.keys()).join(', ') }
        );
        this.deferredSettingsReload = true;
        return;
      }
      logInfo(
        '[McpService] Waiting to reload config until authentication completes',
        { name: Array.from(this.inFlightAuthAttempts.keys()).join(', ') }
      );
      await Promise.allSettled(this.inFlightAuthAttempts.values());
      if (this.disposed) return;
      await this.reloadServersFromSettings(opts);
      return;
    }

    if (this.targetedOperationTails.size > 0) {
      logInfo(
        '[McpService] Deferring config reload - targeted server operation in progress'
      );
      this.deferredSettingsReload = true;
      return;
    }

    try {
      const change = await this.diffMcpConfigs(this.mcpHub);
      if (this.disposed) return;
      if (!change) {
        this.emit(McpServiceEventType.SERVER_ROWS_MAY_HAVE_CHANGED);
        return;
      }
      const { updatedServers, modes, changedServerNames } = change;
      const mcpHub = this.mcpHub;
      this.applyConnectionIdentities(
        mcpHub,
        updatedServers,
        connectionIdentitiesOf(updatedServers, modes)
      );
      void this.persistPluginServerNamesForStartup();

      this.configureOAuthCallbackPort(updatedServers);

      for (const name of changedServerNames) {
        this.callbackServer.cancelPendingCallbacksForServer(name);
        this.pendingAuthByServer.delete(normalizeServerName(name));
      }

      for (const [name, config] of Object.entries(updatedServers)) {
        if (!isOAuthEnabledRemoteMcpServer(config)) {
          this.clearOAuthDriverState(name);
        }
      }
      for (const name of changedServerNames) {
        this.dropOAuthDriverAndVaultAnswer(name);
        if (!Object.prototype.hasOwnProperty.call(updatedServers, name)) {
          this.clearOAuthDriverState(name);
        }
      }

      const runningServers = this.listServers();
      for (const name of Object.keys(updatedServers)) {
        if (!runningServers[name] && !updatedServers[name].disabled) {
          this.connectingServers.add(name);
        }
      }
      this.emit(McpServiceEventType.SERVERS_RELOADING);

      const reloadStart = performance.now();
      const result = await this.runReconnect(() =>
        mcpHub.reloadServers({ onServerSettled: this.handleServerSettled })
      );
      const reloadDurationMs = performance.now() - reloadStart;
      this.connectingServers.clear();
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      if (this.disposed) return;
      this.emit(McpServiceEventType.SERVERS_RELOADED, result);

      McpService.logMcpServerMetrics(result, 'config change', reloadDurationMs);
      this.emit(McpServiceEventType.TOOLS_UPDATED);

      void this.warmOAuthSupportForConfiguredServers(changedServerNames);
      this.scheduleOAuthCredentialSync();
    } catch (error) {
      logWarn('[McpService] Error reloading MCP servers on config change', {
        cause: error,
      });
      this.emit(
        McpServiceEventType.ERROR,
        new MetaError('[McpService] Error reloading MCP servers', {
          cause: error,
        })
      );
    }
  }

  /**
   * Compare the effective MCP configs and credential modes against the
   * hub's. Returns undefined when nothing changed; an unchanged comparison
   * is memoized for its settings revision so the next caller skips it.
   */
  private async diffMcpConfigs(hub: McpHub): Promise<
    | {
        updatedServers: Record<string, McpServerConfig>;
        modes: Record<string, McpCredentialMode>;
        changedServerNames: string[];
      }
    | undefined
  > {
    // Read before resolving: an invalidation that lands mid-resolve yields a
    // higher revision, so memoizing the earlier one only makes the next call
    // compare again.
    const settingsRevision = this.settingsManager.getSettingsRevision();
    const unchangedAt = this.unchangedMcpConfigsAt;
    if (
      unchangedAt?.settingsRevision === settingsRevision &&
      unchangedAt.clientConfigs === this.clientMcpConfigs &&
      unchangedAt.hubConfigs === hub.getUserMcpConfigs()
    ) {
      logInfo(
        '[McpService] MCP config already compared for this settings revision'
      );
      return undefined;
    }

    const {
      canonicalSettingsServers,
      effectiveServers: updatedServers,
      modes,
    } = await this.resolveEffectiveMcpConfigs();
    if (this.disposed) return undefined;
    this.pruneOAuthSupportState(canonicalSettingsServers);
    const currentServers = hub.getUserMcpConfigs();
    const configChangedNames = McpService.getChangedServerNames(
      currentServers,
      updatedServers
    );
    // A server whose recorded identity this snapshot replaces is rebuilt:
    // an owner change at the same config (a removed local override revealing
    // a user server (cloud)) hands it to another mode. So is a running
    // connection built under an identity no longer recorded: a targeted
    // operation that read the change first recorded the new identity and
    // retired the connection without rebuilding it. The reload records
    // identities from these same configs and modes, so a rebuilt connection
    // stays on the next pass.
    const running = hub.getServers();
    const identityChangedNames = [
      ...new Set([...Object.keys(updatedServers), ...Object.keys(running)]),
    ].filter((name) => {
      if (configChangedNames.includes(name)) return false;
      const recorded = this.connectionIdentities.get(normalizeServerName(name));
      const built = running[name]?.identity;
      if (built && built !== recorded) return true;
      return (
        Object.hasOwn(updatedServers, name) &&
        !(
          recorded &&
          isSameConnectionIdentity(
            recorded,
            connectionIdentityOf(updatedServers[name], modes[name])
          )
        )
      );
    });
    const changedServerNames = [...configChangedNames, ...identityChangedNames];
    if (changedServerNames.length > 0) {
      return { updatedServers, modes, changedServerNames };
    }
    this.unchangedMcpConfigsAt = {
      settingsRevision,
      clientConfigs: this.clientMcpConfigs,
      hubConfigs: currentServers,
    };
    logInfo('[McpService] MCP config unchanged');
    return undefined;
  }

  /**
   * Reconcile plugin-contributed MCP settings into an already-started scope.
   *
   * The completion promise is intentionally unbounded (a marketplace clone
   * can take minutes) and holds nothing: {@link isStartupSettled} ignores a
   * pending plugin pass, so a first turn is not promised freshly installed
   * plugins' servers. Once the pass completes, the reload that applies any
   * new settings connects the servers mid-session and announces their tools
   * through the ordinary TOOLS_UPDATED path; only that reload holds the
   * snapshot, through {@link queueMcpMutation}.
   */
  public async reconcileAfterPluginInstall(
    pluginInstallCompletion: Promise<void>,
    refreshSettings: () => Promise<void> = () =>
      getSettingsService().refreshFromSettingsManager({ scope: 'local' })
  ): Promise<void> {
    if (this.disposed) return;
    try {
      await pluginInstallCompletion;
      if (this.disposed) return;
      const started = this.start();
      // Rethrown by the `await started` below; only keeps the rejection from
      // surfacing as unhandled while the hand-off is awaited instead.
      started.catch(() => {});
      // Refresh as soon as start has a hub rather than after its connections
      // settle, so plugin-contributed settings are not delayed by a slow
      // server; the reload still queues behind start's own.
      await (this.startupHandoff ?? started);
      if (this.disposed) return;
      await refreshSettings();
      if (this.disposed) return;
      await started;
      if (this.disposed) return;
      await this.queueSettingsReload({ waitForAuthentication: true });
    } catch (error) {
      logWarn('[McpService] Failed to reconcile MCPs after plugin install', {
        cause: error,
      });
    }
  }

  /**
   * Apply the current settings' MCP configuration, queued behind any reload
   * already in flight, and resolve once the hub reflects it. Never rejects.
   */
  public reloadFromSettings(): Promise<void> {
    return this.queueSettingsReload();
  }

  private async waitForInitializationIfNeeded(): Promise<void> {
    if (this.startPromise) {
      await this.startPromise;
    }
  }

  /**
   * Create an OAuth driver for a server.
   * @param name - Server name
   * @param url - Server URL
   * @param showNotifications - Whether to show notifications and auto-open browser
   * @param discovery - Optional OAuth discovery result with metadata
   */
  private createOAuthDriver({
    serverName,
    identity,
    showNotifications = false,
    discovery,
    configuredOAuth,
    authorizationChallenge,
    replaceClientOnConnect = false,
    onAuthorizationRequired,
    onAuthorizationReceived,
  }: CreateOAuthDriverParams): McpOAuthDriver {
    const { config } = identity;
    if (!isRemoteMcpServer(config)) {
      throw new MetaError('MCP OAuth applies only to a remote server', {
        name: serverName,
      });
    }
    const serverUrl = config.url;
    const isLive = () =>
      this.connectionIdentities.get(normalizeServerName(serverName)) ===
      identity;
    const assertLive = () => {
      if (!isLive()) {
        throw new MetaError(
          'This MCP connection was replaced and no longer sends credentials',
          { name: serverName }
        );
      }
    };
    const driver = new McpOAuthDriver({
      serverName,
      serverUrl,
      storage: this.oauthStorage,
      vault: bindVault({
        serverName,
        config,
        mode: identity.mode,
        vault: this.vault,
        assertLive,
        onReconnect: () =>
          this.markServerRequiresOAuth({ serverName, serverUrl }),
        isConnected: () => this.isServerConnected(serverName),
      }),
      assertLive,
      callbackServer: this.callbackServer,
      replaceClientOnConnect,
      onAuthorizationReceived,
      authorizationTimeoutMs: resolveEnvAsPositiveInt({
        name: EnvironmentVariable.OVERRIDE_MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS,
      }),
      // Drivers are recreated per authentication attempt, so CIMD demotions
      // are remembered here for the process lifetime; after the first
      // successful DCR authorization the stored client makes this permanent.
      // Consulted live because a demotion can settle after this driver is
      // constructed (a re-triggered authentication cancels the previous
      // attempt, whose rejection lands asynchronously).
      isClientMetadataUrlRejected: () =>
        this.cimdRejectedServers.has(normalizeServerName(serverName)),
      onClientMetadataUrlRejected: () => {
        this.cimdRejectedServers.add(normalizeServerName(serverName));
      },
      onNotification: (notification) => {
        // Only show notifications when enabled
        if (showNotifications && this.addMessageCallback) {
          this.addMessageCallback(notification);
        }
      },
      onAuthRequired: (info) => {
        onAuthorizationRequired?.();
        this.markServerRequiresOAuth({
          serverName: info.serverName,
          serverUrl,
        });
        if (!showNotifications) {
          return;
        }
        this.pendingAuthByServer.set(
          normalizeServerName(info.serverName),
          info
        );
        this.emit(McpServiceEventType.AUTH_REQUIRED, info);
        if (!isLive()) return;
        this.oauthDrivers.set(
          normalizeServerName(serverName),
          this.createOAuthDriver({
            serverName,
            identity,
            discovery,
            configuredOAuth,
            authorizationChallenge,
          })
        );
      },
      autoOpenBrowser: showNotifications, // Auto-open browser when showing notifications
      ...configuredOAuthDriverOptions(configuredOAuth),
      remoteCallbackUri: this.remoteCallbackUri,
      initialAuthorizationChallenge: authorizationChallenge,
      discoveredMetadata: discovery
        ? {
            resourceMetadata: discovery.resourceMetadata,
            authServerMetadata: discovery.authServerMetadata,
            scopes: discovery.scopes,
          }
        : undefined,
    });
    this.driverIdentities.set(driver, identity);
    return driver;
  }

  private clearOAuthDriverState(serverName: string): void {
    this.oauthDrivers.delete(serverName);
    this.pendingAuthByServer.delete(normalizeServerName(serverName));
    this.clearOAuthSupportState(serverName);
  }

  private getOrCreateOAuthDriver(
    serverName: string,
    config: Extract<McpServerConfig, { type: 'http' | 'sse' }>
  ): McpOAuthDriver | undefined {
    if (!isOAuthEnabledRemoteMcpServer(config)) {
      this.clearOAuthDriverState(serverName);
      return undefined;
    }

    // The connection takes the identity recorded for its server now: the
    // hub builds a connection only from configs handed over with one.
    const identity = this.connectionIdentities.get(
      normalizeServerName(serverName)
    );
    if (!identity) {
      throw credentialModeUnknown(serverName);
    }
    if (
      !isSameConnectionIdentity(
        identity,
        connectionIdentityOf(config, identity.mode)
      )
    ) {
      // No snapshot outage: the hub connects with a config other than the
      // one this identity was recorded from.
      logWarn(
        '[McpService] MCP connection config does not match its recorded identity',
        { name: serverName }
      );
      throw credentialModeUnknown(serverName);
    }
    const existingDriver = this.oauthDrivers.get(serverName);
    if (
      existingDriver &&
      this.driverIdentities.get(existingDriver) === identity
    ) {
      return existingDriver;
    }

    const cacheKey = this.getOAuthSupportCacheKey({
      serverName,
      serverUrl: config.url,
    });
    const discovery = this.applyOAuthSupportRequiresAuthOverride(
      cacheKey,
      this.oauthSupportCache.get(cacheKey)
    );
    const driver = this.createOAuthDriver({
      serverName,
      identity,
      discovery: discovery?.requiresAuth ? discovery : undefined,
      configuredOAuth: resolveConfiguredOAuthOptions(serverName, config),
    });
    this.oauthDrivers.set(serverName, driver);
    return driver;
  }

  /**
   * Drops the server's OAuth driver and what the vault holds for it, so the
   * next request builds a new driver and asks Prem again.
   */
  private dropOAuthDriverAndVaultAnswer(serverName: string): void {
    this.oauthDrivers.delete(serverName);
    this.vault.forget(serverName);
  }

  /**
   * Set the remote callback URI for daemon sessions.
   * When set, OAuth drivers will use this URI instead of localhost.
   *
   * Drivers capture the redirect URI used for registration, so a frontend
   * switch invalidates cached drivers before the next connection attempt.
   */
  public async setRemoteCallbackUri(uri: string | undefined): Promise<void> {
    if (this.remoteCallbackUri === uri) {
      return;
    }
    this.remoteCallbackUri = uri;
    this.callbackServer.cancelAllPendingCallbacks();
    this.pendingAuthByServer.clear();
    this.oauthDrivers.clear();

    if (uri === undefined && this.initialized) {
      const servers = canonicalizeMcpServerNameMap(
        await this.mcpSettingsManager.getEnabledMcpServers()
      );
      this.configureOAuthCallbackPort(servers);
    }
  }

  /**
   * Restart already-running stdio MCP servers when the sandbox is
   * reinitialized mid-session (enable/disable, mode, or policy change) so they
   * re-spawn under the new confinement instead of keeping their stale env.
   */
  private subscribeToSandboxReinitialization(): void {
    if (this.sandboxReinitUnsubscribe) return;
    this.sandboxReinitUnsubscribe = getSandboxService().onReinitialized(
      async () => {
        const mcpHub = this.mcpHub;
        if (!mcpHub) return;
        try {
          // Reconcile tool/error state via the reload path's settle handler so
          // a failed restart drops the dead server's tools. Held as a registry
          // update like a retry: a replaced server is neither connecting nor
          // refreshing until its replacement connects, so nothing else keeps
          // the catalog unsettled across the connect.
          const restarted = await this.withToolRegistryUpdate(() =>
            this.runReconnect(() =>
              mcpHub.restartStdioServers({
                onServerSettled: this.handleServerSettled,
              })
            )
          );
          if (restarted.length > 0) {
            this.emit(McpServiceEventType.TOOLS_UPDATED);
          }
        } catch (error) {
          logWarn(
            '[McpService] Failed to restart stdio servers after sandbox change',
            { error }
          );
        }
      }
    );
  }

  /**
   * Single-flight: shutdown has more than one path into here (wire close,
   * signal, scope disposal), and every caller must resolve only when the
   * servers are actually closed, not when another caller happened to get
   * there first.
   */
  public cleanup(): Promise<void> {
    this.cleanupPromise ??= this.cleanupOnce();
    return this.cleanupPromise;
  }

  private async cleanupOnce(): Promise<void> {
    this.disposed = true;
    this.initialized = false;
    this.startupReloadRequested = false;
    this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
    // Before draining the in-flight startup below: otherwise connections that
    // finish after disposal (each can take up to its connect timeout) are
    // registered for an agent that is already gone.
    this.mcpHub?.beginShutdown();
    this.unregisterAllMcpTools();
    this.closeOAuthCredentialWatcher();
    this.callbackServer.cancelAllPendingCallbacks();
    this.pendingAuthByServer.clear();
    this.inFlightAuthAttempts.clear();

    if (this.sandboxReinitUnsubscribe) {
      this.sandboxReinitUnsubscribe();
      this.sandboxReinitUnsubscribe = null;
    }

    // A startup already in flight must finish before its resources are closed.
    // The disposed checks prevent it from publishing tools or new listeners.
    await this.startPromise?.catch(() => {});
    await this.settingsReloadTail;

    // Server operations that write settings (a toggle batch, a save, an
    // enable) queue outside settingsReloadTail, so drain them too: a request
    // made just before exit must land before the servers close.
    while (this.targetedOperationTails.size > 0) {
      await Promise.all([...this.targetedOperationTails.values()]);
    }

    // Close all MCP servers (terminates chrome-devtools, playwright, etc.)
    if (this.mcpHub) {
      try {
        await this.mcpHub.closeAllServers();
      } catch (error) {
        logWarn('[McpService] Error closing MCP servers', { error });
      }
    }

    if (this.settingsChangeListener) {
      this.settingsChangeListener();
      this.settingsChangeListener = null;
    }
    try {
      this.callbackServer.close();
    } catch (error) {
      logWarn('[McpService] Error closing callback server', { error });
    }
  }

  /**
   * Stop watching for config file changes.
   * Used by ACP to prevent file watcher from interfering with merged configs.
   * Organization settings changes still reload, keeping the client configs,
   * so a server the organization withdraws or its policy blocks stops. Such
   * a reload reads every settings level, so a local file edit made since
   * applies with it.
   */
  public async stopWatching(): Promise<void> {
    this.reloadsOnlyOrgSettingsChanges = true;
    this.closeOAuthCredentialWatcher();
    logInfo('[McpService] Stopped watching for config file changes');
  }

  /**
   * Get all available tools from all MCP servers.
   * Returns an empty object if MCP service is not initialized.
   * @param opts.includeDisabled - If true, includes tools that are disabled in the config
   */
  public async getAllTools(opts?: {
    includeDisabled?: boolean;
  }): Promise<Record<string, McpTool[]>> {
    await this.waitForInitializationIfNeeded();

    if (!this.mcpHub) {
      throw new MetaError('MCP service not initialized');
    }

    try {
      return toolsByServer(await this.mcpHub.listAllTools(opts));
    } catch (error) {
      logException(error, '[McpService] Failed to list tools');
      return {};
    }
  }

  /**
   * Finds a tool in the current listing, waiting for startup only when it is
   * not listed yet, since startup may still list it. A listed tool, a seeded
   * server's included, resolves at once: waiting would hold a call to it
   * behind every server still connecting.
   */
  private async findTool(
    match: (serverName: string, tools: McpTool[]) => McpTool | undefined
  ): Promise<{ serverName: string; tool: McpTool } | undefined> {
    const find = (listing: Record<string, McpTool[]>) => {
      for (const [serverName, tools] of Object.entries(listing)) {
        const tool = match(serverName, tools);
        if (tool) {
          return { serverName, tool };
        }
      }
      return undefined;
    };
    return (
      find(await this.getAllToolsSnapshot()) ?? find(await this.getAllTools())
    );
  }

  public async getTool(
    serverName: string,
    toolName: string
  ): Promise<McpTool | undefined> {
    const found = await this.findTool((name, tools) =>
      name === serverName
        ? tools.find((tool) => tool.name === toolName)
        : undefined
    );
    return found?.tool;
  }

  /**
   * Snapshot variant of {@link getAllTools} that does NOT await MCP
   * initialization. Returns `{}` if the hub has not been constructed yet,
   * otherwise returns whatever tools are currently reachable on the hub.
   *
   * Use this on hot paths (e.g. the JSON-RPC list_mcp_tools handler) where
   * blocking on the initial bulk reload would freeze the UI. Consumers
   * should refresh via MCP_STATUS_CHANGED notifications as servers come
   * online.
   */
  public async getAllToolsSnapshot(opts?: {
    includeDisabled?: boolean;
  }): Promise<Record<string, McpTool[]>> {
    if (!this.mcpHub) {
      return {};
    }

    try {
      return toolsByServer(await this.mcpHub.listAllTools(opts));
    } catch (error) {
      logException(error, '[McpService] Failed to list tools (snapshot)');
      return {};
    }
  }

  /** Bind schemas and connection authority before the shared permission pipeline runs. */
  public async prepareToolForInvocation(
    registered: FactoryTool,
    signal?: AbortSignal
  ): Promise<AdmittedTool | undefined> {
    const identity = registered.mcpIdentity;
    const hub = this.mcpHub;
    if (
      !identity ||
      !hub ||
      !(await hub.bindsInvocationAtAdmission(identity.serverName, signal))
    )
      return undefined;
    const pending = this.stdioRestarts.get(
      normalizeServerName(identity.serverName)
    );
    if (pending) {
      const error = await settleUnlessAborted(pending, signal);
      if (error) throw error;
    }
    const isClosedStdio = () => {
      const server = hub.getServers()[identity.serverName];
      return (
        server !== undefined &&
        server.config.type !== 'http' &&
        server.config.type !== 'sse' &&
        server.client.transport === undefined
      );
    };
    const restart = async () => {
      const error = await settleUnlessAborted(
        this.restartExitedStdioServer(identity.serverName),
        signal
      );
      if (error) throw error;
    };
    // A failure before onListing is a failed listing; one after it is a
    // refusal of a listing that succeeded.
    let listed = false;
    let activeMs = 0;
    const prepare = async (priorElapsedMs = 0) => {
      listed = false;
      const startedAt = performance.now();
      try {
        return await hub.prepareToolInvocation(
          identity.serverName,
          identity.toolName,
          signal,
          (listing) => {
            listed = true;
            this.applyToolListings(new Map([[identity.serverName, listing]]));
          },
          priorElapsedMs
        );
      } finally {
        activeMs = priorElapsedMs + (performance.now() - startedAt);
      }
    };
    const fail = (error: unknown): never => {
      if (!listed && !signal?.aborted && !this.disposed) {
        this.recordAdmissionListingFailure(
          identity.serverName,
          error,
          activeMs
        );
      }
      throw error;
    };
    // No tools/call has been dispatched at admission. Reuse the existing
    // coalesced restart owner, including when the process exits during listing.
    const restarted = isClosedStdio();
    if (restarted && !signal?.aborted) await restart();
    const prepared = await prepare().catch(async (error: unknown) => {
      if (
        restarted ||
        signal?.aborted ||
        this.disposed ||
        (error instanceof SdkError &&
          error.code === SdkErrorCode.RequestTimeout) ||
        !isClosedStdio()
      )
        return fail(error);
      // The retry keeps the invocation's one budget; restart time is not charged.
      await restart();
      return await prepare(activeMs).catch(fail);
    });
    if (!prepared.isCurrent()) {
      throw new MetaError(
        'The MCP tool catalog changed before execution; retry the tool call'
      );
    }
    // Publishing the admitted listing can add a sibling that moves this
    // tool's registry id, llmId, Script path, and Claude Code name, so the
    // call takes the names its server's registration now holds for it rather
    // than the ones it was dispatched under. A tool the listing withdrew
    // keeps those, which no registration holds, so execution refuses it.
    const names = this.registeredToolFor(identity) ?? registered;
    const tool = McpService.createMcpTool(prepared.tool, identity.serverName, {
      id: names.id,
      llmId: names.llmId,
      scriptPath: names.scriptPath,
      claudeCodeName: names.mcpIdentity?.claudeCodeName,
    });
    return {
      tool,
      mcpInvocation: prepared,
      executor: new McpToolExecutor(
        identity.serverName,
        identity.toolName,
        this,
        // The listing owns schema identity across admissions and cache hits.
        prepared.tool.inputSchema,
        tool.mcpIdentity?.outputSchema !== undefined,
        prepared
      ),
    };
  }

  private catalogRefreshTurn?: { turnId: string; promise: Promise<void> };

  /** Demand-driven turn refresh; never removes registrations just because time passed. */
  public async refreshExpiredToolsForTurn(turnId: string): Promise<void> {
    if (!this.mcpHub) return;
    if (this.catalogRefreshTurn?.turnId === turnId) {
      return await this.catalogRefreshTurn.promise;
    }
    const promise = this.refreshServerTools(
      this.mcpHub.getExpiredToolCatalogServers()
    );
    this.catalogRefreshTurn = { turnId, promise };
    await promise;
  }

  public async callTool({
    serverName,
    toolName,
    args,
    sessionId = 'unknown-session',
    signal,
    prepared,
    onDispatched,
    onStatus,
  }: CallToolParams): Promise<CallToolResult> {
    // A server the hub is running or connecting needs only its own
    // connection, which the hub joins; waiting for the whole start would hold
    // the call behind every other server still connecting.
    if (this.startPromise && !this.mcpHub?.hasConnection(serverName)) {
      await settleUnlessAborted(this.startPromise, signal);
    }

    const mcpHub = this.mcpHub;
    if (!mcpHub) {
      throw new MetaError('MCP service not initialized');
    }

    // An unsent call is re-issued after a stdio restart, so the listener is
    // shared across attempts and still reports a single dispatch.
    let reportedDispatch = false;
    const reportDispatch = onDispatched
      ? () => {
          if (reportedDispatch) return;
          reportedDispatch = true;
          onDispatched();
        }
      : undefined;
    const call = () =>
      mcpHub.callTool(
        serverName,
        toolName,
        args,
        sessionId,
        undefined,
        signal,
        prepared,
        reportDispatch,
        onStatus
      );
    const exited = (phase: ClosedStdioTransportPhase) =>
      phase === ClosedStdioTransportPhase.InFlight
        ? `MCP server ${serverName} exited while handling this call`
        : `MCP server ${serverName} exited before this call was sent`;
    const notRestarted = (
      phase: ClosedStdioTransportPhase,
      restartError: Error,
      cause?: McpStdioTransportClosedError
    ) =>
      new MetaError(
        `${exited(phase)} and could not be restarted (${restartError.message}); the call was not retried.`,
        { name: serverName, toolName, stage: phase, cause }
      );

    // McpHub.retryServer removes the server entry until the new process has
    // connected, so a call arriving mid-restart would otherwise fail on the
    // missing entry rather than on the exit that caused it.
    const pending = this.stdioRestarts.get(normalizeServerName(serverName));
    if (pending) {
      const restartError = await settleUnlessAborted(pending, signal);
      if (restartError) {
        throw notRestarted(ClosedStdioTransportPhase.NotSent, restartError);
      }
    }
    try {
      return await call();
    } catch (error) {
      if (
        this.disposed ||
        !this.mcpHub ||
        !(error instanceof McpStdioTransportClosedError)
      ) {
        throw error;
      }
      // A stdio server that exited stays dead for the session unless it is
      // respawned. Only a call that never reached the server is re-issued; one
      // in flight when the process exited may or may not have committed its
      // side effect.
      const restartError = await settleUnlessAborted(
        this.restartExitedStdioServer(serverName),
        signal
      );
      if (restartError) {
        throw notRestarted(error.phase, restartError, error);
      }
      if (error.phase === ClosedStdioTransportPhase.InFlight) {
        throw new MetaError(
          `${exited(error.phase)} and has been restarted; the call was not retried. Repeat it if it is safe to do so.`,
          { name: serverName, toolName, stage: error.phase, cause: error }
        );
      }
      logWarn('Stdio MCP server restarted; re-issuing the unsent call', {
        name: serverName,
        toolName,
      });
      return await call();
    }
  }

  /**
   * Resolves to the reason the server is still down, or undefined once it is
   * connected. Queued behind the mutation tail because a reload that stopped
   * this server may already be re-adding it: `McpHub.addServer` registers a
   * server only after it connects, so a concurrent spawn for the same name
   * would leave one process orphaned. Once dequeued, a server the reload
   * brought back is left alone and a server it removed stays down.
   */
  private restartExitedStdioServer(
    serverName: string
  ): Promise<Error | undefined> {
    const normalizedName = normalizeServerName(serverName);
    const pending = this.stdioRestarts.get(normalizedName);
    if (pending) {
      return pending;
    }
    const restart = this.queueMcpMutation(async () => {
      if (this.disposed || !this.mcpHub) {
        return new MetaError('MCP service not initialized');
      }
      if (
        this.mcpHub.getServers()[normalizedName]?.client.transport !== undefined
      ) {
        return undefined;
      }
      await this.syncConfigWithoutReload(normalizedName);
      if (!this.connectionIdentities.has(normalizedName)) {
        return new MetaError('Server configuration not found', {
          name: normalizedName,
        });
      }
      await this.retryServer(normalizedName);
      // A failed start is recorded, not thrown, by startServerAndEmitResult.
      return this.lastServerErrors.get(normalizedName);
    }).finally(() => {
      this.stdioRestarts.delete(normalizedName);
    });
    this.stdioRestarts.set(normalizedName, restart);
    return restart;
  }

  private async handleToolCallAuthFailure({
    serverName,
  }: McpToolCallAuthFailure): Promise<void> {
    const normalizedName = normalizeServerName(serverName);
    if (this.toolCallAuthFailures.has(normalizedName)) {
      return;
    }
    this.toolCallAuthFailures.add(normalizedName);

    try {
      const configs = canonicalizeMcpServerNameMap(
        await this.mcpSettingsManager.getMcpServers()
      );
      const config = configs[normalizedName];
      if (!isRemoteMcpServer(config)) {
        this.toolCallAuthFailures.delete(normalizedName);
        return;
      }

      const hasStaticAuthorizationHeader =
        hasConfiguredAuthorizationHeader(config);
      const storedOAuthCredential = hasStaticAuthorizationHeader
        ? await this.oauthStorage.readServerCredential(
            normalizedName,
            config.url
          )
        : undefined;
      const hasStoredOAuthAccessToken = Boolean(
        storedOAuthCredential?.tokens?.access_token
      );
      const usesManagedOAuth =
        config.oauth !== false &&
        (!hasStaticAuthorizationHeader || hasStoredOAuthAccessToken);

      if (usesManagedOAuth) {
        // A tool result arrives over a transport that accepted the bearer,
        // and a wrapper server reports a downstream API's 401 the same way,
        // so the text is a hint for the user, never a reason to change the
        // grant. Only an expired token or an HTTP 401 refreshes it.
        logInfo(
          '[McpService] MCP tool result reported an authentication failure; grant kept',
          { name: normalizedName, url: getUrlOrigin(config.url) }
        );
        this.emit(McpServiceEventType.SERVER_ROWS_MAY_HAVE_CHANGED);
        return;
      }

      const authError = new MetaError(
        "Access token rejected. Update this server's token in your MCP configuration.",
        { name: normalizedName }
      );
      await this.disconnectServerWithError({
        serverName: normalizedName,
        error: authError,
        metricsContext: 'tool call authentication failure',
      });
    } catch (error) {
      this.toolCallAuthFailures.delete(normalizedName);
      throw error;
    }
  }

  /**
   * Whether a tool result from this connected server read like an
   * authentication failure since it last connected, signed in, or returned a
   * result without `isError`.
   */
  public hasToolCallAuthHint(serverName: string): boolean {
    return this.toolCallAuthFailures.has(normalizeServerName(serverName));
  }

  private handleRemoteToolCallSucceeded(serverName: string): void {
    if (this.toolCallAuthFailures.delete(normalizeServerName(serverName))) {
      this.emit(McpServiceEventType.SERVER_ROWS_MAY_HAVE_CHANGED);
    }
  }

  private async disconnectServerWithError({
    serverName,
    error,
    metricsContext,
  }: DisconnectServerWithErrorParams): Promise<void> {
    if (!this.mcpHub) {
      throw new MetaError('MCP service not initialized');
    }

    let stopFailed = false;
    if (this.mcpHub.getServers()[serverName]) {
      try {
        await this.mcpHub.removeServer(serverName);
      } catch (removeError) {
        stopFailed = true;
        logException(
          removeError,
          '[McpService] Failed to stop MCP server during error transition',
          { name: serverName }
        );
      }
    }
    this.unregisterServerTools(serverName);
    this.lastServerErrors.set(serverName, error);

    const result: McpReloadResult = {
      stoppedServers: [serverName],
      startedServers: [],
      erroredServers: [serverName],
      unchangedServers: [],
      serverErrors: new Map([[serverName, error]]),
      startAttempts: 0,
      stopAttempts: 1,
      startErrors: 0,
      stopErrors: stopFailed ? 1 : 0,
    };
    this.emit(McpServiceEventType.SERVERS_RELOADED, result);
    McpService.logMcpServerMetrics(result, metricsContext);
  }

  /**
   * Check if the MCP service is initialized and ready.
   */
  public isInitialized(): boolean {
    return this.mcpHub !== null;
  }

  /**
   * Get the list of currently running MCP servers.
   */
  public listServers(): Record<string, McpSubserver> {
    if (!this.mcpHub) {
      return {};
    }
    return this.mcpHub.getServers();
  }

  /** Whether the server runs with a live session, as its status row shows. */
  private isServerConnected(serverName: string): boolean {
    const normalizedName = normalizeServerName(serverName);
    return Object.entries(this.listServers()).some(
      ([name, server]) =>
        normalizeServerName(name) === normalizedName && !server.lostSession
    );
  }

  /**
   * Get the user's MCP server configurations.
   */
  public getUserMcpConfigs(): Record<string, McpServerConfig> {
    if (!this.mcpHub) {
      return {};
    }
    return this.mcpHub.getUserMcpConfigs();
  }

  /**
   * Enable a disabled MCP server and start only that server.
   */
  public async enableServer(
    name: string,
    settingsLevel: SettingsLevel
  ): Promise<void> {
    const normalizedName = normalizeServerName(name);
    await this.withTargetedOperation(normalizedName, async () => {
      const updated = await this.mcpSettingsManager.enableMcpServer(
        normalizedName,
        settingsLevel
      );
      if (!updated) {
        throw new MetaError('MCP server not found in configuration', {
          value: { serverName: normalizedName, settingsLevel },
        });
      }
      await this.syncConfigWithoutReload(normalizedName);
      this.oauthDrivers.delete(normalizedName);

      await this.startServerAndEmitResult(normalizedName);
      await this.refreshServerToolsAfterStart(normalizedName);
      void this.warmOAuthSupportForConfiguredServers([normalizedName]);
    });
  }

  /**
   * Disable an MCP server and stop it.
   */
  public async disableServer(
    name: string,
    settingsLevel: SettingsLevel
  ): Promise<void> {
    const normalizedName = normalizeServerName(name);
    await this.withTargetedOperation(normalizedName, async () => {
      // Get config before disabling to check if it's HTTP
      const configs = canonicalizeMcpServerNameMap(
        await this.mcpSettingsManager.getMcpServers()
      );
      const config = configs[normalizedName];

      const updated = await this.mcpSettingsManager.disableMcpServer(
        normalizedName,
        settingsLevel
      );
      if (!updated) {
        throw new MetaError('MCP server not found in configuration', {
          value: { serverName: normalizedName, settingsLevel },
        });
      }
      await this.syncConfigWithoutReload(normalizedName);

      // Disabling is a connection-lifecycle action: drop the in-memory OAuth
      // driver but keep persisted credentials so re-enabling reconnects
      // without forcing a new authorization flow.
      if (isOAuthEnabledRemoteMcpServer(config)) {
        this.dropOAuthDriverAndVaultAnswer(normalizedName);
      }

      await this.stopServerAndEmitResult(normalizedName);
      this.unregisterServerTools(normalizedName);
      this.lastServerErrors.delete(normalizedName);
      void this.warmOAuthSupportForConfiguredServers([normalizedName]);
    });
  }

  /**
   * Add a new MCP server to the user's configuration and start it.
   * This method handles file watching properly to avoid triggering global reloads.
   */
  public async addServer(name: string, config: McpServerConfig): Promise<void> {
    const normalized = normalizeServerName(name);
    await this.saveServerConfig(normalized, config);
    await this.startAddedServer(normalized);
  }

  /**
   * Save a server config to settings without starting it. Refuses a server
   * the organization MCP policy blocks, so every add path shares one check.
   */
  public async saveServerConfig(
    name: string,
    config: McpServerConfig
  ): Promise<void> {
    const normalizedName = normalizeServerName(name);

    // Checked inside the operation so the save keeps its place in the
    // server's queue.
    await this.withTargetedOperation(normalizedName, async () => {
      if (!(await this.mcpSettingsManager.checkServerAgainstPolicy(config))) {
        throw new MetaError(
          getI18n().t('commands:mcp.add.blockedByPolicy', { name }),
          { name: normalizedName }
        );
      }
      this.clearOAuthSupportState(normalizedName);
      await this.mcpSettingsManager.addMcpServer(
        normalizedName,
        config,
        SettingsLevel.User
      );
      await this.syncConfigWithoutReload(normalizedName);
      this.oauthDrivers.delete(normalizedName);

      if (isOAuthEnabledRemoteMcpServer(config)) {
        void this.warmOAuthSupportForConfiguredServers([normalizedName]);
      } else {
        this.clearOAuthDriverState(normalizedName);
      }
    });
  }

  /**
   * Start a previously saved server and emit status events.
   */
  public async startAddedServer(name: string): Promise<void> {
    await this.withToolRegistryUpdate(async () => {
      this.emit(McpServiceEventType.SERVERS_RELOADING);
      await this.startServerAndEmitResult(name);

      const serverError = this.lastServerErrors.get(name);
      const result: McpReloadResult = {
        stoppedServers: [],
        startedServers: serverError ? [] : [name],
        erroredServers: serverError ? [name] : [],
        unchangedServers: [],
        serverErrors: serverError ? new Map([[name, serverError]]) : new Map(),
        startAttempts: 1,
        stopAttempts: 0,
        startErrors: serverError ? 1 : 0,
        stopErrors: 0,
      };
      this.emit(McpServiceEventType.SERVERS_RELOADED, result);

      await this.refreshServerToolsAfterStart(name);
      void this.warmOAuthSupportForConfiguredServers([name]);
    });
  }

  /**
   * Remove an MCP server from the user's configuration and stop it.
   * This method handles file watching properly to avoid triggering global reloads.
   */
  public async removeServer(
    name: string,
    settingsLevel: SettingsLevel
  ): Promise<void> {
    const normalizedName = normalizeServerName(name);
    await this.withTargetedOperation(normalizedName, async () => {
      const removed = await this.mcpSettingsManager.removeMcpServer(
        normalizedName,
        settingsLevel
      );
      if (!removed) {
        throw new MetaError('MCP server not found in configuration', {
          value: { serverName: normalizedName, settingsLevel },
        });
      }
      // An entry that never ran, such as one hidden under a name an
      // organization row owns, leaves the running connection as it is.
      const replaced = await this.syncConfigWithoutReload(normalizedName);
      if (!replaced && this.connectionIdentities.has(normalizedName)) return;
      // The entry may have replaced one below it, such as a user server
      // (cloud). The hub now holds that config, and a later reload compares
      // configs and finds nothing to start, so the rebuild starts it.
      await this.rebuildServer(normalizedName);
    });
  }

  /**
   * Stops the server and starts it again from the config and identity now
   * recorded for it, or leaves it stopped when the settings no longer name
   * it.
   */
  private async rebuildServer(serverName: string): Promise<void> {
    await this.stopServerAndEmitResult(serverName);
    this.unregisterServerTools(serverName);
    this.oauthDrivers.delete(serverName);
    this.clearOAuthSupportState(serverName);
    if (this.connectionIdentities.has(serverName)) {
      await this.startServerAndEmitResult(serverName);
      await this.refreshServerToolsAfterStart(serverName);
      void this.warmOAuthSupportForConfiguredServers([serverName]);
    }
  }

  /**
   * Whether the hub runs a connection of the server built under an identity
   * no longer recorded for it, so its driver sends no credential. A
   * targeted operation that reads a settings change records the new
   * identity, and no reload may follow to rebuild the connection: with only
   * organization changes reloading, a hand edit of the file sends none.
   */
  private runsRetiredConnection(serverName: string): boolean {
    const identity = this.mcpHub?.getServers()[serverName]?.identity;
    return (
      identity !== undefined &&
      identity !== this.connectionIdentities.get(serverName)
    );
  }

  /**
   * Enable or disable a specific MCP tool without triggering a full server reload.
   * Toggles for one server that arrive in the same tick, or while its batch
   * waits behind another operation on that server, commit as one batch.
   */
  public async toggleTool(
    serverName: string,
    toolName: string,
    enabled: boolean
  ): Promise<void> {
    const normalizedName = normalizeServerName(serverName);

    let batch = this.pendingToolToggles.get(normalizedName);
    if (!batch) {
      const runs: ToolToggleRun[] = [];
      batch = {
        runs,
        failures: this.withTargetedOperation(normalizedName, () =>
          this.commitToolToggles(normalizedName, runs)
        ),
      };
      this.pendingToolToggles.set(normalizedName, batch);
    }
    let run = batch.runs.at(-1);
    if (run?.enabled !== enabled) {
      run = { enabled, toolNames: [] };
      batch.runs.push(run);
    }
    run.toolNames.push(toolName);

    const failures = await batch.failures;
    if (failures.has(run)) {
      throw failures.get(run);
    }
  }

  private async commitToolToggles(
    normalizedName: string,
    runs: readonly ToolToggleRun[]
  ): Promise<Map<ToolToggleRun, unknown>> {
    // On an idle server the operation starts synchronously, before the first
    // toggle has even registered the batch; yield once so same-tick toggles
    // join before it seals.
    await Promise.resolve();
    // A later operation may already have closed this batch and a newer one
    // may be open, so seal only when the open batch is still this one.
    if (this.pendingToolToggles.get(normalizedName)?.runs === runs) {
      this.pendingToolToggles.delete(normalizedName);
    }

    const failures = new Map<ToolToggleRun, unknown>();
    for (const run of runs) {
      try {
        if (run.enabled) {
          await this.mcpSettingsManager.enableMcpTools(
            normalizedName,
            run.toolNames
          );
        } else {
          await this.mcpSettingsManager.disableMcpTools(
            normalizedName,
            run.toolNames
          );
        }
      } catch (error) {
        failures.set(run, error);
      }
    }
    if (failures.size < runs.length) {
      try {
        await this.syncConfigWithoutReload(normalizedName);
        if (this.runsRetiredConnection(normalizedName)) {
          await this.rebuildServer(normalizedName);
        } else {
          await this.refreshServerTools([normalizedName]);
        }
      } catch (error) {
        for (const run of runs) {
          if (!failures.has(run)) {
            failures.set(run, error);
          }
        }
      }
    }
    return failures;
  }

  /**
   * Retry connecting to a failed or disconnected MCP server.
   * @param name - Server name to retry
   */
  public async retryServer(name: string): Promise<void> {
    const normalizedName = normalizeServerName(name);
    await this.withToolRegistryUpdate(async () => {
      await this.syncConfigWithoutReload(normalizedName);
      // A retry asks Prem again, for example after a reconnect on the web.
      this.dropOAuthDriverAndVaultAnswer(normalizedName);

      await this.startServerAndEmitResult(normalizedName);
      await this.refreshServerToolsAfterStart(normalizedName);
      void this.warmOAuthSupportForConfiguredServers([normalizedName]);
    });
  }

  /** Whether client configs set by `setMergedMcpConfigs` are in force. */
  public hasClientMcpConfigs(): boolean {
    return Object.keys(this.clientMcpConfigs ?? {}).length > 0;
  }

  /**
   * Set merged MCP configs (in-memory only, not persisted to disk).
   * Client-owned configs are retained across detached plugin reconciliation.
   */
  public async setMergedMcpConfigs(
    clientConfigs: Record<string, McpServerConfig>
  ): Promise<McpReloadResult> {
    if (!this.mcpHub) {
      throw new MetaError('MCP service not initialized');
    }
    const canonicalClientConfigs = canonicalizeMcpServerNameMap(clientConfigs);

    return await this.queueMcpMutation(async () => {
      if (!this.mcpHub || this.disposed) {
        throw new MetaError('MCP service not initialized');
      }
      this.clientMcpConfigs = canonicalClientConfigs;
      const { effectiveServers: canonicalConfigs, modes } =
        await this.resolveEffectiveMcpConfigs(canonicalClientConfigs);
      if (this.disposed) {
        throw new MetaError('MCP service not initialized');
      }

      // Unregister existing MCP tools before reload
      this.unregisterAllMcpTools();

      for (const serverName of Array.from(this.oauthDrivers.keys())) {
        if (
          !Object.prototype.hasOwnProperty.call(canonicalConfigs, serverName) ||
          !isOAuthEnabledRemoteMcpServer(canonicalConfigs[serverName])
        ) {
          this.clearOAuthDriverState(serverName);
        }
      }
      this.oauthDrivers.clear();

      // Mark new servers as connecting
      const runningServers = this.listServers();
      for (const name of Object.keys(canonicalConfigs)) {
        if (!runningServers[name] && !canonicalConfigs[name].disabled) {
          this.connectingServers.add(name);
        }
      }
      this.emit(McpServiceEventType.SERVERS_RELOADING);
      const mcpHub = this.mcpHub;
      const identities = this.recordConnectionIdentities(
        connectionIdentitiesOf(canonicalConfigs, modes)
      );
      const reloadStart = performance.now();
      const result = await this.runReconnect(() =>
        mcpHub.setUserMcpConfigs(canonicalConfigs, identities)
      );
      const reloadDurationMs = performance.now() - reloadStart;
      // Clear connecting servers and store errors
      this.connectingServers.clear();
      this.lastServerErrors = result.serverErrors;
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      // This reload runs without handleServerSettled, so mirror its clears
      // here: a stopped server is not wedged, and a fresh connection re-arms
      // the unavailable-notice dedup ("fresh connection, fresh slate").
      for (const serverName of [
        ...result.stoppedServers,
        ...result.startedServers,
      ]) {
        this.toolsUnavailableServers.delete(serverName);
      }
      this.emit(McpServiceEventType.SERVERS_RELOADED, result);

      // Log MCP server startup metrics
      McpService.logMcpServerMetrics(result, 'ACP merge', reloadDurationMs);

      // Re-register MCP tools after reload
      await this.registerAllMcpTools();
      void this.warmOAuthSupportForConfiguredServers();

      return result;
    });
  }

  /**
   * Get server errors from the last reload.
   */
  public getServerErrors(): Map<string, Error> {
    return this.lastServerErrors;
  }

  public getPendingAuth(serverName: string): McpAuthRequiredInfo | undefined {
    return this.pendingAuthByServer.get(normalizeServerName(serverName));
  }

  public getPendingAuthServerNames(): string[] {
    return [...this.pendingAuthByServer.keys()];
  }

  /**
   * Monotonic count of genuine OAuth support/credential changes (discovery
   * results, requires-auth marks, external credential adds/removals). Cheap
   * to read, so auth-state fingerprints can cover the OAuth dimension
   * without keychain or settings I/O.
   */
  public getOAuthStateEpoch(): number {
    return this.oauthStateEpoch;
  }

  /**
   * Get servers that are currently connecting.
   */
  public getConnectingServers(): Set<string> {
    return this.connectingServers;
  }

  /**
   * Running servers whose last tools/list failed (see
   * {@link toolsUnavailableServers}). Exposed so session hosts can replay
   * the unavailable-tools notice for transitions that fired before they
   * subscribed (e.g. joined exec startup settles MCP before the runner
   * installs its listener). Filtered by liveness with the same rule as
   * {@link markServerToolsUnavailable}: a server that is no longer running
   * is stopped, not wedged, so a stale entry left by a disconnect path
   * (auth failure, failed retry) must not replay as "connected but its
   * tools/list failed".
   */
  public getToolsUnavailableServers(): string[] {
    return [...this.toolsUnavailableServers.keys()].filter((serverName) =>
      Boolean(this.mcpHub?.getServers()[serverName])
    );
  }

  /**
   * Why a server listed by {@link getToolsUnavailableServers} answered with
   * an invalid tools/list response; undefined when its request failed for
   * another reason, or when it is not unavailable.
   */
  public getToolsUnavailableRejection(
    serverName: string
  ): McpToolListRejection | undefined {
    return this.mcpHub?.getServers()[serverName]
      ? this.toolsUnavailableServers.get(serverName)
      : undefined;
  }

  /**
   * Whether this service's server/tool snapshot is authoritative: false until
   * {@link start} has handed its servers to the hub
   * ({@link startupReloadRequested}), during reloads or targeted updates
   * ({@link postStartupReloadDepth}), and while any server is still
   * connecting or has a settle-triggered tools refresh in flight
   * ({@link pendingSettleRefreshes}) *without* a seeded registration. A
   * server whose tools came from the persisted catalog counts as settled:
   * its seed is the snapshot until the first live list replaces it, so a
   * first turn proceeds on last session's catalog instead of waiting on the
   * connection. A server with no seed keeps the strict rule. False means
   * "state unknown", never "no servers": callers must not treat an empty
   * registry as a real removal or resolution while this is false. A pending
   * plugin install pass ({@link reconcileAfterPluginInstall}) does not hold
   * this: its servers join mid-session. Every transition that can move this
   * (or a server's connecting/connected/failed classification) toward a
   * reader's release condition emits
   * {@link McpServiceEventType.STARTUP_SETTLEMENT_CHANGED}, so readers wait
   * on that event instead of polling. Transitions that only move away from
   * release (a server entering `connectingServers`) are deliberately
   * silent: a waiter woken by them would re-read and keep waiting. The one
   * exception is {@link cleanup}: a disposed service never settles, so it
   * emits once to let every waiter abandon instead of holding its listener
   * and timer until the bound expires.
   */
  public isStartupSettled(): boolean {
    return this.getStartupHoldReason() === undefined;
  }

  /**
   * Why {@link isStartupSettled} reads false, as the bounded label readiness
   * gates report; undefined once settled. A reload or targeted operation is
   * `settings-reload`; everything else that leaves the snapshot unknown (a
   * start that has not handed its servers to the hub, an unseeded server
   * still connecting or listing its tools, a disposed service that will
   * never settle) is `connecting-server`.
   */
  public getStartupHoldReason(): McpReadinessHoldReason | undefined {
    if (this.disposed) {
      return McpReadinessHoldReason.ConnectingServer;
    }
    if (this.postStartupReloadDepth !== 0) {
      return McpReadinessHoldReason.SettingsReload;
    }
    if (!this.initialized && !this.startupReloadRequested) {
      return McpReadinessHoldReason.ConnectingServer;
    }
    for (const serverName of this.connectingServers) {
      if (!this.isServerSeeded(serverName)) {
        return McpReadinessHoldReason.ConnectingServer;
      }
    }
    for (const serverName of this.pendingSettleRefreshes.keys()) {
      if (!this.isServerSeeded(serverName)) {
        return McpReadinessHoldReason.ConnectingServer;
      }
    }
    return undefined;
  }

  public isServerSeeded(serverName: string): boolean {
    return this.registeredToolsByServer.get(serverName)?.seeded === true;
  }

  /**
   * Waits until a server's registered tools are no longer its persisted
   * seed: its first live list replaced them, or the seed was withdrawn.
   * Resolves false when the seed still stands at the startup deadline
   * ({@link startupSettlementDeadlineAt}) or the service is disposed first.
   */
  public waitForLiveTools(serverName: string): Promise<boolean> {
    const createdAt = performance.now();
    return this.waitForSettlement(
      () => !this.isServerSeeded(serverName),
      () => this.disposed,
      () => this.startupSettlementDeadlineAt(createdAt)
    );
  }

  /**
   * The live registered tools `selector` names, once every server it could
   * name (any case variant of its server name) has its live list or none to
   * come ({@link areLiveListsSettled}), or at `notAfter` or the startup
   * deadline, whichever is first. Its server name means the servers with a
   * live list that {@link mcpServerMatcher} picks, preferring an exact
   * spelling only among servers that list tools, as `mcp:` selection does.
   * Undefined when none of them has a live list. An abort of
   * `signal` ends the wait at once.
   */
  public async liveToolsFor(
    { serverName, toolName }: Required<McpSelector>,
    { notAfter, signal }: { notAfter: number; signal?: AbortSignal }
  ): Promise<FactoryTool[] | undefined> {
    const folded = foldServerName(serverName.trim());
    const createdAt = performance.now();
    await this.waitForSettlement(
      () => this.areLiveListsSettled((name) => foldServerName(name) === folded),
      () => this.disposed,
      () => Math.min(this.startupSettlementDeadlineAt(createdAt), notAfter),
      signal
    );
    const live = [...this.registeredToolsByServer].filter(
      ([, { seeded }]) => !seeded
    );
    // mcp: selection prefers an exact spelling only among servers with tools.
    const withTools = new Set(
      live.flatMap(([name, { tools }]) => (tools.length > 0 ? [name] : []))
    );
    const servers = live
      .map(([name]) => name)
      .filter(mcpServerMatcher(withTools, serverName));
    return servers.length === 0
      ? undefined
      : servers.flatMap(
          (name) => this.registeredToolFor({ serverName: name, toolName }) ?? []
        );
  }

  /**
   * Whether every server `matches` accepts has its live list or none to come:
   * start has handed it to the hub, no reload, targeted operation or settings
   * change from the start holds the registry, and it is neither connecting,
   * listing after connect, nor standing on its persisted seed. Unlike
   * {@link getStartupHoldReason}, a seed does not count as settled.
   */
  private areLiveListsSettled(
    matches: (serverName: string) => boolean
  ): boolean {
    if (
      !(this.initialized || this.startupReloadRequested) ||
      this.postStartupReloadDepth !== 0 ||
      this.settingsChangedDuringStart
    ) {
      return false;
    }
    for (const name of this.connectingServers) {
      if (matches(name)) return false;
    }
    for (const name of this.pendingSettleRefreshes.keys()) {
      if (matches(name)) return false;
    }
    for (const [name, { seeded }] of this.registeredToolsByServer) {
      if (seeded && matches(name)) return false;
    }
    return true;
  }

  /**
   * When a startup waiter created at `createdAt` (`performance.now()` ms)
   * gives up on a startup still in flight. The budget is the hub's worst case
   * for the configured servers (per-server `connectTimeout` honoured, remote
   * servers in sequence, a replaced server's teardown), so a valid startup
   * cannot outlive the waiters that promised to deliver its tools. It runs
   * from the later of the waiter's creation and the latest hub (re)connect
   * operation's start ({@link reconnectStartedAt}): the configuration,
   * principal and seed phases before a reload are not charged to it, and a
   * waiter created mid-operation keeps a full budget from its own creation.
   * Before the hub exists the budget is the floor (one default stdio connect
   * plus one list). {@link waitForSettlement} re-reads this each time its
   * timer fires, so a waiter created before the configuration loaded moves
   * onto the reload's deadline once the reload begins; both clocks are
   * monotonic, so a wall-clock correction can neither stretch nor cut the
   * wait.
   */
  private startupSettlementDeadlineAt(createdAt: number): number {
    const boundMs =
      this.mcpHub?.startupSettlementBoundMs() ??
      MCP_STDIO_SERVER_CONNECT_TIMEOUT_MS + getMcpListToolsTimeoutMs();
    return Math.max(createdAt, this.reconnectStartedAt ?? createdAt) + boundMs;
  }

  /** A start that failed or a disposed service never settles. */
  private isStartupAbandoned(): boolean {
    return this.startFailed || this.disposed;
  }

  /**
   * Servers whose registered tools are last session's persisted catalog, not
   * yet confirmed by a live list. Status surfaces still show them connecting;
   * readiness gates treat them as settled, as {@link isStartupSettled} does.
   */
  public getSeededServers(): string[] {
    return [...this.registeredToolsByServer]
      .filter(([, registration]) => registration.seeded)
      .map(([serverName]) => serverName);
  }

  /**
   * Whether the last start attempt threw and nothing has retried since.
   * Callers use this only to explain an unsettled snapshot; it never makes a
   * snapshot authoritative. See {@link startFailed}.
   */
  public hasStartFailed(): boolean {
    return this.startFailed;
  }

  /**
   * Wait until {@link isStartupSettled} reads true, i.e. start has completed
   * and every settle-triggered background tools refresh has landed, so the
   * tool registry is complete. Callers that read the registry synchronously
   * right after a joined startup (exec `--list-tools`, explicit tool-catalog
   * overrides) must await this: settle refreshes deliberately run in the
   * background so one wedged server cannot hold the reload loop hostage.
   *
   * Resolves true once settled. Resolves false — rather than hanging the
   * caller — when start has failed or the bound expires; in-flight refreshes
   * are each bounded by the tools/list deadline, so the default bound is that
   * same window plus a scheduling margin. A false return leaves the registry
   * in its current (possibly partial) state, matching wedged-server behavior.
   */
  public waitForStartupSettled(opts?: {
    timeoutMs?: number;
  }): Promise<boolean> {
    const deadlineAt =
      performance.now() +
      (opts?.timeoutMs ?? getMcpListToolsTimeoutMs() + 5_000);
    return this.waitForSettlement(
      () => this.isStartupSettled(),
      () => this.isStartupAbandoned(),
      () => deadlineAt
    );
  }

  /**
   * Resolves `isReleased()` as soon as it or `isAbandoned()` reads true, or
   * once `deadlineAt()` (absolute `performance.now()` ms) has passed,
   * re-checking on every
   * {@link McpServiceEventType.STARTUP_SETTLEMENT_CHANGED}. The
   * deadline is re-read each time the timer fires and the wait re-armed for
   * whatever remains, so a deadline that moves after the waiter was created
   * (a startup waiter whose reload begins later, see
   * {@link startupSettlementDeadlineAt}) is honoured; the wait expires only
   * when the deadline, as read then, has passed. An abort of `signal`
   * abandons the wait at once.
   */
  private waitForSettlement(
    isReleased: () => boolean,
    isAbandoned: () => boolean,
    deadlineAt: () => number,
    signal?: AbortSignal
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const abandoned = () => isAbandoned() || signal?.aborted === true;
      if (isReleased() || abandoned()) {
        resolve(isReleased());
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let expired = false;
      const check = () => {
        const released = isReleased();
        if (!released && !abandoned() && !expired) {
          return;
        }
        clearTimeout(timer);
        this.off(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED, check);
        signal?.removeEventListener('abort', check);
        resolve(released);
      };
      const arm = () => {
        const remainingMs = deadlineAt() - performance.now();
        if (remainingMs <= 0) {
          expired = true;
          check();
          return;
        }
        timer = setTimeout(arm, remainingMs);
      };
      // The checks above and this subscription share one synchronous block,
      // and every releasing transition emits synchronously, so no wake can
      // be lost.
      this.on(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED, check);
      signal?.addEventListener('abort', check, { once: true });
      arm();
    });
  }

  /**
   * The startup settlement still in flight, or null once startup has settled,
   * no server still stands on its persisted seed, and no settings change
   * from the start still waits for its reload. A turn whose catalog
   * snapshot was taken before settlement hands this off instead of polling.
   * Readiness gates proceed on a seed ({@link isStartupSettled}); this feed
   * does not, because the turn wants the tools the first live list adds, and
   * that replacement emits
   * {@link McpServiceEventType.STARTUP_SETTLEMENT_CHANGED} like every other
   * settlement input. Every caller of an epoch shares one promise, cleared
   * when it settles, so a long turn's response boundaries do not stack
   * listeners and timers. It settles only after the registry
   * reflects the settled servers and resolves to the LLM-facing name of every
   * MCP tool registered then, or to null when start failed, the service was
   * disposed, or the deadline passed first. The deadline is the startup
   * deadline ({@link startupSettlementDeadlineAt}), as for
   * {@link waitForLiveTools}: unlike {@link waitForStartupSettled}'s
   * refresh-only default, an unseeded server may still be connecting. Never
   * rejects.
   */
  public whenStartupSettles(): Promise<ReadonlySet<string> | null> | null {
    if (this.isLiveCatalogSettled()) {
      return null;
    }
    const createdAt = performance.now();
    this.startupSettlement ??= this.waitForSettlement(
      () => this.isLiveCatalogSettled(),
      () => this.isStartupAbandoned(),
      () => this.startupSettlementDeadlineAt(createdAt)
    ).then((settled) => {
      this.startupSettlement = null;
      return settled ? this.getRegisteredToolLlmNames() : null;
    });
    return this.startupSettlement;
  }

  /**
   * {@link isStartupSettled} with no server still standing on its seed and
   * no settings change from the start still waiting for its reload: every
   * server has its live list or none to come.
   */
  private isLiveCatalogSettled(): boolean {
    return !this.disposed && this.areLiveListsSettled(() => true);
  }

  private registeredToolFor({
    serverName,
    toolName,
  }: Required<McpSelector>): FactoryTool | undefined {
    const registration = this.registeredToolsByServer.get(serverName);
    const index =
      registration?.tools.findIndex((tool) => tool.name === toolName) ?? -1;
    const tool =
      index < 0
        ? undefined
        : this.toolRegistry.getTool(registration!.toolIds[index]!);
    return tool?.mcpIdentity?.serverName === serverName &&
      tool.mcpIdentity.toolName === toolName
      ? tool
      : undefined;
  }

  /** Live registered tools only; a pending or seeded catalog is not a known count. */
  public getRegisteredToolCount(serverName: string): number | undefined {
    const registration = this.registeredToolsByServer.get(
      normalizeServerName(serverName)
    );
    return registration && !registration.seeded
      ? registration.toolIds.length
      : undefined;
  }

  /** LLM-facing names of every MCP tool currently registered. */
  public getRegisteredToolLlmNames(): ReadonlySet<string> {
    const names = new Set<string>();
    for (const { toolIds } of this.registeredToolsByServer.values()) {
      for (const toolId of toolIds) {
        const tool = this.toolRegistry.getTool(toolId);
        if (tool) {
          names.add(tool.llmId);
        }
      }
    }
    return names;
  }

  public scheduleReconnectWithSharedOAuthCredentials(
    serverName: string,
    credentialFingerprint: string
  ): void {
    const normalizedName = normalizeServerName(serverName);
    // A sign-in owns the connection until it is cancelled or its own connect
    // and tools refresh settle. A second connect here would replace that
    // client before its tools/list returns, and the hub drops a listing from
    // a replaced client.
    if (
      this.inFlightAuthAttempts.has(normalizedName) ||
      this.sharedCredentialReconnects.has(normalizedName) ||
      this.sharedCredentialReconnectFingerprints.get(normalizedName) ===
        credentialFingerprint
    ) {
      return;
    }

    this.sharedCredentialReconnects.add(normalizedName);
    this.sharedCredentialReconnectFingerprints.set(
      normalizedName,
      credentialFingerprint
    );
    this.connectingServers.add(normalizedName);

    void this.retryServer(normalizedName)
      .catch((error) => {
        logWarn(
          '[McpService] Failed to reconnect with shared MCP OAuth credentials',
          { name: normalizedName, cause: error }
        );
      })
      .finally(() => {
        this.sharedCredentialReconnects.delete(normalizedName);
        this.connectingServers.delete(normalizedName);
        this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      });
  }

  private getOAuthSupportCacheKey({
    serverName,
    serverUrl,
  }: OAuthServerParams): string {
    return `${normalizeServerName(serverName)}:${serverUrl}`;
  }

  private markServerRequiresOAuth({
    serverName,
    serverUrl,
  }: OAuthServerParams): void {
    const normalizedName = normalizeServerName(serverName);
    const cacheKey = this.getOAuthSupportCacheKey({
      serverName: normalizedName,
      serverUrl,
    });
    if (this.oauthServersRequiringAuth.has(cacheKey)) {
      return;
    }

    this.oauthServersRequiringAuth.add(cacheKey);
    this.emitOAuthSupportUpdated(normalizedName);
  }

  private setOAuthSupportCache({
    serverName,
    serverUrl,
    result,
  }: SetOAuthSupportCacheParams): void {
    const normalizedName = normalizeServerName(serverName);
    const cacheKey = this.getOAuthSupportCacheKey({
      serverName: normalizedName,
      serverUrl,
    });
    const cached = this.oauthSupportCache.get(cacheKey);

    if (cached && isDeepStrictEqual(cached, result)) {
      return;
    }

    this.oauthSupportCache.set(cacheKey, result);
    this.emitOAuthSupportUpdated(normalizedName);
  }

  private emitOAuthSupportUpdated(serverName: string): void {
    this.oauthStateEpoch++;
    this.emit(McpServiceEventType.OAUTH_SUPPORT_UPDATED, serverName);
  }

  private applyOAuthSupportRequiresAuthOverride(
    cacheKey: string,
    result: OAuthDiscoveryResult | undefined
  ): OAuthDiscoveryResult | undefined {
    if (!this.oauthServersRequiringAuth.has(cacheKey)) {
      return result;
    }

    if (!result) {
      return { requiresAuth: true };
    }

    return result.requiresAuth ? result : { ...result, requiresAuth: true };
  }

  private async discoverAndCacheOAuthSupport({
    serverName,
    serverUrl,
  }: OAuthServerParams): Promise<OAuthDiscoveryResult | undefined> {
    const normalizedName = normalizeServerName(serverName);
    const cacheKey = this.getOAuthSupportCacheKey({
      serverName: normalizedName,
      serverUrl,
    });
    const cached = this.oauthSupportCache.get(cacheKey);
    if (cached) {
      return this.applyOAuthSupportRequiresAuthOverride(cacheKey, cached);
    }

    const existingWarmup = this.oauthSupportWarmups.get(cacheKey);
    if (existingWarmup) {
      await existingWarmup;
      const warmedResult = this.oauthSupportCache.get(cacheKey);
      return warmedResult
        ? this.applyOAuthSupportRequiresAuthOverride(cacheKey, warmedResult)
        : undefined;
    }

    const warmup = (async () => {
      try {
        const discovered = await OAuthDiscovery.discoverOAuthSupport(
          serverUrl,
          {
            fetchFn: createSandboxedMcpFetch({
              serverName: normalizedName,
              connectionUrl: new URL(serverUrl),
            }),
          }
        );
        if (!this.oauthSupportWarmups.has(cacheKey)) {
          return;
        }
        const result = this.applyOAuthSupportRequiresAuthOverride(
          cacheKey,
          discovered
        );
        if (result) {
          this.setOAuthSupportCache({
            serverName: normalizedName,
            serverUrl,
            result,
          });
        }
      } catch (error) {
        logWarn('[McpService] Error checking OAuth support', {
          name: normalizedName,
          error,
        });
      }
    })().finally(() => {
      this.oauthSupportWarmups.delete(cacheKey);
    });

    this.oauthSupportWarmups.set(cacheKey, warmup);
    await warmup;
    const cachedResult = this.oauthSupportCache.get(cacheKey);
    return cachedResult
      ? this.applyOAuthSupportRequiresAuthOverride(cacheKey, cachedResult)
      : undefined;
  }

  private async warmOAuthSupportForConfiguredServers(
    serverNames?: string[]
  ): Promise<void> {
    try {
      const [allConfigs, mcpPolicy] = await Promise.all([
        this.mcpSettingsManager.getMcpServers(),
        this.mcpSettingsManager.getMcpPolicy(),
      ]);
      const configs = McpService.getEnabledServerConfigsAllowedByPolicy(
        canonicalizeMcpServerNameMap(allConfigs),
        mcpPolicy
      );
      const normalizedServerNames = serverNames
        ? new Set(serverNames.map((name) => normalizeServerName(name)))
        : null;

      for (const [serverName, config] of Object.entries(configs)) {
        const normalizedServerName = normalizeServerName(serverName);
        if (
          normalizedServerNames !== null &&
          !normalizedServerNames.has(normalizedServerName)
        ) {
          continue;
        }

        if (!isOAuthEnabledRemoteMcpServer(config)) {
          continue;
        }
        // A vault-only connection never signs in here, and Prem may refuse
        // to serve it, so it gets no discovery request.
        if (this.canSignInOnDevice(normalizedServerName) === false) continue;

        void this.discoverAndCacheOAuthSupport({
          serverName: normalizedServerName,
          serverUrl: config.url,
        });
      }
    } catch (error) {
      logWarn('[McpService] Error warming OAuth support cache', {
        error,
        serverIds: serverNames,
      });
    }
  }

  private removeOAuthSupportStateWhere(
    shouldDelete: (cacheKey: string) => boolean
  ): void {
    for (const key of Array.from(this.oauthSupportCache.keys())) {
      if (shouldDelete(key)) {
        this.oauthSupportCache.delete(key);
      }
    }

    for (const key of Array.from(this.oauthSupportWarmups.keys())) {
      if (shouldDelete(key)) {
        this.oauthSupportWarmups.delete(key);
      }
    }

    for (const key of Array.from(this.oauthServersRequiringAuth)) {
      if (shouldDelete(key)) {
        this.oauthServersRequiringAuth.delete(key);
      }
    }
  }

  private pruneOAuthSupportState(
    configs: Record<string, McpServerConfig>
  ): void {
    const canonicalConfigs = canonicalizeMcpServerNameMap(configs);
    const configuredRemoteKeys = new Set<string>();
    for (const [serverName, config] of Object.entries(canonicalConfigs)) {
      if (!isOAuthEnabledRemoteMcpServer(config)) {
        continue;
      }

      configuredRemoteKeys.add(
        this.getOAuthSupportCacheKey({
          serverName,
          serverUrl: config.url,
        })
      );
    }
    this.removeOAuthSupportStateWhere((key) => !configuredRemoteKeys.has(key));
  }

  private clearOAuthSupportState(serverName: string): void {
    const normalizedName = normalizeServerName(serverName);
    const prefix = `${normalizedName}:`;
    this.removeOAuthSupportStateWhere((key) => key.startsWith(prefix));
  }

  /**
   * Check if a server supports OAuth authentication.
   * This performs OAuth discovery to determine if the server requires authentication.
   */
  public async checkOAuthSupport(
    serverName: string,
    opts?: { useCacheOnly?: boolean }
  ): Promise<OAuthDiscoveryResult | undefined> {
    const normalizedName = normalizeServerName(serverName);
    const configs = canonicalizeMcpServerNameMap(
      await this.mcpSettingsManager.getMcpServers()
    );
    const config = configs[normalizedName];

    if (!isOAuthEnabledRemoteMcpServer(config)) {
      return { requiresAuth: false };
    }

    const cacheKey = this.getOAuthSupportCacheKey({
      serverName: normalizedName,
      serverUrl: config.url,
    });
    const cached = this.oauthSupportCache.get(cacheKey);
    const requiresAuthOverride = this.oauthServersRequiringAuth.has(cacheKey);

    if (cached) {
      return this.applyOAuthSupportRequiresAuthOverride(cacheKey, cached);
    }

    if (opts?.useCacheOnly) {
      return requiresAuthOverride ? { requiresAuth: true } : undefined;
    }

    return await this.discoverAndCacheOAuthSupport({
      serverName: normalizedName,
      serverUrl: config.url,
    });
  }

  /**
   * Check if a server has valid OAuth tokens.
   */
  private async getValidOAuthCredentialFingerprintForConfig(
    serverName: string,
    config: Extract<McpServerConfig, { type: 'http' | 'sse' }>
  ): Promise<string | undefined> {
    try {
      const credential = await this.oauthStorage.readServerCredential(
        serverName,
        config.url
      );
      const hasValidTokens = Boolean(
        credential?.authorizationServerIssuer &&
        credential.clientInformation?.client_id &&
        credential.tokens?.access_token &&
        (credential.tokens.expiresAt === undefined ||
          credential.tokens.expiresAt > Date.now() ||
          Boolean(credential.tokens.refresh_token))
      );
      if (!hasValidTokens || !credential?.tokens?.access_token) {
        return undefined;
      }
      return crypto
        .createHash('sha256')
        .update(
          JSON.stringify({
            authorizationServerIssuer: credential.authorizationServerIssuer,
            accessToken: credential.tokens.access_token,
          })
        )
        .digest('hex');
    } catch (error) {
      logWarn('[McpService] Error checking OAuth tokens', { error });
      return undefined;
    }
  }

  public async getValidOAuthCredentialFingerprint(
    serverName: string
  ): Promise<string | undefined> {
    const normalizedName = normalizeServerName(serverName);
    const configs = canonicalizeMcpServerNameMap(
      await this.mcpSettingsManager.getMcpServers()
    );
    const config = configs[normalizedName];

    if (!isOAuthEnabledRemoteMcpServer(config)) {
      return undefined;
    }

    return await this.getValidOAuthCredentialFingerprintForConfig(
      normalizedName,
      config
    );
  }

  public async hasValidOAuthTokens(serverName: string): Promise<boolean> {
    return Boolean(await this.getValidOAuthCredentialFingerprint(serverName));
  }

  private emitAuthFlowCompleted({
    serverName,
    outcome,
    message,
  }: McpAuthCompletedInfo): void {
    this.pendingAuthByServer.delete(normalizeServerName(serverName));
    if (outcome === McpAuthOutcome.Success) {
      this.toolCallAuthFailures.delete(normalizeServerName(serverName));
    }
    this.emit(McpServiceEventType.AUTH_COMPLETED, {
      serverName,
      outcome,
      message,
    });

    if (!this.addMessageCallback) {
      return;
    }

    if (outcome === McpAuthOutcome.Success) {
      this.addMessageCallback(
        getI18n().t('common:mcpAuth.authSuccessful', { serverName })
      );
    } else if (outcome === McpAuthOutcome.Cancelled) {
      this.addMessageCallback(
        getI18n().t('common:mcpAuth.authCancelled', { serverName })
      );
    } else {
      this.addMessageCallback(
        getI18n().t('common:mcpAuth.authFailed', { serverName })
      );
    }
  }

  /**
   * Attempts a silent reconnect with the stored refreshable credential before
   * any interactive OAuth flow: the connect routes through the driver's
   * 401-refresh-retry fetch, so a token another process rotated (or one that
   * merely expired) heals without a browser prompt.
   *
   * Returns true when the server connected without user interaction.
   */
  private async trySilentReconnect(
    normalizedName: string,
    config: Extract<McpServerConfig, { type: 'http' | 'sse' }>
  ): Promise<boolean> {
    if (!this.mcpHub || config.oauth === false) {
      return false;
    }

    let credential: McpOAuthServerCredential | undefined;
    try {
      credential = await this.oauthStorage.readServerCredential(
        normalizedName,
        config.url
      );
    } catch (error) {
      logWarn('[McpService] Error reading stored MCP OAuth credential', {
        name: normalizedName,
        cause: error,
      });
      return false;
    }
    if (!credential?.tokens?.refresh_token) {
      return false;
    }

    // A previous attempt may have left an interactive driver behind; the
    // silent path must not be able to open a browser.
    this.oauthDrivers.delete(normalizedName);
    return await this.reconnectWithoutBrowser(normalizedName);
  }

  /**
   * Reconnects the server with a new non-interactive driver and reports the
   * sign-in as done when it connects. False when the connect fails.
   */
  private async reconnectWithoutBrowser(
    normalizedName: string
  ): Promise<boolean> {
    if (!this.mcpHub) {
      return false;
    }
    this.emit(McpServiceEventType.SERVERS_RELOADING);
    const reloadStart = performance.now();
    const mcpHub = this.mcpHub;
    // No browser can open on this path, so the whole leg is bounded by the
    // hub's connect budget and is held unsettled like any other reconnect.
    const reconnected = await this.withToolRegistryUpdate(async () => {
      try {
        await this.runReconnect(() => mcpHub.retryServer(normalizedName));
      } catch (error) {
        logInfo('[McpService] MCP reconnect without a browser failed', {
          name: normalizedName,
          cause: error,
        });
        return false;
      }
      const reloadDurationMs = performance.now() - reloadStart;

      const result: McpReloadResult = {
        startedServers: [normalizedName],
        stoppedServers: [normalizedName],
        erroredServers: [],
        unchangedServers: [],
        serverErrors: new Map(),
        startAttempts: 1,
        stopAttempts: 1,
        startErrors: 0,
        stopErrors: 0,
      };
      this.lastServerErrors.delete(normalizedName);
      this.emit(McpServiceEventType.SERVERS_RELOADED, result);
      McpService.logMcpServerMetrics(
        result,
        'authentication',
        reloadDurationMs
      );
      await this.refreshServerToolsAfterStart(normalizedName);
      return true;
    });
    if (!reconnected) {
      return false;
    }

    this.emitAuthFlowCompleted({
      serverName: normalizedName,
      outcome: McpAuthOutcome.Success,
      message: 'Authentication successful',
    });
    return true;
  }

  /**
   * Trigger authentication for a server, forcing its OAuth flow to run again.
   *
   * Concurrent calls for the same server coalesce onto the in-flight attempt
   * (re-surfacing its pending authorization URL) instead of cancelling and
   * restarting it; a cancelled flow's late failure event would otherwise
   * clobber the newer attempt's pending-auth state on every client.
   * Restarting a stuck flow is expressed as cancelAuthentication followed by
   * a new trigger.
   */
  public async triggerAuthentication(serverName: string): Promise<void> {
    const normalizedName = normalizeServerName(serverName);

    const inFlightAttempt = this.inFlightAuthAttempts.get(normalizedName);
    if (inFlightAttempt) {
      const pendingAuth = this.pendingAuthByServer.get(normalizedName);
      if (pendingAuth) {
        this.emit(McpServiceEventType.AUTH_REQUIRED, pendingAuth);
      }
      return await inFlightAttempt;
    }

    let attempt!: Promise<void>;
    const isSuperseded = () => {
      const registered = this.inFlightAuthAttempts.get(normalizedName);
      return registered !== undefined && registered !== attempt;
    };
    attempt = this.runAuthenticationAttempt(normalizedName, isSuperseded);
    this.inFlightAuthAttempts.set(normalizedName, attempt);
    try {
      return await attempt;
    } catch (error) {
      // A sign-in that failed before reconnecting, such as at discovery,
      // may have retired the running connection when it read the settings.
      if (this.runsRetiredConnection(normalizedName)) {
        await this.rebuildServer(normalizedName).catch((rebuildError) => {
          logWarn('[McpService] MCP rebuild after a failed sign-in failed', {
            name: normalizedName,
            cause: rebuildError,
          });
        });
      }
      throw error;
    } finally {
      if (this.inFlightAuthAttempts.get(normalizedName) === attempt) {
        this.inFlightAuthAttempts.delete(normalizedName);
      }
      void this.replayDeferredSettingsReload();
    }
  }

  /**
   * Neither the browser wait nor a targeted operation holds the settings
   * queue, so a change that lands during one (such as an organization
   * withdrawing a server) is replayed here once neither is left.
   */
  private async replayDeferredSettingsReload(): Promise<void> {
    // The reload defers itself again while either is still in flight.
    if (!this.deferredSettingsReload) return;
    this.deferredSettingsReload = false;
    try {
      await this.queueSettingsReload();
    } catch (error) {
      logWarn('[McpService] Deferred config reload failed', { cause: error });
    }
  }

  private async runAuthenticationAttempt(
    normalizedName: string,
    isSuperseded: () => boolean
  ): Promise<void> {
    if (!this.mcpHub) {
      throw new MetaError('MCP service not initialized');
    }

    const configs = canonicalizeMcpServerNameMap(
      await this.mcpSettingsManager.getMcpServers()
    );
    const settingsConfig = configs[normalizedName];

    if (!settingsConfig) {
      throw new MetaError('Server not found');
    }

    // Check if server is blocked by organization's MCP policy
    const isAllowed =
      await this.mcpSettingsManager.checkServerAgainstPolicy(settingsConfig);
    if (!isAllowed) {
      throw new MetaError(
        "Server is not on your organization's allowlist. Contact your admin to allow it.",
        { name: normalizedName }
      );
    }

    if (!isRemoteMcpServer(settingsConfig)) {
      throw new MetaError(getI18n().t('common:mcpAuth.httpOnly'));
    }

    if (settingsConfig.oauth === false) {
      throw new MetaError('MCP OAuth is disabled for this server');
    }

    // The sign-in is for the connection the hub builds next, so it takes
    // the config and credential mode that one settings snapshot gives it.
    await this.syncConfigWithoutReload(normalizedName);
    const identity = this.connectionIdentities.get(normalizedName);
    if (!identity || !isOAuthEnabledRemoteMcpServer(identity.config)) {
      throw new MetaError('Server configuration not found', {
        name: normalizedName,
      });
    }
    const config = identity.config;
    // Only the vault may hold a user server (cloud) credential; a token
    // stored here would outlive the server in the member's account. A
    // connection made in the account since the last answer changes no
    // config, so only asking the vault again here picks it up.
    if (identity.mode === McpCredentialMode.AccountVault) {
      this.dropOAuthDriverAndVaultAnswer(normalizedName);
      if (await this.reconnectWithoutBrowser(normalizedName)) return;
      throw connectInAccountGuidance(normalizedName);
    }

    if (await this.trySilentReconnect(normalizedName, config)) {
      return;
    }

    const serverOrigin = getUrlOrigin(config.url);
    const authorizationChallenge =
      this.oauthDrivers.get(normalizedName)?.authorizationChallenge;

    // Discover OAuth metadata to ensure server supports OAuth. Route discovery
    // through the sandbox network gate so probes to a denied host never egress.
    const discoveryFetch = createSandboxedMcpFetch({
      serverName: normalizedName,
      connectionUrl: new URL(config.url),
    });
    // Discovery can reject before any connect starts, so its failure is
    // reported here the way the connect layer reports a failed flow.
    const discovery = await (
      authorizationChallenge
        ? OAuthDiscovery.discoverOAuthSupport(config.url, {
            challenge: authorizationChallenge,
            fetchFn: discoveryFetch,
          })
        : OAuthDiscovery.discoverOAuthSupport(config.url, {
            fetchFn: discoveryFetch,
          })
    ).catch((error: unknown) => {
      logWarn('MCP OAuth flow failed', {
        name: normalizedName,
        reason: McpOAuthGuidanceError.failureReason(
          error,
          McpAuthOutcome.Failed
        ),
        cause: error,
      });
      throw McpService.authenticationFailedError(normalizedName, error);
    });
    this.setOAuthSupportCache({
      serverName: normalizedName,
      serverUrl: config.url,
      result: discovery,
    });

    if (!discovery.requiresAuth) {
      logInfo(
        '[McpService] OAuth discovery did not indicate auth; continuing due to user request',
        {
          name: normalizedName,
          url: serverOrigin,
        }
      );
    }

    logInfo('[McpService] Server requires OAuth, initiating authentication', {
      name: normalizedName,
      url: serverOrigin,
    });

    this.configureOAuthCallbackPort({ [normalizedName]: config });

    // This new attempt supersedes any pending flow for the server.
    this.callbackServer.cancelPendingCallbacksForServer(
      normalizedName,
      SettledOAuthFlowReason.Replaced
    );
    this.pendingAuthByServer.delete(normalizedName);

    // Remove and recreate OAuth driver with notifications enabled and discovered metadata.
    // Stored credentials are kept and only replaced when the new authorization succeeds.
    this.oauthDrivers.delete(normalizedName);
    // A browser wait can last up to the authorization timeout and is the
    // user's to finish, so it never holds the catalog unsettled: a turn
    // started while they are still signing in must not be gated on them.
    // One reconnect can need several: a 401 during the handshake after a
    // callback sends the driver back to the browser from inside the same
    // connect. The hold therefore follows the driver's phase, not the
    // reconnect promise: each prompt releases it, each callback takes it
    // back for the bounded work that follows (token exchange, connect,
    // tools/list). Both signals start over at each callback, so a round
    // waits on its own prompt and its own callback; a prompt repeated
    // without a callback between (an authorization that timed out and is
    // retried with another client) resolves the same wait again.
    let waitingOnUser = Promise.withResolvers<void>();
    let authorized = Promise.withResolvers<void>();
    const driver = this.createOAuthDriver({
      serverName: normalizedName,
      identity,
      showNotifications: true, // Show notifications for user-initiated authentication
      discovery: discovery.requiresAuth ? discovery : undefined,
      configuredOAuth: resolveConfiguredOAuthOptions(normalizedName, config),
      authorizationChallenge,
      replaceClientOnConnect: true,
      onAuthorizationRequired: () => waitingOnUser.resolve(),
      onAuthorizationReceived: () => {
        authorized.resolve();
        authorized = Promise.withResolvers<void>();
        waitingOnUser = Promise.withResolvers<void>();
      },
    });
    this.oauthDrivers.set(normalizedName, driver);

    logInfo('[McpService] triggerAuthentication - driver created', {
      name: normalizedName,
      url: serverOrigin,
      serverIds: Array.from(this.oauthDrivers.keys()),
    });

    // Retry only the specific server to trigger OAuth flow with the new driver
    // This avoids restarting all servers which would disrupt other connections
    this.emit(McpServiceEventType.SERVERS_RELOADING);
    const reloadStart = performance.now();
    const mcpHub = this.mcpHub;
    try {
      const reconnect = mcpHub.retryServer(normalizedName);
      // Each pass holds one bounded leg, from its start (or the callback
      // that ended the previous browser wait) until the driver prompts the
      // user again or the connect settles; the connect's refresh runs under
      // the same hold, so no settlement waiter can read between them. The
      // reconnect clock restarts with each leg. A flow that fails during a
      // browser wait rejects the unheld race below. The connect is raced
      // first: a connect that settled during a browser wait no callback
      // ended must win over that round's already-resolved prompt.
      const holdBoundedLeg = (prompt: Promise<void>): Promise<boolean> =>
        this.withToolRegistryUpdate(async () => {
          const connected = await this.runReconnect(() =>
            Promise.race([reconnect.then(() => true), prompt.then(() => false)])
          );
          if (!connected) return false;
          const reloadDurationMs = performance.now() - reloadStart;

          // Build a result object for metrics and status update
          const result: McpReloadResult = {
            startedServers: [normalizedName],
            stoppedServers: [normalizedName],
            erroredServers: [],
            unchangedServers: [],
            serverErrors: new Map(),
            startAttempts: 1,
            stopAttempts: 1,
            startErrors: 0,
            stopErrors: 0,
          };
          // Clear error for this server on success
          this.lastServerErrors.delete(normalizedName);
          this.emit(McpServiceEventType.SERVERS_RELOADED, result);

          // Log MCP server startup metrics
          McpService.logMcpServerMetrics(
            result,
            'authentication',
            reloadDurationMs
          );

          await this.refreshServerToolsAfterStart(normalizedName);
          return true;
        });
      while (!(await holdBoundedLeg(waitingOnUser.promise))) {
        await Promise.race([authorized.promise, reconnect]);
      }
    } catch (error) {
      const reloadDurationMs = performance.now() - reloadStart;
      // Build error result
      const serverError =
        error instanceof Error ? error : new Error(String(error));

      // A newer attempt owns this server's connection and status state (a
      // cancel-then-retrigger race); leave restore and error bookkeeping to
      // it so this attempt's late failure cannot clobber its progress. Every
      // await below is a suspension where that newer attempt can register,
      // so the guard re-runs after each one before the next side effect.
      const throwIfSuperseded = () => {
        if (isSuperseded()) {
          throw new MetaError(`Authentication failed for ${normalizedName}.`, {
            name: normalizedName,
            cause: serverError,
          });
        }
      };
      throwIfSuperseded();

      const hasStoredCredentials =
        await this.hasValidOAuthTokens(normalizedName);
      throwIfSuperseded();

      // The forced retry tore down the previous connection; when usable
      // credentials are still stored, restore that connection so a cancelled
      // or failed re-authentication does not leave the server disconnected.
      // The restore driver cannot open a browser, so this leg is bounded and
      // held unsettled through the refresh that re-registers the tools.
      await this.withToolRegistryUpdate(async () => {
        let restored = false;
        if (hasStoredCredentials) {
          this.oauthDrivers.set(
            normalizedName,
            this.createOAuthDriver({
              serverName: normalizedName,
              identity,
              discovery: discovery.requiresAuth ? discovery : undefined,
              configuredOAuth: resolveConfiguredOAuthOptions(
                normalizedName,
                config
              ),
              authorizationChallenge,
            })
          );
          try {
            await this.runReconnect(() => mcpHub.retryServer(normalizedName));
            restored = true;
          } catch (restoreError) {
            logWarn(
              '[McpService] Failed to restore connection after failed authentication',
              { name: normalizedName, cause: restoreError }
            );
          }
          throwIfSuperseded();
        }

        const statusError =
          discovery.requiresAuth && !hasStoredCredentials
            ? new Error('Authentication required')
            : serverError;
        const result: McpReloadResult = restored
          ? {
              startedServers: [normalizedName],
              stoppedServers: [normalizedName],
              erroredServers: [],
              unchangedServers: [],
              serverErrors: new Map(),
              startAttempts: 1,
              stopAttempts: 1,
              startErrors: 0,
              stopErrors: 0,
            }
          : {
              startedServers: [],
              stoppedServers: [normalizedName],
              erroredServers: [normalizedName],
              unchangedServers: [],
              serverErrors: new Map([[normalizedName, statusError]]),
              startAttempts: 1,
              stopAttempts: 1,
              startErrors: 1,
              stopErrors: 0,
            };
        if (restored) {
          this.lastServerErrors.delete(normalizedName);
        } else {
          // Keep auth-capable servers in an auth-required state when authentication
          // did not complete, so the TUI continues to offer Authenticate instead of Retry.
          this.lastServerErrors.set(normalizedName, statusError);
        }
        this.emit(McpServiceEventType.SERVERS_RELOADED, result);

        // Log MCP server startup metrics
        McpService.logMcpServerMetrics(
          result,
          'authentication',
          reloadDurationMs
        );

        await this.refreshServerToolsAfterStart(normalizedName);
      });

      throw McpService.authenticationFailedError(normalizedName, serverError);
    }
  }

  /** Puts a failure's actionable guidance, when it has one, after the summary. */
  private static authenticationFailedError(
    serverName: string,
    error: unknown
  ): MetaError {
    const serverError =
      error instanceof Error ? error : new Error(String(error));
    const errorDetails =
      serverError instanceof MetaError && serverError.metadata?.errorMessage
        ? serverError.metadata.errorMessage
        : serverError.message;
    return new MetaError(
      `Authentication failed for ${serverName}.${errorDetails ? `\n\n${errorDetails}` : ''}`,
      {
        name: serverName,
        cause: serverError,
      }
    );
  }

  /**
   * Cancel a pending OAuth authentication flow for a specific server.
   *
   * This cancels any pending OAuth callbacks and releases the in-flight
   * attempt guard so a new trigger can start immediately.
   * Does NOT clear stored OAuth tokens - use clearOAuthAndDisconnect for that.
   *
   * @param serverName - The name of the server to cancel authentication for
   */
  public async cancelAuthentication(serverName: string): Promise<void> {
    const normalizedName = normalizeServerName(serverName);

    logInfo('[McpService] cancelAuthentication called', {
      name: normalizedName,
    });

    // Release the guard first: the cancelled attempt still unwinds (restoring
    // the previous connection when credentials allow), but a follow-up
    // trigger must start a fresh flow rather than join the dying one.
    this.inFlightAuthAttempts.delete(normalizedName);

    // Cancel any pending OAuth callbacks for this server
    const cancelledCount =
      this.callbackServer.cancelPendingCallbacksForServer(normalizedName);
    this.pendingAuthByServer.delete(normalizedName);

    // If we didn't actually cancel a pending callback, nothing else will emit an auth completion
    // event. Emit one here so the UI can clear any lingering pending-auth state.
    if (cancelledCount === 0) {
      this.emit(McpServiceEventType.AUTH_COMPLETED, {
        serverName: normalizedName,
        outcome: McpAuthOutcome.Cancelled,
        message: getI18n().t('common:mcpAuth.authCancelledGeneric'),
      });

      this.addMessageCallback?.(
        getI18n().t('common:mcpAuth.authCancelled', {
          serverName: normalizedName,
        })
      );
    }

    logInfo('[McpService] OAuth authentication cancelled', {
      name: normalizedName,
    });
  }

  /**
   * Submit an OAuth authorization code for a remote session.
   * Called when the daemon forwards a code from the frontend.
   * @returns true if a matching pending callback was resolved
   */
  public submitAuthCode(params: SubmitMcpAuthCodeRequest['params']): boolean {
    logInfo('[McpService] submitAuthCode called', {
      name: params.serverName,
      hasState: Boolean(params.state),
    });

    return this.callbackServer.submitCodeForState(params);
  }

  public submitAuthError(params: SubmitMcpAuthErrorRequest['params']): boolean {
    logInfo('[McpService] submitAuthError called', {
      name: params.serverName,
      hasState: Boolean(params.state),
    });

    return this.callbackServer.submitErrorForState(params);
  }

  /**
   * Clear OAuth credentials for a server and disconnect it.
   */
  public async clearAuthentication(serverName: string): Promise<void> {
    const normalizedName = normalizeServerName(serverName);

    if (!this.mcpHub) {
      throw new MetaError('MCP service not initialized');
    }

    const configs = canonicalizeMcpServerNameMap(
      await this.mcpSettingsManager.getMcpServers()
    );
    const config = configs[normalizedName];

    if (!config) {
      throw new MetaError('Server not found');
    }

    if (!isRemoteMcpServer(config)) {
      throw new MetaError(getI18n().t('common:mcpAuth.clearHttpOnly'));
    }

    if (config.oauth === false) {
      throw new MetaError('MCP OAuth is disabled for this server');
    }

    // Clear all stored OAuth credentials for this server.
    await this.oauthStorage.deleteServerCredential({
      serverName: normalizedName,
      serverUrl: config.url,
    });
    this.markServerRequiresOAuth({
      serverName: normalizedName,
      serverUrl: config.url,
    });
    this.pendingAuthByServer.delete(normalizedName);
    this.toolCallAuthFailures.delete(normalizedName);
    // A full auth reset also forgets the CIMD demotion so the shared URL
    // client gets a fresh chance (the server operator may have fixed it).
    this.cimdRejectedServers.delete(normalizedName);

    // Cancel any pending OAuth callbacks for this server
    // Use the server-specific method to avoid affecting other servers' OAuth flows
    this.callbackServer.cancelPendingCallbacksForServer(normalizedName);

    // Remove the OAuth driver for the target server
    this.dropOAuthDriverAndVaultAnswer(normalizedName);

    await this.disconnectServerWithError({
      serverName: normalizedName,
      error: new MetaError('Authentication required', {
        name: normalizedName,
      }),
      metricsContext: 'clear authentication',
    });

    // Keep OAuth notifications suppressed to avoid auto-reconnect attempts
    // They will be re-enabled on next user-initiated authentication

    logInfo('[McpService] Cleared OAuth credentials and disconnected server');
  }

  /**
   * Cancel all pending OAuth authentication flows.
   * Used when the MCP settings modal is closed.
   */
  public cancelAllPendingAuth(): void {
    this.callbackServer.cancelAllPendingCallbacks();
  }

  /**
   * Register MCP tools from all servers with the TUI tool registry, in one
   * registration plan. Errors are isolated per-server so one server's failure
   * doesn't affect others.
   */
  public async registerAllMcpTools(): Promise<void> {
    if (this.disposed || !this.mcpHub) {
      return;
    }

    let listingsByServer: Record<string, McpToolListing>;
    const listFailures = new Map<string, unknown>();
    try {
      listingsByServer = await this.mcpHub.listAllTools({
        onListFailure: (serverName, error) => {
          listFailures.set(serverName, error);
        },
      });
    } catch (error) {
      logException(error, '[McpService] Failed to list MCP tools');
      return;
    }

    if (this.disposed) return;
    this.registerToolListings(new Map(Object.entries(listingsByServer)));

    // Conversely, a running server absent from the result is connected but
    // failed its listing; record the wedge so the transition notice fires
    // and session hosts can replay it.
    for (const serverName of Object.keys(this.mcpHub.getServers())) {
      if (!(serverName in listingsByServer)) {
        this.markServerToolsUnavailable(
          serverName,
          getMcpToolListRejection(listFailures.get(serverName))
        );
      }
    }

    this.emit(McpServiceEventType.TOOLS_UPDATED);
  }

  /**
   * Registers each listed server's tools, replacing any registration it
   * already has; whether the registry changed. A listing the hub no longer
   * serves (a superseded live list, a withdrawn seed) is left out; one it
   * still serves ends the server's failed-listing streak.
   */
  private registerToolListings(
    listings: ReadonlyMap<string, McpToolListing>
  ): boolean {
    if (this.disposed) return false;
    const current = new Map(
      [...listings].filter(
        ([serverName, listing]) =>
          this.mcpHub?.isToolListingCurrent(serverName, listing) === true
      )
    );
    for (const serverName of current.keys()) {
      this.toolsUnavailableServers.delete(serverName);
    }
    return current.size > 0 && this.reconcileToolNames(current);
  }

  /**
   * Re-registers every server whose Script segment, registry ids, or
   * provider ids the live set (with `joining` in it) allocates differently;
   * whether any did. See {@link planServerRegistrations} for what moves and
   * why both joins and leaves run this.
   */
  private reconcileToolNames(
    joining: ReadonlyMap<string, McpToolListing> = new Map()
  ): boolean {
    const { release, register } = planServerRegistrations(
      this.registeredToolsByServer,
      joining
    );
    for (const serverName of release) {
      this.dropRegistration(serverName);
    }
    for (const plan of register) {
      this.registerToolsAtSegment(plan);
    }
    return register.length > 0;
  }

  /**
   * Removes a server's tools from the registry, leaving the other servers'
   * names as they are; whether that server was registered.
   */
  private dropRegistration(serverName: string): boolean {
    const registration = this.registeredToolsByServer.get(serverName);
    if (!registration) {
      return false;
    }
    for (const toolId of registration.toolIds) {
      this.toolRegistry.unregisterTool(toolId);
    }
    this.registeredToolsByServer.delete(serverName);
    return true;
  }

  private registerToolsAtSegment(plan: McpServerRegistrationPlan): void {
    const {
      serverName,
      serverSegment,
      listing: { tools, seeded },
      namesFor,
    } = plan;
    try {
      const registry = this.toolRegistry;
      const implementations = this.createMcpToolImplementations(plan);

      const toolIds: string[] = [];
      for (const impl of implementations) {
        registry.register(impl);
        toolIds.push(impl.tool.id);
        logInfo('Registered MCP tool', { toolId: impl.tool.id, seeded });
      }

      this.registeredToolsByServer.set(serverName, {
        toolIds,
        seeded,
        tools,
        serverSegment,
        llmIds: tools.map((tool) => namesFor(tool.name).llmId),
      });
    } catch (error) {
      logException(
        error,
        '[McpService] Failed to register tools for MCP server',
        {
          name: serverName,
        }
      );
    }
  }

  /**
   * Re-lists each server and registers every listing it gets in one plan,
   * replacing what each server held. Before a server connects the hub lists
   * its persisted seed, so the registration is marked seeded; the first live
   * list after connect replaces it, and a failed list drops a seed outright
   * (a live registration survives a failed refresh, a seed never does:
   * nothing has confirmed it). Either flip of a server's seeded state is a
   * settlement input, so it wakes waiters.
   */
  private async refreshServerTools(
    serverNames: readonly string[],
    opts?: { isCurrent?: () => boolean }
  ): Promise<void> {
    const hub = this.mcpHub;
    if (this.disposed || !hub) {
      return;
    }

    const outcomes = await Promise.all(
      serverNames.map(async (serverName) => {
        const start = performance.now();
        try {
          const listing = await hub.listToolsForServer(serverName);
          return { serverName, latencyMs: performance.now() - start, listing };
        } catch (error) {
          return { serverName, latencyMs: performance.now() - start, error };
        }
      })
    );
    if (this.disposed || (opts?.isCurrent && !opts.isCurrent())) {
      return;
    }

    const listings = new Map<string, McpToolListing>();
    for (const { serverName, latencyMs, listing, error } of outcomes) {
      if (listing) {
        Metrics.addToCounter(Metric.MCP_TOOLS_REFRESH_LATENCY_MS, latencyMs, {
          serverName,
          outcome: 'success',
        });
        listings.set(serverName, listing);
        continue;
      }
      Metrics.addToCounter(Metric.MCP_TOOLS_REFRESH_LATENCY_MS, latencyMs, {
        serverName,
        outcome:
          error instanceof SdkError &&
          error.code === SdkErrorCode.RequestTimeout
            ? 'timeout'
            : 'error',
      });
      logException(
        error,
        '[McpService] Failed to refresh tools for MCP server',
        {
          name: serverName,
        }
      );
      if (this.isServerSeeded(serverName)) {
        this.unregisterServerTools(serverName);
        this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
      }
      this.markServerToolsUnavailable(
        serverName,
        getMcpToolListRejection(error)
      );
    }
    this.applyToolListings(listings);
  }

  /**
   * Records an admission `tools/list` that failed with a closed outcome
   * vocabulary only: the error message can carry server text.
   */
  private recordAdmissionListingFailure(
    serverName: string,
    error: unknown,
    latencyMs: number
  ): void {
    if (typeof error === 'object' && error !== null) {
      if (this.recordedAdmissionListingFailures.has(error)) return;
      this.recordedAdmissionListingFailures.add(error);
    }
    const rejection = getMcpToolListRejection(error);
    const outcome =
      error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout
        ? McpAdmissionListingFailure.Timeout
        : rejection !== undefined
          ? McpAdmissionListingFailure.InvalidResult
          : McpAdmissionListingFailure.Error;
    const labels = {
      serverName,
      outcome,
      ...(rejection !== undefined && { reason: rejection }),
    };
    Metrics.addToCounter(
      Metric.MCP_TOOL_ADMISSION_LISTING_FAILED_LATENCY_MS,
      latencyMs,
      labels
    );
    logWarn('[McpService] MCP tool admission listing failed', {
      name: serverName,
      outcome,
      ...(rejection !== undefined && { reason: rejection }),
    });
  }

  /**
   * Registers the listings and announces what changed. Registration enables
   * discovery, not execution authority: even a continuation-only tool must
   * be discoverable, and admission always re-lists it.
   */
  private applyToolListings(
    listings: ReadonlyMap<string, McpToolListing>
  ): void {
    const wasSeeded = new Map(
      [...listings.keys()].map((name) => [name, this.isServerSeeded(name)])
    );
    if (!this.registerToolListings(listings)) {
      return;
    }
    this.emit(McpServiceEventType.TOOLS_UPDATED);
    if (
      [...wasSeeded].some(
        ([name, seeded]) => this.isServerSeeded(name) !== seeded
      )
    ) {
      this.emit(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED);
    }
  }

  /**
   * Record that a still-running server failed tools/list and notify on the
   * false→true transition only: a failure streak yields one notice, while
   * recovery (refresh success, reconnect, stop) re-arms it. A later failure
   * in the streak still updates the recorded rejection. A server that is no
   * longer running is stopped, not wedged, so it is skipped.
   */
  private markServerToolsUnavailable(
    serverName: string,
    rejection: McpToolListRejection | undefined
  ): void {
    if (!this.mcpHub?.getServers()[serverName]) {
      return;
    }
    const alreadyUnavailable = this.toolsUnavailableServers.has(serverName);
    this.toolsUnavailableServers.set(serverName, rejection);
    if (alreadyUnavailable) {
      return;
    }
    this.emit(McpServiceEventType.SERVER_TOOLS_UNAVAILABLE, {
      serverName,
      ...(rejection ? { rejection } : {}),
    });
  }

  /**
   * Unregister MCP tools for a specific server, and move the remaining
   * servers' tools to the names the set without it calls for.
   */
  public unregisterServerTools(
    serverName: string,
    opts?: { emitToolsUpdated?: boolean }
  ): void {
    if (!this.dropRegistration(serverName)) {
      return;
    }
    this.reconcileToolNames();

    if (opts?.emitToolsUpdated ?? true) {
      this.emit(McpServiceEventType.TOOLS_UPDATED);
    }
  }

  /**
   * Unregister all MCP tools.
   */
  public unregisterAllMcpTools(): void {
    const serverNames = Array.from(this.registeredToolsByServer.keys());
    for (const serverName of serverNames) {
      this.dropRegistration(serverName);
    }

    if (serverNames.length > 0) {
      this.emit(McpServiceEventType.TOOLS_UPDATED);
    }
  }

  /**
   * Convert an MCP tool to a Factory tool definition.
   */
  private static createMcpTool(
    mcpTool: McpTool,
    serverName: string,
    { id, llmId, scriptPath, claudeCodeName }: McpToolRegistrationNames
  ): FactoryTool {
    const inputSchema = toInputJsonSchema(mcpTool.inputSchema);
    const outputSchema = toObjectOutputSchema(mcpTool.outputSchema);
    const deferred = shouldDeferMcpTool(serverName);

    return {
      id,
      llmId,
      scriptPath,
      displayName: `[MCP] ${serverName}:${mcpTool.name}`,
      description: mcpTool.description || `MCP tool from ${serverName}`,
      inputSchema,
      toolkit: `MCP:${serverName}`, // Custom toolkit name for MCP servers
      executionLocation: ToolExecutionLocation.Client,
      isMcpTool: true,
      source: 'mcp',
      mcpIdentity: {
        serverName,
        toolName: mcpTool.name,
        ...(claudeCodeName ? { claudeCodeName } : {}),
        ...(outputSchema ? { outputSchema } : {}),
        readOnlyHint: mcpTool.annotations?.readOnlyHint === true,
      },
      isVisibleToUser: true,
      isTopLevelTool: true,
      requiresConfirmation: true,
      // MCP tool behavior is opaque: a server may read/write files, hit the
      // network, etc., and the protocol gives us no per-tool effect metadata.
      // ExternalService is the conservative choice because it has no sandbox
      // handler, so MCP tools fail closed under an active sandbox.
      sideEffects: [SandboxSideEffect.ExternalService],
      outputSchemas: {
        result: z.string(), // MCP tools return strings or JSON that we stringify
      },
      isToolEnabled: true,
      ...(deferred ? { deferred: true } : {}),
    };
  }

  /**
   * Create a complete tool implementation from an MCP tool.
   */
  private createMcpToolImplementation(
    mcpTool: McpTool,
    serverName: string,
    names: McpToolRegistrationNames
  ): ToolImplementation<CliClientToolDependencies> {
    const factoryTool = McpService.createMcpTool(mcpTool, serverName, names);
    return {
      tool: factoryTool,
      executorFactory: () =>
        new McpToolExecutor(
          serverName,
          mcpTool.name,
          this,
          factoryTool.inputSchema,
          factoryTool.mcpIdentity?.outputSchema !== undefined
        ),
    };
  }

  /**
   * Create multiple tool implementations from a server's tools at the names
   * allocated for them. Registry and provider ids come from
   * {@link allocateServerToolIds} and {@link allocateServerToolNames}, which
   * cover every registered server, so this must not allocate its own.
   */
  private createMcpToolImplementations({
    serverName,
    serverSegment,
    listing: { tools },
    namesFor,
  }: McpServerRegistrationPlan): ToolImplementation<CliClientToolDependencies>[] {
    const segmentFor = buildServerToolSegmentResolver(
      serverName,
      tools.map((tool) => tool.name)
    );
    return tools.map((tool) =>
      this.createMcpToolImplementation(tool, serverName, {
        ...namesFor(tool.name),
        scriptPath: [
          MCP_SCRIPT_PATH_ROOT,
          serverSegment,
          segmentFor(tool.name),
        ],
      })
    );
  }
}

let mcpServiceInstance: McpService | null = null;
const mcpServiceDescriptor = createAgentServiceDescriptor({
  name: 'McpService',
  lifecycle: 'cwd',
  create: () =>
    new McpService(
      getSettingsService().getManager(),
      getAgentMcpSettingsManager(),
      getAgentWorkingDirectory()
    ),
  dispose: async (service: McpService) => {
    await service.cleanup();
  },
});

/**
 * Get the singleton McpService instance.
 */
export function getMcpService(): McpService {
  const scoped = getAgentScopedService(mcpServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!mcpServiceInstance) {
    mcpServiceInstance = new McpService();
  }
  return mcpServiceInstance;
}

export function getMcpServiceIfCreated(): McpService | null {
  return getAgentScopedService(mcpServiceDescriptor) ?? mcpServiceInstance;
}
