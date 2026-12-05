import { BackendRoute } from '@factory/common/api/backend';
import { SESSION_MENTION_EXCERPT_MAX_LENGTH } from '@factory/common/api/sessions';
import {
  buildAgentMentionRoster,
  formatMention,
  formatMessageAuthorName,
  MAX_AGENT_MESSAGE_MENTIONS,
  MessageRole,
  type AgentMentionRoster,
  type FactoryDroidMessage,
  type MessageAuthor,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn } from '@factory/logging';
import { isFetchError } from '@factory/logging/errors';
import {
  AuthStatusState,
  getAuthedUser,
  getAuthStatus,
} from '@factory/runtime/auth';
import { getReplyPlainText, readMentionLinkMembers } from '@factory/utils/text';

import { BackendClient } from '@/api/BackendClient';
import { getAuthHeadersOrThrow } from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import type { CloudSyncConsent } from '@/services/cloud-sync/types';
import { SESSION_MEMBERS_NOTE_SENTINEL } from '@/services/constants';
import {
  canonicalizeAnnouncedSet,
  isReminderWithSentinel,
  lastReminderTextMatching,
  wrapInSystemReminder,
} from '@/utils/systemReminderUtils';

import type { NotifySessionAgentMentionsRequest } from '@factory/common/api/sessions';

/** A person in a session, by id, and their name when one is known. */
type SessionPerson = Pick<MessageAuthor, 'userId' | 'name'>;

function addPerson(
  people: Map<string, SessionPerson>,
  person: SessionPerson | undefined
): void {
  if (!person?.userId) return;
  const name =
    formatMessageAuthorName(person) ?? people.get(person.userId)?.name;
  people.set(person.userId, { userId: person.userId, name });
}

/**
 * Whether a member of the session its owner shared wrote `message`. An
 * act-as operator and a writer relayed from Slack, Linear and the like carry
 * an author too, but are not members. Mission peers are sessions, not people.
 */
function isWrittenByMember(message: FactoryDroidMessage): boolean {
  return (
    message.role === MessageRole.User &&
    !message.sender &&
    message.author?.sharedSessionMember === true
  );
}

/**
 * The session's people the transcript shows, by id: `owner` when known and
 * each member who wrote a message, whose author the daemon set from their
 * login. The ids a user message mentions come from its sender unchecked, so
 * they add nobody. A later name for the same id wins, so a renamed profile
 * reads as renamed; a person shown without a name is still one of them.
 */
export function collectTranscriptMembers({
  history,
  owner,
}: {
  history: readonly FactoryDroidMessage[];
  owner?: SessionPerson;
}): SessionPerson[] {
  const people = new Map<string, SessionPerson>();
  addPerson(people, owner);
  for (const message of history) {
    if (isWrittenByMember(message)) addPerson(people, message.author);
  }
  return [...people.values()];
}

/**
 * The person this daemon runs as, by the name their login carries, or their
 * email without one, as the shared-session composer labels a member. A
 * service account is not a person, and an API key names nobody, so both give
 * none.
 */
async function resolveOwner(): Promise<SessionPerson | undefined> {
  const config = getRuntimeAuthConfig();
  const user = await getAuthedUser(config);
  if (!user || user.principalKind !== 'human') return undefined;
  const status = await getAuthStatus(config);
  const account =
    status.state === AuthStatusState.Authenticated
      ? status.accounts.find(({ active }) => active)
      : undefined;
  return {
    userId: user.userId,
    name: account?.name ?? account?.email ?? user.email,
  };
}

/**
 * Reads who Droid may mention after reading a history: its people with a
 * name and an id a mention can name (`buildAgentMentionRoster`), or
 * undefined when it shows fewer than two people or none of them can be
 * mentioned. The login is read once a member wrote in the transcript, since
 * the owner's own messages carry no author and only the login tells whether
 * that member is the owner, and at most once per reader.
 */
export function createAgentMentionRosterReader(): (
  history: readonly FactoryDroidMessage[]
) => Promise<AgentMentionRoster | undefined> {
  let ownerRead: Promise<SessionPerson | undefined> | undefined;
  return async (history) => {
    if (!history.some(isWrittenByMember)) return undefined;
    ownerRead ??= resolveOwner().catch((error: unknown) => {
      logWarn('[Mentions] Could not read the session owner', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return undefined;
    });
    const people = collectTranscriptMembers({
      history,
      owner: await ownerRead,
    });
    if (people.length < 2) return undefined;
    const roster = buildAgentMentionRoster(people);
    return roster.members.length > 0 ? roster : undefined;
  };
}

/**
 * The note telling Droid who it can mention and how, in the terms the
 * committer applies: each member's mention on a line of its own, exactly as
 * Droid writes it. A mention spells the member's id, so a member whose id
 * changes under the same name changes the note.
 */
export function formatSessionMembersNote(roster: AgentMentionRoster): string {
  return wrapInSystemReminder(
    [
      '',
      SESSION_MEMBERS_NOTE_SENTINEL,
      ...canonicalizeAnnouncedSet(roster.members.map(formatMention)),
      `To ask one of them to act or answer, put their mention, exactly as listed, in your reply's text; that notifies them, at most ${MAX_AGENT_MESSAGE_MENTIONS} people per reply. A mention works only in your reply's prose: in code, and in anything you write into a tool call, file, commit or message to another app, write their plain name instead, which notifies nobody. Don't mention someone you only refer to.`,
      '',
    ].join('\n')
  );
}

/** Whether a text block is a session members note. */
export function isSessionMembersNoteText(text: string): boolean {
  return isReminderWithSentinel(text, SESSION_MEMBERS_NOTE_SENTINEL);
}

/**
 * Who a request told Droid it may mention: the members its latest members
 * note lists, or undefined when it holds none. A reply may mention exactly
 * them, whoever the transcript shows now.
 */
export function readAnnouncedMentionRoster(
  request: readonly FactoryDroidMessage[]
): AgentMentionRoster | undefined {
  const note = lastReminderTextMatching(request, isSessionMembersNoteText);
  if (note === null) return undefined;
  // Line by line: a note opens with a reminder tag alone on its line, which
  // makes the whole note one HTML block to a Markdown parser.
  const roster = buildAgentMentionRoster(
    note.split('\n').flatMap(readMentionLinkMembers)
  );
  return roster.members.length > 0 ? roster : undefined;
}

/**
 * The members note owed to Droid, or null when the latest note in `history`
 * already lists this roster as it would now. `history` is what the model
 * still sees, so a note compaction summarized away is written again.
 */
export function planSessionMembersNote({
  roster,
  history,
}: {
  roster: AgentMentionRoster;
  history: readonly FactoryDroidMessage[];
}): string | null {
  const note = formatSessionMembersNote(roster);
  return lastReminderTextMatching(history, isSessionMembersNoteText) === note
    ? null
    : note;
}

interface AgentMentionNotification {
  sessionId: string;
  /** The reply as the transcript committed it, with the people it mentions. */
  message: FactoryDroidMessage & {
    mentions: NonNullable<FactoryDroidMessage['mentions']>;
  };
  /**
   * The live consent the reply's upload was queued under, absent when the
   * session's contents do not sync. The notification quotes the reply only
   * while it is enabled.
   */
  cloudSyncConsent?: CloudSyncConsent;
}

const AGENT_MENTION_NOTIFICATION_TIMEOUT_MS = 30_000;

async function sendAgentMentionNotification({
  sessionId,
  message,
  cloudSyncConsent,
}: AgentMentionNotification): Promise<void> {
  const { mentions } = message;
  try {
    const client = new BackendClient();
    if (!(await client.resolvePremBaseHost())) return;
    await getAuthHeadersOrThrow();
    // Consent can be withdrawn while the host and credentials resolve, so it
    // is read only once they have.
    const body: NotifySessionAgentMentionsRequest = {
      messageId: message.id,
      mentions,
      excerpt: cloudSyncConsent?.enabled
        ? getReplyPlainText(message.content).slice(
            0,
            SESSION_MENTION_EXCERPT_MAX_LENGTH
          )
        : '',
    };
    await client.request({
      route: BackendRoute.NotifyAgentMentions,
      params: { sessionId },
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        // A hung request would hold every later notification for the session.
        signal: AbortSignal.timeout(AGENT_MENTION_NOTIFICATION_TIMEOUT_MS),
      },
    });
    logInfo('[Mentions] Asked to notify members a reply mentions', {
      sessionId,
      count: mentions.length,
    });
  } catch (error) {
    // A failed response's message can carry its body.
    logWarn('[Mentions] Failed to notify members a reply mentions', {
      sessionId,
      reason: isFetchError(error) ? 'http_error' : 'request_failed',
      statusCode: isFetchError(error) ? error.response.status : undefined,
    });
  }
}

// Prem points a session's inbox item at the latest notification it received,
// so a session's notifications are sent one at a time, in the order replies
// were saved.
const pendingNotifications = new Map<string, Promise<void>>();

/**
 * Asks Prem to tell the members a stored reply mentions, through the inbox
 * item and delayed email a person's mention sends. Never rejects: a member
 * the notification misses still sees the mention in the session.
 */
export function notifyAgentMessageMentions(
  notification: AgentMentionNotification
): Promise<void> {
  const { sessionId } = notification;
  const sent = (pendingNotifications.get(sessionId) ?? Promise.resolve()).then(
    () => sendAgentMentionNotification(notification)
  );
  pendingNotifications.set(sessionId, sent);
  void sent.then(() => {
    if (pendingNotifications.get(sessionId) === sent)
      pendingNotifications.delete(sessionId);
  });
  return sent;
}
