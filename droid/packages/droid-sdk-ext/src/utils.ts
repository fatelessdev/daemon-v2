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
import {
  JsonRpcErrorCode,
  PeerProtocolTooOldErrorDataSchema,
  type JsonRpcError,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  SessionSettingsSchema,
  type SessionSettings,
} from '@factory/droid-sdk-core/sessions';

import { SDK_TAG, SDK_VERSION } from './constants.js';
import { AuthenticationError, ConnectionError } from './errors.js';
import { ToolSelectionOverridesSchema } from './schemas/sdk-local/schema.js';

import type {
  CreateSessionOptions,
  ResumeSessionOptions,
} from './daemon-sessions-resource.js';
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

type SessionOptions = Partial<CreateSessionOptions> & ResumeSessionOptions;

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
 * The options of `sessions.create()` and `sessions.resume()` that `options`
 * gives, each read by name, once. Object rest and spread copy own enumerable
 * properties only, so they drop an option that a getter or a prototype defines.
 * `execArgs` and an empty `restrictToolIds` are refused here, before anything
 * starts or is allocated.
 */
export function readSessionOptions<T extends SessionOptions>(
  options: T
): { [Name in keyof SessionOptions]-?: T[Name] } {
  // Gone from the type, but a JavaScript caller can still pass it, and its
  // `--settings` file would otherwise be dropped without a word.
  if ((options as { execArgs?: unknown }).execArgs !== undefined) {
    throw new DroidClientError(
      'execArgs is no longer an option: pass the `--settings` file as runtimeSettingsPath, or import from @factory/droid-sdk/exec to keep starting droid exec with execArgs.',
      { option: 'execArgs' }
    );
  }
  // Sending the list would refuse an empty one too, but only after an
  // environment session has launched its Computer.
  const { restrictToolIds } = ToolSelectionOverridesSchema.pick({
    restrictToolIds: true,
  }).parse({ restrictToolIds: options.restrictToolIds });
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
    privacyLevel: options.privacyLevel,
    reasoningEffort: options.reasoningEffort,
    restrictToolIds,
    runtimeSettingsPath: options.runtimeSettingsPath,
    sessionId: options.sessionId,
    specModeModelId: options.specModeModelId,
    specModeReasoningEffort: options.specModeReasoningEffort,
    structuredOutputFormat: options.structuredOutputFormat,
    systemPrompt: options.systemPrompt,
    tags: options.tags,
    title: options.title,
    worktree: options.worktree,
  } satisfies Record<keyof SessionOptions, unknown>);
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
  return new ProtocolError(
    'The session does not report the restrictToolIds it was created with, so its tools are not known to be limited to them.',
    {
      option: 'restrictToolIds',
      requestedToolIds: requested,
      appliedToolIds: applied,
    }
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
 * or none, in the words of whoever knows what that droid is.
 * @internal
 */
export function droidTooOld(
  refusal: PeerProtocolTooOldError,
  { droid, update }: TooOldDroid
): ConnectionError {
  const reported =
    refusal.peerProtocolVersion === undefined
      ? 'it reports no protocol'
      : `it reports protocol ${refusal.peerProtocolVersion}`;
  return new ConnectionError(
    `${droid} is too old for this SDK: ${reported}, and @factory/droid-sdk ${SDK_VERSION} needs ${refusal.minimumProtocolVersion} or newer. ${update}`,
    {
      cause: refusal,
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
      update:
        "Update droid on the daemon's machine, or point that daemon at a newer one with --droid-path, FACTORY_DROID_BINARY or PATH. A droid that is already running keeps its version until its session is closed.",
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
