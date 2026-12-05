import {
  ConnectionFailureReason,
  JsonRpcRequestError,
} from '@factory/daemon-sdk';
import { ConnectionFailureError } from '@factory/daemon-sdk/session';
import {
  DroidClientError,
  PeerProtocolTooOldError,
  ProtocolError,
} from '@factory/droid-sdk-core/errors';
import { DaemonInitializeSessionToolListConflictDataSchema } from '@factory/droid-sdk-core/protocol/daemon';
import { SETTINGS_UPDATED_STATED_FIELDS } from '@factory/droid-sdk-core/protocol/droid';
import {
  JsonRpcErrorCode,
  PeerProtocolTooOldErrorDataSchema,
  type JsonRpcError,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  SessionSettingsSchema,
  type SessionSettings,
} from '@factory/droid-sdk-core/sessions';

import {
  DROID_INSTALL_URL,
  SDK_MINIMUM_DROID_VERSION,
  SDK_TAG,
  SDK_VERSION,
} from './constants.js';
import { AuthenticationError, ConnectionError } from './errors.js';
import {
  ToolSelectionOverridesSchema,
  type SettingsUpdatedPayload,
} from './schemas/sdk-local/schema.js';

import type { UpdateSessionSettingsOptions } from './daemon-resources.js';
import type {
  CreateSessionOptions,
  ResumeSessionOptions,
} from './daemon-sessions-resource.js';
import type { ListToolsOptions } from './session.js';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mergeSessionSettings(
  current: SessionSettings,
  patch: Record<string, unknown>
): SessionSettings {
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return SessionSettingsSchema.parse(merged);
}

/**
 * The settings of a `SETTINGS_UPDATED` notification as a patch for
 * `mergeSessionSettings`, with each stated setting it leaves out cleared.
 * @internal
 */
export function settingsUpdatePatch(
  update: SettingsUpdatedPayload
): Record<string, unknown> {
  const patch: Record<string, unknown> = withoutUndefined({ ...update });
  for (const name of SETTINGS_UPDATED_STATED_FIELDS) patch[name] ??= null;
  return patch;
}

type SessionOptions = Omit<
  Partial<CreateSessionOptions> & ResumeSessionOptions,
  MovedOption
>;

/**
 * Removes the properties of `value` that are undefined, and returns it.
 * @internal
 */
export function withoutUndefined<T extends object>(value: T): T {
  for (const name in value) {
    if (value[name] === undefined) delete value[name];
  }
  return value;
}

/**
 * A Factory API key as droid and Factory compare it: without the whitespace
 * around it, which droid drops from its own key. Whitespace inside it is left
 * unchanged. A missing key becomes an empty one.
 * @internal
 */
export function apiKeyAsSent(apiKey: string | undefined): string {
  return (apiKey ?? '').trim();
}

const TO_CONFIGURE =
  'Pass it to configure() before the first createSession(), resumeSession(), run(), listSessions() or listModels()';

/**
 * The options 0.11 took on each call to choose the droid that call ran on and
 * how it reached it, each with where it went. 0.12 chooses the droid once for
 * the process, so a call that still gave one would run on another droid, key
 * or binary than it named. The other removed options (`observability`,
 * `machineId` and `sessionSource`) choose none of those and are ignored.
 */
const MOVED_OPTIONS = {
  apiKey: `apiKey is no longer an option of a local call, which uses the key of the droid it runs on. ${TO_CONFIGURE}, to startDaemon(), or to connectToDaemon() as auth.apiKey. createSession() and run() still take it with environment, for the Computer they launch.`,
  execPath: `execPath is no longer an option of a call: it chooses the droid this process starts. ${TO_CONFIGURE}, or to startDaemon(). A Computer runs its own droid.`,
  env: `env is no longer an option of a call: it is the environment of the droid this process starts. ${TO_CONFIGURE}, or to startDaemon(). A Computer runs its own droid.`,
  execArgs:
    'execArgs is no longer an option: a session takes the `--settings` file as runtimeSettingsPath; import from @factory/droid-sdk/exec to keep starting droid exec with execArgs.',
  transport:
    "transport is no longer an option: a call reaches its droid over the connection the SDK opens, to the droid the shorthands share, one startDaemon() starts, one connectToDaemon() attaches to, or a Computer's. Import from @factory/droid-sdk/exec to keep using a transport of your own.",
};

/** An option 0.11 took on each call and 0.12 refuses there. */
export type MovedOption = keyof typeof MOVED_OPTIONS;

/** Types every moved option so that no call can give it a value. */
export type WithoutMovedOptions = { [Option in MovedOption]?: never };

/**
 * Throws when `options` gives a moved option a value, except `taken`, which
 * the call uses itself. The types refuse them, but a JavaScript caller can
 * still pass one, and it would otherwise be dropped without a word. The error
 * names the option and never its value, which can be an API key.
 * @internal
 */
export function refuseMovedOptions(options: object, taken?: MovedOption): void {
  for (const [option, moved] of Object.entries(MOVED_OPTIONS)) {
    if (option !== taken && Reflect.get(options, option) !== undefined) {
      throw new DroidClientError(moved, { option });
    }
  }
}

/**
 * `restrictToolIds` as a create and a settings update take it: absent, or a
 * list of at least one tool. The refusal names the option.
 */
function readAllowOnlyList(restrictToolIds: string[] | undefined) {
  return ToolSelectionOverridesSchema.pick({ restrictToolIds: true }).parse({
    restrictToolIds,
  }).restrictToolIds;
}

/**
 * The options of `sessions.create()` and `sessions.resume()` that `options`
 * gives, each read by name, once. Object rest and spread copy own enumerable
 * properties only, so they drop an option that a getter or a prototype defines.
 * A moved option other than `taken` and an empty `restrictToolIds` are refused
 * here, before anything starts or is allocated.
 */
export function readSessionOptions<T extends SessionOptions>(
  options: T,
  taken?: MovedOption
): { [Name in keyof SessionOptions]-?: T[Name] } {
  refuseMovedOptions(options, taken);
  // Sending the list would refuse an empty one too, but only after an
  // environment session has launched its Computer.
  const restrictToolIds = readAllowOnlyList(options.restrictToolIds);
  return withoutUndefined({
    abortSignal: options.abortSignal,
    askUserHandler: options.askUserHandler,
    autoRejectPermissionRequests: options.autoRejectPermissionRequests,
    autonomyLevel: options.autonomyLevel,
    blockOnMcpLoad: options.blockOnMcpLoad,
    blockOnStartupLoad: options.blockOnStartupLoad,
    cwd: options.cwd,
    disableBuiltinSkills: options.disableBuiltinSkills,
    disabledToolIds: options.disabledToolIds,
    interactionMode: options.interactionMode,
    mcpServers: options.mcpServers,
    messageLimit: options.messageLimit,
    modelId: options.modelId,
    nonBlockingAskUserHandler: options.nonBlockingAskUserHandler,
    permissionHandler: options.permissionHandler,
    preloadToolIds: options.preloadToolIds,
    privacyLevel: options.privacyLevel,
    reasoningEffort: options.reasoningEffort,
    restrictToolIds,
    runtimeSettingsPath: options.runtimeSettingsPath,
    sessionId: options.sessionId,
    specModeModelId: options.specModeModelId,
    specModeReasoningEffort: options.specModeReasoningEffort,
    structuredOutputFormat: options.structuredOutputFormat,
    subagentsInheritSystemPrompt: options.subagentsInheritSystemPrompt,
    systemPrompt: options.systemPrompt,
    tags: options.tags,
    title: options.title,
    worktree: options.worktree,
  } satisfies Record<keyof SessionOptions, unknown>);
}

/**
 * The settings `updateSettings()` sends for `options`, each read by name,
 * once, as `readSessionOptions` reads a create's. An allow-only list is read
 * as a create reads it, so an empty one is refused here, before anything is
 * sent: Droid takes an empty list to mean "unrestricted", which a caller asks
 * for with `null`.
 * @internal
 */
export function readSettingsUpdate(options: UpdateSessionSettingsOptions) {
  const list = options.restrictToolIds;
  const restrictToolIds = list === null ? [] : readAllowOnlyList(list);
  return withoutUndefined({
    autonomyLevel: options.autonomyLevel,
    compactionThresholdCheckEnabled: options.compactionThresholdCheckEnabled,
    disabledToolIds: options.disabledToolIds,
    interactionMode: options.interactionMode,
    missionSettings: options.missionSettings,
    modelId: options.modelId,
    reasoningEffort: options.reasoningEffort,
    restrictToolIds,
    specModeModelId: options.specModeModelId,
    specModeReasoningEffort: options.specModeReasoningEffort,
    tags: options.tags,
  } satisfies Record<keyof UpdateSessionSettingsOptions, unknown>);
}

/**
 * The options `listTools()` sends for `options`, each read by name, once.
 * @internal
 */
export function readListToolsOptions(options: ListToolsOptions) {
  return withoutUndefined({
    autonomyLevel: options.autonomyLevel,
    depth: options.depth,
    disabledToolIds: options.disabledToolIds,
    includeSchemas: options.includeSchemas,
    interactionMode: options.interactionMode,
    modelId: options.modelId,
    restrictToolIds: options.restrictToolIds,
    skipPermissionsUnsafe: options.skipPermissionsUnsafe,
    specModeModelId: options.specModeModelId,
    toolIds: options.toolIds,
  } satisfies Record<keyof ListToolsOptions, unknown>);
}

/**
 * The error for a session that does not report the allow-only tool list it
 * was created with, in any order, and nothing for one that does. The settings
 * a session reports are the only sign that its list is in force: a droid that
 * drops the option answers without an error, and a create that joins an open
 * of its session already in progress gets the session that open started.
 * @internal
 */
export function restrictToolIdsMismatch(
  requested: readonly string[] | undefined,
  applied: readonly string[] | undefined
): ProtocolError | undefined {
  if (requested === undefined) return undefined;
  const requestedIds = new Set(requested);
  const appliedIds = new Set(applied);
  if (
    requestedIds.size === appliedIds.size &&
    requested.every((id) => appliedIds.has(id))
  ) {
    return undefined;
  }
  return restrictToolIdsError(requested, applied);
}

/**
 * The one error for a session whose tools are not known to be limited to
 * the restrictToolIds a create named, whether the session reports another
 * list or the daemon refused to join it. `applied` is undefined when no
 * list was reported, so all the error can say is that the list could not be
 * verified.
 */
function restrictToolIdsError(
  requested: readonly string[],
  applied: readonly string[] | undefined,
  cause?: unknown
): ProtocolError {
  return new ProtocolError(
    applied === undefined
      ? 'Could not verify that the session runs with the restrictToolIds this create named, so its tools are not known to be limited to them.'
      : 'The session does not run with the restrictToolIds this create named, so its tools are not known to be limited to them.',
    {
      option: 'restrictToolIds',
      requestedToolIds: requested,
      appliedToolIds: applied,
      ...(cause !== undefined && { cause }),
    }
  );
}

/**
 * The daemon's refusal of a create that would join a running session whose
 * tools go beyond the restrictToolIds it named, as the `ProtocolError` that
 * {@link restrictToolIdsMismatch} raises, caused by the refusal. Any other
 * failure returns `undefined`.
 * @internal
 */
export function restrictToolIdsRefusal(
  error: unknown
): ProtocolError | undefined {
  if (
    !(error instanceof JsonRpcRequestError) ||
    error.error.code !== JsonRpcErrorCode.CONFLICT
  ) {
    return undefined;
  }
  const refusal = DaemonInitializeSessionToolListConflictDataSchema.safeParse(
    error.error.data
  );
  if (!refusal.success || refusal.data.option !== 'restrictToolIds') {
    return undefined;
  }
  return restrictToolIdsError(
    refusal.data.requestedToolIds,
    refusal.data.appliedToolIds,
    error
  );
}

/**
 * The error for a session that does not report the
 * `subagentsInheritSystemPrompt` a create asked for, and nothing for one that
 * does or for a create that named no choice. A session reports nothing for
 * the default. A create that joins an open of its session already in progress
 * gets the session that open started, under that open's choice.
 * @internal
 */
export function subagentsInheritSystemPromptMismatch(
  requested: boolean | undefined,
  applied: boolean | undefined
): ProtocolError | undefined {
  if (requested === undefined || requested === (applied ?? false)) {
    return undefined;
  }
  return new ProtocolError(
    'The session does not report the subagentsInheritSystemPrompt this create asked for, so its Task subagents do not follow that choice.',
    { option: 'subagentsInheritSystemPrompt', requested, applied }
  );
}

export function withSdkTag(tags: SessionTag[] = []): SessionTag[] {
  return [...tags.filter((tag) => tag.name !== SDK_TAG.name), SDK_TAG];
}

/** How a refusal names a droid too old for this SDK, and how to update it. */
export interface TooOldDroid {
  /** The droid, as the subject of a sentence. */
  droid: string;
  /** The sentence that tells the reader how to get a newer one. */
  update: string;
}

/**
 * The error for a droid that reports a protocol below what this SDK needs,
 * or none, in the words of whoever knows what that droid is. It names the
 * droid release to install; the protocols stay in its metadata, since
 * `droid --version` prints a release, not a protocol.
 * @internal
 */
export function droidTooOld(
  refusal: PeerProtocolTooOldError,
  { droid, update }: TooOldDroid
): ConnectionError {
  return new ConnectionError(
    `${droid} is too old for @factory/droid-sdk ${SDK_VERSION}, which needs droid ${SDK_MINIMUM_DROID_VERSION} or newer. ${update}`,
    {
      cause: refusal,
      minimumDroidVersion: SDK_MINIMUM_DROID_VERSION,
      minimumFactoryProtocolVersion: refusal.minimumProtocolVersion,
      peerFactoryProtocolVersion: refusal.peerProtocolVersion,
    }
  );
}

/**
 * The error for a response that refuses a request because the droid that
 * would serve it reports a protocol below what this SDK needs, or none.
 * Undefined for every other error response. One sentence for every
 * operation: the daemon refuses whichever request reaches that droid first,
 * a load the SDK sends on its own included. The daemon names that droid's
 * path only to a caller on its own machine.
 * @internal
 */
export function floorRefusal(error: JsonRpcError): ConnectionError | undefined {
  if (error.code !== JsonRpcErrorCode.INVALID_REQUEST) return undefined;
  const refusal = PeerProtocolTooOldErrorDataSchema.safeParse(error.data);
  if (!refusal.success) return undefined;
  const {
    minimumFactoryProtocolVersion,
    peerFactoryProtocolVersion,
    droidPath,
  } = refusal.data;
  return droidTooOld(
    new PeerProtocolTooOldError(
      peerFactoryProtocolVersion,
      minimumFactoryProtocolVersion,
      droidPath
    ),
    {
      droid: `The droid that would serve this session${droidPath ? ` (\`${droidPath}\`)` : ''}`,
      update: `Update droid on the daemon's machine (${DROID_INSTALL_URL}), or point that daemon at a newer one with --droid-path, FACTORY_DROID_BINARY or PATH. A droid that is already running keeps its version until its session is closed.`,
    }
  );
}

/**
 * Whether `error` is what `droidTooOld` builds. It already says what to do,
 * so nothing that reports a failed operation wraps it.
 * @internal
 */
export function isFloorRefusal(error: unknown): boolean {
  return (
    error instanceof ConnectionError &&
    error.cause instanceof PeerProtocolTooOldError
  );
}

/**
 * The credential refusal a daemon-sdk failure carries, as the SDK reports it.
 * A session request the daemon refuses rejects with the JSON-RPC error itself.
 * A refused `daemon.authenticate` arrives as a `ConnectionFailureError`, and
 * only its `AuthRejected` reason is a refused credential: an identity
 * mismatch or a verification the daemon could not finish keeps its reason
 * and retryability.
 */
export function daemonAuthenticationError(
  error: unknown
): AuthenticationError | undefined {
  if (error instanceof JsonRpcRequestError) {
    return AuthenticationError.fromRpcError(error.error, { cause: error });
  }
  // daemon-sdk's message, not the daemon's: the daemon answers a refused key
  // with a bare "Internal error".
  if (
    error instanceof ConnectionFailureError &&
    error.reason === ConnectionFailureReason.AuthRejected &&
    error.cause instanceof JsonRpcRequestError
  ) {
    return AuthenticationError.fromRpcError(
      { ...error.cause.error, message: error.message },
      { cause: error }
    );
  }
  return undefined;
}
