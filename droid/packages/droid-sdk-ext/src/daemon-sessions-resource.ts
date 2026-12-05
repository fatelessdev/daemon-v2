import { v4 as uuidv4 } from 'uuid';

import { logWarn, raceWithAbort } from '@factory/daemon-sdk';
import { DroidClientError } from '@factory/droid-sdk-core/errors';
import {
  DaemonLoadSessionSpawnOptionsSchema,
  MachineType,
  type DaemonListAvailableSessionsRequestParams,
  type DaemonListAvailableSessionsResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  SessionOrigin,
  SessionPlatform,
} from '@factory/droid-sdk-core/protocol/session/sources/enums';
import { Platform } from '@factory/droid-sdk-core/protocol/shared/enums';
import { normalizeStartupLoadOptions } from '@factory/droid-sdk-core/protocol/shared/schemas';

import {
  createSessionOperationsResource,
  toSessionSummary,
} from './daemon-resource-adapters.js';
import {
  requireNonBlockingAskUserSupport,
  type HandlerOptions,
} from './handlers.js';
import {
  InitializeSessionRequestParamsSchema,
  LoadSessionRequestParamsSchema,
} from './schemas/sdk-local/schema.js';
import { DroidSession, type SessionLink } from './session.js';
import {
  daemonAuthenticationError,
  readSessionOptions,
  restrictToolIdsMismatch,
  withoutUndefined,
  withSdkTag,
} from './utils.js';

import type {
  GetSessionMessagesOptions,
  SessionMessage,
  SessionOperationsResource,
} from './daemon-resources.js';
import type { DroidMcpServerConfig, SdkMcpServer } from './mcp.js';
import type { RemoteSessionListResponse } from './rest-types.js';
import type { McpServerConfig } from './schemas/sdk-local/schema.js';
import type { SessionSummary } from './schemas/session-metadata.js';
import type { DaemonSessionController } from '@factory/daemon-sdk';
import type { ClientCapabilities } from '@factory/droid-sdk-core/protocol/droid';
import type { SessionSettings } from '@factory/droid-sdk-core/sessions';
import type { z } from 'zod';

const LaunchFileSchema = DaemonLoadSessionSpawnOptionsSchema.pick({
  runtimeSettingsPath: true,
});

/** Absolute on POSIX, and on Windows from a drive or a UNC share. */
const ABSOLUTE_PATH = {
  posix: /^\//,
  win32: /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/,
};

/**
 * A relative or `~` runtime settings file would name another file whenever
 * the controller replays it under a session folder or home that has since
 * changed. Until the daemon reports its platform, either convention passes.
 */
function assertAbsoluteRuntimeSettingsPath(
  path: string | undefined,
  platform: Platform | undefined
): void {
  if (path === undefined) return;
  const rules =
    platform === undefined
      ? Object.values(ABSOLUTE_PATH)
      : [
          platform === Platform.Windows
            ? ABSOLUTE_PATH.win32
            : ABSOLUTE_PATH.posix,
        ];
  if (!rules.some((rule) => rule.test(path.trim()))) {
    throw new DroidClientError(
      `runtimeSettingsPath must be an absolute path on the machine the session runs on, not ${JSON.stringify(path)}`,
      { option: 'runtimeSettingsPath' }
    );
  }
}

const PublicCreateSessionParamsSchema =
  InitializeSessionRequestParamsSchema.pick({
    autoRejectPermissionRequests: true,
    autonomyLevel: true,
    blockOnStartupLoad: true,
    /** @deprecated Use blockOnStartupLoad; existing public SDK input only. */
    blockOnMcpLoad: true,
    cwd: true,
    disableBuiltinSkills: true,
    disabledToolIds: true,
    interactionMode: true,
    mcpServers: true,
    modelId: true,
    privacyLevel: true,
    reasoningEffort: true,
    restrictToolIds: true,
    specModeModelId: true,
    specModeReasoningEffort: true,
    structuredOutputFormat: true,
    systemPrompt: true,
    tags: true,
    title: true,
    worktree: true,
  })
    .merge(LaunchFileSchema)
    .transform(normalizeStartupLoadOptions);

type PublicCreateSessionParams = z.infer<
  typeof PublicCreateSessionParamsSchema
>;

/** What `sessions.create()` and `sessions.resume()` both take to attach a handle. */
interface AttachSessionOptions extends HandlerOptions {
  /**
   * MCP server configs, and in-process servers from `createSdkMcpServer()`.
   * An in-process server runs while a handle that was given it is attached.
   */
  mcpServers?: DroidMcpServerConfig[];
  /**
   * The session's worker cancels every permission prompt it raises: the
   * operation does not run, and no permission handler is asked. Task
   * subagents the worker starts cancel too. When the handle starts the
   * session's host again it passes the option again, and sessions opened from
   * this one with `fork()`, `rewind()` or `handoff()` are opened with it. A
   * host started with the daemon's defaults (see `DroidSession.stream()`)
   * can send its prompts to the session's permission handlers instead. The
   * option covers prompts raised after the open that carries it: a prompt
   * already pending then is answered by whoever it was sent to.
   */
  autoRejectPermissionRequests?: boolean;
  /**
   * A runtime settings file the session's worker merges over its settings,
   * as `droid exec --settings` does: an absolute path on the machine the
   * session runs on. A relative, `~` or empty path is refused before
   * anything is sent. The daemon checks the file before it starts a worker:
   * a file it cannot read or parse refuses the open that would start one.
   * Reusing a running worker does not repeat that check: an open that names
   * another file reuses the running worker without refusing it, and the new
   * file takes effect when the next worker starts. A create that joins
   * another open of the same session still in progress reuses the worker
   * that open leaves running. A
   * create that finds no worker running starts one under the file it names,
   * also when it waited for a resume that failed; one that joined another
   * create gets that create's failure when it fails. A create for the id of
   * a session that is open, with no other open in progress, replaces its
   * worker: it starts a new one under the file it names, and the worker that
   * was running is closed in the background. An open that names no file runs
   * under the last file an accepted open of this session named, until the
   * session is closed, archived, restored from an archive or deleted, or the
   * daemon restarts.
   * Sessions opened from this handle with `fork()`, `rewind()` or
   * `handoff()` are opened with the file the handle named, and with none
   * when it named none.
   */
  runtimeSettingsPath?: string;
  /** Cancels opening the session. It has no effect once the session is returned. */
  abortSignal?: AbortSignal;
}

/** Session options; blockOnStartupLoad waits for MCP servers and connectors before each turn. */
export type CreateSessionOptions = Omit<
  PublicCreateSessionParams,
  'mcpServers' | 'autoRejectPermissionRequests' | 'runtimeSettingsPath'
> &
  AttachSessionOptions & {
    /** @deprecated Use blockOnStartupLoad; retained for existing public SDK callers. */
    blockOnMcpLoad?: boolean;
    /**
     * Allow-only list: the session can call these tools and no others,
     * however late a tool registers (MCP servers, connectors). It is a
     * ceiling, not a grant: a listed tool the session's model is not offered
     * stays unavailable. Only creating a session takes it: resuming, forking,
     * compacting, or handing off keeps it, and `updateSettings()` does not
     * take it. Use it instead of `disabledToolIds` when the tool set must be
     * closed.
     *
     * Droid keeps a few tools of its own outside the list: `Script` and
     * `WaitForScript` on models that call tools through Script, where they
     * reach only listed tools; `ToolSearch` when a listed tool loads on
     * demand; and `ExitSpecMode` and `AskUser` while the session is in Spec
     * mode.
     *
     * An empty list is refused before anything starts or is launched. A
     * create whose session does not report the list rejects as
     * `ProtocolError`, and ends that session unless the call named its
     * `sessionId`; with `environment`, the error is the cause of the
     * `EnvironmentLaunchError`.
     */
    restrictToolIds?: string[];
    sessionId?: string;
  };

const PublicResumeSessionParamsSchema = LoadSessionRequestParamsSchema.pick({
  autoRejectPermissionRequests: true,
  disableBuiltinSkills: true,
  disabledToolIds: true,
  mcpServers: true,
  messageLimit: true,
  structuredOutputFormat: true,
}).merge(LaunchFileSchema);

type PublicResumeSessionParams = z.infer<
  typeof PublicResumeSessionParamsSchema
>;

export type ResumeSessionOptions = Omit<
  PublicResumeSessionParams,
  'mcpServers' | 'autoRejectPermissionRequests' | 'runtimeSettingsPath'
> &
  AttachSessionOptions;

/** @internal */
export type AvailableSession =
  DaemonListAvailableSessionsResult['sessions'][number];

export interface DaemonSessionSummary extends SessionSummary {
  hostId?: AvailableSession['hostId'];
  repoRoot?: string;
  archivedTime?: Date;
  parentSessionId?: string;
  parentToolUseId?: string;
  tags?: AvailableSession['tags'];
  mission?: AvailableSession['mission'];
  /** Artifacts the session created through integrations (PRs, issues, pages). */
  artifacts?: AvailableSession['artifacts'];
  getMessages(options?: GetSessionMessagesOptions): Promise<SessionMessage[]>;
}

export type ListDaemonSessionsOptions = Omit<
  DaemonListAvailableSessionsRequestParams,
  'limit' | 'endBefore'
> & {
  limit?: number;
  /**
   * The `pagination.nextCursor` of the page before; lists the sessions after
   * it. Omitting it, or passing `null` (as `nextCursor` is on the last page),
   * lists the first page.
   */
  cursor?: DaemonSessionListResponse['pagination']['nextCursor'];
};

/** One page of sessions, newest first, in the shape `listRemoteSessions()` resolves with. */
export interface DaemonSessionListResponse {
  sessions: DaemonSessionSummary[];
  pagination: RemoteSessionListResponse['pagination'];
}

export interface SessionsResource extends SessionOperationsResource {
  list(options?: ListDaemonSessionsOptions): Promise<DaemonSessionListResponse>;
  /** @throws {AuthenticationError} If droid refuses the API key. */
  create(options: CreateSessionOptions): Promise<DroidSession>;
  /** @throws {AuthenticationError} If droid refuses the API key. */
  resume(
    sessionId: string,
    options?: ResumeSessionOptions
  ): Promise<DroidSession>;
}

function createSdkSessionAttribution(sessionId: string) {
  return {
    sessionOriginHint: SessionOrigin.Sdk,
    sessionSource: {
      platform: SessionPlatform.Api,
      delegationSessionId: sessionId,
    },
  } as const;
}

export function bindSessionMessages(
  getMessages: SessionOperationsResource['getMessages'],
  sessionId: string
): DaemonSessionSummary['getMessages'] {
  return (options) => getMessages(sessionId, options);
}

export function toDaemonSessionSummary(
  session: AvailableSession,
  getMessages: DaemonSessionSummary['getMessages']
): DaemonSessionSummary {
  const { archivedAt, ...summary } = session;
  const result: DaemonSessionSummary = {
    ...toSessionSummary(summary),
    archivedTime: archivedAt === undefined ? undefined : new Date(archivedAt),
    getMessages,
  };
  Object.defineProperty(result, 'getMessages', {
    enumerable: false,
  });
  return result;
}

/**
 * Logs a cleanup that failed after an open had already failed: the open's own
 * error is the one its caller gets.
 */
function logFailedCleanup(sessionId?: string): (cause: unknown) => void {
  return (cause) =>
    logWarn('[SDK] Cleanup after a failed session open failed', {
      sessionId,
      cause,
    });
}

// A fork's source and successor can share a server, which stops when the last
// handle holding it releases it. An app's own start() is not a hold, and its
// close() stops the server at once.
const serverHolds = new WeakMap<SdkMcpServer, number>();

/**
 * Starts the in-process servers among `servers` and returns every server's
 * config. An abort stops it before the next server starts; one already
 * starting finishes first, so it can be closed.
 */
async function startMcpServers(
  servers: DroidMcpServerConfig[] | undefined,
  signal?: AbortSignal
): Promise<{ mcpServers?: McpServerConfig[]; stop: () => Promise<void> }> {
  const started: SdkMcpServer[] = [];
  const stop = async () => {
    await Promise.all(
      started.splice(0).map(async (server) => {
        const holds = (serverHolds.get(server) ?? 1) - 1;
        if (holds > 0) {
          serverHolds.set(server, holds);
          return;
        }
        serverHolds.delete(server);
        await server.close();
      })
    );
  };
  if (!servers) return { stop };
  const mcpServers: McpServerConfig[] = [];
  try {
    for (const server of servers) {
      signal?.throwIfAborted();
      if ('start' in server) {
        // Hold the server before awaiting start(), so a holder that releases
        // it meanwhile does not stop it under this handle.
        serverHolds.set(server, (serverHolds.get(server) ?? 0) + 1);
        started.push(server);
        mcpServers.push(await server.start());
      } else {
        mcpServers.push(server);
      }
    }
  } catch (error) {
    await stop().catch(logFailedCleanup());
    throw error;
  }
  return { mcpServers, stop };
}

type ListFilter = NonNullable<ListDaemonSessionsOptions['filter']>;

/** Every option `T` declares, so a snapshot cannot leave one out. */
type Declared<T> = { [Name in keyof Required<T>]: T[Name] };

/**
 * The options of `sessions.list()` that `options` gives, each read by name,
 * once, as `readSessionOptions()` reads a new session's, with the filter's
 * `cwd` as `cwd` tells it to droid.
 * @internal
 */
export function readListOptions(
  options: ListDaemonSessionsOptions,
  cwd: (path: string) => string
): ListDaemonSessionsOptions {
  const { filter } = options;
  const read: Declared<ListDaemonSessionsOptions> = {
    cursor: options.cursor,
    limit: options.limit,
    includeArchived: options.includeArchived,
    includeMissionMetadata: options.includeMissionMetadata,
    filter: filter && readListFilter(filter, cwd),
  };
  return withoutUndefined(read);
}

function readListFilter(
  filter: ListFilter,
  cwd: (path: string) => string
): ListFilter {
  const given = filter.cwd;
  const read: Declared<ListFilter> = {
    missionSessions: filter.missionSessions,
    includeBtwForks: filter.includeBtwForks,
    missionVersion: filter.missionVersion,
    missionStates: filter.missionStates,
    cwd: given === undefined ? undefined : cwd(given),
  };
  return withoutUndefined(read);
}

class SessionsResourceImpl implements Omit<
  SessionsResource,
  keyof SessionOperationsResource
> {
  // A #private field, unlike a parameter property, is not an own enumerable
  // property, so serializing or inspecting the resource cannot expose the key.
  readonly #apiKey: string;

  // A function-valued property would read as one of the resource's methods.
  readonly #cwd: (path: string) => string;

  constructor(
    private readonly controller: DaemonSessionController,
    apiKey: string,
    private readonly defaultHandlers: HandlerOptions,
    cwd: (path: string) => string,
    private readonly registerSession: (session: SessionLink) => void,
    private readonly unregisterSession: (session: SessionLink) => void,
    private readonly ensureConnected: () => void,
    private readonly operations: SessionOperationsResource
  ) {
    this.#apiKey = apiKey;
    this.#cwd = cwd;
  }

  async list(
    options: ListDaemonSessionsOptions = {}
  ): Promise<DaemonSessionListResponse> {
    const {
      cursor,
      limit = 20,
      ...request
    } = readListOptions(options, this.#cwd);
    this.ensureConnected();
    const result = await this.controller.listAvailableSessions({
      ...request,
      limit,
      ...(cursor == null
        ? {}
        : {
            endBefore:
              typeof cursor === 'string' && cursor.trim() !== ''
                ? Number(cursor)
                : Number.NaN,
          }),
    });
    return {
      sessions: result.sessions.map((session) =>
        toDaemonSessionSummary(
          session,
          bindSessionMessages(this.operations.getMessages, session.sessionId)
        )
      ),
      pagination: {
        hasMore: result.hasMore,
        nextCursor:
          result.nextCursor === undefined ? null : String(result.nextCursor),
      },
    };
  }

  async create(options: CreateSessionOptions): Promise<DroidSession> {
    this.ensureConnected();
    const {
      permissionHandler,
      askUserHandler,
      nonBlockingAskUserHandler,
      abortSignal,
      mcpServers,
      sessionId: namedSessionId,
      tags,
      ...sessionOptions
    } = readSessionOptions(options);
    const sessionId = namedSessionId ?? uuidv4();
    if (!this.#apiKey) throw new Error('No API key available');
    const apiKey = this.#apiKey;
    const machineId = this.controller.getMachineId();
    const sessionStateManager = this.controller.getSessionStateManager();
    // Read now: a relative path names a directory under the caller's as it is
    // at this call, and the caller can change directory during the awaits below.
    const cwd = this.#cwd(
      InitializeSessionRequestParamsSchema.pick({ cwd: true }).parse({
        cwd: sessionOptions.cwd,
      }).cwd
    );

    return await this.attach(
      sessionId,
      {
        permissionHandler,
        askUserHandler,
        nonBlockingAskUserHandler,
        abortSignal,
        mcpServers,
        autoRejectPermissionRequests:
          sessionOptions.autoRejectPermissionRequests,
        disableBuiltinSkills: sessionOptions.disableBuiltinSkills,
        disabledToolIds: sessionOptions.disabledToolIds,
        runtimeSettingsPath: sessionOptions.runtimeSettingsPath,
        structuredOutputFormat: sessionOptions.structuredOutputFormat,
      },
      async (startedMcpServers, clientCapabilities) => {
        const params = PublicCreateSessionParamsSchema.parse({
          ...sessionOptions,
          cwd,
          mcpServers: startedMcpServers,
        });
        const held = sessionStateManager.getSessionManager(sessionId);
        sessionStateManager.markSessionLoading(sessionId, machineId);
        const acquired = held
          ? null
          : sessionStateManager.getSessionManager(sessionId);
        try {
          const result = await raceWithAbort(
            this.controller.initializeSession({
              ...params,
              sessionId,
              machineId,
              token: apiKey,
              tags: withSdkTag(tags),
              ...createSdkSessionAttribution(sessionId),
              clientCapabilities,
            }),
            abortSignal
          );
          const mismatch = restrictToolIdsMismatch(
            params.restrictToolIds,
            result.settings.restrictToolIds
          );
          if (mismatch) {
            // Nothing else holds a session whose id was generated here, so it
            // is ended rather than left running outside its list. An id the
            // caller named can be a session another client opened.
            if (namedSessionId === undefined) {
              await this.controller
                .closeSession(sessionId)
                .catch(logFailedCleanup(sessionId));
            }
            throw mismatch;
          }
          return {
            settings: result.settings,
            // A worktree the daemon adopted leaves the session where it was asked to start.
            cwd: result.worktree?.isNewlyCreated
              ? result.worktree.path
              : params.cwd,
          };
        } catch (error) {
          // A close while this open waits removes `acquired`, and a later open
          // of the same id registers its own, which this failure must keep.
          if (
            acquired &&
            sessionStateManager.getSessionManager(sessionId) === acquired
          ) {
            sessionStateManager.removeSession(sessionId);
          }
          throw error;
        }
      }
    );
  }

  async resume(
    sessionId: string,
    options: ResumeSessionOptions = {}
  ): Promise<DroidSession> {
    this.ensureConnected();
    const named = readSessionOptions(options);
    const {
      permissionHandler: _permissionHandler,
      askUserHandler: _askUserHandler,
      nonBlockingAskUserHandler: _nonBlockingAskUserHandler,
      abortSignal,
      mcpServers: _mcpServers,
      ...loadOptions
    } = named;
    return await this.attach(
      sessionId,
      named,
      async (startedMcpServers, clientCapabilities) => {
        const params = PublicResumeSessionParamsSchema.parse({
          ...loadOptions,
          mcpServers: startedMcpServers,
        });
        const result = await raceWithAbort(
          this.controller.loadSession({
            ...params,
            sessionId,
            ...createSdkSessionAttribution(sessionId),
            clientCapabilities,
          }),
          abortSignal
        );
        return { settings: result.settings, cwd: result.cwd };
      }
    );
  }

  /**
   * Registers a handle for `sessionId` before `open` runs, so the handle sees
   * every notification the daemon sends while the session opens.
   */
  private async attach(
    sessionId: string,
    options: ResumeSessionOptions,
    open: (
      mcpServers: McpServerConfig[] | undefined,
      clientCapabilities: ClientCapabilities
    ) => Promise<{ settings: SessionSettings; cwd: string | undefined }>
  ): Promise<DroidSession> {
    // A successor takes its tool selection from the session it came from: the
    // daemon copies it, and `updateSettings()` may have changed it since then.
    const {
      abortSignal,
      disabledToolIds: _disabledToolIds,
      ...successorOptions
    } = options;
    const handlers: HandlerOptions = {
      permissionHandler:
        options.permissionHandler ?? this.defaultHandlers.permissionHandler,
      askUserHandler:
        options.askUserHandler ?? this.defaultHandlers.askUserHandler,
      nonBlockingAskUserHandler:
        options.nonBlockingAskUserHandler ??
        this.defaultHandlers.nonBlockingAskUserHandler,
    };
    requireNonBlockingAskUserSupport(
      handlers,
      this.controller.peerProtocolVersion
    );
    assertAbsoluteRuntimeSettingsPath(
      options.runtimeSettingsPath,
      this.controller.getMachineInfo()?.platform
    );
    abortSignal?.throwIfAborted();
    const servers = await startMcpServers(options.mcpServers, abortSignal);
    // Always explicit so re-opening or resuming after detaching a handle that
    // declared nonBlockingAskUser cannot inherit a stashed capability.
    const clientCapabilities: ClientCapabilities =
      handlers.nonBlockingAskUserHandler ? { nonBlockingAskUser: true } : {};
    let link!: SessionLink;
    const session = new DroidSession(sessionId, {
      controller: this.controller,
      handlers,
      computerId:
        this.controller.getMachineType() === MachineType.Computer
          ? this.controller.getMachineId()
          : undefined,
      openSuccessor: (successorId) =>
        this.resume(successorId, successorOptions),
      attach: (attached) => {
        link = attached;
      },
      release: async () => {
        this.unregisterSession(link);
        await servers.stop();
      },
    });
    try {
      // The signal can fire while the servers start, before anything is sent.
      abortSignal?.throwIfAborted();
      this.registerSession(link);
      const { settings, cwd } = await open(
        servers.mcpServers,
        clientCapabilities
      );
      link.setMetadata(settings, cwd);
      return session;
    } catch (error) {
      await session.detach().catch(logFailedCleanup(sessionId));
      throw daemonAuthenticationError(error) ?? error;
    }
  }
}

interface SessionsResourceOptions {
  controller: DaemonSessionController;
  apiKey: string;
  defaultHandlers: HandlerOptions;
  /**
   * A `cwd` the caller names, as the daemon is to be told it: one rule for a
   * new session and a list filter, so both name the directory the daemon
   * resolves for a new session.
   */
  cwd: (path: string) => string;
  registerSession: (session: SessionLink) => void;
  unregisterSession: (session: SessionLink) => void;
  ensureConnected: () => void;
}

export function createSessionsResource({
  controller,
  apiKey,
  defaultHandlers,
  cwd,
  registerSession,
  unregisterSession,
  ensureConnected,
}: SessionsResourceOptions): SessionsResource {
  const operations = createSessionOperationsResource(
    controller,
    ensureConnected
  );
  // Composing here, not inside the constructor, lets the compiler check the
  // SessionsResource shape from Object.assign's return type.
  return Object.assign(
    new SessionsResourceImpl(
      controller,
      apiKey,
      defaultHandlers,
      cwd,
      registerSession,
      unregisterSession,
      ensureConnected,
      operations
    ),
    operations
  );
}
