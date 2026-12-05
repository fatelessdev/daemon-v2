import { isDeepStrictEqual } from 'node:util';

import {
  PullRequestState,
  type PullRequestFieldGroup,
  PullRequestMetadataEntry,
} from '@factory/common/api/pull-requests';
import { logWarn } from '@factory/logging';
import { getActedOnPullRequestState } from '@factory/utils/sessionArtifacts';

import { fetchAuthenticatedBackend } from '@/api/fetchBackend';
import { batchGetPullRequests } from '@/api/pullRequests';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  EMPTY_PULL_REQUEST_STATUS,
  PULL_REQUEST_STATUS_FIELDS,
  PULL_REQUEST_STATUS_FRESH_MS,
  PULL_REQUEST_STATUS_NEW_URL_CHECK_MS,
  PULL_REQUEST_STATUS_POLL_INTERVAL_MS,
} from '@/services/droids-view/constants';
import { scopedToOwner } from '@/services/droids-view/droidState';
import type { PullRequestStatus } from '@/services/droids-view/types';
import { createChangeSignal } from '@/utils/changeSignal';

import type { ActedOnPullRequest } from '@factory/utils/sessionArtifacts';

/** A pull request a holder shows, and what its sessions last did to it. */
type HeldPullRequest = Pick<ActedOnPullRequest, 'url' | 'lastAction'>;

/**
 * Folds one read of `urls` into what is known of them. One the provider now
 * refuses loses what an earlier read said; one it failed on this time keeps
 * it. A batch that failed leaves its URLs unread and the read failed; only a
 * read of every URL (`full`) says reads work again. A read that changes
 * nothing returns `previous`, so polls that find what is known redraw
 * nothing.
 */
function withPullRequestsRead(
  previous: PullRequestStatus,
  { urls, full }: { urls: readonly string[]; full: boolean },
  read: {
    pullRequests: readonly PullRequestMetadataEntry[];
    unavailableUrls: readonly string[];
    unreadUrls: readonly string[];
  }
): PullRequestStatus {
  const metadataByUrl = new Map(previous.metadataByUrl);
  for (const url of read.unavailableUrls) metadataByUrl.delete(url);
  for (const entry of read.pullRequests) metadataByUrl.set(entry.url, entry);
  const unread = new Set(read.unreadUrls);
  const next: PullRequestStatus = {
    metadataByUrl,
    readUrls: new Set([
      ...previous.readUrls,
      ...urls.filter((url) => !unread.has(url)),
    ]),
    failed: unread.size > 0 || (!full && previous.failed),
  };
  return isDeepStrictEqual(next, previous) ? previous : next;
}

/**
 * What the provider says of one list's open pull requests, kept while the
 * TUI runs so the list shows it again at once when it reopens. Reads
 * while something holds it: right away unless a read of them all is recent,
 * then every minute, and a request it has not asked about yet as soon as it
 * shows up. One no read reached is read unless a session merged or closed
 * it, or once anyway for a holder that reads settled ones; one a read found
 * open or closed is read until a read finds it merged,
 * whatever the sessions did, since anyone may reopen a closed one without a
 * session recording it.
 */
export class PullRequestStatusStore {
  private status = EMPTY_PULL_REQUEST_STATUS;

  private readonly changes = createChangeSignal('PullRequestStatusStore');

  /**
   * Each holder's pull requests, the groups it reads besides the default
   * ones, and whether it reads ones its sessions merged or closed.
   */
  private readonly holders = new Map<
    () => readonly HeldPullRequest[],
    { fields: readonly PullRequestFieldGroup[]; readSettled: boolean }
  >();

  private timer: ReturnType<typeof setInterval> | null = null;

  private reading = false;

  private disposed = false;

  /** When every held URL was last read; 0 before the first such read. */
  private lastReadAt = 0;

  /**
   * Asked about, whether or not the read worked, so a failing read waits
   * for the next poll instead of retrying on every check.
   */
  private readonly asked = new Set<string>();

  readonly subscribe = this.changes.subscribe;

  readonly getSnapshot = (): PullRequestStatus => this.status;

  /**
   * Reads `getPullRequests()` until the returned release runs, with `fields`
   * as well as the default groups. A group no holder read yet makes the next
   * read a full one, so what is known gains it at once. With `readSettled`,
   * one its sessions merged or closed is read too, until a read reaches it.
   */
  hold(
    getPullRequests: () => readonly HeldPullRequest[],
    fields: readonly PullRequestFieldGroup[] = [],
    { readSettled = false }: { readSettled?: boolean } = {}
  ): () => void {
    const read = this.getFields();
    if (fields.some((field) => !read.includes(field))) this.lastReadAt = 0;
    this.holders.set(getPullRequests, { fields, readSettled });
    this.check(PULL_REQUEST_STATUS_FRESH_MS);
    this.timer ??= setInterval(
      () => this.check(PULL_REQUEST_STATUS_POLL_INTERVAL_MS),
      PULL_REQUEST_STATUS_NEW_URL_CHECK_MS
    );
    return () => {
      this.holders.delete(getPullRequests);
      if (this.holders.size === 0) this.stop();
    };
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.holders.clear();
    this.changes.clear();
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Reads every held URL once the last such read is `maxAgeMs` old, else only new ones. */
  private check(maxAgeMs: number): void {
    if (this.reading) return;
    const urls = this.getUrlsToRead();
    const due =
      Date.now() - this.lastReadAt >= maxAgeMs
        ? urls
        : urls.filter((url) => !this.asked.has(url));
    if (due.length === 0) return;
    const full = due.length === urls.length;
    if (full) this.lastReadAt = Date.now();
    void this.read(due, full);
  }

  /** The groups a read asks for: the default ones and every holder's. */
  private getFields(): PullRequestFieldGroup[] {
    return [
      ...new Set([
        ...PULL_REQUEST_STATUS_FIELDS,
        ...[...this.holders.values()].flatMap(({ fields }) => fields),
      ]),
    ];
  }

  /** The held URLs a read is due, as the class describes. */
  private getUrlsToRead(): string[] {
    const urls = new Set<string>();
    for (const [getPullRequests, { readSettled }] of this.holders) {
      for (const { url, lastAction } of getPullRequests()) {
        const state = this.status.metadataByUrl.get(url)?.state;
        const due =
          state === undefined
            ? getActedOnPullRequestState({ lastAction, state }) ===
                PullRequestState.Open ||
              (readSettled && !this.status.readUrls.has(url))
            : state !== PullRequestState.Merged;
        if (due) urls.add(url);
      }
    }
    return [...urls];
  }

  private async read(urls: readonly string[], full: boolean): Promise<void> {
    this.reading = true;
    for (const url of urls) this.asked.add(url);
    try {
      const result = await batchGetPullRequests({
        fetch: fetchAuthenticatedBackend,
        urls,
        fields: this.getFields(),
      });
      if (!this.disposed) {
        this.publish(withPullRequestsRead(this.status, { urls, full }, result));
      }
    } catch (error) {
      logWarn('Could not read pull request status', { cause: error });
      if (!this.disposed && !this.status.failed) {
        this.publish({ ...this.status, failed: true });
      }
    } finally {
      this.reading = false;
    }
  }

  private publish(status: PullRequestStatus): void {
    if (status === this.status) return;
    this.status = status;
    this.changes.notify();
  }
}

/** One status store per cache key, created as each is first asked for. */
function createPullRequestStatusStores() {
  const stores = new Map<string, PullRequestStatusStore>();
  return {
    get(cacheKey: string): PullRequestStatusStore {
      let store = stores.get(cacheKey);
      if (!store) {
        store = new PullRequestStatusStore();
        stores.set(cacheKey, store);
      }
      return store;
    },
    dispose(): void {
      for (const store of stores.values()) store.dispose();
      stores.clear();
    },
  };
}

/** The daemon adapter's status stores, so another sign-in starts afresh. */
const getAdapterStatusStores = scopedToOwner(
  () => getTuiDaemonAdapter(),
  createPullRequestStatusStores
);

/** The status store for one list of pull requests, as `cacheKey` names it. */
export function getPullRequestStatusStore(
  cacheKey: string
): PullRequestStatusStore {
  return getAdapterStatusStores().get(cacheKey);
}
