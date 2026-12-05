import { z } from 'zod';

import {
  DAEMON_DISK_RECLAIM_TIMEOUT_MS,
  DAEMON_TEST_CUSTOM_MODEL_DEFAULT_TIMEOUT_MS,
  DaemonWaitForConfigPullRequestSchema,
  DaemonWaitForConfigPullResultSchema,
  FILE_TRANSFER_URL_EXPIRY_SECONDS,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DaemonConnectionMethod,
  DaemonDroidMethod,
  DaemonManagementMethod,
  DaemonSettingsMethod,
  DaemonTerminalMethod,
  DaemonAuthenticateRequestSchema,
  DaemonAuthenticateResultSchema,
  DaemonLogoutRequestSchema,
  DaemonLogoutResultSchema,
  DaemonInitializeSessionRequestSchema,
  DaemonInitializeSessionResultSchema,
  DaemonCommandAckResultSchema,
  DaemonLoadSessionPageRequestSchema,
  DaemonLoadSessionRequestSchema,
  DaemonLoadSessionResultSchema,
  DaemonAddUserMessageRequestSchema,
  DaemonAddUserMessageResultSchema,
  type DaemonAdmitSessionEventRequestParams,
  DaemonAdmitSessionEventRequestSchema,
  DaemonAdmitSessionEventResultSchema,
  DaemonResolveQueuedUserMessageRequestSchema,
  DaemonResolveQueuedUserMessageResultSchema,
  DaemonAnswerElicitationRequestSchema,
  DaemonAnswerElicitationResultSchema,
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
  DaemonGetMessageBlocksRequestSchema,
  DaemonGetMessageBlocksResultSchema,
  DAEMON_AUTHENTICATE_PIPELINE_METHODS,
  DEFLATE_RAW_ENCODING,
  DaemonGetSessionTurnOutcomeRequestSchema,
  DaemonGetSessionTurnOutcomeResultSchema,
  DaemonUpdateSessionSettingsRequestSchema,
  DaemonChangeWorkingDirectoryRequestSchema,
  DaemonChangeWorkingDirectoryResultSchema,
  DaemonUpdateSessionSettingsResultSchema,
  DaemonGetDefaultSettingsRequestSchema,
  DaemonConfigItemsRequestSchema,
  type DaemonConfigItemsRequestParams,
  type DaemonMessageReactionRequestParams,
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
  DaemonTestCustomModelRequestSchema,
  DaemonTestCustomModelResultSchema,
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
  DaemonResolveFileLinksRequestSchema,
  DaemonResolveFileLinksResultSchema,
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
  DaemonCheckSessionCopyRequestSchema,
  DaemonCheckSessionCopyResultSchema,
  DaemonSendSessionRequestSchema,
  DaemonSendSessionResultSchema,
  DaemonImportSessionRequestSchema,
  DaemonImportSessionResultSchema,
  SESSION_CODE_SETUP_TIMEOUT_MS,
  DaemonGetContextBreakdownRequestSchema,
  DaemonGetContextBreakdownResultSchema,
  DaemonGetContextStatsRequestSchema,
  DaemonListToolsRequestSchema,
  DaemonKillBackgroundProcessRequestSchema,
  DaemonClearAttentionRequestRequestSchema,
  DaemonAddMessageReactionRequestSchema,
  DaemonRemoveMessageReactionRequestSchema,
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
  DaemonAutomationMemoryListRequestSchema,
  DaemonAutomationMemoryListResultSchema,
  DaemonAutomationMemoryReadRequestSchema,
  DaemonAutomationMemoryReadResultSchema,
  DaemonAutomationMemoryEditRequestSchema,
  DaemonAutomationMemoryEditResultSchema,
  DaemonAutomationRunOutcomeSetRequestSchema,
  DaemonAutomationRunOutcomeSetResultSchema,
  DaemonAutomationSkillsListRequestSchema,
  DaemonAutomationSkillsListResultSchema,
  DaemonAutomationFileReadRequestSchema,
  DaemonAutomationFileReadResultSchema,
  DaemonAutomationFileEditRequestSchema,
  DaemonAutomationFileEditResultSchema,
  DaemonListCronsRequestSchema,
  DaemonListCronsResultSchema,
  DaemonCreateCronRequestSchema,
  DaemonCreateCronResultSchema,
  DaemonUpdateCronRequestSchema,
  DaemonUpdateCronResultSchema,
  DaemonDeleteCronRequestSchema,
  DaemonDeleteCronResultSchema,
  type DaemonCreateSessionGoalRequestParams,
  DaemonCreateSessionGoalRequestSchema,
  DaemonCreateSessionGoalResultSchema,
  type DaemonCancelSessionGoalRequestParams,
  DaemonCancelSessionGoalRequestSchema,
  DaemonCancelSessionGoalResultSchema,
  DaemonTriggerUpdateRequestSchema,
  DaemonTriggerUpdateResultSchema,
  DaemonInstallSshKeyRequestSchema,
  DaemonInstallSshKeyResultSchema,
  DaemonDiskPressureRequestSchema,
  DaemonDiskPressureResultSchema,
  DaemonReclaimDiskRequestSchema,
  DaemonReclaimDiskResultSchema,
  DaemonReverifySharedSessionRequestSchema,
  DaemonReverifySharedSessionResultSchema,
  DaemonListListeningPortsRequestSchema,
  DaemonListListeningPortsResultSchema,
  DaemonListGitBranchesRequestSchema,
  DaemonGetFolderStarterSignalsRequestSchema,
  DaemonGetFolderStarterSignalsResultSchema,
  DaemonGetMissionAgentRosterRequestSchema,
  DaemonGetMissionAgentRosterResultSchema,
  DaemonRecordMissionAgentTitleRequestSchema,
  DaemonRecordMissionAgentTitleResultSchema,
  DaemonListSubagentSessionIdsRequestSchema,
  DaemonListSubagentSessionIdsResultSchema,
  DaemonObserveSessionRequestSchema,
  DaemonObserveSessionResultSchema,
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
  type DaemonGetTranscriptMediaRequestParams,
  DaemonGetTranscriptMediaRequestSchema,
  DaemonGetTranscriptMediaResultSchema,
  type DaemonWriteWorkspaceFileContentRequestParams,
  DaemonWriteWorkspaceFileContentRequestSchema,
  DaemonWriteWorkspaceFileContentResultSchema,
  type DaemonListSharedFolderRequestParams,
  DaemonListSharedFolderRequestSchema,
  DaemonListSharedFolderResultSchema,
  type DaemonWriteSharedFolderFileRequestParams,
  DaemonWriteSharedFolderFileRequestSchema,
  DaemonWriteSharedFolderFileResultSchema,
  type DaemonDeleteSharedFolderEntryRequestParams,
  DaemonDeleteSharedFolderEntryRequestSchema,
  DaemonDeleteSharedFolderEntryResultSchema,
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
  DaemonListToolsResultSchema,
  type DaemonInitializeSessionRequestParams,
  type DaemonListToolsResult,
  type DaemonInitializeSessionResult,
  type DaemonLoadSessionResult,
  type DaemonReportSessionPresenceNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  GetContextStatsResultSchema,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
  KillBackgroundProcessResultSchema,
  ListToolsResultWithSchemasSchema,
  MessageReactionResultSchema,
  ClearAttentionRequestResultSchema,
  RefreshConnectorToolCatalogResultSchema,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MISSION_MACHINE_SIZE_EDIT_UNSUPPORTED_MESSAGE,
  MISSION_MACHINE_SIZES_START_UNSUPPORTED_MESSAGE,
  missionMachinesEditSetsSizes,
  sessionTagsCarryMachineSizes,
  sessionTagsUpdateCarriesMachineSizes,
  sessionTagsUpdateForPeer,
  unsupportedMissionMachinesEdit,
} from '@factory/droid-sdk-core/protocol/session';
import {
  isProtocolVersionAtLeast,
  JsonRpcErrorCode,
  WebSocketCloseCode,
} from '@factory/droid-sdk-core/protocol/shared';
import { encodeLegacyStartupLoadOptions } from '@factory/droid-sdk-core/protocol/shared/schemas';

import {
  MCP_OAUTH_SKIP_CONSENT_PROMPT_PROTOCOL_VERSION,
  SEARCH_SESSIONS_CANCEL_PROTOCOL_VERSION,
  SESSION_REQUEST_TIMEOUT,
  SESSION_SEND_REQUEST_TIMEOUT,
  SUBAGENTS_INHERIT_SYSTEM_PROMPT_PROTOCOL_VERSION,
} from './constants';
import { logInfo, logWarn, OtelTracing } from './deps';
import { SpanAttribute, SpanName } from './enums';
import {
  DaemonMethodUnsupportedError,
  JsonRpcRequestError,
  MetaError,
  RequestTimeoutError,
  WorkstreamMachineSizesUnsupportedError,
} from './errors';
import { RequestEngine } from './RequestEngine';
import { SharedSessionMethodRefusalDataSchema } from './schemas';
import { ClientUiSurface, FactoryDaemonTransport } from './telemetry-values';
import { DaemonClientTransportKind } from './transports/enums';

import type { DaemonClientTransport } from './transports/types';
import type {
  AnswerAttribution,
  Attributes,
  BuildDaemonRequestOptions,
  DaemonClientConfig,
  DaemonClientRequest,
  DaemonConfigurationControls,
  DaemonUpdateSessionSettingsParams,
  DispatchAdmission,
  IDaemonClient,
  WatchedPendingRequestSnapshot,
} from './types';
import type {
  ClientRequestAttribution,
  CommandAck,
  JsonRpcError,
  JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';

const DEFAULT_REQUEST_TIMEOUT = 30000;
const COMPACTION_REQUEST_TIMEOUT = 240000;
// The daemon answers a dispatch only once the run's session is initialized,
// or, for an automation that delivers into an existing session, once that
// delivery settles. It gives a session's initialization 180s (cold worker
// starts on a busy host run 60-120s); the default timeout would give up on
// runs that then start.
const AUTOMATION_DISPATCH_REQUEST_TIMEOUT = 240000;
// A first message that asks for a pull from origin is answered only after the
// pull. This must outlast the daemon's fetch and update deadlines
// (ORIGIN_PULL_FETCH_TIMEOUT_MS, ORIGIN_PULL_UPDATE_TIMEOUT_MS) plus the grace
// for stopping each, or the client gives up on a turn the daemon then starts.
const ORIGIN_PULL_REQUEST_TIMEOUT = 120000;
// A worktree deletion is answered once its teardown finishes: the setup
// profile's cleanup script (bounded by the daemon's CLEANUP_SCRIPT_TIMEOUT_MS),
// then a wait behind the daemon's other removals (WORKTREE_REMOVAL_MAX_CONCURRENT
// at a time), then the removal itself. The daemon also holds the answer for
// the checkout's files to be deleted, but only while the request is younger
// than its WORKTREE_DELETION_ANSWER_WAIT_MS, far inside this limit. Timing out
// first reports a failure for a deletion the daemon then completes; a daemon
// that goes away still fails the request on disconnect.
const WORKTREE_CLEANUP_REQUEST_TIMEOUT = 900000;
const FILE_TRANSFER_REQUEST_TIMEOUT = FILE_TRANSFER_URL_EXPIRY_SECONDS * 1000;
// A 15 MB shared folder file can take a while to cross a slow relay link.
const SHARED_FOLDER_TRANSFER_REQUEST_TIMEOUT = 120000;
const CUSTOM_MODEL_TEST_RESPONSE_MARGIN_MS = 15000;

/** The parts of a daemon's request-validation `error.data` this client reads. */
const RequestValidationErrorDataSchema = z.object({
  issues: z.array(
    z.object({
      code: z.string(),
      path: z.array(z.union([z.string(), z.number()])),
    })
  ),
});

/**
 * A tool catalog whose entries are not read yet, so the ones this client
 * cannot read can be counted.
 */
const UnreadToolCatalogSchema = z
  .object({ tools: z.array(z.unknown()) })
  .passthrough();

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

const connectionChangeListeners = new WeakMap<
  object,
  Set<(currentConnectionId: string | null) => void>
>();

interface InternalSendOptions {
  excludeFromStallWatch?: boolean;
  signal?: AbortSignal;
}

type DaemonClientProbeRequest =
  | { kind: 'relay_status'; timeoutMs: number; signal?: AbortSignal }
  | { kind: 'list_opened_sessions'; timeoutMs: number; signal?: AbortSignal }
  | {
      kind: 'session_messages';
      sessionId: string;
      timeoutMs: number;
      signal?: AbortSignal;
    };

let getDaemonClientEngine!: (
  client: IDaemonClient
) => RequestEngine | undefined;

let dispatchDaemonClientProbe!: (
  client: IDaemonClient,
  probe: DaemonClientProbeRequest
) => Promise<unknown>;

export class DaemonClient {
  static {
    getDaemonClientEngine = (client) =>
      client instanceof DaemonClient ? client.engine : undefined;
    dispatchDaemonClientProbe = (client, probe) => {
      const internal: InternalSendOptions = {
        excludeFromStallWatch: true,
        signal: probe.signal,
      };
      switch (probe.kind) {
        case 'relay_status':
          return client instanceof DaemonClient
            ? client.sendRelayStatus({ timeout: probe.timeoutMs }, internal)
            : client.getRelayStatus({ timeout: probe.timeoutMs });
        case 'list_opened_sessions':
          return client instanceof DaemonClient
            ? client.sendListOpenedSessions(
                {},
                { timeout: probe.timeoutMs },
                internal
              )
            : client.listOpenedSessions({}, { timeout: probe.timeoutMs });
        case 'session_messages':
          return client instanceof DaemonClient
            ? client.sendSessionMessages(
                { sessionId: probe.sessionId, limit: 1, display: true },
                { timeout: probe.timeoutMs, skipBeforeRequest: true },
                internal
              )
            : client.getSessionMessages(
                { sessionId: probe.sessionId, limit: 1, display: true },
                { timeout: probe.timeoutMs, skipBeforeRequest: true }
              );
        default: {
          const exhaustive: never = probe;
          throw new MetaError('Unexpected daemon probe', { probe: exhaustive });
        }
      }
    };
  }

  private configurationLifetime = new AbortController();

  private readonly invalidateConfigurationControls = () => {
    this.configurationLifetime.abort();
    this.configurationLifetime = new AbortController();
  };

  private readonly handleTransportOpen = () => {
    this.authenticatedMachineSizes = false;
    this.invalidateConfigurationControls();
    this.notifyConnectionChange(this.getConnectionId());
  };

  private readonly handleTransportClose = () => {
    this.authenticatedMachineSizes = false;
    this.invalidateConfigurationControls();
  };

  /** The current connection's authenticate result reported machine size support. */
  private authenticatedMachineSizes = false;

  private transport: DaemonClientTransport;

  private readonly engine: RequestEngine;

  /** How long a request waits for its response unless the call overrides it. */
  private readonly requestTimeout: number;

  /** factory.* attributes describing the daemon this client talks to. */
  private readonly machineTraceAttributes: Attributes;

  // Requests outside the authenticate pipeline wait for authentication.
  private authPromise: Promise<void> | null = null;

  private readonly remoteFlow: boolean;

  private readonly foldedRequests: Array<{
    request: DaemonClientRequest;
    live: () => boolean;
    markDispatched: () => void;
    resolve: (sent: boolean) => void;
    reject: (error: unknown) => void;
  }> = [];

  /**
   * Holds ordinary requests until setup finishes. Eligible remote reads
   * instead join the authenticate pipeline.
   */
  private connectionSetup: Promise<void> | null = null;

  private releaseConnectionSetup: (() => void) | null = null;

  private connectionSetupDepth = 0;

  /** Client surface from config, used in auth metadata (not span attributes). */
  private readonly clientSurface: ClientUiSurface | undefined;

  private readonly getRequestAttribution: DaemonClientConfig['getRequestAttribution'];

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
    this.remoteFlow = config.machineType !== MachineType.Local;
    this.transport.on('open', this.handleTransportOpen);
    this.transport.on('close', this.handleTransportClose);
    this.clientSurface = config.clientSurface;
    this.getRequestAttribution = config.getRequestAttribution;
    this.machineTraceAttributes = DaemonClient.buildMachineTraceAttributes(
      config,
      this.transport
    );

    this.requestTimeout = config.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT;
    this.engine = new RequestEngine({
      transport: this.transport,
      requestTimeout: this.requestTimeout,
      machineTraceAttributes: this.machineTraceAttributes,
      getRequestAttribution: config.getRequestAttribution,
      admitRequest: config.admitRequest,
      mapResponseError: config.mapResponseError,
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
          await this.waitForConnectionSetup(request, timeoutMs);
          const authGate = this.authPromise;
          if (authGate) await authGate;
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
      attrs[SpanAttribute.FACTORY_COMPUTER_PROVIDER] = config.providerType;
    }
    return attrs;
  }

  // Connection control
  async connect(url: string): Promise<void> {
    this.invalidateConfigurationControls();
    await this.transport.connect(url);
  }

  /**
   * Dials the relay ahead of {@link connect} while the computer wakes, for
   * `connect(url)` to adopt. A no-op for transports without a relay hop.
   */
  preconnect(url: string): void {
    this.transport.preconnect?.(url);
  }

  /** Drops a {@link preconnect} dial that {@link connect} has not adopted. */
  cancelPreconnect(): void {
    this.transport.cancelPreconnect?.();
  }

  /** Updates the plaintext selection reason reported on subsequent relay dials. */
  setPlaintextTransportReason(
    reason: Parameters<
      NonNullable<DaemonClientTransport['setPlaintextTransportReason']>
    >[0]
  ): void {
    this.transport.setPlaintextTransportReason?.(reason);
  }

  /**
   * Hold requests until `setup` settles, except authentication and remote
   * reads folded into its pipeline.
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
    } catch (error) {
      for (const entry of this.foldedRequests.splice(0)) entry.reject(error);
      throw error;
    } finally {
      this.connectionSetupDepth -= 1;
      if (this.connectionSetupDepth === 0) {
        // Folded after authenticate took its pipeline: nothing else sends it.
        for (const entry of this.foldedRequests.splice(0)) entry.resolve(false);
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
    request: Pick<DaemonClientRequest, 'method' | 'id'>,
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
    this.notifyConnectionChange(null);
    this.engine.disconnect();
  }

  /**
   * Aborts the active transport connection locally so a half-open socket runs
   * the normal close path synchronously without waiting on a close handshake.
   */
  abortConnection(
    code: number = WebSocketCloseCode.ABNORMAL_CLOSURE,
    reason = ''
  ): void {
    this.invalidateConfigurationControls();
    this.notifyConnectionChange(null);
    this.engine.abort(code, reason);
  }

  getTransportKind(): DaemonClientTransportKind {
    return this.transport.getTransportKind();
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
        const {
          acceptEncodings: _acceptEncodings,
          pipeline: _pipeline,
          ...credentials
        } = params;
        const batch = this.foldedRequests.splice(0);
        this.authenticatedMachineSizes = false;
        // Promise.withResolvers needs lib es2024; droid-sdk-ext's DTS build targets es2022.
        let releaseGate!: () => void;
        const gatePromise = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        this.authPromise = gatePromise;
        try {
          const request = DaemonClient.buildDaemonRequest({
            method: DaemonConnectionMethod.AUTHENTICATE,
            id: DaemonClient.generateRequestId(),
            params: {
              ...credentials,
              ...(this.getRequestAttribution !== undefined && {
                stampsRequestAttribution: true,
              }),
              ...(this.remoteFlow
                ? { acceptEncodings: [DEFLATE_RAW_ENCODING] }
                : {}),
              ...(batch.length > 0 && {
                pipeline: batch.map((entry) => entry.request),
              }),
            },
          });
          const validated = DaemonAuthenticateRequestSchema.parse(request);
          const result = await this.sendRequest(
            validated,
            DaemonAuthenticateResultSchema,
            undefined,
            {
              onDispatch: () => {
                // Prune the validated pipeline at the auth frame's actual send.
                const live = validated.params.pipeline?.filter((_, index) => {
                  const entry = batch[index]!;
                  if (entry.live()) {
                    entry.markDispatched();
                    return true;
                  }
                  entry.resolve(false);
                  return false;
                });
                if (live?.length) validated.params.pipeline = live;
                else delete validated.params.pipeline;
              },
            }
          );
          this.authenticatedMachineSizes =
            result.supportsWorkstreamMachineSizes === true;
          for (const entry of batch) entry.resolve(result.pipelined === true);
          return result;
        } catch (error) {
          for (const entry of batch) entry.reject(error);
          throw error;
        } finally {
          // Held requests proceed either way; the daemon rejects them if unauthenticated.
          releaseGate();
          if (this.authPromise === gatePromise) this.authPromise = null;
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

  private requireMcpOAuthSkipConsentPromptSupport(
    oauthConfigs: ReadonlyArray<
      false | { skipOfflineAccessConsentPrompt?: boolean } | undefined
    >
  ): void {
    if (
      !oauthConfigs.some(
        (oauth) => oauth && oauth.skipOfflineAccessConsentPrompt === true
      ) ||
      isProtocolVersionAtLeast(
        this.peerProtocolVersion,
        MCP_OAUTH_SKIP_CONSENT_PROMPT_PROTOCOL_VERSION
      )
    ) {
      return;
    }
    throw new MetaError(
      `MCP OAuth skipOfflineAccessConsentPrompt requires daemon protocol ${MCP_OAUTH_SKIP_CONSENT_PROMPT_PROTOCOL_VERSION} or newer. Update the Droid daemon; an older daemon would still force prompt=consent.`,
      {
        minimumFactoryProtocolVersion:
          MCP_OAUTH_SKIP_CONSENT_PROMPT_PROTOCOL_VERSION,
        peerFactoryProtocolVersion: this.peerProtocolVersion,
      }
    );
  }

  private requireMcpServersOAuthSupport(
    mcpServers: DaemonInitializeSessionRequestParams['mcpServers']
  ): void {
    this.requireMcpOAuthSkipConsentPromptSupport(
      (mcpServers ?? []).map((server) =>
        'oauth' in server ? server.oauth : undefined
      )
    );
  }

  private requireSubagentsInheritSystemPromptSupport(
    enabled: boolean | undefined,
    sessionId: string | undefined
  ): void {
    if (enabled !== true || !this.transport.isConnected()) {
      return;
    }
    const kind = this.transport.getTransportKind();
    if (
      kind === DaemonClientTransportKind.Ipc ||
      kind === DaemonClientTransportKind.InProcess ||
      isProtocolVersionAtLeast(
        this.peerProtocolVersion,
        SUBAGENTS_INHERIT_SYSTEM_PROMPT_PROTOCOL_VERSION
      )
    ) {
      return;
    }
    throw new MetaError(
      `subagentsInheritSystemPrompt requires daemon protocol ${SUBAGENTS_INHERIT_SYSTEM_PROMPT_PROTOCOL_VERSION} or newer. Update the Droid daemon; an older daemon would silently ignore it.`,
      {
        sessionId,
        minimumFactoryProtocolVersion:
          SUBAGENTS_INHERIT_SYSTEM_PROMPT_PROTOCOL_VERSION,
        peerFactoryProtocolVersion: this.peerProtocolVersion,
      }
    );
  }

  // Session methods
  initializeSession(
    params: DaemonInitializeSessionRequestParams,
    options?: {
      timeout?: number;
      onResponse?: (result: DaemonInitializeSessionResult) => void;
    }
  ) {
    this.requireMcpServersOAuthSupport(params.mcpServers);
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.INITIALIZE_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonInitializeSessionRequestSchema.parse(request);
    const timeout = options?.timeout ?? SESSION_REQUEST_TIMEOUT;
    return this.sessionWriteForPeer({
      request: validated,
      timeout,
      sessionId: params.sessionId,
      prepare: () => ({
        sizesRefusal: sessionTagsCarryMachineSizes(validated.params.tags)
          ? MISSION_MACHINE_SIZES_START_UNSUPPORTED_MESSAGE
          : undefined,
        send: (sizesAdmission) =>
          this.sendRequest(
            {
              ...validated,
              // LEGACY_STARTUP_LOAD_WIRE(SBX-1785): preserve the gate for older daemon request readers.
              params: encodeLegacyStartupLoadOptions(validated.params),
            },
            DaemonInitializeSessionResultSchema,
            timeout,
            {
              ...options,
              beforeDispatch: () => {
                this.requireSubagentsInheritSystemPromptSupport(
                  validated.params.subagentsInheritSystemPrompt,
                  params.sessionId
                );
                return sizesAdmission();
              },
            }
          ),
      }),
    });
  }

  /**
   * Whether this connection's daemon applies workstream machine computer
   * sizes. A trusted IPC or in-process connection never authenticates, and
   * its daemon is this same build, so it always does.
   */
  get supportsWorkstreamMachineSizes(): boolean {
    const kind = this.transport.getTransportKind();
    return (
      kind === DaemonClientTransportKind.Ipc ||
      kind === DaemonClientTransportKind.InProcess ||
      this.authenticatedMachineSizes
    );
  }

  /**
   * Sends a session write once the connection's setup and authentication
   * have finished, so `prepare` builds the frame for the authenticated peer:
   * its protocol version decides how tags go on the wire, and its
   * authenticate result says whether it applies computer sizes. A frame that
   * carries sizes (`sizesRefusal` set) is refused with
   * {@link WorkstreamMachineSizesUnsupportedError} when the daemon does not:
   * an older daemon would acknowledge the write and drop the sizes. `send`
   * passes `sizesAdmission` as the request's `beforeDispatch`, so the check
   * runs again after any pre-send wait, against the connection the frame
   * actually goes out on.
   */
  private sessionWriteForPeer<T>({
    request,
    timeout,
    sessionId,
    prepare,
  }: {
    request: Pick<DaemonClientRequest, 'method' | 'id'>;
    timeout: number;
    sessionId: string | undefined;
    prepare: () => {
      sizesRefusal: string | undefined;
      send: (sizesAdmission: () => boolean) => Promise<T>;
    };
  }): Promise<T> {
    const admit = async () => {
      const { sizesRefusal, send } = prepare();
      // A closed transport fails in the request engine as not connected;
      // refusing it here would blame the daemon's version for a dropped
      // connection. The engine asks again once connected, before sending.
      const sizesAdmission = () => {
        if (
          sizesRefusal !== undefined &&
          this.transport.isConnected() &&
          !this.supportsWorkstreamMachineSizes
        ) {
          throw new WorkstreamMachineSizesUnsupportedError(sizesRefusal, {
            sessionId,
          });
        }
        return true;
      };
      return await send(sizesAdmission);
    };
    if (!this.connectionSetup && !this.authPromise) return admit();
    return (async () => {
      await this.waitForConnectionSetup(request, timeout);
      const authGate = this.authPromise;
      if (authGate) await authGate;
      return await admit();
    })();
  }

  loadSession(
    params: z.infer<typeof DaemonLoadSessionRequestSchema>['params'],
    options?: DispatchAdmission & {
      onResponse?: (result: DaemonLoadSessionResult) => void;
    }
  ) {
    this.requireMcpServersOAuthSupport(params.mcpServers);
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LOAD_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    return this.sendRequest(
      DaemonLoadSessionRequestSchema.parse(request),
      DaemonLoadSessionResultSchema,
      SESSION_REQUEST_TIMEOUT,
      options
    );
  }

  /**
   * Asks for a load whose result arrives first, as `daemon.session_page`
   * naming `requestId`, and resolves once the daemon has acknowledged the
   * load. A daemon from before the method refuses it as an unknown method,
   * as one its authenticate pipeline does not list, or as one a shared
   * session connection may not call. The last two are `INVALID_REQUEST`, so
   * that code too rejects with {@link DaemonMethodUnsupportedError}, except
   * for a shared-session viewer refusal (which only a daemon that knows the
   * method sends), and the caller's `loadSession` gives the answer that
   * stands.
   */
  async loadSessionPage(
    params: z.infer<typeof DaemonLoadSessionPageRequestSchema>['params'],
    { requestId, ...admission }: DispatchAdmission & { requestId: string }
  ): Promise<void> {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LOAD_SESSION_PAGE,
      id: requestId,
      params,
    } satisfies Pick<
      z.input<typeof DaemonLoadSessionPageRequestSchema>,
      'method' | 'id' | 'params'
    >);
    try {
      await this.sendRequest(
        DaemonLoadSessionPageRequestSchema.parse(request),
        DaemonCommandAckResultSchema,
        SESSION_REQUEST_TIMEOUT,
        admission
      );
    } catch (error) {
      throw DaemonClient.isUnsupportedMethodFailure(error) ||
        (error instanceof JsonRpcRequestError &&
          error.error.code === JsonRpcErrorCode.INVALID_REQUEST &&
          !error.isSharedSessionViewerRefusal &&
          !error.isSharedSessionViewerSessionNotRunning)
        ? new DaemonMethodUnsupportedError(
            DaemonDroidMethod.LOAD_SESSION_PAGE,
            { cause: error }
          )
        : error;
    }
  }

  addUserMessage(
    params: z.infer<typeof DaemonAddUserMessageRequestSchema>['params'],
    requestId?: string,
    options?: DispatchAdmission & {
      timeout?: number;
      onDispatch?: () => void;
      onResponse?: () => void;
    }
  ) {
    return this.sendAddUserMessageRequest(params, requestId, options);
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
    options?: DispatchAdmission & {
      skipBeforeRequest?: boolean;
      timeout?: number;
      onDispatch?: () => void;
      onResponse?: () => void;
    }
  ) {
    const id = requestId ?? DaemonClient.generateRequestId();
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.ADD_USER_MESSAGE,
      id,
      params: { ...params, messageId: params.messageId ?? id },
    });
    const validated = DaemonAddUserMessageRequestSchema.parse(request);
    const timeoutOverride =
      params.pullFromOrigin === true
        ? ORIGIN_PULL_REQUEST_TIMEOUT
        : options?.timeout;
    return this.sendAckCompatibleRequest({
      request: validated,
      responseSchema: DaemonAddUserMessageResultSchema,
      mapNotification: (notification) =>
        notification.type === SessionNotificationType.CREATE_MESSAGE
          ? {}
          : undefined,
      beforeDispatch: options?.beforeDispatch,
      onDispatch: options?.onDispatch,
      skipBeforeRequest: options?.skipBeforeRequest,
      onResponse: options?.onResponse,
      ...(timeoutOverride !== undefined && { timeoutOverride }),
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

  /**
   * Answers a pending permission or ask-user request and learns whether the
   * answer settled it. For a client that does not listen to the session; a
   * listener answers with {@link sendPermissionResponse} or
   * {@link sendAskUserResponse}. A daemon that predates the method fails with
   * `DaemonMethodUnsupportedError`.
   */
  async answerElicitation(
    params: z.infer<typeof DaemonAnswerElicitationRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.ANSWER_ELICITATION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAnswerElicitationRequestSchema.parse(request);
    try {
      return await this.sendRequest(
        validated,
        DaemonAnswerElicitationResultSchema
      );
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonDroidMethod.ANSWER_ELICITATION,
        error
      );
    }
  }

  interruptSession(
    params: z.infer<typeof DaemonInterruptSessionRequestSchema>['params'],
    options?: DispatchAdmission
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.INTERRUPT_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonInterruptSessionRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonInterruptSessionResultSchema,
      undefined,
      options
    );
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

  /**
   * A daemon that predates shared-session member side chats refuses this on
   * a member connection, raised as {@link DaemonMethodUnsupportedError}.
   */
  listOpenedSessions(
    params?: z.infer<typeof DaemonListOpenedSessionsRequestSchema>['params'],
    options?: { timeout?: number }
  ) {
    return this.sendListOpenedSessions(params, options);
  }

  private async sendListOpenedSessions(
    params?: z.infer<typeof DaemonListOpenedSessionsRequestSchema>['params'],
    options?: { timeout?: number },
    internal?: InternalSendOptions
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_OPENED_SESSIONS,
      id: DaemonClient.generateRequestId(),
      params: params ?? {},
    });
    const validated = DaemonListOpenedSessionsRequestSchema.parse(request);
    try {
      return await this.sendRequest(
        validated,
        DaemonListOpenedSessionsResultSchema,
        options?.timeout,
        internal
      );
    } catch (error) {
      // Only the member refusal maps: owners keep the raw JSON-RPC error.
      throw DaemonClient.isSharedSessionRefusal(
        DaemonDroidMethod.LIST_OPENED_SESSIONS,
        error
      )
        ? new DaemonMethodUnsupportedError(
            DaemonDroidMethod.LIST_OPENED_SESSIONS,
            { cause: error }
          )
        : error;
    }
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
    return this.sendSessionMessages(params, options);
  }

  private sendSessionMessages(
    params: z.infer<typeof DaemonGetSessionMessagesRequestSchema>['params'],
    options?: { skipBeforeRequest?: boolean; timeout?: number },
    internal?: InternalSendOptions
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_SESSION_MESSAGES,
      id: DaemonClient.generateRequestId(),
      params,
    });
    return this.sendRequest(
      DaemonGetSessionMessagesRequestSchema.parse(request),
      DaemonGetSessionMessagesResultSchema,
      options?.timeout,
      {
        skipBeforeRequest: options?.skipBeforeRequest,
        // A folded request never reaches the pre-send hook, which loads the
        // session for this read unless the caller skips it.
        foldable: options?.skipBeforeRequest === true,
        ...internal,
      }
    );
  }

  getMessageBlocks(
    params: z.infer<typeof DaemonGetMessageBlocksRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_MESSAGE_BLOCKS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    return this.sendRequest(
      DaemonGetMessageBlocksRequestSchema.parse(request),
      DaemonGetMessageBlocksResultSchema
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
   *
   * Pass `method` when the daemon forwards the session droid's answer for
   * it: a droid that lacks its side of the method answers `METHOD_NOT_FOUND`
   * too, naming `droid.<name>`. Then only a `METHOD_NOT_FOUND` whose message
   * names `method`, the daemon's own `Method not found: <method>`, counts. An
   * `INVALID_PARAMS` answer names no method, so it does not.
   */
  static isUnsupportedMethodFailure(
    error: unknown,
    options?: { method: DaemonDroidMethod }
  ): boolean {
    if (!(error instanceof JsonRpcRequestError)) return false;
    if (options !== undefined) {
      return (
        error.error.code === JsonRpcErrorCode.METHOD_NOT_FOUND &&
        error.error.message.includes(options.method)
      );
    }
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

  /**
   * Why the connected daemon cannot apply this unsized machine edit, if it
   * cannot: an older daemon drops the field and acknowledges the update. A
   * sized edit is admitted by {@link sessionWriteForPeer} instead.
   */
  private unsupportedMissionMachinesEdit({
    missionMachines,
  }: DaemonUpdateSessionSettingsParams): string | undefined {
    return missionMachines === undefined ||
      missionMachinesEditSetsSizes(missionMachines)
      ? undefined
      : unsupportedMissionMachinesEdit(
          missionMachines,
          this.peerProtocolVersion
        );
  }

  private static sessionSettingsSizesRefusal(
    frame: ReturnType<
      typeof sessionTagsUpdateForPeer<DaemonUpdateSessionSettingsParams>
    >
  ): string | undefined {
    return (frame.missionMachines !== undefined &&
      missionMachinesEditSetsSizes(frame.missionMachines)) ||
      sessionTagsUpdateCarriesMachineSizes(frame)
      ? MISSION_MACHINE_SIZE_EDIT_UNSUPPORTED_MESSAGE
      : undefined;
  }

  updateSessionSettings(
    params: DaemonUpdateSessionSettingsParams,
    requestId: string = DaemonClient.generateRequestId(),
    options: { onResponse?: () => void; onError?: () => void } = {}
  ) {
    logInfo('[Daemon] updateSessionSettings called', {
      sessionId: params.sessionId,
      ...(params.missionMachines === undefined
        ? { hasInteractionMode: params.interactionMode !== undefined }
        : { reason: 'mission_machine_edit' }),
    });
    return this.sessionWriteForPeer({
      request: {
        method: DaemonDroidMethod.UPDATE_SESSION_SETTINGS,
        id: requestId,
      },
      timeout: this.requestTimeout,
      sessionId: params.sessionId,
      prepare: () => {
        const unsupported = this.unsupportedMissionMachinesEdit(params);
        if (unsupported !== undefined) {
          throw new MetaError(unsupported, {
            sessionId: params.sessionId,
            reason: 'mission_machine_edit_unsupported',
          });
        }
        const frame = sessionTagsUpdateForPeer(
          params,
          this.peerProtocolVersion
        );
        const validated = DaemonUpdateSessionSettingsRequestSchema.parse(
          DaemonClient.buildDaemonRequest({
            method: DaemonDroidMethod.UPDATE_SESSION_SETTINGS,
            id: requestId,
            params: frame,
          })
        );
        return {
          sizesRefusal: DaemonClient.sessionSettingsSizesRefusal(frame),
          send: (sizesAdmission) =>
            this.sendAckCompatibleRequest({
              request: validated,
              responseSchema: DaemonUpdateSessionSettingsResultSchema,
              beforeDispatch: sizesAdmission,
              // A command ACK is only a receipt; its tagged settings notification
              // applies the change. A full response has no such notification to wait for.
              onResponse: (result) => {
                if (!RequestEngine.isCommandAckResult(result))
                  options?.onResponse?.();
              },
              onError: options?.onError,
              mapNotification: (notification) =>
                notification.type === SessionNotificationType.SETTINGS_UPDATED
                  ? {}
                  : undefined,
            }),
        };
      },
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

  /** Await startup configuration independently of the session initialization request. */
  waitForConfigPull(timeoutMs: number, signal?: AbortSignal) {
    const request = DaemonWaitForConfigPullRequestSchema.parse(
      DaemonClient.buildDaemonRequest({
        method: DaemonSettingsMethod.WAIT_FOR_CONFIG_PULL,
        id: DaemonClient.generateRequestId(),
        params: { timeoutMs },
      })
    );
    return this.engine.request(request, DaemonWaitForConfigPullResultSchema, {
      signal,
      timeoutOverride: timeoutMs + 5_000,
      timeoutCoversPreSend: true,
    });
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

  /**
   * Sends one minimal request for a stored custom model through the daemon's
   * session LLM client. A provider failure resolves with `ok: false` and a
   * reason; a rejection means the entry could not be tested at all (missing,
   * changed since `expectedRevision`, or invalid).
   *
   * A daemon that predates the method raises
   * {@link DaemonMethodUnsupportedError}: the model was not tested, which is
   * not a failed test.
   */
  async testCustomModel(
    params: z.infer<typeof DaemonTestCustomModelRequestSchema>['params']
  ): Promise<z.infer<typeof DaemonTestCustomModelResultSchema>> {
    const validated = DaemonTestCustomModelRequestSchema.parse(
      DaemonClient.buildDaemonRequest({
        method: DaemonSettingsMethod.TEST_CUSTOM_MODEL,
        id: DaemonClient.generateRequestId(),
        params,
      })
    );
    try {
      return await this.sendRequest(
        validated,
        DaemonTestCustomModelResultSchema,
        // The daemon bounds the provider request itself; the margin leaves
        // room for settings reads and the round trip so its answer arrives first.
        (params.timeoutMs ?? DAEMON_TEST_CUSTOM_MODEL_DEFAULT_TIMEOUT_MS) +
          CUSTOM_MODEL_TEST_RESPONSE_MARGIN_MS
      );
    } catch (error) {
      if (DaemonClient.isUnsupportedMethodFailure(error)) {
        throw new DaemonMethodUnsupportedError(
          DaemonSettingsMethod.TEST_CUSTOM_MODEL,
          { cause: error }
        );
      }
      throw error;
    }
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

  getDiskPressure() {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonManagementMethod.DISK_PRESSURE,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonDiskPressureRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonDiskPressureResultSchema);
  }

  /**
   * Ask only a daemon whose connection status has `supportsListeningPorts`:
   * any other rejects the unknown method and counts the request as someone
   * using its computer.
   */
  async listListeningPorts(): Promise<
    z.infer<typeof DaemonListListeningPortsResultSchema>
  > {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonManagementMethod.LIST_LISTENING_PORTS,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonListListeningPortsRequestSchema.parse(request);
    return await this.sendRequest(
      validated,
      DaemonListListeningPortsResultSchema
    );
  }

  reclaimDisk() {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonManagementMethod.RECLAIM_DISK,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonReclaimDiskRequestSchema.parse(request);
    // Answered once the pass ends, so the wait is the pass's own bound; a
    // daemon that goes away still fails the request on disconnect.
    return this.sendRequest(
      validated,
      DaemonReclaimDiskResultSchema,
      DAEMON_DISK_RECLAIM_TIMEOUT_MS
    );
  }

  /**
   * Asks the daemon to re-verify a shared session's member connections now,
   * so a role change or removal applies without waiting for the daemon's own
   * periodic check. The daemon answers only its owner. One that predates the
   * method raises {@link DaemonMethodUnsupportedError} and applies the change
   * on its next periodic check.
   */
  async reverifySharedSession(
    sessionId: string
  ): Promise<z.infer<typeof DaemonReverifySharedSessionResultSchema>> {
    const validated = DaemonReverifySharedSessionRequestSchema.parse(
      DaemonClient.buildDaemonRequest({
        method: DaemonManagementMethod.REVERIFY_SHARED_SESSION,
        id: DaemonClient.generateRequestId(),
        params: { sessionId },
      })
    );
    try {
      return await this.sendRequest(
        validated,
        DaemonReverifySharedSessionResultSchema
      );
    } catch (error) {
      if (DaemonClient.isUnsupportedMethodFailure(error)) {
        throw new DaemonMethodUnsupportedError(
          DaemonManagementMethod.REVERIFY_SHARED_SESSION,
          { cause: error }
        );
      }
      throw error;
    }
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
    return this.sendRelayStatus(options);
  }

  private sendRelayStatus(
    options?: { timeout?: number },
    internal?: InternalSendOptions
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonRelayMethod.GET_STATUS,
      id: DaemonClient.generateRequestId(),
      params: {},
    });
    const validated = DaemonRelayGetStatusRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonRelayGetStatusResultSchema,
      options?.timeout,
      internal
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

  /**
   * A daemon that predates shared-session member terminals raises
   * {@link DaemonMethodUnsupportedError} on a member connection.
   */
  async listTerminals(
    params: z.infer<typeof DaemonListTerminalsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonTerminalMethod.LIST,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListTerminalsRequestSchema.parse(request);
    try {
      return await this.sendRequest(validated, ListTerminalsResultSchema);
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonTerminalMethod.LIST,
        error
      );
    }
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
   * Decide which entry each chat file link opens. A peer that predates the
   * method raises {@link DaemonMethodUnsupportedError}.
   */
  async resolveFileLinks(
    params: z.infer<typeof DaemonResolveFileLinksRequestSchema>['params']
  ): Promise<z.infer<typeof DaemonResolveFileLinksResultSchema>> {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.RESOLVE_FILE_LINKS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonResolveFileLinksRequestSchema.parse(request);
    try {
      return await this.sendRequest(
        validated,
        DaemonResolveFileLinksResultSchema
      );
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonDroidMethod.RESOLVE_FILE_LINKS,
        error
      );
    }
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
      logWarn('[Daemon] Could not cancel session search', {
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
    this.requireMcpOAuthSkipConsentPromptSupport([params.oauth]);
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
    params: z.infer<typeof DaemonArchiveSessionRequestSchema>['params'],
    options?: DispatchAdmission
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.ARCHIVE_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonArchiveSessionRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonArchiveSessionResultSchema,
      undefined,
      options
    );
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

  /**
   * A daemon that predates shared-session plugin listing raises
   * {@link DaemonMethodUnsupportedError} on a member connection.
   */
  async listInstalledPlugins(
    params: z.infer<typeof DaemonListInstalledPluginsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_INSTALLED_PLUGINS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListInstalledPluginsRequestSchema.parse(request);
    try {
      return await this.sendRequest(
        validated,
        DaemonListInstalledPluginsResultSchema
      );
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonDroidMethod.LIST_INSTALLED_PLUGINS,
        error
      );
    }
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
    params: z.infer<typeof DaemonExecuteRewindRequestSchema>['params'],
    options?: { timeout?: number }
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.EXECUTE_REWIND,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonExecuteRewindRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonExecuteRewindResultSchema,
      options?.timeout
    );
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

  /**
   * A daemon that predates daemon-to-daemon session transfer raises
   * {@link DaemonMethodUnsupportedError}. A check reads the session's
   * repository, which runs several git commands.
   */
  async checkSessionCopy(
    params: z.infer<typeof DaemonCheckSessionCopyRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CHECK_SESSION_COPY,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonCheckSessionCopyRequestSchema.parse(request);
    try {
      return await this.sendRequest(
        validated,
        DaemonCheckSessionCopyResultSchema,
        SESSION_SEND_REQUEST_TIMEOUT
      );
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonDroidMethod.CHECK_SESSION_COPY,
        error
      );
    }
  }

  /**
   * See {@link checkSessionCopy} for a daemon that predates it. A copy
   * snapshots the session's repository first, which runs several git
   * commands.
   */
  async sendSession(
    params: z.infer<typeof DaemonSendSessionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.SEND_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonSendSessionRequestSchema.parse(request);
    try {
      return await this.sendRequest(
        validated,
        DaemonSendSessionResultSchema,
        SESSION_SEND_REQUEST_TIMEOUT
      );
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonDroidMethod.SEND_SESSION,
        error
      );
    }
  }

  /**
   * See {@link sendSession} for a daemon that predates it. The last piece
   * answers once the session has started, which can include putting its code
   * in a new worktree.
   */
  async importSession(
    params: z.infer<typeof DaemonImportSessionRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.IMPORT_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonImportSessionRequestSchema.parse(request);
    try {
      return await this.sendRequest(
        validated,
        DaemonImportSessionResultSchema,
        SESSION_REQUEST_TIMEOUT + SESSION_CODE_SETUP_TIMEOUT_MS
      );
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonDroidMethod.IMPORT_SESSION,
        error
      );
    }
  }

  /**
   * Asks what a session the daemon hosts holds under an event id the caller
   * keeps across every call and, with `handOver`, hands the event to the
   * session's worker when its transcript holds nothing under the id. `taken`
   * and `unrecorded` are not failures: the transcript has not decided yet.
   * The caller hands the event over until a call answers `taken` and only
   * reads after that: a Stop drops an event the worker holds without spending
   * its id, and a second hand-over would bring it back. A daemon that
   * predates the method raises {@link DaemonMethodUnsupportedError}, having
   * admitted nothing.
   */
  async admitSessionEvent(
    params: DaemonAdmitSessionEventRequestParams,
    { timeoutMs }: { timeoutMs: number }
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.ADMIT_SESSION_EVENT,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAdmitSessionEventRequestSchema.parse(request);
    try {
      return await this.sendRequest(
        validated,
        DaemonAdmitSessionEventResultSchema,
        timeoutMs
      );
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonDroidMethod.ADMIT_SESSION_EVENT,
        error
      );
    }
  }

  /**
   * Over a shared-session connection, a daemon refuses a method missing from
   * its shared-session allowlist before looking it up, so a daemon from before
   * a method joined that allowlist answers with that refusal, not
   * `METHOD_NOT_FOUND`.
   */
  private static toUnsupportedMethodFailure(
    method: DaemonDroidMethod | DaemonTerminalMethod,
    error: unknown
  ): unknown {
    return DaemonClient.isSharedSessionRefusal(method, error) ||
      DaemonClient.isUnsupportedMethodFailure(error)
      ? new DaemonMethodUnsupportedError(method, { cause: error })
      : error;
  }

  private static isSharedSessionRefusal(
    method: string,
    error: unknown
  ): boolean {
    return (
      error instanceof JsonRpcRequestError &&
      error.error.code === JsonRpcErrorCode.INVALID_REQUEST &&
      SharedSessionMethodRefusalDataSchema.safeParse(error.error.data).data
        ?.method === method
    );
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

  getContextStats(
    params: z.infer<typeof DaemonGetContextStatsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_CONTEXT_STATS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonGetContextStatsRequestSchema.parse(request);
    return this.sendRequest(validated, GetContextStatsResultSchema);
  }

  async listTools(
    params: z.infer<typeof DaemonListToolsRequestSchema>['params']
  ): Promise<DaemonListToolsResult> {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_TOOLS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListToolsRequestSchema.parse(request);
    const catalog = await this.sendRequest(validated, UnreadToolCatalogSchema);
    const result = DaemonListToolsResultSchema.parse(catalog);
    const skippedCount = catalog.tools.length - result.tools.length;
    if (skippedCount > 0) {
      logWarn('[Daemon] Skipped unreadable tools', {
        sessionId: params.sessionId,
        skippedCount,
      });
    }
    if (params.includeSchemas !== true) {
      return result;
    }
    const withSchemas = ListToolsResultWithSchemasSchema.safeParse(result);
    if (!withSchemas.success) {
      throw new MetaError(
        'Daemon returned tools without the requested schemas',
        { sessionId: params.sessionId, cause: withSchemas.error }
      );
    }
    return withSchemas.data;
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

  clearAttentionRequest(
    params: z.infer<typeof DaemonClearAttentionRequestRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.CLEAR_ATTENTION_REQUEST,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonClearAttentionRequestRequestSchema.parse(request);
    return this.sendRequest(validated, ClearAttentionRequestResultSchema);
  }

  addMessageReaction(params: DaemonMessageReactionRequestParams) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.ADD_MESSAGE_REACTION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAddMessageReactionRequestSchema.parse(request);
    return this.sendRequest(validated, MessageReactionResultSchema);
  }

  removeMessageReaction(params: DaemonMessageReactionRequestParams) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.REMOVE_MESSAGE_REACTION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonRemoveMessageReactionRequestSchema.parse(request);
    return this.sendRequest(validated, MessageReactionResultSchema);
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
   * answers only once the run's session is initialized, or, for an
   * automation that delivers into an existing session, once that delivery
   * settles, so the default timeout waits out its session-init budget; a
   * caller working under a tighter deadline of its own passes `timeoutMs` to
   * give up earlier.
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

  /**
   * List the memory files and sync-limit warnings of an automation hosted
   * on this daemon. `automationId` is the cloud
   * record id stamped in the automation's `memory/state.json`, never its
   * directory slug. A directory whose listing would not fit the daemon's
   * answer is refused as `too_large`.
   */
  automationMemoryList(
    params: z.infer<typeof DaemonAutomationMemoryListRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.AUTOMATION_MEMORY_LIST,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAutomationMemoryListRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonAutomationMemoryListResultSchema);
  }

  /**
   * Read one memory file of a hosted automation by its path under `memory/`,
   * whole: a file that would not fit the daemon's answer is refused as
   * `too_large`; no `file` when none exists at the path. Same
   * `automationId` rule as {@link automationMemoryList}.
   */
  automationMemoryRead(
    params: z.infer<typeof DaemonAutomationMemoryReadRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.AUTOMATION_MEMORY_READ,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAutomationMemoryReadRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonAutomationMemoryReadResultSchema);
  }

  /**
   * Apply one edit to a memory file of a hosted automation through the
   * daemon's locked disk store, under the store's rules (a whole-file write
   * lands only on the sha256 it names). The caller owns version gating and
   * the uncertain cases: a rejected request, a lost connection, or an answer
   * the result schema cannot read leaves it unknown whether the edit landed.
   */
  automationMemoryEdit(
    params: z.infer<typeof DaemonAutomationMemoryEditRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.AUTOMATION_MEMORY_EDIT,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAutomationMemoryEditRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonAutomationMemoryEditResultSchema);
  }

  /**
   * Set or clear a user's outcome override on one record of a hosted
   * automation's `memory/runs.json`. The rewritten record is not returned;
   * the caller keeps its own record of the run. As with
   * {@link automationMemoryEdit}, a lost connection or an unreadable answer
   * leaves it unknown whether the file was rewritten.
   */
  automationRunOutcomeSet(
    params: z.infer<typeof DaemonAutomationRunOutcomeSetRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.AUTOMATION_RUN_OUTCOME_SET,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAutomationRunOutcomeSetRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonAutomationRunOutcomeSetResultSchema
    );
  }

  /**
   * List the skills of an automation hosted on this daemon, each text file
   * with its sha256 and the skill with its own (the base a move or delete
   * names), with the sync warnings; a tree whose listing would not fit the
   * answer is refused as `too_large`. Same `automationId` rule as
   * {@link automationMemoryList}. A daemon that predates the method answers
   * METHOD_NOT_FOUND, which the caller reads as a daemon to update.
   */
  automationSkillsList(
    params: z.infer<typeof DaemonAutomationSkillsListRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.AUTOMATION_SKILLS_LIST,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAutomationSkillsListRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonAutomationSkillsListResultSchema);
  }

  /**
   * Read one file of a hosted automation by automation-relative path
   * (`skills/triage/SKILL.md`, `memory/notes.md`), whole, refused as
   * {@link automationMemoryRead} refuses a file that would not fit the
   * answer; a file of a skill directory comes with that directory's digest
   * as its files stand. No `file` when none exists at the path. Which
   * section a caller may reach is the caller's rule.
   */
  automationFileRead(
    params: z.infer<typeof DaemonAutomationFileReadRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.AUTOMATION_FILE_READ,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAutomationFileReadRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonAutomationFileReadResultSchema);
  }

  /**
   * Apply one operation to an automation-relative path of a hosted
   * automation through the daemon's locked disk store (a file edit, or a
   * create, move, or delete of a skill directory whole), under the store's
   * rules: a whole-file write lands only on the sha256 it names, a move or
   * delete of a directory only on the directory digest it names. The
   * uncertain cases are the caller's, as for {@link automationMemoryEdit}.
   */
  automationFileEdit(
    params: z.infer<typeof DaemonAutomationFileEditRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.AUTOMATION_FILE_EDIT,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonAutomationFileEditRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonAutomationFileEditResultSchema);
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

  /**
   * Sets the session's goal on the daemon that hosts it. A daemon that
   * predates goals raises {@link DaemonMethodUnsupportedError}, having set
   * nothing.
   */
  async createSessionGoal(params: DaemonCreateSessionGoalRequestParams) {
    const validated = DaemonCreateSessionGoalRequestSchema.parse(
      DaemonClient.buildDaemonRequest({
        method: DaemonDroidMethod.CREATE_SESSION_GOAL,
        id: DaemonClient.generateRequestId(),
        params,
      })
    );
    try {
      return await this.sendRequest(
        validated,
        DaemonCreateSessionGoalResultSchema
      );
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonDroidMethod.CREATE_SESSION_GOAL,
        error
      );
    }
  }

  /**
   * Ends the session's goal when `goalId` names it. A daemon that predates
   * goals raises {@link DaemonMethodUnsupportedError}, having ended nothing.
   */
  async cancelSessionGoal(params: DaemonCancelSessionGoalRequestParams) {
    const validated = DaemonCancelSessionGoalRequestSchema.parse(
      DaemonClient.buildDaemonRequest({
        method: DaemonDroidMethod.CANCEL_SESSION_GOAL,
        id: DaemonClient.generateRequestId(),
        params,
      })
    );
    try {
      return await this.sendRequest(
        validated,
        DaemonCancelSessionGoalResultSchema
      );
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonDroidMethod.CANCEL_SESSION_GOAL,
        error
      );
    }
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

  async getMissionAgentRoster(
    params: z.infer<typeof DaemonGetMissionAgentRosterRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.GET_MISSION_AGENT_ROSTER,
      id: DaemonClient.generateRequestId(),
      params,
    });
    try {
      return await this.sendRequest(
        DaemonGetMissionAgentRosterRequestSchema.parse(request),
        DaemonGetMissionAgentRosterResultSchema
      );
    } catch (error) {
      throw DaemonClient.toUnsupportedMethodFailure(
        DaemonDroidMethod.GET_MISSION_AGENT_ROSTER,
        error
      );
    }
  }

  recordMissionAgentTitle(
    params: z.infer<typeof DaemonRecordMissionAgentTitleRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.RECORD_MISSION_AGENT_TITLE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    return this.sendRequest(
      DaemonRecordMissionAgentTitleRequestSchema.parse(request),
      DaemonRecordMissionAgentTitleResultSchema
    );
  }

  listSubagentSessionIds(
    params: z.infer<typeof DaemonListSubagentSessionIdsRequestSchema>['params']
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_SUBAGENT_SESSION_IDS,
      id: DaemonClient.generateRequestId(),
      params,
    });
    return this.sendRequest(
      DaemonListSubagentSessionIdsRequestSchema.parse(request),
      DaemonListSubagentSessionIdsResultSchema
    );
  }

  /**
   * `options.beforeDispatch` withdraws the request before it is sent: an
   * observation and its release belong to the connection they started on.
   */
  observeSession(
    params: z.infer<typeof DaemonObserveSessionRequestSchema>['params'],
    options?: DispatchAdmission
  ) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.OBSERVE_SESSION,
      id: DaemonClient.generateRequestId(),
      params,
    });
    return this.sendRequest(
      DaemonObserveSessionRequestSchema.parse(request),
      DaemonObserveSessionResultSchema,
      undefined,
      { beforeDispatch: options?.beforeDispatch }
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

  /**
   * `timeout` bounds the whole call, including waits for connect and auth
   * before the request is sent.
   */
  getWorkspaceFileContent(
    params: DaemonGetWorkspaceFileContentRequestParams,
    options?: { timeout?: number }
  ) {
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
    return this.engine.request(
      validated,
      DaemonGetWorkspaceFileContentResultSchema,
      {
        timeoutOverride: options?.timeout,
        timeoutCoversPreSend: options?.timeout !== undefined,
      }
    );
  }

  /**
   * An image or video an agent message in the session embeds. Refusals carry
   * a `DaemonTranscriptMediaRefusalReason` as `data.reason`.
   */
  getTranscriptMedia(params: DaemonGetTranscriptMediaRequestParams) {
    const request = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: DaemonClient.generateRequestId(),
      method: DaemonDroidMethod.GET_TRANSCRIPT_MEDIA,
      params,
    };
    const validated = DaemonGetTranscriptMediaRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonGetTranscriptMediaResultSchema);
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

  listSharedFolder(params: DaemonListSharedFolderRequestParams) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.LIST_SHARED_FOLDER,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonListSharedFolderRequestSchema.parse(request);
    return this.sendRequest(validated, DaemonListSharedFolderResultSchema);
  }

  writeSharedFolderFile(params: DaemonWriteSharedFolderFileRequestParams) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.WRITE_SHARED_FOLDER_FILE,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonWriteSharedFolderFileRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonWriteSharedFolderFileResultSchema,
      SHARED_FOLDER_TRANSFER_REQUEST_TIMEOUT
    );
  }

  deleteSharedFolderEntry(params: DaemonDeleteSharedFolderEntryRequestParams) {
    const request = DaemonClient.buildDaemonRequest({
      method: DaemonDroidMethod.DELETE_SHARED_FOLDER_ENTRY,
      id: DaemonClient.generateRequestId(),
      params,
    });
    const validated = DaemonDeleteSharedFolderEntryRequestSchema.parse(request);
    return this.sendRequest(
      validated,
      DaemonDeleteSharedFolderEntryResultSchema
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

  /**
   * Tells the daemon this client's user is typing in or viewing a session, so
   * it can tell the session's other clients. Fire and forget; a daemon that
   * predates it ignores it.
   */
  reportSessionPresence(
    params: Required<DaemonReportSessionPresenceNotificationParams>
  ): void {
    this.engine.sendSessionPresenceReport(params);
  }

  /** The caller this client's supplier names right now; what a buffered answer is stored with. */
  currentRequestAttribution(): ClientRequestAttribution | undefined {
    return this.getRequestAttribution?.();
  }

  // Answers to daemon-initiated requests send a response, not a request. An
  // `answer` carries the caller captured when the answer was buffered;
  // without one the engine captures the supplier now.
  sendPermissionResponse(
    requestId: string,
    result: DaemonRequestPermissionResult,
    answer?: AnswerAttribution
  ): void {
    this.engine.sendResponse(requestId, result, answer);
  }

  sendAskUserResponse(
    requestId: string,
    result: DaemonAskUserResult,
    answer?: AnswerAttribution
  ): void {
    this.engine.sendResponse(requestId, result, answer);
  }

  sendPickOptionsResponse(
    requestId: string,
    result: DaemonPickOptionsResult,
    answer?: AnswerAttribution
  ): void {
    this.engine.sendResponse(requestId, result, answer);
  }

  // A picker this client cannot answer, told apart from the user's cancel
  sendPickOptionsFailure(
    requestId: string,
    error: JsonRpcError,
    answer?: AnswerAttribution
  ): void {
    this.engine.sendErrorResponse(requestId, error, answer);
  }

  // Cleanup
  destroy(): void {
    this.configurationLifetime.abort();
    this.notifyConnectionChange(null);
    this.transport.off('open', this.handleTransportOpen);
    this.transport.off('close', this.invalidateConfigurationControls);
    this.engine.destroy();
  }

  private notifyConnectionChange(currentConnectionId: string | null): void {
    const listeners = connectionChangeListeners.get(this);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener(currentConnectionId);
    }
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
    ...options
  }: DispatchAdmission & {
    request: DaemonClientRequest;
    responseSchema: T;
    mapNotification: (
      notification: DaemonSessionNotificationParams['notification']
    ) => z.infer<T> | undefined;
    timeoutOverride?: number;
    skipBeforeRequest?: boolean;
    onDispatch?: () => void;
    onResponse?: (result: z.output<T> | CommandAck) => void;
    onError?: () => void;
  }): Promise<z.infer<T>> {
    return this.engine.ackRequest({
      request,
      responseSchema,
      mapNotification,
      options,
    });
  }

  private sendRequest<T extends z.ZodTypeAny>(
    request: DaemonClientRequest,
    responseSchema: T,
    timeoutOverride?: number,
    options?: DispatchAdmission &
      InternalSendOptions & {
        onDispatch?: () => void;
        onResponse?: (result: z.output<T>) => void;
        skipBeforeRequest?: boolean;
        foldable?: boolean;
      }
  ): Promise<z.infer<T>> {
    const excludeFromStallWatch = options?.excludeFromStallWatch === true;
    const signal = options?.signal;
    const fold =
      !excludeFromStallWatch &&
      this.remoteFlow &&
      options?.foldable !== false &&
      DAEMON_AUTHENTICATE_PIPELINE_METHODS.has(request.method) &&
      !this.authPromise &&
      this.connectionSetup &&
      this.foldedRequests.length < 8;
    return this.engine.request(request, responseSchema, {
      timeoutOverride,
      beforeDispatch: options?.beforeDispatch,
      onDispatch: options?.onDispatch,
      onResponse: options?.onResponse,
      skipBeforeRequest: options?.skipBeforeRequest,
      ...(excludeFromStallWatch && { excludeFromStallWatch: true }),
      ...(signal && { signal }),
      ...(fold
        ? {
            dispatch: (
              tracedRequest: DaemonClientRequest,
              live,
              markDispatched
            ) =>
              new Promise<boolean>((resolve, reject) => {
                this.foldedRequests.push({
                  request: tracedRequest,
                  live,
                  markDispatched,
                  resolve,
                  reject,
                });
              }),
          }
        : {}),
    });
  }
}

/**
 * Package-internal: notifies when `client` intentionally tears down a
 * connection (`disconnect` / `destroy`) or a transport `open` arrives, passing
 * the current connection ID (`null` on teardown, the opened connection's ID on
 * `open`). Lets an attempt bound to one connection ID ignore delayed `open`
 * events for itself while reacting at once to teardown or replacement.
 */
export function onDaemonClientConnectionChange(
  client: DaemonClient,
  listener: (currentConnectionId: string | null) => void
): () => void {
  let listeners = connectionChangeListeners.get(client);
  if (!listeners) {
    listeners = new Set();
    connectionChangeListeners.set(client, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      connectionChangeListeners.delete(client);
    }
  };
}

/**
 * Package-internal: returns true when `client` has at least one dispatched
 * non-probe request or active post-ACK waiter on the current connection.
 */
export function hasDaemonClientWatchedPendingRequests(
  client: IDaemonClient
): boolean {
  return getDaemonClientEngine(client)?.hasWatchedPendingRequests() ?? false;
}

/**
 * Package-internal: returns the oldest dispatched non-probe application
 * request waiting on `client`'s current connection, or undefined when idle.
 */
export function getDaemonClientStallWatchSnapshot(
  client: IDaemonClient
): WatchedPendingRequestSnapshot | undefined {
  return getDaemonClientEngine(client)?.getStallWatchSnapshot();
}

/**
 * Package-internal: subscribes to watched (non-probe) request dispatch and
 * settlement transitions on `client`.
 */
export function onDaemonClientWatchedRequestChange(
  client: IDaemonClient,
  listener: () => void
): () => void {
  return (
    getDaemonClientEngine(client)?.onWatchedRequestChange(listener) ??
    (() => {})
  );
}

/**
 * Package-internal: dispatches a liveness probe RPC on `client` with
 * stall-watch exclusion and optional cancellation `signal` passed explicitly
 * (no ambient override state). Falls back to public methods for non-`DaemonClient`
 * test implementations of {@link IDaemonClient}.
 */
export function sendDaemonClientProbe(
  client: IDaemonClient,
  probe: DaemonClientProbeRequest
): Promise<unknown> {
  return dispatchDaemonClientProbe(client, probe);
}
