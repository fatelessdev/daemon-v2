import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { logWarn, Metric, Metrics } from '@factory/logging';
import { FetchError, isFetchErrorWithStatus } from '@factory/logging/errors';
import {
  CONNECTOR_RATE_LIMIT_MAX_SECONDS,
  connectorRateLimitWaitSeconds,
} from '@factory/utils/connectors';

import {
  CONNECTOR_CATALOG_REQUEST_HOLD_MAX_BYTES,
  CONNECTOR_CATALOG_REQUEST_HOLD_VERSION,
  CONNECTOR_CATALOG_SNAPSHOT_MAX_BYTES,
  CONNECTOR_CATALOG_SNAPSHOT_VERSION,
  CONNECTOR_TOOLS_REQUEST_TIMEOUT_MS,
} from '@/tools/executors/client/connectors/constants';
import {
  ConnectorCatalogCacheStatus,
  ConnectorCatalogRequestSkipReason,
} from '@/tools/executors/client/connectors/enums';
import {
  ConnectorCatalogRequestHeldError,
  ConnectorToolsResponseError,
} from '@/tools/executors/client/connectors/errors';
import {
  ConnectorCatalogRequestHoldSchema,
  ConnectorCatalogSnapshotSchema,
} from '@/tools/executors/client/connectors/schemas';
import type { ConnectorCatalogResolution } from '@/tools/executors/client/connectors/types';
import { readBoundedRegularFile } from '@/utils/boundedFileRead';

import type {
  GetConnectorToolsRevisionResponse,
  ListConnectorToolsResponse,
  ConnectorTool,
} from '@factory/common/api/connectors';
import type { InitialLoad, InitialLoadPrincipal } from '@factory/utils/api';

const REVISION_TIMEOUT_MS = 2_000;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX_STALE_MS = 8 * 24 * 60 * 60 * 1000;
const FETCH_FAILURE_COOLDOWN_MS = 60_000;
/**
 * How long an unstable listing (`cacheable: false`, e.g. while a connector
 * authorization is pending) answers again before it is revalidated. Without
 * it every catalog build lists the catalog again.
 */
const UNSTABLE_REVALIDATE_MS = 30_000;
const TRANSIENT_CLIENT_FAILURE_STATUSES = new Set([408, 409, 425, 429]);
const PERMANENT_CATALOG_FAILURE_STATUSES = Array.from(
  { length: 100 },
  (_value, index) => 400 + index
).filter((status) => !TRANSIENT_CLIENT_FAILURE_STATUSES.has(status));

interface ConnectorToolsCacheEntry {
  tools: ConnectorTool[];
  revision?: string;
  fetchedAt: number;
  source: 'memory' | 'disk';
}

interface ConnectorCatalogOwnerOptions {
  readonly scopeKey: string;
  /** The user and organization this scope's catalog is answered for. */
  readonly principal: InitialLoadPrincipal;
  readonly cacheDirectory: string;
  readonly forceRefresh?: boolean;
  readonly requests: {
    readonly fetchCatalog: (options: {
      signal: AbortSignal;
      timeoutMs: number;
    }) => Promise<ListConnectorToolsResponse>;
    readonly fetchRevision: (options: {
      signal: AbortSignal;
      timeoutMs: number;
    }) => Promise<GetConnectorToolsRevisionResponse>;
  };
}

interface RequestHold {
  recordedAt: number;
  until: number;
  reason:
    | ConnectorCatalogRequestSkipReason.RateLimited
    | ConnectorCatalogRequestSkipReason.Unavailable;
}

interface InternalCatalogResolution extends ConnectorCatalogResolution {
  permanentFailure?: boolean;
  superseded?: boolean;
}

const snapshotMutations = new Map<string, Promise<void>>();

let catalogClock = 0;

/**
 * Orders catalog work across every agent in this process: each catalog
 * resolution an owner starts, each request it sends, and each mark, reset,
 * and claim of an agent's catalog selection, reads it afresh.
 */
export function readConnectorCatalogClock(): number {
  catalogClock += 1;
  return catalogClock;
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    Object.hasOwn(error, 'code') &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

function scopeFile(
  cacheDirectory: string,
  scopeKey: string,
  extension: string
): string {
  const digest = createHash('sha256').update(scopeKey).digest('hex');
  return path.join(cacheDirectory, `${digest}${extension}`);
}

function snapshotPath(cacheDirectory: string, scopeKey: string): string {
  return scopeFile(cacheDirectory, scopeKey, '.json');
}

const REQUEST_HOLD_EXTENSION = '.hold.json';

function requestHoldPath(cacheDirectory: string, scopeKey: string): string {
  return scopeFile(cacheDirectory, scopeKey, REQUEST_HOLD_EXTENSION);
}

/** Hold-file mutations queue apart from snapshot ones for the same scope. */
function requestHoldMutationKey(scopeKey: string): string {
  return `${scopeKey}\u0000hold`;
}

function snapshotIsWithin(
  entry: ConnectorToolsCacheEntry,
  maxAgeMs: number
): boolean {
  return Date.now() - entry.fetchedAt < maxAgeMs;
}

function enqueueSnapshotMutation(
  scopeKey: string,
  operation: () => Promise<void>
): Promise<void> {
  const previous = snapshotMutations.get(scopeKey) ?? Promise.resolve();
  const mutation = previous
    .catch(() => undefined)
    .then(operation)
    .finally(() => {
      if (snapshotMutations.get(scopeKey) === mutation) {
        snapshotMutations.delete(scopeKey);
      }
    });
  snapshotMutations.set(scopeKey, mutation);
  return mutation;
}

function isPermanentCatalogFailure(error: unknown): boolean {
  return isFetchErrorWithStatus(error, PERMANENT_CATALOG_FAILURE_STATUSES);
}

/**
 * The hold a 429 or 503 asks for: its `Retry-After`, never less than the
 * failure cooldown and never more than the shared connector rate-limit cap.
 */
function asksForRequestHold(error: unknown): error is FetchError {
  return isFetchErrorWithStatus(error, [429, 503]);
}

function requestHoldFor(error: unknown): RequestHold | undefined {
  if (!asksForRequestHold(error)) return undefined;
  const { status } = error.response;
  const seconds = Math.max(
    FETCH_FAILURE_COOLDOWN_MS / 1000,
    connectorRateLimitWaitSeconds(error.response.headers.get('retry-after'))
  );
  const recordedAt = Date.now();
  return {
    recordedAt,
    until: recordedAt + seconds * 1000,
    reason:
      status === 429
        ? ConnectorCatalogRequestSkipReason.RateLimited
        : ConnectorCatalogRequestSkipReason.Unavailable,
  };
}

async function readRequestHoldFile(file: string): Promise<RequestHold | null> {
  try {
    const { content } = await readBoundedRegularFile(
      file,
      CONNECTOR_CATALOG_REQUEST_HOLD_MAX_BYTES
    );
    if (content == null) return null;
    const parsed = ConnectorCatalogRequestHoldSchema.safeParse(
      JSON.parse(content)
    );
    if (!parsed.success) return null;
    const { recordedAt, until, reason } = parsed.data;
    const now = Date.now();
    // A hold recorded in the future, or longer than any the backend may ask
    // for, comes from a skewed clock or another writer; it holds nothing.
    if (
      recordedAt > now ||
      until <= now ||
      until - recordedAt > CONNECTOR_RATE_LIMIT_MAX_SECONDS * 1000
    ) {
      return null;
    }
    return { recordedAt, until, reason };
  } catch (error) {
    if (!isMissingFileError(error) && !(error instanceof SyntaxError)) {
      logWarn('[Agent] Failed to read connector catalog request hold', {
        cause: error,
      });
    }
    return null;
  }
}

/**
 * The request hold a 429 or 503 recorded for `scopeKey`, by this process or
 * another, while it still runs. A missing, malformed, future-dated, or
 * over-long hold file holds nothing.
 */
export async function readConnectorCatalogRequestHold(
  cacheDirectory: string,
  scopeKey: string
): Promise<RequestHold | null> {
  return await readRequestHoldFile(requestHoldPath(cacheDirectory, scopeKey));
}

/** Whether any scope's recorded request hold still runs. */
export async function hasRunningConnectorCatalogRequestHold(
  cacheDirectory: string
): Promise<boolean> {
  let names: string[];
  try {
    names = await fs.readdir(cacheDirectory);
  } catch (error) {
    if (!isMissingFileError(error)) {
      logWarn('[Agent] Failed to list connector catalog request holds', {
        cause: error,
      });
    }
    return false;
  }
  const holds = await Promise.all(
    names
      .filter((name) => name.endsWith(REQUEST_HOLD_EXTENSION))
      .map((name) => readRequestHoldFile(path.join(cacheDirectory, name)))
  );
  return holds.some((hold) => hold !== null);
}

/**
 * Owns the persistent connector catalog lifecycle for one immutable
 * authenticated scope. Turn selection and feature gating remain with callers.
 */
export class ConnectorCatalogOwner {
  private readonly scopeKey: string;

  private readonly principal: InitialLoadPrincipal;

  private readonly cacheFile: string;

  private readonly holdFile: string;

  private readonly fetchCatalog: ConnectorCatalogOwnerOptions['requests']['fetchCatalog'];

  private readonly fetchRevision: ConnectorCatalogOwnerOptions['requests']['fetchRevision'];

  private cachedTools: ConnectorToolsCacheEntry | null = null;

  private hydration: Promise<void> | null = null;

  private inFlightResolution: Promise<InternalCatalogResolution> | null = null;

  private inFlightAbort: AbortController | null = null;

  private lastFailureAt: number | null = null;

  private lastPermanentFailureAt: number | null = null;

  /**
   * Set by a 429 or 503 from either request, superseded or not. Until it
   * passes, no probe or listing is sent; an invalidation or a moved revision
   * does not lift it, only a later answer the backend gave does.
   */
  private requestHold: RequestHold | null = null;

  /** Whether this owner wrote or read a hold file a success should remove. */
  private holdFileKnown = false;

  /** The persisted hold read hydration started, until it is adopted. */
  private holdRead: Promise<void> | null = null;

  /** When the last unstable listing was answered. */
  private unstableListedAt: number | null = null;

  private lastObservedRevision: string | undefined;

  private lastObservedCacheable: boolean | undefined;

  private generation = 0;

  private forceRefresh = false;

  private disposed = false;

  private verifiedTools: ConnectorTool[] | null = null;

  constructor(options: ConnectorCatalogOwnerOptions) {
    this.scopeKey = options.scopeKey;
    this.principal = options.principal;
    this.cacheFile = snapshotPath(options.cacheDirectory, options.scopeKey);
    this.holdFile = requestHoldPath(options.cacheDirectory, options.scopeKey);
    this.fetchCatalog = options.requests.fetchCatalog;
    this.fetchRevision = options.requests.fetchRevision;
    this.forceRefresh = options.forceRefresh ?? false;
    const generation = this.generation;
    const hydration = this.hydrate(generation).finally(() => {
      if (this.hydration === hydration) {
        this.hydration = null;
      }
    });
    this.hydration = hydration;
  }

  async load(): Promise<void> {
    if (this.hydration) {
      await this.hydration;
    }
  }

  getTools(): ConnectorTool[] | null {
    return !this.disposed &&
      this.cachedTools &&
      snapshotIsWithin(this.cachedTools, CACHE_MAX_STALE_MS)
      ? this.cachedTools.tools
      : null;
  }

  getVerifiedTools(): ConnectorTool[] | null {
    return this.disposed ? null : this.verifiedTools;
  }

  /**
   * `answered` marks an invalidation that carries a catalog the backend just
   * listed for this scope (a ConnectApp listing): the backend is answering
   * again, so it also ends the request hold, here and on disk.
   */
  invalidate({ answered = false }: { answered?: boolean } = {}): void {
    if (this.disposed) {
      return;
    }
    // The removal queues ahead of any hold write a later failure records, so
    // it never deletes one; it logs its own failure.
    if (answered) void this.releaseRequestHold(Date.now());
    this.forceRefresh = true;
    this.verifiedTools = null;
    this.unstableListedAt = null;
    this.lastFailureAt = null;
    this.lastPermanentFailureAt = null;
    this.supersedeInFlightResolution();
  }

  dispose(): void {
    this.disposed = true;
    this.cachedTools = null;
    this.verifiedTools = null;
    this.supersedeInFlightResolution();
  }

  /**
   * `initial` is a catalog answer a startup root already requested: the
   * resolution claims it for this scope's principal within the request
   * budget instead of probing the revision and listing the catalog itself.
   */
  async resolve(
    initial?: InitialLoad<ListConnectorToolsResponse>
  ): Promise<ConnectorCatalogResolution> {
    if (this.disposed) {
      return {
        cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
        tools: null,
      };
    }
    const generation = this.generation;
    if (this.hydration) {
      await this.hydration;
    }
    if (!this.isCurrent(generation)) {
      return {
        cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
        tools: null,
      };
    }
    if (
      !this.forceRefresh &&
      this.lastObservedCacheable === true &&
      this.cachedTools?.source === 'memory' &&
      this.cachedTools.revision === this.lastObservedRevision
    ) {
      this.verifiedTools = this.cachedTools.tools;
      return {
        cacheStatus: ConnectorCatalogCacheStatus.MemoryHit,
        tools: this.cachedTools.tools,
      };
    }
    if (this.inFlightResolution) {
      // Ahead of the live answer, the snapshot serves only where its fallback
      // would: not past a revision observed since, nor once the catalog was
      // reported uncacheable.
      if (
        !initial &&
        !this.forceRefresh &&
        this.cachedTools?.source === 'disk' &&
        snapshotIsWithin(this.cachedTools, CACHE_TTL_MS) &&
        this.lastObservedCacheable !== false &&
        (this.lastObservedRevision === undefined ||
          this.cachedTools.revision === this.lastObservedRevision)
      ) {
        return {
          cacheStatus: ConnectorCatalogCacheStatus.DiskAhead,
          tools: this.cachedTools.tools,
          settles: this.inFlightResolution,
        };
      }
      return await this.inFlightResolution;
    }
    const withheld = this.withheldResolution();
    if (withheld) {
      return withheld;
    }

    this.verifiedTools = null;
    const abortController = new AbortController();
    this.inFlightAbort = abortController;
    const resolution = this.validate(
      generation,
      abortController.signal,
      initial,
      readConnectorCatalogClock()
    ).finally(() => {
      if (this.inFlightResolution === resolution) {
        this.inFlightResolution = null;
      }
      if (this.inFlightAbort === abortController) {
        this.inFlightAbort = null;
      }
    });
    this.inFlightResolution = resolution;
    return await resolution;
  }

  /**
   * What a resolution answers without sending anything: inside a request
   * hold, the fallback; within an unstable listing's revalidation interval,
   * that listing. Each such answer counts the request it skipped.
   */
  private withheldResolution(): InternalCatalogResolution | undefined {
    const held = this.heldResolution();
    if (held) return held;
    // An invalidation clears `unstableListedAt`, so the listing it forces is
    // sent; the forced refresh itself stays pending for a stable catalog.
    if (
      this.verifiedTools !== null &&
      this.unstableListedAt !== null &&
      Date.now() - this.unstableListedAt < UNSTABLE_REVALIDATE_MS
    ) {
      Metrics.addToCounter(Metric.CONNECTOR_CATALOG_REQUEST_SKIPPED_COUNT, 1, {
        operation: this.nextOperation(),
        skipReason: ConnectorCatalogRequestSkipReason.Unstable,
      });
      return {
        cacheStatus: ConnectorCatalogCacheStatus.Unstable,
        tools: this.verifiedTools,
      };
    }
    return undefined;
  }

  /** The request this owner would send first. */
  private nextOperation(): 'revision' | 'list' {
    return this.cachedTools !== null || this.lastObservedRevision !== undefined
      ? 'revision'
      : 'list';
  }

  /** Inside a request hold, the fallback, counting the request it skipped. */
  private heldResolution(): InternalCatalogResolution | undefined {
    const hold = this.requestHold;
    if (hold === null || Date.now() >= hold.until) return undefined;
    Metrics.addToCounter(Metric.CONNECTOR_CATALOG_REQUEST_SKIPPED_COUNT, 1, {
      operation: this.nextOperation(),
      skipReason: hold.reason,
    });
    return this.resolveFallback({
      revision: this.lastObservedRevision,
      allowed: this.lastObservedCacheable !== false,
    });
  }

  /**
   * Records the hold a failed request asks for, here and on disk for every
   * process signed in to this scope; a longer one stands. Returns the write
   * when there is one: a short-lived process may exit right after the
   * resolution that recorded it, so it is awaited before answering.
   */
  private holdRequests(error: unknown): Promise<void> | undefined {
    const hold = requestHoldFor(error);
    if (
      hold &&
      (this.requestHold === null || hold.until > this.requestHold.until)
    ) {
      this.requestHold = hold;
      // A retired owner's reply was fenced as another principal's.
      if (this.disposed) return undefined;
      this.holdFileKnown = true;
      return this.persistRequestHold(hold);
    }
    return undefined;
  }

  /**
   * A backend answer ends the hold, here and for every other process, except
   * a hold recorded after the answered request was sent (`sentAt`; unknown
   * for an offered answer): that one answers a later request. Returns the
   * removal when there is one.
   */
  private releaseRequestHold(
    sentAt: number | undefined
  ): Promise<void> | undefined {
    this.requestHold = null;
    // A retired owner's reply was fenced as another principal's.
    if (!this.holdFileKnown || this.disposed) return undefined;
    this.holdFileKnown = false;
    return enqueueSnapshotMutation(
      requestHoldMutationKey(this.scopeKey),
      async () => {
        if (this.disposed) return;
        try {
          const recorded = await readRequestHoldFile(this.holdFile);
          if (
            recorded !== null &&
            (sentAt === undefined || recorded.recordedAt > sentAt)
          ) {
            return;
          }
          await fs.rm(this.holdFile, { force: true });
        } catch (error) {
          logWarn('[Agent] Failed to remove connector catalog request hold', {
            cause: error,
          });
        }
      }
    );
  }

  private async persistRequestHold(hold: RequestHold): Promise<void> {
    const payload = JSON.stringify({
      version: CONNECTOR_CATALOG_REQUEST_HOLD_VERSION,
      ...hold,
    });
    const temporary = `${this.holdFile}.${process.pid}.${randomUUID()}.tmp`;
    await enqueueSnapshotMutation(
      requestHoldMutationKey(this.scopeKey),
      async () => {
        // A success that landed while this write waited released the hold.
        if (this.requestHold !== hold) return;
        try {
          // Another process may have recorded a longer hold meanwhile; it
          // stands, here too. Writers can still interleave between this read
          // and the rename, but every hold they write is at least the
          // failure cooldown.
          const recorded = await readRequestHoldFile(this.holdFile);
          if (recorded !== null && recorded.until >= hold.until) {
            this.adoptRequestHold(recorded);
            return;
          }
          await fs.mkdir(path.dirname(this.holdFile), { recursive: true });
          await fs.writeFile(temporary, payload, {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
          });
          await fs.rename(temporary, this.holdFile);
        } catch (error) {
          try {
            await fs.rm(temporary, { force: true });
          } catch (cleanupError) {
            logWarn('[Agent] Failed to remove connector hold temporary file', {
              cause: cleanupError,
            });
          }
          logWarn('[Agent] Failed to persist connector catalog request hold', {
            cause: error,
          });
        }
      }
    );
  }

  private isCurrent(generation: number): boolean {
    return !this.disposed && generation === this.generation;
  }

  private supersedeInFlightResolution(): void {
    this.generation += 1;
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
    this.inFlightResolution = null;
  }

  private async hydrate(generation: number): Promise<void> {
    await enqueueSnapshotMutation(this.scopeKey, async () => {
      try {
        const snapshotRead = readBoundedRegularFile(
          this.cacheFile,
          CONNECTOR_CATALOG_SNAPSHOT_MAX_BYTES
        );
        this.startRequestHoldRead();
        const { content } = await snapshotRead;
        if (content == null) {
          return;
        }
        const parsed = ConnectorCatalogSnapshotSchema.safeParse(
          JSON.parse(content)
        );
        if (
          !parsed.success ||
          Date.now() - parsed.data.fetchedAt >= CACHE_MAX_STALE_MS ||
          !this.isCurrent(generation)
        ) {
          return;
        }
        this.cachedTools = {
          tools: parsed.data.tools,
          revision: parsed.data.revision,
          fetchedAt: parsed.data.fetchedAt,
          source: 'disk',
        };
      } catch (error) {
        if (isMissingFileError(error)) {
          return;
        }
        logWarn('[Agent] Failed to hydrate connector tool catalog', {
          cause: error,
        });
      }
    });
  }

  /**
   * Reads the hold another process may have recorded, beside the snapshot,
   * so a process started inside it sends nothing until it ends. Not awaited
   * by hydration, which then takes no longer than it did; a resolution joins
   * it before any request.
   */
  private startRequestHoldRead(): void {
    const holdRead = readRequestHoldFile(this.holdFile).then((hold) => {
      this.adoptRequestHold(hold);
      if (this.holdRead === holdRead) this.holdRead = null;
    });
    this.holdRead = holdRead;
  }

  /**
   * A hold belongs to this owner's immutable scope, so an invalidation since
   * it was read does not discard it.
   */
  private adoptRequestHold(hold: RequestHold | null): void {
    if (
      hold !== null &&
      !this.disposed &&
      (this.requestHold === null || hold.until > this.requestHold.until)
    ) {
      this.requestHold = hold;
      this.holdFileKnown = true;
    }
  }

  /**
   * Writes the snapshot behind every earlier mutation of this scope. The
   * mutation is queued now but runs later, so `standing` is asked again
   * right before the write and again before the promotion: an answer whose
   * authority ended in between writes and promotes nothing.
   */
  private async persistSnapshot(
    entry: ConnectorToolsCacheEntry,
    standing: () => boolean
  ): Promise<void> {
    if (!entry.revision) {
      return;
    }
    const payload = JSON.stringify({
      version: CONNECTOR_CATALOG_SNAPSHOT_VERSION,
      revision: entry.revision,
      fetchedAt: entry.fetchedAt,
      tools: entry.tools,
    });
    if (
      Buffer.byteLength(payload, 'utf8') > CONNECTOR_CATALOG_SNAPSHOT_MAX_BYTES
    ) {
      logWarn('[Agent] Skipping oversized connector tool catalog cache');
      return;
    }
    const temporary = `${this.cacheFile}.${process.pid}.${randomUUID()}.tmp`;
    await enqueueSnapshotMutation(this.scopeKey, async () => {
      if (!standing()) return;
      try {
        await fs.mkdir(path.dirname(this.cacheFile), { recursive: true });
        if (!standing()) return;
        await fs.writeFile(temporary, payload, {
          encoding: 'utf8',
          mode: 0o600,
          flag: 'wx',
        });
        if (!standing()) {
          await fs.rm(temporary, { force: true });
          return;
        }
        await fs.rename(temporary, this.cacheFile);
        await fs.chmod(this.cacheFile, 0o600);
      } catch (error) {
        try {
          await fs.rm(temporary, { force: true });
        } catch (cleanupError) {
          logWarn('[Agent] Failed to remove connector cache temporary file', {
            cause: cleanupError,
          });
        }
        logWarn('[Agent] Failed to persist connector tool catalog', {
          cause: error,
        });
      }
    });
  }

  /**
   * Memory is dropped now, under the authority that classified the denial;
   * the file is removed later, behind earlier mutations, so `standing` is
   * asked again when the deletion acquires the slot. A denial whose
   * authority ended in between leaves the snapshot for the next epoch.
   */
  private async discardSnapshot(standing: () => boolean): Promise<void> {
    this.cachedTools = null;
    await enqueueSnapshotMutation(this.scopeKey, async () => {
      if (!standing()) return;
      try {
        await fs.rm(this.cacheFile, { force: true });
      } catch (error) {
        logWarn('[Agent] Failed to remove connector tool catalog cache', {
          cause: error,
        });
      }
    });
  }

  private resolveFallback({
    revision,
    allowed = true,
  }: {
    revision?: string;
    allowed?: boolean;
  } = {}): InternalCatalogResolution {
    if (
      allowed &&
      this.cachedTools &&
      snapshotIsWithin(this.cachedTools, CACHE_MAX_STALE_MS) &&
      (revision === undefined || this.cachedTools.revision === revision)
    ) {
      return {
        cacheStatus: ConnectorCatalogCacheStatus.StaleFallback,
        tools: this.cachedTools.tools,
      };
    }
    return {
      cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
      tools: null,
    };
  }

  /**
   * Claims the catalog a startup root requested for this scope's principal,
   * evidenced as the backend request it stands in for. A withdrawn offer, or
   * one answered for another principal, stands in for no request and
   * records nothing; this owner's own listing then records its own.
   */
  private async claimOffer(
    initial: InitialLoad<ListConnectorToolsResponse>,
    signal: AbortSignal
  ): Promise<ListConnectorToolsResponse | undefined> {
    const startedAt = performance.now();
    let outcome: 'success' | 'error' | 'withdrawn' = 'error';
    try {
      const answer = await initial.claim(
        AbortSignal.any([
          signal,
          AbortSignal.timeout(CONNECTOR_TOOLS_REQUEST_TIMEOUT_MS),
        ]),
        this.principal
      );
      outcome = answer === undefined ? 'withdrawn' : 'success';
      return answer;
    } catch (error) {
      // The root skipped its listing for a hold, which this owner may have
      // read before it was recorded; no request stands behind the offer, and
      // the hold is adopted before a replacement request is considered.
      if (error instanceof ConnectorCatalogRequestHeldError) {
        outcome = 'withdrawn';
        this.adoptRequestHold(await readRequestHoldFile(this.holdFile));
        return undefined;
      }
      throw error;
    } finally {
      if (outcome !== 'withdrawn') {
        Metrics.recordHistogram(
          Metric.CONNECTOR_CATALOG_BACKEND_REQUEST_LATENCY_MS,
          Math.round(performance.now() - startedAt),
          { outcome, transport: 'bootstrap' }
        );
      }
    }
  }

  private async refresh(
    generation: number,
    signal: AbortSignal,
    initial: InitialLoad<ListConnectorToolsResponse> | undefined,
    claim: Promise<ListConnectorToolsResponse | undefined> | undefined,
    startedAt: number
  ): Promise<InternalCatalogResolution> {
    // The answer stands only while its authority does: this owner's current
    // generation and, for an offered answer, the offer's validity. Nothing an
    // answer without standing says is classified, published, or persisted.
    const standing = (): boolean =>
      this.isCurrent(generation) && !initial?.validity.aborted;
    const superseded: InternalCatalogResolution = {
      cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
      tools: null,
      superseded: true,
    };
    try {
      // An offer withdrawn without a request behind it leaves this refresh
      // to list the catalog itself; a failed one fails it.
      const offered = claim ? await claim : undefined;
      const sentAt = offered ? undefined : Date.now();
      // A startup root requested an offered catalog before any session could
      // list, so it is ordered as of when this resolution claimed it.
      const confirmedAt = offered ? startedAt : readConnectorCatalogClock();
      const catalog =
        offered ??
        (await this.fetchCatalog({
          timeoutMs: CONNECTOR_TOOLS_REQUEST_TIMEOUT_MS,
          signal,
        }));
      const releasing = this.releaseRequestHold(sentAt);
      if (releasing) await releasing;
      if (!standing()) return superseded;
      // What the server answered is recorded now; the tools themselves are
      // exposed only when their snapshot is committed, so a reader never
      // sees tools whose write the fence then refused.
      const tools = [...catalog.tools];
      this.lastFailureAt = null;
      this.lastPermanentFailureAt = null;
      if (catalog.revision) this.lastObservedRevision = catalog.revision;
      this.lastObservedCacheable = catalog.cacheable;
      // A listing need not carry its revision; uncacheable, it disqualifies
      // the snapshot it replaces either way.
      if (catalog.cacheable === false) {
        await this.discardSnapshot(standing);
        if (!standing()) return superseded;
      }
      if (catalog.revision && catalog.cacheable === true) {
        const entry: ConnectorToolsCacheEntry = {
          tools,
          revision: catalog.revision,
          fetchedAt: Date.now(),
          source: 'memory',
        };
        await this.persistSnapshot(entry, standing);
        if (!standing()) return superseded;
        this.cachedTools = entry;
        this.verifiedTools = tools;
        this.unstableListedAt = null;
        this.forceRefresh = false;
        return {
          cacheStatus: ConnectorCatalogCacheStatus.Refreshed,
          tools,
          confirmedAt,
        };
      }
      this.verifiedTools = tools;
      this.unstableListedAt = catalog.cacheable === false ? Date.now() : null;
      return {
        cacheStatus:
          catalog.cacheable === false
            ? ConnectorCatalogCacheStatus.Unstable
            : ConnectorCatalogCacheStatus.Refreshed,
        tools,
        ...(catalog.cacheable !== false && { confirmedAt }),
      };
    } catch (error) {
      const holding = this.holdRequests(error);
      if (holding) await holding;
      if (!standing()) return superseded;
      const permanentFailure = isPermanentCatalogFailure(error);
      // A 429 or 503 is answered by the request hold, which outlasts the
      // cooldown; the cooldown answers every other transient failure.
      this.lastFailureAt =
        permanentFailure || asksForRequestHold(error) ? null : Date.now();
      if (permanentFailure) {
        this.lastPermanentFailureAt = Date.now();
        await this.discardSnapshot(standing);
        if (!standing()) return superseded;
      }
      // HTTP, abort, and transport outcomes are answered by the cooldown,
      // fallback, and discard above and recorded as request outcomes by the
      // latency histogram; only a response this client could not read is
      // worth a line.
      if (
        error instanceof ConnectorToolsResponseError ||
        error instanceof SyntaxError
      ) {
        logWarn('[Agent] Failed to fetch connector tools for reminder', {
          errorMessage: error.message,
        });
      }
      return {
        cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
        tools: null,
        permanentFailure,
      };
    }
  }

  /**
   * `startedAt` is the {@link readConnectorCatalogClock} reading as this
   * validation starts, which orders a catalog it claims from a startup offer.
   * A catalog a request of its own confirms is ordered as of that request.
   */
  private async validate(
    generation: number,
    signal: AbortSignal,
    initial: InitialLoad<ListConnectorToolsResponse> | undefined,
    startedAt: number
  ): Promise<InternalCatalogResolution> {
    // Settled long before in practice; joined so no request precedes it.
    if (this.holdRead) {
      await this.holdRead;
      if (!this.isCurrent(generation)) {
        return {
          cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
          tools: null,
        };
      }
      const held = this.heldResolution();
      if (held) return held;
    }
    if (
      this.lastPermanentFailureAt !== null &&
      Date.now() - this.lastPermanentFailureAt < FETCH_FAILURE_COOLDOWN_MS
    ) {
      return {
        cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
        tools: null,
      };
    }

    // Claimed ahead of the revision probe: only an answer a root actually
    // requested supersedes the probe. A withdrawn offer leaves this load
    // exactly as it would be without one, so a worker whose root issued no
    // request still validates its snapshot by revision.
    const claim = initial ? this.claimOffer(initial, signal) : undefined;
    const offered =
      claim !== undefined &&
      (await claim.then(
        (answer) => answer !== undefined,
        () => true
      ));
    if (!this.isCurrent(generation)) {
      return {
        cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
        tools: null,
      };
    }
    if (claim !== undefined && !offered) {
      const held = this.heldResolution();
      if (held) return held;
    }

    let revision;
    let revisionSentAt: number | undefined;
    let probeOpenedHold = false;
    // An offered catalog is already in hand; probing the revision would add
    // a request ahead of an answer that supersedes it anyway.
    if (
      !offered &&
      (this.cachedTools !== null || this.lastObservedRevision !== undefined)
    ) {
      try {
        const previousRevision = this.lastObservedRevision;
        const previousCacheable = this.lastObservedCacheable;
        const sentAt = Date.now();
        revisionSentAt = readConnectorCatalogClock();
        revision = await this.fetchRevision({
          timeoutMs: REVISION_TIMEOUT_MS,
          signal,
        });
        const releasing = this.releaseRequestHold(sentAt);
        if (releasing) await releasing;
        if (!this.isCurrent(generation)) {
          return {
            cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
            tools: null,
            superseded: true,
          };
        }
        this.lastPermanentFailureAt = null;
        if (
          previousRevision !== undefined &&
          (revision.revision !== previousRevision ||
            revision.cacheable !== previousCacheable)
        ) {
          this.lastFailureAt = null;
        }
        this.lastObservedRevision = revision.revision;
        this.lastObservedCacheable = revision.cacheable;
      } catch (error) {
        const holdBefore = this.requestHold;
        const holding = this.holdRequests(error);
        probeOpenedHold = this.requestHold !== holdBefore;
        if (holding) await holding;
        if (!this.isCurrent(generation)) {
          return {
            cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
            tools: null,
            superseded: true,
          };
        }
        // A lost probe is answered by the snapshot, the listing, or the
        // listing cooldown; only a permanent refusal warns, below.
        if (isFetchErrorWithStatus(error, [404])) {
          // No revision can validate the snapshot, so nothing may answer
          // from it, ahead of the listing or after it.
          await this.discardSnapshot(() => this.isCurrent(generation));
          if (!this.isCurrent(generation)) {
            return {
              cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
              tools: null,
              superseded: true,
            };
          }
        } else if (isPermanentCatalogFailure(error)) {
          logWarn(
            '[Agent] Connector tool catalog revision denied; discarding snapshot',
            {
              errorMessage:
                error instanceof Error ? error.message : 'Unknown error',
            }
          );
          this.supersedeInFlightResolution();
          this.lastPermanentFailureAt = Date.now();
          // The owner itself just advanced the generation, so this denial
          // is its own current decision: it stands until the owner is gone.
          await this.discardSnapshot(() => !this.disposed);
          this.lastFailureAt = null;
          return {
            cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
            tools: null,
          };
        } else if (!this.forceRefresh) {
          const fallback = this.resolveFallback({
            revision: this.lastObservedRevision,
            allowed: this.lastObservedCacheable !== false,
          });
          if (
            fallback.cacheStatus === ConnectorCatalogCacheStatus.StaleFallback
          ) {
            return fallback;
          }
        }
      }
    }

    if (
      revision?.cacheable &&
      !this.forceRefresh &&
      this.cachedTools?.revision === revision.revision &&
      snapshotIsWithin(this.cachedTools, CACHE_TTL_MS)
    ) {
      const cacheStatus =
        this.cachedTools.source === 'disk'
          ? ConnectorCatalogCacheStatus.DiskHit
          : ConnectorCatalogCacheStatus.MemoryHit;
      this.cachedTools.source = 'memory';
      return {
        cacheStatus,
        tools: this.cachedTools.tools,
        ...(revisionSentAt !== undefined && { confirmedAt: revisionSentAt }),
      };
    }

    const fallbackAllowed =
      (revision?.cacheable ?? this.lastObservedCacheable) !== false;
    const fallbackRevision = revision?.revision ?? this.lastObservedRevision;
    // A forced refresh still lists once past the probe that opened the hold:
    // the hold stops every later resolution, so each invalidation costs at
    // most that one listing.
    const held =
      this.requestHold !== null &&
      Date.now() < this.requestHold.until &&
      !(this.forceRefresh && probeOpenedHold);
    if (
      held ||
      (this.lastFailureAt !== null &&
        Date.now() - this.lastFailureAt < FETCH_FAILURE_COOLDOWN_MS)
    ) {
      return this.resolveFallback({
        revision: fallbackRevision,
        allowed: fallbackAllowed,
      });
    }

    const refresh = await this.refresh(
      generation,
      signal,
      initial,
      claim,
      startedAt
    );
    if (refresh.superseded) {
      return {
        cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
        tools: null,
      };
    }
    if (refresh.permanentFailure) {
      return refresh;
    }
    return refresh.cacheStatus === ConnectorCatalogCacheStatus.Unavailable
      ? this.resolveFallback({
          revision: fallbackRevision,
          allowed: fallbackAllowed,
        })
      : refresh;
  }
}
