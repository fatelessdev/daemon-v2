import { logWarnOnce } from '@factory/logging';

import { isProcessAlive } from '../../host/src/hostProcess';
import {
  DELIBERATE_BUSY_TIMEOUT_MS,
  REFRESH_LEASE_KEY,
  REFRESH_LEASE_MS,
} from './constants';
import { bestEffort } from './driver';

import type { RefreshLease, SqlRow, SqliteDriver } from './types';

/**
 * The refresh lease: one refresh at a time per index file.
 *
 * Held in the database itself, as a `meta` row, rather than through the
 * repository's file lock (`acquireFileLock` in `@factory/runtime/file-lock`), for
 * reasons that follow from what is being locked. The lease travels with the
 * file: when the file is quarantined the lease goes with it and the fresh
 * file starts unclaimed, where a lock file beside the database would outlive
 * the database it was about. It is claimed under the same immediate
 * transaction the refresh's writes use, so the claim and the first write
 * cannot interleave with a peer's. And it adds nothing to the cache directory
 * that the quarantine and retirement code would have to know about. What the
 * file lock does better — reclaiming a lock whose holder is gone without
 * waiting for an expiry — is borrowed: the value carries the holder's pid,
 * and a lease whose holder no longer runs is claimable at once.
 *
 * The value is `<until ms>:<pid>`. Release and renewal match on the full
 * value, so a lease another process took over after this one expired is
 * never released or extended by this one.
 */

function leaseValue(untilMs: number): string {
  return `${untilMs}:${process.pid}`;
}

/**
 * Whether a stored lease still holds: not yet expired, and held by a process
 * that still runs. A value without a pid (a lease written by a build that did
 * not record one) is judged on its expiry alone.
 */
function isHeld(stored: string, nowMs: number): boolean {
  const [untilText, pidText] = stored.split(':');
  const untilMs = Number(untilText);
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return false;
  const pid = Number(pidText);
  if (!Number.isFinite(pid) || pid <= 0) return true;
  return pid === process.pid || isProcessAlive(pid);
}

/**
 * Claim the lease, or learn that another running process holds it.
 *
 * Read and write under one immediate transaction: two refreshes starting
 * together must not both read "free" and both proceed, which is exactly what
 * a deferred transaction lets them do.
 */
export function claimRefreshLease(
  driver: SqliteDriver,
  nowMs: number
): RefreshLease | undefined {
  return driver.withBusyTimeout(DELIBERATE_BUSY_TIMEOUT_MS, () =>
    driver.transaction(
      () => {
        const row = driver.get('SELECT value FROM meta WHERE key = ?', [
          REFRESH_LEASE_KEY,
        ]);
        if (row !== undefined && isHeld(String(row.value), nowMs)) {
          return undefined;
        }
        const value = leaseValue(nowMs + REFRESH_LEASE_MS);
        driver.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
          REFRESH_LEASE_KEY,
          value,
        ]);
        return { value, renewedAtMs: nowMs };
      },
      { immediate: true }
    )
  );
}

/**
 * Push the expiry out once half the lease has elapsed, and say whether this
 * pass still holds the lease. Called before every file a pass inspects or
 * reads, after every one it reads and before every rest, and a no-op most of
 * the time; a long pass renews a handful of times.
 *
 * The renewal matches on the value this pass wrote, so if the lease expired
 * meanwhile — one file took longer than the whole lease — and a peer claimed
 * it, the update changes no row. That is the signal to stop: continuing
 * would run two passes over one file, which is what the lease exists to
 * prevent. A renewal the database refused for another reason (a stalled
 * write) leaves the lease as it was and the pass running; the lease may then
 * expire, and the next renewal is what notices.
 */
export function renewRefreshLease(
  driver: SqliteDriver,
  lease: RefreshLease,
  nowMs: number
): boolean {
  if (nowMs - lease.renewedAtMs < REFRESH_LEASE_MS / 2) return true;
  const value = leaseValue(nowMs + REFRESH_LEASE_MS);
  let renewedRow: SqlRow | undefined;
  const wrote = bestEffort(
    'session-index-lease-renew-failed',
    'Could not renew the session index refresh lease',
    () => {
      renewedRow = driver.withBusyTimeout(DELIBERATE_BUSY_TIMEOUT_MS, () =>
        driver.get(
          'UPDATE meta SET value = ? WHERE key = ? AND value = ? RETURNING value',
          [value, REFRESH_LEASE_KEY, lease.value]
        )
      );
    }
  );
  if (!wrote) return true;
  if (renewedRow === undefined) {
    logWarnOnce(
      'session-index-lease-lost',
      'Stopped a session index refresh whose lease a peer has taken over',
      { source: 'session-index', state: 'lease-lost' }
    );
    return false;
  }
  lease.value = value;
  lease.renewedAtMs = nowMs;
  return true;
}

/**
 * A lease this process holds is reclaimed by the next refresh the moment this
 * process is gone, so a failed release costs nothing but a log line.
 */
export function releaseRefreshLease(
  driver: SqliteDriver,
  lease: RefreshLease
): void {
  bestEffort(
    'session-index-lease-release-failed',
    'Could not release the session index refresh lease',
    () => {
      driver.withBusyTimeout(DELIBERATE_BUSY_TIMEOUT_MS, () => {
        driver.run('DELETE FROM meta WHERE key = ? AND value = ?', [
          REFRESH_LEASE_KEY,
          lease.value,
        ]);
      });
    }
  );
}
