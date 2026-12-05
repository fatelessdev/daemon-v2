import EventEmitter from 'events';

import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';

import {
  DroidClientError,
  PeerProtocolTooOldError,
  ProtocolError,
  TimeoutError,
} from '@factory/droid-sdk-core/errors';
import {
  AddMcpServerResponseSchema,
  AddUserMessageResponseSchema,
  AdmitSessionEventResponseSchema,
  WithdrawSessionEventResponseSchema,
  WithdrawSessionEventResultSchema,
  AskUserResultSchema,
  PickOptionsResultSchema,
  AppendMessagesResponseSchema,
  AuthenticateMcpServerResponseSchema,
  CancelMcpAuthResponseSchema,
  ChangeWorkingDirectoryResponseSchema,
  ClearMcpAuthResponseSchema,
  CliRequestOrNotificationSchema,
  CloseSessionResponseSchema,
  CompactSessionResponseSchema,
  DROID_RUNNING_STATES,
  DroidClientMethod,
  DroidErrorType,
  DroidServerMethod,
  ExecuteRewindResponseSchema,
  FACTORY_PROTOCOL_VERSION,
  ForkSessionRequestParamsSchema,
  ForkSessionResponseSchema,
  GetContextBreakdownResponseSchema,
  GetContextStatsResponseSchema,
  GetHandoffSummaryResponseSchema,
  GetRewindInfoResponseSchema,
  InterruptSessionResponseSchema,
  isOfferedPermissionOutcome,
  JSONRPC_VERSION,
  KillBackgroundProcessResponseSchema,
  ClearAttentionRequestResponseSchema,
  GetBackgroundWorkResponseSchema,
  KillWorkerSessionResponseSchema,
  LEGACY_FACTORY_API_VERSION,
  MessageReactionResponseSchema,
  ListCommandsResponseSchema,
  ListModelsResponseSchema,
  ListMcpRegistryResponseSchema,
  ListMcpServersResponseSchema,
  ListMcpToolsResponseSchema,
  ListSkillsResponseSchema,
  SetSkillDisabledResponseSchema,
  ListToolsResponseSchema,
  ListToolsResultSchema,
  ListToolsResultWithSchemasSchema,
  RefreshConnectorToolCatalogResponseSchema,
  type RefreshConnectorToolCatalogRequest,
  PROTOCOL_PROBE_METHOD,
  QueuePlacement,
  RemoveMcpServerResponseSchema,
  RenameSessionResponseSchema,
  RequestPermissionResultSchema,
  ResolveQueuedUserMessageResponseSchema,
  SessionNotificationType,
  SubmitBugReportResponseSchema,
  SubmitMcpAuthCodeRequestParamsSchema,
  SubmitMcpAuthCodeResponseSchema,
  SubmitMcpAuthErrorRequestParamsSchema,
  SubmitMcpAuthErrorResponseSchema,
  SummarizeForMembersResponseSchema,
  ToggleMcpServerResponseSchema,
  ToggleMcpToolResponseSchema,
  ToolConfirmationOutcome,
  UnloadSessionResponseSchema,
  UpdateSessionSettingsResponseSchema,
  WarmupCacheResponseSchema,
  type KillWorkerSessionRequest,
  type KillWorkerSessionParams,
  type KillWorkerSessionResponse,
  type RequestPermissionResponse,
  type RequestPermissionResult,
  type RequestPermissionHandlerResult,
  type GetContextStatsRequest,
  type GetContextBreakdownRequest,
  type KillBackgroundProcessRequest,
  type ClearAttentionRequestRequest,
  type AddMessageReactionRequest,
  type RemoveMessageReactionRequest,
  type MessageReactionRequestParams,
  type MessageReactionResponse,
  type GetBackgroundWorkRequest,
  type ToggleMcpServerRequest,
  type AuthenticateMcpServerRequest,
  type CancelMcpAuthRequest,
  type ClearMcpAuthRequest,
  type SessionNotificationEvent,
  type SessionNotification,
  type AddMcpServerRequest,
  type RemoveMcpServerRequest,
  type ListModelsRequest,
  type ListMcpRegistryRequest,
  type ListMcpToolsRequest,
  type ListToolsRequest,
  type ListMcpServersRequest,
  type ToggleMcpToolRequest,
  type SubmitMcpAuthCodeRequest,
  type SubmitMcpAuthErrorRequest,
  type ListSkillsRequest,
  type SetSkillDisabledRequest,
  type ListCommandsRequest,
  type SubmitBugReportRequest,
  type RenameSessionRequestParams,
  type AddUserMessageParams,
  type AddUserMessageRequest,
  type AddUserMessageResponse,
  type AppendMessagesParams,
  type AppendMessagesRequest,
  type AppendMessagesResponse,
  type ResolveQueuedUserMessageParams,
  type ResolveQueuedUserMessageRequest,
  type ResolveQueuedUserMessageResponse,
  type AskUserEvent,
  type AskUserResponse,
  type AskUserResult,
  type PickOptionsEvent,
  type PickOptionsResponse,
  type PickOptionsResult,
  type ClientRequest,
  type DroidClientOptions,
  type DroidClientTransport,
  type InitializeSessionRequest,
  type InterruptSessionParams,
  type InterruptSessionRequest,
  type InterruptSessionResponse,
  LoadSessionPageResponseSchema,
  SessionPageNotificationSchema,
  type LoadSessionPageRequest,
  type SessionPage,
  type LoadSessionRequest,
  type RequestPermissionEvent,
  type UpdateSessionSettingsRequest,
  type UpdateSessionSettingsResponse,
  type ChangeWorkingDirectoryParams,
  type ChangeWorkingDirectoryRequest,
  type ChangeWorkingDirectoryResponse,
  type CloseSessionParams,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type GetHandoffSummaryRequest,
  type SummarizeForMembersRequest,
  type InitializeSessionParams,
  type ListToolsParams,
  type LoadSessionParams,
  type UpdateSessionSettingsParams,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  sessionTagsUpdateForPeer,
  unsupportedMissionMachinesEdit,
  type SessionTagsUpdate,
} from '@factory/droid-sdk-core/protocol/session';
import {
  JsonRpcBaseRequest,
  JsonRpcBaseResponse,
  JsonRpcBaseResponseSchema,
  JsonRpcEnvelopeSchema,
  JsonRpcErrorCode,
  JsonRpcMessageType,
  isProtocolVersionAtLeast,
  minimumProtocolVersionOf,
  withoutMinimumProtocolVersion,
  type ClientRequestAttribution,
  type JsonRpcBaseResponseFailure,
  type JsonRpcProtocolVersionMismatchErrorData,
  type TraceContextMeta,
  type JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';
import { encodeLegacyStartupLoadOptions } from '@factory/droid-sdk-core/protocol/shared/schemas';
import {
  InitializeSessionResponseSchema,
  InitializeSessionResultSchema,
  LoadSessionResponseSchema,
  type InitializeSessionResponse,
  type LoadSessionResponse,
} from '@factory/droid-sdk-core/sessions';
import {
  getRequestStore,
  logException,
  logInfo,
  logWarn,
} from '@factory/logging';
import { OtelTracing } from '@factory/logging/tracing';

import {
  COMPACTION_TIMEOUT,
  DEFAULT_REQUEST_TIMEOUT,
  MCP_AUTH_TIMEOUT,
  SESSION_INIT_TIMEOUT,
} from './constants';
import { DroidClientEvent } from './enums';
import {
  ConnectionError,
  DroidConnectionEndedError,
  DroidRefusalError,
  PickOptionsUnavailableError,
  ProcessExitError,
  RequestCancelledError,
  SessionError,
  SessionNotFoundError,
} from './errors';

import type { ProcessTransport } from './process-transport';
import type { DroidClientConstructorOptions, DroidEventMap } from './types';
import type { ListModelsOptions } from '@factory/droid-sdk-core/protocol/models';
import type { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

/** What a log may say about a caught value: its message can carry the payload. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * True for a DroidConnectionEndedError or a ProcessExitError, directly or as
 * the cause of a ProtocolError (a failed send wraps the transport's error):
 * the droid's spawn failed, its process exited, or its transport was closed,
 * never connected, or could not write to the droid. False for every other
 * error, including a plain ConnectionError such as a failed Factory API
 * request.
 */
export function isDroidConnectionEnded(error: unknown): boolean {
  const failure = error instanceof ProtocolError ? error.cause : error;
  return (
    failure instanceof DroidConnectionEndedError ||
    failure instanceof ProcessExitError
  );
}

/**
 * True for the error `addUserMessage` throws when the droid refused the
 * message because its session is closing or unloading: the only reasons it
 * answers that request with {@link JsonRpcErrorCode.CONFLICT}. The message
 * was not delivered, as when the connection ended, but this droid is still
 * there and would refuse a resend too.
 */
export function isDroidRefusingMessages(error: unknown): boolean {
  return (
    error instanceof ProtocolError &&
    error.metadata?.code === JsonRpcErrorCode.CONFLICT
  );
}

type McpSettingsLevel = SettingsLevel.User;

/**
 * A host answering on behalf of another client names the answer's provenance
 * itself; once it has, this client's own supplier never labels that answer.
 */
type ResponseMetadataSetter = (meta: TraceContextMeta) => void;
type PermissionHandlerResult =
  | RequestPermissionHandlerResult
  | ToolConfirmationOutcome
  | RequestPermissionResult;

interface SendRequestOptions {
  sessionId?: string;
  requireSupport?: () => void;
  /**
   * Runs as the response is read: before the next line from the worker is
   * handled and before anything awaiting the request resumes.
   */
  onResponse?: (response: JsonRpcBaseResponse) => void;
}

const JsonRpcEnvelopePeekSchema = JsonRpcEnvelopeSchema.partial()
  .extend({
    type: z.nativeEnum(JsonRpcMessageType).optional(),
    method: z.string().optional(),
    id: z.string().nullable().optional(),
  })
  .passthrough();

// Reads the envelope alone so a response whose body fails every variant still
// reaches its pending request and is rejected immediately, as its sender's.
function peekResponseEnvelope(response: unknown): {
  id?: string | null;
  factoryProtocolVersion?: string;
} {
  const parsed = JsonRpcEnvelopePeekSchema.safeParse(response);
  return parsed.success ? parsed.data : {};
}

/** First protocol version whose MCP server configs accept `oauth: false`. */
const MCP_OAUTH_OPT_OUT_PROTOCOL_VERSION = '1.78.0';
const MCP_OAUTH_SKIP_CONSENT_PROMPT_PROTOCOL_VERSION = '1.370.0';

/** First protocol version whose runner answers `droid.get_background_work`. */
const BACKGROUND_WORK_REQUEST_PROTOCOL_VERSION = '1.348.0';

/**
 * How long the runner has to count: twice the ceiling of one Windows liveness
 * probe, which the count can run, and well inside the timeout of the daemon
 * request that waits on it.
 */
const BACKGROUND_WORK_REQUEST_TIMEOUT_MS = 10_000;

/**
 * How long a worker has to acknowledge an event handed to it. A worker
 * acknowledges in the step that reads the request, so one that has not by
 * then is busy or stuck.
 */
const ADMIT_SESSION_EVENT_TIMEOUT_MS = 5_000;
/** First protocol version whose worker knows `droid.unload_session`. */
const UNLOAD_SESSION_PROTOCOL_VERSION = '1.340.0';

/**
 * The requests that run none of their caller's work: those that stop the
 * session, and the daemon's own question of the worker. Each names its caller
 * without a minimum protocol version, so no worker is too old to be sent one.
 */
const SENT_WITHOUT_MINIMUM: ReadonlySet<DroidServerMethod> = new Set([
  DroidServerMethod.INTERRUPT_SESSION,
  DroidServerMethod.CLOSE_SESSION,
  DroidServerMethod.UNLOAD_SESSION,
  DroidServerMethod.GET_BACKGROUND_WORK,
]);

/** Ends a permission handler's wait once the CLI stops waiting on its request. */
const PERMISSION_WITHDRAWN = Symbol('permission withdrawn');

/** Ends an AskUser handler's wait once the CLI names its request resolved. */
const ASK_USER_WITHDRAWN = Symbol('ask-user withdrawn');

function inspectJsonRpcEnvelope(message: unknown): {
  protocolVersionMismatch: JsonRpcProtocolVersionMismatchErrorData | null;
} {
  const result = JsonRpcEnvelopePeekSchema.safeParse(message);
  if (!result.success) {
    return { protocolVersionMismatch: null };
  }
  const envelope = result.data;
  return {
    protocolVersionMismatch:
      envelope.factoryProtocolVersion !== undefined &&
      envelope.factoryProtocolVersion !== FACTORY_PROTOCOL_VERSION
        ? {
            localFactoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            peerFactoryProtocolVersion: envelope.factoryProtocolVersion,
            messageType: envelope.type,
            method: envelope.method,
            requestId: envelope.id,
          }
        : null,
  };
}

/**
 * Derive the JSON-RPC error code for an outgoing failure response. An error can
 * opt into a specific code by setting `metadata.code` on a {@link DroidClientError}
 * (e.g. {@link JsonRpcErrorCode.CONFLICT} for a duplicate request); anything
 * else falls back to INTERNAL_ERROR.
 */
export class DroidClient extends EventEmitter<DroidEventMap> {
  private transport: DroidClientTransport &
    Partial<Pick<ProcessTransport, 'getManagedProcess'>>;

  private requestTimeout: number;

  private sessionInitTimeout: number;

  private pendingRequests: Map<
    string,
    Pick<SendRequestOptions, 'sessionId' | 'onResponse'> & {
      method: DroidServerMethod;
      resolve: (value: JsonRpcBaseResponse) => void;
      reject: (error: Error) => void;
      timeoutId: NodeJS.Timeout | undefined;
    }
  > = new Map();

  /** The page loads in flight, by request ID. */
  private pageTakers = new Map<string, (page: SessionPage) => void>();

  private permissionHandlers: Map<
    string,
    (
      event: RequestPermissionEvent,
      setResponseMetadata?: ResponseMetadataSetter
    ) => Promise<PermissionHandlerResult>
  > = new Map();

  private askUserHandlers: Map<
    string,
    (
      event: AskUserEvent,
      setResponseMetadata?: ResponseMetadataSetter
    ) => Promise<AskUserResult>
  > = new Map();

  private pickOptionsHandlers: Map<
    string,
    (
      event: PickOptionsEvent,
      setResponseMetadata?: ResponseMetadataSetter
    ) => Promise<PickOptionsResult>
  > = new Map();

  private pendingPermissionRequests: Map<
    string,
    {
      reject: (error: Error) => void;
      withdraw: () => void;
    }
  > = new Map();

  private pendingAskUserRequests: Map<
    string,
    {
      reject: (error: Error) => void;
      withdraw: () => void;
    }
  > = new Map();

  /**
   * Queued (non-blocking) AskUser requests that arrived before an AskUser
   * handler was set, as when a reloaded session asks its pending queued sets
   * again during the load. Answering one without a handler would record it
   * as dismissed, and the agent never waits on it, so it waits for the
   * handler instead.
   */
  private heldQueuedAskUserRequests: AskUserEvent[] = [];

  private readonly answersQueuedAskUser: boolean;

  private pendingPickOptionsRequests: Map<
    string,
    {
      reject: (error: Error) => void;
    }
  > = new Map();

  private currentSessionId: string | null = null;

  private peerProtocolVersion: string | undefined;

  /**
   * What the worker reported, as evidence for a caller's minimum protocol
   * version only: capabilities are read from `peerProtocolVersion`. A
   * worker's protocol is a constant of its process, so it is read once:
   * from its first frame that names a version, or from its first response,
   * which names none when the worker predates versions. Unset until then.
   */
  private peer: { readonly protocolVersion: string | undefined } | undefined;

  /** Settles once `peer` is known; rejects if the connection ends first. */
  private readonly peerKnown = Promise.withResolvers<void>();

  /** The probe in flight, shared by every caller waiting to learn the peer. */
  private probe: Promise<void> | undefined;

  private peerEnforcesQueueOwnership = false;

  /**
   * The latest fault that ended this client: a transport failure or the
   * worker's refusal to serve. Once set, all subsequent `sendRequest()`
   * calls throw it immediately, preventing requests from hanging on a dead
   * transport.
   */
  private transportError: Error | null = null;

  /**
   * What ended this client first: its worker's fault, or `close()`. A
   * caller still waiting in `admit` is pending for neither, and is told this.
   */
  private ended: Error | null = null;

  /**
   * The id every probe this client writes carries, until the worker answers
   * one. A worker refused at startup answers only the first frame it read,
   * which can be a probe that timed out before a caller asked again.
   */
  private probeId: string | undefined;

  private completedTurnObserved = false;

  /**
   * Set once the droid sends `droid.disconnect`. It reads no further
   * requests from then on, so it no longer counts as connected even while its
   * transport stays open.
   */
  private disconnected = false;

  private readonly onRequestSettled: ((requestId: string) => void) | undefined;

  private readonly getRequestAttribution:
    | DroidClientOptions['getRequestAttribution']
    | undefined;

  constructor(options: DroidClientConstructorOptions) {
    super();
    this.transport = options.transport;
    this.requestTimeout = options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT;
    this.sessionInitTimeout =
      options.sessionInitTimeout ?? SESSION_INIT_TIMEOUT;
    this.onRequestSettled = options.onRequestSettled;
    this.getRequestAttribution = options.getRequestAttribution;
    this.answersQueuedAskUser = options.answersQueuedAskUser ?? false;
    // A connection that ends with no caller waiting has nobody to tell.
    this.peerKnown.promise.catch(() => {});

    this.transport.onMessage((message) => {
      void this.handleMessage(message).catch((error) => {
        // Fallback error handler in case event emitter fails
        const err = error instanceof Error ? error : new Error(String(error));
        this.emit(
          DroidClientEvent.SESSION_NOTIFICATION,
          DroidClient.createNotificationEvent(
            DroidClient.createErrorNotification(err)
          )
        );
      });
    });
    this.transport.onError((error: Error) => {
      const err = error instanceof Error ? error : new Error(String(error));
      const sessionId = this.addressedSessionId;
      // Neither a requested stop nor a worker finishing its turn is a failure.
      const expectedExit =
        err instanceof ProcessExitError &&
        (err.isRequestedStop ||
          (err.exitCode === 0 && this.completedTurnObserved));
      if (expectedExit) {
        logInfo('[DroidClient] Process exited as expected', {
          sessionId,
          exitCode: err.exitCode,
          signal: err.signal,
        });
      } else {
        logException(err, 'Transport error', {
          ...(err instanceof DroidClientError ? err.metadata : undefined),
          sessionId,
        });
      }
      this.end(err);
      this.emit(
        DroidClientEvent.SESSION_NOTIFICATION,
        DroidClient.createNotificationEvent(
          DroidClient.createErrorNotification(err)
        )
      );
    });
  }

  get sessionId(): string | null {
    return this.currentSessionId;
  }

  /**
   * The session that an inbound prompt or transport fault belongs to. A
   * session start or load in flight owns it, because the CLI replays a loaded
   * session's pending prompts before it answers the load; otherwise the
   * current session does. Undefined when that is ambiguous: a start with no
   * session id yet, or several starts and loads in flight.
   *
   * @internal
   */
  get addressedSessionId(): string | undefined {
    const pendingSessionIds = new Set<string>();
    for (const pendingRequest of this.pendingRequests.values()) {
      if (
        pendingRequest.method === DroidServerMethod.INITIALIZE_SESSION &&
        pendingRequest.sessionId === undefined
      ) {
        return undefined;
      }
      if (pendingRequest.sessionId !== undefined) {
        pendingSessionIds.add(pendingRequest.sessionId);
      }
    }
    if (pendingSessionIds.size > 1) {
      return undefined;
    }
    const [pendingSessionId] = pendingSessionIds;
    return pendingSessionId ?? this.currentSessionId ?? undefined;
  }

  get isConnected(): boolean {
    return !this.disconnected && this.transport.isConnected;
  }

  /**
   * Whether a request this client sent has neither been answered nor given
   * up on.
   *
   * @internal
   */
  get hasPendingRequests(): boolean {
    return this.pendingRequests.size > 0;
  }

  /**
   * Whether the worker runs in a child process. A daemon's shutdown cuts such
   * a worker off from its owner before closing it, and from then on it reads
   * no request; a worker hosted in this process still answers.
   */
  get runsInChildProcess(): boolean {
    return (this.transport.getManagedProcess?.() ?? null) !== null;
  }

  /**
   * The pid of the process the worker runs in: its child process, or this
   * one. Undefined for a child that failed to spawn or has exited.
   */
  get hostPid(): number | undefined {
    const worker = this.transport.getManagedProcess?.();
    return worker ? worker.pid : process.pid;
  }

  /**
   * Ends the worker's child process at once, for an owner whose close of
   * this client failed. A worker hosted in this process has none to end,
   * and neither has one whose child already exited.
   */
  killHostProcess(): void {
    this.transport.getManagedProcess?.()?.kill();
  }

  /**
   * Whether the runner refuses a queue change from someone other than the
   * prompt's author. Older runners ignore the author on such a change.
   */
  get enforcesQueueOwnership(): boolean {
    return this.peerEnforcesQueueOwnership;
  }

  /** The executable the worker was spawned from; none for a worker hosted in this process. */
  private get droidPath(): string | undefined {
    return this.transport.getManagedProcess?.()?.droidPath;
  }

  /**
   * Whether this worker is known to serve `caller`: always, for a caller with
   * no minimum. Throws `PeerProtocolTooOldError` when it is known to be too
   * old: `caller` requires a newer protocol than it reported, or it reported
   * none. Sends nothing, so a worker that has reported nothing is not known
   * to serve a caller with a minimum: `admit` asks it first.
   *
   * @internal
   */
  assertServesIfKnown(caller: ClientRequestAttribution | undefined): boolean {
    const minimum = minimumProtocolVersionOf(caller);
    if (minimum === undefined) return true;
    if (!this.peer) return false;
    const { protocolVersion: reported } = this.peer;
    if (!isProtocolVersionAtLeast(reported, minimum)) {
      throw new PeerProtocolTooOldError(reported, minimum, this.droidPath);
    }
    return true;
  }

  /**
   * `assertServesIfKnown`, first asking a worker that has reported nothing:
   * a caller with a minimum waits for its answer to the probe.
   *
   * @internal
   */
  async admit(caller: ClientRequestAttribution | undefined): Promise<void> {
    if (this.assertServesIfKnown(caller)) return;
    this.probe ??= this.probePeer().finally(() => {
      this.probe = undefined;
    });
    await this.probe;
    this.assertServesIfKnown(caller);
    // The client can end while its caller waits on the probe.
    if (this.ended) throw this.ended;
  }

  /**
   * Writes the probe and waits until the worker's protocol is known: a
   * worker that predates protocol versions answers with a null id. The probe
   * is never a pending request; its id is this client's own, which tells its
   * answer from a stray response, and `readProbeAnswer` reads that answer for
   * a refusal. A worker that stays silent times out as a session's initialize
   * does and one that is gone is the transport's error; neither says
   * anything about its protocol.
   */
  private async probePeer(): Promise<void> {
    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: (this.probeId ??= uuidv4()),
      method: PROTOCOL_PROBE_METHOD,
      params: {},
    };
    const failed = Promise.withResolvers<never>();
    const timeoutId = this.startRequestTimeout(
      request,
      this.sessionInitTimeout,
      failed.reject
    );
    logInfo('[DroidClient] [daemon -> droid] sending protocol probe');
    const write = async (): Promise<void> => {
      await this.transport.send(request);
    };
    void write().catch((cause: unknown) => {
      failed.reject(
        new ProtocolError('[daemon -> droid] Failed to send request', {
          requestId: request.id,
          cause,
        })
      );
    });
    try {
      await Promise.race([this.peerKnown.promise, failed.promise]);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Whether the worker knows `droid.unload_session`, by the protocol version
   * on its last answer to an initialize or a load. False until it has
   * answered one, and for a worker that reports no version.
   *
   * @internal
   */
  get supportsUnload(): boolean {
    return isProtocolVersionAtLeast(
      this.peerProtocolVersion,
      UNLOAD_SESSION_PROTOCOL_VERSION
    );
  }

  private requireMcpOAuthOptOutSupport(): void {
    if (
      isProtocolVersionAtLeast(
        this.peerProtocolVersion,
        MCP_OAUTH_OPT_OUT_PROTOCOL_VERSION
      )
    ) {
      return;
    }

    throw new ProtocolError(
      `MCP OAuth opt-out requires Droid protocol version ${MCP_OAUTH_OPT_OUT_PROTOCOL_VERSION} or newer. The connected Droid reported an older or unknown protocol version and cannot disable OAuth for MCP servers.`,
      {
        value: {
          localFactoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          minimumFactoryProtocolVersion: MCP_OAUTH_OPT_OUT_PROTOCOL_VERSION,
          peerFactoryProtocolVersion: this.peerProtocolVersion,
        },
      }
    );
  }

  private requireMcpOAuthSkipConsentPromptSupport(): void {
    if (
      isProtocolVersionAtLeast(
        this.peerProtocolVersion,
        MCP_OAUTH_SKIP_CONSENT_PROMPT_PROTOCOL_VERSION
      )
    ) {
      return;
    }

    throw new ProtocolError(
      `MCP OAuth skipOfflineAccessConsentPrompt requires Droid protocol version ${MCP_OAUTH_SKIP_CONSENT_PROMPT_PROTOCOL_VERSION} or newer. The connected Droid reported an older or unknown protocol version and would still force prompt=consent.`,
      {
        value: {
          localFactoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          minimumFactoryProtocolVersion:
            MCP_OAUTH_SKIP_CONSENT_PROMPT_PROTOCOL_VERSION,
          peerFactoryProtocolVersion: this.peerProtocolVersion,
        },
      }
    );
  }

  private validateMcpOAuthProtocolSupport(
    oauth: AddMcpServerRequest['params']['oauth']
  ): void {
    if (oauth === false) {
      this.requireMcpOAuthOptOutSupport();
    } else if (oauth?.skipOfflineAccessConsentPrompt === true) {
      this.requireMcpOAuthSkipConsentPromptSupport();
    }
  }

  private validateMcpServersProtocolSupport(
    mcpServers: InitializeSessionParams['mcpServers']
  ): void {
    for (const server of mcpServers ?? []) {
      if ('oauth' in server) {
        this.validateMcpOAuthProtocolSupport(server.oauth);
      }
    }
  }

  async initializeSession(
    params: InitializeSessionParams
  ): Promise<InitializeSessionResponse> {
    const request: InitializeSessionRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.INITIALIZE_SESSION,
      params: encodeLegacyStartupLoadOptions(params),
    };
    if (this.peerProtocolVersion !== undefined) {
      this.validateMcpServersProtocolSupport(params.mcpServers);
    }

    // Use extended timeout for session initialization since it involves
    // spawning CLI process, loading modules, and setting up services
    const rawResponse = await this.sendRequest(
      request,
      this.sessionInitTimeout,
      { sessionId: params.sessionId }
    );
    const response = InitializeSessionResponseSchema.parse(rawResponse);
    this.peerProtocolVersion = response.factoryProtocolVersion;
    if (response.error) {
      throw new ProtocolError('Initialize session request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    this.validateMcpServersProtocolSupport(params.mcpServers);
    // This is needed to satisfy type checker
    const result = InitializeSessionResultSchema.parse(response.result);
    this.peerEnforcesQueueOwnership = result.enforcesQueueOwnership === true;
    this.currentSessionId = result.sessionId;
    return response;
  }

  async loadSession(params: LoadSessionParams): Promise<LoadSessionResponse> {
    const response = await this.requestLoad({
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LOAD_SESSION,
      params,
    });
    // `requestLoad` threw for an error response.
    this.peerEnforcesQueueOwnership =
      !response.error && response.result?.enforcesQueueOwnership === true;
    return response;
  }

  /**
   * Loads a session whose result the droid publishes as a page in its
   * notification stream. `takePage` runs in the step that reads the page, in
   * order with the session notifications read before and after it, though
   * only its synchronous work is; a page is never emitted to listeners.
   * Resolves with what `takePage` returned once the droid acknowledges the
   * load, and rejects with what it threw, even if the request then fails. A
   * droid without the method refuses it, and an acknowledgement with no page
   * fails the load, each as a `ProtocolError`: nothing is negotiated, and
   * {@link loadSession} loads from an older droid.
   */
  async loadSessionPage<T>(
    params: LoadSessionParams,
    takePage: (page: SessionPage) => T
  ): Promise<T> {
    const id = uuidv4();
    let taken: { value: T } | { error: unknown } | undefined;
    this.pageTakers.set(id, (page) => {
      this.peerEnforcesQueueOwnership = page.enforcesQueueOwnership === true;
      try {
        taken = { value: takePage(page) };
      } catch (error) {
        logWarn('[DroidClient] A page callback threw', {
          requestId: id,
          errorName: errorName(error),
        });
        taken = { error };
      }
    });
    try {
      await this.requestLoad({
        factoryApiVersion: LEGACY_FACTORY_API_VERSION,
        factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
        type: 'request' as const,
        jsonrpc: JSONRPC_VERSION,
        id,
        method: DroidServerMethod.LOAD_SESSION_PAGE,
        params,
      });
    } catch (error) {
      throw taken && 'error' in taken ? taken.error : error;
    } finally {
      this.pageTakers.delete(id);
    }
    if (!taken) {
      throw new ProtocolError('Load acknowledged before its page', {
        requestId: id,
      });
    }
    if ('error' in taken) {
      throw taken.error;
    }
    return taken.value;
  }

  private requestLoad(
    request: LoadSessionRequest
  ): Promise<LoadSessionResponse>;

  private requestLoad(
    request: LoadSessionPageRequest
  ): Promise<JsonRpcBaseResponse>;

  private async requestLoad(
    request: LoadSessionRequest | LoadSessionPageRequest
  ): Promise<JsonRpcBaseResponse> {
    const { params } = request;
    // A load applies the MCP config before answering, so a peer whose version
    // is already known must be checked before the request is sent.
    if (this.peerProtocolVersion !== undefined) {
      this.validateMcpServersProtocolSupport(params.mcpServers);
    }
    // Use extended timeout for session load since it may involve CLI startup
    const response = await this.sendRequest(request, this.sessionInitTimeout, {
      sessionId: params.sessionId,
    });
    this.peerProtocolVersion = response.factoryProtocolVersion;
    if (response.error) {
      // Check if this is a session not found error
      const isSessionNotFound =
        response.error.code === JsonRpcErrorCode.ENTITY_NOT_FOUND;

      if (isSessionNotFound) {
        throw new SessionNotFoundError(params.sessionId, {
          requestId: request.id,
          code: response.error.code,
          message: response.error.message,
          data: response.error.data,
        });
      }

      throw new ProtocolError('Load session request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    this.validateMcpServersProtocolSupport(params.mcpServers);
    this.currentSessionId = params.sessionId;
    return response;
  }

  /**
   * Hands a user message to the session. Resolves once the worker accepts
   * it; with `timeout`, rejects with a `TimeoutError` if it has not by then.
   * `onSettled` learns the worker's valid answer (accepted or refused) as
   * soon as it is read: before any message the worker sent after it is
   * handled and before anything awaiting this call resumes. It is not called
   * on timeout, transport failure, or a malformed response.
   */
  async addUserMessage(
    params: AddUserMessageParams,
    requestId?: string,
    {
      timeout,
      onSettled,
    }: { timeout?: number; onSettled?: (accepted: boolean) => void } = {}
  ): Promise<AddUserMessageResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }
    this.completedTurnObserved = false;

    const request: AddUserMessageRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: requestId ?? uuidv4(),
      method: DroidServerMethod.ADD_USER_MESSAGE,
      params: {
        ...params,
        queuePlacement: params.queuePlacement ?? QueuePlacement.EndOfTurn,
      },
    };

    const rawResponse = await this.sendRequest(request, timeout, {
      onResponse: onSettled && ((answer) => onSettled(!answer.error)),
    });
    // handleResponse already validates with method-specific schema
    const response = AddUserMessageResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Add user message request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  /**
   * Persists user-only messages without starting an agent turn.
   *
   * Use for daemon-owned activity that belongs in session history but was not
   * produced by the agent, such as commands run while a session starts.
   */
  async appendMessages(
    params: AppendMessagesParams,
    requestId?: string
  ): Promise<AppendMessagesResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: AppendMessagesRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: requestId ?? uuidv4(),
      method: DroidServerMethod.APPEND_MESSAGES,
      params,
    };

    const rawResponse = await this.sendRequest(request);
    const response = AppendMessagesResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Append messages request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async resolveQueuedUserMessage(
    params: ResolveQueuedUserMessageParams,
    { onSettled }: { onSettled?: (accepted: boolean) => void } = {}
  ): Promise<ResolveQueuedUserMessageResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ResolveQueuedUserMessageRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.RESOLVE_QUEUED_USER_MESSAGE,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout, {
      onResponse: onSettled && ((answer) => onSettled(!answer.error)),
    });
    const response = ResolveQueuedUserMessageResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Resolve queued user message request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async interruptSession(
    params: InterruptSessionParams = {}
  ): Promise<InterruptSessionResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: InterruptSessionRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.INTERRUPT_SESSION,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    // handleResponse already validates with method-specific schema
    const response = InterruptSessionResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Interrupt session request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async closeSession(
    params: CloseSessionParams = {}
  ): Promise<CloseSessionResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: CloseSessionRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.CLOSE_SESSION,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = CloseSessionResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Close session request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  /**
   * Asks the worker to close its session if nothing it has is in flight, and
   * resolves with its answer: the empty result, or the error it declined
   * with. Rejects only when no answer came: the request could not be
   * sent, or the connection ended first, close() included.
   *
   * Sent with no timeout. A worker that agrees answers once its close has
   * finished, and an answer nobody waits for could be that agreement.
   *
   * @internal
   */
  async unloadSession(): Promise<z.infer<typeof UnloadSessionResponseSchema>> {
    const request: Extract<
      ClientRequest,
      { method: DroidServerMethod.UNLOAD_SESSION }
    > = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.UNLOAD_SESSION,
      params: {},
    };

    return UnloadSessionResponseSchema.parse(await this.sendRequest(request));
  }

  /**
   * Hands the worker one automation event under its stable id, and resolves
   * once the worker acknowledges holding it. Rejects with the worker's error
   * when it took nothing, and with a {@link TimeoutError} once
   * {@link ADMIT_SESSION_EVENT_TIMEOUT_MS} passes without an answer: that
   * leaves no pending request behind and the worker running, and the worker
   * may have taken the event all the same. The request is with the transport
   * before this call first yields.
   *
   * @internal
   */
  async admitSessionEvent(
    params: Extract<
      ClientRequest,
      { method: DroidServerMethod.ADMIT_SESSION_EVENT }
    >['params']
  ): Promise<void> {
    const request: Extract<
      ClientRequest,
      { method: DroidServerMethod.ADMIT_SESSION_EVENT }
    > = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.ADMIT_SESSION_EVENT,
      params,
    };

    const response = await this.sendRequest(
      request,
      ADMIT_SESSION_EVENT_TIMEOUT_MS
    );
    if (response.error) {
      throw new ProtocolError('Admit session event request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
  }

  /**
   * Takes back an event {@link admitSessionEvent} handed over, if it still
   * waits on the worker's queue. Resolves `true` when this call removed it,
   * with nothing recorded under its id, and `false` when no event under the
   * id waits: a turn took it, or none was handed over. Rejects with the
   * worker's error when it answered with one, and with a
   * {@link TimeoutError} once `timeoutMs` passes without an answer.
   *
   * @internal
   */
  async withdrawSessionEvent(
    params: Extract<
      ClientRequest,
      { method: DroidServerMethod.WITHDRAW_SESSION_EVENT }
    >['params'],
    timeoutMs: number
  ): Promise<boolean> {
    const request: Extract<
      ClientRequest,
      { method: DroidServerMethod.WITHDRAW_SESSION_EVENT }
    > = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.WITHDRAW_SESSION_EVENT,
      params,
    };

    const response = await this.sendRequest(request, timeoutMs);
    if (response.error) {
      throw new ProtocolError('Withdraw session event request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return WithdrawSessionEventResultSchema.parse(response.result).withdrawn;
  }

  async killWorkerSession(
    params: KillWorkerSessionParams
  ): Promise<KillWorkerSessionResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: KillWorkerSessionRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.KILL_WORKER_SESSION,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    // handleResponse already validates with method-specific schema
    const response = KillWorkerSessionResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Kill worker session request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async updateSessionSettings(
    params:
      | (Omit<
          Extract<UpdateSessionSettingsParams, { missionMachines?: undefined }>,
          'tags' | 'tagPatch'
        > &
          SessionTagsUpdate)
      | Exclude<UpdateSessionSettingsParams, { missionMachines?: undefined }>,
    requestId?: string
  ): Promise<UpdateSessionSettingsResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const id = requestId ?? uuidv4();
    const request: UpdateSessionSettingsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id,
      method: DroidServerMethod.UPDATE_SESSION_SETTINGS,
      params:
        params.missionMachines === undefined
          ? sessionTagsUpdateForPeer(params, this.peerProtocolVersion)
          : params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout, {
      requireSupport: () => {
        const unsupported =
          params.missionMachines === undefined
            ? undefined
            : unsupportedMissionMachinesEdit(
                params.missionMachines,
                this.peerProtocolVersion
              );
        if (unsupported !== undefined) {
          throw new ProtocolError('Workstream machine edit is unsupported', {
            requestId: id,
            code: JsonRpcErrorCode.INVALID_REQUEST,
            message: unsupported,
          });
        }
      },
    });
    const responseParsed =
      UpdateSessionSettingsResponseSchema.safeParse(rawResponse);
    if (!responseParsed.success) {
      throw new ProtocolError(
        'Invalid update session settings response format',
        {
          requestId: request.id,
          code: JsonRpcErrorCode.PARSE_ERROR,
          message: responseParsed.error.message,
          data: rawResponse,
        }
      );
    }
    const response = responseParsed.data;
    if (response.error) {
      throw new ProtocolError('Update session settings request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async changeWorkingDirectory(
    params: ChangeWorkingDirectoryParams
  ): Promise<ChangeWorkingDirectoryResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ChangeWorkingDirectoryRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.CHANGE_WORKING_DIRECTORY,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ChangeWorkingDirectoryResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Change working directory request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async toggleMcpServer(params: {
    serverName: string;
    enabled: boolean;
    settingsLevel: McpSettingsLevel;
  }): Promise<z.infer<typeof ToggleMcpServerResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ToggleMcpServerRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.TOGGLE_MCP_SERVER,
      params: {
        serverName: params.serverName,
        enabled: params.enabled,
        settingsLevel: params.settingsLevel,
      },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ToggleMcpServerResponseSchema.parse(rawResponse);
    return response;
  }

  async authenticateMcpServer(params: {
    serverName: string;
  }): Promise<z.infer<typeof AuthenticateMcpServerResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: AuthenticateMcpServerRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.AUTHENTICATE_MCP_SERVER,
      params: {
        serverName: params.serverName,
      },
    };

    // Use extended timeout: OAuth requires user interaction (browser login)
    const rawResponse = await this.sendRequest(request, MCP_AUTH_TIMEOUT);
    const response = AuthenticateMcpServerResponseSchema.parse(rawResponse);
    return response;
  }

  async cancelMcpAuth(params: {
    serverName: string;
  }): Promise<z.infer<typeof CancelMcpAuthResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: CancelMcpAuthRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.CANCEL_MCP_AUTH,
      params: {
        serverName: params.serverName,
      },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = CancelMcpAuthResponseSchema.parse(rawResponse);
    return response;
  }

  async clearMcpAuth(params: {
    serverName: string;
  }): Promise<z.infer<typeof ClearMcpAuthResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ClearMcpAuthRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.CLEAR_MCP_AUTH,
      params: {
        serverName: params.serverName,
      },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ClearMcpAuthResponseSchema.parse(rawResponse);
    return response;
  }

  async addMcpServer(
    params: AddMcpServerRequest['params']
  ): Promise<z.infer<typeof AddMcpServerResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: AddMcpServerRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.ADD_MCP_SERVER,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout, {
      requireSupport: () => this.validateMcpOAuthProtocolSupport(params.oauth),
    });
    const response = AddMcpServerResponseSchema.parse(rawResponse);
    return response;
  }

  async removeMcpServer(params: {
    serverName: string;
    settingsLevel: McpSettingsLevel;
  }): Promise<z.infer<typeof RemoveMcpServerResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: RemoveMcpServerRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.REMOVE_MCP_SERVER,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = RemoveMcpServerResponseSchema.parse(rawResponse);
    return response;
  }

  async listModels(
    params: ListModelsOptions = {}
  ): Promise<z.infer<typeof ListModelsResponseSchema>> {
    const request: ListModelsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_MODELS,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return ListModelsResponseSchema.parse(rawResponse);
  }

  async listMcpRegistry(): Promise<
    z.infer<typeof ListMcpRegistryResponseSchema>
  > {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ListMcpRegistryRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_MCP_REGISTRY,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListMcpRegistryResponseSchema.parse(rawResponse);
    return response;
  }

  async refreshConnectorToolCatalog(
    params: RefreshConnectorToolCatalogRequest['params'] = {}
  ): Promise<z.infer<typeof RefreshConnectorToolCatalogResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }
    const request: RefreshConnectorToolCatalogRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.REFRESH_CONNECTOR_TOOL_CATALOG,
      params,
    };
    const response = await this.sendRequest(request, this.requestTimeout);
    return RefreshConnectorToolCatalogResponseSchema.parse(response);
  }

  async listMcpTools(): Promise<z.infer<typeof ListMcpToolsResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ListMcpToolsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_MCP_TOOLS,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListMcpToolsResponseSchema.parse(rawResponse);
    return response;
  }

  async listTools(
    params: ListToolsParams = {}
  ): Promise<z.infer<typeof ListToolsResponseSchema>> {
    const schemasRequested = params.includeSchemas === true;
    const request: ListToolsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_TOOLS,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListToolsResponseSchema.parse(rawResponse);
    if (!schemasRequested || !('result' in response)) {
      return response;
    }

    const strictResult = ListToolsResultWithSchemasSchema.safeParse(
      response.result
    );
    if (strictResult.success) {
      return response;
    }

    const result = ListToolsResultSchema.parse(response.result);
    const missingSchemaIds: string[] = [];
    for (const tool of result.tools) {
      if (tool.schemas === undefined) {
        missingSchemaIds.push(tool.llmId);
      }
    }
    if (missingSchemaIds.length > 0) {
      throw new ProtocolError(
        'The installed Droid version did not return requested schemas for ' +
          `tool IDs: ${missingSchemaIds.join(', ')}. Update Droid and try again.`,
        { toolIds: missingSchemaIds }
      );
    }

    throw strictResult.error;
  }

  async listMcpServers(): Promise<
    z.infer<typeof ListMcpServersResponseSchema>
  > {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ListMcpServersRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_MCP_SERVERS,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListMcpServersResponseSchema.parse(rawResponse);
    return response;
  }

  async toggleMcpTool(
    serverName: string,
    toolName: string,
    enabled: boolean
  ): Promise<z.infer<typeof ToggleMcpToolResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ToggleMcpToolRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.TOGGLE_MCP_TOOL,
      params: { serverName, toolName, enabled },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ToggleMcpToolResponseSchema.parse(rawResponse);
    return response;
  }

  async submitMcpAuthCode(
    params: z.infer<typeof SubmitMcpAuthCodeRequestParamsSchema>
  ): Promise<z.infer<typeof SubmitMcpAuthCodeResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: SubmitMcpAuthCodeRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.SUBMIT_MCP_AUTH_CODE,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = SubmitMcpAuthCodeResponseSchema.parse(rawResponse);
    return response;
  }

  async submitMcpAuthError(
    params: z.infer<typeof SubmitMcpAuthErrorRequestParamsSchema>
  ): Promise<z.infer<typeof SubmitMcpAuthErrorResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: SubmitMcpAuthErrorRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.SUBMIT_MCP_AUTH_ERROR,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = SubmitMcpAuthErrorResponseSchema.parse(rawResponse);
    return response;
  }

  async listSkills(
    params: ListSkillsRequest['params'] = {}
  ): Promise<z.infer<typeof ListSkillsResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ListSkillsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_SKILLS,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListSkillsResponseSchema.parse(rawResponse);
    return response;
  }

  async setSkillDisabled(
    skillName: string,
    disabled: boolean,
    settingsLevel?: SetSkillDisabledRequest['params']['settingsLevel']
  ): Promise<z.infer<typeof SetSkillDisabledResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: SetSkillDisabledRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.SET_SKILL_DISABLED,
      params: { skillName, disabled, settingsLevel },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return SetSkillDisabledResponseSchema.parse(rawResponse);
  }

  async listCommands(): Promise<z.infer<typeof ListCommandsResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ListCommandsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_COMMANDS,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListCommandsResponseSchema.parse(rawResponse);
    return response;
  }

  async getContextStats(): Promise<
    z.infer<typeof GetContextStatsResponseSchema>
  > {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: GetContextStatsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.GET_CONTEXT_STATS,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = GetContextStatsResponseSchema.parse(rawResponse);
    return response;
  }

  async getContextBreakdown(): Promise<
    z.infer<typeof GetContextBreakdownResponseSchema>
  > {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: GetContextBreakdownRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.GET_CONTEXT_BREAKDOWN,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = GetContextBreakdownResponseSchema.parse(rawResponse);
    return response;
  }

  async killBackgroundProcess(
    processId: string
  ): Promise<z.infer<typeof KillBackgroundProcessResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: KillBackgroundProcessRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.KILL_BACKGROUND_PROCESS,
      params: { processId },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return KillBackgroundProcessResponseSchema.parse(rawResponse);
  }

  async clearAttentionRequest(
    params: ClearAttentionRequestRequest['params']
  ): Promise<z.infer<typeof ClearAttentionRequestResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ClearAttentionRequestRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.CLEAR_ATTENTION_REQUEST,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return ClearAttentionRequestResponseSchema.parse(rawResponse);
  }

  async addMessageReaction(
    params: MessageReactionRequestParams
  ): Promise<MessageReactionResponse> {
    return this.sendMessageReaction(
      DroidServerMethod.ADD_MESSAGE_REACTION,
      params
    );
  }

  async removeMessageReaction(
    params: MessageReactionRequestParams
  ): Promise<MessageReactionResponse> {
    return this.sendMessageReaction(
      DroidServerMethod.REMOVE_MESSAGE_REACTION,
      params
    );
  }

  private async sendMessageReaction(
    method:
      | DroidServerMethod.ADD_MESSAGE_REACTION
      | DroidServerMethod.REMOVE_MESSAGE_REACTION,
    params: MessageReactionRequestParams
  ): Promise<MessageReactionResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: AddMessageReactionRequest | RemoveMessageReactionRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = MessageReactionResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Message reaction request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  /**
   * The background work the runner counts for `sessionId` when asked: what
   * its load result reports as `backgroundWork`. Undefined from a runner that
   * predates the request, which is not asked, or that could not count.
   */
  async readBackgroundWork(sessionId: string): Promise<number | undefined> {
    if (
      !isProtocolVersionAtLeast(
        this.peerProtocolVersion,
        BACKGROUND_WORK_REQUEST_PROTOCOL_VERSION
      )
    ) {
      return undefined;
    }

    const request: GetBackgroundWorkRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.GET_BACKGROUND_WORK,
      params: { sessionId },
    };

    const response = GetBackgroundWorkResponseSchema.parse(
      await this.sendRequest(request, BACKGROUND_WORK_REQUEST_TIMEOUT_MS)
    );
    if (response.error) {
      throw new ProtocolError('Get background work request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response.result.backgroundWork;
  }

  async submitBugReport(
    userComment: string,
    clientLogs?: string,
    source?: SubmitBugReportRequest['params']['source'],
    tuiLogs?: string
  ): Promise<z.infer<typeof SubmitBugReportResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: SubmitBugReportRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.SUBMIT_BUG_REPORT,
      params: { userComment, clientLogs, source, tuiLogs },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = SubmitBugReportResponseSchema.parse(rawResponse);
    return response;
  }

  async getRewindInfo(
    params: {
      messageId: string;
    },
    timeout: number = this.requestTimeout
  ): Promise<z.infer<typeof GetRewindInfoResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.GET_REWIND_INFO as const,
      params: {
        sessionId: this.currentSessionId,
        messageId: params.messageId,
      },
    };

    const rawResponse = await this.sendRequest(request, timeout);
    return GetRewindInfoResponseSchema.parse(rawResponse);
  }

  async executeRewind(params: {
    messageId: string;
    filesToRestore: Array<{
      filePath: string;
      contentHash: string;
      size: number;
    }>;
    filesToDelete: Array<{ filePath: string }>;
    forkTitle: string;
  }): Promise<z.infer<typeof ExecuteRewindResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.EXECUTE_REWIND as const,
      params: {
        sessionId: this.currentSessionId,
        messageId: params.messageId,
        filesToRestore: params.filesToRestore,
        filesToDelete: params.filesToDelete,
        forkTitle: params.forkTitle,
      },
    };

    const rawResponse = await this.sendRequest(
      request,
      this.requestTimeout * 2
    );
    return ExecuteRewindResponseSchema.parse(rawResponse);
  }

  async compactSession(params: {
    customInstructions?: string;
    mode?: 'handoff';
  }): Promise<z.infer<typeof CompactSessionResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.COMPACT_SESSION as const,
      params: {
        customInstructions: params.customInstructions,
        mode: params.mode,
      },
    };

    const rawResponse = await this.sendRequest(request, COMPACTION_TIMEOUT);
    return CompactSessionResponseSchema.parse(rawResponse);
  }

  /** Summarizes the session the way `/handoff` does, without writing anything. */
  async getHandoffSummary(): Promise<
    z.infer<typeof GetHandoffSummaryResponseSchema>
  > {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: GetHandoffSummaryRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.GET_HANDOFF_SUMMARY,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, COMPACTION_TIMEOUT);
    return GetHandoffSummaryResponseSchema.parse(rawResponse);
  }

  /** Writes the short summary people joining a shared copy read first. */
  async summarizeForMembers(params: {
    handoffSummary: string;
  }): Promise<z.infer<typeof SummarizeForMembersResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: SummarizeForMembersRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.SUMMARIZE_FOR_MEMBERS,
      params: { handoffSummary: params.handoffSummary },
    };

    const rawResponse = await this.sendRequest(request, COMPACTION_TIMEOUT);
    return SummarizeForMembersResponseSchema.parse(rawResponse);
  }

  async forkSession(
    params?: z.infer<typeof ForkSessionRequestParamsSchema>
  ): Promise<z.infer<typeof ForkSessionResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.FORK_SESSION as const,
      params: params ?? {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return ForkSessionResponseSchema.parse(rawResponse);
  }

  async renameSession(
    params: RenameSessionRequestParams,
    requestId?: string
  ): Promise<z.infer<typeof RenameSessionResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: requestId ?? uuidv4(),
      method: DroidServerMethod.RENAME_SESSION as const,
      params: {
        title: params.title,
      },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return RenameSessionResponseSchema.parse(rawResponse);
  }

  async warmupCache(): Promise<z.infer<typeof WarmupCacheResponseSchema>> {
    const response = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      result: {},
    };

    return WarmupCacheResponseSchema.parse(response);
  }

  onNotification(
    callback: (notification: Record<string, unknown>) => void,
    filter?: { type?: string }
  ): () => void {
    const handler = (notification: SessionNotificationEvent): void => {
      if (
        filter?.type !== undefined &&
        filter.type !== notification.params.notification.type
      ) {
        return;
      }
      try {
        callback(notification);
      } catch (error) {
        // Consumer callbacks must not interrupt protocol handling.
        logWarn('[DroidClient] A notification callback threw', {
          errorName: errorName(error),
        });
      }
    };
    this.on(DroidClientEvent.SESSION_NOTIFICATION, handler);
    return () => this.off(DroidClientEvent.SESSION_NOTIFICATION, handler);
  }

  onError(callback: (error: Error) => void): () => void {
    const handler = (error: Error): void => {
      try {
        callback(error);
      } catch (callbackError) {
        // Consumer callbacks must not interrupt protocol handling.
        logWarn('[DroidClient] An error callback threw', {
          errorName: errorName(callbackError),
        });
      }
    };
    this.on(DroidClientEvent.ERROR, handler);
    if (this.transportError) {
      handler(this.transportError);
    }
    return () => this.off(DroidClientEvent.ERROR, handler);
  }

  setPermissionHandler(
    handler: (
      event: RequestPermissionEvent,
      setResponseMetadata?: ResponseMetadataSetter
    ) => Promise<PermissionHandlerResult> | PermissionHandlerResult
  ): void {
    this.permissionHandlers.set(
      'default',
      async (event, setResponseMetadata) =>
        await handler(event, setResponseMetadata)
    );
  }

  clearPermissionHandler(): void {
    this.permissionHandlers.delete('default');
  }

  setAskUserHandler(
    handler: (
      event: AskUserEvent,
      setResponseMetadata?: ResponseMetadataSetter
    ) => Promise<AskUserResult> | AskUserResult
  ): void {
    this.askUserHandlers.set(
      'default',
      async (event, setResponseMetadata) =>
        await handler(event, setResponseMetadata)
    );
    const held = this.heldQueuedAskUserRequests;
    this.heldQueuedAskUserRequests = [];
    for (const event of held) {
      void this.answerAskUserRequest(event).catch((error: unknown) => {
        this.logException(
          error,
          'Failed to answer a held queued ask-user request'
        );
      });
    }
  }

  clearAskUserHandler(): void {
    this.askUserHandlers.delete('default');
  }

  setPickOptionsHandler(
    handler: (
      event: PickOptionsEvent,
      setResponseMetadata?: ResponseMetadataSetter
    ) => Promise<PickOptionsResult> | PickOptionsResult
  ): void {
    this.pickOptionsHandlers.set(
      'default',
      async (event, setResponseMetadata) =>
        await handler(event, setResponseMetadata)
    );
  }

  clearPickOptionsHandler(): void {
    this.pickOptionsHandlers.delete('default');
  }

  async close(options?: { closeTransportFirst?: boolean }): Promise<void> {
    // Typed so callers can detect a transport-level cancellation by class
    // rather than by message text.
    const closeError = new DroidConnectionEndedError(
      'Droid client closed: pending requests cancelled'
    );
    this.ended ??= closeError;
    // A daemon restart preserves outstanding prompts for replay. Close the
    // worker's wire before rejecting its callbacks so a synthetic permission
    // cancellation cannot be delivered and written into the transcript.
    if (options?.closeTransportFirst) {
      try {
        await this.transport.close();
      } finally {
        this.rejectAllPending(closeError);
        this.permissionHandlers.clear();
        this.askUserHandlers.clear();
        this.heldQueuedAskUserRequests = [];
        this.removeAllListeners();
      }
      return;
    }
    this.rejectAllPending(closeError);
    this.permissionHandlers.clear();
    this.askUserHandlers.clear();
    this.heldQueuedAskUserRequests = [];
    this.pickOptionsHandlers.clear();
    this.removeAllListeners();
    await this.transport.close();
  }

  /**
   * Ends this client on its worker's fault, its transport's failure or a
   * refusal to serve, and tells error listeners. Later requests fail with the
   * latest fault, which `onError` replays to a listener that comes later.
   */
  private end(fault: Error): void {
    this.transportError = fault;
    this.ended ??= fault;
    this.rejectAllPending(fault);
    if (this.listenerCount(DroidClientEvent.ERROR) > 0) {
      this.emit(DroidClientEvent.ERROR, fault);
    }
  }

  private rejectAllPending(error: Error): void {
    this.peerKnown.reject(error);
    this.pendingRequests.forEach(({ timeoutId, reject }, requestId) => {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      reject(error);
      this.notifyRequestSettled(requestId);
    });
    this.pendingRequests.clear();

    this.pendingPermissionRequests.forEach(({ reject }) => {
      reject(error);
    });
    this.pendingPermissionRequests.clear();

    this.pendingAskUserRequests.forEach(({ reject }) => {
      reject(error);
    });
    this.pendingAskUserRequests.clear();

    this.pendingPickOptionsRequests.forEach(({ reject }) => {
      reject(error);
    });
    this.pendingPickOptionsRequests.clear();
  }

  private settleRequest(requestId: string): void {
    this.pendingRequests.delete(requestId);
    this.notifyRequestSettled(requestId);
  }

  private notifyRequestSettled(requestId: string): void {
    try {
      this.onRequestSettled?.(requestId);
    } catch (error) {
      // Routing cleanup must not affect request completion.
      logWarn('[DroidClient] Request-settled callback threw', {
        requestId,
        errorName: errorName(error),
      });
    }
  }

  /** `_meta` for an answer this client gives itself: its caller and the current trace context. */
  private responseMetadata(): TraceContextMeta {
    const meta: TraceContextMeta = {};
    const requestAttribution = this.getRequestAttribution?.();
    if (requestAttribution) meta.requestAttribution = requestAttribution;
    OtelTracing.injectContext(meta, OtelTracing.getCurrentContext());
    return meta;
  }

  private async sendResponse(
    response: JsonRpcBaseResponse,
    hostMeta: TraceContextMeta | undefined
  ): Promise<void> {
    const meta = hostMeta ?? this.responseMetadata();
    await this.transport.send(
      Object.keys(meta).length > 0 ? { ...response, _meta: meta } : response
    );
  }

  /** Starts a request's timer. A timeout of zero, or none, starts no timer. */
  private startRequestTimeout(
    request: Pick<JsonRpcBaseRequest, 'id' | 'method'>,
    timeout: number | undefined,
    expire: (error: TimeoutError) => void
  ): NodeJS.Timeout | undefined {
    if (!timeout) return undefined;
    return setTimeout(() => {
      expire(
        new TimeoutError('Send request timed out', {
          requestId: request.id,
          method: request.method,
          timeout,
        })
      );
    }, timeout);
  }

  /**
   * Whom `request` is made for, read once per request. A request that names a
   * minimum protocol version is its own caller on every client, so no worker
   * serves it unchecked; any other names whom the client's supplier names.
   */
  private callerOf(
    request: ClientRequest
  ): ClientRequestAttribution | undefined {
    const scoped = getRequestStore()?.requestAttribution;
    const named =
      request._meta?.requestAttribution ??
      (minimumProtocolVersionOf(scoped) === undefined
        ? this.getRequestAttribution?.()
        : scoped);
    return SENT_WITHOUT_MINIMUM.has(request.method)
      ? withoutMinimumProtocolVersion(named)
      : named;
  }

  private async sendRequest(
    request: ClientRequest,
    timeout?: number,
    { sessionId, requireSupport, onResponse }: SendRequestOptions = {}
  ): Promise<JsonRpcBaseResponse> {
    if (this.transportError) {
      // The latest recorded fault decides. After a refusal to serve, a caller
      // the worker is too old for is told so first, as `admit` does; after any
      // other fault nothing is asked of the caller. A feature the worker lacks
      // is reported next, then the fault itself.
      if (this.transportError instanceof DroidRefusalError) {
        this.assertServesIfKnown(this.callerOf(request));
      }
      requireSupport?.();
      throw this.transportError;
    }

    // Build metadata before registering the request so a failing supplier or
    // trace context cannot leave an unsent request pending until timeout.
    const requestAttribution = this.callerOf(request);
    const _meta: TraceContextMeta = { ...request._meta };
    delete _meta.requestAttribution;
    if (requestAttribution) _meta.requestAttribution = requestAttribution;
    OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());
    // Before the request is registered, so a refused one is never pending or
    // written. Only a caller with a minimum waits, and only for a worker that
    // has reported nothing: every other request is written in this tick.
    if (!this.assertServesIfKnown(requestAttribution)) {
      await this.admit(requestAttribution);
      // `close()` can run in the microtask between `admit` returning and here.
      if (this.ended) throw this.ended;
    }
    // A caller this worker cannot serve is told so, not that a feature is missing.
    requireSupport?.();
    const { _meta: _originalMeta, ...requestWithoutMeta } = request;
    const requestWithMeta: JsonRpcBaseRequest =
      Object.keys(_meta).length > 0
        ? { ...request, _meta }
        : requestWithoutMeta;

    // Set up a promise that will be resolved when the response arrives
    const responsePromise: Promise<JsonRpcBaseResponse> = new Promise(
      (resolve, reject) => {
        const timeoutId = this.startRequestTimeout(
          request,
          timeout,
          (error) => {
            this.settleRequest(request.id);
            reject(error);
          }
        );

        // Store promise handlers for when response arrives via handleMessage()
        this.pendingRequests.set(request.id, {
          method: request.method,
          resolve,
          reject,
          timeoutId,
          sessionId,
          onResponse,
        });
      }
    );

    // A failed write can reject this deferred before the caller's await
    // observes it. Observe it now to avoid a process-level unhandled
    // rejection; returning the original promise below still rejects the caller.
    void responsePromise.catch(() => {});

    // The deferred, not the write, owns this request's outcome: a child that
    // stops draining its stdin must not hold the caller past the request
    // timeout or close().
    void this.writeRequest(requestWithMeta);
    return responsePromise;
  }

  private async writeRequest(request: JsonRpcBaseRequest): Promise<void> {
    try {
      logInfo('[DroidClient] [daemon -> droid] sending request', {
        requestId: request.id,
        method: request.method,
      });
      await this.transport.send(request);
    } catch (error) {
      // If close() or the request timeout settled the request mid-write, the
      // entry is gone and the caller already observed that rejection, so
      // this failure has no owner left to report it.
      const pending = this.pendingRequests.get(request.id);
      if (!pending) {
        logWarn('[DroidClient] Failed to send an already settled request', {
          requestId: request.id,
          errorName: errorName(error),
        });
        return;
      }
      if (pending.timeoutId) {
        clearTimeout(pending.timeoutId);
      }
      this.settleRequest(request.id);
      pending.reject(
        new ProtocolError('[daemon -> droid] Failed to send request', {
          requestId: request.id,
          cause: error,
        })
      );
    }
  }

  private async handleMessage(message: JsonRpcMessage): Promise<void> {
    if (!this.peer) {
      const { factoryProtocolVersion } = peekResponseEnvelope(message);
      // Only a response that names no version says its worker predates them.
      if (factoryProtocolVersion !== undefined || message.type === 'response') {
        this.peer = { protocolVersion: factoryProtocolVersion };
        this.peerKnown.resolve();
      }
    }
    try {
      if (message.type === 'response') {
        this.handleResponse(message);
      } else {
        await this.handleEvent(message);
      }
    } catch (error) {
      // Only the error's name is logged: its message can carry the payload.
      logWarn('[DroidClient] Failed to dispatch message', {
        errorName: errorName(error),
      });
    }
  }

  /**
   * A worker that serves the protocol answers the probe as an unknown
   * method. Any other error is the worker refusing to serve, as one refused
   * at startup answers the first request it reads, and it reads none after
   * it: the refusal ends this client, so a caller waiting in `admit`, and
   * a request made before the worker's exit is reported, is told why
   * instead of reaching a worker that is going. A waiting caller whose
   * minimum the worker's reported protocol does not meet is told it is too
   * old instead.
   */
  private readProbeAnswer(probeId: string, response: unknown): void {
    const { error } = JsonRpcBaseResponseSchema.parse(response);
    if (!error || error.code === JsonRpcErrorCode.METHOD_NOT_FOUND) return;
    this.end(
      new DroidRefusalError({
        requestId: probeId,
        code: error.code,
        message: error.message,
        data: error.data,
      })
    );
  }

  private handleResponse(response: unknown): void {
    try {
      // Extract the ID first to look up the request method
      const responseId = peekResponseEnvelope(response).id;

      // Only process if we have an ID (error responses may have null ID)
      if (responseId !== null && responseId !== undefined) {
        const pending = this.pendingRequests.get(responseId);

        if (pending) {
          // Use method-specific schema for faster, more accurate validation
          let validatedResponse: JsonRpcBaseResponse;

          switch (pending.method) {
            case DroidServerMethod.INITIALIZE_SESSION:
              validatedResponse =
                InitializeSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.LOAD_SESSION:
              validatedResponse = LoadSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.LOAD_SESSION_PAGE:
              validatedResponse = LoadSessionPageResponseSchema.parse(response);
              break;
            case DroidServerMethod.UNLOAD_SESSION:
              validatedResponse = UnloadSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.ADMIT_SESSION_EVENT:
              validatedResponse =
                AdmitSessionEventResponseSchema.parse(response);
              break;
            case DroidServerMethod.WITHDRAW_SESSION_EVENT:
              validatedResponse =
                WithdrawSessionEventResponseSchema.parse(response);
              break;
            case DroidServerMethod.ADD_USER_MESSAGE:
              validatedResponse = AddUserMessageResponseSchema.parse(response);
              break;
            case DroidServerMethod.APPEND_MESSAGES:
              validatedResponse = AppendMessagesResponseSchema.parse(response);
              break;
            case DroidServerMethod.RESOLVE_QUEUED_USER_MESSAGE:
              validatedResponse =
                ResolveQueuedUserMessageResponseSchema.parse(response);
              break;
            case DroidServerMethod.INTERRUPT_SESSION:
              validatedResponse =
                InterruptSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.CLOSE_SESSION:
              validatedResponse = CloseSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.UPDATE_SESSION_SETTINGS:
              validatedResponse =
                UpdateSessionSettingsResponseSchema.parse(response);
              break;
            case DroidServerMethod.CHANGE_WORKING_DIRECTORY:
              validatedResponse =
                ChangeWorkingDirectoryResponseSchema.parse(response);
              break;
            case DroidServerMethod.TOGGLE_MCP_SERVER:
              validatedResponse = ToggleMcpServerResponseSchema.parse(response);
              break;
            case DroidServerMethod.AUTHENTICATE_MCP_SERVER:
              validatedResponse =
                AuthenticateMcpServerResponseSchema.parse(response);
              break;
            case DroidServerMethod.CANCEL_MCP_AUTH:
              validatedResponse = CancelMcpAuthResponseSchema.parse(response);
              break;
            case DroidServerMethod.CLEAR_MCP_AUTH:
              validatedResponse = ClearMcpAuthResponseSchema.parse(response);
              break;
            case DroidServerMethod.ADD_MCP_SERVER:
              validatedResponse = AddMcpServerResponseSchema.parse(response);
              break;
            case DroidServerMethod.REMOVE_MCP_SERVER:
              validatedResponse = RemoveMcpServerResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_MODELS:
              validatedResponse = ListModelsResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_MCP_REGISTRY:
              validatedResponse = ListMcpRegistryResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_MCP_TOOLS:
              validatedResponse = ListMcpToolsResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_TOOLS:
              validatedResponse = ListToolsResponseSchema.parse(response);
              break;
            case DroidServerMethod.REFRESH_CONNECTOR_TOOL_CATALOG:
              validatedResponse =
                RefreshConnectorToolCatalogResponseSchema.parse(response);
              break;
            case DroidServerMethod.TOGGLE_MCP_TOOL:
              validatedResponse = ToggleMcpToolResponseSchema.parse(response);
              break;
            case DroidServerMethod.SUBMIT_MCP_AUTH_CODE:
              validatedResponse =
                SubmitMcpAuthCodeResponseSchema.parse(response);
              break;
            case DroidServerMethod.SUBMIT_MCP_AUTH_ERROR:
              validatedResponse =
                SubmitMcpAuthErrorResponseSchema.parse(response);
              break;
            case DroidServerMethod.KILL_WORKER_SESSION:
              validatedResponse =
                KillWorkerSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_SKILLS:
              validatedResponse = ListSkillsResponseSchema.parse(response);
              break;
            case DroidServerMethod.SET_SKILL_DISABLED:
              validatedResponse =
                SetSkillDisabledResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_COMMANDS:
              validatedResponse = ListCommandsResponseSchema.parse(response);
              break;
            case DroidServerMethod.SUBMIT_BUG_REPORT:
              validatedResponse = SubmitBugReportResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_MCP_SERVERS:
              validatedResponse = ListMcpServersResponseSchema.parse(response);
              break;
            case DroidServerMethod.GET_REWIND_INFO:
              validatedResponse = GetRewindInfoResponseSchema.parse(response);
              break;
            case DroidServerMethod.EXECUTE_REWIND:
              validatedResponse = ExecuteRewindResponseSchema.parse(response);
              break;
            case DroidServerMethod.COMPACT_SESSION:
              validatedResponse = CompactSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.GET_HANDOFF_SUMMARY:
              validatedResponse =
                GetHandoffSummaryResponseSchema.parse(response);
              break;
            case DroidServerMethod.SUMMARIZE_FOR_MEMBERS:
              validatedResponse =
                SummarizeForMembersResponseSchema.parse(response);
              break;
            case DroidServerMethod.FORK_SESSION:
              validatedResponse = ForkSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.RENAME_SESSION:
              validatedResponse = RenameSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.GET_CONTEXT_STATS:
              validatedResponse = GetContextStatsResponseSchema.parse(response);
              break;
            case DroidServerMethod.GET_CONTEXT_BREAKDOWN:
              validatedResponse =
                GetContextBreakdownResponseSchema.parse(response);
              break;
            case DroidServerMethod.WARMUP_CACHE:
              validatedResponse = WarmupCacheResponseSchema.parse(response);
              break;
            case DroidServerMethod.KILL_BACKGROUND_PROCESS:
              validatedResponse =
                KillBackgroundProcessResponseSchema.parse(response);
              break;
            case DroidServerMethod.CLEAR_ATTENTION_REQUEST:
              validatedResponse =
                ClearAttentionRequestResponseSchema.parse(response);
              break;
            case DroidServerMethod.ADD_MESSAGE_REACTION:
            case DroidServerMethod.REMOVE_MESSAGE_REACTION:
              validatedResponse = MessageReactionResponseSchema.parse(response);
              break;
            case DroidServerMethod.GET_BACKGROUND_WORK:
              validatedResponse =
                GetBackgroundWorkResponseSchema.parse(response);
              break;
            default: {
              // Exhaustiveness check - TypeScript will error if we missed a method
              const exhaustiveCheck: never = pending.method;
              throw new DroidClientError(
                'Unsupported method in response handler',
                {
                  method: exhaustiveCheck,
                }
              );
            }
          }

          if (pending.timeoutId) {
            clearTimeout(pending.timeoutId);
          }
          this.settleRequest(responseId);
          pending.resolve(validatedResponse);
          this.invokeOnResponse(
            pending.onResponse,
            validatedResponse,
            responseId
          );
        } else if (responseId === this.probeId) {
          this.probeId = undefined;
          this.readProbeAnswer(responseId, response);
        } else {
          // Response for a request that isn't pending (could be timed out or never sent)
          // Use generic schema as we don't know the method
          const validatedResponse = JsonRpcBaseResponseSchema.parse(response);
          logInfo(
            '[DroidClient] Received response for request not in pending map',
            {
              requestId: validatedResponse.id ?? undefined,
            }
          );
        }
      }
    } catch (error) {
      // A response failed validation or handling. Rather than crashing
      // the pending request with an out-of-band ProtocolError or
      // surfacing a user-visible ERROR notification, synthesize a
      // structurally valid JsonRpcBaseResponseFailure and route it
      // through the normal resolve path so callers see a well-formed
      // failure response (their `if (response.error)` branch will fire).
      //
      // Distinguish failure classes:
      //   - ZodError      → PARSE_ERROR  (schema/shape violation)
      //   - anything else → INTERNAL_ERROR (coding bug, unexpected throw)
      const { id: responseId, factoryProtocolVersion } =
        peekResponseEnvelope(response);
      const pending =
        responseId !== null && responseId !== undefined
          ? this.pendingRequests.get(responseId)
          : undefined;
      const zodIssues =
        error instanceof z.ZodError
          ? error.issues.map((issue) => ({
              path: issue.path,
              code: issue.code,
              message: issue.message,
            }))
          : undefined;
      logException(error, 'Invalid response format', {
        ...(error instanceof DroidClientError ? error.metadata : undefined),
        method: pending?.method,
        requestId: responseId ?? undefined,
        zodIssues,
      });
      const err = error instanceof Error ? error : new Error(String(error));
      const code =
        error instanceof z.ZodError
          ? JsonRpcErrorCode.PARSE_ERROR
          : JsonRpcErrorCode.INTERNAL_ERROR;
      const message =
        code === JsonRpcErrorCode.PARSE_ERROR
          ? 'Invalid response format'
          : 'Internal error while handling response';

      if (responseId === null || responseId === undefined) {
        // Nothing we can correlate this to; log and drop.
        return;
      }

      if (!pending) {
        // Response for a request that isn't pending (timed out, etc.);
        // log and drop, no user-visible error.
        logInfo(
          '[DroidClient] Dropping unhandleable response with no pending request',
          {
            requestId: responseId,
            code,
            message: err.message,
          }
        );
        return;
      }

      if (pending.timeoutId) {
        clearTimeout(pending.timeoutId);
      }
      this.settleRequest(responseId);

      const syntheticFailure: JsonRpcBaseResponseFailure = {
        jsonrpc: JSONRPC_VERSION,
        type: 'response',
        factoryApiVersion: LEGACY_FACTORY_API_VERSION,
        factoryProtocolVersion,
        id: responseId,
        error: {
          code,
          message,
          data: err.message,
        },
      };
      pending.resolve(syntheticFailure);
    }
  }

  private invokeOnResponse(
    onResponse: ((response: JsonRpcBaseResponse) => void) | undefined,
    response: JsonRpcBaseResponse,
    requestId: string | number
  ): void {
    if (!onResponse) return;
    try {
      void Promise.resolve(onResponse(response)).catch((error: unknown) => {
        logException(error, '[DroidClient] onResponse callback rejected', {
          requestId: String(requestId),
        });
      });
    } catch (error) {
      logException(error, '[DroidClient] onResponse callback threw', {
        requestId: String(requestId),
      });
    }
  }

  private async handleEvent(event: unknown): Promise<void> {
    try {
      // A page goes to the load that asked for it, here, in the step that
      // dispatches session notifications: an await before the hand-off would
      // let a later notification pass it.
      if (
        DroidClient.getNestedString(event, ['method']) ===
        DroidClientMethod.SESSION_PAGE
      ) {
        const { requestId, page } =
          SessionPageNotificationSchema.parse(event).params;
        this.pageTakers.get(requestId)?.(page);
        return;
      }

      const validatedEvent = CliRequestOrNotificationSchema.parse(event);

      if (validatedEvent.method === DroidClientMethod.SESSION_NOTIFICATION) {
        const notification = validatedEvent.params.notification;
        if (
          notification.type === SessionNotificationType.AGENT_TURN_COMPLETED
        ) {
          this.completedTurnObserved = true;
        } else if (
          notification.type ===
            SessionNotificationType.DROID_WORKING_STATE_CHANGED &&
          DROID_RUNNING_STATES.has(notification.newState)
        ) {
          // A prompt that outlives its turn publishes Waiting after the
          // completion; only real agent work starts a new turn.
          this.completedTurnObserved = false;
        } else if (
          notification.type === SessionNotificationType.PERMISSION_RESOLVED
        ) {
          // A request the handler has not answered was resolved by the CLI
          // itself, such as an aborted tool call's, so no answer is owed.
          this.pendingPermissionRequests
            .get(notification.requestId)
            ?.withdraw();
        } else if (
          notification.type === SessionNotificationType.ASK_USER_RESOLVED
        ) {
          // Requests the CLI no longer waits on (e.g. a queued set recorded
          // from another client or re-asked under a fresh id) owe no response.
          for (const requestId of notification.requestIds) {
            this.pendingAskUserRequests.get(requestId)?.withdraw();
          }
        }
        this.emit(DroidClientEvent.SESSION_NOTIFICATION, validatedEvent);
      } else if (
        validatedEvent.method === DroidClientMethod.REQUEST_PERMISSION
      ) {
        await this.handlePermissionRequest(validatedEvent);
      } else if (validatedEvent.method === DroidClientMethod.ASK_USER) {
        await this.handleAskUserRequest(validatedEvent);
      } else if (validatedEvent.method === DroidClientMethod.PICK_OPTIONS) {
        await this.handlePickOptionsRequest(validatedEvent);
      } else if (validatedEvent.method === DroidClientMethod.DISCONNECT) {
        this.disconnected = true;
      }
    } catch (error) {
      const { protocolVersionMismatch } = inspectJsonRpcEnvelope(event);
      const method = DroidClient.getNestedString(event, ['method']);
      const notificationType = DroidClient.getNestedString(event, [
        'params',
        'notification',
        'type',
      ]);
      const sessionId =
        this.currentSessionId ??
        DroidClient.getNestedString(event, ['params', 'sessionId']);

      const meta = {
        value: {
          method: method ?? undefined,
          notificationType: notificationType ?? undefined,
          protocolVersionMismatch: protocolVersionMismatch ?? undefined,
          sessionId: sessionId ?? undefined,
        },
      };

      // Version skew (the peer advertises a newer protocol) is expected;
      // log at info level. Everything else is a real schema violation and
      // is still logged but at a higher severity for observability.
      if (protocolVersionMismatch) {
        logInfo(
          '[DroidClient] Dropping unsupported event from newer peer',
          meta
        );
      } else {
        logWarn('[DroidClient] Dropping malformed event', {
          ...meta,
          cause: error,
        });
      }

      // If the malformed event was a request (CLI waiting on a reply),
      // respond with a well-formed JSON-RPC failure so the peer's pending
      // promise resolves instead of hanging until timeout.
      await this.replyWithParseFailureIfRequest(error, event);
    }
  }

  /**
   * When an incoming CLI->client request fails to parse, send back a
   * structurally valid JsonRpcBaseResponseFailure so the peer's pending
   * request doesn't hang. No-ops for notifications (no id to reply on)
   * or events we can't correlate.
   */
  private async replyWithParseFailureIfRequest(
    error: unknown,
    event: unknown
  ): Promise<void> {
    const type = DroidClient.getNestedString(event, ['type']);
    const id = DroidClient.getNestedString(event, ['id']);
    if (type !== 'request' || !id) {
      return;
    }

    const err = error instanceof Error ? error : new Error(String(error));
    const code =
      error instanceof z.ZodError
        ? JsonRpcErrorCode.INVALID_REQUEST
        : JsonRpcErrorCode.INTERNAL_ERROR;
    const message =
      code === JsonRpcErrorCode.INVALID_REQUEST
        ? 'Invalid request format'
        : 'Internal error while handling request';

    const errorResponse: JsonRpcBaseResponseFailure = {
      jsonrpc: JSONRPC_VERSION,
      type: 'response',
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id,
      error: {
        code,
        message,
        data: err.message,
      },
    };

    try {
      await this.sendResponse(errorResponse, undefined);
    } catch (sendError) {
      // Best-effort: if the transport itself is broken we can't tell the
      // peer anyway. Log and continue — do not surface a user-visible
      // ERROR notification.
      logException(
        sendError,
        'Failed to send parse-failure response back to peer',
        sendError instanceof DroidClientError ? sendError.metadata : undefined
      );
    }
  }

  private logException(error: unknown, message: string): void {
    if (
      error instanceof RequestCancelledError ||
      isDroidConnectionEnded(error)
    ) {
      logInfo(message, { cause: error });
    } else {
      logException(
        error,
        message,
        error instanceof DroidClientError ? error.metadata : undefined
      );
    }
  }

  private async handlePermissionRequest(
    event: RequestPermissionEvent
  ): Promise<void> {
    if (this.pendingPermissionRequests.has(event.id)) {
      logInfo('[DroidClient] Ignoring duplicate pending permission request', {
        requestId: event.id,
      });
      return;
    }

    logInfo('[DroidClient] Handling permission request', {
      requestId: event.id,
      count: event.params.toolUses.length,
    });

    let hostMeta: TraceContextMeta | undefined;
    const setResponseMetadata: ResponseMetadataSetter = (meta) => {
      hostMeta = meta;
    };
    this.emit(DroidClientEvent.REQUEST_PERMISSION, event);

    let result: z.infer<typeof RequestPermissionResultSchema> = {
      selectedOption: ToolConfirmationOutcome.Cancel,
    };
    const handler = this.permissionHandlers.get('default');
    if (handler) {
      try {
        logInfo('[DroidClient] Waiting for permission handler to resolve', {
          requestId: event.id,
        });

        // Wrap handler call to track and allow cancellation on close
        const handlerPromise = new Promise<
          PermissionHandlerResult | typeof PERMISSION_WITHDRAWN
        >((resolve, reject) => {
          this.pendingPermissionRequests.set(event.id, {
            reject,
            withdraw: () => {
              this.pendingPermissionRequests.delete(event.id);
              resolve(PERMISSION_WITHDRAWN);
            },
          });
          handler(event, setResponseMetadata)
            .then(resolve)
            .catch(reject)
            .finally(() => {
              this.pendingPermissionRequests.delete(event.id);
            });
        });

        const handlerResult = await handlerPromise;
        if (handlerResult === PERMISSION_WITHDRAWN) {
          logInfo('[DroidClient] Permission request withdrawn', {
            requestId: event.id,
          });
          return;
        }
        if (
          typeof handlerResult === 'string' &&
          handlerResult === ToolConfirmationOutcome.ProceedEdit
        ) {
          throw new DroidClientError(
            'Permission handler returned proceed_edit without editedSpecContent'
          );
        }

        const parsedHandlerResult = RequestPermissionResultSchema.safeParse(
          typeof handlerResult === 'string'
            ? { selectedOption: handlerResult }
            : handlerResult
        );

        if (parsedHandlerResult.success) {
          result = parsedHandlerResult.data;
        } else {
          throw new DroidClientError(
            'Permission handler returned invalid result',
            {
              cause: parsedHandlerResult.error,
            }
          );
        }

        if (
          !isOfferedPermissionOutcome(
            event.params.options,
            result.selectedOption
          )
        ) {
          throw new DroidClientError(
            `Permission handler selected unavailable option: ${result.selectedOption}`,
            { selectedOption: result.selectedOption }
          );
        }

        logInfo('[DroidClient] Permission handler resolved', {
          requestId: event.id,
          result: result.selectedOption,
        });
      } catch (error) {
        this.logException(
          error,
          'Failed to handle permission request (processing)'
        );
        const err = error instanceof Error ? error : new Error(String(error));
        this.emit(
          DroidClientEvent.SESSION_NOTIFICATION,
          DroidClient.createNotificationEvent(
            DroidClient.createErrorNotification(err)
          )
        );

        // Delete in case the top level promise was rejected before the finally bloc runs
        this.pendingPermissionRequests.delete(event.id);

        const cancelResponse: RequestPermissionResponse = {
          type: 'response',
          jsonrpc: JSONRPC_VERSION,
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          id: event.id,
          result: {
            selectedOption: ToolConfirmationOutcome.Cancel,
          },
        };

        try {
          await this.sendResponse(cancelResponse, hostMeta);
        } catch (sendError) {
          this.logException(
            sendError,
            'Failed to handle permission request (send cancellation)'
          );
          const sendErr =
            sendError instanceof Error
              ? sendError
              : new Error(String(sendError));
          this.emit(
            DroidClientEvent.SESSION_NOTIFICATION,
            DroidClient.createNotificationEvent(
              DroidClient.createErrorNotification(sendErr)
            )
          );
        }
        return;
      }
    }

    const response: RequestPermissionResponse = {
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: event.id,
      result,
    };

    logInfo('[DroidClient] Sending permission response back to CLI', {
      requestId: event.id,
      result: String(result.selectedOption),
    });
    await this.sendResponse(response, hostMeta);
  }

  private async handleAskUserRequest(event: AskUserEvent): Promise<void> {
    logInfo('[DroidClient] Handling ask-user request', {
      requestId: event.id,
      toolCallId: event.params.toolCallId,
      count: event.params.questions.length,
    });

    this.emit(DroidClientEvent.ASK_USER, event);
    if (event.params.blocking === false && !this.answersQueuedAskUser) {
      logInfo(
        '[DroidClient] Leaving queued ask-user request pending for another client',
        { requestId: event.id }
      );
      return;
    }
    if (
      event.params.blocking === false &&
      !this.askUserHandlers.has('default')
    ) {
      this.heldQueuedAskUserRequests.push(event);
      logInfo(
        '[DroidClient] Holding queued ask-user request until a handler is set',
        { requestId: event.id }
      );
      return;
    }
    await this.answerAskUserRequest(event);
  }

  private async answerAskUserRequest(event: AskUserEvent): Promise<void> {
    let hostMeta: TraceContextMeta | undefined;
    const setResponseMetadata: ResponseMetadataSetter = (meta) => {
      hostMeta = meta;
    };
    let result: AskUserResult = { cancelled: true, answers: [] };
    const handler = this.askUserHandlers.get('default');
    if (handler) {
      try {
        logInfo('[DroidClient] Waiting for ask-user handler to resolve', {
          requestId: event.id,
        });

        const handlerPromise = new Promise<
          AskUserResult | typeof ASK_USER_WITHDRAWN
        >((resolve, reject) => {
          this.pendingAskUserRequests.set(event.id, {
            reject,
            withdraw: () => {
              this.pendingAskUserRequests.delete(event.id);
              resolve(ASK_USER_WITHDRAWN);
            },
          });
          handler(event, setResponseMetadata)
            .then(resolve)
            .catch(reject)
            .finally(() => {
              this.pendingAskUserRequests.delete(event.id);
            });
        });

        const handlerResult = await handlerPromise;
        if (handlerResult === ASK_USER_WITHDRAWN) {
          logInfo('[DroidClient] Ask-user request resolved by CLI', {
            requestId: event.id,
          });
          return;
        }

        const parsedResult = AskUserResultSchema.safeParse(handlerResult);
        if (!parsedResult.success) {
          throw new DroidClientError(
            'AskUser handler returned invalid result',
            {
              cause: parsedResult.error,
            }
          );
        }
        result = parsedResult.data;

        logInfo('[DroidClient] Ask-user handler resolved', {
          requestId: event.id,
          cancelled: result.cancelled ?? false,
          count: result.answers.length,
        });
      } catch (error) {
        this.logException(error, 'Failed to handle ask-user request');
        const err = error instanceof Error ? error : new Error(String(error));
        this.emit(
          DroidClientEvent.SESSION_NOTIFICATION,
          DroidClient.createNotificationEvent(
            DroidClient.createErrorNotification(err)
          )
        );

        // Delete in case the top level promise was rejected before the finally block runs
        this.pendingAskUserRequests.delete(event.id);

        // A cancel result to a queued set reads as the user dismissing it, so
        // a queued request that failed on this side is reported as a failure.
        const cancelResponse: AskUserResponse | JsonRpcBaseResponseFailure =
          event.params.blocking === false
            ? {
                jsonrpc: JSONRPC_VERSION,
                factoryApiVersion: LEGACY_FACTORY_API_VERSION,
                factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
                type: 'response',
                id: event.id,
                error: {
                  code: JsonRpcErrorCode.INTERNAL_ERROR,
                  message: 'The queued AskUser request could not be answered',
                },
              }
            : {
                jsonrpc: JSONRPC_VERSION,
                factoryApiVersion: LEGACY_FACTORY_API_VERSION,
                factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
                type: 'response',
                id: event.id,
                result: {
                  cancelled: true,
                  answers: [],
                },
              };

        try {
          await this.sendResponse(cancelResponse, hostMeta);
        } catch (sendError) {
          this.logException(sendError, 'Failed to send ask-user cancellation');
        }
        return;
      }
    }

    const response: AskUserResponse = {
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: event.id,
      result,
    };

    logInfo('[DroidClient] Sending ask-user response back to CLI', {
      requestId: event.id,
      cancelled: result.cancelled ?? false,
    });

    await this.sendResponse(response, hostMeta);
  }

  /**
   * Same shape as the ask-user round trip: the handler (a UI) resolves with
   * the user's selection, and any failure or missing handler answers the CLI
   * with a cancellation so its tool call never hangs. A handler that rejects
   * with {@link PickOptionsUnavailableError} is relayed as that JSON-RPC
   * error instead, which the CLI does not read as the user's cancel.
   */
  private async handlePickOptionsRequest(
    event: PickOptionsEvent
  ): Promise<void> {
    logInfo('[DroidClient] Handling pick-options request', {
      requestId: event.id,
      toolCallId: event.params.toolCallId,
      count: event.params.rows.length,
    });

    let hostMeta: TraceContextMeta | undefined;
    const setResponseMetadata: ResponseMetadataSetter = (meta) => {
      hostMeta = meta;
    };
    this.emit(DroidClientEvent.PICK_OPTIONS, event);
    let result: PickOptionsResult = { cancelled: true, selectedIds: [] };
    const handler = this.pickOptionsHandlers.get('default');
    if (handler) {
      try {
        const handlerPromise = new Promise<PickOptionsResult>(
          (resolve, reject) => {
            this.pendingPickOptionsRequests.set(event.id, { reject });
            handler(event, setResponseMetadata)
              .then(resolve)
              .catch(reject)
              .finally(() => {
                this.pendingPickOptionsRequests.delete(event.id);
              });
          }
        );

        const parsedResult = PickOptionsResultSchema.safeParse(
          await handlerPromise
        );
        if (!parsedResult.success) {
          throw new DroidClientError(
            'PickOptions handler returned invalid result',
            { cause: parsedResult.error }
          );
        }
        result = parsedResult.data;
      } catch (error) {
        this.pendingPickOptionsRequests.delete(event.id);
        if (error instanceof PickOptionsUnavailableError) {
          logInfo('[DroidClient] Pick-options request unavailable', {
            requestId: event.id,
            code: error.rpcError.code,
          });
          const failure: JsonRpcBaseResponseFailure = {
            jsonrpc: JSONRPC_VERSION,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            type: 'response',
            id: event.id,
            error: error.rpcError,
          };
          try {
            await this.sendResponse(failure, hostMeta);
          } catch (sendError) {
            this.logException(sendError, 'Failed to send pick-options failure');
          }
          return;
        }
        this.logException(error, 'Failed to handle pick-options request');
        const err = error instanceof Error ? error : new Error(String(error));
        this.emit(
          DroidClientEvent.SESSION_NOTIFICATION,
          DroidClient.createNotificationEvent(
            DroidClient.createErrorNotification(err)
          )
        );

        const cancelResponse: PickOptionsResponse = {
          jsonrpc: JSONRPC_VERSION,
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          type: 'response',
          id: event.id,
          result: { cancelled: true, selectedIds: [] },
        };
        try {
          await this.sendResponse(cancelResponse, hostMeta);
        } catch (sendError) {
          this.logException(
            sendError,
            'Failed to send pick-options cancellation'
          );
        }
        return;
      }
    }

    const response: PickOptionsResponse = {
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: event.id,
      result,
    };
    await this.sendResponse(response, hostMeta);
  }

  private static getErrorType(error: Error): DroidErrorType {
    switch (error.constructor) {
      case ConnectionError:
      case DroidConnectionEndedError:
        return DroidErrorType.CONNECTION_ERROR;
      case ProtocolError:
      case DroidRefusalError:
        return DroidErrorType.PROTOCOL_ERROR;
      case SessionError:
        return DroidErrorType.SESSION_ERROR;
      case TimeoutError:
        return DroidErrorType.TIMEOUT_ERROR;
      case ProcessExitError:
        return DroidErrorType.PROCESS_EXIT_ERROR;
      case DroidClientError:
        return DroidErrorType.DROID_CLIENT_ERROR;
      default:
        return DroidErrorType.ERROR;
    }
  }

  private static createErrorNotification(error: Error): SessionNotification {
    return {
      type: SessionNotificationType.ERROR,
      message: error.message,
      errorType: DroidClient.getErrorType(error),
      timestamp: new Date().toISOString(),
      ...(error instanceof ProcessExitError && error.exitCode !== undefined
        ? { exitCode: error.exitCode }
        : {}),
      error: {
        name: error.name,
        message: error.message,
      },
    };
  }

  private static getNestedString(
    value: unknown,
    path: string[]
  ): string | null {
    let current: unknown = value;

    for (const key of path) {
      if (!DroidClient.isRecord(current)) {
        return null;
      }

      current = current[key];
    }

    return typeof current === 'string' ? current : null;
  }

  private static isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
  }

  /**
   * Create a full SessionNotificationEvent for locally-generated notifications.
   * Used when the SDK needs to emit error notifications that weren't received from the CLI.
   */
  private static createNotificationEvent(
    notification: SessionNotification
  ): SessionNotificationEvent {
    return {
      jsonrpc: JSONRPC_VERSION,
      type: 'notification' as const,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DroidClientMethod.SESSION_NOTIFICATION,
      params: { notification },
    };
  }
}
