import { SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE } from '@factory/common/session';
import { DaemonDroidMethod } from '@factory/droid-sdk-core/protocol/daemon';
import { SHARED_SESSION_PERMISSION_OUTCOMES } from '@factory/droid-sdk-core/protocol/droid';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';

import type {
  DaemonSharedSessionScope,
  DaemonUser,
  IAuthedDaemonConnection,
} from '../types';
import type { DaemonBroadcastMessage } from '@factory/droid-sdk-core/protocol/daemon';
import type { MessageAuthor } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { JsonRpcBaseResponse } from '@factory/droid-sdk-core/protocol/shared';

/**
 * The methods a shared-session member connection may call, each with the
 * request fields a member may set; the keys are the method allowlist. A
 * member may create or open its one session, chat in it, read its
 * transcript, and use the session's regular Files and Changes features:
 * browse, read, and edit workspace files, and view its git diff
 * and pull request. Members already drive the agent at High autonomy, which
 * can do all of that, so these views grant nothing new. Everything else the
 * service account's daemon offers (terminals, settings, MCP, automations,
 * management, other sessions) stays closed, so a member never gains the
 * account's machine-level power. Answers to permission and AskUser requests
 * are JSON-RPC responses, not methods; the dispatcher scopes those separately.
 *
 * Any other field a member sends is dropped before the handler runs: fields
 * such as `skipPermissionsUnsafe`, `runtimeSettingsPath`, tool overrides,
 * `tags`, worktree options, `imagePaths`, `sender`, `role`, `cwd`, or
 * `mcpOAuthCallbackUri` configure the service account's machine or
 * impersonate another author, and only the account itself may set them.
 * Autonomy, interaction mode, and model are not member-settable either; see
 * {@link restrictSharedSessionParams}.
 */
const SHARED_SESSION_ALLOWED_PARAMS: Readonly<
  Partial<Record<string, ReadonlySet<string>>>
> = {
  [DaemonDroidMethod.INITIALIZE_SESSION]: new Set([
    'machineId',
    'cwd',
    'sessionId',
    'token',
    'organizationId',
    'title',
    'sessionOriginHint',
  ]),
  [DaemonDroidMethod.LOAD_SESSION]: new Set([
    'sessionId',
    'token',
    'agentTurnOutcomeTurnId',
    'loadAllMessages',
    'messageLimit',
    'sessionOriginHint',
  ]),
  [DaemonDroidMethod.ADD_USER_MESSAGE]: new Set([
    'sessionId',
    'messageId',
    'text',
    'content',
    'images',
    'files',
    'queuePlacement',
    'userMessageSource',
    // The Changes tab's git actions post a transcript marker without a turn
    // and a prompt only the agent sees.
    'skipAgentLoop',
    'visibility',
  ]),
  [DaemonDroidMethod.INTERRUPT_SESSION]: new Set(['sessionId']),
  [DaemonDroidMethod.RESOLVE_QUEUED_USER_MESSAGE]: new Set([
    'sessionId',
    'requestId',
    'action',
    'queuePlacement',
  ]),
  [DaemonDroidMethod.GET_SESSION_MESSAGES]: new Set([
    'sessionId',
    'limit',
    'cursor',
    'role',
  ]),
  [DaemonDroidMethod.GET_SESSION_TURN_OUTCOME]: new Set([
    'sessionId',
    'turnId',
    'timeoutMs',
  ]),
  // The session's Files and Changes. None of them accepts `cwd`, so each
  // resolves against the session's own working directory, and the handlers
  // keep a member's absolute file paths inside it.
  [DaemonDroidMethod.LIST_FILES]: new Set(['sessionId', 'showHidden', 'path']),
  [DaemonDroidMethod.SEARCH_FILES]: new Set([
    'sessionId',
    'query',
    'maxResults',
    'showHidden',
  ]),
  [DaemonDroidMethod.GET_WORKSPACE_FILE_CONTENT]: new Set([
    'sessionId',
    'filePath',
    'metadataOnly',
    'allowDirectory',
    'encoding',
  ]),
  [DaemonDroidMethod.GET_GIT_DIFF]: new Set([
    'sessionId',
    'baseBranch',
    'statsOnly',
  ]),
  [DaemonDroidMethod.GET_GIT_DIFF_FILE_CONTENTS]: new Set([
    'sessionId',
    'source',
    'filePath',
    'prevFilePath',
    'baseBranch',
    'diffCapturedAtMs',
    'diffHeadCommitSha',
    'diffBaseCommitSha',
  ]),
  [DaemonDroidMethod.WRITE_WORKSPACE_FILE_CONTENT]: new Set([
    'sessionId',
    'filePath',
    'content',
    'baseFingerprint',
  ]),
  // Subjects name the session, which the request handler checks; their
  // `cwd` is dropped like every other member-supplied directory, and the
  // handler leaves a member's `url` subjects unanswered.
  [DaemonDroidMethod.RESOLVE_PULL_REQUEST_STATUSES]: new Set(['lookups']),
};

export const SHARED_SESSION_ALLOWED_METHODS: ReadonlySet<string> = new Set(
  Object.keys(SHARED_SESSION_ALLOWED_PARAMS)
);

/** The session a member connection is limited to; undefined for every other connection. */
export function getSharedSessionScope(
  user: DaemonUser
): DaemonSharedSessionScope | undefined {
  return user.operator?.sharedSession;
}

/**
 * The member's own connection is scoped; a connection the daemon opens on its
 * behalf (the agent driving Task children) acts as the account.
 */
export function withoutSharedSessionScope(user: DaemonUser): DaemonUser {
  if (!user.operator?.sharedSession) return user;
  const { sharedSession: _sharedSession, ...operator } = user.operator;
  return { ...user, operator };
}

/**
 * The person a message or answer delivered over `connection` is attributed
 * to, from the connection's verified identity: an act-as operator (member or
 * full), or the user a relay's verified attribution names when
 * `isAttributedSession` accepts the attribution's session. Undefined for every other
 * connection, including the service account's own and any connection the
 * daemon opened on a session's behalf, which carries the identity it was
 * derived from but delivers what the agent wrote.
 */
export function getConnectionAuthor(
  connection: IAuthedDaemonConnection,
  isAttributedSession: (attributedSessionId: string) => boolean
): MessageAuthor | undefined {
  if (connection.sourceSessionId !== undefined) return undefined;
  const { operator, attributedTo } = connection.user;
  if (operator) {
    if (!operator.userId) return undefined;
    return {
      userId: operator.userId,
      ...(operator.name && { name: operator.name }),
    };
  }
  if (attributedTo && isAttributedSession(attributedTo.sessionId)) {
    return {
      userId: attributedTo.userId,
      ...(attributedTo.name && { name: attributedTo.name }),
      source: attributedTo.source,
    };
  }
  return undefined;
}

const SHARED_SESSION_PERMISSION_OUTCOME_VALUES: ReadonlySet<string> =
  SHARED_SESSION_PERMISSION_OUTCOMES;

/** Whether a member's answer to a permission request stays one-time. */
export function isPermissionAnswerAllowedForSharedSession(
  response: JsonRpcBaseResponse
): boolean {
  if ('error' in response && response.error) return true;
  const result: unknown = response.result;
  if (typeof result !== 'object' || result === null) return false;
  const selectedOption: unknown = Reflect.get(result, 'selectedOption');
  return (
    typeof selectedOption === 'string' &&
    SHARED_SESSION_PERMISSION_OUTCOME_VALUES.has(selectedOption)
  );
}

export function isMethodAllowedForSharedSession(method: string): boolean {
  return SHARED_SESSION_ALLOWED_METHODS.has(method);
}

/** Each pull request lookup without its subject's request-local `cwd`. */
function withoutSubjectCwds(lookups: unknown): unknown {
  if (!Array.isArray(lookups)) return lookups;
  return lookups.map((lookup: unknown) => {
    if (typeof lookup !== 'object' || lookup === null) return lookup;
    const subject: unknown = Reflect.get(lookup, 'subject');
    if (typeof subject !== 'object' || subject === null) return lookup;
    return {
      ...lookup,
      subject: Object.fromEntries(
        Object.entries(subject).filter(([key]) => key !== 'cwd')
      ),
    };
  });
}

/**
 * Drops every request field a member may not set for `method`. A member's
 * initialize runs the way a remote delegation does (Auto mode, High autonomy)
 * with the model settings the backend put on the grant, and is enrolled in
 * the grant's delegation so its status events reach the backend. The
 * caller re-validates the result against the request schema.
 */
export function restrictSharedSessionParams(
  method: string,
  params: unknown,
  scope: DaemonSharedSessionScope
): unknown {
  if (typeof params !== 'object' || params === null) return params;
  // A method without field rules passes no fields, so it fails validation
  // rather than letting a member set anything.
  const allowed = SHARED_SESSION_ALLOWED_PARAMS[method] ?? new Set<string>();
  const restricted = Object.fromEntries(
    Object.entries(params).filter(([key]) => allowed.has(key))
  );
  if (method === DaemonDroidMethod.RESOLVE_PULL_REQUEST_STATUSES) {
    return { ...restricted, lookups: withoutSubjectCwds(restricted.lookups) };
  }
  if (method !== DaemonDroidMethod.INITIALIZE_SESSION) return restricted;
  const { model, reasoningEffort } = scope.sessionSettings ?? {};
  return {
    ...restricted,
    interactionMode: DroidInteractionMode.Auto,
    autonomyLevel: AutonomyLevel.High,
    ...(model && { modelId: model }),
    ...(reasoningEffort && { reasoningEffort }),
    ...(scope.delegation && {
      tags: [
        {
          name: SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE,
          metadata: {
            surface: scope.delegation.surface,
            delegationId: scope.delegation.delegationId,
          },
        },
      ],
    }),
  };
}

/**
 * Whether a daemon-wide broadcast may reach a connection. Member connections
 * receive only messages about their own session; anything that names another
 * session, or no session at all (cron, worktree, relay state), is withheld.
 */
export function isBroadcastVisibleToConnection(
  user: DaemonUser,
  message: DaemonBroadcastMessage
): boolean {
  const scope = getSharedSessionScope(user);
  if (!scope) return true;
  const params: unknown = 'params' in message ? message.params : undefined;
  return (
    typeof params === 'object' &&
    params !== null &&
    Reflect.get(params, 'sessionId') === scope.sessionId
  );
}
