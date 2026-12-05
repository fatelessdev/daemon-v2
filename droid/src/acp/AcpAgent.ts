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
  DroidWorkingState,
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
import {
  ACP_AUTH_METHOD_API_KEY,
  ACP_AUTH_METHOD_API_KEY_LEGACY,
  ACP_AUTH_METHOD_CUSTOMER_PREM,
  ACP_AUTH_METHOD_DEVICE_PAIRING,
  SUBAGENT_VIEW_READ_ONLY_MESSAGE,
} from '@/acp/constants';
import {
  AcpForegroundState,
  resolveIntervalOutcome,
} from '@/acp/protocol/foregroundState';
import type { SetSessionModelRequest } from '@/acp/protocol/schemas';
import { AcpSessionUpdateTranslator } from '@/acp/protocol/sessionUpdates';
import {
  buildToolCallDescriptor,
  buildToolInputItems,
  extractImagesFromPrompt,
  formatPromptForExec,
} from '@/acp/protocol/translator';
import type {
  AcpIntervalOutcome,
  AcpIntervalResult,
  AcpPromptContentBlock,
  AcpPromptInput,
  AcpStateUpdate,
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
import type {
  AcpConfigOptionValue,
  AcpDevicePairingOptions,
  AcpEncodedUpdateFrame,
  AcpLoginContext,
  AcpMcpServerInput,
  AcpSessionUpdatePipeline,
  AcpWire,
  AvailableCommand,
  CloseSessionOutcome,
} from '@/acp/types';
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
import { getSessionInUseMessage } from '@/services/daemon/daemonErrorMessages';
import { ChildSessionNotificationKind } from '@/services/daemon/enums';
import { classifyChildSessionNotification } from '@/services/daemon/processExitNotifications';
import { holdSessionHost } from '@/services/daemon/sessionHostExclusion';
import type { SameProcessDaemonConnection } from '@/services/daemon/types';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  getTaskInvocation,
  getTaskInvocationByChildSessionId,
} from '@/services/task-invocations/taskInvocationStore';
import type { TaskInvocationState } from '@/services/task-invocations/types';
import { computeLastCallCompactionTokens } from '@/utils/contextUsage';
import {
  InvalidSessionListCursorError,
  SessionNotFoundError as TranscriptNotFoundError,
} from '@/utils/errors';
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
  /** Resolves once the daemon inserts the user message into the conversation. */
  admit: () => void;
  admitted: Promise<void>;
}

/**
 * Tracks an ACP v2 `session/prompt` idempotency key within a live session so
 * sequential and concurrent retries reuse the same insertion instead of
 * inserting a second user message.
 */
type IdempotencyEntry =
  | {
      state: 'in_flight';
      promise: Promise<{ messageId: string }>;
      abort: AbortController;
      activeCallers: number;
    }
  | {
      state: 'admitted';
      messageId: string;
    };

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
  updatePipeline: AcpSessionUpdatePipeline;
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
  /** Runtime-fact foreground state reducer and single interval outcome. */
  foreground: AcpForegroundState;
  /**
   * Unstarted submission errors keyed by `turnId` (e.g. queued prompt failed
   * during worker shutdown or rejected before opening a turn), kept separate
   * from `foreground` so they never overwrite an active foreground turn's error.
   */
  submissionErrors: Map<string, AcpIntervalOutcome>;
  /**
   * Bounded fallback timer armed when an active non-compaction interval sees
   * `Idle` without `AGENT_TURN_COMPLETED` (e.g. an older worker predating
   * `synthetic` rest pulses or an already-persisted duplicate outcome).
   */
  idleFallbackTimer: ReturnType<typeof setTimeout> | null;
  /** In-flight and admitted ACP v2 prompt idempotency entries by opaque key. */
  idempotencyKeys: Map<string, IdempotencyEntry>;
  /** Aborted when the session closes so dialogs raised outside a turn cancel too. */
  closeAbort: AbortController;
  /** True once the initial create/load/resume response has been prepared for the client. */
  published: boolean;
  /** Immediate-release callbacks for active `holdUpdatesUntilResponse` barriers. */
  updateHoldReleases: Set<() => void>;
}

type ExistingAuthResult =
  | { status: 'authenticated' }
  | { status: 'logged_out' }
  | { status: 'customer_prem_login_required' }
  | { status: 'unauthenticated' };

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

/** What a pending session request saw before it awaited auth or the daemon. */
interface SessionEpoch {
  auth: number;
  daemon: number;
  closes: number;
}

const SESSION_LIST_PAGE_SIZE = 50;

/**
 * Maximum wait after a non-compaction `Idle` working state before closing an
 * active interval that received no `AGENT_TURN_COMPLETED` (for example, an
 * older worker predating `synthetic` pulses or a deduplicated turn outcome).
 */
const IDLE_COMPLETION_FALLBACK_MS = 500;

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

/**
 * Projects a protocol-neutral foreground interval outcome into an ACP v1
 * `session/prompt` response or JSON-RPC error.
 */
function projectIntervalResult(
  sessionId: string,
  result: AcpIntervalResult
): PromptResponse | RequestError {
  if (result.stopReason === 'error') {
    return RequestError.internalError(
      { sessionId, reason: result.error.reason },
      result.error.message
    );
  }
  return { stopReason: result.stopReason };
}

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

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'AbortError'
  );
}

function toRequestError(
  error: unknown,
  sessionNotFoundError: (id: string) => Error,
  sessionId?: string
): unknown {
  if (error instanceof RequestError) return error;
  if (sessionId !== undefined && error instanceof SessionNotFoundError) {
    return sessionNotFoundError(sessionId);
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
    // A session another process hosts: the editor is told which.
    const inUse = getSessionInUseMessage(error);
    if (inUse !== undefined) {
      return new RequestError(error.error.code, inUse, error.error.data);
    }
    if (
      sessionId !== undefined &&
      error.error.code === JsonRpcErrorCode.ENTITY_NOT_FOUND
    ) {
      return sessionNotFoundError(sessionId);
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

export function getAcpAgentInfo() {
  return {
    name: packageJson.name,
    title: 'Factory Droid',
    version: packageJson.version,
  };
}

export function getAcpAuthMethodCatalog(): Array<{
  id: string;
  name: string;
  description: string;
}> {
  return getRuntimeAuthConfig().deployment?.kind === 'customer-prem'
    ? [
        {
          id: ACP_AUTH_METHOD_CUSTOMER_PREM,
          name: getI18n().t('common:deploymentLogin.customer'),
          description: customerLoginRequiredMessage(),
        },
      ]
    : [
        {
          id: ACP_AUTH_METHOD_DEVICE_PAIRING,
          name: 'Login',
          description:
            'Authenticate with Factory using a device pairing code in your browser.',
        },
        {
          id: ACP_AUTH_METHOD_API_KEY,
          name: 'Factory API Key',
          description:
            'Authenticate using a Factory API key set in the FACTORY_API_KEY environment variable.',
        },
      ];
}

/**
 * The editor's name and version from initialize, cut to a fixed length because
 * the editor chooses them. The rest of `clientInfo` is not logged.
 */
const MAX_V2_PERMISSION_TITLE_LENGTH = 220;
const MAX_V2_PERMISSION_DETAIL_LENGTH = 200;

function formatV2PermissionInputDetail(
  toolName: string,
  input: Record<string, unknown>,
  title: string
): string | undefined {
  const items = buildToolInputItems(toolName, input);
  if (!items || items.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of items) {
    if (item.type === 'diff') {
      parts.push(`diff: ${item.path}`);
    } else if (item.type === 'text') {
      const trimmed = item.text.trim();
      if (trimmed && trimmed !== title && !title.includes(trimmed)) {
        parts.push(truncateString(trimmed, MAX_V2_PERMISSION_DETAIL_LENGTH));
      }
    }
  }
  return parts.length > 0 ? parts.join(' | ') : undefined;
}

/**
 * Builds the ACP v2 `session/request_permission` title and description for a
 * permission request. For multi-tool batches, every tool in `toolUses` is
 * disclosed in both `title` and `description` so approving the batch never
 * authorizes an undisclosed operation.
 */
function buildPermissionPromptSummary(
  toolUses: PendingPermission['toolUses'],
  cwd: string | undefined
): { title: string; description?: string } {
  const entries = toolUses.map((entry) => {
    const descriptor = buildToolCallDescriptor(
      entry.toolUse.name,
      entry.toolUse.input,
      cwd
    );
    const detail = formatV2PermissionInputDetail(
      entry.toolUse.name,
      entry.toolUse.input,
      descriptor.title
    );
    return { title: descriptor.title, detail };
  });
  if (entries.length === 1) {
    const [single] = entries;
    return {
      title: single.title,
      ...(single.detail !== undefined && { description: single.detail }),
    };
  }
  const joinedTitles = entries.map((entry) => entry.title).join('; ');
  const summary =
    joinedTitles.length > MAX_V2_PERMISSION_TITLE_LENGTH
      ? `${joinedTitles.slice(0, MAX_V2_PERMISSION_TITLE_LENGTH - 3)}...`
      : joinedTitles;
  const description = entries
    .map(
      (entry, index) =>
        `${index + 1}. ${entry.title}${entry.detail ? `\n   ${entry.detail}` : ''}`
    )
    .join('\n');
  return {
    title: `${entries.length} actions: ${summary}`,
    description,
  };
}

export function toClientInfoLogFields(
  clientInfo:
    | { name?: string | null; version?: string | null }
    | null
    | undefined
): {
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

function deliverV1Frame(
  connection: AgentContext,
  sessionId: string,
  frame: AcpV1SessionUpdateFrame
): Promise<void> {
  if (frame.kind === 'retract_message') {
    return connection.notify('_factory/message_retracted', {
      sessionId,
      messageId: frame.messageId,
    });
  }
  return connection.notify('session/update', {
    sessionId,
    update: frame.update,
  });
}

/**
 * Binds an ACP v1 SDK `AgentContext` to the protocol-neutral `AcpWire` port
 * consumed by `AcpAgent`.
 */
export function createV1AcpWire(connection: AgentContext): AcpWire {
  return {
    protocolVersion: 1,
    createSessionUpdatePipeline({ sessionId, terminalOutput, readOnly }) {
      const encoder = new AcpV1SessionUpdateEncoder({
        terminalOutput,
        echoLiveUserText: readOnly,
      });
      return {
        encode: (event) =>
          encoder.encode(event).map((frame): AcpEncodedUpdateFrame => ({
            kind: frame.kind,
            logType:
              frame.kind === 'retract_message'
                ? undefined
                : frame.update.sessionUpdate,
            deliver: () => deliverV1Frame(connection, sessionId, frame),
          })),
      };
    },
    async sendUrlElicitation(params, signal) {
      const result = await connection.request(
        'elicitation/create',
        { mode: 'url', ...params },
        { cancellationSignal: signal, stopWaitingOnCancel: true }
      );
      return { accepted: CreateElicitationResponse.isAccept(result) };
    },
    async completeElicitation(elicitationId) {
      await connection.notify('elicitation/complete', { elicitationId });
    },
    requestPermission(params, signal) {
      return connection.request(
        'session/request_permission',
        {
          sessionId: params.sessionId,
          options: params.options,
          toolCall: params.toolCall,
        },
        {
          cancellationSignal: signal,
        }
      );
    },
    requestFormElicitation(params, signal) {
      return connection.request('elicitation/create', params, {
        cancellationSignal: signal,
      });
    },
    notifyAuthStatusUpdate(status) {
      return connection.notify('auth/status_update', status);
    },
    notifyStateUpdate() {
      return Promise.resolve();
    },
    terminalTextEligible({ promptsSettled }) {
      return promptsSettled;
    },
    sessionNotFoundError(sessionId) {
      return RequestError.invalidParams(
        { sessionId },
        'Unknown session identifier'
      );
    },
    subagentReadOnlyError(sessionId) {
      return RequestError.invalidRequest(
        { sessionId },
        SUBAGENT_VIEW_READ_ONLY_MESSAGE
      );
    },
  };
}
export class AcpAgent {
  private clientCapabilities: ClientCapabilities = {};

  private clientInfoLogFields: ReturnType<typeof toClientInfoLogFields> = {};

  private authenticationPromise?: Promise<string>;

  private readonly lifetimeAbort = new AbortController();

  private authAbortController = new AbortController();

  private authGeneration = 0;

  private readonly activeAuthOperations = new Set<Promise<unknown>>();

  private logoutPromise: Promise<void> | null = null;

  /**
   * Set after an explicit ACP v2 `auth/logout` so subsequent session requests
   * require a fresh `auth/login` instead of silently reusing `FACTORY_API_KEY`.
   */
  private explicitlyLoggedOut = false;

  private readonly sessions = new Map<string, AcpSession>();

  /**
   * In-flight session closes keyed by `sessionId`. Tracks the shared close
   * settlement promise for concurrent callers alongside whether the closing
   * registration still drains final foreground updates and flushes held usage.
   */
  private readonly closing = new Map<
    string,
    {
      session: AcpSession;
      done: Promise<void>;
      drains: boolean;
      flushHeldUsage: boolean;
    }
  >();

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

  private readonly wire: AcpWire;

  constructor(wire: AcpWire) {
    this.wire = wire;
  }

  private toRequestError(error: unknown, sessionId?: string): unknown {
    return toRequestError(
      error,
      (id) => this.wire.sessionNotFoundError(id),
      sessionId
    );
  }

  /**
   * Mirrors client info and elicitation capabilities onto the shared session
   * engine when the connected protocol face handles `initialize` itself.
   */
  setClientContext(
    info: { name?: string | null; version?: string | null } | null | undefined,
    capabilities?: {
      elicitation?: { url?: unknown; form?: unknown } | null;
    } | null
  ): void {
    this.clientInfoLogFields = toClientInfoLogFields(info);
    const elicitation = {
      ...(capabilities?.elicitation?.url != null && { url: {} }),
      ...(capabilities?.elicitation?.form != null && { form: {} }),
    };
    this.clientCapabilities = {
      ...(Object.keys(elicitation).length > 0 && { elicitation }),
    };
  }

  private protocolLogFields(): { protocolVersion: string } {
    return {
      protocolVersion: String(this.wire.protocolVersion),
    };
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

  private assertAuthGeneration(
    generation: number,
    authSignal?: AbortSignal,
    data?: Record<string, unknown>
  ): void {
    if (generation !== this.authGeneration || authSignal?.aborted) {
      throw RequestError.authRequired(
        data,
        'Authentication was cancelled by logout.'
      );
    }
  }

  private async commitAuthenticatedToken(
    token: string,
    generation: number,
    authSignal?: AbortSignal,
    data?: Record<string, unknown>
  ): Promise<void> {
    this.assertAuthGeneration(generation, authSignal, data);
    this.explicitlyLoggedOut = false;
    await this.applyAuthenticatedToken(token);
    this.assertAuthGeneration(generation, authSignal, data);
  }

  /**
   * Runs one login flow from credential acquisition through token commit under
   * a single logout fence so concurrent `logout` aborts and drains it before
   * clearing credentials and a stale acquisition can never commit.
   */
  async runLogin(
    methodId: string,
    acquire: (context: AcpLoginContext) => Promise<string | null>,
    options?: { log?: boolean }
  ): Promise<void> {
    if (options?.log !== false) {
      logInfo('[Daemon] ACP authenticate called', {
        method: methodId,
        ...this.protocolLogFields(),
      });
    }
    while (this.logoutPromise) {
      await this.logoutPromise.catch(() => {});
    }
    const generation = this.authGeneration;
    const authSignal = this.authAbortController.signal;
    const errorData = { methodId };
    const operation = (async () => {
      const loginContext: AcpLoginContext = {
        authSignal,
        explicitlyLoggedOut: this.explicitlyLoggedOut,
        checkCustomerPrem: async () => {
          const config = getRuntimeAuthConfig();
          if (config.airgapEnabled || config.apiKey?.trim()) {
            const token = await getAuthToken(config);
            this.assertAuthGeneration(generation, authSignal, errorData);
            if (!token) {
              await this.syncAuthStatus();
            }
            return token;
          }
          const snapshot = await getCustomerPremAuthSnapshot(config);
          this.assertAuthGeneration(generation, authSignal, errorData);
          if (!snapshot?.activeOrganizationId) {
            await this.syncAuthStatus();
            return null;
          }
          return snapshot.accessToken;
        },
        pairDevice: (pairingOptions) =>
          this.pairDeviceWithinLogin(
            authSignal,
            generation,
            methodId,
            pairingOptions
          ),
      };
      const token = await acquire(loginContext);
      this.assertAuthGeneration(generation, authSignal, errorData);
      if (token !== null) {
        await this.commitAuthenticatedToken(
          token,
          generation,
          authSignal,
          errorData
        );
      }
    })();
    this.activeAuthOperations.add(operation);
    try {
      await operation;
    } finally {
      this.activeAuthOperations.delete(operation);
    }
  }

  /**
   * Checks whether usable credentials already exist and commits them under the
   * logout fence without starting interactive login flows.
   */
  private async checkExistingAuth(options?: {
    allowAfterExplicitLogout?: boolean;
  }): Promise<ExistingAuthResult> {
    while (this.logoutPromise) {
      await this.logoutPromise.catch(() => {});
    }
    const entryAuthGeneration = this.authGeneration;
    if (this.explicitlyLoggedOut && !options?.allowAfterExplicitLogout) {
      return { status: 'logged_out' };
    }
    const config = getRuntimeAuthConfig();
    if (
      config.deployment?.kind === 'customer-prem' &&
      !config.airgapEnabled &&
      !config.apiKey?.trim()
    ) {
      const snapshot = await getCustomerPremAuthSnapshot(config);
      this.assertAuthGeneration(entryAuthGeneration);
      if (!snapshot?.activeOrganizationId) {
        await this.syncAuthStatus();
        return { status: 'customer_prem_login_required' };
      }
      await this.commitAuthenticatedToken(
        snapshot.accessToken,
        entryAuthGeneration
      );
      return { status: 'authenticated' };
    }
    const token = await getAuthToken(config);
    this.assertAuthGeneration(entryAuthGeneration);
    if (token) {
      await this.commitAuthenticatedToken(token, entryAuthGeneration);
      return { status: 'authenticated' };
    }
    await this.syncAuthStatus();
    return { status: 'unauthenticated' };
  }

  private async ensureAuthenticated(
    context?: AcpRequestContext,
    options?: { allowAfterExplicitLogout?: boolean }
  ): Promise<void> {
    const auth = await this.checkExistingAuth(options);
    if (auth.status === 'authenticated') {
      return;
    }
    if (auth.status === 'logged_out') {
      throw RequestError.authRequired(
        undefined,
        'Logged out. Call auth/login to authenticate.'
      );
    }
    if (auth.status === 'customer_prem_login_required') {
      throw RequestError.authRequired(
        undefined,
        customerLoginRequiredMessage()
      );
    }

    if (context && this.clientCapabilities.elicitation?.url) {
      try {
        await this.runLogin(
          ACP_AUTH_METHOD_DEVICE_PAIRING,
          ({ pairDevice }) => pairDevice({ context, completeAlways: true }),
          { log: false }
        );
      } catch (error) {
        throw this.toRequestError(error);
      }
      return;
    }

    // Best-effort: include a device pairing code in the authRequired message.
    // Cache the device code to avoid issuing new codes on every request.
    const config = getRuntimeAuthConfig();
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

  private async pairDeviceWithinLogin(
    authSignal: AbortSignal,
    generation: number,
    methodId: string,
    options?: AcpDevicePairingOptions
  ): Promise<string | null> {
    const contextSignal = options?.context?.signal;
    const signals: AbortSignal[] = [this.lifetimeAbort.signal, authSignal];
    if (contextSignal) {
      signals.push(contextSignal);
    }
    const signal = AbortSignal.any(signals);
    try {
      signal.throwIfAborted();
      if (options?.context && this.clientCapabilities.elicitation?.url) {
        const context = options.context;
        this.authenticationPromise ??= this.authenticateWithElicitation(
          context,
          signal,
          authSignal,
          generation,
          { completeAlways: options.completeAlways }
        ).finally(() => {
          this.authenticationPromise = undefined;
        });
        return await this.authenticationPromise;
      }

      const config = getRuntimeAuthConfig();
      // Reuse the device code from ensureAuthenticated() so the code
      // shown to the user matches the one opened in the browser.
      const cachedAuth = this.isPendingDeviceAuthValid()
        ? (this.pendingDeviceAuth ?? undefined)
        : undefined;
      this.pendingDeviceAuth = null;
      this.pendingDeviceAuthTimestamp = null;

      const flow = loginWithDeviceCode(config, cachedAuth, signal);
      let browserOpened = false;
      for await (const status of flow) {
        signal.throwIfAborted();
        if (status.type === 'pending' && !browserOpened) {
          browserOpened = true;
          const opened = await openBrowser(status.verificationUriComplete);
          if (!opened && options?.onBrowserOpenFailed) {
            options.onBrowserOpenFailed({
              verificationUri: status.verificationUri,
              userCode: status.userCode,
            });
          }
        }
      }

      this.assertAuthGeneration(generation, authSignal, { methodId });
      return await getAuthToken(config);
    } catch (error) {
      if (authSignal.aborted && !contextSignal?.aborted) {
        throw RequestError.authRequired(
          { methodId },
          'Authentication was cancelled by logout.'
        );
      }
      if (isAbortError(error) && contextSignal?.aborted) {
        throw RequestError.requestCancelled();
      }
      throw error;
    }
  }

  private async authenticateWithElicitation(
    context: AcpRequestContext,
    signal: AbortSignal,
    authSignal: AbortSignal,
    generation: number,
    options?: { completeAlways?: boolean }
  ): Promise<string> {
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
    let externalFlowStarted = false;
    try {
      const { accepted } = await this.wire.sendUrlElicitation(
        {
          requestId: context.requestId,
          elicitationId,
          message: 'Sign in to Factory to continue this Droid thread.',
          url: auth.verification_uri_complete,
        },
        signal
      );
      signal.throwIfAborted();
      if (!accepted) {
        throw RequestError.authRequired(
          undefined,
          'Sign-in was cancelled. Retry to sign in.'
        );
      }
      externalFlowStarted = true;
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
      this.assertAuthGeneration(generation, authSignal);
      return await getAuthTokenOrThrow(getRuntimeAuthConfig());
    } finally {
      if (options?.completeAlways || externalFlowStarted) {
        try {
          await this.wire.completeElicitation(elicitationId);
        } catch (error) {
          logWarn('[Daemon] ACP failed to send elicitation/complete', {
            cause: error,
          });
        }
      }
    }
  }

  async authenticate(
    params: AuthenticateRequest,
    context?: AcpRequestContext
  ): Promise<void> {
    const config = getRuntimeAuthConfig();
    await this.runLogin(params.methodId, async (login) => {
      if (config.deployment?.kind === 'customer-prem') {
        const token = await login.checkCustomerPrem();
        if (!token) {
          throw RequestError.authRequired(
            undefined,
            customerLoginRequiredMessage()
          );
        }
        return token;
      }

      if (
        params.methodId === ACP_AUTH_METHOD_API_KEY ||
        params.methodId === ACP_AUTH_METHOD_API_KEY_LEGACY
      ) {
        const token = await getAuthToken(config);
        if (!token) {
          throw RequestError.internalError(
            { methodId: params.methodId },
            'API key authentication failed: No authentication available. Set FACTORY_API_KEY or login.'
          );
        }
        return token;
      }

      if (params.methodId === ACP_AUTH_METHOD_DEVICE_PAIRING) {
        const existingToken = await getAuthToken(config);
        if (existingToken) {
          return existingToken;
        }

        try {
          return await login.pairDevice({
            context,
            completeAlways: true,
          });
        } catch (error) {
          if (error instanceof RequestError) {
            throw error;
          }
          const message =
            error instanceof Error ? error.message : 'Authentication failed';
          throw RequestError.internalError(
            { methodId: params.methodId },
            `Device authentication failed: ${message}`
          );
        }
      }

      throw RequestError.invalidParams(
        { method: params.methodId },
        `Unknown authentication method: ${params.methodId}`
      );
    });
  }

  /**
   * Remove the stored credentials. In-flight auth flows are aborted and drained
   * and the daemon and its sessions close before signing out, so stale polling
   * cannot persist credentials after logout.
   */
  async logout(
    _params: LogoutRequest,
    options?: { blockAmbientAuth?: boolean }
  ): Promise<LogoutResponse> {
    const runLogout = async () => {
      const config = getRuntimeAuthConfig();
      if (config.deployment?.kind === 'customer-prem') {
        assertAuthChangesAllowed();
      }
      this.authGeneration += 1;
      this.authAbortController.abort();
      this.authAbortController = new AbortController();
      if (options?.blockAmbientAuth) {
        this.explicitlyLoggedOut = true;
      }
      await Promise.allSettled([...this.activeAuthOperations]);
      await this.closeDaemon();
      await signOut(config);
      this.authToken = null;
      this.hasReloadedOrgSettingsForAuth = false;
      this.pendingDeviceAuth = null;
      this.pendingDeviceAuthTimestamp = null;
      logInfo('[Daemon] ACP logged out');
      await this.syncAuthStatus();
    };
    const chained = (this.logoutPromise ?? Promise.resolve()).then(
      runLogout,
      runLogout
    );
    this.logoutPromise = chained;
    try {
      await chained;
    } finally {
      if (this.logoutPromise === chained) {
        this.logoutPromise = null;
      }
    }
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
      await this.wire.notifyAuthStatusUpdate(status);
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
      throw this.toRequestError(error);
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
    for (const session of sessions) {
      this.clearIdleFallbackTimer(session);
      session.closeAbort.abort();
    }
    for (const entry of this.closing.values()) {
      this.clearIdleFallbackTimer(entry.session);
      entry.session.closeAbort.abort();
    }
    this.sessions.clear();
    this.closing.clear();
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
    this.authGeneration += 1;
    this.authAbortController.abort();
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
    const { updatePipeline, translator } = this.createSessionUpdates(
      sessionId,
      () =>
        this.sessions.get(sessionId)?.cwd ??
        this.drainingSession(sessionId)?.cwd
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
      updatePipeline,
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
      foreground: new AcpForegroundState(),
      submissionErrors: new Map(),
      idleFallbackTimer: null,
      idempotencyKeys: new Map(),
      closeAbort: new AbortController(),
      published: false,
      updateHoldReleases: new Set(),
    };
    const priorClose = this.closing.get(sessionId);
    if (priorClose) {
      priorClose.drains = false;
    }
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

  private createSessionUpdatePipeline(
    sessionId: string,
    readOnly: boolean
  ): AcpSessionUpdatePipeline {
    return this.wire.createSessionUpdatePipeline({
      sessionId,
      terminalOutput: this.clientCapabilities._meta?.terminal_output === true,
      readOnly,
    });
  }

  private async deliverUpdateFrames(
    frames: ReadonlyArray<AcpEncodedUpdateFrame>,
    isOpen?: () => boolean
  ): Promise<void> {
    for (const frame of frames) {
      if (isOpen && !isOpen()) continue;
      await frame.deliver();
    }
  }

  private createSessionUpdates(
    sessionId: string,
    getCwd: () => string | undefined,
    { readOnly = false }: { readOnly?: boolean } = {}
  ): {
    updatePipeline: AcpSessionUpdatePipeline;
    translator: AcpSessionUpdateTranslator;
  } {
    const updatePipeline = this.createSessionUpdatePipeline(
      sessionId,
      readOnly
    );
    const translator: AcpSessionUpdateTranslator =
      new AcpSessionUpdateTranslator(
        async (event) => {
          // Encode before gating so encoder state (paragraph breaks) advances
          // even when a frame is dropped for a closed translator.
          for (const frame of updatePipeline.encode(event)) {
            // A replay or notification still queued when its session or view
            // closed, or that an older view of a reopened child started, must
            // not reach the client.
            if (!this.isOpenTranslator(sessionId, translator)) continue;
            try {
              await frame.deliver();
            } catch (error) {
              logWarn(
                frame.kind === 'retract_message'
                  ? '[Daemon] ACP failed to send message retraction'
                  : '[Daemon] ACP failed to send session update',
                frame.kind === 'retract_message'
                  ? { cause: error }
                  : { cause: error, type: frame.logType }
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
    return { updatePipeline, translator };
  }

  private drainingSession(sessionId: string): AcpSession | undefined {
    const entry = this.closing.get(sessionId);
    return entry?.drains ? entry.session : undefined;
  }

  private isSessionDeliverable(session: AcpSession): boolean {
    return (
      this.sessions.get(session.sessionId) === session ||
      this.drainingSession(session.sessionId) === session
    );
  }

  private isOpenTranslator(
    sessionId: string,
    translator: AcpSessionUpdateTranslator
  ): boolean {
    return (
      this.sessions.get(sessionId)?.translator === translator ||
      this.drainingSession(sessionId)?.translator === translator ||
      this.subagentViews.get(sessionId)?.translator === translator
    );
  }

  private sessionEpoch(sessionId: string): SessionEpoch {
    return {
      auth: this.authGeneration,
      daemon: this.daemonGeneration,
      closes: this.sessionCloses.get(sessionId) ?? 0,
    };
  }

  private isCurrentEpoch(epoch: SessionEpoch, sessionId: string): boolean {
    const current = this.sessionEpoch(sessionId);
    return (
      epoch.auth === current.auth &&
      epoch.daemon === current.daemon &&
      epoch.closes === current.closes
    );
  }

  /**
   * A session request that was waiting on auth or the daemon when logout or
   * session/close invalidated it must not register it again: logout has
   * incremented authGeneration and stopped the controller, and the client has
   * already closed the session.
   */
  private assertSessionEpoch(epoch: SessionEpoch, sessionId: string): void {
    if (this.isCurrentEpoch(epoch, sessionId)) return;
    if (epoch.daemon === this.daemonGeneration) {
      this.assertAuthGeneration(epoch.auth, undefined, { sessionId });
    }
    throw RequestError.internalError(
      { sessionId },
      epoch.daemon === this.daemonGeneration
        ? 'The session was closed before it was ready'
        : 'Logout stopped the daemon before the session was ready'
    );
  }

  private requireSession(sessionId: string): AcpSession {
    if (this.subagentViews.has(sessionId)) {
      throw this.wire.subagentReadOnlyError(sessionId);
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw this.wire.sessionNotFoundError(sessionId);
    }
    return session;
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
    const session =
      this.sessions.get(sessionId) ?? this.drainingSession(sessionId);
    if (!session) {
      const view = this.subagentViews.get(sessionId);
      if (view) {
        this.enqueueUpdate(view, () =>
          view.translator.handleNotification(notification)
        );
      }
      return;
    }

    if (
      notification.type === SessionNotificationType.DROID_WORKING_STATE_CHANGED
    ) {
      this.handleWorkingStateChanged(session, notification.newState, {
        synthetic: notification.synthetic,
      });
    }

    const admittedPrompts = this.admitCreatedMessagePrompts(
      session,
      notification
    );

    this.enqueueUpdate(session, () =>
      session.translator.handleNotification(notification)
    );
    for (const prompt of admittedPrompts) {
      prompt.admit();
    }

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
        (!session.turn && !session.foreground.isActive) ||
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
    const session =
      this.sessions.get(sessionId) ?? this.drainingSession(sessionId);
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
      let result: PromptResponse | RequestError;
      if (turn.abort.signal.aborted) {
        result = { stopReason: 'cancelled' };
      } else if (reason === undefined) {
        result = RequestError.internalError(
          { sessionId: session.sessionId },
          'The prompt was not sent: the daemon discarded it before running it'
        );
      } else {
        const built = resolveIntervalOutcome(
          { message: reason, refused: false },
          AgentTurnCompletionReason.Error
        );
        if (
          built.agentText !== null &&
          this.wire.terminalTextEligible({
            intervalVisible: false,
            promptsSettled: true,
          })
        ) {
          const agentText = built.agentText;
          this.enqueueUpdate(session, () =>
            session.translator.sendAgentText(agentText)
          );
        }
        result = projectIntervalResult(session.sessionId, built);
      }
      prompt.settle(result);
      this.detachBatchIfEmpty(session, turn);
    }
  }

  /**
   * One rule for when a batch stops owning the session: once it holds no
   * prompt, the next prompt starts a new batch, and a completion that names a
   * turn in the old one can no longer reach it. Also clears any latched
   * pre-start cancel once no prompt waits while the session is still idle.
   */
  private detachBatchIfEmpty(session: AcpSession, turn: PromptBatch): void {
    if (turn.prompts.size === 0 && session.turn === turn) session.turn = null;
    session.foreground.syncWaitingPrompts(
      this.waitingBatches(session).length > 0
    );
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

  /**
   * Matches a `CREATE_MESSAGE` notification to any waiting prompt whose
   * message was just inserted into the conversation, promoting it to
   * `Admitted`. A refusal notice is persisted under its own id with no
   * request id, so it matches nothing here and settles from the hand-back.
   */
  private admitCreatedMessagePrompts(
    session: AcpSession,
    notification: DaemonNotification
  ): TurnPrompt[] {
    if (notification.type !== SessionNotificationType.CREATE_MESSAGE) {
      return [];
    }
    const admitted = new Set<TurnPrompt>();
    for (const id of [notification.message.id, notification.requestId]) {
      const prompt =
        id === undefined
          ? undefined
          : this.findBatch(session, id)?.prompts.get(id);
      if (prompt && prompt.delivery !== PromptDelivery.Admitted) {
        prompt.delivery = PromptDelivery.Admitted;
        admitted.add(prompt);
      }
    }
    return [...admitted];
  }

  private enqueueStateUpdate(
    session: AcpSession,
    update: AcpStateUpdate
  ): void {
    if (!this.isSessionDeliverable(session)) return;
    this.enqueueUpdate(session, async () => {
      if (!this.isSessionDeliverable(session)) return;
      await this.wire.notifyStateUpdate(session.sessionId, update);
    });
  }

  private clearIdleFallbackTimer(session: AcpSession): void {
    if (session.idleFallbackTimer !== null) {
      clearTimeout(session.idleFallbackTimer);
      session.idleFallbackTimer = null;
    }
  }

  private armIdleFallbackTimer(session: AcpSession): void {
    if (session.idleFallbackTimer !== null) return;
    const timer = setTimeout(() => {
      if (session.idleFallbackTimer === timer) {
        session.idleFallbackTimer = null;
      }
      if (!this.isSessionDeliverable(session) || !session.foreground.isActive) {
        return;
      }
      this.finalizeInterval(session, session.foreground.inferIdleReason());
    }, IDLE_COMPLETION_FALLBACK_MS);
    timer.unref?.();
    session.idleFallbackTimer = timer;
  }

  private handleWorkingStateChanged(
    session: AcpSession,
    newState: DroidWorkingState,
    options?: { synthetic?: boolean }
  ): void {
    const transition = session.foreground.workingStateChanged(
      newState,
      options
    );
    switch (transition.kind) {
      case 'updates':
        if (newState !== DroidWorkingState.Idle && !options?.synthetic) {
          this.clearIdleFallbackTimer(session);
        }
        for (const update of transition.updates) {
          this.enqueueStateUpdate(session, update);
        }
        break;
      case 'completes':
        this.clearIdleFallbackTimer(session);
        this.finalizeInterval(session, transition.reason);
        break;
      case 'idle_without_completion':
        this.armIdleFallbackTimer(session);
        break;
      default:
        break;
    }
  }

  /**
   * Finalizes the active foreground interval once, producing the single
   * semantic `AcpIntervalResult` shared by v1 prompt settlement and v2
   * `state_update: idle`, emitting any error/refusal text, flushing held usage,
   * and enqueueing the terminal `idle` state update in FIFO order.
   */
  private finalizeInterval(
    session: AcpSession,
    reason: AgentTurnCompletionReason,
    options: {
      overrideCancelled?: boolean;
      suppressAgentText?: boolean;
      hadSettledPrompts?: boolean;
    } = {}
  ): AcpIntervalResult {
    this.clearIdleFallbackTimer(session);
    const { wasActive, idleUpdate, result } =
      session.foreground.completeInterval(reason, {
        overrideCancelled: options.overrideCancelled,
      });
    const emitAgentText =
      !options.suppressAgentText &&
      result.agentText !== null &&
      this.wire.terminalTextEligible({
        intervalVisible: wasActive,
        promptsSettled: options.hadSettledPrompts ?? false,
      });
    if (emitAgentText) {
      const agentText = result.agentText;
      this.enqueueUpdate(session, () =>
        session.translator.sendAgentText(agentText)
      );
    }
    if (idleUpdate) {
      // A call that never committed its spend still held its context size.
      const closingEntry = this.closing.get(session.sessionId);
      if (
        this.sessions.get(session.sessionId) === session ||
        (closingEntry?.session === session &&
          closingEntry.drains &&
          closingEntry.flushHeldUsage)
      ) {
        this.enqueueUsageUpdate(session);
      }
      this.enqueueStateUpdate(session, idleUpdate);
    }
    return result;
  }

  private trackTurnCompletion(
    session: AcpSession,
    notification: DaemonNotification
  ): void {
    if (notification.type === SessionNotificationType.CREATE_MESSAGE) {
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
    if (notification.type === SessionNotificationType.ERROR) {
      const refused = isContentModerationError(
        notification.error ?? { message: notification.message }
      );
      if (notification.unstarted) {
        if (notification.turnId !== undefined) {
          session.submissionErrors.set(notification.turnId, {
            message: notification.message,
            refused,
          });
        }
        return;
      }
      session.foreground.recordError(notification.message, refused);
    }
    if (classification.kind !== ChildSessionNotificationKind.Terminal) return;
    const isTurnCompleted =
      notification.type === SessionNotificationType.AGENT_TURN_COMPLETED;
    this.settlePrompts(
      session,
      classification.processExit
        ? AgentTurnCompletionReason.ProcessExit
        : (classification.reason ?? AgentTurnCompletionReason.Error),
      isTurnCompleted ? notification.turnId : undefined,
      isTurnCompleted && notification.unstarted === true
    );
  }

  /**
   * Ends the prompts whose turn reached `reason` and finalizes the session's
   * single foreground interval outcome. A completion marked `unstarted`
   * settles only its named submission without touching an unrelated active
   * foreground turn. A foreground turn completion names the message that
   * started its turn: that prompt and the ones the turn folded into itself
   * end, and the rest wait for the turn that runs them next. A report naming
   * no turn ends every prompt the session waits on.
   */
  private settlePrompts(
    session: AcpSession,
    reason: AgentTurnCompletionReason,
    endedTurnId?: string,
    unstarted = false
  ): void {
    if (unstarted) {
      const submissionError =
        endedTurnId !== undefined
          ? session.submissionErrors.get(endedTurnId)
          : undefined;
      if (endedTurnId !== undefined) {
        session.submissionErrors.delete(endedTurnId);
      }
      if (endedTurnId === undefined) return;
      const turn = this.findBatch(session, endedTurnId);
      session.endedTurns.delete(endedTurnId);
      if (!turn?.prompts.has(endedTurnId)) return;
      const built = resolveIntervalOutcome(
        submissionError ?? { message: null, refused: false },
        turn.abort.signal.aborted ? AgentTurnCompletionReason.Cancelled : reason
      );
      if (
        built.agentText !== null &&
        this.wire.terminalTextEligible({
          intervalVisible: false,
          promptsSettled: true,
        })
      ) {
        const agentText = built.agentText;
        this.enqueueUpdate(session, () =>
          session.translator.sendAgentText(agentText)
        );
      }
      this.endPromptsWithResult(
        session,
        turn,
        projectIntervalResult(session.sessionId, built),
        (id) => id === endedTurnId
      );
      return;
    }
    if (endedTurnId === undefined) {
      const waiting = this.waitingBatches(session);
      const result = this.finalizeInterval(session, reason, {
        hadSettledPrompts: waiting.length > 0,
      });
      const v1Result = projectIntervalResult(session.sessionId, result);
      for (const turn of waiting) {
        const batchResult: PromptResponse | RequestError = turn.abort.signal
          .aborted
          ? { stopReason: 'cancelled' }
          : v1Result;
        this.endPromptsWithResult(session, turn, batchResult, () => true);
      }
      return;
    }
    session.submissionErrors.delete(endedTurnId);
    const turn = this.findBatch(session, endedTurnId);
    session.endedTurns.delete(endedTurnId);
    // Only a prompt refused as its own turn's opener is named by a report
    // after its hand-back, and the worker runs one queued message at a time,
    // so that report is the next turn report it sends. Once any turn reports,
    // a prompt that left its batch before then has nothing left to route.
    for (const [id, left] of session.endedTurns) {
      if (!left.prompts.has(id)) session.endedTurns.delete(id);
    }
    if (turn?.prompts.has(endedTurnId)) {
      const result = this.finalizeInterval(session, reason, {
        overrideCancelled: turn.abort.signal.aborted,
        hadSettledPrompts: true,
      });
      this.endPromptsWithResult(
        session,
        turn,
        projectIntervalResult(session.sessionId, result),
        (id, prompt) =>
          id === endedTurnId || prompt.delivery === PromptDelivery.Admitted
      );
      return;
    }
    if (turn) {
      // Late completion of a handed-back prompt: clear the interval outcome
      // (and close foreground state if active) without emitting duplicate
      // error text or touching queued prompts in the next turn.
      this.finalizeInterval(session, reason, { suppressAgentText: true });
      return;
    }
    // A turn no prompt started is running and may have folded prompts into
    // itself — a resumed turn or a background completion does — so the
    // prompts it admitted end with it.
    const admittedBatches = this.waitingBatches(session).filter((waiting) =>
      [...waiting.prompts.values()].some(
        (prompt) => prompt.delivery === PromptDelivery.Admitted
      )
    );
    const result = this.finalizeInterval(session, reason, {
      overrideCancelled:
        admittedBatches.length > 0 &&
        admittedBatches.every((waiting) => waiting.abort.signal.aborted),
      hadSettledPrompts: admittedBatches.length > 0,
    });
    const v1Result = projectIntervalResult(session.sessionId, result);
    for (const waiting of admittedBatches) {
      const batchResult: PromptResponse | RequestError = waiting.abort.signal
        .aborted
        ? { stopReason: 'cancelled' }
        : v1Result;
      this.endPromptsWithResult(
        session,
        waiting,
        batchResult,
        (_, prompt) => prompt.delivery === PromptDelivery.Admitted
      );
    }
  }

  /**
   * Ends the batch's prompts that `ends` picks, all with one precomputed
   * result, and detaches the batch when empty.
   */
  private endPromptsWithResult(
    session: AcpSession,
    turn: PromptBatch,
    result: PromptResponse | RequestError,
    ends: (messageId: string, prompt: TurnPrompt) => boolean
  ): void {
    const ended = [...turn.prompts].filter(([id, prompt]) => ends(id, prompt));
    if (ended.length === 0) return;
    for (const [id, prompt] of ended) {
      turn.prompts.delete(id);
      session.endedTurns.delete(id);
      prompt.settle(result);
    }
    if (turn.prompts.size === 0) {
      this.detachBatchIfEmpty(session, turn);
    }
  }

  private failActiveTurns(message: string): void {
    for (const session of this.sessions.values()) {
      const turn = session.turn;
      session.foreground.recordErrorIfEmpty(message);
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
   * as `/cost` shows them, are included only for users who may see credits;
   * sessions without credits (custom and BYOK models) send none. On v1,
   * credits go in `_meta.factory.credits` with `cost` unset (v1 required
   * ISO 4217). On v2, credits go in `cost: { amount, currency: 'FSC' }`
   * without `_meta.factory.credits`. When the viewer may not see the last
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
    if (!this.isSessionDeliverable(session)) return;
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
    await this.deliverUpdateFrames(session.updatePipeline.encode(update), () =>
      this.isSessionDeliverable(session)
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
      await this.deliverUpdateFrames(
        session.updatePipeline.encode({
          type: 'session_settings',
          currentModeId: next.autonomyMode,
        }),
        () => this.isSessionDeliverable(session)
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
      await this.deliverUpdateFrames(
        session.updatePipeline.encode({
          type: 'session_settings',
          configOptions,
        }),
        () => this.isSessionDeliverable(session)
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
    const signal = this.sessionDialogSignal(session);
    try {
      // The tool_call card must exist before the permission prompt refers to it.
      await session.updates;
      const toolUse = permission.toolUses.at(-1)?.toolUse;
      if (toolUse && !signal.aborted) {
        const options = mapOptionsToAcp(
          permission.options.filter(
            (option) => !isNewSessionOutcome(option.value)
          ),
          permission.toolUses.length
        );
        const summary = buildPermissionPromptSummary(
          permission.toolUses,
          session.cwd
        );
        const response = await this.wire.requestPermission(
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
            title: summary.title,
            ...(summary.description !== undefined && {
              description: summary.description,
            }),
          },
          signal
        );
        outcome = permissionResponseToOutcome(
          response,
          options.map((option) => option.optionId)
        );
      }
    } catch (error) {
      if (!signal.aborted) {
        logWarn('[Daemon] ACP permission request failed', {
          cause: error,
          sessionId: session.sessionId,
        });
      }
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
    const signal = this.sessionDialogSignal(session);
    let result: Parameters<
      DaemonSessionController['respondToAskUser']
    >[0]['result'] = { cancelled: true, answers: [] };
    if (this.clientCapabilities.elicitation?.form && !signal.aborted) {
      try {
        await session.updates;
        if (!signal.aborted) {
          const response = await this.wire.requestFormElicitation(
            buildAskUserElicitation(request),
            signal
          );
          if (!signal.aborted)
            result = readAskUserElicitationResult(request, response);
        }
      } catch (error) {
        if (!signal.aborted) {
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
    logInfo('[Daemon] ACP initialized', {
      ...this.protocolLogFields(),
      ...this.clientInfoLogFields,
    });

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
      agentInfo: getAcpAgentInfo(),
      authMethods: getAcpAuthMethodCatalog(),
    };
  }

  private async initializeAndRegisterSession(
    params: {
      cwd: string;
      mcpServers?: ReadonlyArray<AcpMcpServerInput>;
    },
    authenticate: () => Promise<void>
  ): Promise<{
    controller: DaemonSessionController;
    session: AcpSession;
    epoch: SessionEpoch;
  }> {
    const sessionId = uuidv4();
    const epoch = this.sessionEpoch(sessionId);
    await authenticate();
    this.assertSessionEpoch(epoch, sessionId);
    const controller = await this.ensureController();
    this.assertSessionEpoch(epoch, sessionId);
    // Convert MCP servers after authentication so unauthenticated v1 callers
    // still receive -32000 before MCP transport validation runs.
    const mcpServers = params.mcpServers?.map(convertAcpMcpServer);

    const sessionStateManager = controller.getSessionStateManager();
    sessionStateManager.markSessionLoading(sessionId, LOCAL_MACHINE_ID);
    let result: InitializeSessionResult;
    try {
      const token = await getAuthTokenOrThrow(getRuntimeAuthConfig());
      this.assertSessionEpoch(epoch, sessionId);
      result = await controller.initializeSession({
        token,
        machineId: LOCAL_MACHINE_ID,
        sessionId,
        cwd: params.cwd,
        mcpServers,
        sessionOriginHint: SessionOrigin.CliAcp,
        sessionSource: undefined,
      });
    } catch (error) {
      sessionStateManager.removeSession(sessionId);
      throw this.toRequestError(error);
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
      count: mcpServers?.length ?? 0,
      ...this.protocolLogFields(),
      ...this.clientInfoLogFields,
    });
    return { controller, session, epoch };
  }

  async newSession(
    params: {
      cwd: string;
      mcpServers?: ReadonlyArray<AcpMcpServerInput>;
    },
    context?: AcpRequestContext
  ): Promise<NewSessionResponse> {
    const { controller, session } = await this.initializeAndRegisterSession(
      params,
      () => this.ensureAuthenticated(context)
    );

    return this.prepareSession(
      controller,
      session,
      async (availableCommands) => {
        this.scheduleAvailableCommandsUpdate(session, availableCommands);
        return {
          sessionId: session.sessionId,
          ...(await this.buildSessionState(session)),
        };
      }
    );
  }

  /**
   * Creates a session with explicit-only authentication and awaits the shared
   * `prepareSession` coordinator's skills read so faces that return
   * `availableCommands` inline consume the same setup lifecycle.
   */
  async createSessionWithCommands(params: {
    cwd: string;
    mcpServers?: ReadonlyArray<AcpMcpServerInput>;
  }): Promise<NewSessionResponse & { availableCommands: AvailableCommand[] }> {
    const { controller, session, epoch } =
      await this.initializeAndRegisterSession(params, async () => {
        const auth = await this.checkExistingAuth();
        if (auth.status === 'authenticated') {
          return;
        }
        if (auth.status === 'logged_out') {
          throw RequestError.authRequired(
            undefined,
            'Logged out. Call auth/login to authenticate.'
          );
        }
        if (auth.status === 'customer_prem_login_required') {
          throw RequestError.authRequired(
            undefined,
            customerLoginRequiredMessage()
          );
        }
        throw RequestError.authRequired(
          undefined,
          'Authentication required. Call auth/login to authenticate.'
        );
      });

    return this.prepareSession(
      controller,
      session,
      async (availableCommandsPromise) => {
        const [state, availableCommands] = await Promise.all([
          this.buildSessionState(session),
          availableCommandsPromise,
        ]);
        this.assertSessionEpoch(epoch, session.sessionId);
        return {
          sessionId: session.sessionId,
          ...state,
          availableCommands: availableCommands ?? [],
        };
      }
    );
  }

  async loadSession(
    params: LoadSessionRequest,
    context?: AcpRequestContext
  ): Promise<LoadSessionResponse> {
    logInfo('[Daemon] ACP loadSession called', {
      sessionId: params.sessionId,
      ...this.protocolLogFields(),
      ...this.clientInfoLogFields,
    });
    const epoch = this.sessionEpoch(params.sessionId);
    await this.ensureAuthenticated(context);
    this.assertSessionEpoch(epoch, params.sessionId);
    if (params.cwd) requireExistingCwd(params.cwd);
    const subagent = this.findSubagentViewInvocation(params.sessionId);
    if (subagent) {
      await this.openSubagentView(subagent, { replay: true });
      return {};
    }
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
      throw this.toRequestError(error, params.sessionId);
    }
    this.assertSessionEpoch(epoch, params.sessionId);

    const session = this.loadedSession(params.sessionId, result);
    const history = this.changeCwdIfNeeded(
      controller,
      session,
      params.cwd
    ).then(() => this.readSessionHistory(controller, params.sessionId));
    let closeUnblocked = false;
    let unblockReplay = () => {};
    const replayUnblocked = new Promise<void>((resolve) => {
      unblockReplay = () => {
        closeUnblocked = true;
        resolve();
      };
    });
    session.updateHoldReleases.add(unblockReplay);
    // The replay queues before any live notification the history read
    // overlaps, so those wait behind it and it skips the messages it sent.
    // A failed read rejects the load below instead.
    this.enqueueUpdate(session, () =>
      Promise.race([
        history.then(
          (messages) =>
            closeUnblocked ? undefined : session.translator.replay(messages),
          () => {}
        ),
        replayUnblocked,
      ])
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
    } finally {
      session.updateHoldReleases.delete(unblockReplay);
    }

    return this.prepareSession(
      controller,
      session,
      (availableCommands) => {
        this.scheduleAvailableCommandsUpdate(session, availableCommands);
        return this.buildSessionState(session);
      },
      releaseUpdates
    );
  }

  async resumeSession(
    params: ResumeSessionRequest,
    context?: AcpRequestContext
  ): Promise<ResumeSessionResponse> {
    const epoch = this.sessionEpoch(params.sessionId);
    await this.ensureAuthenticated(context);
    this.assertSessionEpoch(epoch, params.sessionId);
    if (params.cwd) requireExistingCwd(params.cwd);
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
        ...this.protocolLogFields(),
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
        const response = await respond(tracked);
        tracked.published = true;
        return response;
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
      throw this.toRequestError(error, params.sessionId);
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
      (availableCommands) => {
        this.scheduleAvailableCommandsUpdate(session, availableCommands);
        return respond(session);
      },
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
    const authGen = this.authGeneration;
    await this.ensureAuthenticated(context);
    this.assertAuthGeneration(authGen);
    requireExistingCwd(params.cwd);
    const controller = await this.ensureController();

    const point = readAirForkPoint(params._meta);
    // The fork is this process's before it exists; the core takes it over
    // as it resumes it.
    const newSessionId = uuidv4();
    const forkHold = await holdSessionHost(newSessionId);
    try {
      try {
        const boundary = resolveForkCopyBoundary(
          point
            ? await this.readSessionHistory(controller, params.sessionId)
            : [],
          point
        );
        await getSessionService().forkSession(
          params.sessionId,
          boundary,
          getForkSessionTitle(params.sessionId),
          params.sessionId,
          'acp-fork',
          // The ACP process serves many sessions, so the fork must not become
          // the SessionService's current session.
          {
            sessionId: newSessionId,
            preserveCurrentSession: true,
            cwdOverride: params.cwd,
          }
        );
      } catch (error) {
        if (error instanceof TranscriptNotFoundError) {
          throw RequestError.invalidParams(
            { sessionId: params.sessionId },
            'Unknown session identifier'
          );
        }
        throw this.toRequestError(error, params.sessionId);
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
    } finally {
      forkHold?.release();
    }
  }

  /**
   * Remove the session from the open map immediately (so `this.sessions`
   * strictly means open), register one `closing` record for concurrent callers
   * and final foreground draining, finalize through `finalizeInterval` if the
   * daemon did not report a completion, drain queued updates before resolving,
   * and clear the `closing` record in one `finally`. The transcript stays on
   * disk, so the client can load or resume the session afterward.
   */
  private async closeTrackedSession(
    session: AcpSession,
    options?: { flushHeldUsage?: boolean }
  ): Promise<void> {
    const { sessionId } = session;
    const drains = session.published;
    const flushHeldUsage = drains && Boolean(options?.flushHeldUsage);
    const closeEpoch = (this.sessionCloses.get(sessionId) ?? 0) + 1;
    this.sessionCloses.set(sessionId, closeEpoch);
    if (this.sessions.get(sessionId) === session) {
      this.sessions.delete(sessionId);
    }
    this.closeSubagentViewsOf(sessionId);
    const deferred = Promise.withResolvers<void>();
    deferred.promise.catch(() => {});
    const entry = {
      session,
      done: deferred.promise,
      drains,
      flushHeldUsage,
    };
    this.closing.set(sessionId, entry);
    try {
      try {
        const controller = await this.ensureController();
        await this.releaseSession(controller, session);
      } catch (error) {
        // Keep the session closable. After logout the daemon session is gone,
        // and after a later load this registration has already been replaced.
        if (this.closing.get(sessionId) === entry) {
          this.closing.delete(sessionId);
        }
        const canRestore =
          !this.sessions.has(sessionId) &&
          (this.sessionCloses.get(sessionId) ?? 0) === closeEpoch;
        if (canRestore) {
          session.closeAbort = new AbortController();
          this.sessions.set(sessionId, session);
          if (session.foreground.isActive) {
            this.finalizeInterval(
              session,
              AgentTurnCompletionReason.Cancelled,
              {
                overrideCancelled: true,
                suppressAgentText: true,
              }
            );
          }
        }
        deferred.reject(error);
        throw error;
      }
      if (entry.drains && this.closing.get(sessionId) === entry) {
        // Unblock any reload/resume response hold now that daemon close
        // succeeded so queued updates drain without waiting on stale setup.
        for (const releaseHold of [...session.updateHoldReleases]) {
          releaseHold();
        }
        if (session.foreground.isActive) {
          this.finalizeInterval(session, AgentTurnCompletionReason.Cancelled, {
            overrideCancelled: true,
            suppressAgentText: true,
          });
        } else if (entry.flushHeldUsage) {
          this.enqueueUsageUpdate(session);
        }
        // Deliver held usage, any final updates, and the terminal idle update
        // before resolving the close RPC.
        await session.updates;
      }
      logInfo('[Daemon] ACP closed session', {
        sessionId,
        ...this.protocolLogFields(),
      });
      deferred.resolve();
    } finally {
      if (this.closing.get(sessionId) === entry) {
        this.closing.delete(sessionId);
      }
    }
  }

  /**
   * Executes one protocol-neutral session close step and returns its outcome
   * so each protocol face maps subagent views, duplicate closes, and unknown
   * sessions according to its own wire contract.
   */
  async closeSessionOutcome(
    sessionId: string,
    options?: { flushHeldUsage?: boolean }
  ): Promise<CloseSessionOutcome> {
    if (this.subagentViews.has(sessionId)) {
      return { status: 'subagent_view' };
    }
    const session = this.sessions.get(sessionId);
    if (session) {
      await this.closeTrackedSession(session, options);
      return { status: 'closed' };
    }
    const closing = this.closing.get(sessionId);
    if (closing) {
      return { status: 'closing', done: closing.done };
    }
    return { status: 'not_found' };
  }

  async closeSession(
    params: CloseSessionRequest
  ): Promise<CloseSessionResponse> {
    const outcome = await this.closeSessionOutcome(params.sessionId);
    if (outcome.status === 'subagent_view') {
      // The parent's Task owns the child, so only the view closes.
      this.closeSubagentView(params.sessionId);
      return {};
    }
    if (outcome.status === 'closed') {
      return {};
    }
    throw this.wire.sessionNotFoundError(params.sessionId);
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
      throw this.toRequestError(error, sessionId);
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
    session.closeAbort.abort();
    const turn = session.turn;
    turn?.abort.abort();
    // Latch pre-start cancellation only while prompts wait so closing an
    // already-idle session cannot leave a stale latch if closeSession throws.
    session.foreground.markCancelled({
      latchIfIdle: this.waitingBatches(session).length > 0,
    });
    // Match cancel(): settle Pending prompts immediately (beforeDispatch will
    // reject them), while keeping Sent prompts correlatable in endedTurns
    // during closeSession so a CREATE_MESSAGE emitted while draining still
    // answers the caller with its { messageId } receipt instead of -32800.
    if (turn) {
      session.turn = null;
      for (const id of turn.prompts.keys()) {
        session.endedTurns.set(id, turn);
      }
    }
    for (const batch of this.waitingBatches(session)) {
      this.endPromptsWithResult(
        session,
        batch,
        { stopReason: 'cancelled' },
        (_, prompt) => prompt.delivery === PromptDelivery.Pending
      );
    }
    try {
      await controller.closeSession(session.sessionId);
    } catch (error) {
      throw this.toRequestError(error, session.sessionId);
    } finally {
      this.clearIdleFallbackTimer(session);
      for (const batch of this.waitingBatches(session)) {
        this.endPromptsWithResult(
          session,
          batch,
          { stopReason: 'cancelled' },
          () => true
        );
      }
      session.endedTurns.clear();
      session.submissionErrors.clear();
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
    respond: (
      availableCommands: Promise<AvailableCommand[] | null>
    ) => Promise<T>,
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
    const availableCommands = this.readAvailableCommands(controller, session);
    try {
      const response = await respond(availableCommands);
      session.published = true;
      return response;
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
    updateHoldReleases?: Set<() => void>;
  }): () => void {
    let release = () => {};
    let released = false;
    const responded = new Promise<void>((resolve) => {
      release = resolve;
    });
    target.updates = target.updates.then(() => responded);
    const releaseImmediately = () => {
      if (released) return;
      released = true;
      target.updateHoldReleases?.delete(releaseImmediately);
      release();
    };
    target.updateHoldReleases?.add(releaseImmediately);
    return () => {
      if (released) return;
      released = true;
      target.updateHoldReleases?.delete(releaseImmediately);
      // The SDK writes a handler's response in the microtasks after the
      // handler settles, so a timer callback runs after the response is queued.
      setTimeout(release, 0);
    };
  }

  private async readAvailableCommands(
    controller: DaemonSessionController,
    session: AcpSession
  ): Promise<AvailableCommand[] | null> {
    try {
      const { skills } = await controller.listSkills(session.sessionId, {
        includeContent: false,
      });
      return buildAcpAvailableCommands(skills);
    } catch (error) {
      logWarn('[Daemon] ACP failed to list available commands', {
        cause: error,
        sessionId: session.sessionId,
      });
      return null;
    }
  }

  private scheduleAvailableCommandsUpdate(
    session: AcpSession,
    availableCommands: Promise<AvailableCommand[] | null>
  ): void {
    void availableCommands.then((commands) => {
      if (commands === null) return;
      this.enqueueUpdate(session, () =>
        this.deliverUpdateFrames(
          session.updatePipeline.encode({
            type: 'available_commands',
            commands,
          }),
          () => this.isSessionDeliverable(session)
        )
      );
    });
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
      throw this.toRequestError(error, session.sessionId);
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
      throw this.toRequestError(error);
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
    params: ListSessionsRequest,
    options?: { excludeSubagents?: boolean; strictCursor?: boolean }
  ): Promise<ListSessionsResponse> {
    let page: Awaited<
      ReturnType<ReturnType<typeof getSessionService>['getSessionListPage']>
    >['sessions'];
    let nextCursor: string | undefined;
    try {
      ({ sessions: page, nextCursor } =
        await getSessionService().getSessionListPage({
          currentCwd: params.cwd ?? undefined,
          cursor: params.cursor ?? undefined,
          pageSize: SESSION_LIST_PAGE_SIZE,
          ...(options?.excludeSubagents && { excludeSubagents: true }),
          ...(options?.strictCursor && { strictCursor: true }),
        }));
    } catch (error) {
      if (error instanceof InvalidSessionListCursorError) {
        throw RequestError.invalidParams(
          { cursor: params.cursor },
          'Invalid session list cursor'
        );
      }
      throw error;
    }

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
      ...this.protocolLogFields(),
    });

    return { sessions, nextCursor };
  }

  // ==========================================================================
  // Turns
  // ==========================================================================

  private registerPrompt(
    session: AcpSession,
    messageId: string = uuidv4()
  ): {
    turn: PromptBatch;
    messageId: string;
    prompt: TurnPrompt;
  } {
    // A prompt sent while a turn runs steers it: the daemon folds the message
    // into that turn at its next step, or runs it as the following turn when
    // the running one ends first. Either way the prompt ends with the turn
    // that ran its message.
    const turn = session.turn ?? this.startTurn(session);
    const { promise: settled, resolve: settle } = Promise.withResolvers<
      PromptResponse | RequestError
    >();
    const { promise: admitted, resolve: admit } = Promise.withResolvers<void>();
    const prompt: TurnPrompt = {
      delivery: PromptDelivery.Pending,
      settle,
      settled,
      admit,
      admitted,
    };
    turn.prompts.set(messageId, prompt);
    return { turn, messageId, prompt };
  }

  async prompt(
    params: PromptRequest,
    context?: Pick<AcpRequestContext, 'signal'>
  ): Promise<PromptResponse> {
    const session = this.requireSession(params.sessionId);
    const { turn, messageId, prompt } = this.registerPrompt(session);
    const promptInput: AcpPromptInput = {
      sessionId: params.sessionId,
      prompt: params.prompt.flatMap((block): AcpPromptContentBlock[] =>
        block.type === 'audio' ? [] : [block]
      ),
    };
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
      await this.sendPrompt(session, turn, messageId, promptInput);
      const result = await prompt.settled;
      // A call that never committed its spend still held its context size.
      if (this.sessions.get(session.sessionId) === session) {
        this.enqueueUsageUpdate(session);
      }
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

  private async dispatchPromptV2(
    session: AcpSession,
    params: AcpPromptInput,
    messageId: string,
    signal: AbortSignal | undefined
  ): Promise<{ messageId: string }> {
    if (signal?.aborted) {
      throw RequestError.requestCancelled();
    }
    const { turn, prompt } = this.registerPrompt(session, messageId);
    try {
      const dispatched = await this.sendPrompt(
        session,
        turn,
        messageId,
        params,
        { requestSignal: signal }
      );
      if (!dispatched) {
        throw RequestError.requestCancelled();
      }
    } catch (error) {
      turn.prompts.delete(messageId);
      this.detachBatchIfEmpty(session, turn);
      if (error instanceof RequestError) throw error;
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw RequestError.internalError(
        { sessionId: params.sessionId },
        message
      );
    }

    const insertion = await Promise.race([
      prompt.admitted.then(() => ({ kind: 'admitted' as const })),
      prompt.settled.then((result) => ({ kind: 'settled' as const, result })),
    ]);
    if (insertion.kind === 'admitted') {
      return { messageId };
    }
    if (insertion.result instanceof RequestError) {
      throw insertion.result;
    }
    if (insertion.result.stopReason === 'cancelled') {
      throw RequestError.requestCancelled();
    }
    throw RequestError.internalError(
      { sessionId: params.sessionId },
      'The prompt was not inserted into the session'
    );
  }

  /**
   * Waits on a shared in-flight idempotent insertion. If one caller aborts
   * while a peer with the same key still awaits the shared attempt, the
   * attempt continues and both callers observe its actual outcome (returning
   * `{ messageId }` if inserted rather than reporting `-32800` for an inserted
   * prompt). The shared attempt is aborted only when the last caller aborts.
   */
  private waitForIdempotentCaller(
    entry: Extract<IdempotencyEntry, { state: 'in_flight' }>,
    signal: AbortSignal | undefined
  ): Promise<{ messageId: string }> {
    if (!signal) {
      return entry.promise;
    }
    let detached = false;
    const onAbort = (): void => {
      if (detached) return;
      detached = true;
      entry.activeCallers -= 1;
      if (entry.activeCallers === 0) {
        entry.abort.abort();
      }
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    return entry.promise.finally(() => {
      detached = true;
      signal.removeEventListener('abort', onAbort);
    });
  }

  /**
   * ACP v2 asynchronous `session/prompt`: returns `{ messageId }` once the
   * user message is inserted into the conversation (`CREATE_MESSAGE`), then
   * reports turn progress and completion via `state_update` notifications.
   * Rejects with a JSON-RPC error if the message is rejected, discarded, or
   * cancelled before insertion; never errors after insertion.
   *
   * When `params.idempotencyKey` is provided, sequential and concurrent retries
   * within the live session return the original `{ messageId }` without
   * inserting a second user message.
   */
  async promptV2(
    params: AcpPromptInput,
    context?: Pick<AcpRequestContext, 'signal'>
  ): Promise<{ messageId: string }> {
    const session = this.requireSession(params.sessionId);
    const signal = context?.signal;
    if (signal?.aborted) {
      throw RequestError.requestCancelled();
    }

    const idempotencyKey = params.idempotencyKey;
    if (idempotencyKey === undefined) {
      return this.dispatchPromptV2(session, params, uuidv4(), signal);
    }

    const existing = session.idempotencyKeys.get(idempotencyKey);
    if (existing?.state === 'admitted') {
      return { messageId: existing.messageId };
    }
    if (existing?.state === 'in_flight') {
      existing.activeCallers += 1;
      return this.waitForIdempotentCaller(existing, signal);
    }

    const sharedAbort = new AbortController();
    // Register and start dispatch synchronously so `session/cancel` sees this
    // keyed prompt immediately without any async lookup gap.
    const attemptPromise = this.dispatchPromptV2(
      session,
      params,
      uuidv4(),
      sharedAbort.signal
    ).then((inserted) => {
      session.idempotencyKeys.set(idempotencyKey, {
        state: 'admitted',
        messageId: inserted.messageId,
      });
      return inserted;
    });

    const entry: Extract<IdempotencyEntry, { state: 'in_flight' }> = {
      state: 'in_flight',
      promise: attemptPromise,
      abort: sharedAbort,
      activeCallers: 1,
    };
    session.idempotencyKeys.set(idempotencyKey, entry);

    attemptPromise.catch(() => {
      if (session.idempotencyKeys.get(idempotencyKey) === entry) {
        session.idempotencyKeys.delete(idempotencyKey);
      }
    });

    return this.waitForIdempotentCaller(entry, signal);
  }

  /**
   * Send a prompt's message to the daemon, unless the prompt ended first. A
   * prompt sent during a cancel waits for that cancel to finish (see
   * `cancelPending`), or for its own end. The prompt already belongs to the
   * session's turn while it waits, so a cancel or close then ends it like any
   * other prompt. A send that fails ends the prompt, except one that already
   * ended, which keeps that result, and one a cancel holds, which ends
   * cancelled.
   *
   * Returns `true` when `addUserMessage` was dispatched to the daemon and
   * `false` when the prompt was cancelled or ended before dispatch.
   */
  private async sendPrompt(
    session: AcpSession,
    turn: PromptBatch,
    messageId: string,
    params: AcpPromptInput,
    options?: { requestSignal?: AbortSignal }
  ): Promise<boolean> {
    const requestSignal = options?.requestSignal;
    let resolveRequestAborted = () => {};
    const requestAborted = requestSignal
      ? new Promise<void>((resolve) => {
          resolveRequestAborted = resolve;
        })
      : undefined;
    const onRequestAbort = (): void => {
      resolveRequestAborted();
    };
    requestSignal?.addEventListener('abort', onRequestAbort, { once: true });
    if (requestSignal?.aborted) onRequestAbort();

    const abortBeforeDispatch = (): false => {
      turn.prompts.delete(messageId);
      this.detachBatchIfEmpty(session, turn);
      return false;
    };

    try {
      // The controller first: the wait below can end in a logout or dispose,
      // and a prompt that ended then must not start the daemon again.
      const controller = await this.ensureController();
      const prompt = turn.prompts.get(messageId);
      if (!prompt) return false;
      if (requestSignal?.aborted) return abortBeforeDispatch();
      if (session.cancelPending) {
        const waiters: Promise<unknown>[] = [
          session.cancelPending,
          prompt.settled,
        ];
        if (requestAborted) waiters.push(requestAborted);
        await Promise.race(waiters);
      }
      if (!turn.prompts.has(messageId)) return false;
      if (requestSignal?.aborted) return abortBeforeDispatch();
      const images = extractImagesFromPrompt(params);
      prompt.delivery = PromptDelivery.Sent;
      await controller.addUserMessage(
        params.sessionId,
        {
          messageId,
          text: formatPromptForExec(params) || 'Process request',
          ...(images.length > 0 && { images }),
        },
        messageId,
        {
          beforeDispatch: () =>
            this.sessions.get(session.sessionId) === session &&
            turn.prompts.has(messageId) &&
            !turn.abort.signal.aborted &&
            !requestSignal?.aborted,
        }
      );
      return true;
    } catch (error) {
      if (!turn.prompts.has(messageId)) return false;
      if (turn.abort.signal.aborted) {
        // The daemon never took the message, so no report will end it.
        this.endPromptsWithResult(
          session,
          turn,
          { stopReason: 'cancelled' },
          (id) => id === messageId
        );
        return false;
      }
      if (requestSignal?.aborted) return abortBeforeDispatch();
      if (error instanceof RequestError) throw error;
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw RequestError.internalError(
        { sessionId: params.sessionId },
        message
      );
    } finally {
      requestSignal?.removeEventListener('abort', onRequestAbort);
    }
  }

  /**
   * The signal that tells a dialog whether the client still waits for it:
   * combines the active or winding-down turn's abort signal, the active
   * foreground interval's abort signal, and the session's close signal so
   * dialogs raised during any turn or outside a turn cancel on cancel, close,
   * logout, or dispose.
   */
  private sessionDialogSignal(session: AcpSession): AbortSignal {
    const signals: AbortSignal[] = [session.closeAbort.signal];
    const turnSignal = (
      this.waitingBatches(session).find((turn) => turn.abort.signal.aborted) ??
      session.turn
    )?.abort.signal;
    if (turnSignal) signals.push(turnSignal);
    const foregroundSignal = session.foreground.abortSignal;
    if (foregroundSignal) signals.push(foregroundSignal);
    return signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
  }

  private startTurn(session: AcpSession): PromptBatch {
    session.turn = {
      abort: new AbortController(),
      prompts: new Map(),
    };
    return session.turn;
  }

  private runSessionInterrupt(
    session: AcpSession,
    waiters: Promise<unknown>[],
    drainUpdates = false
  ): Promise<void> {
    // A failed interrupt is no proof the turn stopped, so the prompts keep
    // waiting for its report; a close, logout, dispose or process exit still
    // ends them.
    const interrupt = (async () => {
      try {
        const controller = await this.ensureController();
        await controller.interruptSession(session.sessionId);
      } catch (error) {
        logWarn('[Daemon] ACP failed to cancel session', {
          cause: error,
          sessionId: session.sessionId,
        });
      }
    })();
    const cancelled: Promise<void> = Promise.all([interrupt, ...waiters])
      .then(() => (drainUpdates ? session.updates : undefined))
      .then(() => {
        if (session.cancelPending === cancelled) session.cancelPending = null;
      });
    session.cancelPending = cancelled;
    return interrupt;
  }

  async cancel(
    params: CancelNotification,
    options?: { drainUpdates?: boolean }
  ): Promise<void> {
    const drainUpdates = options?.drainUpdates ?? false;
    const session = this.sessions.get(params.sessionId);
    if (!session) return;
    const turn = session.turn;
    const foregroundSettled = session.foreground.settled;
    if (!turn) {
      if (!session.foreground.markCancelled()) return;
      await this.runSessionInterrupt(
        session,
        foregroundSettled ? [foregroundSettled] : [],
        drainUpdates
      );
      return;
    }
    // A cancelled batch never takes another prompt, whatever it still holds:
    // a prompt sent now starts its own. What the batch still raises while
    // winding down — a permission request, an AskUser form — is told it was
    // cancelled through this signal.
    turn.abort.abort();
    session.turn = null;
    const held: Array<[string, TurnPrompt]> = [];
    for (const [messageId, prompt] of turn.prompts) {
      if (prompt.delivery !== PromptDelivery.Pending) {
        session.endedTurns.set(messageId, turn);
        held.push([messageId, prompt]);
      }
    }
    // A prompt whose message was never sent has no turn to wait for.
    this.endPromptsWithResult(
      session,
      turn,
      { stopReason: 'cancelled' },
      (_, prompt) => prompt.delivery === PromptDelivery.Pending
    );
    const foregroundCancelled = session.foreground.markCancelled({
      latchIfIdle: held.length > 0,
    });
    if (held.length === 0 && !foregroundCancelled) return;
    const waiters: Promise<unknown>[] = held.map(
      ([, prompt]) => prompt.settled
    );
    if (foregroundCancelled && foregroundSettled) {
      waiters.push(foregroundSettled);
    }
    await this.runSessionInterrupt(session, waiters, drainUpdates);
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
      throw this.toRequestError(error, session.sessionId);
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
  async setSessionConfigOption(params: {
    sessionId: string;
    configId: string;
    value:
      | SetSessionConfigOptionRequest['value']
      | AcpConfigOptionValue
      | (() => AcpConfigOptionValue);
  }): Promise<SetSessionConfigOptionResponse> {
    const session = this.requireSession(params.sessionId);
    const resolvedValue =
      typeof params.value === 'function' ? params.value() : params.value;
    return this.enqueueSettingsRequest(session, async () => {
      const { configId } = params;
      const typedValue: AcpConfigOptionValue =
        typeof resolvedValue === 'object'
          ? resolvedValue
          : typeof resolvedValue === 'boolean'
            ? { type: 'boolean', value: resolvedValue }
            : { type: 'id', value: resolvedValue };

      const requireIdValue = (): string => {
        if (typedValue.type !== 'id') {
          throw RequestError.invalidParams(
            { configId, type: typedValue.type, value: typedValue.value },
            `Config option ${configId} takes a value ID`
          );
        }
        return typedValue.value;
      };

      switch (configId) {
        case CONFIG_OPTION_REASONING_EFFORT: {
          const value = requireIdValue();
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
          const value = requireIdValue();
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
          const value = requireIdValue();
          // The daemon reports the new model with the level the session shows
          // on it (a held pick, or the model's default), so the config options
          // sent at the settle carry both.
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
