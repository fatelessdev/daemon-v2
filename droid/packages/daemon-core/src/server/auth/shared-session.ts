import { z } from 'zod';

import {
  BTW_FORK_MEMBER_USER_ID_METADATA_KEY,
  BTW_FORK_PRIOR_EXCHANGES_METADATA_KEY,
  BTW_FORK_SHARED_SESSION_ID_METADATA_KEY,
  BTW_FORK_SIDE_CHAT_ID_METADATA_KEY,
  MISSION_V2_SESSION_TAG,
  MissionV2SessionKind,
  SESSION_TAG_BTW_FORK,
  SESSION_TAG_READ_ONLY,
  SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE,
} from '@factory/common/session';
import {
  DaemonDroidMethod,
  DaemonRequestSchema,
  DaemonTerminalMethod,
  TerminalRequestSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  SHARED_SESSION_PERMISSION_OUTCOMES,
  ToolOverrideParamsSchema,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MISSION_SYMBOL_COLOR_PATTERN,
  SessionTagSchema,
} from '@factory/droid-sdk-core/protocol/session';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';
import { isRecord } from '@factory/utils/json';
import {
  getAmbientModeSessionTags,
  getMissionV2SessionTagMetadata,
  isAmbientModeOffForSession,
  isReadOnlySessionRole,
  isSessionEditorRole,
  missionV2AgentModelSettingsPatch,
  replaceSandboxEnvironmentSessionTag,
} from '@factory/utils/session';

import { SharedSessionTarget } from '../enums';

import type { PendingDaemonRequestResolver } from '../handlers/types';
import type {
  DaemonSharedSessionScope,
  DaemonUser,
  IAuthedDaemonConnection,
  SharedSessionAdmission,
} from '../types';
import type { DaemonBroadcastMessage } from '@factory/droid-sdk-core/protocol/daemon';
import type { McpServerStatusInfo } from '@factory/droid-sdk-core/protocol/droid';
import type {
  SessionTag,
  SessionTagPatch,
} from '@factory/droid-sdk-core/protocol/session';
import type { MessageAuthor } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { JsonRpcBaseResponse } from '@factory/droid-sdk-core/protocol/shared';

type MemberFields = ReadonlySet<string>;

/**
 * What a member may do with one method: the request fields it may set when
 * the method names its shared session (`root`), one of the side chats it
 * started (`sideChat`), or no session at all (`sessionless`). A target
 * without fields is refused as if the session did not exist.
 * `refusesOtherFields` refuses a request carrying any other field instead of
 * dropping it, for writes where applying only part of what the member asked
 * for would mislead it. `viewer` opens the method to a member whose role
 * holds them to reading the session ({@link isSharedSessionViewer}), on its
 * `root` and `sessionless` targets only; a rule without it refuses a viewer,
 * so a method added here stays closed to viewers until it is marked.
 */
interface MemberMethodRule {
  root?: MemberFields;
  sideChat?: MemberFields;
  sessionless?: MemberFields;
  refusesOtherFields?: boolean;
  viewer?: true;
}

const fields = (...names: string[]): MemberFields => new Set(names);

const LOAD_SESSION_FIELDS = fields(
  'sessionId',
  'token',
  'agentTurnOutcomeTurnId',
  'loadAllMessages',
  'messageLimit',
  'display',
  'maxBytes',
  'sessionOriginHint',
  'clientCapabilities',
  'requireOrgPolicy'
);
const SESSION_MESSAGES_FIELDS = fields(
  'sessionId',
  'limit',
  'cursor',
  'role',
  'display',
  'maxBytes'
);
const MESSAGE_BLOCKS_FIELDS = fields('sessionId', 'refs');
const SESSION_ID_FIELDS = fields('sessionId');
const MESSAGE_REACTION_FIELDS = fields('sessionId', 'messageId', 'emoji');

/**
 * Fields a member may not name where its method declares them: the file the
 * session runs under, and what its agent may use (tool lists, builtin skills,
 * permission prompts, Task inside Script). Dropped, the request would succeed
 * while the session runs otherwise than it names. `toolExecutionMode`, which
 * initialize declares beside them, is dropped instead: it picks the session's
 * execution surface (Script or direct tool calls), a preference the account
 * keeps; `allowSubagentsInScripts` separately controls Task inside Script.
 * A method that does not declare one
 * never applies it, so there it is an unknown key like any other: dropped, or
 * refused under `refusesOtherFields`.
 */
const MEMBER_REFUSED_FIELDS = [
  'runtimeSettingsPath',
  ...ToolOverrideParamsSchema.keyof().options,
  'disableBuiltinSkills',
  'autoRejectPermissionRequests',
  'allowSubagentsInScripts',
];

/**
 * The methods a shared-session member connection may call; the keys are the
 * method allowlist. A member may create or open its one session, chat in it,
 * read its transcript, and use the session's regular Files, Changes,
 * Terminal, and side chat features: browse, read, and edit workspace files,
 * view its git diff and pull request, run a shell in the session's folder,
 * and ask read-only side questions in forks of the session that only it
 * sees in the app. This access follows membership, not the agent's autonomy
 * level: a member keeps these views at any level. A member may also
 * list the session's MCP servers, MCP tools, skills, and installed plugins,
 * so it knows what the agent can use; every request that changes them, and
 * plugin marketplace browsing, stays closed, since
 * they are the account's machine-level configuration and a change would
 * reach every session on it. Everything else the service account's daemon
 * offers (settings, MCP changes and auth, automations, management, other
 * sessions, including others' side chats) stays closed, so a member never
 * changes the account's machine-level configuration. Answers to
 * permission and AskUser requests are JSON-RPC responses, not methods; the
 * dispatcher scopes those separately.
 *
 * Any other field a member sends is dropped before the handler runs: fields
 * such as `skipPermissionsUnsafe`, `tags`, worktree options, `imagePaths`,
 * `sender`, `role`, `cwd`, `env`, or `mcpOAuthCallbackUri` configure the
 * service account's machine or impersonate another author, and only the
 * account itself may set them. The fields in {@link MEMBER_REFUSED_FIELDS} are
 * the account's too, but a request naming one its method declares is refused:
 * dropped, the request would succeed while running as something other than
 * what it names.
 * `requireOrgPolicy` on `initialize_session` and on either load passes: it
 * configures nothing and only holds back the worker the open launches until
 * the organization's policy applies, so a member may ask for it.
 * The other exceptions are `tags` on `fork_session`, which the fork handler
 * rebuilds with {@link getMemberSideChatForkTags}, and `tags` on
 * `update_session_settings`, which admission turns into the equivalent
 * `tagPatch` with {@link getMemberSessionSettingsPatchFromTags}. Only the
 * session's owner ({@link DaemonSharedSessionScope.isOwner}) may change its
 * model, since a change resets the prompt cache for everyone; any member may
 * change its reasoning effort. A workstream orchestrator keeps its model and
 * effort for everyone but its owner, so every member's turn reuses one
 * prompt cache. Only the owner may change its autonomy level, since that
 * decides what the agent does without asking for everyone in it; a backend
 * that reports no ownership leaves it locked. Through `tagPatch` a member may
 * change the agent settings and icon on its mission-v2 tag (see
 * {@link isMemberSessionSettingsPatch}). A creator or collaborator, not a
 * viewer, may change a workstream orchestrator's machines through
 * `missionMachines`: the account's daemon reads each added machine as the
 * account, so only machines it can use get in. Interaction mode and every
 * other session setting or tag stay the account's, and a settings update
 * naming one is refused.
 *
 * A viewer may call only the rules marked `viewer`: opening the session to
 * listen to it, and the reads of its transcript, files, changes, pull
 * request and what its agent can use. Sending, interrupting, queueing,
 * reacting, writing files, renaming, settings, closing, forking, side chats
 * and every terminal method, the list included because it re-adopts the
 * session's terminals, stay closed to one.
 */
const MEMBER_METHOD_RULES: Readonly<Partial<Record<string, MemberMethodRule>>> =
  {
    [DaemonDroidMethod.INITIALIZE_SESSION]: {
      root: fields(
        'machineId',
        'cwd',
        'sessionId',
        'token',
        'organizationId',
        'title',
        'sessionOriginHint',
        'clientCapabilities',
        'requireOrgPolicy'
      ),
    },
    // Another daemon copying a session into the reserved one sends it piece
    // by piece; the last piece starts it as this member's initialize would.
    // The request handler refuses pieces once the session exists.
    [DaemonDroidMethod.IMPORT_SESSION]: {
      root: fields(
        'sessionId',
        'sourceSessionId',
        'pieceIndex',
        'pieceCount',
        'header',
        'data',
        'title'
      ),
    },
    // The two ways to listen to the session, so a viewer may call either.
    [DaemonDroidMethod.LOAD_SESSION]: {
      root: LOAD_SESSION_FIELDS,
      sideChat: LOAD_SESSION_FIELDS,
      viewer: true,
    },
    [DaemonDroidMethod.LOAD_SESSION_PAGE]: {
      root: LOAD_SESSION_FIELDS,
      sideChat: LOAD_SESSION_FIELDS,
      viewer: true,
    },
    [DaemonDroidMethod.ADD_USER_MESSAGE]: {
      root: fields(
        'sessionId',
        'messageId',
        'text',
        'content',
        'images',
        'files',
        'queuePlacement',
        'userMessageSource',
        'replyTo',
        // The Changes tab's git actions post a transcript marker without a
        // turn and a prompt only the agent sees.
        'skipAgentLoop',
        'visibility',
        // A path string the agent sees in a reminder; it opens nothing itself.
        'activeFile',
        // Who the text mentions, as the client says. The worker keeps only
        // names the text contains; see MessageMentionSchema for the ids.
        'mentions',
        // A member-supplied doc-comment thread reference; clients only use it
        // to link the message to that thread.
        'docCommentThread'
      ),
      sideChat: fields(
        'sessionId',
        'messageId',
        'text',
        'content',
        'images',
        'files',
        'userMessageSource'
      ),
    },
    [DaemonDroidMethod.INTERRUPT_SESSION]: {
      root: SESSION_ID_FIELDS,
      sideChat: SESSION_ID_FIELDS,
    },
    [DaemonDroidMethod.RESOLVE_QUEUED_USER_MESSAGE]: {
      root: fields('sessionId', 'requestId', 'action', 'queuePlacement'),
    },
    [DaemonDroidMethod.CLEAR_ATTENTION_REQUEST]: {
      root: fields('sessionId', 'requestId'),
    },
    // Recorded as the connection's verified person, never a client's claim.
    [DaemonDroidMethod.ADD_MESSAGE_REACTION]: { root: MESSAGE_REACTION_FIELDS },
    [DaemonDroidMethod.REMOVE_MESSAGE_REACTION]: {
      root: MESSAGE_REACTION_FIELDS,
    },
    [DaemonDroidMethod.GET_SESSION_MESSAGES]: {
      root: SESSION_MESSAGES_FIELDS,
      sideChat: SESSION_MESSAGES_FIELDS,
      viewer: true,
    },
    [DaemonDroidMethod.GET_MESSAGE_BLOCKS]: {
      root: MESSAGE_BLOCKS_FIELDS,
      sideChat: MESSAGE_BLOCKS_FIELDS,
      viewer: true,
    },
    [DaemonDroidMethod.GET_SESSION_TURN_OUTCOME]: {
      root: fields('sessionId', 'turnId', 'timeoutMs'),
      viewer: true,
    },
    // The names a workstream's orchestrator recorded for its agents, which a
    // member's Agents list reads when the server keeps no session titles.
    // Only with the orchestrator as the member's shared session.
    [DaemonDroidMethod.GET_MISSION_AGENT_ROSTER]: {
      root: SESSION_ID_FIELDS,
      viewer: true,
    },
    // A member who renames one of those agents records its new name here,
    // again with the orchestrator as the member's shared session.
    [DaemonDroidMethod.RECORD_MISSION_AGENT_TITLE]: {
      root: fields('sessionId', 'agentSessionId', 'title'),
      refusesOtherFields: true,
    },
    // What the session's agent can use, read-only. The status list carries no
    // server config (URLs, headers, env), only names, state, and errors.
    [DaemonDroidMethod.LIST_MCP_SERVERS]: {
      root: SESSION_ID_FIELDS,
      viewer: true,
    },
    [DaemonDroidMethod.LIST_MCP_TOOLS]: {
      root: SESSION_ID_FIELDS,
      viewer: true,
    },
    // A viewer gets the names and descriptions only: admission turns
    // `includeContent` off for one.
    [DaemonDroidMethod.LIST_SKILLS]: {
      root: fields('sessionId', 'includeContent', 'skillName'),
      viewer: true,
    },
    // For a member, the handler lists only the session's project installs
    // and blanks install paths and load warning text, which can name folders
    // in the account's home, outside the session's.
    [DaemonDroidMethod.LIST_INSTALLED_PLUGINS]: {
      root: fields('sessionId', 'scope'),
      refusesOtherFields: true,
    },
    // The session's Files and Changes. None of them accepts `cwd`, so each
    // resolves against the session's own working directory, and the handlers
    // keep a member's absolute file paths inside it. The handlers refuse a
    // viewer all six reads when that directory is the daemon user's home or
    // holds it.
    [DaemonDroidMethod.LIST_FILES]: {
      root: fields('sessionId', 'showHidden', 'path'),
      viewer: true,
    },
    [DaemonDroidMethod.SEARCH_FILES]: {
      root: fields('sessionId', 'query', 'maxResults', 'showHidden'),
      viewer: true,
    },
    [DaemonDroidMethod.RESOLVE_FILE_LINKS]: {
      root: fields('sessionId', 'messageId', 'tokens'),
      viewer: true,
    },
    [DaemonDroidMethod.GET_WORKSPACE_FILE_CONTENT]: {
      root: fields(
        'sessionId',
        'filePath',
        'metadataOnly',
        'allowDirectory',
        'encoding'
      ),
      viewer: true,
    },
    // Only media an agent message in the session embeds, wherever it is on
    // the machine; the handler refuses anything else.
    [DaemonDroidMethod.GET_TRANSCRIPT_MEDIA]: {
      root: fields('sessionId', 'filePath'),
      viewer: true,
    },
    [DaemonDroidMethod.GET_GIT_DIFF]: {
      root: fields('sessionId', 'baseBranch', 'statsOnly'),
      viewer: true,
    },
    [DaemonDroidMethod.GET_GIT_DIFF_FILE_CONTENTS]: {
      root: fields(
        'sessionId',
        'source',
        'filePath',
        'prevFilePath',
        'baseBranch',
        'diffCapturedAtMs',
        'diffHeadCommitSha',
        'diffBaseCommitSha'
      ),
      viewer: true,
    },
    [DaemonDroidMethod.WRITE_WORKSPACE_FILE_CONTENT]: {
      root: fields('sessionId', 'filePath', 'content', 'baseFingerprint'),
    },
    // Each lookup's subject names a session; every one must be the member's.
    // Their `cwd` is dropped like every other member-supplied directory, and
    // the handler leaves a member's `url` subjects unanswered.
    [DaemonDroidMethod.RESOLVE_PULL_REQUEST_STATUSES]: {
      root: fields('lookups'),
      viewer: true,
    },
    // The terminal handler starts a member's shell in the session's folder.
    [DaemonTerminalMethod.CREATE]: {
      root: fields('sessionId', 'terminalId', 'cols', 'rows'),
    },
    [DaemonTerminalMethod.WRITE_DATA]: {
      root: fields('sessionId', 'terminalId', 'data'),
    },
    [DaemonTerminalMethod.RESIZE]: {
      root: fields('sessionId', 'terminalId', 'cols', 'rows'),
    },
    [DaemonTerminalMethod.CLOSE]: { root: fields('sessionId', 'terminalId') },
    // A side chat has no terminals; listing one answers with none. Listing
    // re-adopts the session's terminals for the caller, so it is no read.
    [DaemonTerminalMethod.LIST]: {
      root: SESSION_ID_FIELDS,
      sideChat: SESSION_ID_FIELDS,
    },
    [DaemonDroidMethod.FORK_SESSION]: {
      root: fields('sessionId', 'title', 'tags'),
    },
    // The session has one title, so a member's rename renames it for everyone.
    [DaemonDroidMethod.RENAME_SESSION]: {
      root: fields('sessionId', 'title'),
      refusesOtherFields: true,
    },
    // Closing the shared session would unload it for everyone in it.
    [DaemonDroidMethod.UPDATE_SESSION_SETTINGS]: {
      root: fields(
        'sessionId',
        'modelId',
        'reasoningEffort',
        'specModeModelId',
        'specModeReasoningEffort',
        'autonomyLevel',
        'tags',
        'tagPatch',
        'missionMachines',
        // Ignored: the handler names the connection's verified author.
        'author'
      ),
      refusesOtherFields: true,
    },
    [DaemonDroidMethod.CLOSE_SESSION]: {
      sideChat: fields('sessionId', 'deleteBtwForkFiles'),
    },
    [DaemonDroidMethod.LIST_OPENED_SESSIONS]: {
      sessionless: fields('filter'),
      viewer: true,
    },
  };
export const SHARED_SESSION_ALLOWED_METHODS: ReadonlySet<string> = new Set(
  Object.keys(MEMBER_METHOD_RULES)
);

/** Every top-level key a params schema declares, across all its branches. */
function declaredParamsKeys(schema: z.ZodTypeAny): string[] {
  if (schema instanceof z.ZodObject) return Object.keys(schema.shape);
  if (schema instanceof z.ZodEffects) {
    return declaredParamsKeys(schema.innerType());
  }
  if (schema instanceof z.ZodIntersection) {
    return [
      ...declaredParamsKeys(schema._def.left),
      ...declaredParamsKeys(schema._def.right),
    ];
  }
  if (
    schema instanceof z.ZodUnion ||
    schema instanceof z.ZodDiscriminatedUnion
  ) {
    return schema.options.flatMap(declaredParamsKeys);
  }
  throw new MetaError('Cannot read the params of a shared-session method');
}

/**
 * The {@link MEMBER_REFUSED_FIELDS} each member method's own request schema
 * declares, so a method whose params gain one refuses it with no edit here.
 * A rule under `refusesOtherFields` already refuses every unlisted field, so
 * it has no entry.
 */
const MEMBER_REFUSED_FIELDS_BY_METHOD: ReadonlyMap<string, MemberFields> =
  new Map(
    Object.entries(MEMBER_METHOD_RULES).flatMap(
      ([method, rule]): Array<[string, MemberFields]> => {
        if (rule?.refusesOtherFields) return [];
        const params = (
          DaemonRequestSchema.optionsMap.get(method) ??
          TerminalRequestSchema.optionsMap.get(method)
        )?.shape.params;
        if (!params) {
          throw new MetaError('A shared-session method has no params schema');
        }
        const declared = new Set(declaredParamsKeys(params));
        return [
          [
            method,
            fields(
              ...MEMBER_REFUSED_FIELDS.filter((name) => declared.has(name))
            ),
          ],
        ];
      }
    )
  );

/** The session a member connection is limited to; undefined for every other connection. */
export function getSharedSessionScope(
  user: DaemonUser
): DaemonSharedSessionScope | undefined {
  return user.operator?.sharedSession;
}

/**
 * Whether the member's role holds it to reading the session. Only a role the
 * backend reported can: a scope without one (a backend from before roles, or
 * session storage that keeps none) is a full member, as it always was. Any
 * role but the two that may write is read as a viewer.
 */
export function isSharedSessionViewer(
  scope: DaemonSharedSessionScope
): boolean {
  return isReadOnlySessionRole(scope.role);
}

/**
 * An MCP server's status as a viewer receives it: without the sign-in the
 * server waits on. Whoever holds the sign-in link and its state can complete
 * the sign-in, which a viewer may not start.
 */
export function withoutPendingMcpSignIn(
  server: McpServerStatusInfo
): McpServerStatusInfo {
  const {
    pendingAuthUrl: _url,
    pendingAuthMessage: _message,
    pendingAuthState: _state,
    ...status
  } = server;
  return status;
}

/**
 * Whether a connection stands for someone who can answer a session's
 * prompts: an interactive one that is not a viewer's. Read whenever a prompt
 * is routed, never stored, because a re-verify changes a member's role in
 * place.
 */
export function canConnectionAnswerPrompts(
  connection: IAuthedDaemonConnection
): boolean {
  if (!connection.interactive) return false;
  const scope = getSharedSessionScope(connection.user);
  return !scope || !isSharedSessionViewer(scope);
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
      ...(operator.sharedSession && { sharedSessionMember: true }),
      ...(operator.receipt && { receipt: operator.receipt }),
    };
  }
  if (attributedTo && isAttributedSession(attributedTo.sessionId)) {
    return {
      userId: attributedTo.userId,
      ...(attributedTo.name && { name: attributedTo.name }),
      source: attributedTo.source,
      ...(attributedTo.receipt && { receipt: attributedTo.receipt }),
    };
  }
  return undefined;
}

/**
 * The person at the keyboard of `connection` in `sessionId`, taken only from
 * what the daemon authenticated: an act-as or shared-session operator, a
 * relay's verified attribution for `sessionId`, or else the connection's own
 * user (on a daemon a person owns, every client connection must be that
 * person). Undefined for connections that represent no one at the keyboard:
 * those the daemon opened on a session's behalf, and non-interactive ones.
 */
export function getConnectionPerson(
  connection: IAuthedDaemonConnection,
  sessionId: string
): Pick<MessageAuthor, 'userId' | 'name'> | undefined {
  if (connection.sourceSessionId !== undefined || !connection.interactive) {
    return undefined;
  }
  const author = getConnectionAuthor(
    connection,
    (attributedSessionId) => attributedSessionId === sessionId
  );
  if (author) {
    return {
      userId: author.userId,
      ...(author.name && { name: author.name }),
    };
  }
  // Never label someone else's attributed connection as the principal.
  if (connection.user.operator || connection.user.attributedTo) {
    return undefined;
  }
  return { userId: connection.user.userId };
}

/**
 * How an answer delivered over `connection` is attributed: to the person
 * {@link getConnectionAuthor} names, or to nobody when the daemon opened the
 * connection on a session's behalf and it delivers what that agent decided.
 */
export function getConnectionResolver(
  connection: IAuthedDaemonConnection,
  isAttributedSession: (attributedSessionId: string) => boolean
): PendingDaemonRequestResolver {
  const resolvedBy = getConnectionAuthor(connection, isAttributedSession);
  return {
    ...(resolvedBy && { resolvedBy }),
    ...(connection.sourceSessionId !== undefined && {
      deliveredByAgent: true,
    }),
  };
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

function getBtwForkMetadata(
  tags: SessionTag[] | undefined
): Record<string, string> | undefined {
  return tags?.find(({ name }) => name === SESSION_TAG_BTW_FORK)?.metadata;
}

/**
 * Where a session sits for a member connection: its shared session
 * (`root`), a side chat it started on that session (`sideChat`), or
 * anything else (`outside`). `tags` are the session's tags; only
 * {@link getMemberSideChatForkTags} writes the metadata read here.
 */
export function getSharedSessionTarget(
  user: DaemonUser,
  sessionId: string,
  tags: SessionTag[] | undefined
): SharedSessionTarget {
  const scope = getSharedSessionScope(user);
  if (!scope) return SharedSessionTarget.Outside;
  if (sessionId === scope.sessionId) return SharedSessionTarget.Root;
  const memberUserId = user.operator?.userId;
  const metadata = getBtwForkMetadata(tags);
  return memberUserId &&
    metadata?.[BTW_FORK_SHARED_SESSION_ID_METADATA_KEY] === scope.sessionId &&
    metadata[BTW_FORK_MEMBER_USER_ID_METADATA_KEY] === memberUserId
    ? SharedSessionTarget.SideChat
    : SharedSessionTarget.Outside;
}

/** Whether a session is a side chat some shared-session member started. */
export function isMemberSideChat(tags: SessionTag[] | undefined): boolean {
  return (
    getBtwForkMetadata(tags)?.[BTW_FORK_MEMBER_USER_ID_METADATA_KEY] !==
    undefined
  );
}

/**
 * Whether messages about a session may reach a connection. A member
 * connection hears only about its shared session and its own side chats,
 * even while it still listens to a session that has since left its scope
 * (a side chat promoted to a regular session). A viewer hears only about
 * its shared session: it is refused every side chat, so one it opened
 * before a re-verify made it a viewer goes quiet too.
 */
export function isSessionVisibleToConnection(
  user: DaemonUser,
  sessionId: string,
  tags: SessionTag[] | undefined
): boolean {
  const scope = getSharedSessionScope(user);
  if (!scope) return true;
  const target = getSharedSessionTarget(user, sessionId, tags);
  return (
    target === SharedSessionTarget.Root ||
    (target === SharedSessionTarget.SideChat && !isSharedSessionViewer(scope))
  );
}

/** `btw-fork` metadata a member's side-chat request may carry. */
const MEMBER_BTW_FORK_METADATA_KEYS: ReadonlySet<string> = new Set([
  BTW_FORK_SIDE_CHAT_ID_METADATA_KEY,
  BTW_FORK_PRIOR_EXCHANGES_METADATA_KEY,
]);

/**
 * The tags a member's side-chat fork is created with: read-only, and a
 * `btw-fork` tag that keeps only the client's side-chat metadata and names
 * the member and its session, whatever the client sent.
 */
export function getMemberSideChatForkTags(
  user: DaemonUser,
  requestedTags: SessionTag[] | undefined
): SessionTag[] {
  const scope = getSharedSessionScope(user);
  const memberUserId = user.operator?.userId;
  if (!scope || !memberUserId) {
    throw new MetaError('Side chat fork requires a shared-session member');
  }
  const requestedMetadata = Object.entries(
    getBtwForkMetadata(requestedTags) ?? {}
  ).filter(([key]) => MEMBER_BTW_FORK_METADATA_KEYS.has(key));
  return [
    {
      name: SESSION_TAG_BTW_FORK,
      metadata: {
        ...Object.fromEntries(requestedMetadata),
        [BTW_FORK_SHARED_SESSION_ID_METADATA_KEY]: scope.sessionId,
        [BTW_FORK_MEMBER_USER_ID_METADATA_KEY]: memberUserId,
      },
    },
    { name: SESSION_TAG_READ_ONLY },
  ];
}

/**
 * The mission-v2 keys a member's settings update may set: the agent
 * settings, the icon and the icon's color.
 */
const MEMBER_MISSION_V2_KEYS: ReadonlySet<string> = new Set([
  'agentModel',
  'agentReasoningEffort',
  'symbol',
  'symbolColor',
]);

/**
 * Whether a member may give a mission-v2 key this value. The icon may not be
 * cleared. Its color may be, back to the default, and is otherwise a color
 * in the one stored form.
 */
function isMemberMissionV2Value(key: string, value: unknown): boolean {
  if (key === 'symbol') return value !== null;
  if (key === 'symbolColor') {
    return (
      value === null ||
      (typeof value === 'string' && MISSION_SYMBOL_COLOR_PATTERN.test(value))
    );
  }
  return true;
}

/**
 * Whether a member's tag patch changes only what a member may: the agent
 * settings, the icon and the icon's color on its shared session's mission-v2
 * orchestrator tag. Agent settings and the color may be cleared; the icon
 * may not, and no other tag or key may be named. A patch names only what its
 * sender means to change, so a key or value the member may not set refuses
 * the whole update instead of being dropped. An empty patch changes nothing.
 */
function isMemberSessionSettingsPatch(
  currentTags: SessionTag[] | undefined,
  patch: Record<string, unknown>
): boolean {
  const changes = Object.entries(patch);
  if (changes.length === 0) return true;
  return (
    getMissionV2SessionTagMetadata(currentTags)?.kind ===
      MissionV2SessionKind.Orchestrator &&
    changes.every(
      ([name, change]) =>
        name === MISSION_V2_SESSION_TAG &&
        isRecord(change) &&
        Object.entries(change).every(
          ([key, value]) =>
            MEMBER_MISSION_V2_KEYS.has(key) &&
            isMemberMissionV2Value(key, value)
        )
    )
  );
}

/**
 * The patch without a mission-v2 agent model. A non-owner's patch never writes
 * one, even the current value: an owner's change admitted just before it
 * would be undone when the two apply in order.
 */
function withoutMissionAgentModel<T extends Record<string, unknown>>(
  patch: T
): T {
  const change = patch[MISSION_V2_SESSION_TAG];
  if (!isRecord(change) || !('agentModel' in change)) return patch;
  const { agentModel: _agentModel, ...rest } = change;
  return { ...patch, [MISSION_V2_SESSION_TAG]: rest };
}

/**
 * The tag patch a member's whole-list `tags` update stands for: the agent
 * settings and icon on the mission-v2 orchestrator tag the member sent, and
 * nothing else, because a whole list echoes every tag and field the member
 * did not mean to change. Omitted agent settings are cleared, as the
 * clients' setter did; an omitted icon is kept. Undefined when either side
 * is not a mission orchestrator, so no tags are written.
 *
 * Only clients from before `tagPatch` send member `tags`. Delete this, and
 * `tags` from the member rule, once no supported client does.
 */
function getMemberSessionSettingsPatchFromTags(
  currentTags: SessionTag[] | undefined,
  requestedTags: SessionTag[]
): SessionTagPatch | undefined {
  const requested = getMissionV2SessionTagMetadata(requestedTags);
  if (
    requested?.kind !== MissionV2SessionKind.Orchestrator ||
    getMissionV2SessionTagMetadata(currentTags)?.kind !==
      MissionV2SessionKind.Orchestrator
  ) {
    return undefined;
  }
  return {
    [MISSION_V2_SESSION_TAG]: {
      ...missionV2AgentModelSettingsPatch(currentTags, requested)?.[
        MISSION_V2_SESSION_TAG
      ],
      ...(requested.symbol !== undefined && { symbol: requested.symbol }),
    },
  };
}

/** The sessions a request names: its `sessionId` and any lookup subjects'. */
function getRequestSessionIds(method: string, params: object): string[] {
  const sessionIds = new Set<string>();
  const sessionId: unknown = Reflect.get(params, 'sessionId');
  if (sessionId !== undefined) sessionIds.add(String(sessionId));
  const lookups: unknown = Reflect.get(params, 'lookups');
  if (
    method === DaemonDroidMethod.RESOLVE_PULL_REQUEST_STATUSES &&
    Array.isArray(lookups)
  ) {
    for (const lookup of lookups) {
      const subject: unknown =
        typeof lookup === 'object' && lookup !== null
          ? Reflect.get(lookup, 'subject')
          : undefined;
      const subjectSessionId: unknown =
        typeof subject === 'object' && subject !== null
          ? Reflect.get(subject, 'sessionId')
          : undefined;
      // A subject without a session (a bare URL) names nothing to scope.
      if (subjectSessionId !== undefined) {
        sessionIds.add(String(subjectSessionId));
      }
    }
  }
  return [...sessionIds];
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
 * A member's initialize runs the way a remote delegation does (Auto mode,
 * High autonomy) with the model settings the backend put on the grant, is
 * enrolled in the grant's delegation so its status events reach the backend,
 * and is tagged with the grant's Environment. Of the member's own tags only
 * an ambient mode off choice is kept, rebuilt rather than copied: the grant's
 * service account cannot read its creator's ambient default later.
 */
function withSharedSessionInitializeDefaults(
  params: Record<string, unknown>,
  requestedTags: unknown,
  scope: DaemonSharedSessionScope
): Record<string, unknown> {
  const { model, reasoningEffort } = scope.sessionSettings ?? {};
  const parsedTags = SessionTagSchema.array().safeParse(requestedTags);
  const ambientTags = getAmbientModeSessionTags(
    !(parsedTags.success && isAmbientModeOffForSession(parsedTags.data))
  );
  const grantTags = replaceSandboxEnvironmentSessionTag(
    scope.delegation && [
      {
        name: SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE,
        metadata: {
          surface: scope.delegation.surface,
          delegationId: scope.delegation.delegationId,
        },
      },
    ],
    scope.environmentId
  );
  const tags =
    grantTags || ambientTags.length > 0
      ? [...(grantTags ?? []), ...ambientTags]
      : undefined;
  return {
    ...params,
    interactionMode: DroidInteractionMode.Auto,
    autonomyLevel: AutonomyLevel.High,
    ...(model && { modelId: model }),
    ...(reasoningEffort && { reasoningEffort }),
    ...(tags && { tags }),
  };
}

/**
 * The one admission check for a member connection's request: the method
 * must be on the allowlist, every session it names must be a target the
 * method allows (see {@link MEMBER_METHOD_RULES}), and only the fields that
 * target allows survive, or, for a rule that refuses other fields, the
 * request is refused. A request may name one session at most, and
 * `getSessionTags` is read only when the method has a side-chat rule and
 * that session is not the member's own, or to check a member's settings
 * update. The handler re-validates the admitted params
 * against the request schema.
 *
 * A viewer is refused every method whose rule is not marked `viewer`,
 * before any session is looked at, and every side chat. Its load loses
 * `sessionOriginHint` and `clientCapabilities`, which tell the worker what
 * kind of client is attached to answer its prompts.
 */
export function admitSharedSessionRequest({
  scope,
  user,
  method,
  params,
  getSessionTags,
}: {
  scope: DaemonSharedSessionScope;
  user: DaemonUser;
  method: string;
  params: unknown;
  getSessionTags: (sessionId: string) => SessionTag[] | undefined;
}): SharedSessionAdmission {
  const rule = MEMBER_METHOD_RULES[method];
  if (!rule) return { admitted: false, refusal: 'method' };
  const isViewer = isSharedSessionViewer(scope);
  if (isViewer && rule.viewer !== true) {
    return { admitted: false, refusal: 'viewer' };
  }
  const requestParams =
    typeof params === 'object' && params !== null ? params : {};
  const sessionIds = getRequestSessionIds(method, requestParams);
  if (sessionIds.length > 1) return { admitted: false, refusal: 'session' };
  const [sessionId] = sessionIds;
  const target =
    sessionId === undefined
      ? undefined
      : getSharedSessionTarget(
          user,
          sessionId,
          rule.sideChat && sessionId !== scope.sessionId
            ? getSessionTags(sessionId)
            : undefined
        );
  const allowed =
    target === undefined
      ? rule.sessionless
      : target === SharedSessionTarget.Root
        ? rule.root
        : target === SharedSessionTarget.SideChat
          ? rule.sideChat
          : undefined;
  if (!allowed) return { admitted: false, refusal: 'session' };
  if (isViewer && target === SharedSessionTarget.SideChat) {
    return { admitted: false, refusal: 'viewer' };
  }
  const refused = MEMBER_REFUSED_FIELDS_BY_METHOD.get(method);
  if (
    Object.entries(requestParams).some(
      ([key, value]) =>
        value !== undefined &&
        (rule.refusesOtherFields
          ? !allowed.has(key)
          : refused?.has(key) === true)
    )
  ) {
    return { admitted: false, refusal: 'fields' };
  }
  const restricted = Object.fromEntries(
    Object.entries(requestParams).filter(([key]) => allowed.has(key))
  );
  if (method === DaemonDroidMethod.UPDATE_SESSION_SETTINGS) {
    const { tags, ...settings } = restricted;
    // Only the owner changes the model: anyone else's change would reset the
    // prompt cache for everyone. An orchestrator's model and effort stay
    // locked to everyone but its owner; an older backend that reports no
    // ownership (undefined) leaves the model open, but never unlocks an
    // orchestrator.
    // Spec mode's model and effort and the autonomy level are the owner's
    // alone; an older backend never let members set them.
    const currentTags = getSessionTags(scope.sessionId);
    const isOrchestrator =
      getMissionV2SessionTagMetadata(currentTags)?.kind ===
      MissionV2SessionKind.Orchestrator;
    if (settings.missionMachines !== undefined) {
      // The handler forwards a machine edit with the settings beside it and
      // without tags, so an edit must come alone to keep those checks.
      const {
        sessionId: _sessionId,
        author: _author,
        missionMachines: _missionMachines,
        ...others
      } = restricted;
      // Viewers only see the machines, and a member with no reported role
      // counts as one.
      return isOrchestrator &&
        isSessionEditorRole(scope.role) &&
        Object.values(others).every((value) => value === undefined)
        ? { admitted: true, params: restricted }
        : { admitted: false, refusal: 'fields' };
    }
    if (
      (isOrchestrator
        ? scope.isOwner !== true &&
          (settings.modelId !== undefined ||
            settings.reasoningEffort !== undefined)
        : scope.isOwner === false && settings.modelId !== undefined) ||
      (scope.isOwner !== true &&
        (settings.specModeModelId !== undefined ||
          settings.specModeReasoningEffort !== undefined ||
          settings.autonomyLevel !== undefined))
    ) {
      return { admitted: false, refusal: 'fields' };
    }
    if (tags === undefined) {
      // A non-record is left for the handler's schema validation to refuse.
      if (!isRecord(settings.tagPatch))
        return { admitted: true, params: settings };
      if (!isMemberSessionSettingsPatch(currentTags, settings.tagPatch)) {
        return { admitted: false, refusal: 'fields' };
      }
      return {
        admitted: true,
        params:
          scope.isOwner === false
            ? {
                ...settings,
                tagPatch: withoutMissionAgentModel(settings.tagPatch),
              }
            : settings,
      };
    }
    if (settings.tagPatch !== undefined) {
      return { admitted: false, refusal: 'fields' };
    }
    // A non-array is left for the handler's schema validation to refuse.
    if (!Array.isArray(tags)) return { admitted: true, params: restricted };
    const derivedPatch = getMemberSessionSettingsPatchFromTags(
      currentTags,
      tags
    );
    // A whole list echoes the agent model, so a non-owner's is dropped rather
    // than refusing the edits around it.
    const tagPatch =
      derivedPatch && scope.isOwner === false
        ? withoutMissionAgentModel(derivedPatch)
        : derivedPatch;
    return {
      admitted: true,
      params: tagPatch ? { ...settings, tagPatch } : settings,
    };
  }
  if (method === DaemonDroidMethod.RESOLVE_PULL_REQUEST_STATUSES) {
    return {
      admitted: true,
      params: {
        ...restricted,
        lookups: withoutSubjectCwds(restricted.lookups),
      },
    };
  }
  if (method === DaemonDroidMethod.INITIALIZE_SESSION) {
    return {
      admitted: true,
      params: withSharedSessionInitializeDefaults(
        restricted,
        Reflect.get(requestParams, 'tags'),
        scope
      ),
    };
  }
  if (
    isViewer &&
    (method === DaemonDroidMethod.LOAD_SESSION ||
      method === DaemonDroidMethod.LOAD_SESSION_PAGE)
  ) {
    const {
      sessionOriginHint: _sessionOriginHint,
      clientCapabilities: _clientCapabilities,
      ...loadParams
    } = restricted;
    return { admitted: true, params: loadParams };
  }
  if (isViewer && method === DaemonDroidMethod.LIST_SKILLS) {
    // A skill's prompt and resources come from the account's user and
    // organization skills as well as the session's folder, and the worker
    // includes them unless told otherwise.
    return { admitted: true, params: { ...restricted, includeContent: false } };
  }
  return { admitted: true, params: restricted };
}

/**
 * Whether a daemon-wide broadcast may reach a connection. Member connections
 * receive only messages about their own session or their side chats;
 * anything that names another session, or no session at all (cron, worktree,
 * relay state), is withheld.
 */
export function isBroadcastVisibleToConnection(
  user: DaemonUser,
  message: DaemonBroadcastMessage,
  getSessionTags: (sessionId: string) => SessionTag[] | undefined
): boolean {
  if (!getSharedSessionScope(user)) return true;
  const params: unknown = 'params' in message ? message.params : undefined;
  const sessionId: unknown =
    typeof params === 'object' && params !== null
      ? Reflect.get(params, 'sessionId')
      : undefined;
  return (
    typeof sessionId === 'string' &&
    isSessionVisibleToConnection(user, sessionId, getSessionTags(sessionId))
  );
}
