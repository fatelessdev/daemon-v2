import resolveCallerCwd from '#resolve-caller-cwd';
import {
  ConnectionClosedError,
  DaemonSessionController,
  DroidEvent,
  IPC_DAEMON_URL,
  logWarn,
  MultiSessionStateManager,
} from '@factory/daemon-sdk';
import {
  ConnectionFailureError,
  ConnectionFailureReason,
  DEFAULT_CONNECTION_CONFIG,
  MACHINE_TYPE_CONFIG,
} from '@factory/daemon-sdk/session';
import { PeerProtocolTooOldError } from '@factory/droid-sdk-core/errors';
import {
  ConnectionState,
  isLoopbackHost,
  LOCAL_MACHINE_ID,
  MachineType,
  SDK_DAEMON_PROTOCOL_VERSION,
} from '@factory/droid-sdk-core/protocol/daemon';
import { ClientType } from '@factory/droid-sdk-core/protocol/shared';

import { SDK_REQUEST_ATTRIBUTION } from './constants.js';
import { createDaemonResources } from './daemon-resource-adapters.js';
import {
  bindSessionMessages,
  createSessionsResource,
  toDaemonSessionSummary,
  type AvailableSession,
  type SessionsResource,
} from './daemon-sessions-resource.js';
import { type AuthenticationError, ConnectionError } from './errors.js';
import {
  cancelAskUserRequest,
  cancelPermissionRequest,
  type DroidSession,
  type SessionLink,
} from './session.js';
import {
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
  /** Called with `true` when the first handle attaches and `false` when the last one detaches. */
  onSessionHandles?(attached: boolean): void;
  /** Called once, when the connection ends: `disconnect()`, or a close the controller will not recover from. */
  onDisconnect?(): void;
}

class ConnectedDroidImpl implements Omit<
  ConnectedDroid,
  keyof DaemonResources
> {
  readonly sessions: SessionsResource;

  private readonly sessionHandles = new Map<string, SessionLink>();

  private disconnected = false;

  /** Permissions being answered: the handle chosen on arrival keeps one until it settles, and a re-announcement widening its surfaces is not a new prompt. */
  private readonly openPermissionIds = new Set<string>();

  private readonly permissionHandler = (permission: PendingPermission) => {
    if (this.openPermissionIds.has(permission.requestId)) return;
    this.openPermissionIds.add(permission.requestId);
    const release = () => {
      this.openPermissionIds.delete(permission.requestId);
    };
    const session = this.getPermissionSession(permission);
    if (session) {
      void session.respondToPermission(permission).finally(release);
      return;
    }
    void cancelPermissionRequest(this.controller, permission)
      .catch(this.logFailedCancellation(permission))
      .finally(release);
  };

  private readonly askUserHandler = (request: PendingAskUserRequest) => {
    const session = this.sessionHandles.get(request.sessionId);
    if (session) {
      void session.respondToAskUser(request);
      return;
    }
    // A non-blocking (async) AskUser set stays pending for another client, as
    // in respondToAskUser.
    if (request.blocking === false) return;
    void cancelAskUserRequest(this.controller, request).catch(
      this.logFailedCancellation(request)
    );
  };

  private readonly sessionNotificationHandler: FactoryDroidEvents['sessionNotification'] =
    ({ sessionId, notification }) => {
      this.sessionHandles.get(sessionId)?.handleNotification(notification);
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
    for (const [sessionId, session] of [...this.sessionHandles]) {
      session.disconnect(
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
    this.sessions = createSessionsResource({
      controller,
      apiKey,
      defaultHandlers: handlers,
      cwd,
      registerSession: (session) => {
        const { id } = session.handle;
        if (this.sessionHandles.has(id)) {
          throw new Error(`Session ${id} already has an attached handle`);
        }
        this.sessionHandles.set(id, session);
        if (this.sessionHandles.size === 1) {
          this.lifetime.onSessionHandles?.(true);
        }
      },
      unregisterSession: (session) => {
        const { id } = session.handle;
        if (this.sessionHandles.get(id) !== session) return;
        this.sessionHandles.delete(id);
        if (this.sessionHandles.size === 0) {
          this.lifetime.onSessionHandles?.(false);
        }
      },
      ensureConnected: () => this.ensureConnected(),
    });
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
          return await droid.sessions.create(toOrchestratorOptions(options));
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
    for (const session of [...this.sessionHandles.values()]) {
      session.disconnect(new Error('Droid connection disconnected'));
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
    const session = this.sessionHandles.get(orchestrator.id);
    if (session?.handle !== orchestrator) {
      throw new ConnectionError('Session handle is detached.');
    }
    return await session.updateWorkstreamSettings(patch);
  }

  /** No handle is attached to hear that the cancellation failed, so it is logged. */
  private logFailedCancellation({
    sessionId,
    requestId,
  }: Pick<PendingPermission, 'sessionId' | 'requestId'>): (
    cause: unknown
  ) => void {
    return (cause) =>
      logWarn(
        '[SDK] Cancelling a prompt for a session with no attached handle failed',
        { sessionId, requestId, cause }
      );
  }

  private getPermissionSession(
    permission: PendingPermission
  ): SessionLink | undefined {
    const owner = this.sessionHandles.get(permission.sessionId);
    if (owner) return owner;
    for (const sessionId of permission.associatedSessionIds) {
      const associated = this.sessionHandles.get(sessionId);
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
      apiKey: options.auth.apiKey,
      tooOld: {
        droid: 'The droid connectToDaemon() reached',
        update: 'Run `droid update` on the machine that droid runs on.',
      },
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
