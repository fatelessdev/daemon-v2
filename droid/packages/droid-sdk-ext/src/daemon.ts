import resolveCallerCwd from '#resolve-caller-cwd';
import {
  ConnectionClosedError,
  DaemonSessionController,
  DroidEvent,
  IPC_DAEMON_URL,
  MultiSessionStateManager,
} from '@factory/daemon-sdk';
import {
  ConnectionFailureError,
  ConnectionFailureReason,
  DEFAULT_CONNECTION_CONFIG,
  MACHINE_TYPE_CONFIG,
} from '@factory/daemon-sdk/session';
import {
  DroidClientError,
  PeerProtocolTooOldError,
} from '@factory/droid-sdk-core/errors';
import {
  ConnectionState,
  DaemonObserveSessionRequestParamsSchema,
  isLoopbackHost,
  LOCAL_MACHINE_ID,
  MachineType,
  SDK_DAEMON_PROTOCOL_VERSION,
} from '@factory/droid-sdk-core/protocol/daemon';
import { ClientType } from '@factory/droid-sdk-core/protocol/shared';

import { REMOTE_DROID_TOO_OLD, SDK_REQUEST_ATTRIBUTION } from './constants.js';
import { createDaemonResources } from './daemon-resource-adapters.js';
import {
  bindSessionMessages,
  createSessionsResource,
  toDaemonSessionSummary,
  type AvailableSession,
  type CreateSessionOptions,
  type SessionsResource,
} from './daemon-sessions-resource.js';
import { type AuthenticationError, ConnectionError } from './errors.js';
import { Observation, type ObserverLink } from './session-observer.js';
import {
  apiKeyAsSent,
  daemonAuthenticationError,
  droidTooOld,
  floorRefusal,
  type TooOldDroid,
} from './utils.js';
import {
  listWorkstreamRecords,
  toOrchestratorOptions,
  type WorkstreamSettings,
  type WorkstreamSettingsUpdate,
  type WorkstreamSummary,
} from './workstreams.js';

import type { DaemonResources, DistributiveOmit } from './daemon-resources.js';
import type { HandlerOptions } from './handlers.js';
import type { DroidSession, SessionLink } from './session.js';
import type {
  FactoryDaemonConfig,
  FactoryDroidEvents,
  IDaemonClient,
  PendingAskUserRequest,
  PendingPermission,
} from '@factory/daemon-sdk';

export interface DaemonAuth {
  apiKey: string;
}

export interface ConnectToDaemonOptions extends HandlerOptions {
  url: string;
  auth: DaemonAuth;
  /**
   * Called with each connection failure that reconnecting cannot fix, such as
   * a rejected API key, at the first connection and at every reconnect. The
   * error's `reason` is a `ConnectionFailureReason`. A droid below the SDK's
   * protocol floor is not reported here: `connectToDaemon()` rejects, and a
   * reconnect that reaches one ends the connection.
   */
  onAuthenticationError?: (error: Error) => void;
}

export interface ConnectedDroid extends DaemonResources {
  readonly sessions: SessionsResource;
  disconnect(): void;
}

/**
 * What a connection's owner does as session handles come and go, and when
 * the connection ends.
 * @internal
 */
interface ConnectionLifetime {
  /** Called with `true` when a handle or an observer takes the first session id, and `false` when the last held id is freed. */
  onSessionHandles?(attached: boolean): void;
  /** Called once, when the connection ends: `disconnect()`, or a close the controller will not recover from. */
  onDisconnect?(): void;
}

/** What holds a session's id on this connection: a handle, or an observer. */
type HeldSession =
  | { readonly kind: 'control'; readonly link: SessionLink }
  | { readonly kind: 'observer'; readonly link: ObserverLink };

class ConnectedDroidImpl implements Omit<
  ConnectedDroid,
  keyof DaemonResources
> {
  readonly sessions: SessionsResource;

  // A #private field is not an own enumerable property, so it does not show
  // as a member of the connection.
  readonly #createWithMintedId: (
    options: CreateSessionOptions
  ) => Promise<DroidSession>;

  /** At most one per id; only a `control` entry answers prompts. */
  private readonly held = new Map<string, HeldSession>();

  private disconnected = false;

  /** Permissions being answered: the handle chosen on arrival keeps one until it settles, and a re-announcement widening its surfaces is not a new prompt. */
  private readonly openPermissionIds = new Set<string>();

  // Only a handle answers. A request no handle here takes gets no answer from
  // this connection, a Cancel included, and is not added to
  // `openPermissionIds`, so a handle attached here later takes it when droid
  // announces it again. Until some client answers, the turn waits: droid
  // never times a request out.
  private readonly permissionHandler = (permission: PendingPermission) => {
    if (this.openPermissionIds.has(permission.requestId)) return;
    const session = this.getPermissionSession(permission);
    if (!session) return;
    this.openPermissionIds.add(permission.requestId);
    void session.respondToPermission(permission).finally(() => {
      this.openPermissionIds.delete(permission.requestId);
    });
  };

  private readonly askUserHandler = (request: PendingAskUserRequest) => {
    void this.controlHandle(request.sessionId)?.respondToAskUser(request);
  };

  private readonly sessionNotificationHandler: FactoryDroidEvents['sessionNotification'] =
    ({ sessionId, notification, observed }) => {
      const held = this.held.get(sessionId);
      // A marked frame is an observer's copy. An unmarked one goes to
      // whichever holds the id: the connection also listens to each subagent
      // its sessions start, and an observer of one hears it that way.
      if (observed && held?.kind !== 'observer') return;
      held?.link.handleNotification(notification);
    };

  private readonly disconnectedHandler = (
    code: number,
    reason: string,
    final: boolean
  ) => {
    const failure = this.controller.getConnectionStatus().lastConnectionFailure;
    // The controller records a retryable failure for every close it did not
    // ask for, so only one it will not retry says why the connection ended.
    const cause =
      this.refused(failure) ??
      (failure?.retryable === false
        ? failure
        : new ConnectionClosedError(code, reason));
    for (const [sessionId, { link }] of [...this.held]) {
      link.disconnect(
        new ConnectionError(this.sessionEnded(sessionId), { cause })
      );
    }
    if (final) this.disconnect();
  };

  private constructor(
    private readonly controller: DaemonSessionController,
    apiKey: string,
    handlers: HandlerOptions,
    private readonly lifetime: ConnectionLifetime,
    private readonly sessionEnded: SessionEnded,
    cwd: (path: string) => string,
    private readonly refused: Refused
  ) {
    const { sessions, createWithMintedId } = createSessionsResource({
      controller,
      apiKey,
      defaultHandlers: handlers,
      cwd,
      registerSession: (session) => {
        this.take(session.handle.id, { kind: 'control', link: session });
      },
      unregisterSession: (session) => {
        this.free(session.handle.id, session);
      },
      observeSession: async (unchecked) => {
        this.ensureConnected();
        // Checked before the slot: a request that fails validation before
        // send would read as a lost reply, and its release would fail the
        // same way, so nothing would ever free the slot.
        const sessionId =
          DaemonObserveSessionRequestParamsSchema.shape.sessionId.parse(
            unchecked
          );
        // A dial that fails before it opens emits no Disconnected, so a slot
        // taken on it would never be freed.
        const connectionId = controller.isFullyConnected()
          ? controller.getConnectionId()
          : null;
        if (connectionId === null) {
          throw new ConnectionError('The droid connection is not open.');
        }
        const observation: Observation = new Observation(
          sessionId,
          connectionId,
          { controller, free: () => this.free(sessionId, observation) }
        );
        this.take(sessionId, { kind: 'observer', link: observation });
        return await observation.open();
      },
      ensureConnected: () => this.ensureConnected(),
    });
    this.sessions = sessions;
    this.#createWithMintedId = createWithMintedId;
    controller.on(DroidEvent.PermissionRequested, this.permissionHandler);
    controller.on(DroidEvent.AskUserRequested, this.askUserHandler);
    controller.on(
      DroidEvent.SessionNotification,
      this.sessionNotificationHandler
    );
    controller.on(ConnectionState.Disconnected, this.disconnectedHandler);
  }

  static create(
    controller: DaemonSessionController,
    apiKey: string,
    handlers: HandlerOptions,
    lifetime: ConnectionLifetime,
    sessionEnded: SessionEnded,
    cwd: (path: string) => string,
    refused: Refused
  ): ConnectedDroid {
    const droid = new ConnectedDroidImpl(
      controller,
      apiKey,
      handlers,
      lifetime,
      sessionEnded,
      cwd,
      refused
    );
    // Composing here, not inside the constructor, lets the compiler check the
    // ConnectedDroid shape from Object.assign's return type.
    return Object.assign(
      droid,
      createDaemonResources(controller, () => droid.ensureConnected(), {
        start: async (options) => {
          droid.ensureConnected();
          return await droid.#createWithMintedId(
            toOrchestratorOptions(options)
          );
        },
        list: async ({ includeArchived } = {}) =>
          await droid.listWorkstreams(includeArchived),
        updateSettings: async (orchestrator, patch) =>
          await droid.updateWorkstreamSettings(orchestrator, patch),
      })
    );
  }

  disconnect(): void {
    if (this.disconnected) return;
    this.disconnected = true;
    this.controller.off(DroidEvent.PermissionRequested, this.permissionHandler);
    this.controller.off(DroidEvent.AskUserRequested, this.askUserHandler);
    this.controller.off(
      DroidEvent.SessionNotification,
      this.sessionNotificationHandler
    );
    this.controller.off(ConnectionState.Disconnected, this.disconnectedHandler);
    for (const { link } of [...this.held.values()]) {
      link.disconnect(new ConnectionError('Droid connection disconnected'));
    }
    const sessionStateManager = this.controller.getSessionStateManager();
    this.controller.destroy();
    sessionStateManager.clear();
    this.lifetime.onDisconnect?.();
  }

  private ensureConnected(): void {
    if (this.disconnected) {
      throw new Error('Droid connection is disconnected');
    }
  }

  private take(id: string, entry: HeldSession): void {
    if (this.held.has(id)) {
      throw new DroidClientError(
        `Session ${id} is already attached on this connection`,
        { sessionId: id }
      );
    }
    this.held.set(id, entry);
    if (this.held.size === 1) this.lifetime.onSessionHandles?.(true);
  }

  /** Frees `id` if `link` still holds it. */
  private free(id: string, link: SessionLink | ObserverLink): void {
    if (this.held.get(id)?.link !== link) return;
    this.held.delete(id);
    if (this.held.size === 0) this.lifetime.onSessionHandles?.(false);
  }

  private controlHandle(id: string): SessionLink | undefined {
    const held = this.held.get(id);
    return held?.kind === 'control' ? held.link : undefined;
  }

  private async listWorkstreams(
    includeArchived: boolean | undefined
  ): Promise<WorkstreamSummary[]> {
    this.ensureConnected();
    const summarize = (session: AvailableSession) =>
      toDaemonSessionSummary(
        session,
        bindSessionMessages(this.sessions.getMessages, session.sessionId)
      );
    const workstreams = await listWorkstreamRecords(
      this.controller,
      includeArchived
    );
    // Assigned rather than spread: a spread drops the non-enumerable getMessages.
    return workstreams.map(({ orchestrator, settings, agents }) =>
      Object.assign(summarize(orchestrator), {
        settings,
        agents: agents.map(summarize),
      })
    );
  }

  private async updateWorkstreamSettings(
    orchestrator: DroidSession,
    patch: WorkstreamSettingsUpdate
  ): Promise<WorkstreamSettings> {
    this.ensureConnected();
    const session = this.controlHandle(orchestrator.id);
    if (session?.handle !== orchestrator) {
      throw new ConnectionError('Session handle is detached.');
    }
    return await session.updateWorkstreamSettings(patch);
  }

  private getPermissionSession(
    permission: PendingPermission
  ): SessionLink | undefined {
    const owner = this.controlHandle(permission.sessionId);
    if (owner) return owner;
    for (const sessionId of permission.associatedSessionIds) {
      const associated = this.controlHandle(sessionId);
      if (associated) return associated;
    }
    return undefined;
  }
}

/** The part of a controller's config that names the daemon to reach. */
type DaemonMachine = DistributiveOmit<
  FactoryDaemonConfig,
  | 'clientType'
  | 'sdk'
  | 'getCredential'
  | 'getAccessToken'
  | 'connectionTimeoutMs'
  | 'requestTimeout'
  | 'maxPollAttempts'
  | 'maxReconnectAttempts'
  | 'reconnectInterval'
  | 'maxReconnectDelay'
  | 'reconnectBackoffFactor'
  | 'supportsTerminalRestoreOnLoad'
>;

/**
 * What the error of a session's stream says when its connection closes for
 * good. Only the connection's owner knows what ended and what starts again.
 */
type SessionEnded = (sessionId: string) => string;

/**
 * The error for a failure that is a refusal: the controller refusing a daemon
 * too old for this SDK, in the words of the connection's owner, or the daemon
 * refusing the API key.
 */
type Refused = (
  failure: unknown
) => ConnectionError | AuthenticationError | undefined;

/** What the controller's refusal of a daemon below its minimum protocol was caused by. */
function daemonTooOld(failure: unknown): PeerProtocolTooOldError | undefined {
  return failure instanceof ConnectionFailureError &&
    failure.originalError instanceof PeerProtocolTooOldError
    ? failure.originalError
    : undefined;
}

/**
 * The ending of a session on a droid something else runs. Its URL stays out:
 * one can carry a token in its query.
 * @internal
 */
export function remoteSessionEnded(sessionId: string): string {
  return `The connection to droid closed, so session ${sessionId} ended.`;
}

/** @internal */
export interface ConnectDroidOptions {
  machine: DaemonMachine;
  apiKey: string;
  /** How a refusal of a droid too old for this SDK names it and its update. */
  tooOld: TooOldDroid;
  sessionEnded: SessionEnded;
  /** The client to reach the daemon through; a WebSocket to `machine.url` when omitted. */
  daemonClient?: IDaemonClient;
  /** Whether the controller reconnects after the connection drops. */
  reconnect: boolean;
  /** Answer the prompts of every session whose own options name no handler. */
  handlers?: HandlerOptions;
  lifetime?: ConnectionLifetime;
  /** Cancels the connection attempt. */
  signal?: AbortSignal;
}

/**
 * Connects to a daemon. The controller refuses one that predates what this
 * SDK calls, at the first connection and at every reconnect: every
 * connection, whoever started the daemon, passes through here.
 * @internal
 */
export async function connectDroid({
  machine,
  apiKey,
  tooOld,
  sessionEnded,
  daemonClient,
  reconnect,
  handlers = {},
  lifetime = {},
  signal,
}: ConnectDroidOptions): Promise<ConnectedDroid> {
  const connectionConfig = {
    ...DEFAULT_CONNECTION_CONFIG,
    ...MACHINE_TYPE_CONFIG[machine.machineType],
  };
  const controller = new DaemonSessionController({
    sessionStateManager: new MultiSessionStateManager(),
    daemonClient,
    config: {
      ...machine,
      clientType: ClientType.SDK,
      sdk: SDK_REQUEST_ATTRIBUTION.sdk,
      mapResponseError: floorRefusal,
      getCredential: () => Promise.resolve({ apiKey }),
      connectionTimeoutMs: connectionConfig.connectionTimeoutMs,
      requestTimeout: connectionConfig.requestTimeoutMs,
      maxPollAttempts: connectionConfig.maxPollAttempts,
      maxReconnectAttempts: reconnect
        ? connectionConfig.maxReconnectAttempts
        : 0,
      reconnectInterval: connectionConfig.reconnectInitialDelayMs,
      maxReconnectDelay: connectionConfig.reconnectMaxDelayMs,
      reconnectBackoffFactor: connectionConfig.reconnectBackoffFactor,
      supportsTerminalRestoreOnLoad: false,
      minimumPeerProtocolVersion: SDK_DAEMON_PROTOCOL_VERSION,
    },
  });
  const refused: Refused = (failure) => {
    const refusal = daemonTooOld(failure);
    return refusal
      ? droidTooOld(refusal, tooOld)
      : daemonAuthenticationError(failure);
  };
  const cancel = () => controller.destroy();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await controller.attemptInitialConnection(signal);
    signal?.throwIfAborted();
    return ConnectedDroidImpl.create(
      controller,
      apiKey,
      handlers,
      lifetime,
      sessionEnded,
      onThisMachine(machine) ? callerCwd : (cwd) => cwd,
      refused
    );
  } catch (error) {
    controller.destroy();
    throw refused(error) ?? error;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

/**
 * Connects to a daemon that something else runs: desktop, a Computer, a
 * server. `disconnect()` never stops that daemon. A daemon at a loopback
 * address is taken to share this machine's files, so a `cwd` it is given,
 * of a new session or of a `sessions.list()` filter, is resolved against
 * this process's directory and drive; a daemon elsewhere resolves the path
 * itself.
 *
 * @throws {AuthenticationError} If the daemon refuses `auth.apiKey`. An
 * identity mismatch, or a verification the daemon could not finish, rejects
 * as a `ConnectionFailureError` with its `reason` and `retryable`.
 * @throws {ConnectionError} If the endpoint closes the connection during
 * setup as a Computer's relay closes one that does not speak its protocol.
 */
export async function connectToDaemon(
  options: ConnectToDaemonOptions
): Promise<ConnectedDroid> {
  try {
    const { apiKey } = options.auth;
    return await connectDroid({
      machine: {
        machineId: LOCAL_MACHINE_ID,
        machineType: MachineType.Local,
        url: options.url,
        onAuthenticationError: (error) => {
          if (!daemonTooOld(error)) {
            options.onAuthenticationError?.(error);
          }
        },
      },
      // A blank key goes as given: droid refuses it, and onAuthenticationError
      // hears that, where an empty one would fail before it is sent.
      apiKey: apiKeyAsSent(apiKey) || apiKey,
      tooOld: REMOTE_DROID_TOO_OLD,
      sessionEnded: remoteSessionEnded,
      reconnect: true,
      handlers: options,
    });
  } catch (error) {
    throw relayRefusal(error) ?? error;
  }
}

/**
 * The error for a first connection the endpoint closed as a Computer's relay
 * closes one whose first message is not its own handshake (close code 4005).
 * The code alone does not prove the endpoint is a relay, so the message says
 * what was seen. It carries neither the URL, whose query can hold a token,
 * nor a cause that holds it.
 */
function relayRefusal(failure: unknown): ConnectionError | undefined {
  return failure instanceof ConnectionFailureError &&
    failure.reason === ConnectionFailureReason.RelayUnauthorized
    ? new ConnectionError(
        'The endpoint closed the daemon connection during setup. If this is a Computer relay, connectToDaemon() cannot use it. In Node, use createSession({ environment }) from @factory/droid-sdk/node.'
      )
    : undefined;
}

/** What the droid's `expandTilde` reads as its home: `~`, then the end, `/` or `\`. */
const HOME_RELATIVE = /^~(?:$|[/\\])/;

/**
 * A `cwd` as a droid on this machine is to be told it, for a new session and
 * a list filter alike, so that both name one directory. That droid trims the
 * path and expands a leading home itself, then would resolve what is left
 * against the directory and drive it was started on; this resolves it
 * against the caller's. A build with no working directory, such as a browser
 * bundle, gets a resolver that returns the path as given, which leaves it to
 * the droid.
 * @internal
 */
export function callerCwd(cwd: string): string {
  const trimmed = cwd.trim();
  return HOME_RELATIVE.test(trimmed) ? trimmed : resolveCallerCwd(trimmed);
}

/** Whether the daemon `machine` names runs on this machine: over IPC, or at a loopback address. */
function onThisMachine(machine: DaemonMachine): boolean {
  if (machine.machineType !== MachineType.Local) return false;
  if (machine.url === IPC_DAEMON_URL) return true;
  // Not `URL.canParse`: browsers this package targets lack it.
  try {
    return isLoopbackHost(new URL(machine.url).hostname);
  } catch {
    // The connection refuses an unparseable URL with its own error.
    return false;
  }
}
