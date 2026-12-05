import { SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE } from '@factory/common/session';
import { SessionPlatform } from '@factory/droid-sdk-core/protocol/session';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { OWNER_TYPED_USER_MESSAGE_SOURCES } from './constants';

import type {
  OwnerMessageFields,
  ProfileInstructionsMessage,
  SharedSessionAccessFields,
  SurfaceSyncSessionFields,
} from './types';
import type { SurfaceSyncStatus } from '@factory/common/api/sessions';
import type {
  SessionMember,
  SessionSurfaceSync,
} from '@factory/common/session';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/** A session owned by a service account that is neither archived nor purged. */
export function isLiveServiceSession(
  session: SharedSessionAccessFields | undefined
): boolean {
  return (
    session?.ownerPrincipalKind === 'service' &&
    !session.archivedAt &&
    !session.purgedAt
  );
}

/** A shared session owned by a service account that is neither archived nor purged. */
export function isLiveServiceSharedSession(
  session: SharedSessionAccessFields | undefined
): boolean {
  return session?.shared?.enabled === true && isLiveServiceSession(session);
}

/**
 * Whether the stored fields admit an org member through the session's link.
 * The backend additionally rechecks the live surface visibility, which a
 * client cannot.
 */
export function isLinkJoinableSession(
  session: SharedSessionAccessFields | undefined
): boolean {
  return (
    isLiveServiceSharedSession(session) &&
    !!session?.owner &&
    !!session.computerId &&
    session.shared?.surfaceVisibility === 'public'
  );
}

/**
 * Whether the role reported for a member holds them to reading the session:
 * any role but the two that change a session or reach its computer, so a
 * role this reader does not know is held to a viewer's. A member reported
 * without a role is not held to reading. Only a peer that predates member
 * roles reports a member without one, and it stores no viewers, so that
 * member acts as every member did before roles.
 */
export function isReadOnlySessionRole(
  role: SessionMember['role'] | undefined
): role is Exclude<SessionMember['role'], 'creator' | 'collaborator'> {
  return role !== undefined && role !== 'creator' && role !== 'collaborator';
}

/**
 * Whether the role reported for a member lets them change the session: only
 * a creator or collaborator. Unlike {@link isReadOnlySessionRole}, a member
 * reported without a role is refused, for edits no member could make before
 * roles.
 */
export function isSessionEditorRole(
  role: SessionMember['role'] | undefined
): boolean {
  return role === 'creator' || role === 'collaborator';
}

/**
 * The surface a delegation came from, read from its
 * `remoteDelegationLifecycle` tag. Unlike `shared.surface`, this is set
 * for a delegation the triggering user owns, such as a Slack DM.
 */
export function getRemoteDelegationSurface(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): SessionPlatform | undefined {
  const surface = tags?.find(
    (tag) => tag.name === SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE
  )?.metadata?.surface;
  return Object.values(SessionPlatform).find(
    (platform) => platform === surface
  );
}

/**
 * The surface a session looks linked to from fields every client reads: its
 * share stamp, else its lifecycle tag. Clients do not receive the stored
 * `surfaceSync` link, so this only decides whether to ask for it.
 */
export function getSessionSurfaceHint({
  sharedSurface,
  tags,
}: {
  sharedSurface: SessionPlatform | null | undefined;
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined;
}): SessionPlatform | undefined {
  return sharedSurface ?? getRemoteDelegationSurface(tags);
}

/** Surfaces whose conversations a session can mirror. */
const SURFACE_SYNC_PLATFORMS: ReadonlySet<SessionPlatform> = new Set([
  SessionPlatform.Slack,
  SessionPlatform.MicrosoftTeams,
  SessionPlatform.GoogleChat,
  SessionPlatform.Linear,
]);

/**
 * The session's stored surface link. Records written before `surfaceSync`
 * existed carry it only in their share stamp.
 */
function resolveSessionSurfaceSync(
  session: SurfaceSyncSessionFields | undefined
): SessionSurfaceSync | undefined {
  if (session?.surfaceSync) return session.surfaceSync;
  const shared = session?.shared;
  if (!shared) return undefined;
  return {
    sync: shared.sync,
    ...(shared.surface ? { surface: shared.surface } : {}),
  };
}

/**
 * Where the session is linked outside the app and whether the two mirror
 * each other, for every surface. A delegated session with no stored link is
 * linked to the surface it came from, with sync on, so conversations
 * delegated before the setting existed sync too.
 */
export function getSessionSurfaceSyncStatus(
  session: SurfaceSyncSessionFields | undefined
): SurfaceSyncStatus {
  const stored = resolveSessionSurfaceSync(session);
  const surface = stored
    ? stored.surface
    : getRemoteDelegationSurface(session?.tags);
  if (!surface || !SURFACE_SYNC_PLATFORMS.has(surface)) {
    return { surface: null, destination: null, enabled: false };
  }
  return {
    surface,
    destination: stored?.destination ?? null,
    enabled: stored ? stored.sync === 'on' : true,
  };
}

/** Whether the session mirrors its conversation on `surface`. */
export function isSessionSurfaceSyncOn(
  session: SurfaceSyncSessionFields | undefined,
  surface: SessionPlatform
): boolean {
  const status = getSessionSurfaceSyncStatus(session);
  return status.enabled && status.surface === surface;
}

function hasOwnerContent(content: unknown): boolean {
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  let hasWords = false;
  const blocks: unknown[] = content;
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const type = 'type' in block ? block.type : undefined;
    const text = 'text' in block ? block.text : undefined;
    if (type === MessageContentBlockType.ToolResult) return false;
    if (
      (type === MessageContentBlockType.Text &&
        typeof text === 'string' &&
        text.trim()) ||
      type === MessageContentBlockType.Image ||
      type === MessageContentBlockType.Document
    ) {
      hasWords = true;
    }
  }
  return hasWords;
}

/**
 * Whether the session's owner wrote this user message, so it names no
 * author. Only messages typed through the owner's own connection count: a
 * relayed chat message without an author may be someone else's, and
 * anything a mission peer, hook, automation or tool produced is excluded.
 * Moving the session to a service account stamps the former owner as author
 * on these, so their words stay theirs. Live and locally persisted messages
 * both qualify, and malformed content never does.
 */
export function isUnattributedOwnerMessage(
  message: OwnerMessageFields
): boolean {
  return (
    message.role === MessageRole.User &&
    !message.author &&
    !message.sender &&
    !message.hookEventName &&
    !message.hiddenFromUserViews &&
    message.isUserVisible !== false &&
    (!message.visibility || message.visibility === MessageVisibility.Both) &&
    (!message.userMessageSource ||
      OWNER_TYPED_USER_MESSAGE_SOURCES.has(message.userMessageSource)) &&
    hasOwnerContent(message.content)
  );
}

/**
 * The organization's delegation instructions and the creator's attribution
 * for a shared session, then `extraParts`, in the block backend delegations
 * send, which session views hide. Undefined when there is nothing to say.
 */
export function formatRemoteDelegationInstructions(
  {
    customInstructions,
    attributionInstructions,
  }: { customInstructions?: string; attributionInstructions?: string },
  extraParts: string[] = []
): string | undefined {
  const parts = [
    ...(customInstructions?.trim()
      ? [
          `Your organization configured these instructions for every remote delegation session:\n${customInstructions}`,
        ]
      : []),
    ...(attributionInstructions?.trim() ? [attributionInstructions] : []),
    ...extraParts,
  ];
  if (parts.length === 0) return undefined;
  return `<remote-delegation-instructions>\n${parts.join('\n\n')}\n</remote-delegation-instructions>`;
}

const PROFILE_INSTRUCTIONS_MESSAGE_ID_PREFIX = 'profile-instructions:';

/**
 * The row that gives a workstream session the custom instructions of the
 * agent profile its workstream runs as, in the block a shared session on
 * the profile reads them in. It is hidden and starts no turn, so its
 * starter stores it before any message can start one. The id is fixed per
 * session and a daemon keeps one row per id, so a starter that sends it
 * again after a failure leaves one copy. Undefined when the profile sets no
 * instructions.
 */
export function buildProfileInstructionsMessage(
  sessionId: string,
  customInstructions: string | undefined
): ProfileInstructionsMessage | undefined {
  const text = formatRemoteDelegationInstructions({ customInstructions });
  if (!text) return undefined;
  return {
    messageId: `${PROFILE_INSTRUCTIONS_MESSAGE_ID_PREFIX}${sessionId}`,
    role: MessageRole.User,
    visibility: MessageVisibility.LLMOnly,
    skipAgentLoop: true,
    text,
  };
}

/**
 * Where a workstream's orchestrator reads the custom instructions of the
 * agent profile the workstream runs as, for each agent it starts.
 */
export function buildWorkstreamInstructionsPath(
  orchestratorSessionId: string
): string {
  return `/api/sessions/${encodeURIComponent(orchestratorSessionId)}/workstream-instructions`;
}
