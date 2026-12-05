import {
  DaemonReportSessionPresenceNotificationSchema,
  SessionPresenceActivity,
} from '@factory/droid-sdk-core/protocol/daemon';

import {
  getConnectionPerson,
  getSharedSessionScope,
  isSharedSessionViewer,
} from '../auth/shared-session';

import type { DroidRegistry } from '../../droid/droid-registry';
import type { IAuthedDaemonConnection } from '../types';
import type { JsonRpcBaseNotification } from '@factory/droid-sdk-core/protocol/shared';

/**
 * Shortest gap between two reports of one activity by one person in one
 * session that the daemon fans out. Clients report typing at most once a
 * second and viewing every 5 seconds; viewing allows a second of timer
 * jitter, and anything faster (another tab, a misbehaving SDK client) is
 * dropped rather than relayed to every other listener.
 */
const SESSION_PRESENCE_MIN_INTERVAL_MS: Readonly<
  Record<SessionPresenceActivity, number>
> = {
  [SessionPresenceActivity.Typing]: 1_000,
  [SessionPresenceActivity.Viewing]: 4_000,
};

const LONGEST_INTERVAL_MS = Math.max(
  ...Object.values(SESSION_PRESENCE_MIN_INTERVAL_MS)
);

/** Entries kept before stale ones are swept on the next report. */
const RATE_LIMIT_SWEEP_THRESHOLD = 512;

/**
 * Allows one presence report per person, session, and activity per
 * {@link SESSION_PRESENCE_MIN_INTERVAL_MS}. Keyed by the authenticated person,
 * not the connection, so opening more connections does not raise the rate.
 */
export class SessionPresenceRateLimiter {
  private readonly lastAllowedAt = new Map<string, number>();

  private readonly now: () => number;

  private lastSweepAt = Number.NEGATIVE_INFINITY;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  tryAcquire({
    sessionId,
    userId,
    activity,
  }: {
    sessionId: string;
    userId: string;
    activity: SessionPresenceActivity;
  }): boolean {
    const now = this.now();
    const key = JSON.stringify([sessionId, userId, activity]);
    const last = this.lastAllowedAt.get(key);
    if (
      last !== undefined &&
      now - last < SESSION_PRESENCE_MIN_INTERVAL_MS[activity]
    ) {
      return false;
    }
    this.lastAllowedAt.set(key, now);
    // Entries stay until they expire, so a map above the threshold can stay
    // there; sweeping at most once per window keeps each report O(1).
    if (
      this.lastAllowedAt.size > RATE_LIMIT_SWEEP_THRESHOLD &&
      now - this.lastSweepAt >= LONGEST_INTERVAL_MS
    ) {
      this.sweep(now);
    }
    return true;
  }

  private sweep(now: number): void {
    this.lastSweepAt = now;
    for (const [key, at] of this.lastAllowedAt) {
      if (now - at >= LONGEST_INTERVAL_MS) this.lastAllowedAt.delete(key);
    }
  }
}

/**
 * Relays a client's typing or viewing report to the session's other
 * listeners. Dropped without an answer, as notifications are, unless the
 * sender has listened to the session since it connected (so it passed that
 * session's access checks when it loaded it, even if the session's worker has
 * since been reaped for inactivity), a member connection names its own session, the
 * connection represents a person, and that person is under the rate limit.
 * A viewer's connection reports viewing only.
 */
export function relaySessionPresenceReport({
  connection,
  notification,
  registry,
  rateLimiter,
}: {
  connection: IAuthedDaemonConnection;
  notification: JsonRpcBaseNotification;
  registry: Pick<
    DroidRegistry,
    'getPresenceListenersForSession' | 'broadcastSessionPresence'
  >;
  rateLimiter: SessionPresenceRateLimiter;
}): void {
  const parsed =
    DaemonReportSessionPresenceNotificationSchema.safeParse(notification);
  if (!parsed.success) return;
  const { sessionId, activity } = parsed.data.params;
  if (activity === undefined) return;
  const sharedSession = getSharedSessionScope(connection.user);
  if (sharedSession && sharedSession.sessionId !== sessionId) return;
  // A viewer cannot send, so it is never shown typing.
  if (
    activity === SessionPresenceActivity.Typing &&
    sharedSession &&
    isSharedSessionViewer(sharedSession)
  ) {
    return;
  }
  if (
    !registry.getPresenceListenersForSession(sessionId).includes(connection)
  ) {
    return;
  }
  const user = getConnectionPerson(connection, sessionId);
  if (!user) return;
  if (!rateLimiter.tryAcquire({ sessionId, userId: user.userId, activity })) {
    return;
  }
  registry.broadcastSessionPresence({ sessionId, activity, user }, connection);
}
