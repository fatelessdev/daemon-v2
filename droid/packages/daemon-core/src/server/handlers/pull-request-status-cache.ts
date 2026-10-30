import {
  DaemonPullRequestState,
  DaemonPullRequestUnavailableReason,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import {
  getPullRequestIdentityKey,
  getPullRequestLookupCommand,
  getPullRequestViewCommand,
  GitProvider,
  normalizePullRequestTitle,
  parseSupportedPullRequest,
  validatePullRequestUrl,
} from '@factory/utils/git';

import { BoundedExpiringMap } from './expiring-map';
import { GitProviderCache } from './git-provider-cache';
import {
  GitHubPullRequestListSchema,
  GitLabMergeRequestListSchema,
} from './schemas';

import type {
  CheckoutPullRequestSubject,
  ProcessRunner,
  ProviderPullRequest,
  PullRequestRecordEntry,
} from './types';
import type {
  DaemonCheckoutPullRequest,
  DaemonPullRequestRecord,
} from '@factory/droid-sdk-core/protocol/daemon';
import type {
  PullRequestReference,
  PullRequestRemote,
} from '@factory/utils/git';

const LOOKUP = {
  /** These CLIs talk to the network, so a hung host must not stall a request. */
  cliTimeoutMs: 10_000,
  maxOutputBytes: 64 * 1024,
  maxEntries: 200,
  /** Provider processes running at once, across every checkout and window. */
  maxConcurrent: 4,
  /** Sidebar lookups waiting for a slot; more stay pending until one drains. */
  maxQueued: 20,
  /** How long a rate limit holds when the provider does not say. */
  rateLimitBackoffMs: 60_000,
  /**
   * How long a branch answer naming a merged or closed request stands for a
   * caller waiting on it, such as a session's page. The branch can get a new
   * request, which the page shows; the sidebar keeps the answer for its full
   * lifetime to save provider calls.
   */
  endedBranchMaxAgeMs: 5 * 60_000,
} as const;

/**
 * How long each answer stands. Branch answers are keyed by branch, so a
 * checkout that switches branches misses the cache right away; the TTL only
 * delays changes to the same branch's request and keeps provider calls within
 * users' API quota. A client that knows something changed, such as after its
 * agent opened a request, invalidates the answer instead of waiting. Merged
 * and closed requests rarely change again, though a caller waiting on a
 * branch answer asks again sooner (see `LOOKUP.endedBranchMaxAgeMs`).
 * `unavailable` is a retry backoff rather than an answer.
 */
const TTL_MS: Record<DaemonPullRequestState, number> = {
  [DaemonPullRequestState.Open]: 5 * 60_000,
  [DaemonPullRequestState.Draft]: 5 * 60_000,
  [DaemonPullRequestState.None]: 5 * 60_000,
  [DaemonPullRequestState.Merged]: 60 * 60_000,
  [DaemonPullRequestState.Closed]: 60 * 60_000,
  [DaemonPullRequestState.Unavailable]: 30_000,
};

/** No branch answer naming a request stands longer than this. */
const LONGEST_TTL_MS = Math.max(...Object.values(TTL_MS));

const OPEN_STATES = new Set(['open', 'opened']);

const LOOKUP_SCHEMAS: Record<GitProvider, typeof GitHubPullRequestListSchema> =
  {
    [GitProvider.GitHub]: GitHubPullRequestListSchema,
    [GitProvider.GitLab]: GitLabMergeRequestListSchema,
  };

/** `entry` as seen by a caller that asks about an ended request sooner. */
function capEndedAnswer<Entry extends PullRequestRecordEntry>(
  entry: Entry
): Entry {
  const isEnded =
    entry.record.state === DaemonPullRequestState.Merged ||
    entry.record.state === DaemonPullRequestState.Closed;
  return isEnded && entry.staleAfterMs > LOOKUP.endedBranchMaxAgeMs
    ? { ...entry, staleAfterMs: LOOKUP.endedBranchMaxAgeMs }
    : entry;
}

/**
 * A stored answer. Lookups can start within one millisecond, so the order
 * they started in, not `resolvedAt`, decides which answer is newer.
 */
type StoredEntry = PullRequestRecordEntry & {
  lookupOrder: number;
  /**
   * The request it read. A failed branch read names no URL but keeps the
   * request the branch last named, so newer reads of it still supersede it.
   */
  requestIdentity?: string;
};

/** What one provider lookup is about: a checkout's branch, or one request. */
type LookupTarget = {
  cwd: string;
  remoteUrl: string | null;
  resolveEnvironment?: () => Promise<Record<string, string>>;
} & (
  | { branch: string; reference?: undefined }
  | { branch?: undefined; reference: PullRequestReference }
);

interface LookupJob {
  promise: Promise<PullRequestRecordEntry | undefined>;
  /** One per caller; the lookup runs while any of them still wants it. */
  demands: Array<() => boolean>;
  /** Invalidated while running, so it looks up again before answering. */
  invalidated: boolean;
  /** A caller waits on it, so it goes ahead of queued sidebar lookups. */
  isForeground: boolean;
}

/** What decides when a job waiting for a lookup slot gets one, if ever. */
type Admission = Pick<LookupJob, 'demands' | 'isForeground'>;

/** A provider probe's claim on a lookup slot; a caller always waits on it. */
const PROBE_ADMISSION: Admission = {
  demands: [() => true],
  isForeground: true,
};

function isWanted(job: Admission) {
  return job.demands.some((demand) => demand());
}

function unavailable(
  reason: DaemonPullRequestUnavailableReason,
  provider?: GitProvider
): DaemonPullRequestRecord {
  return {
    state: DaemonPullRequestState.Unavailable,
    reason,
    ...(provider ? { provider } : {}),
  };
}

function branchKey({ cwd, branch, remoteUrl }: CheckoutPullRequestSubject) {
  return JSON.stringify(['branch', cwd, remoteUrl, branch]);
}

/** Keyed by `getPullRequestIdentityKey`, so any spelling finds the request. */
function urlKey(identity: string) {
  return JSON.stringify(['url', identity]);
}

/** Parse provider CLI results without changing their order or state spelling. */
export function parsePullRequestLookupList(
  output: string,
  remote: { provider: GitProvider }
): ProviderPullRequest[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    logWarn('[Daemon] Failed to parse pull request lookup output', {
      cause: new Error(error instanceof Error ? error.name : typeof error),
    });
    return undefined;
  }

  const lookup = LOOKUP_SCHEMAS[remote.provider].safeParse(parsed);
  if (!lookup.success) {
    logWarn('[Daemon] Unexpected pull request lookup output shape', {
      cause: new Error(lookup.error.issues[0]?.code ?? 'invalid_shape'),
    });
    return undefined;
  }

  return lookup.data;
}

/**
 * When the provider's quota resets, for a CLI failure that was a rate limit,
 * or undefined for any other failure.
 */
function readRateLimitRetryAt(errorText: string): number | undefined {
  // `gh` reports `HTTP 429: …` and `glab` reports `GET <url>: 429 …`. The
  // URL's own path can hold the same digits, such as request !429.
  const status = errorText.match(
    /(?:\bHTTP(?:\/[\d.]+)?|\bhttps?:\/\/\S+:)\s+(403|429)\b/
  )?.[1];
  // Every GitHub response carries quota headers, so a 403 is only a rate limit
  // when the quota is spent or the server asks to retry later.
  const isRateLimited =
    /api rate limit exceeded|secondary rate limit/i.test(errorText) ||
    status === '429' ||
    (status === '403' &&
      /x-ratelimit-remaining\s*:\s*0\b|retry-after\s*:/i.test(errorText));
  if (!isRateLimited) return undefined;
  const retryAfter = Number(errorText.match(/retry-after\s*:\s*(\d+)/i)?.[1]);
  if (Number.isFinite(retryAfter) && retryAfter > 0)
    return Date.now() + retryAfter * 1000;
  // The primary quota's reset says nothing about a secondary limit, which
  // can be hit while that quota still has requests left.
  const reset = Number(errorText.match(/x-ratelimit-reset\s*:\s*(\d+)/i)?.[1]);
  if (
    /x-ratelimit-remaining\s*:\s*0\b/i.test(errorText) &&
    Number.isFinite(reset) &&
    reset * 1000 > Date.now()
  )
    return reset * 1000;
  return Date.now() + LOOKUP.rateLimitBackoffMs;
}

function toRecord(
  request: ProviderPullRequest,
  remote: { provider: GitProvider; host: string },
  remoteUrl: string | null
): DaemonPullRequestRecord {
  const url = request.url
    ? validatePullRequestUrl(request.url, remote, remoteUrl)
    : undefined;
  // A request whose URL cannot be trusted is not an answer.
  if (!url)
    return unavailable(
      DaemonPullRequestUnavailableReason.LookupFailed,
      remote.provider
    );
  const state = request.state.toLowerCase();
  const lifecycle = OPEN_STATES.has(state)
    ? request.draft
      ? DaemonPullRequestState.Draft
      : DaemonPullRequestState.Open
    : state === 'merged'
      ? DaemonPullRequestState.Merged
      : state === 'closed' || state === 'locked'
        ? DaemonPullRequestState.Closed
        : undefined;
  if (!lifecycle)
    return unavailable(
      DaemonPullRequestUnavailableReason.LookupFailed,
      remote.provider
    );
  const title = normalizePullRequestTitle(request.title);
  const number = parseSupportedPullRequest(url, remote)?.number;
  return {
    state: lifecycle,
    url,
    ...(title ? { title } : {}),
    ...(number !== undefined ? { number } : {}),
    ...(request.baseBranch ? { baseBranch: request.baseBranch } : {}),
    provider: remote.provider,
  };
}

/** The repository a request URL names, spelled as its remote. */
function getReferenceRemoteUrl(reference: PullRequestReference): string {
  return `${new URL(reference.url).origin}/${reference.repositoryPath}`;
}

/** The sidebar's view of a record: lifecycle and URL only. */
function toCheckoutPullRequest(
  record: DaemonPullRequestRecord
): DaemonCheckoutPullRequest {
  if (
    record.state === DaemonPullRequestState.None ||
    record.state === DaemonPullRequestState.Unavailable ||
    !record.url
  )
    return {
      state:
        record.state === DaemonPullRequestState.None ? 'none' : 'unavailable',
    };
  return { state: record.state, url: record.url };
}

/**
 * Caches pull/merge request records so the provider CLI runs only when a
 * client asks for an answer that is not already known. A checkout's branch is
 * keyed by its checkout root, so the sidebar, every session on the checkout,
 * and every window share one answer; an explicit request URL is keyed by the
 * request it names, and a branch answer, a failed refresh included, fills the
 * entry for its request's URL too. Clients poll; nothing here runs on a timer.
 */
export class PullRequestStatusCache {
  private readonly entries = new BoundedExpiringMap<StoredEntry>(
    LOOKUP.maxEntries
  );

  private readonly jobs = new Map<string, LookupJob>();

  private readonly waiters: Array<{
    key: string;
    job: Admission;
    resolve: (proceed: boolean) => void;
  }> = [];

  private activeLookups = 0;

  /**
   * By request identity, the order of the latest lookup, by URL or by any
   * checkout's branch, that read the request. It outlives that answer, so an
   * older read, whether a stored branch answer or a lookup that finishes
   * late, is not served once the newer answer expires.
   */
  private readonly requestReadOrder = new BoundedExpiringMap<number>(
    LOOKUP.maxEntries
  );

  /**
   * By branch key, the request its latest answer naming one named. It stands
   * as long as that read's order does, past the answer itself, so a failed
   * refresh after the branch's last answer expired still reads that request.
   */
  private readonly branchRequests = new BoundedExpiringMap<string>(
    LOOKUP.maxEntries
  );

  private lookupCount = 0;

  /**
   * By host, when its quota resets. A CLI holds one credential per host, and
   * a request URL's non-default port names a separate instance.
   */
  private readonly rateLimits = new BoundedExpiringMap<number>(
    LOOKUP.maxEntries
  );

  private readonly runProcess: ProcessRunner;

  private readonly providers: GitProviderCache;

  constructor(
    runProcess: ProcessRunner,
    providers: GitProviderCache = new GitProviderCache(runProcess)
  ) {
    this.runProcess = runProcess;
    this.providers = providers;
  }

  /**
   * The fresh cached answer for a checkout's branch, or `undefined`. Diff
   * requests read the cache only, so they never wait on `gh`/`glab`.
   */
  read(
    subject: CheckoutPullRequestSubject
  ): PullRequestRecordEntry | undefined {
    return this.fresh(branchKey(subject));
  }

  /** The sidebar's cached answer for a checkout's branch; never looks it up. */
  readCheckout(
    subject: CheckoutPullRequestSubject
  ): DaemonCheckoutPullRequest | undefined {
    const entry = this.read(subject);
    return entry && toCheckoutPullRequest(entry.record);
  }

  /**
   * Looks a checkout's branch up for the sidebar. Its lookups wait behind
   * every other one and are dropped once no sidebar asks for them, and
   * `undefined` means the lookup was not run.
   */
  async resolveCheckout({
    isRequested,
    ...subject
  }: CheckoutPullRequestSubject & {
    /** Checks the observation owner's aggregate, unexpired PR demand. */
    isRequested: () => boolean;
    resolveEnvironment?: () => Promise<Record<string, string>>;
  }): Promise<DaemonCheckoutPullRequest | undefined> {
    const entry = await this.resolveKey(branchKey(subject), subject, {
      isRequested,
    });
    return entry && toCheckoutPullRequest(entry.record);
  }

  /**
   * A checkout's branch record, running the provider CLI only when no fresh
   * answer is cached. Concurrent callers share one lookup; `invalidate` forces
   * a new one. A merged or closed answer is asked again sooner than the
   * sidebar asks (`LOOKUP.endedBranchMaxAgeMs`).
   */
  async resolve({
    invalidate = false,
    ...subject
  }: CheckoutPullRequestSubject & {
    invalidate?: boolean;
    resolveEnvironment?: () => Promise<Record<string, string>>;
  }): Promise<PullRequestRecordEntry> {
    const entry = await this.resolveKey(branchKey(subject), subject, {
      invalidate,
      capEnded: true,
    });
    return entry
      ? capEndedAnswer(entry)
      : this.entryFor(
          unavailable(DaemonPullRequestUnavailableReason.LookupFailed)
        );
  }

  /** The record of the request at `url`, read in the checkout at `cwd`. */
  async resolveUrl({
    cwd,
    invalidate = false,
    remoteUrl,
    url,
    resolveEnvironment,
  }: {
    cwd: string;
    invalidate?: boolean;
    remoteUrl: string | null;
    url: string;
    resolveEnvironment?: () => Promise<Record<string, string>>;
  }): Promise<PullRequestRecordEntry> {
    // An enterprise host's URL parses only once its provider is known.
    const remote =
      this.providers.read(remoteUrl) ??
      (await this.resolveRemote({ cwd, remoteUrl, resolveEnvironment }));
    const reference = parseSupportedPullRequest(url, remote);
    const identity = getPullRequestIdentityKey(url, remote);
    if (!reference || !identity)
      return this.entryFor(
        unavailable(DaemonPullRequestUnavailableReason.UnsupportedRemote)
      );
    return (
      (await this.resolveKey(
        urlKey(identity),
        { cwd, remoteUrl, reference, resolveEnvironment },
        { invalidate }
      )) ??
      this.entryFor(
        unavailable(DaemonPullRequestUnavailableReason.LookupFailed)
      )
    );
  }

  /**
   * The checkout's remote with its provider. An enterprise host's provider
   * CLIs are probed in a lookup slot, so the probes count toward
   * `LOOKUP.maxConcurrent` with every other provider process; a remote
   * whose provider is already known answers without waiting for one.
   */
  async resolveRemote(checkout: {
    cwd: string;
    remoteUrl: string | null;
    resolveEnvironment?: () => Promise<Record<string, string>>;
  }): Promise<PullRequestRemote | null> {
    if (!this.providers.willProbe(checkout.remoteUrl))
      return await this.providers.resolve(checkout);
    if (!this.takeSlot())
      await this.waitForSlot(
        JSON.stringify(['probe', checkout.remoteUrl]),
        PROBE_ADMISSION
      );
    try {
      return await this.providers.resolve(checkout);
    } finally {
      this.release();
    }
  }

  /** Release abandoned queue admission without interrupting active processes. */
  pruneCheckoutQueue(): void {
    for (let index = this.waiters.length - 1; index >= 0; index--) {
      const waiter = this.waiters[index];
      if (waiter === undefined || isWanted(waiter.job)) continue;
      this.waiters.splice(index, 1);
      // Dropped now rather than when its promise settles, so a caller that
      // arrives meanwhile starts its own lookup instead of joining this one.
      if (this.jobs.get(waiter.key) === waiter.job)
        this.jobs.delete(waiter.key);
      waiter.resolve(false);
    }
  }

  private fresh(
    key: string,
    {
      reference,
      capEnded = false,
    }: { reference?: PullRequestReference; capEnded?: boolean } = {}
  ): StoredEntry | undefined {
    const stored = this.entries.get(key);
    if (!stored) return undefined;
    const entry =
      reference === undefined
        ? this.withNewerRequestRecord(stored, capEnded)
        : stored;
    if (!entry || !capEnded) return entry;
    const capped = capEndedAnswer(entry);
    return capped.resolvedAt + capped.staleAfterMs > Date.now()
      ? capped
      : undefined;
  }

  /**
   * A branch answer whose request was read since then, by URL or by another
   * checkout's branch, carries that newer read, a failed one included, so
   * refreshing a request reaches every surface that reads its branch. It
   * stands no longer than either answer: only a branch lookup finds a request
   * opened from the branch since, and the record's own lifetime follows its
   * state. It keeps the newer read's time, so clients can order it among
   * their other reads. `undefined` means a newer read superseded the branch
   * answer and has since expired.
   */
  private withNewerRequestRecord(
    entry: StoredEntry,
    capEnded: boolean
  ): StoredEntry | undefined {
    const identity = entry.requestIdentity;
    if (!identity) return entry;
    const request = this.entries.get(urlKey(identity));
    if (!request) {
      const readOrder = this.requestReadOrder.get(identity);
      return readOrder !== undefined && readOrder > entry.lookupOrder
        ? undefined
        : entry;
    }
    if (request.lookupOrder < entry.lookupOrder) return entry;
    // An ended record is asked about sooner from when the branch was listed.
    const branch = capEnded
      ? capEndedAnswer({ ...entry, record: request.record })
      : entry;
    const expiresAt = Math.min(
      branch.resolvedAt + branch.staleAfterMs,
      request.resolvedAt + request.staleAfterMs
    );
    return { ...request, staleAfterMs: expiresAt - request.resolvedAt };
  }

  /**
   * Expires with its answer, so stale entries are the first ones dropped. A
   * lookup that started before the stored answer's lookup cannot replace it:
   * a branch lookup and a URL lookup can both write a request's entry.
   */
  private store(key: string, entry: StoredEntry): void {
    const stored = this.entries.get(key);
    if (stored && stored.lookupOrder > entry.lookupOrder) return;
    this.entries.set(key, entry, entry.resolvedAt + entry.staleAfterMs);
  }

  private entryFor(record: DaemonPullRequestRecord): PullRequestRecordEntry {
    return {
      record,
      resolvedAt: Date.now(),
      staleAfterMs: TTL_MS[record.state],
    };
  }

  private async resolveKey(
    key: string,
    target: LookupTarget,
    {
      invalidate = false,
      isRequested,
      capEnded = false,
    }: {
      invalidate?: boolean;
      isRequested?: () => boolean;
      /** A cached merged or closed answer stands for `LOOKUP.endedBranchMaxAgeMs`. */
      capEnded?: boolean;
    }
  ): Promise<PullRequestRecordEntry | undefined> {
    this.pruneCheckoutQueue();
    const demand = isRequested ?? (() => true);
    if (!demand()) return undefined;
    const running = this.jobs.get(key);
    if (running) {
      // Starting another lookup would orphan the provider process already
      // running, once per invalidation. That one looks up again instead, once
      // for every burst, since its answer can predate the invalidation.
      if (invalidate) running.invalidated = true;
      if (!isRequested) running.isForeground = true;
      running.demands.push(demand);
      return await running.promise;
    }
    if (!invalidate) {
      const cached = this.fresh(key, {
        reference: target.reference,
        capEnded,
      });
      if (cached) return cached;
    }
    // Keep queued sidebar work bounded as well as the stored answers.
    if (isRequested && this.waiters.length >= LOOKUP.maxQueued)
      return undefined;
    const job: LookupJob = {
      promise: Promise.resolve(undefined),
      demands: [demand],
      invalidated: false,
      isForeground: !isRequested,
    };
    job.promise = this.run(key, target, job);
    this.jobs.set(key, job);
    try {
      return await job.promise;
    } finally {
      if (this.jobs.get(key) === job) this.jobs.delete(key);
    }
  }

  private async run(
    key: string,
    target: LookupTarget,
    job: LookupJob
  ): Promise<PullRequestRecordEntry | undefined> {
    // Losing demand is cancellation, not a failed provider answer.
    if (!this.takeSlot() && !(await this.waitForSlot(key, job)))
      return undefined;
    try {
      if (!isWanted(job)) return undefined;
      // Invalidations while it waited for a slot predate the lookup.
      job.invalidated = false;
      for (;;) {
        const { entry, isSuperseded } = await this.lookUpAndStore(
          key,
          target,
          job
        );
        // A lookup that started after this one can have stored a newer answer
        // for the request, which the waiting callers get too. Once that newer
        // answer expires, this one is still older than it, so the request is
        // asked about again rather than answered with what it superseded.
        const answer = this.fresh(key, { reference: target.reference });
        if (answer !== undefined || !isSuperseded) return answer ?? entry;
        if (!isWanted(job)) return undefined;
      }
    } finally {
      this.release();
    }
  }

  /** Takes a free lookup slot, if there is one, without yielding first. */
  private takeSlot(): boolean {
    if (this.activeLookups >= LOOKUP.maxConcurrent) return false;
    this.activeLookups++;
    return true;
  }

  /** Whether a queued job got a slot, rather than losing its demand first. */
  private async waitForSlot(key: string, job: Admission): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      this.waiters.push({ key, job, resolve });
    });
  }

  /** Hands an admitted job's slot to the next waiter, a foreground one first. */
  private release(): void {
    this.pruneCheckoutQueue();
    const foreground = this.waiters.findIndex(
      (waiter) => waiter.job.isForeground
    );
    const [next] = this.waiters.splice(Math.max(foreground, 0), 1);
    // Transfer the occupied slot before waking the waiter, so a new
    // request cannot take it during the waiter's continuation microtask.
    if (next) next.resolve(true);
    else this.activeLookups--;
  }

  /** One lookup of `target`, stored wherever no newer read supersedes it. */
  private async lookUpAndStore(
    key: string,
    target: LookupTarget,
    job: LookupJob
  ): Promise<{ entry: StoredEntry; isSuperseded: boolean }> {
    // An answer is as old as the lookup that read it, so one read before
    // another answer for the same request never replaces that answer.
    let resolvedAt = Date.now();
    let lookupOrder = ++this.lookupCount;
    let { record, retryAt } = await this.lookUp(target);
    while (job.invalidated && isWanted(job)) {
      job.invalidated = false;
      resolvedAt = Date.now();
      lookupOrder = ++this.lookupCount;
      ({ record, retryAt } = await this.lookUp(target));
    }
    // A failed read still reads its request, so it supersedes the request's
    // other answers as a success would: a URL lookup names its request, and
    // a failed branch lookup reads the request the branch last named.
    const identity =
      getPullRequestIdentityKey(
        target.reference?.url ?? record.url,
        target.reference ?? this.providers.read(target.remoteUrl)
      ) ??
      (record.state === DaemonPullRequestState.Unavailable
        ? this.branchRequests.get(key)
        : undefined);
    if (target.reference === undefined) {
      if (record.state === DaemonPullRequestState.None)
        this.branchRequests.delete(key);
      else if (identity !== undefined)
        this.branchRequests.set(key, identity, resolvedAt + LONGEST_TTL_MS);
    }
    const entry: StoredEntry = {
      record,
      resolvedAt,
      lookupOrder,
      staleAfterMs:
        retryAt !== undefined
          ? Math.max(1, retryAt - resolvedAt)
          : TTL_MS[record.state],
      ...(identity !== undefined ? { requestIdentity: identity } : {}),
    };
    const isSuperseded =
      identity !== undefined &&
      (this.requestReadOrder.get(identity) ?? 0) > lookupOrder;
    // A branch answer is still the branch's latest listing; reading it
    // defers to newer reads of its request.
    if (target.reference === undefined || !isSuperseded) this.store(key, entry);
    if (identity && !isSuperseded) {
      // The checkout's request is also the request at its URL, so a URL
      // lookup for it reads this answer instead of asking the provider again.
      if (target.reference === undefined) this.store(urlKey(identity), entry);
      this.requestReadOrder.set(
        identity,
        lookupOrder,
        resolvedAt + LONGEST_TTL_MS
      );
    }
    return { entry, isSuperseded };
  }

  private async lookUp(
    target: LookupTarget
  ): Promise<{ record: DaemonPullRequestRecord; retryAt?: number }> {
    const { cwd, remoteUrl, reference, resolveEnvironment } = target;
    try {
      // The lookup is the daemon's network path already, so it is also where
      // an enterprise host's provider is established for everything that
      // reads it.
      const remote =
        this.providers.read(remoteUrl) ??
        (await this.providers.resolve({ cwd, remoteUrl, resolveEnvironment }));
      const source = reference ?? remote;
      if (!source)
        return {
          record: unavailable(
            DaemonPullRequestUnavailableReason.UnsupportedRemote
          ),
        };
      const { provider } = source;
      const host = (
        reference ? new URL(reference.url).host : source.host
      ).toLowerCase();
      const limitedUntil = this.rateLimits.get(host);
      if (limitedUntil !== undefined)
        return {
          record: unavailable(
            DaemonPullRequestUnavailableReason.RateLimited,
            provider
          ),
          retryAt: limitedUntil,
        };
      // A missing `gh`/`glab` fails the spawn, which reads as a failed check
      // rather than as a branch without a request.
      const result = await this.runProcess(
        reference
          ? getPullRequestViewCommand(reference)
          : getPullRequestLookupCommand({
              branch: target.branch,
              provider,
              states: 'all',
              includeDraft: true,
              includeTitle: true,
              includeBaseBranch: true,
            }),
        cwd,
        {
          maxStdoutSize: LOOKUP.maxOutputBytes,
          timeoutMs: LOOKUP.cliTimeoutMs,
          ...(resolveEnvironment ? { env: await resolveEnvironment() } : {}),
        }
      );
      if (result.exitCode !== 0) {
        const retryAt = readRateLimitRetryAt(
          `${result.stderr}\n${result.stdout}`
        );
        if (retryAt === undefined)
          return {
            record: unavailable(
              DaemonPullRequestUnavailableReason.LookupFailed,
              provider
            ),
          };
        // Concurrent lookups on one host can each be refused; a shorter
        // wait reported later does not lift an earlier, longer one.
        const deadline = Math.max(retryAt, this.rateLimits.get(host) ?? 0);
        this.rateLimits.set(host, deadline, deadline);
        return {
          record: unavailable(
            DaemonPullRequestUnavailableReason.RateLimited,
            provider
          ),
          retryAt: deadline,
        };
      }
      const requests = parsePullRequestLookupList(
        reference ? `[${result.stdout}]` : result.stdout,
        source
      );
      if (!requests)
        return {
          record: unavailable(
            DaemonPullRequestUnavailableReason.LookupFailed,
            provider
          ),
        };

      if (reference) {
        const [request] = requests;
        // Checked against the URL's own repository: the checkout's remote can
        // serve the same project path from another host, and GitLab alias
        // rewriting would move the answer onto that host.
        const record = request
          ? toRecord(request, reference, getReferenceRemoteUrl(reference))
          : unavailable(
              DaemonPullRequestUnavailableReason.LookupFailed,
              provider
            );
        if (record.url === undefined) return { record };
        // A URL lookup never substitutes another request for the one named. A
        // renamed or transferred repository answers with its new URL but the
        // same host and number; the record keeps the URL the caller named,
        // which the provider redirects, so the caller finds its answer there.
        return {
          record:
            record.number === reference.number
              ? { ...record, url: reference.url }
              : unavailable(
                  DaemonPullRequestUnavailableReason.LookupFailed,
                  provider
                ),
        };
      }

      const request =
        requests.find((candidate) =>
          OPEN_STATES.has(candidate.state.toLowerCase())
        ) ?? requests[0];
      return {
        record: request
          ? toRecord(request, source, remoteUrl)
          : { state: DaemonPullRequestState.None, provider },
      };
    } catch (error) {
      logWarn('[Daemon] Failed to resolve pull request status', {
        cause: new Error(error instanceof Error ? error.name : typeof error),
      });
      return {
        record: unavailable(DaemonPullRequestUnavailableReason.LookupFailed),
      };
    }
  }
}
