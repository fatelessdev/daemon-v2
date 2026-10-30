import { z } from 'zod';

import { FILE_TRANSFER_URL_EXPIRY_SECONDS } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DaemonConnectionMethod,
  DaemonDroidMethod,
  DaemonManagementMethod,
  DaemonSettingsMethod,
  DaemonSoftwareFactoryMethod,
  DaemonTerminalMethod,
  DaemonAuthenticateRequestSchema,
  DaemonAuthenticateResultSchema,
  DaemonLogoutRequestSchema,
  DaemonLogoutResultSchema,
  DaemonInitializeSessionRequestSchema,
  DaemonInitializeSessionResultSchema,
  DaemonLoadSessionRequestSchema,
  DaemonLoadSessionResultSchema,
  DaemonAddUserMessageRequestSchema,
  DaemonAddUserMessageResultSchema,
  DaemonResolveQueuedUserMessageRequestSchema,
  DaemonResolveQueuedUserMessageResultSchema,
  DaemonInterruptSessionRequestSchema,
  DaemonInterruptSessionResultSchema,
  DaemonCloseSessionRequestSchema,
  DaemonCloseSessionResultSchema,
  DaemonKillWorkerSessionRequestSchema,
  DaemonKillWorkerSessionResultSchema,
  DaemonListOpenedSessionsRequestSchema,
  DaemonListOpenedSessionsResultSchema,
  DaemonListAvailableSessionsRequestSchema,
  DaemonListAvailableSessionsResultSchema,
  DaemonListModelsRequestSchema,
  DaemonListModelsResultSchema,
  DaemonGetSessionMessagesRequestSchema,
  DaemonGetSessionMessagesResultSchema,
  DaemonGetSessionTurnOutcomeRequestSchema,
  DaemonGetSessionTurnOutcomeResultSchema,
  DaemonUpdateSessionSettingsRequestSchema,
  DaemonChangeWorkingDirectoryRequestSchema,
  DaemonChangeWorkingDirectoryResultSchema,
  DaemonUpdateSessionSettingsResultSchema,
  DaemonGetDefaultSettingsRequestSchema,
  DaemonConfigItemsRequestSchema,
  type DaemonConfigItemsRequestParams,
  DaemonConfigItemsResultSchema,
  DaemonGetDefaultSettingsResultSchema,
  DaemonUpdateSessionDefaultsRequestSchema,
  DaemonUpdateSessionDefaultsResultSchema,
  DaemonApplyUserPreferencesRequestSchema,
  DaemonApplyUserPreferencesResultSchema,
  DaemonGetUserPreferencesStateRequestSchema,
  DaemonGetUserPreferencesStateResultSchema,
  DaemonResolveUserPreferencesRequestSchema,
  DaemonResolveUserPreferencesResultSchema,
  DaemonListCustomModelsRequestSchema,
  DaemonSyncConnectedModelProvidersRequestSchema,
  DaemonSyncConnectedModelProvidersResultSchema,
  DaemonListModelProvidersRequestSchema,
  DaemonListModelProvidersResultSchema,
  DaemonPreviewModelProviderRequestSchema,
  DaemonPreviewModelProviderResultSchema,
  DaemonUpsertModelProviderRequestSchema,
  DaemonUpsertModelProviderResultSchema,
  DaemonDeleteModelProviderRequestSchema,
  DaemonDeleteModelProviderResultSchema,
  DaemonDeleteModelProviderEntryRequestSchema,
  DaemonDeleteModelProviderEntryResultSchema,
  DaemonListCustomModelsResultSchema,
  DaemonUpsertCustomModelRequestSchema,
  DaemonUpsertCustomModelResultSchema,
  DaemonDeleteCustomModelRequestSchema,
  DaemonDeleteCustomModelResultSchema,
  DaemonValidateWorkingDirectoryRequestSchema,
  DaemonValidateWorkingDirectoryResultSchema,
  DaemonCheckFolderTrustRequestSchema,
  DaemonCheckFolderTrustResultSchema,
  DaemonTrustFolderRequestSchema,
  DaemonTrustFolderResultSchema,
  DaemonGetMcpConfigRequestSchema,
  DaemonGetMcpConfigResultSchema,
  DaemonUpdateMcpConfigRequestSchema,
  DaemonUpdateMcpConfigResultSchema,
  DaemonToggleMcpServerRequestSchema,
  DaemonRefreshConnectorToolCatalogRequestSchema,
  DaemonAuthenticateMcpServerRequestSchema,
  DaemonClearMcpAuthRequestSchema,
  DaemonCancelMcpAuthRequestSchema,
  DaemonAddMcpServerRequestSchema,
  DaemonRemoveMcpServerRequestSchema,
  DaemonListMcpRegistryRequestSchema,
  DaemonListMcpRegistryResultSchema,
  DaemonListMcpToolsRequestSchema,
  DaemonListMcpToolsResultSchema,
  DaemonListMcpServersRequestSchema,
  DaemonListMcpServersResultSchema,
  DaemonToggleMcpToolRequestSchema,
  DaemonSubmitMcpAuthCodeRequestSchema,
  DaemonSubmitMcpAuthErrorRequestSchema,
  McpSuccessResultSchema,
  DaemonCreateTerminalRequestSchema,
  CreateTerminalResultSchema,
  DaemonWriteDataRequestSchema,
  WriteDataResultSchema,
  DaemonResizeRequestSchema,
  ResizeResultSchema,
  DaemonCloseTerminalRequestSchema,
  CloseTerminalResultSchema,
  DaemonListTerminalsRequestSchema,
  ListTerminalsResultSchema,
  DaemonListFilesRequestSchema,
  DaemonListFilesResultSchema,
  DaemonSearchFilesRequestSchema,
  DaemonSearchFilesResultSchema,
  DaemonSearchSessionsRequestSchema,
  DaemonSearchSessionsResultSchema,
  DaemonCancelSearchSessionsRequestSchema,
  DaemonCancelSearchSessionsResultSchema,
  DaemonArchiveSessionRequestSchema,
  DaemonArchiveSessionResultSchema,
  DaemonUnarchiveSessionRequestSchema,
  DaemonUnarchiveSessionResultSchema,
  DaemonRenameSessionRequestSchema,
  DaemonRenameSessionResultSchema,
  DaemonListSkillsRequestSchema,
  DaemonListSkillsResultSchema,
  DaemonSetSkillDisabledRequestSchema,
  DaemonSetSkillDisabledResultSchema,
  DaemonListCommandsRequestSchema,
  DaemonListCommandsResultSchema,
  DaemonListAvailablePluginsRequestSchema,
  DaemonListAvailablePluginsResultSchema,
  DaemonListInstalledPluginsRequestSchema,
  DaemonListInstalledPluginsResultSchema,
  DaemonInstallPluginRequestSchema,
  DaemonInstallPluginResultSchema,
  DaemonUninstallPluginRequestSchema,
  DaemonUninstallPluginResultSchema,
  DaemonSetPluginEnabledRequestSchema,
  DaemonSetPluginEnabledResultSchema,
  DaemonUpdatePluginRequestSchema,
  DaemonUpdatePluginResultSchema,
  DaemonListMarketplacesRequestSchema,
  DaemonListMarketplacesResultSchema,
  DaemonAddMarketplaceRequestSchema,
  DaemonAddMarketplaceResultSchema,
  DaemonRemoveMarketplaceRequestSchema,
  DaemonRemoveMarketplaceResultSchema,
  DaemonUpdateMarketplaceRequestSchema,
  DaemonUpdateMarketplaceResultSchema,
  DaemonSubmitBugReportRequestSchema,
  DaemonSubmitBugReportResultSchema,
  DaemonGetRewindInfoRequestSchema,
  DaemonGetRewindInfoResultSchema,
  DaemonExecuteRewindRequestSchema,
  DaemonExecuteRewindResultSchema,
  DaemonCompactSessionRequestSchema,
  DaemonCompactSessionResultSchema,
  DaemonForkSessionRequestSchema,
  DaemonForkSessionResultSchema,
  DaemonGetContextBreakdownRequestSchema,
  DaemonGetContextBreakdownResultSchema,
  DaemonKillBackgroundProcessRequestSchema,
  DaemonWarmupCacheRequestSchema,
  DaemonListAutomationsRequestSchema,
  DaemonListAutomationsResultSchema,
  DaemonRunAutomationRequestSchema,
  DaemonRunAutomationResultSchema,
  DaemonDispatchAutomationRunRequestSchema,
  DaemonDispatchAutomationRunResultSchema,
  DaemonPauseAutomationRequestSchema,
  DaemonPauseAutomationResultSchema,
  DaemonResumeAutomationRequestSchema,
  DaemonResumeAutomationResultSchema,
  DaemonGetAutomationHistoryRequestSchema,
  DaemonGetAutomationHistoryResultSchema,
  DaemonGetAutomationVisualRequestSchema,
  DaemonGetAutomationVisualResultSchema,
  DaemonCreateAutomationRequestSchema,
  DaemonCreateAutomationResultSchema,
  DaemonUpdateAutomationModelRequestSchema,
  DaemonUpdateAutomationModelResultSchema,
  DaemonUpdateAutomationPrivacyRequestSchema,
  DaemonUpdateAutomationPrivacyResultSchema,
  DaemonUpdateAutomationPromptRequestSchema,
  DaemonUpdateAutomationPromptResultSchema,
  DaemonUpdateAutomationScheduleRequestSchema,
  DaemonUpdateAutomationScheduleResultSchema,
  DaemonRenameAutomationRequestSchema,
  DaemonRenameAutomationResultSchema,
  DaemonDeleteAutomationRequestSchema,
  DaemonDeleteAutomationResultSchema,
  DaemonForkAutomationRequestSchema,
  DaemonForkAutomationResultSchema,
  DaemonApplyAutomationConfigRequestSchema,
  DaemonApplyAutomationConfigResultSchema,
  DaemonUpdateAutomationRequestSchema,
  DaemonUpdateAutomationResultSchema,
  DaemonSfListWorkstreamsRequestSchema,
  DaemonSfListWorkstreamsResultSchema,
  DaemonSfGetWorkstreamRequestSchema,
  DaemonSfGetWorkstreamResultSchema,
  DaemonSfCreateWorkstreamRequestSchema,
  DaemonSfCreateWorkstreamResultSchema,
  DaemonSfUpdateWorkstreamRequestSchema,
  DaemonSfUpdateWorkstreamResultSchema,
  DaemonSfDeleteWorkstreamRequestSchema,
  DaemonSfDeleteWorkstreamResultSchema,
  DaemonSfPublishWorkstreamContentRequestSchema,
  DaemonSfPublishWorkstreamContentResultSchema,
  DaemonSfHydrateWorkstreamContentRequestSchema,
  DaemonSfHydrateWorkstreamContentResultSchema,
  DaemonSfListSignalsRequestSchema,
  DaemonSfListSignalsResultSchema,
  DaemonSfListChangesRequestSchema,
  DaemonSfListChangesResultSchema,
  DaemonSfListActivitiesRequestSchema,
  DaemonSfListActivitiesResultSchema,
  DaemonSfResolveActivityReviewRequestSchema,
  DaemonSfResolveActivityReviewResultSchema,
  DaemonSfListEventsRequestSchema,
  DaemonSfListEventsResultSchema,
  DaemonSfMarkEventsReadRequestSchema,
  DaemonSfMarkEventsReadResultSchema,
  DaemonSfMarkEventsUnreadRequestSchema,
  DaemonSfMarkEventsUnreadResultSchema,
  DaemonListCronsRequestSchema,
  DaemonListCronsResultSchema,
  DaemonCreateCronRequestSchema,
  DaemonCreateCronResultSchema,
  DaemonUpdateCronRequestSchema,
  DaemonUpdateCronResultSchema,
  DaemonDeleteCronRequestSchema,
  DaemonDeleteCronResultSchema,
  DaemonTriggerUpdateRequestSchema,
  DaemonTriggerUpdateResultSchema,
  DaemonInstallSshKeyRequestSchema,
  DaemonInstallSshKeyResultSchema,
  DaemonListGitBranchesRequestSchema,
  DaemonGetFolderStarterSignalsRequestSchema,
  DaemonGetFolderStarterSignalsResultSchema,
  DaemonGetCheckoutMetadataRequestSchema,
  DaemonGetCheckoutMetadataResultSchema,
  DaemonListGitBranchesResultSchema,
  DaemonCheckoutGitBranchRequestSchema,
  DaemonCheckoutGitBranchResultSchema,
  DaemonResolvePullRequestStatusesRequestSchema,
  DaemonResolvePullRequestStatusesResultSchema,
  DaemonGetGitDiffRequestSchema,
  DaemonGetGitDiffResultSchema,
  DaemonInspectMissionReadinessRequestSchema,
  DaemonAcknowledgeMissionReadinessWarningRequestSchema,
  DaemonAcknowledgeMissionReadinessWarningResultSchema,
  DaemonInspectMissionReadinessResultSchema,
  DaemonGitPushRequestSchema,
  DaemonGitPushResultSchema,
  DaemonGitCommitRequestSchema,
  DaemonGitCommitResultSchema,
  DaemonCreatePRRequestSchema,
  DaemonCreatePRResultSchema,
  DaemonGetSemanticDiffCacheRequestSchema,
  DaemonGetSemanticDiffCacheResultSchema,
  DaemonSaveSemanticDiffCacheRequestSchema,
  DaemonSaveSemanticDiffCacheResultSchema,
  DaemonGenerateSemanticDiffRequestSchema,
  DaemonGenerateSemanticDiffResultSchema,
  DaemonStartPullRequestLayerManifestGenerationRequestSchema,
  DaemonStartPullRequestLayerManifestGenerationResultSchema,
  DaemonGetProxyTokenRequestSchema,
  DaemonGetProxyTokenResultSchema,
  type DaemonGetWorkspaceFileContentRequestParams,
  DaemonGetWorkspaceFileContentRequestSchema,
  DaemonGetWorkspaceFileContentResultSchema,
  type DaemonWriteWorkspaceFileContentRequestParams,
  DaemonWriteWorkspaceFileContentRequestSchema,
  DaemonWriteWorkspaceFileContentResultSchema,
  type DaemonGetGitDiffFileContentsRequestParams,
  DaemonGetGitDiffFileContentsRequestSchema,
  DaemonGetGitDiffFileContentsResultSchema,
  type DaemonPushCwdFileToUrlRequestParams,
  DaemonPushCwdFileToUrlRequestSchema,
  DaemonPushCwdFileToUrlResultSchema,
  type DaemonPullUrlToCwdFileRequestParams,
  DaemonPullUrlToCwdFileRequestSchema,
  DaemonPullUrlToCwdFileResultSchema,
  DaemonDesktopEnsureRequestSchema,
  DaemonDesktopInputRequestSchema,
  DaemonDesktopInputResultSchema,
  DaemonDesktopMethod,
  DaemonDesktopResultSchema,
  DaemonRelayMethod,
  DaemonRelayStartRequestSchema,
  DaemonRelayStartResultSchema,
  DaemonRelayStopRequestSchema,
  DaemonRelayStopResultSchema,
  DaemonRelayGetStatusRequestSchema,
  DaemonRelayGetStatusResultSchema,
  type DaemonRequestPermissionResult,
  type DaemonAskUserResult,
  type DaemonPickOptionsResult,
  type DaemonSessionNotificationParams,
  MachineType,
  DaemonListWorktreeSetupProfilesRequestSchema,
  DaemonListWorktreeSetupProfilesResultSchema,
  DaemonSaveWorktreeSetupProfileRequestSchema,
  DaemonSaveWorktreeSetupProfileResultSchema,
  DaemonDeleteWorktreeSetupProfileRequestSchema,
  DaemonDeleteWorktreeSetupProfileResultSchema,
  DaemonListManagedWorktreesRequestSchema,
  DaemonListManagedWorktreesResultSchema,
  DaemonCleanupWorktreeRequestSchema,
  DaemonCleanupWorktreeResultSchema,
  DaemonInspectWorktreeDeletionRequestSchema,
  DaemonInspectWorktreeDeletionResultSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
  KillBackgroundProcessResultSchema,
  RefreshConnectorToolCatalogResultSchema,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  encodeLegacySandboxEnvironmentTarget,
  isProtocolVersionAtLeast,
  JsonRpcErrorCode,
} from '@factory/droid-sdk-core/protocol/shared';

import {
  SEARCH_SESSIONS_CANCEL_PROTOCOL_VERSION,
  SESSION_REQUEST_TIMEOUT,
} from './constants';
import {
  type Attributes,
  ClientUiSurface,
  FactoryDaemonTransport,
  logInfo,
  logWarn,
  OtelTracing,
  SpanAttribute,
  SpanName,
} from './deps';
import {
  DaemonMethodUnsupportedError,
  JsonRpcRequestError,
  MetaError,
  RequestTimeoutError,
} from './errors';
import { RequestEngine, type DaemonClientRequest } from './RequestEngine';
import { DaemonClientTransportKind } from './transports/enums';

import type { DaemonClientTransport } from './transports/types';
import type {
  BuildDaemonRequestOptions,
  DaemonClientConfig,
  DaemonConfigurationControls,
} from './types';
import type {
  JsonRpcError,
  JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';

const DEFAULT_REQUEST_TIMEOUT = 30000;
const COMPACTION_REQUEST_TIMEOUT = 240000;
// The daemon answers a dispatch only once the run's session is initialized,
// and it gives that initialization 180s (cold worker starts on a busy host
// run 60-120s); the default timeout would give up on runs that then start.
const AUTOMATION_DISPATCH_REQUEST_TIMEOUT = 240000;
// A first message that asks for a pull from origin is answered only after the
// pull. This must outlast the daemon's fetch and update deadlines
// (ORIGIN_PULL_FETCH_TIMEOUT_MS, ORIGIN_PULL_UPDATE_TIMEOUT_MS) plus the grace
// for stopping each, or the client gives up on a turn the daemon then starts.
const ORIGIN_PULL_REQUEST_TIMEOUT = 120000;
// A worktree deletion is answered once its teardown finishes: the setup
// profile's cleanup script (bounded by the daemon's CLEANUP_SCRIPT_TIMEOUT_MS),
// then a wait behind the daemon's other removals (WORKTREE_REMOVAL_MAX_CONCURRENT
// at a time), then the removal itself. Timing out first reports a failure for
// a deletion the daemon then completes; a daemon that goes away still fails
// the request on disconnect.
const WORKTREE_CLEANUP_REQUEST_TIMEOUT = 900000;
const FILE_TRANSFER_REQUEST_TIMEOUT = FILE_TRANSFER_URL_EXPIRY_SECONDS * 1000;

/** The parts of a daemon's request-validation `error.data` this client reads. */
const RequestValidationErrorDataSchema = z.object({
  issues: z.array(
    z.object({
      code: z.string(),
      path: z.array(z.union([z.string(), z.number()])),
    })
  ),
});

function getStringAttribute(value: Attributes[string]): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function supportsPendingSessionReady(
  transport: DaemonClientTransport
): transport is DaemonClientTransport & {
  setPendingSessionReady: (id: string, promise: Promise<unknown>) => void;
} {
  return (
    'setPendingSessionReady' in transport &&
    typeof transport.setPendingSessionReady === 'function'
  );
}

export class DaemonClient {
  private configurationLifetime = new AbortController();

  private readonly invalidateConfigurationControls = () => {
    this.configurationLifetime.abort();
    this.configurationLifetime = new AbortController();
  };

  private transport: DaemonClientTransport;

  private readonly engine: RequestEngine;

  /** How long a request waits for its response unless the call overrides it. */
  private readonly requestTimeout: number;

  /** factory.* attributes describing the daemon this client talks to. */
  private readonly machineTraceAttributes: Attributes;

  // Auth queue: non-auth requests wait for this to resolve
  private authPromise: Promise<void> | null = null;

  private authResolve: (() => void) | null = null;

  /**
   * Settles once no connection setup is in progress. A relay drops frames
   * that arrive during its own handshake, and a daemon rejects any sent
   * before `daemon.authenticate`, so a request racing the setup would be lost
   * to its timeout or refused outright.
   */
  private connectionSetup: Promise<void> | null = null;

  private releaseConnectionSetup: (() => void) | null = null;

  private connectionSetupDepth = 0;

  /** Client surface from config, used in auth metadata (not span attributes). */
  private readonly clientSurface: ClientUiSurface | undefined;

  /**
   * Async hook invoked from sendRequest before any JSON-RPC request whose
   * params include a sessionId. Awaited before the request is sent; if it
   * throws or rejects, the originating request rejects with the same error.
   */
  private beforeRequest:
    | ((sessionId: string, method: string) => Promise<void>)
    | null = null;

  constructor(config: DaemonClientConfig) {
    this.transport = config.transport;
    this.transport.on('open', this.invalidateConfigurationControls);
    this.transport.on('close', this.invalidateConfigurationControls);
    this.clientSurface = config.clientSurface;
    this.machineTraceAttributes = DaemonClient.buildMachineTraceAttributes(
      config,
      this.transport
    );

    this.requestTimeout = config.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT;
    this.engine = new RequestEngine({
      transport: this.transport,
      requestTimeout: this.requestTimeout,
      machineTraceAttributes: this.machineTraceAttributes,
      // The session-load guard, the connection-setup hold, and the auth queue
      // are product policy, not request plumbing. Order matters: guard first,
      // then setup hold, then auth gate. The skip option applies only to the
      // guard — nothing jumps the setup hold or the auth queue. Returns
      // undefined when no gate applies, so the send stays in the caller's
      // microtask.
      beforeSend: (request, { sessionId, skipBeforeRequest, timeoutMs }) => {
        const gatesAuth =
          request.method !== DaemonConnectionMethod.AUTHENTICATE;
        const guard =
          sessionId !== undefined && this.beforeRequest && !skipBeforeRequest
            ? this.beforeRequest(sessionId, request.method)
            : undefined;

        if (
          !guard &&
          !(gatesAuth && (this.connectionSetup || this.authPromise))
        ) {
          return undefined;
        }

        return (async () => {
          if (guard) {
            await guard;
          }
          if (!gatesAuth) {
            return;
          }
          // Read each gate after the previous wait resolves, not before it: a
          // setup or authenticate() that starts meanwhile must still hold this
          // request. Capturing them eagerly would let the frame reach a relay
          // mid-handshake or a daemon that rejects unauthenticated requests.
          await this.waitForConnectionSetup(request, timeoutMs);
          const authGate = this.authPromise;
          if (authGate) {
            await authGate;
          }
        })();
      },
    });
  }

  private static buildMachineTraceAttributes(
    config: DaemonClientConfig,
    transport: DaemonClientTransport
  ): Attributes {
    const daemonTransport: FactoryDaemonTransport =
      transport.isRelayConnection()
        ? FactoryDaemonTransport.WsRelay
        : transport.getTransportKind() === DaemonClientTransportKind.Ipc
          ? FactoryDaemonTransport.Ipc
          : transport.getTransportKind() === DaemonClientTransportKind.InProcess
            ? FactoryDaemonTransport.InProcess
            : config.machineType === MachineType.Local
              ? FactoryDaemonTransport.WsLocalhost
              : FactoryDaemonTransport.WsDirect;
    // factory.client.surface lives on the resource, not per-span.
    const attrs: Attributes = {
      [SpanAttribute.FACTORY_MACHINE_TYPE]: config.machineType,
      [SpanAttribute.FACTORY_DAEMON_TRANSPORT]: daemonTransport,
      [SpanAttribute.FACTORY_DAEMON_TRANSPORT_SECURE]:
        transport.isSecureChannel(),
    };
    if (config.machineType === MachineType.Computer) {
      attrs[SpanAttribute.FACTORY_MACHINE_PROVIDER] = config.providerType;
    }
    return attrs;
  }

  // Connection control
  async connect(url: string): Promise<void> {
    this.invalidateConfigurationControls();
    await this.transport.connect(url);
  }

  /**
   * Hold every request except `daemon.authenticate` until `setup` settles.
   * The owner wraps the whole connect-then-authenticate sequence in it, since
   * the transport reports connected as soon as its socket opens, before any
   * relay handshake or daemon authentication has finished. Held requests are
   * released whether the setup succeeds or fails; a failed setup leaves the
   * transport closed, so they then fail fast as not connected. Overlapping
   * setups release together, once the last one settles. A request waits at
   * most its own timeout here, then fails with {@link RequestTimeoutError}
   * without being sent.
   */
  async holdRequestsDuringSetup(setup: () => Promise<void>): Promise<void> {
    if (this.connectionSetupDepth === 0) {
      this.connectionSetup = new Promise((resolve) => {
        this.releaseConnectionSetup = resolve;
      });
    }
    this.connectionSetupDepth += 1;
    try {
      await setup();
    } finally {
      this.connectionSetupDepth -= 1;
      if (this.connectionSetupDepth === 0) {
        const release = this.releaseConnectionSetup;
        this.connectionSetup = null;
        this.releaseConnectionSetup = null;
        release?.();
      }
    }
  }

  /**
   * A setup can outlast any one request: the socket open, the relay token
   * fetch and handshake, the credential fetch, then `daemon.authenticate`,
   * and some of those steps have no deadline of their own.
   */
  private async waitForConnectionSetup(
    request: DaemonClientRequest,
    timeoutMs: number
  ): Promise<void> {
    if (!this.connectionSetup) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new RequestTimeoutError(request.method, request.id, timeoutMs));
      }, timeoutMs);
    });
    try {
      while (this.connectionSetup) {
        await Promise.race([this.connectionSetup, timedOut]);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  disconnect(): void {
    this.invalidateConfigurationControls();
    this.transport.disconnect();
  }

  isConnected(): boolean {
    return this.transport.isConnected();
  }

  getConnectionId(): string | null {
    return this.transport.getConnectionId();
  }

  /** See {@link RequestEngine.getSilentSince}. Reading it sends nothing. */
  getSilentSince(): number | undefined {
    return this.engine.getSilentSince();
  }

  getLastRttMs(): number | undefined {
    return this.engine.getLastRttMs();
  }

  getLastInboundAt(): number | undefined {
    return this.engine.getLastInboundAt();
  }

  /** See {@link RequestEngine.getInboundFrameCount}. Reading it sends nothing. */
  getInboundFrameCount(): number {
    return this.engine.getInboundFrameCount();
  }

  /**
   * Receives an independent message snapshot, without codecs for same-process
   * clients. Mutating it does not affect response correlation or ACK handling.
   */
  onTransportMessage(handler: (message: JsonRpcMessage) => void): void {
    this.engine.setMessageInterceptor(handler);
  }

  /**
   * Register an async hook that runs before every JSON-RPC request whose
   * params include a sessionId. Receives the sessionId and method name.
   * A second call replaces the previous hook.
   */
  setBeforeRequest(
    hook: (sessionId: string, method: string) => Promise<void>
  ): void {
    this.beforeRequest = hook;
  }

  // Connection event hooks
  onConnectionOpen(handler: () => void): void {
    this.transport.on('open', handler);
  }

  onConnectionClose(
    handler: (code: number, reason: string) => void
  ): () => void {
    this.transport.on('close', handler);
    return () => this.transport.off('close', handler);
  }

  onConnectionError(handler: (error: Error) => void): void {
    this.transport.on('error', handler);
  }

  /** Machine context for the authenticate handshake's metadata.tracing. */
  getTracingMetadata(): {
    machineType?: string;
    machineProvider?: string;
    daemonTransport?: string;
    daemonTransportSecure?: boolean;
  } {
    const attrs = this.machineTraceAttributes;
    return {
      machineType: getStringAttribute(
        attrs[SpanAttribute.FACTORY_MACHINE_TYPE]
      ),
      machineProvider: getStringAttribute(
        attrs[SpanAttribute.FACTORY_MACHINE_PROVIDER]
      ),
      daemonTransport: getStringAttribute(
        attrs[SpanAttribute.FACTORY_DAEMON_TRANSPORT]
      ),
      daemonTransportSecure:
        attrs[SpanAttribute.FACTORY_DAEMON_TRANSPORT_SECURE] === true,
    };
  }

  getClientSurface(): ClientUiSurface | undefined {
    return this.clientSurface;
  }

  /**
   * In-process-only coordination hook used by DaemonSessionController to
   * de-dupe concurrent session-ready calls. Forwarded to the transport iff
   * the transport supports it (InProcessDaemonClientTransport does); for
   * WS/IPC transports the call is a no-op because dedup happens
   * implicitly through the JSON-RPC request id map.
   *
   * TODO: Remove this when in-process parent mode can rely on daemon
   * capability composition instead of a transport-specific readiness hook.
   */
  setPendingSessionReady(sessionId: string, promise: Promise<unknown>): void {
    if (supportsPendingSessionReady(this.transport)) {
      this.transport.setPendingSessionReady(sessionId, promise);
    }
  }

  // Authentication
  async authenticate(
    params: z.infer<typeof DaemonAuthenticateRequestSchema>['params']
  ) {
    this.invalidateConfigurationControls();
    const tracing = params.metadata?.tracing;
    return OtelTracing.trace(
      SpanName.WEB_DAEMON_AUTHENTICATE,
      async () => {
        // Set up auth promise that other requests will await
        this.authPromise = new Promise((resolve) => {
          this.authResolve = resolve;
        });

        const request = DaemonClient.buildDaemonRequest({
          method: DaemonConnectionMethod.AUTHENTICATE,
          id: DaemonClient.generateRequestId(),
          params,
        });
        const validated = DaemonAuthenticateRequestSchema.parse(request);
        try {
          const result = await this.sendRequest(
            validated,
            DaemonAuthenticateResultSchema
          );
          this.authResolve?.();
          return result;
        } finally {
          // Always settle the auth gate so queued non-auth requests fail
          // fast instead of deadlocking when authenticate rejects.
          this.authResolve?.();
          this.authPromise = null;
        }
      },
      {
        attributes: {
          ...(tracing?.connectAttemptId && {
            [SpanAttribute.FACTORY_COMPUTER_CONNECT_ATTEMPT_ID]:
              tracing.connectAttemptId,
          }),
          ...(tracing?.connectAttemptTrigger && {
            [SpanAttribute.FACTORY_COMPUTER_CONNECT_ATTEMPT_TRIGGER]:
              tracing.connectAttemptTrigger,
          }),
        },
      }
    );
  }

  logout() {
    this.invalidateConfigurationControls();
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonConnectionMethod.LOGOUT,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonLogoutRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonLogoutResultSchema);
  }

  // Session methods
  initializeSession(
    params: z.infer<typeof DaemonInitializeSessionRequestSchema>['params'],
    options?: { timeout?: number }
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.INITIALIZE_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonInitializeSessionRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonInitializeSessionResultSchema,
      options?.timeout ?? SESSION_REQUEST_TIMEOUT
    );
  }

  loadSession(
    params: z.infer<typeof DaemonLoadSessionRequestSchema>['params'],
    options?: { beforeDispatch?: () => boolean }
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LOAD_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonLoadSessionRequestSchema.parse(request);
    return this.engine.request(validated, DaemonLoadSessionResultSchema, {
      timeoutOverride: SESSION_REQUEST_TIMEOUT,
      ...options,
    });
  }

  addUserMessage(
    params: z.infer<typeof DaemonAddUserMessageRequestSchema>['params'],
    requestId?: string
  ) {
    return this.sendAddUserMessageRequest(params, requestId);
  }

  addUserMessageWithoutSessionLoadGuard(
    params: z.infer<typeof DaemonAddUserMessageRequestSchema>['params'],
    requestId?: string
  ) {
    return this.sendAddUserMessageRequest(params, requestId, {
      skipBeforeRequest: true,
    });
  }

  private sendAddUserMessageRequest(
    params: z.infer<typeof DaemonAddUserMessageRequestSchema>['params'],
    requestId?: string,
    options?: { skipBeforeRequest?: boolean }
  ) {
    const id = requestId ?? DaemonClient.generateRequestId();
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.ADD_USER_MESSAGE,
      id,
      params: { ...params, messageId: params.messageId ?? id },
    });
    const validated = DaemonAddUserMessageRequestSchema.parse(request);
    return this.sendAckCompatibleRequest({
      request: validated,
      responseSchema: DaemonAddUserMessageResultSchema,
      mapNotification: (notification) =>
        notification.type === SessionNotificationType.CREATE_MESSAGE
          ? {}
          : undefined,
      skipBeforeRequest: options?.skipBeforeRequest,
      ...(params.pullFromOrigin === true
        ? { timeoutOverride: ORIGIN_PULL_REQUEST_TIMEOUT }
        : {}),
    });
  }

  resolveQueuedUserMessage(
    params: z.infer<
      typeof DaemonResolveQueuedUserMessageRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.RESOLVE_QUEUED_USER_MESSAGE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonResolveQueuedUserMessageRequestSchema.parse(request);
    return this.sendAckCompatibleRequest({
      request: validated,
      responseSchema: DaemonResolveQueuedUserMessageResultSchema,
      mapNotification: (notification) =>
        notification.type === SessionNotificationType.CREATE_MESSAGE
          ? {}
          : undefined,
    });
  }

  interruptSession(
    params: z.infer<typeof DaemonInterruptSessionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.INTERRUPT_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonInterruptSessionRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonInterruptSessionResultSchema);
  }

  closeSession(
    params: z.infer<typeof DaemonCloseSessionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CLOSE_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCloseSessionRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonCloseSessionResultSchema);
  }

  killWorkerSession(
    params: z.infer<typeof DaemonKillWorkerSessionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.KILL_WORKER_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonKillWorkerSessionRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonKillWorkerSessionResultSchema);
  }

  listOpenedSessions(
    params?: z.infer<typeof DaemonListOpenedSessionsRequestSchema>['params'],
    options?: { timeout?: number }
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_OPENED_SESSIONS,
      id: DaemonClient.generateRequestId(),
      params: params ?? {},
    });
    const validated = DaemonListOpenedSessionsRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonListOpenedSessionsResultSchema,
      options?.timeout
    );
  }

  listAvailableSessions(
    params: z.infer<typeof DaemonListAvailableSessionsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_AVAILABLE_SESSIONS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListAvailableSessionsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListAvailableSessionsResultSchema);
  }

  listModels(
    params: z.infer<typeof DaemonListModelsRequestSchema>['params'] = {}
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_MODELS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListModelsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListModelsResultSchema);
  }

  /**
   * `options.skipBeforeRequest` bypasses the pre-request hook that loads an
   * unloaded session first. The daemon serves this read from disk, so callers
   * that must not load the session (such as an archived one, which the
   * daemon refuses to load) can skip it. `options.timeout` replaces the
   * default request timeout for this one call.
   */
  getSessionMessages(
    params: z.infer<typeof DaemonGetSessionMessagesRequestSchema>['params'],
    options?: { skipBeforeRequest?: boolean; timeout?: number }
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_SESSION_MESSAGES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetSessionMessagesRequestSchema.parse(request);
    return this.engine.request(
      validated,
      DaemonGetSessionMessagesResultSchema,
      {
        skipBeforeRequest: options?.skipBeforeRequest,
        timeoutOverride: options?.timeout,
      }
    );
  }

  /**
   * Read one exact prompt turn's durable outcome from the daemon's copy of a
   * session transcript. A read, never a lifecycle call: the daemon answers
   * from disk and never creates, loads, or resumes the session.
   *
   * `params.timeoutMs` is the remaining budget the daemon may spend and also
   * bounds this whole call, including any wait for authentication before
   * send, so neither a pending auth nor a daemon that keeps working past the
   * budget can hold the caller. `options.signal` is the caller's own lifetime:
   * once it fires the response is discarded rather than returned late.
   *
   * A peer that does not implement the method raises
   * {@link DaemonMethodUnsupportedError}. That is the absence of an answer,
   * not a negative one, and must never be worked around with a session load.
   */
  async getSessionTurnOutcome(
    params: z.infer<typeof DaemonGetSessionTurnOutcomeRequestSchema>['params'],
    options?: { signal?: AbortSignal }
  ): Promise<z.infer<typeof DaemonGetSessionTurnOutcomeResultSchema>> {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_SESSION_TURN_OUTCOME,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetSessionTurnOutcomeRequestSchema.parse(request);

    try {
      const result = await this.engine.request(
        validated,
        DaemonGetSessionTurnOutcomeResultSchema,
        {
          timeoutOverride: params.timeoutMs,
          timeoutCoversPreSend: true,
          signal: options?.signal,
        }
      );
      DaemonClient.assertTurnOutcomeIdentity(params, result);
      return result;
    } catch (error) {
      if (DaemonClient.isUnsupportedMethodFailure(error)) {
        // Lets rollout tell an outdated daemon apart from a missing outcome.
        logWarn('[Daemon] Peer does not support turn outcome reads', {
          method: DaemonDroidMethod.GET_SESSION_TURN_OUTCOME,
          sessionId: params.sessionId,
          turnId: params.turnId,
        });
        throw new DaemonMethodUnsupportedError(
          DaemonDroidMethod.GET_SESSION_TURN_OUTCOME,
          { cause: error }
        );
      }
      throw error;
    }
  }

  /**
   * The response schema only requires non-empty ids, so a buggy or mixed peer
   * could answer for a different turn. Reject that rather than hand callers
   * an outcome attributed to the turn they asked about.
   */
  private static assertTurnOutcomeIdentity(
    params: z.infer<typeof DaemonGetSessionTurnOutcomeRequestSchema>['params'],
    result: z.infer<typeof DaemonGetSessionTurnOutcomeResultSchema>
  ): void {
    if (result.sessionId !== params.sessionId) {
      throw new MetaError('Turn outcome response is for a different session', {
        expectedSessionId: params.sessionId,
        actualSessionId: result.sessionId,
        turnId: params.turnId,
      });
    }
    if (result.turnId !== params.turnId) {
      throw new MetaError('Turn outcome response is for a different turn', {
        sessionId: params.sessionId,
        expectedTurnId: params.turnId,
        actualTurnId: result.turnId,
      });
    }
    if (
      result.status === 'available' &&
      result.outcome.turnId !== params.turnId
    ) {
      throw new MetaError('Turn outcome payload is for a different turn', {
        sessionId: params.sessionId,
        expectedTurnId: params.turnId,
        actualOutcomeTurnId: result.outcome.turnId,
      });
    }
  }

  /**
   * Whether a failure means "this peer does not know the method".
   *
   * Older daemons reject an unknown method during request-schema validation
   * (`INVALID_PARAMS`) rather than with `METHOD_NOT_FOUND`. `INVALID_PARAMS`
   * only counts when the rejected field is the `method` discriminator: a peer
   * that knows the method but rejects a param it predates does support it,
   * and must not be reported as an older peer.
   */
  static isUnsupportedMethodFailure(error: unknown): boolean {
    if (!(error instanceof JsonRpcRequestError)) return false;
    if (error.error.code === JsonRpcErrorCode.METHOD_NOT_FOUND) return true;
    if (error.error.code !== JsonRpcErrorCode.INVALID_PARAMS) return false;
    const data = RequestValidationErrorDataSchema.safeParse(error.error.data);
    return (
      data.success &&
      data.data.issues.some(
        (issue) =>
          issue.code === z.ZodIssueCode.invalid_union_discriminator &&
          issue.path.length === 1 &&
          issue.path[0] === 'method'
      )
    );
  }

  updateSessionSettings(
    params: z.infer<typeof DaemonUpdateSessionSettingsRequestSchema>['params']
  ) {
    logInfo('[Daemon] updateSessionSettings called', {
      sessionId: params.sessionId,
      sessionTags: JSON.stringify(params.tags),
      hasInteractionMode: params.interactionMode !== undefined,
    });
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.UPDATE_SESSION_SETTINGS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonUpdateSessionSettingsRequestSchema.parse(request);
    return this.sendAckCompatibleRequest({
      request: validated,
      responseSchema: DaemonUpdateSessionSettingsResultSchema,
      mapNotification: (notification) =>
        notification.type === SessionNotificationType.SETTINGS_UPDATED
          ? {}
          : undefined,
    });
  }

  changeWorkingDirectory(
    params: z.infer<typeof DaemonChangeWorkingDirectoryRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CHANGE_WORKING_DIRECTORY,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonChangeWorkingDirectoryRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonChangeWorkingDirectoryResultSchema
    );
  }

  validateWorkingDirectory(
    params: z.infer<
      typeof DaemonValidateWorkingDirectoryRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.VALIDATE_WORKING_DIRECTORY,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonValidateWorkingDirectoryRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonValidateWorkingDirectoryResultSchema
    );
  }

  checkFolderTrust(
    params: z.infer<typeof DaemonCheckFolderTrustRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CHECK_FOLDER_TRUST,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCheckFolderTrustRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonCheckFolderTrustResultSchema);
  }

  trustFolder(
    params: z.infer<typeof DaemonTrustFolderRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.TRUST_FOLDER,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonTrustFolderRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonTrustFolderResultSchema);
  }

  // Settings methods
  /** Bind a review and its confirmation to the current connection and credentials. Rebind after reconnecting. */
  bindConfigurationControls(): DaemonConfigurationControls {
    const { signal } = this.configurationLifetime;
    const connectionId = this.getConnectionId();
    const assertCurrent = () => {
      if (
        signal.aborted ||
        !this.isConnected() ||
        connectionId !== this.getConnectionId()
      ) {
        throw new MetaError(
          'Configuration connection changed. Close and reopen Configurations.'
        );
      }
    };
    assertCurrent();
    if (this.authPromise || this.connectionSetup) {
      throw new MetaError(
        'Wait for the daemon connection before opening Configurations.'
      );
    }
    const request = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        assertCurrent();
        const result = await work();
        assertCurrent();
        return result;
      } catch (error) {
        assertCurrent();
        throw error;
      }
    };
    return {
      assertCurrent,
      getDefaultSettings: () =>
        request(() => this.getDefaultSettings({}, signal)),
      configItems: (params) => request(() => this.configItems(params, signal)),
      setConfigurationPull: (cloudItemPull) =>
        request(
          async () =>
            (await this.updateSessionDefaults({ cloudItemPull }, signal))
              .defaults
        ),
    };
  }

  getDefaultSettings(
    params: z.infer<
      typeof DaemonGetDefaultSettingsRequestSchema
    >['params'] = {},
    signal: AbortSignal | undefined = undefined
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSettingsMethod.GET_DEFAULT_SETTINGS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetDefaultSettingsRequestSchema.parse(request);
    return this.engine.request(
      validated,
      DaemonGetDefaultSettingsResultSchema,
      { signal }
    );
  }

  updateSessionDefaults(
    params: z.infer<typeof DaemonUpdateSessionDefaultsRequestSchema>['params'],
    signal?: AbortSignal
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSettingsMethod.UPDATE_SESSION_DEFAULTS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonUpdateSessionDefaultsRequestSchema.parse(request);
    return this.engine.request(
      validated,
      DaemonUpdateSessionDefaultsResultSchema,
      { signal }
    );
  }

  /** Low-level RPC. Interactive review/confirmation flows should use bindConfigurationControls. */
  configItems(params: DaemonConfigItemsRequestParams, signal?: AbortSignal) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSettingsMethod.CONFIG_ITEMS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    return this.engine.request(
      DaemonConfigItemsRequestSchema.parse(request),
      DaemonConfigItemsResultSchema,
      { signal }
    );
  }

  /** Explicitly publish the daemon's raw user preferences, never a client payload. */
  applyUserPreferences(
    params: z.infer<
      typeof DaemonApplyUserPreferencesRequestSchema
    >['params'] = {}
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSettingsMethod.APPLY_USER_PREFERENCES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonApplyUserPreferencesRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonApplyUserPreferencesResultSchema);
  }

  /** Read local reconciliation state, optionally awaiting a fresh cloud pull. */
  getUserPreferencesState(
    params: z.infer<
      typeof DaemonGetUserPreferencesStateRequestSchema
    >['params'] = {}
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSettingsMethod.GET_USER_PREFERENCES_STATE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetUserPreferencesStateRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonGetUserPreferencesStateResultSchema
    );
  }

  /** Choose which displayed snapshot stays on this device; never publish it. */
  resolveUserPreferences(
    params: z.infer<typeof DaemonResolveUserPreferencesRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSettingsMethod.RESOLVE_USER_PREFERENCES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonResolveUserPreferencesRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonResolveUserPreferencesResultSchema
    );
  }

  listCustomModels() {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSettingsMethod.LIST_CUSTOM_MODELS,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonListCustomModelsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListCustomModelsResultSchema);
  }

  syncConnectedModelProviders() {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSettingsMethod.SYNC_CONNECTED_MODEL_PROVIDERS,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated =
      DaemonSyncConnectedModelProvidersRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonSyncConnectedModelProvidersResultSchema
    );
  }

  listModelProviders(
    params: z.infer<typeof DaemonListModelProvidersRequestSchema>['params'] = {}
  ) {
    const request = DaemonListModelProvidersRequestSchema.parse(
      DaemonClient.buildDaemonRequest({
        method: DaemonSettingsMethod.LIST_MODEL_PROVIDERS,
        id: DaemonClient.generateRequestId(),
        params,
      })
    );
    return this.sendRequest(request, DaemonListModelProvidersResultSchema);
  }

  previewModelProvider(
    params: z.infer<typeof DaemonPreviewModelProviderRequestSchema>['params']
  ) {
    const request = DaemonPreviewModelProviderRequestSchema.parse(
      DaemonClient.buildDaemonRequest({
        method: DaemonSettingsMethod.PREVIEW_MODEL_PROVIDER,
        id: DaemonClient.generateRequestId(),
        params,
      })
    );
    return this.sendRequest(request, DaemonPreviewModelProviderResultSchema);
  }

  upsertModelProvider(
    params: z.infer<typeof DaemonUpsertModelProviderRequestSchema>['params']
  ) {
    const request = DaemonUpsertModelProviderRequestSchema.parse(
      DaemonClient.buildDaemonRequest({
        method: DaemonSettingsMethod.UPSERT_MODEL_PROVIDER,
        id: DaemonClient.generateRequestId(),
        params,
      })
    );
    return this.sendRequest(request, DaemonUpsertModelProviderResultSchema);
  }

  deleteModelProvider(
    params: z.infer<typeof DaemonDeleteModelProviderRequestSchema>['params']
  ) {
    const request = DaemonDeleteModelProviderRequestSchema.parse(
      DaemonClient.buildDaemonRequest({
        method: DaemonSettingsMethod.DELETE_MODEL_PROVIDER,
        id: DaemonClient.generateRequestId(),
        params,
      })
    );
    return this.sendRequest(request, DaemonDeleteModelProviderResultSchema);
  }

  async deleteModelProviderEntry(
    params: z.infer<
      typeof DaemonDeleteModelProviderEntryRequestSchema
    >['params']
  ) {
    if (!isProtocolVersionAtLeast(this.peerProtocolVersion, '1.271.0'))
      throw new MetaError(
        'Indexed provider deletion requires daemon protocol 1.271.0'
      );
    const request = DaemonDeleteModelProviderEntryRequestSchema.parse(
      DaemonClient.buildDaemonRequest({
        method: DaemonSettingsMethod.DELETE_MODEL_PROVIDER_ENTRY,
        id: DaemonClient.generateRequestId(),
        params,
      })
    );
    return await this.sendRequest(
      request,
      DaemonDeleteModelProviderEntryResultSchema
    );
  }

  upsertCustomModel(
    params: z.infer<typeof DaemonUpsertCustomModelRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSettingsMethod.UPSERT_CUSTOM_MODEL,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonUpsertCustomModelRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonUpsertCustomModelResultSchema);
  }

  deleteCustomModel(
    params: z.infer<typeof DaemonDeleteCustomModelRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSettingsMethod.DELETE_CUSTOM_MODEL,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonDeleteCustomModelRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonDeleteCustomModelResultSchema);
  }

  triggerUpdate() {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonManagementMethod.TRIGGER_UPDATE,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonTriggerUpdateRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonTriggerUpdateResultSchema);
  }

  installSshKey(publicKey: string) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonManagementMethod.INSTALL_SSH_KEY,
      id: DaemonClient.generateRequestId(),
      params: { publicKey },
    });
    const validated = DaemonInstallSshKeyRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonInstallSshKeyResultSchema);
  }

  ensureRemoteDesktop() {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDesktopMethod.ENSURE,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonDesktopEnsureRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonDesktopResultSchema);
  }

  async reportRemoteDesktopInput(): Promise<void> {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDesktopMethod.INPUT,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    await this.sendRequest(
      DaemonDesktopInputRequestSchema.parse(request),
      DaemonDesktopInputResultSchema
    );
  }

  // Relay methods
  startRelay(options?: { timeout?: number }) {
    const timeoutMs = options?.timeout ?? this.requestTimeout;
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonRelayMethod.START,
      id: DaemonClient.generateRequestId(),
      params: { timeoutMs },
    });
    const validated = DaemonRelayStartRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonRelayStartResultSchema, timeoutMs);
  }

  stopRelay() {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonRelayMethod.STOP,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonRelayStopRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonRelayStopResultSchema);
  }

  getRelayStatus(options?: { timeout?: number }) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonRelayMethod.GET_STATUS,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonRelayGetStatusRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonRelayGetStatusResultSchema,
      options?.timeout
    );
  }

  // Terminal methods
  createTerminal(
    params: z.infer<typeof DaemonCreateTerminalRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonTerminalMethod.CREATE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCreateTerminalRequestSchema.parse(request);
    return this.sendRequest(validated, CreateTerminalResultSchema);
  }

  writeTerminalData(
    params: z.infer<typeof DaemonWriteDataRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonTerminalMethod.WRITE_DATA,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonWriteDataRequestSchema.parse(request);
    return this.sendRequest(validated, WriteDataResultSchema);
  }

  resizeTerminal(params: z.infer<typeof DaemonResizeRequestSchema>['params']) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonTerminalMethod.RESIZE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonResizeRequestSchema.parse(request);
    return this.sendRequest(validated, ResizeResultSchema);
  }

  closeTerminal(
    params: z.infer<typeof DaemonCloseTerminalRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonTerminalMethod.CLOSE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCloseTerminalRequestSchema.parse(request);
    return this.sendRequest(validated, CloseTerminalResultSchema);
  }

  listTerminals(
    params: z.infer<typeof DaemonListTerminalsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonTerminalMethod.LIST,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListTerminalsRequestSchema.parse(request);
    return this.sendRequest(validated, ListTerminalsResultSchema);
  }

  // File methods
  listFiles(params: z.infer<typeof DaemonListFilesRequestSchema>['params']) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_FILES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListFilesRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListFilesResultSchema);
  }

  searchFiles(
    params: z.infer<typeof DaemonSearchFilesRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.SEARCH_FILES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSearchFilesRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSearchFilesResultSchema);
  }

  /**
   * Once `options.signal` aborts, the call rejects with
   * `OperationCanceledError` and a daemon that can cancel the search
   * stops it; an older daemon finishes it and its answer is discarded.
   */
  async searchSessions(
    params: z.infer<typeof DaemonSearchSessionsRequestSchema>['params'],
    options?: { signal?: AbortSignal }
  ): Promise<z.infer<typeof DaemonSearchSessionsResultSchema>> {
    const id = DaemonClient.generateRequestId();
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.SEARCH_SESSIONS,
      id,
      params,
    });
    const validated = DaemonSearchSessionsRequestSchema.parse(request);
    const signal = options?.signal;
    if (!signal) {
      return await this.sendRequest(
        validated,
        DaemonSearchSessionsResultSchema
      );
    }
    const cancelOnDaemon = () => {
      // Read at abort time: the authenticate reply stamps it before any search.
      if (
        !isProtocolVersionAtLeast(
          this.peerProtocolVersion,
          SEARCH_SESSIONS_CANCEL_PROTOCOL_VERSION
        )
      ) {
        return;
      }
      void this.cancelSearchSessions(id);
    };
    signal.addEventListener('abort', cancelOnDaemon, { once: true });
    try {
      return await this.engine.request(
        validated,
        DaemonSearchSessionsResultSchema,
        { signal }
      );
    } finally {
      signal.removeEventListener('abort', cancelOnDaemon);
    }
  }

  private async cancelSearchSessions(requestId: string): Promise<void> {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CANCEL_SEARCH_SESSIONS,
      id: DaemonClient.generateRequestId(),
      params: { requestId },
    });
    try {
      await this.sendRequest(
        DaemonCancelSearchSessionsRequestSchema.parse(request),
        DaemonCancelSearchSessionsResultSchema
      );
    } catch (error) {
      // The search's answer is discarded either way; this only saves the
      // daemon finishing it.
      logInfo('[Daemon] Could not cancel session search', {
        cause: error,
        requestId,
      });
    }
  }

  // MCP methods
  getMcpConfig() {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_MCP_CONFIG,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonGetMcpConfigRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGetMcpConfigResultSchema);
  }

  updateMcpConfig(
    params: z.infer<typeof DaemonUpdateMcpConfigRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.UPDATE_MCP_CONFIG,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonUpdateMcpConfigRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonUpdateMcpConfigResultSchema);
  }

  toggleMcpServer(
    params: z.infer<typeof DaemonToggleMcpServerRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.TOGGLE_MCP_SERVER,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonToggleMcpServerRequestSchema.parse(request);
    return this.sendRequest(validated, McpSuccessResultSchema);
  }

  refreshConnectorToolCatalog() {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.REFRESH_CONNECTOR_TOOL_CATALOG,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated =
      DaemonRefreshConnectorToolCatalogRequestSchema.parse(request);
    return this.sendRequest(validated, RefreshConnectorToolCatalogResultSchema);
  }

  authenticateMcpServer(
    params: z.infer<typeof DaemonAuthenticateMcpServerRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.AUTHENTICATE_MCP_SERVER,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAuthenticateMcpServerRequestSchema.parse(request);
    // OAuth requires user interaction (browser login, consent) -- use 5 min timeout
    return this.sendRequest(validated, McpSuccessResultSchema, 300000);
  }

  clearMcpAuth(
    params: z.infer<typeof DaemonClearMcpAuthRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CLEAR_MCP_AUTH,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonClearMcpAuthRequestSchema.parse(request);
    return this.sendRequest(validated, McpSuccessResultSchema);
  }

  cancelMcpAuth(
    params: z.infer<typeof DaemonCancelMcpAuthRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CANCEL_MCP_AUTH,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCancelMcpAuthRequestSchema.parse(request);
    return this.sendRequest(validated, McpSuccessResultSchema);
  }

  addMcpServer(
    params: z.infer<typeof DaemonAddMcpServerRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.ADD_MCP_SERVER,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAddMcpServerRequestSchema.parse(request);
    return this.sendRequest(validated, McpSuccessResultSchema);
  }

  removeMcpServer(
    params: z.infer<typeof DaemonRemoveMcpServerRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.REMOVE_MCP_SERVER,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonRemoveMcpServerRequestSchema.parse(request);
    return this.sendRequest(validated, McpSuccessResultSchema);
  }

  listMcpRegistry(
    params: z.infer<typeof DaemonListMcpRegistryRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_MCP_REGISTRY,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListMcpRegistryRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListMcpRegistryResultSchema);
  }

  listMcpTools(
    params: z.infer<typeof DaemonListMcpToolsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_MCP_TOOLS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListMcpToolsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListMcpToolsResultSchema);
  }

  listMcpServers(
    params: z.infer<typeof DaemonListMcpServersRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_MCP_SERVERS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListMcpServersRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListMcpServersResultSchema);
  }

  toggleMcpTool(
    params: z.infer<typeof DaemonToggleMcpToolRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.TOGGLE_MCP_TOOL,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonToggleMcpToolRequestSchema.parse(request);
    return this.sendRequest(validated, McpSuccessResultSchema);
  }

  submitMcpAuthCode(
    params: z.infer<typeof DaemonSubmitMcpAuthCodeRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.SUBMIT_MCP_AUTH_CODE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSubmitMcpAuthCodeRequestSchema.parse(request);
    return this.sendRequest(validated, McpSuccessResultSchema);
  }

  submitMcpAuthError(
    params: z.infer<typeof DaemonSubmitMcpAuthErrorRequestSchema>['params']
  ) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.SUBMIT_MCP_AUTH_ERROR,
      params,
    };
    const validated = DaemonSubmitMcpAuthErrorRequestSchema.parse(request);
    return this.sendRequest(validated, McpSuccessResultSchema);
  }

  // Session archive/unarchive methods
  archiveSession(
    params: z.infer<typeof DaemonArchiveSessionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.ARCHIVE_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonArchiveSessionRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonArchiveSessionResultSchema);
  }

  unarchiveSession(
    params: z.infer<typeof DaemonUnarchiveSessionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.UNARCHIVE_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonUnarchiveSessionRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonUnarchiveSessionResultSchema);
  }

  renameSession(
    params: z.infer<typeof DaemonRenameSessionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.RENAME_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonRenameSessionRequestSchema.parse(request);
    return this.sendAckCompatibleRequest({
      request: validated,
      responseSchema: DaemonRenameSessionResultSchema,
      mapNotification: (notification) =>
        notification.type === SessionNotificationType.SESSION_TITLE_UPDATED
          ? { success: true }
          : undefined,
    });
  }

  // Skills methods
  listSkills(params: z.infer<typeof DaemonListSkillsRequestSchema>['params']) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_SKILLS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListSkillsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListSkillsResultSchema);
  }

  setSkillDisabled(
    params: z.infer<typeof DaemonSetSkillDisabledRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.SET_SKILL_DISABLED,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSetSkillDisabledRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSetSkillDisabledResultSchema);
  }

  // Custom command methods
  listCommands(
    params: z.infer<typeof DaemonListCommandsRequestSchema>['params']
  ) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.LIST_COMMANDS,
      params,
    };
    const validated = DaemonListCommandsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListCommandsResultSchema);
  }

  // Plugin methods
  listAvailablePlugins(
    params: z.infer<typeof DaemonListAvailablePluginsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_AVAILABLE_PLUGINS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListAvailablePluginsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListAvailablePluginsResultSchema);
  }

  listInstalledPlugins(
    params: z.infer<typeof DaemonListInstalledPluginsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_INSTALLED_PLUGINS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListInstalledPluginsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListInstalledPluginsResultSchema);
  }

  installPlugin(
    params: z.infer<typeof DaemonInstallPluginRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.INSTALL_PLUGIN,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonInstallPluginRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonInstallPluginResultSchema);
  }

  uninstallPlugin(
    params: z.infer<typeof DaemonUninstallPluginRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.UNINSTALL_PLUGIN,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonUninstallPluginRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonUninstallPluginResultSchema);
  }

  setPluginEnabled(
    params: z.infer<typeof DaemonSetPluginEnabledRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.SET_PLUGIN_ENABLED,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSetPluginEnabledRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSetPluginEnabledResultSchema);
  }

  updatePlugin(
    params: z.infer<typeof DaemonUpdatePluginRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.UPDATE_PLUGIN,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonUpdatePluginRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonUpdatePluginResultSchema);
  }

  listMarketplaces(
    params: z.infer<typeof DaemonListMarketplacesRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_MARKETPLACES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListMarketplacesRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListMarketplacesResultSchema);
  }

  addMarketplace(
    params: z.infer<typeof DaemonAddMarketplaceRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.ADD_MARKETPLACE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAddMarketplaceRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonAddMarketplaceResultSchema);
  }

  removeMarketplace(
    params: z.infer<typeof DaemonRemoveMarketplaceRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.REMOVE_MARKETPLACE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonRemoveMarketplaceRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonRemoveMarketplaceResultSchema);
  }

  updateMarketplace(
    params: z.infer<typeof DaemonUpdateMarketplaceRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.UPDATE_MARKETPLACE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonUpdateMarketplaceRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonUpdateMarketplaceResultSchema);
  }

  // Bug report methods
  submitBugReport(
    params: z.infer<typeof DaemonSubmitBugReportRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.SUBMIT_BUG_REPORT,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSubmitBugReportRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSubmitBugReportResultSchema);
  }

  getRewindInfo(
    params: z.infer<typeof DaemonGetRewindInfoRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_REWIND_INFO,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetRewindInfoRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGetRewindInfoResultSchema);
  }

  executeRewind(
    params: z.infer<typeof DaemonExecuteRewindRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.EXECUTE_REWIND,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonExecuteRewindRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonExecuteRewindResultSchema);
  }

  compactSession(
    params: z.infer<typeof DaemonCompactSessionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.COMPACT_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCompactSessionRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonCompactSessionResultSchema,
      COMPACTION_REQUEST_TIMEOUT
    );
  }

  forkSession(
    params: z.infer<typeof DaemonForkSessionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.FORK_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonForkSessionRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonForkSessionResultSchema);
  }

  warmupCache(
    _params: z.infer<typeof DaemonWarmupCacheRequestSchema>['params']
  ) {
    return Promise.resolve({});
  }

  getContextBreakdown(
    params: z.infer<typeof DaemonGetContextBreakdownRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_CONTEXT_BREAKDOWN,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetContextBreakdownRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGetContextBreakdownResultSchema);
  }

  killBackgroundProcess(
    params: z.infer<typeof DaemonKillBackgroundProcessRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.KILL_BACKGROUND_PROCESS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonKillBackgroundProcessRequestSchema.parse(request);
    return this.sendRequest(validated, KillBackgroundProcessResultSchema);
  }

  // Worktree setup profile methods
  listWorktreeSetupProfiles(
    params: z.infer<
      typeof DaemonListWorktreeSetupProfilesRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_WORKTREE_SETUP_PROFILES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonListWorktreeSetupProfilesRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonListWorktreeSetupProfilesResultSchema
    );
  }

  saveWorktreeSetupProfile(
    params: z.infer<
      typeof DaemonSaveWorktreeSetupProfileRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.SAVE_WORKTREE_SETUP_PROFILE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonSaveWorktreeSetupProfileRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonSaveWorktreeSetupProfileResultSchema
    );
  }

  deleteWorktreeSetupProfile(
    params: z.infer<
      typeof DaemonDeleteWorktreeSetupProfileRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.DELETE_WORKTREE_SETUP_PROFILE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonDeleteWorktreeSetupProfileRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonDeleteWorktreeSetupProfileResultSchema
    );
  }

  listManagedWorktrees(
    params: z.infer<
      typeof DaemonListManagedWorktreesRequestSchema
    >['params'] = {}
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_MANAGED_WORKTREES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListManagedWorktreesRequestSchema.parse(request);
    // Size scans run under the daemon's own request budget, so the default
    // timeout is enough.
    return this.sendRequest(validated, DaemonListManagedWorktreesResultSchema);
  }

  cleanupWorktree(
    params: z.infer<typeof DaemonCleanupWorktreeRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CLEANUP_WORKTREE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCleanupWorktreeRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonCleanupWorktreeResultSchema,
      WORKTREE_CLEANUP_REQUEST_TIMEOUT
    );
  }

  inspectWorktreeDeletion(
    params: z.infer<typeof DaemonInspectWorktreeDeletionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.INSPECT_WORKTREE_DELETION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonInspectWorktreeDeletionRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonInspectWorktreeDeletionResultSchema
    );
  }

  // Automations methods
  listAutomations(
    params: z.infer<typeof DaemonListAutomationsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_AUTOMATIONS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListAutomationsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListAutomationsResultSchema);
  }

  runAutomation(
    params: z.infer<typeof DaemonRunAutomationRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.RUN_AUTOMATION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonRunAutomationRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonRunAutomationResultSchema);
  }

  /**
   * Ask the daemon to start a run of an automation it hosts. The daemon
   * answers only once the run's session is initialized, so the default
   * timeout waits out its session-init budget; a caller working under a
   * tighter deadline of its own passes `timeoutMs` to give up earlier.
   */
  dispatchAutomationRun(
    params: z.infer<typeof DaemonDispatchAutomationRunRequestSchema>['params'],
    {
      timeoutMs = AUTOMATION_DISPATCH_REQUEST_TIMEOUT,
    }: { timeoutMs?: number } = {}
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.DISPATCH_AUTOMATION_RUN,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonDispatchAutomationRunRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonDispatchAutomationRunResultSchema,
      timeoutMs
    );
  }

  pauseAutomation(
    params: z.infer<typeof DaemonPauseAutomationRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.PAUSE_AUTOMATION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonPauseAutomationRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonPauseAutomationResultSchema);
  }

  resumeAutomation(
    params: z.infer<typeof DaemonResumeAutomationRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.RESUME_AUTOMATION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonResumeAutomationRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonResumeAutomationResultSchema);
  }

  getAutomationHistory(
    params: z.infer<typeof DaemonGetAutomationHistoryRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_AUTOMATION_HISTORY,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetAutomationHistoryRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGetAutomationHistoryResultSchema);
  }

  getAutomationVisual(
    params: z.infer<typeof DaemonGetAutomationVisualRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_AUTOMATION_VISUAL,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetAutomationVisualRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGetAutomationVisualResultSchema);
  }

  createAutomation(
    params: z.infer<typeof DaemonCreateAutomationRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CREATE_AUTOMATION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCreateAutomationRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonCreateAutomationResultSchema);
  }

  updateAutomationModel(
    params: z.infer<typeof DaemonUpdateAutomationModelRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.UPDATE_AUTOMATION_MODEL,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonUpdateAutomationModelRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonUpdateAutomationModelResultSchema);
  }

  updateAutomationPrivacy(
    params: z.infer<typeof DaemonUpdateAutomationPrivacyRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.UPDATE_AUTOMATION_PRIVACY,
      id: DaemonClient.generateRequestId(),
      params,
      includeProtocolVersion: false,
    });
    const validated = DaemonUpdateAutomationPrivacyRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonUpdateAutomationPrivacyResultSchema
    );
  }

  updateAutomationPrompt(
    params: z.infer<typeof DaemonUpdateAutomationPromptRequestSchema>['params']
  ) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.UPDATE_AUTOMATION_PROMPT,
      params,
    };
    const validated = DaemonUpdateAutomationPromptRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonUpdateAutomationPromptResultSchema
    );
  }

  updateAutomationSchedule(
    params: z.infer<
      typeof DaemonUpdateAutomationScheduleRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.UPDATE_AUTOMATION_SCHEDULE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonUpdateAutomationScheduleRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonUpdateAutomationScheduleResultSchema
    );
  }

  renameAutomation(
    params: z.infer<typeof DaemonRenameAutomationRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.RENAME_AUTOMATION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonRenameAutomationRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonRenameAutomationResultSchema);
  }

  deleteAutomation(
    params: z.infer<typeof DaemonDeleteAutomationRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.DELETE_AUTOMATION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonDeleteAutomationRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonDeleteAutomationResultSchema);
  }

  forkAutomation(
    params: z.infer<typeof DaemonForkAutomationRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.FORK_AUTOMATION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonForkAutomationRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonForkAutomationResultSchema);
  }

  applyAutomationConfig(
    params: z.infer<typeof DaemonApplyAutomationConfigRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.APPLY_AUTOMATION_CONFIG,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonApplyAutomationConfigRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonApplyAutomationConfigResultSchema);
  }

  updateAutomation(
    params: z.infer<typeof DaemonUpdateAutomationRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.UPDATE_AUTOMATION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonUpdateAutomationRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonUpdateAutomationResultSchema);
  }

  // Software Factory methods
  sfListWorkstreams(
    params: z.infer<typeof DaemonSfListWorkstreamsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.LIST_WORKSTREAMS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfListWorkstreamsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSfListWorkstreamsResultSchema);
  }

  sfGetWorkstream(
    params: z.infer<typeof DaemonSfGetWorkstreamRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.GET_WORKSTREAM,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfGetWorkstreamRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSfGetWorkstreamResultSchema);
  }

  sfCreateWorkstream(
    params: z.infer<typeof DaemonSfCreateWorkstreamRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.CREATE_WORKSTREAM,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfCreateWorkstreamRequestSchema.parse(request);
    return this.sendRequest(
      {
        ...validated,
        // LEGACY_TEMPLATE_WIRE(SBX-1533): preserve the target for older daemon request readers.
        params: encodeLegacySandboxEnvironmentTarget(validated.params),
      },
      DaemonSfCreateWorkstreamResultSchema
    );
  }

  sfUpdateWorkstream(
    params: z.infer<typeof DaemonSfUpdateWorkstreamRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.UPDATE_WORKSTREAM,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfUpdateWorkstreamRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSfUpdateWorkstreamResultSchema);
  }

  sfDeleteWorkstream(
    params: z.infer<typeof DaemonSfDeleteWorkstreamRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.DELETE_WORKSTREAM,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfDeleteWorkstreamRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSfDeleteWorkstreamResultSchema);
  }

  sfPublishWorkstreamContent(
    params: z.infer<
      typeof DaemonSfPublishWorkstreamContentRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.PUBLISH_WORKSTREAM_CONTENT,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonSfPublishWorkstreamContentRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonSfPublishWorkstreamContentResultSchema
    );
  }

  sfHydrateWorkstreamContent(
    params: z.infer<
      typeof DaemonSfHydrateWorkstreamContentRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.HYDRATE_WORKSTREAM_CONTENT,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonSfHydrateWorkstreamContentRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonSfHydrateWorkstreamContentResultSchema
    );
  }

  sfListSignals(
    params: z.infer<typeof DaemonSfListSignalsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.LIST_SIGNALS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfListSignalsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSfListSignalsResultSchema);
  }

  sfListChanges(
    params: z.infer<typeof DaemonSfListChangesRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.LIST_CHANGES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfListChangesRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSfListChangesResultSchema);
  }

  sfListActivities(
    params: z.infer<typeof DaemonSfListActivitiesRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.LIST_ACTIVITIES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfListActivitiesRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSfListActivitiesResultSchema);
  }

  sfResolveActivityReview(
    params: z.infer<typeof DaemonSfResolveActivityReviewRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.RESOLVE_ACTIVITY_REVIEW,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfResolveActivityReviewRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonSfResolveActivityReviewResultSchema
    );
  }

  sfListEvents(
    params: z.infer<typeof DaemonSfListEventsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.LIST_EVENTS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfListEventsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSfListEventsResultSchema);
  }

  sfMarkEventsRead(
    params: z.infer<typeof DaemonSfMarkEventsReadRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.MARK_EVENTS_READ,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfMarkEventsReadRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSfMarkEventsReadResultSchema);
  }

  sfMarkEventsUnread(
    params: z.infer<typeof DaemonSfMarkEventsUnreadRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonSoftwareFactoryMethod.MARK_EVENTS_UNREAD,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSfMarkEventsUnreadRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSfMarkEventsUnreadResultSchema);
  }

  listCrons(params: z.infer<typeof DaemonListCronsRequestSchema>['params']) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.LIST_CRONS,
      params,
    };
    const validated = DaemonListCronsRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListCronsResultSchema);
  }

  createCron(params: z.infer<typeof DaemonCreateCronRequestSchema>['params']) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.CREATE_CRON,
      params,
    };
    const validated = DaemonCreateCronRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonCreateCronResultSchema);
  }

  updateCron(params: z.infer<typeof DaemonUpdateCronRequestSchema>['params']) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.UPDATE_CRON,
      params,
    };
    const validated = DaemonUpdateCronRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonUpdateCronResultSchema);
  }

  deleteCron(params: z.infer<typeof DaemonDeleteCronRequestSchema>['params']) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.DELETE_CRON,
      params,
    };
    const validated = DaemonDeleteCronRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonDeleteCronResultSchema);
  }

  getGitDiff(params: z.infer<typeof DaemonGetGitDiffRequestSchema>['params']) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_GIT_DIFF,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetGitDiffRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGetGitDiffResultSchema);
  }

  getCheckoutMetadata(
    params: z.infer<typeof DaemonGetCheckoutMetadataRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_CHECKOUT_METADATA,
      id: DaemonClient.generateRequestId(),
      params,
    });
    return this.sendRequest(
      DaemonGetCheckoutMetadataRequestSchema.parse(request),
      DaemonGetCheckoutMetadataResultSchema
    );
  }

  listGitBranches(
    params: z.infer<typeof DaemonListGitBranchesRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_GIT_BRANCHES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListGitBranchesRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListGitBranchesResultSchema);
  }

  getFolderStarterSignals(
    params: z.infer<typeof DaemonGetFolderStarterSignalsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_FOLDER_STARTER_SIGNALS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    return this.sendRequest(
      DaemonGetFolderStarterSignalsRequestSchema.parse(request),
      DaemonGetFolderStarterSignalsResultSchema
    );
  }

  checkoutGitBranch(
    params: z.infer<typeof DaemonCheckoutGitBranchRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CHECKOUT_GIT_BRANCH,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCheckoutGitBranchRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonCheckoutGitBranchResultSchema);
  }

  resolvePullRequestStatuses(
    params: z.infer<
      typeof DaemonResolvePullRequestStatusesRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.RESOLVE_PULL_REQUEST_STATUSES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonResolvePullRequestStatusesRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonResolvePullRequestStatusesResultSchema
    );
  }

  inspectMissionReadiness(
    params: z.infer<typeof DaemonInspectMissionReadinessRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.INSPECT_MISSION_READINESS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonInspectMissionReadinessRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonInspectMissionReadinessResultSchema
    );
  }

  acknowledgeMissionReadinessWarning(
    params: z.infer<
      typeof DaemonAcknowledgeMissionReadinessWarningRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.ACKNOWLEDGE_MISSION_READINESS_WARNING,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonAcknowledgeMissionReadinessWarningRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonAcknowledgeMissionReadinessWarningResultSchema
    );
  }

  gitPush(params: z.infer<typeof DaemonGitPushRequestSchema>['params']) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GIT_PUSH,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGitPushRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGitPushResultSchema);
  }

  gitCommit(params: z.infer<typeof DaemonGitCommitRequestSchema>['params']) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GIT_COMMIT,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGitCommitRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGitCommitResultSchema);
  }

  createPR(params: z.infer<typeof DaemonCreatePRRequestSchema>['params']) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CREATE_PR,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCreatePRRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonCreatePRResultSchema);
  }

  getSemanticDiffCache(
    params: z.infer<typeof DaemonGetSemanticDiffCacheRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_SEMANTIC_DIFF_CACHE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetSemanticDiffCacheRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGetSemanticDiffCacheResultSchema);
  }

  saveSemanticDiffCache(
    params: z.infer<typeof DaemonSaveSemanticDiffCacheRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.SAVE_SEMANTIC_DIFF_CACHE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSaveSemanticDiffCacheRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonSaveSemanticDiffCacheResultSchema);
  }

  generateSemanticDiff(
    params: z.infer<typeof DaemonGenerateSemanticDiffRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GENERATE_SEMANTIC_DIFF,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGenerateSemanticDiffRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonGenerateSemanticDiffResultSchema,
      180000
    );
  }

  /**
   * @deprecated The PR review page no longer starts walkthrough runs; CI
   * generates walkthroughs with the `pull-request-layer-manifest` skill. Kept
   * for older clients until telemetry shows no remaining callers.
   */
  startPullRequestLayerManifestGeneration(
    params: z.infer<
      typeof DaemonStartPullRequestLayerManifestGenerationRequestSchema
    >['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.START_PULL_REQUEST_LAYER_MANIFEST_GENERATION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated =
      DaemonStartPullRequestLayerManifestGenerationRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonStartPullRequestLayerManifestGenerationResultSchema,
      180_000
    );
  }

  getProxyToken() {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_PROXY_TOKEN,
      id: DaemonClient.generateRequestId(),
    });
    const validated = DaemonGetProxyTokenRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGetProxyTokenResultSchema);
  }

  getWorkspaceFileContent(params: DaemonGetWorkspaceFileContentRequestParams) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.GET_WORKSPACE_FILE_CONTENT,
      params,
    };
    const validated = DaemonGetWorkspaceFileContentRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonGetWorkspaceFileContentResultSchema
    );
  }

  writeWorkspaceFileContent(
    params: DaemonWriteWorkspaceFileContentRequestParams
  ) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.WRITE_WORKSPACE_FILE_CONTENT,
      params,
    };
    const validated =
      DaemonWriteWorkspaceFileContentRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonWriteWorkspaceFileContentResultSchema
    );
  }

  getGitDiffFileContents(params: DaemonGetGitDiffFileContentsRequestParams) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.GET_GIT_DIFF_FILE_CONTENTS,
      params,
    };
    const validated = DaemonGetGitDiffFileContentsRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonGetGitDiffFileContentsResultSchema
    );
  }

  pushCwdFileToUrl(params: DaemonPushCwdFileToUrlRequestParams) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.PUSH_CWD_FILE_TO_URL,
      params,
    };
    const validated = DaemonPushCwdFileToUrlRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonPushCwdFileToUrlResultSchema,
      FILE_TRANSFER_REQUEST_TIMEOUT
    );
  }

  pushWorkspaceFileToUrl(params: DaemonPushCwdFileToUrlRequestParams) {
    return this.pushCwdFileToUrl(params);
  }

  pullUrlToCwdFile(params: DaemonPullUrlToCwdFileRequestParams) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.PULL_URL_TO_CWD_FILE,
      params,
    };
    const validated = DaemonPullUrlToCwdFileRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonPullUrlToCwdFileResultSchema,
      FILE_TRANSFER_REQUEST_TIMEOUT
    );
  }

  pullUrlToWorkspaceFile(params: DaemonPullUrlToCwdFileRequestParams) {
    return this.pullUrlToCwdFile(params);
  }

  // Permission response (special case - sends a response, not a request)
  sendPermissionResponse(
    requestId: string,
    result: DaemonRequestPermissionResult
  ): void {
    this.engine.sendResponse(requestId, result);
  }

  // Ask-user response (special case - sends a response, not a request)
  sendAskUserResponse(requestId: string, result: DaemonAskUserResult): void {
    this.engine.sendResponse(requestId, result);
  }

  // Picker response (same shape as ask-user: a response, not a request)
  sendPickOptionsResponse(
    requestId: string,
    result: DaemonPickOptionsResult
  ): void {
    this.engine.sendResponse(requestId, result);
  }

  // A picker this client cannot answer, told apart from the user's cancel
  sendPickOptionsFailure(requestId: string, error: JsonRpcError): void {
    this.engine.sendErrorResponse(requestId, error);
  }

  // Cleanup
  destroy(): void {
    this.configurationLifetime.abort();
    this.transport.off('open', this.invalidateConfigurationControls);
    this.transport.off('close', this.invalidateConfigurationControls);
    this.engine.destroy();
  }

  getPendingCount(): number {
    return this.engine.getPendingCount();
  }

  /**
   * Protocol version the daemon stamped on its most recent response, or
   * undefined before any response (including the authenticate reply) arrived.
   */
  get peerProtocolVersion(): string | undefined {
    return this.engine.peerProtocolVersion;
  }

  private static generateRequestId(): string {
    return RequestEngine.generateRequestId();
  }

  private static buildDaemonRequest(
    options: BuildDaemonRequestOptions
  ): Record<string, unknown> {
    return RequestEngine.buildRequest(options);
  }

  private sendAckCompatibleRequest<T extends z.ZodTypeAny>({
    request,
    responseSchema,
    mapNotification,
    timeoutOverride,
    skipBeforeRequest,
  }: {
    request: DaemonClientRequest;
    responseSchema: T;
    mapNotification: (
      notification: DaemonSessionNotificationParams['notification']
    ) => z.infer<T> | undefined;
    timeoutOverride?: number;
    skipBeforeRequest?: boolean;
  }): Promise<z.infer<T>> {
    return this.engine.ackRequest({
      request,
      responseSchema,
      mapNotification,
      options: { timeoutOverride, skipBeforeRequest },
    });
  }

  private sendRequest<T extends z.ZodTypeAny>(
    request: DaemonClientRequest,
    responseSchema: T,
    timeoutOverride?: number
  ): Promise<z.infer<T>> {
    return this.engine.request(request, responseSchema, { timeoutOverride });
  }
}
