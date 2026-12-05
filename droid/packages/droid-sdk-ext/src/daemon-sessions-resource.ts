import { v4 as uuidv4 } from 'uuid';

import {
  logWarn,
  raceWithAbort,
  RequestTimeoutError,
} from '@factory/daemon-sdk';
import {
  DroidClientError,
  type ProtocolError,
} from '@factory/droid-sdk-core/errors';
import {
  DaemonLoadSessionSpawnOptionsSchema,
  MachineType,
  type DaemonListAvailableSessionsRequestParams,
  type DaemonListAvailableSessionsResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import { DroidWorkingState } from '@factory/droid-sdk-core/protocol/droid';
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
import { type HandlerOptions } from './handlers.js';
import {
  InitializeSessionRequestParamsSchema,
  LoadSessionRequestParamsSchema,
} from './schemas/sdk-local/schema.js';
import {
  DroidSession,
  type OpenedSession,
  type SessionLink,
} from './session.js';
import {
  daemonAuthenticationError,
  readSessionOptions,
  restrictToolIdsMismatch,
  restrictToolIdsRefusal,
  subagentsInheritSystemPromptMismatch,
  withoutUndefined,
  withSdkTag,
  type WithoutMovedOptions,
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
import type { SessionObserver } from './session-observer.js';
import type { DaemonSessionController } from '@factory/daemon-sdk';
import type { ClientCapabilities } from '@factory/droid-sdk-core/protocol/droid';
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
    preloadToolIds: true,
    privacyLevel: true,
    reasoningEffort: true,
    restrictToolIds: true,
    specModeModelId: true,
    specModeReasoningEffort: true,
    structuredOutputFormat: true,
    subagentsInheritSystemPrompt: true,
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
interface AttachSessionOptions extends HandlerOptions, WithoutMovedOptions {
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
  /**
   * Cancels opening the session. It has no effect once the session is
   * returned. A create that names no `sessionId` asks the droid to close the
   * session it started, and rejects once the droid has accepted that close;
   * the droid ends the session when its start finishes. A droid that
   * predates this close can leave such a session open, and a close request
   * that fails is logged, not thrown. A resume, and a create that names its
   * `sessionId`, reject at once and leave the session as the open leaves it,
   * reachable by that id.
   */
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
     * stays unavailable. Resuming, forking, compacting, or handing off keeps
     * it, and resuming takes no list of its own. `updateSettings()` replaces
     * it, or removes it when given `null`. Use it instead of
     * `disabledToolIds` when the tool set must be closed.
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
     * `sessionId`. A create the daemon refuses because the session it names
     * is already running with tools outside the list rejects as the same
     * `ProtocolError`. With `environment`, the error is the cause of the
     * `EnvironmentLaunchError`.
     */
    restrictToolIds?: string[];
    /**
     * Task subagents the session starts also receive its replacement
     * `systemPrompt`: the string is appended to each subagent's own prompt.
     * Off by default, so a replacement prompt stays with the session that
     * set it. A preset `systemPrompt` needs no opt-in: its `append` already
     * reaches subagents. Only creating a session takes it; a resumed or
     * forked session keeps the choice it was created with.
     *
     * A create whose session does not report the choice it named rejects as
     * `ProtocolError`, and ends that session unless the call named its
     * `sessionId`: a create that joins another open of the same `sessionId`
     * gets the session that open started, under that open's choice.
     */
    subagentsInheritSystemPrompt?: boolean;
    /**
     * MCP tools the session starts with loaded, as `mcp:<server>/<tool>`:
     * the model is offered their schemas from its first request, without a
     * ToolSearch call. The server's other tools still load on demand. The
     * create waits for the member's user servers (cloud) list and for the
     * named servers to list their tools, for half of `SESSION_INIT_TIMEOUT`
     * at most, and rejects with INVALID_PARAMS (`JsonRpcRequestError`),
     * naming each entry that is not `mcp:<server>/<tool>`, whose server has
     * not listed its tools by then (still connecting, failed, not
     * configured, or a user server (cloud) whose list was late), that names
     * a tool its server did not list, or that the session does not offer
     * its model (`restrictToolIds` or `disabledToolIds` removes it, or a
     * connected connector covers it); the error's `data` is `{ refused }`,
     * those entries keyed by `malformed`, `unlisted`, `unknown` or
     * `removed`. A create that joins another create of the same `sessionId`
     * still in progress must name the same tools, and one that waits out a
     * resume of that `sessionId` and then finds a droid serving the session
     * must name none; otherwise it rejects with INVALID_PARAMS. Loading
     * changes what the model is offered, not what it may call: every call is
     * approved as before. Only creating a session takes it; resuming,
     * forking, compacting and handing off keep the tools loaded.
     */
    preloadToolIds?: string[];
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
  'limit' | 'endBefore' | 'strictPage'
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
  /**
   * Follows the session's notifications without opening it (see
   * `SessionObserver`). Resolves with `null` when no live worker hosts the
   * session now; nothing is started, so read it with `getMessages()`
   * instead. Rejects when no session the caller can read has this id. A
   * connection holds one handle or observer per session.
   *
   * The follow is passive on a connection that has not loaded the session.
   * A connection that has opened a session already loads and listens to
   * each subagent that session's Task calls start, so an observer of one of
   * them there is not passive, and its `detach()` does not stop that
   * listening: observe a subagent from a second connection to follow it
   * passively.
   */
  observe(sessionId: string): Promise<SessionObserver | null>;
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

type ListCursor = Pick<
  DaemonListAvailableSessionsRequestParams,
  'endBefore' | 'strictPage'
>;

/**
 * The request fields that resume after `cursor`: a page's `nextCursor` and,
 * after a colon, its `nextCursorSessionId`. Every page is asked for strictly,
 * so none is longer than `limit` and each ends on one session. Every daemon
 * the SDK connects to reads `strictPage`: `SDK_DAEMON_PROTOCOL_VERSION` is
 * above the version that first shipped it.
 */
function readListCursor(
  cursor: ListDaemonSessionsOptions['cursor']
): ListCursor {
  if (cursor == null) {
    return { strictPage: {} };
  }
  if (typeof cursor !== 'string') {
    return { endBefore: Number.NaN, strictPage: {} };
  }
  const separator = cursor.indexOf(':');
  const instant = separator === -1 ? cursor : cursor.slice(0, separator);
  const endBefore = instant.trim() === '' ? Number.NaN : Number(instant);
  if (separator === -1) {
    return { endBefore, strictPage: {} };
  }
  return {
    endBefore,
    strictPage: { afterSessionId: cursor.slice(separator + 1) },
  };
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
    readonly observe: (sessionId: string) => Promise<SessionObserver | null>,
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
      ...readListCursor(cursor),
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
          result.nextCursor === undefined ||
          result.nextCursorSessionId === undefined
            ? null
            : `${result.nextCursor}:${result.nextCursorSessionId}`,
      },
    };
  }

  /**
   * `sessionIdMinted` marks a `sessionId` the SDK generated before the call,
   * which no other client can hold.
   */
  async create(
    options: CreateSessionOptions,
    sessionIdMinted = false
  ): Promise<DroidSession> {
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
    const minted = sessionIdMinted || namedSessionId === undefined;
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
        let mismatch: ProtocolError | undefined;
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
          mismatch =
            restrictToolIdsMismatch(
              params.restrictToolIds,
              result.settings.restrictToolIds
            ) ??
            subagentsInheritSystemPromptMismatch(
              params.subagentsInheritSystemPrompt,
              result.settings.subagentsInheritSystemPrompt
            );
          if (mismatch) throw mismatch;
          return {
            settings: result.settings,
            // A worktree the daemon adopted leaves the session where it was asked to start.
            cwd: result.worktree?.isNewlyCreated
              ? result.worktree.path
              : params.cwd,
            workingState: DroidWorkingState.Idle,
            activity: undefined,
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
          // The create walks away from a session the daemon opened or is still
          // opening: its signal fired, the daemon never answered, or the
          // session does not report what it asked for. A minted id names a
          // session no other client holds and its caller cannot reach, so it
          // is closed; the daemon answers at once and closes an open still in
          // flight when it finishes. A refusal from the daemon opened
          // nothing. An id the caller named can be a session another client
          // opened.
          if (
            minted &&
            (abortSignal?.aborted ||
              error instanceof RequestTimeoutError ||
              error === mismatch)
          ) {
            await this.controller
              .closeSession(sessionId)
              .catch(logFailedCleanup(sessionId));
          }
          throw restrictToolIdsRefusal(error) ?? error;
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
        return {
          settings: result.settings,
          cwd: result.cwd,
          workingState: result.workingState,
          activity: result.activity,
        };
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
    ) => Promise<OpenedSession>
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
      link.setMetadata(await open(servers.mcpServers, clientCapabilities));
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
  /** Takes the session's id on this connection and observes it. */
  observeSession: (sessionId: string) => Promise<SessionObserver | null>;
  ensureConnected: () => void;
}

export function createSessionsResource({
  controller,
  apiKey,
  defaultHandlers,
  cwd,
  registerSession,
  unregisterSession,
  observeSession,
  ensureConnected,
}: SessionsResourceOptions): {
  sessions: SessionsResource;
  /**
   * `sessions.create()` for options whose `sessionId` the SDK generated: a
   * create aborted or timed out while it opens, or refused for the settings
   * its session reports, ends that session, as one with no `sessionId` does.
   */
  createWithMintedId: (options: CreateSessionOptions) => Promise<DroidSession>;
} {
  const operations = createSessionOperationsResource(
    controller,
    ensureConnected
  );
  const impl = new SessionsResourceImpl(
    controller,
    apiKey,
    defaultHandlers,
    cwd,
    registerSession,
    unregisterSession,
    observeSession,
    ensureConnected,
    operations
  );
  return {
    // Composing here, not inside the constructor, lets the compiler check the
    // SessionsResource shape from Object.assign's return type.
    sessions: Object.assign(impl, operations),
    createWithMintedId: async (options) => await impl.create(options, true),
  };
}
