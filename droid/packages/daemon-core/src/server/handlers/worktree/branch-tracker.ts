import { logWarn } from '@factory/logging';
import {
  normalizeWorktreePath,
  readCheckoutHead,
  readWorktreeHeadBranch,
  resolveCheckoutRoot,
  watchWorktreeHead,
} from '@factory/runtime/git';

import type { TrackedCheckout, WorktreeBranchTrackerDeps } from './types';
import type { CheckoutHead } from '@factory/runtime/git';

/** Bounds for sidebar observation leases and the HEAD watchers behind them. */
const OBSERVATION = {
  maxSubscribers: 100,
  maxWatchers: 200,
  /** Clients renew well within this; it only recovers from lost disconnects. */
  leaseMs: 90_000,
  sweepIntervalMs: 15_000,
  /** Coalesces the lock-file and rename events of one `git checkout`. */
  headChangeDebounceMs: 150,
} as const;

interface ObservationLease {
  paths: Set<string>;
  expiresAt: number;
  includePullRequest: boolean;
  isOpen?: () => boolean;
}

interface HeadWatcher {
  close?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * The branch of every persistent worktree checkout clients have been told
 * about, and the one place that reports a change to it.
 *
 * A branch belongs to a checkout rather than to a session: the sessions in a
 * checkout all share it, and persisted session metadata only records the branch
 * the worktree was created with. So the branch is read from `HEAD` whenever a
 * client asks for a session list ({@link resolve}), re-read when a checkout RPC
 * has just moved it ({@link refresh}), and taken as given from the daemon's own
 * rename of a session's derived branch ({@link report}).
 *
 * Sidebar subscribers lease observations of visible checkouts, including
 * ordinary repositories. External switches are debounced and broadcast through
 * the same path as checkout RPCs. Listings remain a reconciliation fallback.
 *
 * The cache is what clients were last told, which is why a `HEAD` read only
 * reports a checkout it has seen before: for a new one there is no stale value
 * to correct, and the list call it feeds carries the branch itself.
 */
export class WorktreeBranchTracker {
  /** Keyed by {@link normalizeWorktreePath}, so `/Users` vs `/users` is one entry. */
  private readonly checkouts = new Map<string, TrackedCheckout>();

  private readonly deps: WorktreeBranchTrackerDeps;

  private readonly subscriptions = new Map<string, ObservationLease>();

  private readonly watchers = new Map<string, HeadWatcher>();

  private leaseTimer?: ReturnType<typeof setInterval>;

  constructor(deps: WorktreeBranchTrackerDeps) {
    this.deps = deps;
  }

  /** Replace one client's demand. Leases recover from lost disconnects. */
  async observe(
    subscriber: string,
    checkoutPaths: string[],
    options: { includePullRequest?: boolean; isOpen?: () => boolean } = {}
  ): Promise<void> {
    this.pruneObservations();
    if (checkoutPaths.length === 0) {
      this.subscriptions.delete(subscriber);
    } else {
      if (
        !this.subscriptions.has(subscriber) &&
        this.subscriptions.size >= OBSERVATION.maxSubscribers
      )
        return;
      this.subscriptions.set(subscriber, {
        paths: new Set(checkoutPaths.map(normalizeWorktreePath)),
        expiresAt: Date.now() + OBSERVATION.leaseMs,
        includePullRequest: options.includePullRequest ?? false,
        isOpen: options.isOpen,
      });
    }
    this.pruneObservations();
    for (const checkoutPath of checkoutPaths) {
      const key = normalizeWorktreePath(checkoutPath);
      // A newer request can release or replace demand during asynchronous setup.
      if (![...this.subscriptions.values()].some(({ paths }) => paths.has(key)))
        continue;
      if (
        this.watchers.has(key) ||
        this.watchers.size >= OBSERVATION.maxWatchers
      )
        continue;
      const entry: HeadWatcher = {};
      this.watchers.set(key, entry);
      const close = await watchWorktreeHead(
        checkoutPath,
        () => {
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = setTimeout(() => {
            entry.timer = undefined;
            void this.refreshObserved(checkoutPath);
          }, OBSERVATION.headChangeDebounceMs);
          entry.timer.unref();
        },
        () => {
          // Lets the next observe() replace a watcher the OS closed on error.
          if (this.watchers.get(key) === entry) this.watchers.delete(key);
        }
      );
      if (this.watchers.get(key) !== entry) close?.();
      else if (close) entry.close = close;
      else this.watchers.delete(key);
    }
    if (this.subscriptions.size > 0 && !this.leaseTimer) {
      this.leaseTimer = setInterval(
        () => this.pruneObservations(),
        OBSERVATION.sweepIntervalMs
      );
      this.leaseTimer.unref();
    }
  }

  /** PR jobs share the same cross-window leases as watchers, including expiry. */
  hasPullRequestDemand(checkoutPath: string): boolean {
    const key = normalizeWorktreePath(checkoutPath);
    return [...this.subscriptions.values()].some(
      (subscription) =>
        subscription.includePullRequest &&
        subscription.expiresAt > Date.now() &&
        (subscription.isOpen?.() ?? true) &&
        subscription.paths.has(key)
    );
  }

  private pruneObservations(): void {
    const wanted = new Set<string>();
    for (const [subscriber, subscription] of this.subscriptions) {
      if (
        subscription.expiresAt <= Date.now() ||
        subscription.isOpen?.() === false
      )
        this.subscriptions.delete(subscriber);
      else for (const key of subscription.paths) wanted.add(key);
    }
    for (const [key, watcher] of this.watchers) {
      if (wanted.has(key)) continue;
      watcher.close?.();
      if (watcher.timer) clearTimeout(watcher.timer);
      this.watchers.delete(key);
    }
    if (this.subscriptions.size === 0 && this.leaseTimer) {
      clearInterval(this.leaseTimer);
      this.leaseTimer = undefined;
    }
  }

  dispose(): void {
    this.subscriptions.clear();
    this.pruneObservations();
    this.checkouts.clear();
  }

  /**
   * The current branch of each checkout in `checkoutPaths`, keyed by the path as
   * given so callers can look up the value for the metadata they hold.
   *
   * Broadcasts the checkouts whose branch moved since clients were last told,
   * so a client that is not refetching still learns about a switch another one
   * caused. A checkout seen for the first time is recorded silently: nothing
   * was reported for it before, and the response this feeds carries the value.
   */
  async resolve(
    checkoutPaths: Iterable<string>
  ): Promise<Map<string, string | undefined>> {
    const uniquePaths = [...new Set(checkoutPaths)];
    const branches = await Promise.all(
      uniquePaths.map(async (checkoutPath) => {
        const branch = await readWorktreeHeadBranch(checkoutPath);
        this.record({ checkoutPath, branch });
        return [checkoutPath, branch] as const;
      })
    );
    return new Map(branches);
  }

  /**
   * The sidebar's read of each checkout's `HEAD`. Unlike {@link resolve}, it
   * also reads ordinary checkouts (separate git dirs, submodules) and keeps the
   * last branch through a failed read instead of reporting it as detached.
   */
  async resolveHeads(
    checkoutPaths: Iterable<string>
  ): Promise<Map<string, CheckoutHead>> {
    const uniquePaths = [...new Set(checkoutPaths)];
    const heads = await Promise.all(
      uniquePaths.map(async (checkoutPath) => {
        const head = await readCheckoutHead(checkoutPath);
        this.recordHead(checkoutPath, head);
        return [checkoutPath, head] as const;
      })
    );
    return new Map(heads);
  }

  /**
   * Re-read the branch of the checkout `cwd` sits in and report a change.
   *
   * Takes any working directory rather than a checkout root: the checkout RPC
   * is given the directory the user is working in, and only the checkout root
   * has a `HEAD` to read.
   */
  async refresh(cwd: string | undefined): Promise<void> {
    const tracked = this.findTracked(cwd);
    if (!tracked) {
      return;
    }
    this.recordHead(
      tracked.checkoutPath,
      await readCheckoutHead(tracked.checkoutPath)
    );
  }

  /** A watched checkout's `HEAD` changed; read it the way the sidebar does. */
  private async refreshObserved(checkoutPath: string): Promise<void> {
    if (!this.checkouts.has(normalizeWorktreePath(checkoutPath))) return;
    this.recordHead(checkoutPath, await readCheckoutHead(checkoutPath));
  }

  /**
   * The branch a checkout is on, from a rename the daemon has just made rather
   * than from `HEAD`.
   *
   * Reported even for a checkout this has never read, unlike {@link resolve}: a
   * client listed the checkout's sessions before the rename and is naming a
   * branch that no longer exists, whether or not the daemon happens to have read
   * that checkout's `HEAD` since.
   */
  report({
    branch,
    checkoutPath,
  }: {
    branch: string;
    checkoutPath: string;
  }): void {
    this.record({ checkoutPath, branch, reportWhenUnseen: true });
  }

  /**
   * Stop tracking a checkout that no longer exists. Its sessions now group
   * under the repository they came from, so there is no branch line left to
   * correct and a later `git`-less path would only read back nothing.
   */
  forget(checkoutPath: string): void {
    const key = normalizeWorktreePath(checkoutPath);
    this.checkouts.delete(key);
    for (const subscription of this.subscriptions.values())
      subscription.paths.delete(key);
    this.pruneObservations();
  }

  /** The tracked checkout `cwd` belongs to, if any. */
  private findTracked(cwd: string | undefined): TrackedCheckout | undefined {
    if (!cwd) {
      return undefined;
    }
    const direct = this.checkouts.get(normalizeWorktreePath(cwd));
    if (direct) {
      return direct;
    }
    // A subdirectory of a checkout, which has no `HEAD` of its own.
    const checkoutRoot = resolveCheckoutRoot(cwd);
    return checkoutRoot
      ? this.checkouts.get(normalizeWorktreePath(checkoutRoot))
      : undefined;
  }

  /** A `HEAD` read; one that could not tell the branch changes nothing. */
  private recordHead(checkoutPath: string, head: CheckoutHead): void {
    if (!head.branchKnown) return;
    this.record({
      checkoutPath,
      branch: head.branch,
      detachedSha: head.detachedSha,
    });
  }

  private record({
    branch,
    detachedSha,
    checkoutPath,
    reportWhenUnseen = false,
  }: {
    branch: string | undefined;
    /** Absent from reads that do not report it, which keep the last one. */
    detachedSha?: string;
    checkoutPath: string;
    reportWhenUnseen?: boolean;
  }): void {
    const key = normalizeWorktreePath(checkoutPath);
    const tracked = this.checkouts.get(key);
    // Kept with the case first seen, not the comparison key: clients match the
    // path this reports against the checkout paths in their session metadata.
    const reportedPath = tracked?.checkoutPath ?? checkoutPath;
    const sha = branch ? undefined : (detachedSha ?? tracked?.detachedSha);
    this.checkouts.set(key, {
      checkoutPath: reportedPath,
      branch,
      ...(sha ? { detachedSha: sha } : {}),
    });
    // Learning the commit of a checkout already known to be detached is silent
    // too: no client was told an earlier one, and the read that learned it
    // carries it.
    const changed = tracked
      ? tracked.branch !== branch ||
        (tracked.detachedSha !== undefined && tracked.detachedSha !== sha)
      : reportWhenUnseen;
    if (!changed) {
      return;
    }
    try {
      this.deps.broadcast({
        checkoutPath: reportedPath,
        ...(branch ? { branch } : {}),
      });
    } catch (error) {
      // A branch line going stale until the next session list is not worth
      // failing the request this was called from.
      logWarn('[Daemon] Worktree failed to broadcast a branch change', {
        state: branch ? 'attached' : 'detached',
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }
}
