/**
 * ACP agent backed by an in-process daemon.
 *
 * Each ACP session is a daemon session driven through DaemonSessionController,
 * the same SDK the TUI uses. Daemon session notifications are translated into
 * ACP `session/update` payloads by AcpSessionUpdateTranslator.
 */
import fs from 'fs';
import path from 'path';

import {
  CreateElicitationResponse,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk';
import { v4 as uuidv4 } from 'uuid';

import {
  DaemonAuthenticationMode,
  DaemonSessionController,
  DroidEvent,
  JsonRpcRequestError,
  MultiMissionStateManager,
  MultiSessionStateManager,
  type FactoryDaemonConfig,
  type PendingAskUserRequest,
  type PendingPermission,
} from '@factory/daemon-sdk';
import { SessionNotFoundError } from '@factory/daemon-sdk/session';
import { isContentModerationError } from '@factory/droid-core/llms/errors';
import {
  DaemonSpecificNotificationType,
  LOCAL_MACHINE_ID,
  MachineType,
  type DaemonSessionNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  SessionNotificationType,
  TaskInvocationStatus,
  ToolConfirmationOutcome,
  type InitializeSessionResult,
  type UpdateSessionSettingsParams,
} from '@factory/droid-sdk-core/protocol/droid';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  AutonomyMode,
  JsonRpcErrorCode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logInfo, logWarn } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';
import {
  getAuthToken,
  getAuthTokenOrThrow,
  getCustomerPremAuthSnapshot,
  loginWithDeviceCode,
  logout,
  requestDeviceAuthorization,
  type DeviceAuthorizationResponse,
} from '@factory/runtime/auth';
import {
  clearFeatureFlagDiskCache,
  fetchFeatureFlags,
  resetFeatureFlagCache,
} from '@factory/runtime/feature-flags';
import { resetCloudUserPreferencesAuthState } from '@factory/runtime/settings';
import {
  deriveAutonomyMode,
  isNewSessionOutcome,
  parseAutonomyMode,
} from '@factory/utils';
import { isRouterModel } from '@factory/utils/llm';
import { buildSubagentSessionTitle } from '@factory/utils/session';

import packageJson from '../../package.json';
import { AcpSessionUpdateTranslator } from '@/acp/protocol/sessionUpdates';
import {
  buildToolCallFields,
  extractImagesFromPrompt,
  formatPromptForExec,
} from '@/acp/protocol/translator';
import { buildAcpAvailableCommands } from '@/acp/session/availableCommands';
import {
  isValidAutonomyMode,
  isValidReasoningEffort,
} from '@/acp/session/configOptions';
import {
  CONFIG_OPTION_AUTONOMY_LEVEL,
  CONFIG_OPTION_MODEL,
  CONFIG_OPTION_REASONING_EFFORT,
} from '@/acp/session/constants';
import { convertAcpMcpServer } from '@/acp/session/convertAcpMcpServer';
import {
  readAirForkPoint,
  resolveForkCopyBoundary,
} from '@/acp/session/forkPoint';
import { buildModelState } from '@/acp/session/models';
import { isAcpAutonomyModeAllowed } from '@/acp/session/modes';
import { buildAcpSessionConfigState } from '@/acp/session/state';
import type {
  AcpSessionModelState,
  ConfigOptionsState,
} from '@/acp/session/types';
import {
  buildAskUserElicitation,
  readAskUserElicitationResult,
} from '@/acp/tools/elicitation';
import { mapOptionsToAcp } from '@/acp/tools/permissionMappers';
import { permissionResponseToOutcome } from '@/acp/tools/permissions';
import type { AcpSessionUpdate } from '@/acp/types';
import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import { customerLoginRequiredMessage } from '@/i18n/authMessages';
import { assertAuthChangesAllowed } from '@/services/auth/deployment';
import {
  buildSameProcessDaemonConnection,
  createSameProcessDaemonClient,
} from '@/services/daemon/createSameProcessDaemonClient';
import {
  configureDaemonAgentHostFactory,
  resolveDaemonAgentHostFactory,
} from '@/services/daemon/daemonAgentExecutionConfig';
import { ChildSessionNotificationKind } from '@/services/daemon/enums';
import { classifyChildSessionNotification } from '@/services/daemon/processExitNotifications';
import type { SameProcessDaemonConnection } from '@/services/daemon/types';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  getTaskInvocation,
  getTaskInvocationByChildSessionId,
} from '@/services/task-invocations/taskInvocationStore';
import type { TaskInvocationState } from '@/services/task-invocations/types';
import { computeLastCallCompactionTokens } from '@/utils/contextUsage';
import { SessionNotFoundError as TranscriptNotFoundError } from '@/utils/errors';
import { openBrowser } from '@/utils/openBrowser';
import { getForkSessionTitle } from '@/utils/sessionFork';
import { canViewTokenUsage } from '@/utils/tokenUsageVisibility';

import type {
  Agent,
  AgentContext,
  AgentRequestContext,
  ClientCapabilities,
  AuthenticateRequest,
  CancelNotification,
  CloseSessionRequest,
  CloseSessionResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  InitializeRequest,
  InitializeResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  LogoutRequest,
  LogoutResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionInfo,
  SessionModeState,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
} from '@agentclientprotocol/sdk';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

interface AcpSessionState {
  /** Legacy model state for clients that still use `session/set_model`. */
  models: AcpSessionModelState;
  modes: SessionModeState;
  configOptions: ConfigOptionsState;
}

/**
 * The ACP SDK replaced `session/set_model` with the `model` config option.
 * Older clients still send it; the SDK passes it to `extMethod`.
 */
interface SetSessionModelRequest {
  sessionId: string;
  modelId: string;
}

type DaemonNotification = DaemonSessionNotificationParams['notification'];

type DaemonSessionSettings = InitializeSessionResult['settings'];

interface AcpSessionSettings {
  modelId: string;
  /** The concrete model an Auto Model session currently sends to. */
  routedModelId?: string;
  reasoningEffort: ReasoningEffort;
  autonomyMode: AutonomyMode;
  /** The model spec mode sends to, when one is set. */
  specModeModelId?: string;
}

interface ActiveTurn {
  turnId: string;
  abort: AbortController;
  errorMessage: string | null;
  /** The model provider refused the request (a safety or policy block). */
  refused: boolean;
  complete: (reason: AgentTurnCompletionReason) => void;
}

type AcpRequestContext = Pick<
  AgentRequestContext<unknown>,
  'requestId' | 'signal'
>;

type SettingsUpdate = Pick<
  UpdateSessionSettingsParams,
  | 'modelId'
  | 'reasoningEffort'
  | 'autonomyMode'
  | 'interactionMode'
  | 'autonomyLevel'
  | 'specModeModelId'
> &
  Pick<DaemonSessionSettings, 'routedModelId'>;

/**
 * A settings notification always carries the session's current spec model,
 * so one without a spec model reports that none is set.
 */
function notifiedSettingsUpdate(settings: SettingsUpdate): SettingsUpdate {
  return { ...settings, specModeModelId: settings.specModeModelId ?? null };
}

interface AcpSession {
  sessionId: string;
  settings: AcpSessionSettings;
  /** Working directory of the daemon session, when known. */
  cwd: string | undefined;
  /** Settings requests from this agent that wait for a daemon response. */
  settingsRequestsInFlight: number;
  /** Serializes settings changes through their response snapshots. */
  settingsRequests: Promise<void>;
  /** Daemon settings notifications received while a request is in flight. */
  heldSettingsEchoes: SettingsUpdate[];
  translator: AcpSessionUpdateTranslator;
  /** Delivers session updates one at a time, in notification order. */
  updates: Promise<void>;
  turn: ActiveTurn | null;
  cancelRequested: boolean;
  /** Tokens in the context window as of the last model call, when known. */
  contextTokens: number | null;
  /** Factory credits the session has spent, including its subagents. */
  factoryCredits: number | null;
  /** The last `usage_update` sent, to skip repeats. */
  sentUsage: string | null;
  /** Session token totals as of the last usage notification. */
  usageTotals: string | null;
}

type UsageSnapshot = Pick<AcpSession, 'contextTokens' | 'factoryCredits'>;

/**
 * A Task subagent's session, which the client shows beside its parent. The
 * parent's Task tool owns the child, so the view only displays it.
 */
interface SubagentView {
  sessionId: string;
  parentSessionId: string;
  translator: AcpSessionUpdateTranslator;
  updates: Promise<void>;
}

/** What a pending session request saw before it awaited the daemon. */
interface SessionEpoch {
  daemon: number;
  closes: number;
}

const SESSION_LIST_PAGE_SIZE = 50;

// Max number of most-recent messages replayed when loading a session.
// Long-running sessions accumulate thousands of messages; the client only
// renders history, so cap the replay to a deliverable window.
const ACP_LOAD_SESSION_MESSAGE_LIMIT = 100;

const DAEMON_REQUEST_TIMEOUT_MS = 30_000;

const SUCCESSFUL_TURN_REASONS: ReadonlySet<AgentTurnCompletionReason> = new Set(
  [
    AgentTurnCompletionReason.Completed,
    AgentTurnCompletionReason.SpecHandoff,
    AgentTurnCompletionReason.PermissionRejected,
  ]
);

function toAcpSessionSettings(
  settings: Pick<
    DaemonSessionSettings,
    | 'modelId'
    | 'routedModelId'
    | 'reasoningEffort'
    | 'autonomyMode'
    | 'interactionMode'
    | 'autonomyLevel'
    | 'specModeModelId'
  >
): AcpSessionSettings {
  return {
    modelId: settings.modelId,
    ...(settings.routedModelId !== undefined && {
      routedModelId: settings.routedModelId,
    }),
    reasoningEffort: settings.reasoningEffort,
    autonomyMode:
      settings.interactionMode !== undefined &&
      settings.autonomyLevel !== undefined
        ? deriveAutonomyMode(settings.interactionMode, settings.autonomyLevel)
        : (settings.autonomyMode ?? AutonomyMode.Normal),
    ...(settings.specModeModelId !== undefined && {
      specModeModelId: settings.specModeModelId,
    }),
  };
}

function requireAllowedAutonomyMode(params: {
  modeId: string;
  errorParams: Record<string, unknown>;
  invalidMessage: string;
  policyMessage: string;
}): AutonomyMode {
  const { modeId, errorParams, invalidMessage, policyMessage } = params;
  if (!isValidAutonomyMode(modeId)) {
    throw RequestError.invalidParams(errorParams, invalidMessage);
  }
  if (!isAcpAutonomyModeAllowed(modeId)) {
    throw RequestError.invalidParams(errorParams, policyMessage);
  }
  return modeId;
}

function autonomyModeSettingsUpdate(
  autonomyMode: AutonomyMode
): UpdateSessionSettingsParams {
  const { mode, level } = parseAutonomyMode(autonomyMode);
  return { interactionMode: mode, autonomyLevel: level };
}

/** Compares paths after resolving symlinks such as macOS /var -> /private/var. */
function isSamePath(a: string, b: string): boolean {
  const canonical = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return canonical(a) === canonical(b);
}

function requireExistingCwd(cwd: string): void {
  if (!fs.existsSync(cwd)) {
    throw RequestError.invalidParams(
      { cwd },
      `Working directory does not exist: ${cwd}`
    );
  }
}

const SUBAGENT_VIEW_READ_ONLY_MESSAGE =
  'This is a subagent session, which is read-only. Its parent session runs it; send prompts and setting changes to the parent session instead.';

/** A ledger read failure leaves the subagent unlinked instead of failing. */
function readTaskLedger(
  read: () => TaskInvocationState | undefined
): TaskInvocationState | undefined {
  try {
    return read();
  } catch (error) {
    logWarn('[Daemon] ACP failed to read the Task invocation ledger', {
      cause: error,
    });
    return undefined;
  }
}

/** A remote child's transcript lives on its computer, so it is not linked. */
function findLocalSubagentSessionId(
  parentSessionId: string,
  parentToolUseId: string
): string | undefined {
  const invocation = readTaskLedger(() =>
    getTaskInvocation({ parentSessionId, parentToolUseId })
  );
  return invocation && invocation.machineId === undefined
    ? invocation.childSessionId
    : undefined;
}

function describeTaskSession(
  sessionId: string
): { title?: string; local: boolean } | undefined {
  const invocation = readTaskLedger(() =>
    getTaskInvocationByChildSessionId(sessionId)
  );
  if (!invocation) return undefined;
  const description = invocation.description?.trim() || undefined;
  return {
    // The same title the subagent's own session gets.
    title: invocation.subagentType
      ? buildSubagentSessionTitle({
          subagentType: invocation.subagentType,
          taskTitle: description,
        })
      : description,
    local: invocation.machineId === undefined,
  };
}

/**
 * Router models fall back to the global compaction limit, so an Auto Model
 * session is measured against the model it routes to, as the TUI meter does.
 */
/** The model the session's model calls go to, which sets its compaction limit. */
function compactionModelId({
  modelId,
  routedModelId,
  autonomyMode,
  specModeModelId,
}: AcpSessionSettings): string {
  const activeModelId =
    autonomyMode === AutonomyMode.Spec && specModeModelId
      ? specModeModelId
      : modelId;
  return isRouterModel(activeModelId) && routedModelId
    ? routedModelId
    : activeModelId;
}

const BACKGROUND_TASK_CARD_STATUS: Record<
  TaskInvocationStatus,
  'running' | 'completed' | 'failed'
> = {
  [TaskInvocationStatus.Pending]: 'running',
  [TaskInvocationStatus.Running]: 'running',
  [TaskInvocationStatus.Completed]: 'completed',
  [TaskInvocationStatus.Failed]: 'failed',
  [TaskInvocationStatus.Cancelled]: 'failed',
};

/** A launch the ledger does not know cannot report back, so it is done. */
function readBackgroundTaskStatus(
  parentSessionId: string,
  parentToolUseId: string
): 'running' | 'completed' | 'failed' {
  const invocation = readTaskLedger(() =>
    getTaskInvocation({ parentSessionId, parentToolUseId })
  );
  return invocation
    ? BACKGROUND_TASK_CARD_STATUS[invocation.status]
    : 'completed';
}

function toRequestError(error: unknown, sessionId?: string): unknown {
  if (error instanceof RequestError) return error;
  if (sessionId !== undefined && error instanceof SessionNotFoundError) {
    return RequestError.invalidParams(
      { sessionId },
      'Unknown session identifier'
    );
  }
  if (error instanceof JsonRpcRequestError) {
    if (
      error.error.code === JsonRpcErrorCode.INVALID_PARAMS ||
      error.error.code === JsonRpcErrorCode.INVALID_REQUEST
    ) {
      return new RequestError(
        error.error.code,
        error.error.message,
        error.error.data
      );
    }
    if (
      sessionId !== undefined &&
      error.error.code === JsonRpcErrorCode.ENTITY_NOT_FOUND
    ) {
      return RequestError.invalidParams(
        { sessionId },
        'Unknown session identifier'
      );
    }
    if (error.error.code === JsonRpcErrorCode.AUTHENTICATION_ERROR) {
      return RequestError.authRequired(undefined, error.error.message);
    }
  }
  if (error instanceof AuthenticationError) {
    return RequestError.authRequired(undefined, error.message);
  }
  return error;
}

export class AcpAgent implements Agent {
  private clientCapabilities: ClientCapabilities = {};

  private authenticationPromise?: Promise<void>;

  private readonly lifetimeAbort = new AbortController();

  private readonly sessions = new Map<string, AcpSession>();

  private readonly subagentViews = new Map<string, SubagentView>();

  /** Epochs of the daemon loads in flight for each session. */
  private readonly loadingSessions = new Map<string, Set<SessionEpoch>>();

  private controllerPromise: Promise<DaemonSessionController> | null = null;

  /** Incremented when logout stops the daemon. */
  private daemonGeneration = 0;

  /** Per session, incremented when session/close removes it. */
  private readonly sessionCloses = new Map<string, number>();

  private daemonConnectionPromise: Promise<SameProcessDaemonConnection> | null =
    null;

  private authToken: string | null = null;

  private hasReloadedOrgSettingsForAuth = false;

  private pendingDeviceAuth: DeviceAuthorizationResponse | null = null;

  private pendingDeviceAuthTimestamp: number | null = null;

  private disposed = false;

  private readonly connection: AgentContext;

  constructor(connection: AgentContext) {
    this.connection = connection;
  }

  // ==========================================================================
  // Authentication
  // ==========================================================================

  private isPendingDeviceAuthValid(): boolean {
    if (!this.pendingDeviceAuth || !this.pendingDeviceAuthTimestamp)
      return false;

    // Buffer to avoid handing out an almost-expired code.
    const expirationSeconds = Math.max(
      0,
      this.pendingDeviceAuth.expires_in - 30
    );
    const elapsedSeconds =
      (Date.now() - this.pendingDeviceAuthTimestamp) / 1000;
    return elapsedSeconds <= expirationSeconds;
  }

  private async applyAuthenticatedToken(token: string): Promise<void> {
    const shouldReloadOrgSettings =
      this.authToken !== token || !this.hasReloadedOrgSettingsForAuth;
    this.authToken = token;

    if (!shouldReloadOrgSettings) return;

    await getSettingsService().reloadOrgSettings();
    resetFeatureFlagCache();
    await fetchFeatureFlags().catch((error) => {
      logWarn(
        '[Daemon] ACP failed to refresh feature flags after authentication',
        {
          cause: error,
        }
      );
    });
    this.hasReloadedOrgSettingsForAuth = true;
  }

  private async ensureAuthenticated(
    context?: AcpRequestContext
  ): Promise<void> {
    const config = getRuntimeAuthConfig();
    if (
      config.deployment?.kind === 'customer-prem' &&
      !config.airgapEnabled &&
      !config.apiKey?.trim()
    ) {
      const snapshot = await getCustomerPremAuthSnapshot(config);
      if (!snapshot?.activeOrganizationId) {
        throw RequestError.authRequired(
          undefined,
          customerLoginRequiredMessage()
        );
      }
      await this.applyAuthenticatedToken(snapshot.accessToken);
      return;
    }
    const token = await getAuthToken(config);
    if (token) {
      await this.applyAuthenticatedToken(token);
      return;
    }

    if (context && this.clientCapabilities.elicitation?.url) {
      this.authenticationPromise ??= this.authenticateWithElicitation(
        context
      ).finally(() => {
        this.authenticationPromise = undefined;
      });
      await this.authenticationPromise;
      return;
    }

    // Best-effort: include a device pairing code in the authRequired message.
    // Cache the device code to avoid issuing new codes on every request.
    if (!this.isPendingDeviceAuthValid()) {
      try {
        this.pendingDeviceAuth = await requestDeviceAuthorization(config);
        this.pendingDeviceAuthTimestamp = Date.now();
      } catch (error) {
        logWarn('[Daemon] ACP failed to request device authorization', {
          cause: error,
        });
        this.pendingDeviceAuth = null;
        this.pendingDeviceAuthTimestamp = null;
      }
    }

    // No need to say "Authentication Required" - the client labels this for us
    if (this.pendingDeviceAuth) {
      throw RequestError.authRequired(
        undefined,
        `\n\nYour code: ${this.pendingDeviceAuth.user_code}\n\nClick the "Login" button to authenticate, or set a FACTORY_API_KEY environment variable.`
      );
    }

    throw RequestError.authRequired(
      undefined,
      'Click the "Login" button to authenticate, or set a FACTORY_API_KEY environment variable.'
    );
  }

  private async authenticateWithElicitation(
    context: AcpRequestContext
  ): Promise<void> {
    const signal = AbortSignal.any([context.signal, this.lifetimeAbort.signal]);
    signal.throwIfAborted();
    if (!this.isPendingDeviceAuthValid()) {
      this.pendingDeviceAuth = await requestDeviceAuthorization(
        getRuntimeAuthConfig(),
        signal
      );
      this.pendingDeviceAuthTimestamp = Date.now();
    }
    const auth = this.pendingDeviceAuth;
    if (!auth) throw RequestError.authRequired();
    const elicitationId = uuidv4();
    try {
      const result = await this.connection.request(
        'elicitation/create',
        {
          mode: 'url',
          requestId: context.requestId,
          elicitationId,
          message: 'Sign in to Factory to continue this Droid thread.',
          url: auth.verification_uri_complete,
        },
        { cancellationSignal: signal }
      );
      signal.throwIfAborted();
      if (!CreateElicitationResponse.isAccept(result)) {
        throw RequestError.authRequired(
          undefined,
          'Sign-in was cancelled. Retry to sign in.'
        );
      }
      this.pendingDeviceAuth = null;
      this.pendingDeviceAuthTimestamp = null;
      // The client opens the verification URL. Do not open a second browser tab.
      for await (const _status of loginWithDeviceCode(
        getRuntimeAuthConfig(),
        auth,
        signal
      )) {
        signal.throwIfAborted();
      }
      const token = await getAuthTokenOrThrow(getRuntimeAuthConfig());
      await this.applyAuthenticatedToken(token);
    } catch (error) {
      throw toRequestError(error);
    } finally {
      await this.connection.notify('elicitation/complete', { elicitationId });
    }
  }

  async authenticate(
    params: AuthenticateRequest,
    context?: AcpRequestContext
  ): Promise<void> {
    logInfo('[Daemon] ACP authenticate called', { method: params.methodId });
    if (getRuntimeAuthConfig().deployment?.kind === 'customer-prem') {
      await this.ensureAuthenticated();
      return;
    }

    if (
      params.methodId === 'factory-api-key' ||
      params.methodId === 'api-key'
    ) {
      const token = await getAuthToken(getRuntimeAuthConfig());
      if (!token) {
        throw RequestError.internalError(
          { methodId: params.methodId },
          'API key authentication failed: No authentication available. Set FACTORY_API_KEY or login.'
        );
      }
      await this.applyAuthenticatedToken(token);
      return;
    }

    if (params.methodId === 'device-pairing') {
      const existingToken = await getAuthToken(getRuntimeAuthConfig());
      if (existingToken) {
        await this.applyAuthenticatedToken(existingToken);
        return;
      }

      if (context && this.clientCapabilities.elicitation?.url) {
        await this.ensureAuthenticated(context);
        return;
      }

      try {
        // Reuse the device code from ensureAuthenticated() so the code
        // shown to the user matches the one opened in the browser.
        const cachedAuth = this.isPendingDeviceAuthValid()
          ? (this.pendingDeviceAuth ?? undefined)
          : undefined;
        this.pendingDeviceAuth = null;
        this.pendingDeviceAuthTimestamp = null;

        const flow = loginWithDeviceCode(getRuntimeAuthConfig(), cachedAuth);
        let browserOpened = false;
        for await (const status of flow) {
          if (status.type === 'pending' && !browserOpened) {
            browserOpened = true;
            await openBrowser(status.verificationUriComplete);
          }
        }

        const token = await getAuthToken(getRuntimeAuthConfig());
        if (token) {
          await this.applyAuthenticatedToken(token);
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Authentication failed';
        throw RequestError.internalError(
          { methodId: params.methodId },
          `Device authentication failed: ${message}`
        );
      }
      return;
    }

    throw RequestError.invalidParams(
      { method: params.methodId },
      `Unknown authentication method: ${params.methodId}`
    );
  }

  /**
   * Remove the stored credentials. The daemon and its sessions run as the
   * signed-in user, so they close first, while the credentials still work.
   */
  async logout(_params: LogoutRequest): Promise<LogoutResponse> {
    const config = getRuntimeAuthConfig();
    if (config.deployment?.kind === 'customer-prem') {
      assertAuthChangesAllowed();
    }
    await this.closeDaemon();
    clearFeatureFlagDiskCache();
    getSettingsService().getManager().notifyAuthRefreshed();
    resetCloudUserPreferencesAuthState();
    await logout(config);
    this.authToken = null;
    this.hasReloadedOrgSettingsForAuth = false;
    this.pendingDeviceAuth = null;
    this.pendingDeviceAuthTimestamp = null;
    logInfo('[Daemon] ACP logged out');
    return {};
  }

  // ==========================================================================
  // In-process daemon
  // ==========================================================================

  private getDaemonConnection(): Promise<SameProcessDaemonConnection> {
    if (!this.daemonConnectionPromise) {
      // Authentication refreshes flags before daemon startup, including device
      // login. Use the TUI host resolver and retain its sandbox process fallback.
      configureDaemonAgentHostFactory(resolveDaemonAgentHostFactory());
      this.daemonConnectionPromise = buildSameProcessDaemonConnection(
        'ACP'
      ).catch((error) => {
        this.daemonConnectionPromise = null;
        throw error;
      });
    }
    return this.daemonConnectionPromise;
  }

  private ensureController(): Promise<DaemonSessionController> {
    this.controllerPromise ??= this.connectController().catch((error) => {
      this.controllerPromise = null;
      throw toRequestError(error);
    });
    return this.controllerPromise;
  }

  private async connectController(): Promise<DaemonSessionController> {
    // Building the daemon core authenticates against the API. Doing it before
    // the connection attempt keeps that work out of the connection timeout
    // and lets authentication errors reach the client as auth errors.
    await this.getDaemonConnection();
    const config: FactoryDaemonConfig = {
      machineId: LOCAL_MACHINE_ID,
      machineType: MachineType.Local,
      url: 'in-process',
      maxReconnectAttempts: 0,
      reconnectInterval: 0,
      maxReconnectDelay: 0,
      reconnectBackoffFactor: 1,
      requestTimeout: DAEMON_REQUEST_TIMEOUT_MS,
      connectionTimeoutMs: 5000,
      maxPollAttempts: 1,
      getCredential: async () => ({
        token: await getAuthTokenOrThrow(getRuntimeAuthConfig()),
      }),
      authenticationMode: DaemonAuthenticationMode.Token,
      clientType: 'cli',
      supportsTerminalRestoreOnLoad: false,
      // The ACP client owns the session lifetime; the daemon must not reap an
      // idle session that the editor still shows.
      disableInactivityTimeout: true,
      defaultMessageLimit: ACP_LOAD_SESSION_MESSAGE_LIMIT,
    };
    const { client } = createSameProcessDaemonClient({
      connect: () => this.getDaemonConnection(),
      requestTimeout: config.requestTimeout,
    });
    const controller = new DaemonSessionController({
      sessionStateManager: new MultiSessionStateManager(),
      config,
      daemonClient: client,
      missionStateManager: new MultiMissionStateManager(),
    });

    controller.on(DroidEvent.SessionNotification, (params) => {
      this.handleSessionNotification(params);
    });
    controller.on(DroidEvent.PermissionRequested, (permission) => {
      void this.handlePermissionRequested(controller, permission);
    });
    controller.on(DroidEvent.AskUserRequested, (request) => {
      void this.handleAskUserRequested(controller, request);
    });
    controller.on(
      DroidEvent.SessionSettingsUpdated,
      ({ sessionId, settings }) => {
        // A load that logout or session/close made stale must not register
        // the session again; only a current load owns the registration.
        const loads = this.loadingSessions.get(sessionId) ?? [];
        if (
          ![...loads].some((epoch) => this.isCurrentEpoch(epoch, sessionId))
        ) {
          return;
        }
        const { modelId, reasoningEffort } = settings;
        if (modelId === undefined || reasoningEffort === undefined) return;
        // The SDK emits this before it restores permission and AskUser requests.
        const cwd =
          controller
            .getSessionStateManager()
            .getSessionManager(sessionId)
            ?.getStore()
            .getCwd() ?? undefined;
        this.registerSession(
          sessionId,
          { ...settings, modelId, reasoningEffort },
          cwd
        );
      }
    );
    controller.on('disconnected', () => {
      this.failActiveTurns('The Droid daemon connection closed');
    });

    try {
      await controller.attemptInitialConnection();
    } catch (error) {
      controller.disconnect();
      throw error;
    }
    logInfo('[Daemon] ACP connected to the in-process daemon');
    return controller;
  }

  /** Close every session and stop the daemon; the next session restarts it. */
  private async closeDaemon(): Promise<void> {
    this.daemonGeneration += 1;
    const controller = await this.controllerPromise?.catch(() => null);
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.subagentViews.clear();
    if (controller) {
      await Promise.all(
        sessions.map((session) =>
          this.releaseSession(controller, session).catch((error: unknown) => {
            logWarn('[Daemon] ACP failed to close session', {
              cause: error,
              sessionId: session.sessionId,
            });
          })
        )
      );
    }
    this.controllerPromise = null;
    controller?.disconnect();
    const daemonConnection = await this.daemonConnectionPromise?.catch(
      () => null
    );
    this.daemonConnectionPromise = null;
    await daemonConnection?.shutdown();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetimeAbort.abort();
    this.failActiveTurns('The ACP agent stopped');
    const controller = await this.controllerPromise?.catch(() => null);
    controller?.disconnect();
    const daemonConnection = await this.daemonConnectionPromise?.catch(
      () => null
    );
    await daemonConnection?.shutdown();
    this.sessions.clear();
    this.subagentViews.clear();
  }

  // ==========================================================================
  // Session tracking and daemon events
  // ==========================================================================

  private registerSession(
    sessionId: string,
    settings: Parameters<typeof toAcpSessionSettings>[0],
    cwd: string | undefined
  ): AcpSession {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.settings = toAcpSessionSettings(settings);
      existing.cwd = cwd ?? existing.cwd;
      return existing;
    }
    const session: AcpSession = {
      sessionId,
      settings: toAcpSessionSettings(settings),
      cwd,
      settingsRequestsInFlight: 0,
      settingsRequests: Promise.resolve(),
      heldSettingsEchoes: [],
      translator: this.createTranslator(
        sessionId,
        () => this.sessions.get(sessionId)?.cwd
      ),
      updates: Promise.resolve(),
      turn: null,
      cancelRequested: false,
      contextTokens: null,
      factoryCredits: null,
      sentUsage: null,
      usageTotals: null,
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  private createTranslator(
    sessionId: string,
    getCwd: () => string | undefined,
    { readOnly = false }: { readOnly?: boolean } = {}
  ): AcpSessionUpdateTranslator {
    const translator: AcpSessionUpdateTranslator =
      new AcpSessionUpdateTranslator(
        async (update) => {
          // A replay or notification still queued when its session or view
          // closed, or that an older view of a reopened child started, must
          // not reach the client.
          if (!this.isOpenTranslator(sessionId, translator)) return;
          await this.sendSessionUpdate(sessionId, update);
        },
        {
          terminalOutput:
            this.clientCapabilities._meta?.terminal_output === true,
          getCwd,
          getSubagentSessionId: (toolUseId) =>
            findLocalSubagentSessionId(sessionId, toolUseId),
          getTaskSession: describeTaskSession,
          getBackgroundTaskStatus: (toolUseId) =>
            readBackgroundTaskStatus(sessionId, toolUseId),
          getTaskInvocationId: (toolUseId) =>
            readTaskLedger(() =>
              getTaskInvocation({
                parentSessionId: sessionId,
                parentToolUseId: toolUseId,
              })
            )?.taskInvocationId,
          showLiveUserText: readOnly,
        }
      );
    return translator;
  }

  private isOpenTranslator(
    sessionId: string,
    translator: AcpSessionUpdateTranslator
  ): boolean {
    return (
      this.sessions.get(sessionId)?.translator === translator ||
      this.subagentViews.get(sessionId)?.translator === translator
    );
  }

  private sessionEpoch(sessionId: string): SessionEpoch {
    return {
      daemon: this.daemonGeneration,
      closes: this.sessionCloses.get(sessionId) ?? 0,
    };
  }

  private isCurrentEpoch(epoch: SessionEpoch, sessionId: string): boolean {
    const current = this.sessionEpoch(sessionId);
    return epoch.daemon === current.daemon && epoch.closes === current.closes;
  }

  /**
   * A session request that was waiting on the daemon when logout or
   * session/close removed the session must not register it again: logout has
   * stopped the controller, and the client has already closed the session.
   * Logout and close dropped every registration from before them, so a
   * registration present now belongs to a newer request and stays.
   */
  private assertSessionEpoch(epoch: SessionEpoch, sessionId: string): void {
    if (this.isCurrentEpoch(epoch, sessionId)) return;
    throw RequestError.internalError(
      { sessionId },
      epoch.daemon === this.daemonGeneration
        ? 'The session was closed before it was ready'
        : 'Logout stopped the daemon before the session was ready'
    );
  }

  private requireSession(sessionId: string): AcpSession {
    if (this.subagentViews.has(sessionId)) {
      throw RequestError.invalidRequest(
        { sessionId },
        SUBAGENT_VIEW_READ_ONLY_MESSAGE
      );
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw RequestError.invalidParams(
        { sessionId },
        'Unknown session identifier'
      );
    }
    return session;
  }

  private sendSessionUpdate(
    sessionId: string,
    update: AcpSessionUpdate
  ): Promise<void> {
    return this.connection.notify('session/update', { sessionId, update });
  }

  private enqueueUpdate(
    session: Pick<AcpSession, 'sessionId' | 'updates'>,
    task: () => Promise<void>
  ): void {
    session.updates = session.updates.then(task).catch((error: unknown) => {
      logWarn('[Daemon] ACP failed to deliver session update', {
        cause: error,
        sessionId: session.sessionId,
      });
    });
  }

  private handleSessionNotification({
    sessionId,
    notification,
  }: DaemonSessionNotificationParams): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      const view = this.subagentViews.get(sessionId);
      if (view) {
        this.enqueueUpdate(view, () =>
          view.translator.handleNotification(notification)
        );
      }
      return;
    }

    this.enqueueUpdate(session, () =>
      session.translator.handleNotification(notification)
    );

    if (
      notification.type ===
        SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED &&
      notification.sessionId === sessionId
    ) {
      if (notification.lastCallTokenUsage) {
        session.contextTokens = computeLastCallCompactionTokens(
          notification.lastCallTokenUsage
        );
      }
      const totals =
        notification.inclusiveTokenUsage ?? notification.tokenUsage;
      session.factoryCredits = totals.factoryCredits ?? null;
      // Each model call reports its context size, then commits its spend in a
      // second notification. During a turn, hold a context-only change for
      // that commit so the client gets one update per call. Without credits
      // to report there is nothing to wait for.
      const usageTotals = JSON.stringify(totals);
      const committed = usageTotals !== session.usageTotals;
      session.usageTotals = usageTotals;
      if (
        committed ||
        !session.turn ||
        this.visibleCredits(session.factoryCredits) === undefined
      ) {
        this.enqueueUsageUpdate(session);
      }
    }

    if (notification.type === SessionNotificationType.SETTINGS_UPDATED) {
      // The daemon reports each changed field in its own notification, so a
      // mode change arrives in parts. Hold them until the request settles to
      // avoid reporting an intermediate mode.
      if (session.settingsRequestsInFlight > 0) {
        session.heldSettingsEchoes.push(
          notifiedSettingsUpdate(notification.settings)
        );
      } else {
        this.enqueueUpdate(session, () =>
          this.applySettings(
            session,
            notifiedSettingsUpdate(notification.settings)
          )
        );
      }
    }

    this.trackTurnCompletion(session, notification);
  }

  private trackTurnCompletion(
    session: AcpSession,
    notification: DaemonNotification
  ): void {
    const turn = session.turn;
    if (!turn) return;

    if (
      notification.type ===
      DaemonSpecificNotificationType.SESSION_PROCESS_EXITED
    ) {
      turn.complete(AgentTurnCompletionReason.ProcessExit);
      return;
    }
    const classification = classifyChildSessionNotification(notification);
    if (notification.type === SessionNotificationType.ERROR) {
      turn.errorMessage = notification.message;
      turn.refused = isContentModerationError(
        notification.error ?? { message: notification.message }
      );
    }
    if (classification.kind !== ChildSessionNotificationKind.Terminal) return;
    if (
      notification.type === SessionNotificationType.AGENT_TURN_COMPLETED &&
      notification.turnId &&
      notification.turnId !== turn.turnId
    ) {
      return;
    }
    turn.complete(
      classification.processExit
        ? AgentTurnCompletionReason.ProcessExit
        : (classification.reason ?? AgentTurnCompletionReason.Error)
    );
  }

  private failActiveTurns(message: string): void {
    for (const session of this.sessions.values()) {
      if (!session.turn) continue;
      session.turn.abort.abort();
      session.turn.errorMessage ??= message;
      session.turn.complete(AgentTurnCompletionReason.ProcessExit);
    }
  }

  /**
   * Report how full the context window is. The size is the compaction limit
   * of the model the session sends to, which in spec mode is the spec model,
   * the limit the session compacts against. The session's Factory credits,
   * as `/cost` shows them, go in `_meta.factory.credits` and only to users
   * who may see credits. Sessions without credits (custom and BYOK models)
   * send none. ACP `cost` stays unset: its currency must be an ISO 4217
   * code, and credits are not money.
   */
  private async sendUsageUpdate(
    session: AcpSession,
    { contextTokens, factoryCredits }: UsageSnapshot = session
  ): Promise<void> {
    // A turn that outlives session/close must not report into the closed
    // session, or into a reopened one under the same id.
    if (this.sessions.get(session.sessionId) !== session) return;
    if (contextTokens === null) return;
    const credits = this.visibleCredits(factoryCredits);
    const update: AcpSessionUpdate = {
      sessionUpdate: 'usage_update',
      used: contextTokens,
      size: getSettingsService().getCompactionTokenLimitForModel(
        compactionModelId(session.settings)
      ),
      ...(credits !== undefined && { _meta: { factory: { credits } } }),
    };
    const usage = JSON.stringify(update);
    if (usage === session.sentUsage) return;
    session.sentUsage = usage;
    await this.sendSessionUpdate(session.sessionId, update);
  }

  /**
   * Queue a usage update with the values as of now. Later notifications
   * change them before the queue reaches the update, and each model call's
   * update must carry its own context size.
   */
  private enqueueUsageUpdate(session: AcpSession): void {
    const usage: UsageSnapshot = {
      contextTokens: session.contextTokens,
      factoryCredits: session.factoryCredits,
    };
    this.enqueueUpdate(session, () => this.sendUsageUpdate(session, usage));
  }

  private visibleCredits(credits: number | null): number | undefined {
    if (credits === null || credits <= 0 || !canViewTokenUsage()) {
      return undefined;
    }
    return credits;
  }

  /**
   * Apply a settings change to the ACP view of the session and tell the
   * client about it. Settings echoed back by the daemon after a change this
   * agent already applied are a no-op.
   */
  private async applySettings(
    session: AcpSession,
    update: SettingsUpdate
  ): Promise<void> {
    const previous = session.settings;
    const current = parseAutonomyMode(previous.autonomyMode);
    // The legacy autonomyMode field cannot express spec mode, so the
    // interaction mode and autonomy level win when the update carries them.
    const autonomyMode =
      update.interactionMode !== undefined || update.autonomyLevel !== undefined
        ? deriveAutonomyMode(
            update.interactionMode ?? current.mode,
            update.autonomyLevel ?? current.level
          )
        : (update.autonomyMode ?? previous.autonomyMode);
    const modelId = update.modelId ?? previous.modelId;
    // A model change makes the previous routed pick stale until the daemon
    // reports a new one.
    const routedModelId =
      update.routedModelId ??
      (modelId === previous.modelId ? previous.routedModelId : undefined);
    // null clears the spec model; a request that leaves it out keeps it.
    const specModeModelId =
      update.specModeModelId === undefined
        ? previous.specModeModelId
        : (update.specModeModelId ?? undefined);
    const next: AcpSessionSettings = {
      modelId,
      ...(routedModelId !== undefined && { routedModelId }),
      reasoningEffort: update.reasoningEffort ?? previous.reasoningEffort,
      autonomyMode,
      ...(specModeModelId !== undefined && { specModeModelId }),
    };
    session.settings = next;

    if (next.autonomyMode !== previous.autonomyMode) {
      await this.sendSessionUpdate(session.sessionId, {
        sessionUpdate: 'current_mode_update',
        currentModeId: next.autonomyMode,
      });
    }

    if (
      next.autonomyMode !== previous.autonomyMode ||
      next.modelId !== previous.modelId ||
      next.reasoningEffort !== previous.reasoningEffort
    ) {
      // Per the ACP Session Config Options spec, the update carries the full
      // configuration, so a model change also refreshes the model-dependent
      // reasoning_effort options.
      const { configOptions } = await this.buildSessionState(session);
      await this.sendSessionUpdate(session.sessionId, {
        sessionUpdate: 'config_option_update',
        configOptions,
      });
    }

    // The context window size depends on the model.
    if (compactionModelId(next) !== compactionModelId(previous)) {
      await this.sendUsageUpdate(session);
    }
  }

  private async handlePermissionRequested(
    controller: DaemonSessionController,
    permission: PendingPermission
  ): Promise<void> {
    const acpSessionId = [
      permission.sessionId,
      ...permission.associatedSessionIds,
    ].find((id) => this.sessions.has(id));
    const session = acpSessionId ? this.sessions.get(acpSessionId) : undefined;
    if (!session) return;

    let outcome = ToolConfirmationOutcome.Cancel;
    try {
      // The tool_call card must exist before the permission prompt refers to it.
      await session.updates;
      const toolUse = permission.toolUses.at(-1)?.toolUse;
      if (toolUse) {
        const options = mapOptionsToAcp(
          permission.options.filter(
            (option) => !isNewSessionOutcome(option.value)
          ),
          permission.toolUses.length
        );
        const response = await this.connection.request(
          'session/request_permission',
          {
            sessionId: session.sessionId,
            // New-session handoff is TUI-only.
            options,
            toolCall: {
              toolCallId: toolUse.id,
              ...buildToolCallFields(toolUse.name, toolUse.input, session.cwd),
              name: toolUse.name,
              rawInput: toolUse.input,
            },
          },
          { cancellationSignal: session.turn?.abort.signal }
        );
        outcome = permissionResponseToOutcome(
          response,
          options.map((option) => option.optionId)
        );
      }
    } catch (error) {
      logWarn('[Daemon] ACP permission request failed', {
        cause: error,
        sessionId: session.sessionId,
      });
    }

    try {
      await controller.respondToPermission({
        permissionId: permission.requestId,
        selectedOption: outcome,
        sessionId: permission.sessionId,
      });
    } catch (error) {
      logWarn('[Daemon] ACP failed to respond to permission request', {
        cause: error,
        sessionId: session.sessionId,
      });
    }
  }

  private async handleAskUserRequested(
    controller: DaemonSessionController,
    request: PendingAskUserRequest
  ): Promise<void> {
    const session = this.sessions.get(request.sessionId);
    if (!session) return;
    const signal = session.turn?.abort.signal;
    let result: Parameters<
      DaemonSessionController['respondToAskUser']
    >[0]['result'] = { cancelled: true, answers: [] };
    if (this.clientCapabilities.elicitation?.form && !signal?.aborted) {
      try {
        await session.updates;
        const response = await this.connection.request(
          'elicitation/create',
          buildAskUserElicitation(request),
          { cancellationSignal: signal }
        );
        if (!signal?.aborted)
          result = readAskUserElicitationResult(request, response);
      } catch (error) {
        if (!signal?.aborted) {
          logWarn('[Daemon] ACP failed to collect AskUser answers', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
            sessionId: request.sessionId,
          });
        }
      }
    }
    try {
      await controller.respondToAskUser({
        requestId: request.requestId,
        sessionId: request.sessionId,
        result,
      });
    } catch (error) {
      logWarn('[Daemon] ACP failed to respond to AskUser request', {
        cause: error,
        sessionId: request.sessionId,
      });
    }
  }

  // ==========================================================================
  // ACP session lifecycle
  // ==========================================================================

  async initialize(request: InitializeRequest): Promise<InitializeResponse> {
    this.clientCapabilities = request.clientCapabilities ?? {};

    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: {
          list: {},
          resume: {},
          close: {},
          fork: {},
        },
        promptCapabilities: {
          image: true,
          embeddedContext: true,
        },
        mcpCapabilities: {
          http: true,
          sse: true,
        },
        auth: {
          logout: {},
        },
        // UNSTABLE: _meta extension for terminal-auth (Zed only)
        _meta: {
          'terminal-auth': true,
        },
      },
      agentInfo: {
        name: packageJson.name,
        title: 'Factory Droid',
        version: packageJson.version,
      },
      authMethods:
        getRuntimeAuthConfig().deployment?.kind === 'customer-prem'
          ? [
              {
                id: 'customer-prem',
                name: getI18n().t('common:deploymentLogin.customer'),
                description: customerLoginRequiredMessage(),
              },
            ]
          : [
              {
                id: 'device-pairing',
                name: 'Login',
                description:
                  'Authenticate with Factory using a device pairing code in your browser.',
              },
              {
                id: 'factory-api-key',
                name: 'Factory API Key',
                description:
                  'Authenticate using a Factory API key set in the FACTORY_API_KEY environment variable.',
              },
            ],
    };
  }

  async newSession(
    params: NewSessionRequest,
    context?: AcpRequestContext
  ): Promise<NewSessionResponse> {
    await this.ensureAuthenticated(context);
    const sessionId = uuidv4();
    const epoch = this.sessionEpoch(sessionId);
    const controller = await this.ensureController();

    const sessionStateManager = controller.getSessionStateManager();
    sessionStateManager.markSessionLoading(sessionId, LOCAL_MACHINE_ID);
    let result: InitializeSessionResult;
    try {
      result = await controller.initializeSession({
        token: await getAuthTokenOrThrow(getRuntimeAuthConfig()),
        machineId: LOCAL_MACHINE_ID,
        sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers?.map(convertAcpMcpServer),
        sessionOriginHint: SessionOrigin.CliAcp,
        sessionSource: undefined,
      });
    } catch (error) {
      sessionStateManager.removeSession(sessionId);
      throw toRequestError(error);
    }
    this.assertSessionEpoch(epoch, result.sessionId);

    const session = this.registerSession(
      result.sessionId,
      result.settings,
      params.cwd
    );
    logInfo('[Daemon] ACP created new session', {
      sessionId: session.sessionId,
      count: params.mcpServers?.length ?? 0,
    });

    return this.prepareSession(controller, session, async () => ({
      sessionId: session.sessionId,
      ...(await this.buildSessionState(session)),
    }));
  }

  async loadSession(
    params: LoadSessionRequest,
    context?: AcpRequestContext
  ): Promise<LoadSessionResponse> {
    logInfo('[Daemon] ACP loadSession called', { sessionId: params.sessionId });
    await this.ensureAuthenticated(context);
    if (params.cwd) requireExistingCwd(params.cwd);
    const subagent = this.findSubagentViewInvocation(params.sessionId);
    if (subagent) {
      await this.openSubagentView(subagent, { replay: true });
      return {};
    }
    const epoch = this.sessionEpoch(params.sessionId);
    const controller = await this.ensureController();

    let result: Awaited<ReturnType<DaemonSessionController['loadSession']>>;
    try {
      result = await this.loadDaemonSession(controller, epoch, {
        sessionId: params.sessionId,
        mcpServers: params.mcpServers?.map(convertAcpMcpServer),
        messageLimit: ACP_LOAD_SESSION_MESSAGE_LIMIT,
        sessionOriginHint: SessionOrigin.CliAcp,
        sessionSource: undefined,
      });
    } catch (error) {
      throw toRequestError(error, params.sessionId);
    }
    this.assertSessionEpoch(epoch, params.sessionId);

    const session = this.registerSession(
      params.sessionId,
      result.settings,
      result.cwd
    );
    const history = this.changeCwdIfNeeded(
      controller,
      session,
      params.cwd
    ).then(() => this.readSessionHistory(controller, params.sessionId));
    // The replay queues before any live notification the history read
    // overlaps, so those wait behind it and it skips the messages it sent.
    // A failed read rejects the load below instead.
    this.enqueueUpdate(session, () =>
      history.then(
        (messages) => session.translator.replay(messages),
        () => {}
      )
    );
    const replayed = session.updates;
    const releaseUpdates = this.holdUpdatesUntilResponse(session);
    try {
      const messages = await history;
      await replayed;
      this.assertSessionEpoch(epoch, params.sessionId);
      logInfo('[Daemon] ACP session loaded and replayed', {
        sessionId: params.sessionId,
        count: messages.length,
      });
    } catch (error) {
      releaseUpdates();
      throw error;
    }

    return this.prepareSession(
      controller,
      session,
      () => this.buildSessionState(session),
      releaseUpdates
    );
  }

  async resumeSession(
    params: ResumeSessionRequest,
    context?: AcpRequestContext
  ): Promise<ResumeSessionResponse> {
    await this.ensureAuthenticated(context);
    if (params.cwd) requireExistingCwd(params.cwd);
    const epoch = this.sessionEpoch(params.sessionId);
    const controller = await this.ensureController();

    const subagent = this.findSubagentViewInvocation(params.sessionId);
    if (subagent) {
      if (!this.subagentViews.has(params.sessionId)) {
        await this.openSubagentView(subagent, { replay: false });
      }
      return {};
    }

    const respond = (session: AcpSession) => {
      logInfo('[Daemon] ACP resuming session (without message replay)', {
        sessionId: params.sessionId,
      });
      return this.buildSessionState(session);
    };
    const tracked = this.sessions.get(params.sessionId);
    if (tracked && !params.mcpServers?.length) {
      const releaseUpdates = this.holdUpdatesUntilResponse(tracked);
      try {
        await this.changeCwdIfNeeded(controller, tracked, params.cwd);
        this.assertSessionEpoch(epoch, params.sessionId);
        // A resume rebuilds the client's view, so unchanged usage is sent again.
        tracked.sentUsage = null;
        this.enqueueUsageUpdate(tracked);
        return await respond(tracked);
      } finally {
        releaseUpdates();
      }
    }

    // Restore untracked sessions or reconcile MCP servers for live sessions.
    // Neither path replays history to the ACP client.
    let result: Awaited<ReturnType<DaemonSessionController['loadSession']>>;
    try {
      result = await this.loadDaemonSession(controller, epoch, {
        sessionId: params.sessionId,
        mcpServers: params.mcpServers?.map(convertAcpMcpServer),
        messageLimit: 1,
        sessionOriginHint: SessionOrigin.CliAcp,
        sessionSource: undefined,
      });
    } catch (error) {
      throw toRequestError(error, params.sessionId);
    }
    this.assertSessionEpoch(epoch, params.sessionId);
    const session = this.registerSession(
      params.sessionId,
      result.settings,
      result.cwd
    );
    const releaseUpdates = this.holdUpdatesUntilResponse(session);
    try {
      // The command list depends on the directory, so move it first.
      await this.changeCwdIfNeeded(controller, session, params.cwd);
      this.assertSessionEpoch(epoch, params.sessionId);
    } catch (error) {
      releaseUpdates();
      throw error;
    }
    return this.prepareSession(
      controller,
      session,
      () => respond(session),
      releaseUpdates
    );
  }

  /**
   * Copy a session's transcript into a new session and open it. The source
   * stays as it was. A JetBrains Air fork point keeps history only through
   * the turn that holds that message.
   */
  async unstable_forkSession(
    params: ForkSessionRequest,
    context?: AcpRequestContext
  ): Promise<ForkSessionResponse> {
    await this.ensureAuthenticated(context);
    requireExistingCwd(params.cwd);
    const controller = await this.ensureController();

    const point = readAirForkPoint(params._meta);
    let newSessionId: string;
    try {
      const boundary = resolveForkCopyBoundary(
        point
          ? await this.readSessionHistory(controller, params.sessionId)
          : [],
        point
      );
      newSessionId = await getSessionService().forkSession(
        params.sessionId,
        boundary,
        getForkSessionTitle(params.sessionId),
        params.sessionId,
        'acp-fork',
        // The ACP process serves many sessions, so the fork must not become
        // the SessionService's current session.
        { preserveCurrentSession: true, cwdOverride: params.cwd }
      );
    } catch (error) {
      if (error instanceof TranscriptNotFoundError) {
        throw RequestError.invalidParams(
          { sessionId: params.sessionId },
          'Unknown session identifier'
        );
      }
      throw toRequestError(error, params.sessionId);
    }
    logInfo('[Daemon] ACP forked session', {
      sessionId: params.sessionId,
      newSessionId,
    });

    const state = await this.resumeSession(
      {
        sessionId: newSessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers,
      },
      context
    );
    return { sessionId: newSessionId, ...state };
  }

  /**
   * Cancel the session's turn and close its daemon session. The transcript
   * stays on disk, so the client can load or resume the session afterward.
   */
  async closeSession(
    params: CloseSessionRequest
  ): Promise<CloseSessionResponse> {
    if (this.subagentViews.has(params.sessionId)) {
      // The parent's Task owns the child, so only the view closes.
      this.closeSubagentView(params.sessionId);
      return {};
    }
    const session = this.requireSession(params.sessionId);
    this.sessions.delete(params.sessionId);
    this.sessionCloses.set(
      params.sessionId,
      (this.sessionCloses.get(params.sessionId) ?? 0) + 1
    );
    this.closeSubagentViewsOf(params.sessionId);
    const epoch = this.sessionEpoch(params.sessionId);
    try {
      const controller = await this.ensureController();
      await this.releaseSession(controller, session);
    } catch (error) {
      // Keep the session closable. After logout the daemon session is gone,
      // and after a later load or close this registration is stale.
      if (
        this.isCurrentEpoch(epoch, params.sessionId) &&
        !this.sessions.has(params.sessionId)
      ) {
        this.sessions.set(params.sessionId, session);
      }
      throw error;
    }
    logInfo('[Daemon] ACP closed session', { sessionId: params.sessionId });
    return {};
  }

  /**
   * The Task invocation that launched a session, when that child may open as
   * a view: it runs on this machine and its parent is open on this
   * connection. Any other session loads as an ordinary session.
   */
  private findSubagentViewInvocation(
    sessionId: string
  ): TaskInvocationState | undefined {
    if (this.sessions.has(sessionId)) return undefined;
    const invocation = readTaskLedger(() =>
      getTaskInvocationByChildSessionId(sessionId)
    );
    if (!invocation || invocation.machineId !== undefined) return undefined;
    const parentSessionId = invocation.parentSessionId;
    return this.sessions.has(parentSessionId) ||
      this.subagentViews.has(parentSessionId)
      ? invocation
      : undefined;
  }

  /**
   * Show a Task child without a daemon load or close. A load would change a
   * running child's origin, MCP servers, and directory, or start a process
   * for a finished child, and a close would stop the parent's Task. History
   * comes from the transcript on disk. The controller already attaches to the
   * children of open sessions, so a running child's notifications reach the
   * view.
   */
  private async openSubagentView(
    invocation: TaskInvocationState,
    { replay }: { replay: boolean }
  ): Promise<void> {
    const { childSessionId: sessionId, parentSessionId, cwd } = invocation;
    const epoch = this.sessionEpoch(sessionId);
    const view: SubagentView = {
      sessionId,
      parentSessionId,
      translator: this.createTranslator(sessionId, () => cwd, {
        readOnly: true,
      }),
      updates: Promise.resolve(),
    };
    // The view registers before any await: closing its parent then closes
    // it, and live notifications queue behind the replay.
    const replayed = replay
      ? this.ensureController()
          .then((controller) => this.readSessionHistory(controller, sessionId))
          .then((messages) => view.translator.replay(messages))
      : Promise.resolve();
    view.updates = replayed.catch(() => {});
    // Replayed history precedes the response; live updates follow it.
    const releaseUpdates = this.holdUpdatesUntilResponse(view);
    this.subagentViews.set(sessionId, view);
    try {
      await replayed;
      this.assertSessionEpoch(epoch, sessionId);
      // An overlapping load of the same child replaces this view without a
      // close, so this replay was not sent and the view may be gone.
      if (this.subagentViews.get(sessionId) !== view) {
        throw RequestError.internalError(
          { sessionId },
          'A newer load replaced the session before it was ready'
        );
      }
    } catch (error) {
      if (this.subagentViews.get(sessionId) === view) {
        // Views of its own children may have opened during the read.
        this.subagentViews.delete(sessionId);
        this.closeSubagentViewsOf(sessionId);
      }
      throw toRequestError(error, sessionId);
    } finally {
      releaseUpdates();
    }
  }

  private closeSubagentView(sessionId: string): void {
    this.subagentViews.delete(sessionId);
    this.sessionCloses.set(
      sessionId,
      (this.sessionCloses.get(sessionId) ?? 0) + 1
    );
    this.closeSubagentViewsOf(sessionId);
  }

  /** A child is shown only beside its parent, so it closes with it. */
  private closeSubagentViewsOf(parentSessionId: string): void {
    for (const view of [...this.subagentViews.values()]) {
      if (view.parentSessionId === parentSessionId) {
        this.closeSubagentView(view.sessionId);
      }
    }
  }

  /**
   * Read durable history in bounded pages, including messages before
   * compaction. The daemon reads the transcript from disk without loading
   * the session; its load snapshot is only a trailing display window.
   */
  private async readSessionHistory(
    controller: DaemonSessionController,
    sessionId: string
  ): Promise<FactoryDroidMessage[]> {
    const pages: FactoryDroidMessage[][] = [];
    let cursor: string | undefined;
    while (true) {
      const page = await controller.getSessionMessages({
        sessionId,
        limit: ACP_LOAD_SESSION_MESSAGE_LIMIT,
        cursor,
      });
      pages.push(page.messages.toReversed());
      if (!page.hasMore) break;
      if (!page.nextCursor || page.nextCursor === cursor) {
        throw RequestError.internalError(
          undefined,
          'Session history cursor did not advance'
        );
      }
      cursor = page.nextCursor;
    }
    return pages.toReversed().flat();
  }

  private async releaseSession(
    controller: DaemonSessionController,
    session: AcpSession
  ): Promise<void> {
    const turn = session.turn;
    if (turn) {
      session.cancelRequested = true;
      turn.abort.abort();
      turn.complete(AgentTurnCompletionReason.Cancelled);
    }
    try {
      // The daemon deletes a session without messages on close unless told
      // otherwise, and an ACP session must stay loadable after close.
      await controller.closeSession(session.sessionId, {
        preserveEmptyDraft: true,
      });
    } catch (error) {
      throw toRequestError(error, session.sessionId);
    }
  }

  private async loadDaemonSession(
    controller: DaemonSessionController,
    epoch: SessionEpoch,
    params: Parameters<DaemonSessionController['loadSession']>[0]
  ): ReturnType<DaemonSessionController['loadSession']> {
    const { sessionId } = params;
    const wasTracked = this.sessions.has(sessionId);
    const loads = this.loadingSessions.get(sessionId) ?? new Set();
    loads.add(epoch);
    this.loadingSessions.set(sessionId, loads);
    try {
      return await controller.loadSession(params);
    } catch (error) {
      if (!wasTracked && this.isCurrentEpoch(epoch, sessionId)) {
        this.sessions.delete(sessionId);
      }
      throw error;
    } finally {
      loads.delete(epoch);
      if (loads.size === 0 && this.loadingSessions.get(sessionId) === loads) {
        this.loadingSessions.delete(sessionId);
      }
    }
  }

  /**
   * Shared session setup after create/load/resume. The client learns the
   * session id from the response, so the skill list and any other update for
   * the session wait until that response is written. Load replay is not held:
   * ACP streams history before the session/load response.
   */
  private async prepareSession<T>(
    controller: DaemonSessionController,
    session: AcpSession,
    respond: () => Promise<T>,
    releaseUpdates = this.holdUpdatesUntilResponse(session)
  ): Promise<T> {
    // A loaded session restores the usage of its last model call.
    const store = controller
      .getSessionStateManager()
      .getSessionManager(session.sessionId)
      ?.getStore();
    const totals = store?.getInclusiveTokenUsage();
    // The next model call's context-only notification repeats these totals,
    // so it must not read as a spend commit.
    if (totals) session.usageTotals = JSON.stringify(totals);
    const lastCallTokenUsage = store?.getLastCallTokenUsage();
    if (lastCallTokenUsage) {
      session.contextTokens =
        computeLastCallCompactionTokens(lastCallTokenUsage);
      session.factoryCredits = totals?.factoryCredits ?? null;
      // A reload rebuilds the client's view, so unchanged usage is sent again.
      session.sentUsage = null;
      this.enqueueUsageUpdate(session);
    }
    void this.sendAvailableCommandsUpdate(controller, session);
    try {
      return await respond();
    } finally {
      releaseUpdates();
    }
  }

  /**
   * Updates queued for the session from now on wait until the returned
   * function runs after the handler settles. Every path out of the handler
   * must run it, or the session's updates stall.
   */
  private holdUpdatesUntilResponse(target: {
    updates: Promise<void>;
  }): () => void {
    let release = () => {};
    const responded = new Promise<void>((resolve) => {
      release = resolve;
    });
    target.updates = target.updates.then(() => responded);
    // The SDK writes a handler's response in the microtasks after the
    // handler settles, so a timer callback runs after the response is queued.
    return () => {
      setTimeout(release, 0);
    };
  }

  private async sendAvailableCommandsUpdate(
    controller: DaemonSessionController,
    session: AcpSession
  ): Promise<void> {
    try {
      const { skills } = await controller.listSkills(session.sessionId);
      this.enqueueUpdate(session, () =>
        this.sendSessionUpdate(session.sessionId, {
          sessionUpdate: 'available_commands_update',
          availableCommands: buildAcpAvailableCommands(skills),
        })
      );
    } catch (error) {
      logWarn('[Daemon] ACP failed to send available commands update', {
        cause: error,
        sessionId: session.sessionId,
      });
    }
  }

  private async changeCwdIfNeeded(
    controller: DaemonSessionController,
    session: AcpSession,
    cwd: string | undefined
  ): Promise<void> {
    if (!cwd || (session.cwd && isSamePath(cwd, session.cwd))) return;
    try {
      await controller.changeWorkingDirectory({
        sessionId: session.sessionId,
        workingDirectory: cwd,
      });
    } catch (error) {
      throw toRequestError(error, session.sessionId);
    }
    session.cwd = cwd;
  }

  private async buildSessionState(
    session: AcpSession
  ): Promise<AcpSessionState> {
    return buildAcpSessionConfigState({
      settings: session.settings,
      availableModels: await buildModelState(() =>
        this.getSessionModels(session)
      ),
    });
  }

  private async getSessionModels(session: AcpSession) {
    const controller = await this.ensureController();
    const defaults = await controller.getDefaultSettings({ cwd: session.cwd });
    return defaults.availableModels ?? [];
  }

  private async requireAllowedModelOption(
    session: AcpSession,
    params: {
      modelId: string;
      errorParams: Record<string, unknown>;
      unrecognizedMessage: string;
    }
  ): Promise<void> {
    const models = await this.getSessionModels(session);
    const model = models.find((entry) => entry.id === params.modelId);
    if (!model || model.disabled) {
      throw RequestError.invalidParams(
        params.errorParams,
        model?.disabled ? model.disabledReason : params.unrecognizedMessage
      );
    }
  }

  async listSessions(
    params: ListSessionsRequest
  ): Promise<ListSessionsResponse> {
    const { sessions: page, nextCursor } =
      await getSessionService().getSessionListPage({
        currentCwd: params.cwd ?? undefined,
        cursor: params.cursor ?? undefined,
        pageSize: SESSION_LIST_PAGE_SIZE,
      });

    const sessions: SessionInfo[] = page.map((s) => ({
      sessionId: s.id,
      cwd: s.cwd ?? '',
      title: s.title,
      updatedAt: s.modifiedTime.toISOString(),
      _meta: {
        messageCount: s.messageCount,
      },
    }));

    logInfo('[Daemon] ACP listSessions called', {
      size: SESSION_LIST_PAGE_SIZE,
      count: sessions.length,
      found: !!nextCursor,
    });

    return { sessions, nextCursor };
  }

  // ==========================================================================
  // Turns
  // ==========================================================================

  async prompt(
    params: PromptRequest,
    context?: Pick<AcpRequestContext, 'signal'>
  ): Promise<PromptResponse> {
    const session = this.requireSession(params.sessionId);
    if (session.turn) {
      throw RequestError.invalidRequest(
        { sessionId: params.sessionId },
        'A prompt is already running for this session'
      );
    }
    const turnId = uuidv4();
    const completion = new Promise<AgentTurnCompletionReason>((resolve) => {
      session.turn = {
        turnId,
        abort: new AbortController(),
        errorMessage: null,
        refused: false,
        complete: resolve,
      };
    });
    session.cancelRequested = false;
    // `$/cancel_request` for this prompt aborts the request signal; it stops
    // the turn the same way `session/cancel` does.
    const signal = context?.signal;
    // After a close and reload the session ID names a new turn, which this
    // request must not cancel.
    const cancelOnAbort = (): void => {
      if (
        this.sessions.get(params.sessionId) === session &&
        session.turn?.turnId === turnId
      ) {
        void this.cancel({ sessionId: params.sessionId });
      }
    };
    signal?.addEventListener('abort', cancelOnAbort, { once: true });
    if (signal?.aborted) cancelOnAbort();

    try {
      const controller = await this.ensureController();
      if (session.cancelRequested) return { stopReason: 'cancelled' };
      const images = extractImagesFromPrompt(params);
      await controller.addUserMessage(
        params.sessionId,
        {
          messageId: turnId,
          text: formatPromptForExec(params) || 'Process request',
          ...(images.length > 0 && { images }),
        },
        turnId
      );
      const reason = await completion;
      // A call that never committed its spend still held its context size.
      this.enqueueUsageUpdate(session);
      // Everything the turn produced reaches the client before the response.
      await session.updates;
      return await this.toPromptResponse(session, reason);
    } catch (error) {
      if (error instanceof RequestError) throw error;
      if (session.cancelRequested) return { stopReason: 'cancelled' };
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw RequestError.internalError(
        { sessionId: params.sessionId },
        message
      );
    } finally {
      signal?.removeEventListener('abort', cancelOnAbort);
      session.turn = null;
      session.cancelRequested = false;
    }
  }

  private async toPromptResponse(
    session: AcpSession,
    reason: AgentTurnCompletionReason
  ): Promise<PromptResponse> {
    if (
      session.cancelRequested ||
      reason === AgentTurnCompletionReason.Cancelled
    ) {
      return { stopReason: 'cancelled' };
    }
    if (SUCCESSFUL_TURN_REASONS.has(reason)) {
      return { stopReason: 'end_turn' };
    }
    // A recognized moderation error is a refusal whatever the turn's reason
    // (a provider can block with HTTP 403, which reads as an auth failure).
    // Other rejected requests (too large, invalid) remain errors. Droid has
    // no source for max_tokens or max_turn_requests: the agent loop continues
    // past truncated responses and has no per-turn request limit.
    if (session.turn?.refused) {
      await session.translator.sendAgentText(
        getI18n().t('errors:agent.contentModeration')
      );
      return { stopReason: 'refusal' };
    }

    const message = session.turn?.errorMessage ?? `Agent turn ended: ${reason}`;
    await session.translator.sendAgentText(`Error: ${message}`);
    throw RequestError.internalError(
      { sessionId: session.sessionId, reason },
      message
    );
  }

  async cancel(params: CancelNotification): Promise<void> {
    const session = this.sessions.get(params.sessionId);
    if (!session?.turn) return;
    const turn = session.turn;
    session.cancelRequested = true;
    turn.abort.abort();
    try {
      const controller = await this.ensureController();
      if (session.turn === turn) {
        await controller.interruptSession(params.sessionId);
      }
    } catch (error) {
      logWarn('[Daemon] ACP failed to cancel session', {
        cause: error,
        sessionId: params.sessionId,
      });
    }
  }

  // ==========================================================================
  // Session settings
  // ==========================================================================

  private enqueueSettingsRequest<T>(
    session: AcpSession,
    task: () => Promise<T>
  ): Promise<T> {
    const request = session.settingsRequests.then(task);
    // A failed request must not prevent subsequent settings changes.
    session.settingsRequests = request.then(
      () => {},
      () => {}
    );
    return request;
  }

  private async updateSettings(
    session: AcpSession,
    update: UpdateSessionSettingsParams
  ): Promise<void> {
    const controller = await this.ensureController();
    session.settingsRequestsInFlight++;
    let succeeded = false;
    try {
      await controller.updateSessionSettings(session.sessionId, update);
      succeeded = true;
    } catch (error) {
      throw toRequestError(error, session.sessionId);
    } finally {
      session.settingsRequestsInFlight--;
      if (session.settingsRequestsInFlight === 0) {
        // Use requested values only as a fallback when no echo supplies them.
        // The daemon can clamp a requested value to a model-supported value.
        const merged: SettingsUpdate = Object.assign(
          {},
          succeeded ? update : {},
          ...session.heldSettingsEchoes
        );
        session.heldSettingsEchoes = [];
        this.enqueueUpdate(session, () => this.applySettings(session, merged));
      }
      await session.updates;
    }
  }

  async setSessionModel(
    params: SetSessionModelRequest
  ): Promise<Record<string, never>> {
    const session = this.requireSession(params.sessionId);
    return this.enqueueSettingsRequest(session, async () => {
      await this.requireAllowedModelOption(session, {
        modelId: params.modelId,
        errorParams: { modelId: params.modelId },
        unrecognizedMessage: 'Model not recognized',
      });
      await this.updateSettings(session, { modelId: params.modelId });
      return {};
    });
  }

  async setSessionMode(
    params: SetSessionModeRequest
  ): Promise<SetSessionModeResponse> {
    const session = this.requireSession(params.sessionId);
    return this.enqueueSettingsRequest(session, async () => {
      const modeId = requireAllowedAutonomyMode({
        modeId: params.modeId,
        errorParams: { modeId: params.modeId },
        invalidMessage: `Invalid autonomy mode: ${params.modeId}`,
        policyMessage: 'Autonomy mode not allowed by organization policy',
      });
      await this.updateSettings(session, autonomyModeSettingsUpdate(modeId));
      return {};
    });
  }

  /**
   * Apply a value for one of the advertised ACP config options
   * (https://agentclientprotocol.com/protocol/session-config-options).
   */
  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest
  ): Promise<SetSessionConfigOptionResponse> {
    const session = this.requireSession(params.sessionId);
    return this.enqueueSettingsRequest(session, async () => {
      const { configId, value } = params;
      // Every option this agent advertises is a select option.
      if (typeof value !== 'string') {
        throw RequestError.invalidParams(
          { configId, value },
          `Config option ${configId} takes a value ID`
        );
      }

      switch (configId) {
        case CONFIG_OPTION_REASONING_EFFORT: {
          if (!isValidReasoningEffort(value)) {
            throw RequestError.invalidParams(
              { configId, value },
              `Invalid reasoning effort value: ${value}`
            );
          }
          await this.updateSettings(session, {
            reasoningEffort: value,
          });
          break;
        }

        case CONFIG_OPTION_AUTONOMY_LEVEL: {
          const modeId = requireAllowedAutonomyMode({
            modeId: value,
            errorParams: { configId, value },
            invalidMessage: `Invalid autonomy level value: ${value}`,
            policyMessage: 'Autonomy level not allowed by organization policy',
          });
          await this.updateSettings(
            session,
            autonomyModeSettingsUpdate(modeId)
          );
          break;
        }

        case CONFIG_OPTION_MODEL: {
          await this.requireAllowedModelOption(session, {
            modelId: value,
            errorParams: { configId, value },
            unrecognizedMessage: `Invalid model: ${value}`,
          });
          // The daemon re-clamps reasoning effort for the new model and reports
          // it in SETTINGS_UPDATED, which refreshes the config options again.
          await this.updateSettings(session, { modelId: value });
          break;
        }

        default:
          throw RequestError.invalidParams(
            { configId },
            `Unknown config option: ${configId}`
          );
      }

      // updateSettings resolves after the session settings took the change, so
      // the response carries the full configuration that the spec requires.
      const { configOptions } = await this.buildSessionState(session);
      return { configOptions };
    });
  }
}
