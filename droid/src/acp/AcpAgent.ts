/**
 * ACP agent backed by an in-process daemon.
 *
 * Each ACP session is a daemon session driven through DaemonSessionController,
 * the same SDK the TUI uses. Daemon session notifications are translated into
 * ACP `session/update` payloads by AcpSessionUpdateTranslator.
 */
import fs from 'fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'path';

import {
  CreateElicitationResponse,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk/unstable';
import { v4 as uuidv4 } from 'uuid';

import {
  DaemonAuthenticationMode,
  DaemonSessionController,
  DroidEvent,
  JsonRpcRequestError,
  MultiMissionStateManager,
  MultiSessionStateManager,
  type FactoryDaemonConfig,
  type FactoryDroidEvents,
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
  getHandedBackRequestIds,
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
  getAuthStatus,
  getAuthToken,
  getAuthTokenOrThrow,
  getCustomerPremAuthSnapshot,
  loginWithDeviceCode,
  requestDeviceAuthorization,
  type AuthStatus,
  type DeviceAuthorizationResponse,
} from '@factory/runtime/auth';
import {
  fetchFeatureFlags,
  resetFeatureFlagCache,
} from '@factory/runtime/feature-flags';
import {
  deriveAutonomyMode,
  isNewSessionOutcome,
  parseAutonomyMode,
} from '@factory/utils';
import { isRouterModel } from '@factory/utils/llm';
import { buildSubagentSessionTitle } from '@factory/utils/session';
import { truncateString } from '@factory/utils/text';

import packageJson from '../../package.json';
import type { SetSessionModelRequest } from '@/acp/protocol/schemas';
import { AcpSessionUpdateTranslator } from '@/acp/protocol/sessionUpdates';
import {
  buildToolCallDescriptor,
  extractImagesFromPrompt,
  formatPromptForExec,
} from '@/acp/protocol/translator';
import type {
  AcpUsageEvent,
  AcpV1SessionUpdateFrame,
} from '@/acp/protocol/types';
import {
  AcpV1SessionUpdateEncoder,
  toV1ToolCallFields,
} from '@/acp/protocol/v1SessionUpdateEncoder';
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
import { assertAuthChangesAllowed, signOut } from '@/services/auth/deployment';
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
  AgentAuthCapabilities,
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
} from '@agentclientprotocol/sdk/unstable';
import type {
  ListModelsOptions,
  ListModelsResult,
} from '@factory/droid-sdk-core/protocol/models';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

interface AcpSessionState {
  /** Legacy model state for clients that still use `session/set_model`. */
  models: AcpSessionModelState;
  modes: SessionModeState;
  configOptions: ConfigOptionsState;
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

/** How far a prompt's message has got into the daemon. */
enum PromptDelivery {
  /**
   * Not sent yet: the prompt waits for the controller or for an earlier
   * cancel's interrupt, so no daemon turn will report on it.
   */
  Pending = 'pending',
  /** Sent: the daemon reports on it, and may hold it queued until then. */
  Sent = 'sent',
  /**
   * A notice reported that the daemon took the message into the turn now
   * running, so that turn's completion ends the prompt although it names only
   * the message that started the turn.
   */
  Admitted = 'admitted',
}

/** A `session/prompt` waiting on the session's daemon turn. */
interface TurnPrompt {
  delivery: PromptDelivery;
  settle: (result: PromptResponse | RequestError) => void;
  settled: Promise<PromptResponse | RequestError>;
}

/**
 * How the daemon turn that just ended reported itself. One of these belongs to
 * each turn: it describes that turn's failure, not the prompts that outlive
 * it, so the next turn starts with a clean one.
 */
interface TurnOutcome {
  message: string | null;
  /** The model provider refused the request (a safety or policy block). */
  refused: boolean;
}

/**
 * The prompts this session is still waiting on. A batch outlives the daemon
 * turns its prompts run in: one turn ends with prompts still queued for the
 * next. A cancel detaches the batch and holds the prompts it sent until the
 * daemon reports on each, so a cancelled prompt's response follows every
 * update of the turn that ran it.
 */
interface PromptBatch {
  /**
   * Aborted when the client stops waiting for the batch: its dialogs are
   * cancelled, and a prompt it still holds ends `cancelled`.
   */
  abort: AbortController;
  /** Prompts in flight by message id: the turn's own and any sent to steer it. */
  prompts: Map<string, TurnPrompt>;
  outcome: TurnOutcome;
}

type AcpRequestContext = Pick<
  AgentRequestContext<unknown>,
  'requestId' | 'signal'
>;

type SettingsUpdate = Pick<
  UpdateSessionSettingsParams,
  'modelId' | 'reasoningEffort' | 'interactionMode' | 'autonomyLevel'
>;

/** What the controller reports of a session's settings. */
type SettingsReport = Parameters<
  FactoryDroidEvents['sessionSettingsUpdated']
>[0]['settings'];

/** A settings report, with the session's directory scope when it arrived. */
interface ReceivedReport {
  report: SettingsReport;
  scope: number;
}

interface AcpSession {
  sessionId: string;
  settings: AcpSessionSettings;
  /** Working directory of the daemon session, when known. */
  cwd: string | undefined;
  /**
   * The model list of the latest report `settings` took that carried one,
   * which ACP advertises instead of the daemon's catalog; undefined until
   * one arrives, and again after the working directory changes.
   */
  models: SettingsReport['availableModels'];
  /**
   * Whether a response or an update has carried the session's configuration
   * to the client. Until one has, the response that first does carries the
   * latest model list, so a list arriving before it is nothing to re-advertise.
   */
  modelsShown: boolean;
  /**
   * Counts the session's directory changes. A list reported before the
   * latest one names the old directory's models, however late it is
   * delivered.
   */
  scope: number;
  /**
   * The model of the latest report received. A request decides on it, as the
   * session's state does, while the client may still be reading the updates
   * that tell it.
   */
  reportedModelId: string;
  /** Serializes settings changes through their response snapshots. */
  settingsRequests: Promise<void>;
  /**
   * The settings reports received while a request of this agent is in
   * flight; null while none is.
   */
  heldSettingsReports: ReceivedReport[] | null;
  encoder: AcpV1SessionUpdateEncoder;
  translator: AcpSessionUpdateTranslator;
  /** Delivers session updates one at a time, in notification order. */
  updates: Promise<void>;
  turn: PromptBatch | null;
  /**
   * Prompts that left the live batch while a daemon report for them can still
   * arrive, by message id, with the batch each left. A cancel leaves the
   * prompts it sent here, and the daemon's report on each is what ends it; a
   * hand-back or drain leaves the prompt it settled, so the late report of
   * the turn that refused it ends nothing. A report naming one of them goes
   * to that batch, never to the live one. An id is dropped when its prompt
   * ends, or, for a prompt a hand-back or drain settled, at the session's
   * next turn report.
   */
  endedTurns: Map<string, PromptBatch>;
  /**
   * The cancel this session asked for, until its interrupt has settled and
   * the cancelled turn has reported its end. A prompt that arrives meanwhile
   * must not reach the daemon: the interrupt drains a message queued before
   * it lands, and the cancelled turn can take in one queued after it, then
   * end under its own id without a report for that message.
   */
  cancelPending: Promise<void> | null;
  /** Tokens in the context window as of the last model call, when known. */
  contextTokens: number | null;
  /**
   * Share of the context window the last model call filled (0-1), for when
   * its token counts are hidden from the viewer and arrive as zeros.
   */
  contextUsageRatio: number | null;
  /** Factory credits the session has spent, including its subagents. */
  factoryCredits: number | null;
  /** The last `usage_update` sent, to skip repeats. */
  sentUsage: string | null;
  /** Session token totals as of the last usage notification. */
  usageTotals: string | null;
}

type UsageSnapshot = Pick<
  AcpSession,
  'contextTokens' | 'contextUsageRatio' | 'factoryCredits'
>;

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

/**
 * `status` advertises `auth/status` from the draft ACP auth status RFD,
 * which the SDK schema does not model yet.
 */
const AUTH_CAPABILITIES: AgentAuthCapabilities & {
  status: Record<string, never>;
} = { logout: {}, status: {} };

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

/**
 * The mode id a session shows, read as the session state reads it: from the
 * interaction mode and the autonomy level, each kept from `held` when a
 * report leaves it out.
 */
function reportedAutonomyMode(
  {
    interactionMode,
    autonomyLevel,
  }: Pick<SettingsReport, 'interactionMode' | 'autonomyLevel'>,
  held: AutonomyMode = AutonomyMode.Normal
): AutonomyMode {
  const { mode, level } = parseAutonomyMode(held);
  return deriveAutonomyMode(interactionMode ?? mode, autonomyLevel ?? level);
}

function toAcpSessionSettings(
  settings: Pick<
    DaemonSessionSettings,
    | 'modelId'
    | 'routedModelId'
    | 'reasoningEffort'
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
    autonomyMode: reportedAutonomyMode(settings),
    ...(settings.specModeModelId !== undefined && {
      specModeModelId: settings.specModeModelId,
    }),
  };
}

/**
 * The settings a session shows after a report of its state. A report names
 * the routed and spec models the session has, so one that names neither
 * says none is set; any other field it leaves out keeps its value.
 */
function withSettingsReport(
  settings: AcpSessionSettings,
  report: SettingsReport
): AcpSessionSettings {
  const { routedModelId, specModeModelId } = report;
  return {
    modelId: report.modelId ?? settings.modelId,
    ...(routedModelId !== undefined && { routedModelId }),
    reasoningEffort: report.reasoningEffort ?? settings.reasoningEffort,
    autonomyMode: reportedAutonomyMode(report, settings.autonomyMode),
    ...(specModeModelId !== undefined && { specModeModelId }),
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
): SettingsUpdate {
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

/**
 * A child an older CLI ran on another computer has no transcript here, so it
 * is not linked.
 */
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

/** Longest editor name or version the session log lines keep. */
const CLIENT_INFO_LOG_MAX_LENGTH = 64;

/**
 * The editor's name and version from initialize, cut to a fixed length because
 * the editor chooses them. The rest of `clientInfo` is not logged.
 */
function toClientInfoLogFields(clientInfo: InitializeRequest['clientInfo']): {
  name?: string;
  version?: string;
} {
  const bounded = (value: unknown) =>
    typeof value === 'string' && value.length > 0
      ? truncateString(value, CLIENT_INFO_LOG_MAX_LENGTH)
      : undefined;
  const name = bounded(clientInfo?.name);
  const version = bounded(clientInfo?.version);
  return {
    ...(name !== undefined && { name }),
    ...(version !== undefined && { version }),
  };
}

export class AcpAgent {
  private clientCapabilities: ClientCapabilities = {};

  private clientInfoLogFields: ReturnType<typeof toClientInfoLogFields> = {};

  private authenticationPromise?: Promise<void>;

  private readonly lifetimeAbort = new AbortController();

  private readonly sessions = new Map<string, AcpSession>();

  private readonly subagentViews = new Map<string, SubagentView>();

  /** Epochs of the daemon loads in flight for each session. */
  private readonly loadingSessions = new Map<string, Set<SessionEpoch>>();

  /** Permissions awaiting an editor answer; a re-announcement widening one's surfaces is not a new prompt. */
  private readonly openPermissionIds = new Set<string>();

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

  /**
   * The auth status this client last received, as JSON. Null until the
   * client reads `auth/status`: only a client that reads it gets updates.
   */
  private sentAuthStatus: string | null = null;

  /** Serializes status reads so the last update reports the latest state. */
  private authStatusReads: Promise<void> = Promise.resolve();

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
    const tokenChanged = this.authToken !== token;
    const shouldReloadOrgSettings =
      tokenChanged || !this.hasReloadedOrgSettingsForAuth;
    this.authToken = token;
    if (tokenChanged) await this.syncAuthStatus();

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
        await this.syncAuthStatus();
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
    await this.syncAuthStatus();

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
    await signOut(config);
    this.authToken = null;
    this.hasReloadedOrgSettingsForAuth = false;
    this.pendingDeviceAuth = null;
    this.pendingDeviceAuthTimestamp = null;
    logInfo('[Daemon] ACP logged out');
    await this.syncAuthStatus();
    return {};
  }

  /**
   * `auth/status`: whether this process holds credentials, and whose, read
   * without refreshing or validating them.
   */
  authStatus(): Promise<AuthStatus> {
    return this.enqueueAuthStatusRead(async () => {
      const status = await getAuthStatus(getRuntimeAuthConfig());
      this.sentAuthStatus = JSON.stringify(status);
      return status;
    });
  }

  /**
   * Send `auth/status_update` when the status differs from the one this
   * client last received.
   */
  private syncAuthStatus(): Promise<void> {
    return this.enqueueAuthStatusRead(async () => {
      if (this.sentAuthStatus === null) return;
      const status = await getAuthStatus(getRuntimeAuthConfig());
      const serialized = JSON.stringify(status);
      if (serialized === this.sentAuthStatus) return;
      this.sentAuthStatus = serialized;
      await this.connection.notify('auth/status_update', status);
    });
  }

  private enqueueAuthStatusRead<T>(task: () => Promise<T>): Promise<T> {
    const result = this.authStatusReads.then(task);
    this.authStatusReads = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  // ==========================================================================
  // In-process daemon
  // ==========================================================================

  private getDaemonConnection(): Promise<SameProcessDaemonConnection> {
    if (!this.daemonConnectionPromise) {
      // Authentication refreshes flags before daemon startup, including device
      // login. Use the TUI host resolver and retain its sandbox process fallback.
      configureDaemonAgentHostFactory(
        Promise.resolve(resolveDaemonAgentHostFactory())
      );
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
    controller.on(DroidEvent.SessionSettingsUpdated, (params) => {
      this.handleSessionSettingsUpdated(controller, params);
    });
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
    await this.closeDaemon();
  }

  // ==========================================================================
  // Session tracking and daemon events
  // ==========================================================================

  private registerSession(
    sessionId: string,
    settings: Parameters<typeof toAcpSessionSettings>[0],
    cwd: string | undefined,
    models: SettingsReport['availableModels']
  ): AcpSession {
    const acpSettings = toAcpSessionSettings(settings);
    const { encoder, translator } = this.createSessionUpdates(
      sessionId,
      () => this.sessions.get(sessionId)?.cwd
    );
    const session: AcpSession = {
      sessionId,
      settings: acpSettings,
      cwd,
      models,
      modelsShown: false,
      scope: 0,
      reportedModelId: acpSettings.modelId,
      settingsRequests: Promise.resolve(),
      heldSettingsReports: null,
      encoder,
      translator,
      updates: Promise.resolve(),
      turn: null,
      endedTurns: new Map(),
      cancelPending: null,
      contextTokens: null,
      contextUsageRatio: null,
      factoryCredits: null,
      sentUsage: null,
      usageTotals: null,
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  /**
   * The session a load or resume answered for. A tracked one keeps the
   * settings and model list its state reported and takes the reply's
   * directory, which the reply's report already moved it to. The reply's
   * report registers an untracked one during the load; one that a failed
   * load of the same session removed meanwhile is created from the reply.
   */
  private loadedSession(
    sessionId: string,
    result: Awaited<ReturnType<DaemonSessionController['loadSession']>>
  ): AcpSession {
    const tracked = this.sessions.get(sessionId);
    if (!tracked) {
      return this.registerSession(
        sessionId,
        result.settings,
        result.cwd,
        result.availableModels
      );
    }
    if (result.cwd) this.moveSession(tracked, result.cwd);
    return tracked;
  }

  /**
   * A model list belongs to the directory the session reported it in, so a
   * move drops it and every list received before it: until the session
   * reports one in the new directory, ACP shows the daemon's catalog for it.
   */
  private moveSession(session: AcpSession, cwd: string): void {
    if (session.cwd && isSamePath(cwd, session.cwd)) return;
    session.cwd = cwd;
    session.scope += 1;
    session.models = undefined;
  }

  private async deliverV1Frame(
    sessionId: string,
    frame: AcpV1SessionUpdateFrame
  ): Promise<void> {
    if (frame.kind === 'retract_message') {
      await this.connection.notify('_factory/message_retracted', {
        sessionId,
        messageId: frame.messageId,
      });
      return;
    }
    await this.sendSessionUpdate(sessionId, frame.update);
  }

  private async deliverV1Frames(
    sessionId: string,
    frames: AcpV1SessionUpdateFrame[]
  ): Promise<void> {
    for (const frame of frames) {
      await this.deliverV1Frame(sessionId, frame);
    }
  }

  private createSessionUpdates(
    sessionId: string,
    getCwd: () => string | undefined,
    { readOnly = false }: { readOnly?: boolean } = {}
  ): {
    encoder: AcpV1SessionUpdateEncoder;
    translator: AcpSessionUpdateTranslator;
  } {
    const encoder = new AcpV1SessionUpdateEncoder({
      terminalOutput: this.clientCapabilities._meta?.terminal_output === true,
      echoLiveUserText: readOnly,
    });
    const translator: AcpSessionUpdateTranslator =
      new AcpSessionUpdateTranslator(
        async (event) => {
          // Encode before gating so encoder state (paragraph breaks) advances
          // even when a frame is dropped for a closed translator.
          for (const frame of encoder.encode(event)) {
            // A replay or notification still queued when its session or view
            // closed, or that an older view of a reopened child started, must
            // not reach the client.
            if (!this.isOpenTranslator(sessionId, translator)) continue;
            try {
              await this.deliverV1Frame(sessionId, frame);
            } catch (error) {
              logWarn(
                frame.kind === 'retract_message'
                  ? '[Daemon] ACP failed to send message retraction'
                  : '[Daemon] ACP failed to send session update',
                frame.kind === 'retract_message'
                  ? { cause: error }
                  : { cause: error, type: frame.update.sessionUpdate }
              );
            }
          }
        },
        {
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
        }
      );
    return { encoder, translator };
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

    // The daemon announces a move by any client before it answers the one
    // that asked, and before the session reports a list in the new directory.
    if (
      notification.type ===
      SessionNotificationType.SESSION_WORKING_DIRECTORY_CHANGED
    ) {
      this.moveSession(session, notification.cwd);
    }

    if (
      notification.type ===
        SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED &&
      notification.sessionId === sessionId
    ) {
      if (notification.lastCallTokenUsage) {
        session.contextTokens = computeLastCallCompactionTokens(
          notification.lastCallTokenUsage
        );
        session.contextUsageRatio = notification.contextUsageRatio ?? null;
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

    if (
      notification.type === SessionNotificationType.QUEUED_MESSAGES_DISCARDED ||
      notification.type === SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK
    ) {
      this.settleDiscardedPrompt(session, notification);
    }

    this.trackTurnCompletion(session, notification);
  }

  /**
   * The one way a tracked session's settings reach this agent: the controller
   * reports them for a daemon notification, for the settle of a request of
   * this agent, and for a load reply. A tracked session takes each report as
   * the controller emitted it, so it holds what the session's state was
   * given and nothing of its own, in the directory the state has when it
   * reports: a load reply can name another one. An untracked session is
   * registered by a report that carries a model and a reasoning effort.
   */
  private handleSessionSettingsUpdated(
    controller: DaemonSessionController,
    {
      sessionId,
      settings,
    }: Parameters<FactoryDroidEvents['sessionSettingsUpdated']>[0]
  ): void {
    // The SDK emits a load's report before it restores permission and
    // AskUser requests.
    const cwd =
      controller
        .getSessionStateManager()
        .getSessionManager(sessionId)
        ?.getStore()
        .getCwd() ?? undefined;
    const session = this.sessions.get(sessionId);
    if (session) {
      if (cwd) this.moveSession(session, cwd);
      this.receiveSettings(session, settings);
      return;
    }
    // A load that logout or session/close made stale must not register
    // the session again; only a current load owns the registration.
    const loads = this.loadingSessions.get(sessionId) ?? [];
    if (![...loads].some((epoch) => this.isCurrentEpoch(epoch, sessionId))) {
      return;
    }
    const { modelId, reasoningEffort } = settings;
    if (modelId === undefined || reasoningEffort === undefined) return;
    this.registerSession(
      sessionId,
      { ...settings, modelId, reasoningEffort },
      cwd,
      settings.availableModels
    );
  }

  /**
   * The daemon reports each changed field in its own notification, so a mode
   * change arrives in parts. Reports wait for a request of this agent to
   * settle, so the client is told no intermediate mode and no value the
   * daemon has not answered for.
   */
  private receiveSettings(session: AcpSession, report: SettingsReport): void {
    session.reportedModelId = report.modelId ?? session.reportedModelId;
    const received = { report, scope: session.scope };
    if (session.heldSettingsReports) {
      session.heldSettingsReports.push(received);
    } else {
      this.enqueueUpdate(session, () =>
        this.applySettings(session, [received])
      );
    }
  }

  /**
   * Ends the prompt whose queued message the daemon consumed without running.
   * The hand-back is that prompt's one outcome, and it carries why: a refusal's
   * notice carries no request id, so it cannot be mistaken for the prompt, the
   * prompt it refuses is never stored, and the hand-back can arrive before the
   * turn that refused the prompt ends. That turn's ERROR and completion then
   * come late, so the prompt is recorded as ended for `settlePrompts` to
   * recognize them. A hand-back with a reason fails the prompt the way a
   * failed turn does; the discarded copy Stop sends, and a hand-back from a
   * daemon that gives no reason, end it with a fixed one. A prompt of a
   * cancelled batch ends cancelled.
   */
  private settleDiscardedPrompt(
    session: AcpSession,
    notification: Extract<
      DaemonNotification,
      {
        type:
          | SessionNotificationType.QUEUED_MESSAGES_DISCARDED
          | SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK;
      }
    >
  ): void {
    const reason =
      notification.type === SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK
        ? notification.message
        : undefined;
    for (const requestId of getHandedBackRequestIds(notification)) {
      const turn = this.findBatch(session, requestId);
      const prompt = turn?.prompts.get(requestId);
      if (!turn || !prompt) continue;
      turn.prompts.delete(requestId);
      session.endedTurns.set(requestId, turn);
      prompt.settle(
        turn.abort.signal.aborted
          ? { stopReason: 'cancelled' }
          : reason === undefined
            ? RequestError.internalError(
                { sessionId: session.sessionId },
                'The prompt was not sent: the daemon discarded it before running it'
              )
            : this.promptResult(
                session,
                { message: reason, refused: false },
                AgentTurnCompletionReason.Error
              )
      );
      this.detachBatchIfEmpty(session, turn);
    }
  }

  /**
   * One rule for when a batch stops owning the session: once it holds no
   * prompt, the next prompt starts a new batch, and a completion that names a
   * turn in the old one can no longer reach it.
   */
  private detachBatchIfEmpty(session: AcpSession, turn: PromptBatch): void {
    if (turn.prompts.size === 0 && session.turn === turn) session.turn = null;
  }

  /**
   * The batch holding the prompt a daemon notice names: the live one, or the
   * one a cancel holds.
   */
  private findBatch(
    session: AcpSession,
    messageId: string
  ): PromptBatch | undefined {
    return session.turn?.prompts.has(messageId)
      ? session.turn
      : session.endedTurns.get(messageId);
  }

  /**
   * Every batch with prompts still waiting: those cancels hold, and the live
   * one.
   */
  private waitingBatches(session: AcpSession): PromptBatch[] {
    const batches = new Set(session.endedTurns.values());
    if (session.turn) batches.add(session.turn);
    return [...batches].filter((turn) => turn.prompts.size > 0);
  }

  private trackTurnCompletion(
    session: AcpSession,
    notification: DaemonNotification
  ): void {
    if (notification.type === SessionNotificationType.CREATE_MESSAGE) {
      // The only report that the running turn took in a steering message is
      // the message itself. A refusal notice about it is persisted under its
      // own id and no request id, so it matches nothing here and the prompt it
      // refuses settles from the hand-back instead.
      for (const id of [notification.message.id, notification.requestId]) {
        const prompt =
          id === undefined
            ? undefined
            : this.findBatch(session, id)?.prompts.get(id);
        if (prompt) prompt.delivery = PromptDelivery.Admitted;
      }
      return;
    }
    if (
      notification.type ===
      DaemonSpecificNotificationType.SESSION_PROCESS_EXITED
    ) {
      this.settlePrompts(session, AgentTurnCompletionReason.ProcessExit);
      return;
    }
    const classification = classifyChildSessionNotification(notification);
    const turn = session.turn;
    if (notification.type === SessionNotificationType.ERROR && turn) {
      turn.outcome.message = notification.message;
      turn.outcome.refused = isContentModerationError(
        notification.error ?? { message: notification.message }
      );
    }
    if (classification.kind !== ChildSessionNotificationKind.Terminal) return;
    this.settlePrompts(
      session,
      classification.processExit
        ? AgentTurnCompletionReason.ProcessExit
        : (classification.reason ?? AgentTurnCompletionReason.Error),
      notification.type === SessionNotificationType.AGENT_TURN_COMPLETED
        ? notification.turnId
        : undefined
    );
  }

  /**
   * Ends the prompts whose turn reached `reason`. A completion names the
   * message that started its turn: that prompt and the ones the turn folded
   * into itself end, and the rest wait for the turn that runs them next. A
   * report naming no turn ends every prompt the session waits on, as a close
   * does. A completion naming a prompt that left the live batch goes to the
   * batch it left: a cancelled prompt ends there, after the last update of
   * its turn, and a handed-back prompt's turn reports late and ends nothing.
   */
  private settlePrompts(
    session: AcpSession,
    reason: AgentTurnCompletionReason,
    endedTurnId?: string
  ): void {
    if (endedTurnId === undefined) {
      for (const turn of this.waitingBatches(session)) {
        this.endPrompts(session, turn, reason, () => true);
      }
      return;
    }
    const turn = this.findBatch(session, endedTurnId);
    if (session.endedTurns.delete(endedTurnId) && session.turn) {
      // That turn's ERROR carries no turn id, so it may have been read into
      // the live batch's outcome; the outcome ends here rather than failing a
      // prompt of the turn the live batch is actually running.
      session.turn.outcome = { message: null, refused: false };
    }
    // Only a prompt refused as its own turn's opener is named by a report
    // after its hand-back, and the worker runs one queued message at a time,
    // so that report is the next turn report it sends. Once any turn reports,
    // a prompt that left its batch before then has nothing left to route.
    for (const [id, left] of session.endedTurns) {
      if (!left.prompts.has(id)) session.endedTurns.delete(id);
    }
    if (turn?.prompts.has(endedTurnId)) {
      this.endPrompts(
        session,
        turn,
        reason,
        (id, prompt) =>
          id === endedTurnId || prompt.delivery === PromptDelivery.Admitted
      );
      return;
    }
    if (turn) return;
    // A turn no prompt started is running and may have folded prompts into
    // itself — a resumed turn or a background completion does — so the
    // prompts it admitted end with it.
    for (const waiting of this.waitingBatches(session)) {
      this.endPrompts(
        session,
        waiting,
        reason,
        (_, prompt) => prompt.delivery === PromptDelivery.Admitted
      );
    }
  }

  /**
   * Ends the batch's prompts that `ends` picks, all with one response, so a
   * failure is told once. A batch the client stopped waiting for ends
   * cancelled, whatever ended its turn.
   */
  private endPrompts(
    session: AcpSession,
    turn: PromptBatch,
    reason: AgentTurnCompletionReason,
    ends: (messageId: string, prompt: TurnPrompt) => boolean
  ): void {
    const ended = [...turn.prompts].filter(([id, prompt]) => ends(id, prompt));
    if (ended.length === 0) return;
    const result = this.promptResult(
      session,
      turn.outcome,
      turn.abort.signal.aborted ? AgentTurnCompletionReason.Cancelled : reason
    );
    for (const [id, prompt] of ended) {
      turn.prompts.delete(id);
      session.endedTurns.delete(id);
      prompt.settle(result);
    }
    if (turn.prompts.size === 0) {
      this.detachBatchIfEmpty(session, turn);
      return;
    }
    // The prompts that remain have not run the turn just told about, so the
    // next turn starts with a clean outcome.
    turn.outcome = { message: null, refused: false };
  }

  /** The response every prompt of the ended turn gets; a failure is told once. */
  private promptResult(
    session: AcpSession,
    outcome: TurnOutcome,
    reason: AgentTurnCompletionReason
  ): PromptResponse | RequestError {
    if (reason === AgentTurnCompletionReason.Cancelled) {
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
    if (outcome.refused) {
      this.enqueueUpdate(session, () =>
        session.translator.sendAgentText(
          getI18n().t('errors:agent.contentModeration')
        )
      );
      return { stopReason: 'refusal' };
    }
    const message = outcome.message ?? `Agent turn ended: ${reason}`;
    this.enqueueUpdate(session, () =>
      session.translator.sendAgentText(`Error: ${message}`)
    );
    return RequestError.internalError(
      { sessionId: session.sessionId, reason },
      message
    );
  }

  private failActiveTurns(message: string): void {
    for (const session of this.sessions.values()) {
      const turn = session.turn;
      if (turn) turn.outcome.message ??= message;
      this.settlePrompts(session, AgentTurnCompletionReason.ProcessExit);
      // Only after its prompts end: they would end cancelled from an aborted
      // batch, and the client did not cancel them.
      turn?.abort.abort();
    }
  }

  /**
   * Report how full the context window is. The size is the compaction limit
   * of the model the session sends to, which in spec mode is the spec model,
   * the limit the session compacts against. The session's Factory credits,
   * as `/cost` shows them, go in `_meta.factory.credits` and only to users
   * who may see credits. Sessions without credits (custom and BYOK models)
   * send none. ACP `cost` stays unset: its currency must be an ISO 4217
   * code, and credits are not money. When the viewer may not see the last
   * call's token counts, `used` is the meter's whole-percent ratio applied to
   * the same `size`, so used/size reads right without exposing the count,
   * and the ratio also goes in `_meta.factory.contextUsageRatio`.
   */
  private async sendUsageUpdate(
    session: AcpSession,
    {
      contextTokens,
      contextUsageRatio,
      factoryCredits,
    }: UsageSnapshot = session
  ): Promise<void> {
    // A turn that outlives session/close must not report into the closed
    // session, or into a reopened one under the same id.
    if (this.sessions.get(session.sessionId) !== session) return;
    if (contextTokens === null) return;
    const credits = this.visibleCredits(factoryCredits);
    const countsHidden = contextTokens === 0 && contextUsageRatio !== null;
    const size = getSettingsService().getCompactionTokenLimitForModel(
      compactionModelId(session.settings)
    );
    const update: AcpUsageEvent = {
      type: 'usage',
      used: countsHidden ? Math.round(contextUsageRatio * size) : contextTokens,
      size,
      ...(credits !== undefined && { credits }),
      ...(countsHidden && { contextUsageRatio }),
    };
    const usage = JSON.stringify(update);
    if (usage === session.sentUsage) return;
    session.sentUsage = usage;
    await this.deliverV1Frames(
      session.sessionId,
      session.encoder.encode(update)
    );
  }

  /**
   * Queue a usage update with the values as of now. Later notifications
   * change them before the queue reaches the update, and each model call's
   * update must carry its own context size.
   */
  private enqueueUsageUpdate(session: AcpSession): void {
    const usage: UsageSnapshot = {
      contextTokens: session.contextTokens,
      contextUsageRatio: session.contextUsageRatio,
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
   * Takes settings reports, in the order the session's state took them, into
   * the ACP view of the session, and tells the client once what they changed.
   */
  private async applySettings(
    session: AcpSession,
    reports: ReceivedReport[]
  ): Promise<void> {
    const previous = session.settings;
    let next = previous;
    let listed = false;
    for (const { report, scope } of reports) {
      next = withSettingsReport(next, report);
      if (report.availableModels !== undefined && scope === session.scope) {
        // A load repeats the list the session already reported; only a
        // changed one the client was shown has options to re-advertise.
        listed ||=
          session.modelsShown &&
          !isDeepStrictEqual(report.availableModels, session.models);
        session.models = report.availableModels;
      }
    }
    session.settings = next;

    if (next.autonomyMode !== previous.autonomyMode) {
      await this.deliverV1Frames(
        session.sessionId,
        session.encoder.encode({
          type: 'session_settings',
          currentModeId: next.autonomyMode,
        })
      );
    }

    if (
      next.autonomyMode !== previous.autonomyMode ||
      next.modelId !== previous.modelId ||
      next.reasoningEffort !== previous.reasoningEffort ||
      // The daemon reports the model list when it changes, which includes an
      // organization policy disabling or restoring reasoning levels while
      // the selection stays valid.
      listed
    ) {
      // Per the ACP Session Config Options spec, the update carries the full
      // configuration, so a model change also refreshes the model-dependent
      // reasoning_effort options.
      const { configOptions } = await this.buildSessionState(session);
      await this.deliverV1Frames(
        session.sessionId,
        session.encoder.encode({
          type: 'session_settings',
          configOptions,
        })
      );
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
    if (this.openPermissionIds.has(permission.requestId)) return;
    this.openPermissionIds.add(permission.requestId);

    let outcome = ToolConfirmationOutcome.Cancel;
    // Read before the wait below, which can outlast the turn that asked.
    const signal = this.turnSignal(session);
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
              ...toV1ToolCallFields(
                buildToolCallDescriptor(
                  toolUse.name,
                  toolUse.input,
                  session.cwd
                )
              ),
              name: toolUse.name,
              rawInput: toolUse.input,
            },
          },
          { cancellationSignal: signal }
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
    } finally {
      this.openPermissionIds.delete(permission.requestId);
    }
  }

  private async handleAskUserRequested(
    controller: DaemonSessionController,
    request: PendingAskUserRequest
  ): Promise<void> {
    // A non-blocking (async) AskUser set (`blocking: false`) stays pending
    // for a client that declared it holds one: this client declares nothing,
    // no agent waits on the set, and both a form answer and a cancel would be
    // recorded as the user's.
    if (request.blocking === false) return;
    const session = this.sessions.get(request.sessionId);
    if (!session) return;
    const signal = this.turnSignal(session);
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
    this.clientInfoLogFields = toClientInfoLogFields(request.clientInfo);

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
        auth: AUTH_CAPABILITIES,
        _meta: {
          // UNSTABLE: terminal-auth extension (Zed only)
          'terminal-auth': true,
          factory: {
            modelsList: true,
            promptWhileRunning: true,
            messageRetraction: true,
          },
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

    // The list the session was created with carries the organization's
    // rules; a separate catalog fetch can predate them.
    const session = this.registerSession(
      result.sessionId,
      result.settings,
      params.cwd,
      result.availableModels
    );
    logInfo('[Daemon] ACP created new session', {
      sessionId: session.sessionId,
      count: params.mcpServers?.length ?? 0,
      ...this.clientInfoLogFields,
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
    logInfo('[Daemon] ACP loadSession called', {
      sessionId: params.sessionId,
      ...this.clientInfoLogFields,
    });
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

    const session = this.loadedSession(params.sessionId, result);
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
        ...this.clientInfoLogFields,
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
    const session = this.loadedSession(params.sessionId, result);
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
    const { translator } = this.createSessionUpdates(sessionId, () => cwd, {
      readOnly: true,
    });
    const view: SubagentView = {
      sessionId,
      parentSessionId,
      translator,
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
    session.turn?.abort.abort();
    this.settlePrompts(session, AgentTurnCompletionReason.Cancelled);
    try {
      await controller.closeSession(session.sessionId);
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
    const contextUsageRatio = store?.getContextUsageRatio() ?? null;
    if (lastCallTokenUsage || contextUsageRatio !== null) {
      session.contextTokens = lastCallTokenUsage
        ? computeLastCallCompactionTokens(lastCallTokenUsage)
        : 0;
      session.contextUsageRatio = contextUsageRatio;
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
      const { skills } = await controller.listSkills(session.sessionId, {
        includeContent: false,
      });
      this.enqueueUpdate(session, () =>
        this.deliverV1Frames(
          session.sessionId,
          session.encoder.encode({
            type: 'available_commands',
            commands: buildAcpAvailableCommands(skills),
          })
        )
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
    this.moveSession(session, cwd);
  }

  private async buildSessionState(
    session: AcpSession
  ): Promise<AcpSessionState> {
    session.modelsShown = true;
    return buildAcpSessionConfigState({
      settings: session.settings,
      availableModels: await buildModelState(
        async () => session.models ?? (await this.getSessionModels(session))
      ),
    });
  }

  /**
   * `_factory/models/list`: the model catalog the daemon serves, without a
   * session. Session responses project the same catalog, resolved against
   * the session's working directory.
   */
  async listModels(
    params: ListModelsOptions,
    context?: AcpRequestContext
  ): Promise<ListModelsResult> {
    await this.ensureAuthenticated(context);
    const controller = await this.ensureController();
    try {
      return { models: await controller.listModels(params) };
    } catch (error) {
      throw toRequestError(error);
    }
  }

  private async getSessionModels(session: AcpSession) {
    const controller = await this.ensureController();
    const defaults = await controller.getDefaultSettings({ cwd: session.cwd });
    return defaults.availableModels ?? [];
  }

  /**
   * Re-applying the model the session runs switches nothing, so it needs
   * neither the catalog, which can refuse a model the session still runs,
   * nor the daemon.
   */
  private async switchModel(
    session: AcpSession,
    params: {
      modelId: string;
      errorParams: Record<string, unknown>;
      unrecognizedMessage: string;
    }
  ): Promise<void> {
    if (params.modelId === session.reportedModelId) return;
    const models = await this.getSessionModels(session);
    const model = models.find((entry) => entry.id === params.modelId);
    if (!model || model.disabled) {
      throw RequestError.invalidParams(
        params.errorParams,
        model?.disabled ? model.disabledReason : params.unrecognizedMessage
      );
    }
    await this.updateSettings(session, { modelId: params.modelId });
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
    const messageId = uuidv4();
    // A prompt sent while a turn runs steers it: the daemon folds the message
    // into that turn at its next step, or runs it as the following turn when
    // the running one ends first. Either way the prompt ends with the turn
    // that ran its message.
    const turn = session.turn ?? this.startTurn(session);
    const { promise: settled, resolve: settle } = Promise.withResolvers<
      PromptResponse | RequestError
    >();
    turn.prompts.set(messageId, {
      delivery: PromptDelivery.Pending,
      settle,
      settled,
    });
    // `$/cancel_request` for this prompt aborts the request signal; it stops
    // the session's turn the same way `session/cancel` does. A prompt leaves
    // the turn once it ends, so a late cancel of its request stops nothing.
    const signal = context?.signal;
    const cancelOnAbort = (): void => {
      if (session.turn?.prompts.has(messageId)) {
        void this.cancel({ sessionId: params.sessionId });
      }
    };
    signal?.addEventListener('abort', cancelOnAbort, { once: true });
    if (signal?.aborted) cancelOnAbort();

    try {
      await this.sendPrompt(session, turn, messageId, params);
      const result = await settled;
      // A call that never committed its spend still held its context size.
      this.enqueueUsageUpdate(session);
      // Everything the turn produced reaches the client before the response.
      await session.updates;
      if (result instanceof RequestError) throw result;
      return result;
    } finally {
      signal?.removeEventListener('abort', cancelOnAbort);
      // A prompt that never reached the daemon leaves the turn here; one the
      // daemon ran already left it when its turn ended.
      turn.prompts.delete(messageId);
      this.detachBatchIfEmpty(session, turn);
    }
  }

  /**
   * Send a prompt's message to the daemon, unless the prompt ended first. A
   * prompt sent during a cancel waits for that cancel to finish (see
   * `cancelPending`), or for its own end. The prompt already belongs to the
   * session's turn while it waits, so a cancel or close then ends it like any
   * other prompt. A send that fails ends the prompt, except one that already
   * ended, which keeps that result, and one a cancel holds, which ends
   * cancelled.
   */
  private async sendPrompt(
    session: AcpSession,
    turn: PromptBatch,
    messageId: string,
    params: PromptRequest
  ): Promise<void> {
    try {
      // The controller first: the wait below can end in a logout or dispose,
      // and a prompt that ended then must not start the daemon again.
      const controller = await this.ensureController();
      const prompt = turn.prompts.get(messageId);
      if (!prompt) return;
      await Promise.race([session.cancelPending, prompt.settled]);
      if (!turn.prompts.has(messageId)) return;
      const images = extractImagesFromPrompt(params);
      prompt.delivery = PromptDelivery.Sent;
      await controller.addUserMessage(
        params.sessionId,
        {
          messageId,
          text: formatPromptForExec(params) || 'Process request',
          ...(images.length > 0 && { images }),
        },
        messageId
      );
    } catch (error) {
      if (!turn.prompts.has(messageId)) return;
      if (turn.abort.signal.aborted) {
        // The daemon never took the message, so no report will end it.
        this.endPrompts(
          session,
          turn,
          AgentTurnCompletionReason.Cancelled,
          (id) => id === messageId
        );
        return;
      }
      if (error instanceof RequestError) throw error;
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw RequestError.internalError(
        { sessionId: params.sessionId },
        message
      );
    }
  }

  /**
   * The signal that tells a dialog whether the client still waits for it: the
   * cancelled batch's until its turn reports its end, otherwise the live
   * batch's. No prompt is sent until a cancelled turn reports its end, so a
   * dialog raised meanwhile is the cancelled turn's.
   */
  private turnSignal(session: AcpSession): AbortSignal | undefined {
    return (
      this.waitingBatches(session).find((turn) => turn.abort.signal.aborted) ??
      session.turn
    )?.abort.signal;
  }

  private startTurn(session: AcpSession): PromptBatch {
    session.turn = {
      abort: new AbortController(),
      outcome: { message: null, refused: false },
      prompts: new Map(),
    };
    return session.turn;
  }

  async cancel(params: CancelNotification): Promise<void> {
    const session = this.sessions.get(params.sessionId);
    const turn = session?.turn;
    if (!session || !turn) return;
    // A cancelled batch never takes another prompt, whatever it still holds:
    // a prompt sent now starts its own. What the batch still raises while
    // winding down — a permission request, an AskUser form — is told it was
    // cancelled through this signal.
    turn.abort.abort();
    session.turn = null;
    // A prompt whose message was never sent has no turn to wait for.
    this.endPrompts(
      session,
      turn,
      AgentTurnCompletionReason.Cancelled,
      (_, prompt) => prompt.delivery === PromptDelivery.Pending
    );
    if (turn.prompts.size === 0) return;
    // The daemon reports on every prompt it was sent, after the last update of
    // the turn that ran it, so that report is what ends a sent prompt.
    const held = [...turn.prompts];
    for (const [messageId] of held) session.endedTurns.set(messageId, turn);
    // A failed interrupt is no proof the turn stopped, so the prompts keep
    // waiting for its report; a close, logout, dispose or process exit still
    // ends them.
    const interrupt = (async () => {
      try {
        const controller = await this.ensureController();
        await controller.interruptSession(params.sessionId);
      } catch (error) {
        logWarn('[Daemon] ACP failed to cancel session', {
          cause: error,
          sessionId: params.sessionId,
        });
      }
    })();
    const cancelled: Promise<void> = Promise.all([
      interrupt,
      ...held.map(([, prompt]) => prompt.settled),
    ]).then(() => {
      if (session.cancelPending === cancelled) session.cancelPending = null;
    });
    session.cancelPending = cancelled;
    await interrupt;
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
    update: SettingsUpdate
  ): Promise<void> {
    const controller = await this.ensureController();
    // enqueueSettingsRequest runs one request of a session at a time, so
    // this list is the only one open.
    const held: ReceivedReport[] = [];
    session.heldSettingsReports = held;
    try {
      await controller.updateSessionSettings(session.sessionId, update);
    } catch (error) {
      throw toRequestError(error, session.sessionId);
    } finally {
      session.heldSettingsReports = null;
      // Held in the order the session's state took them: a load reply as
      // the controller emitted it, the daemon's answer, which can clamp a
      // requested value, and last the settle the state publishes for a
      // request the daemon did not answer.
      this.enqueueUpdate(session, () => this.applySettings(session, held));
      await session.updates;
    }
  }

  async setSessionModel(
    params: SetSessionModelRequest
  ): Promise<Record<string, never>> {
    const session = this.requireSession(params.sessionId);
    return this.enqueueSettingsRequest(session, async () => {
      await this.switchModel(session, {
        modelId: params.modelId,
        errorParams: { modelId: params.modelId },
        unrecognizedMessage: 'Model not recognized',
      });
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
          // The daemon re-clamps the reasoning effort for the new model and
          // reports both, so the config options sent at the settle carry them.
          await this.switchModel(session, {
            modelId: value,
            errorParams: { configId, value },
            unrecognizedMessage: `Invalid model: ${value}`,
          });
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
