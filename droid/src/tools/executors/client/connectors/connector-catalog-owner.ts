import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { logWarn, Metric, Metrics } from '@factory/logging';
import { isFetchErrorWithStatus } from '@factory/logging/errors';

import {
  CONNECTOR_CATALOG_SNAPSHOT_MAX_BYTES,
  CONNECTOR_CATALOG_SNAPSHOT_VERSION,
} from '@/tools/executors/client/connectors/constants';
import { ConnectorCatalogCacheStatus } from '@/tools/executors/client/connectors/enums';
import { ConnectorToolsResponseError } from '@/tools/executors/client/connectors/errors';
import { ConnectorCatalogSnapshotSchema } from '@/tools/executors/client/connectors/schemas';
import { readBoundedRegularFile } from '@/utils/boundedFileRead';

import type {
  GetConnectorToolsRevisionResponse,
  ListConnectorToolsResponse,
  ConnectorTool,
} from '@factory/common/api/connectors';
import type { InitialLoad, InitialLoadPrincipal } from '@factory/utils/api';

// Production catalog listings for a cold identity routinely take 10-16 s (the
// backend provisions connector tool packs on first use); a tighter abort
// turns that latency into a failure a cooldown then pins for a minute.
const REQUEST_TIMEOUT_MS = 30_000;
const REVISION_TIMEOUT_MS = 2_000;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX_STALE_MS = 8 * 24 * 60 * 60 * 1000;
const FETCH_FAILURE_COOLDOWN_MS = 60_000;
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

interface ConnectorCatalogResolution {
  cacheStatus: ConnectorCatalogCacheStatus;
  tools: ConnectorTool[] | null;
}

interface InternalCatalogResolution extends ConnectorCatalogResolution {
  permanentFailure?: boolean;
  superseded?: boolean;
}

const snapshotMutations = new Map<string, Promise<void>>();

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    Object.hasOwn(error, 'code') &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

function snapshotPath(cacheDirectory: string, scopeKey: string): string {
  const digest = createHash('sha256').update(scopeKey).digest('hex');
  return path.join(cacheDirectory, `${digest}.json`);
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
 * Owns the persistent connector catalog lifecycle for one immutable
 * authenticated scope. Turn selection and feature gating remain with callers.
 */
export class ConnectorCatalogOwner {
  private readonly scopeKey: string;

  private readonly principal: InitialLoadPrincipal;

  private readonly cacheFile: string;

  private readonly fetchCatalog: ConnectorCatalogOwnerOptions['requests']['fetchCatalog'];

  private readonly fetchRevision: ConnectorCatalogOwnerOptions['requests']['fetchRevision'];

  private cachedTools: ConnectorToolsCacheEntry | null = null;

  private hydration: Promise<void> | null = null;

  private inFlightResolution: Promise<InternalCatalogResolution> | null = null;

  private inFlightAbort: AbortController | null = null;

  private lastFailureAt: number | null = null;

  private lastPermanentFailureAt: number | null = null;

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

  invalidate(): void {
    if (this.disposed) {
      return;
    }
    this.forceRefresh = true;
    this.verifiedTools = null;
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
      return await this.inFlightResolution;
    }

    this.verifiedTools = null;
    const abortController = new AbortController();
    this.inFlightAbort = abortController;
    const resolution = this.validate(
      generation,
      abortController.signal,
      initial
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
        const { content } = await readBoundedRegularFile(
          this.cacheFile,
          CONNECTOR_CATALOG_SNAPSHOT_MAX_BYTES
        );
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
        AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        this.principal
      );
      outcome = answer === undefined ? 'withdrawn' : 'success';
      return answer;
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
    claim: Promise<ListConnectorToolsResponse | undefined> | undefined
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
      const catalog =
        offered ??
        (await this.fetchCatalog({ timeoutMs: REQUEST_TIMEOUT_MS, signal }));
      if (!standing()) return superseded;
      // What the server answered is recorded now; the tools themselves are
      // exposed only when their snapshot is committed, so a reader never
      // sees tools whose write the fence then refused.
      const tools = [...catalog.tools];
      this.lastFailureAt = null;
      this.lastPermanentFailureAt = null;
      if (catalog.revision) {
        this.lastObservedRevision = catalog.revision;
        this.lastObservedCacheable = catalog.cacheable;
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
        this.forceRefresh = false;
        return { cacheStatus: ConnectorCatalogCacheStatus.Refreshed, tools };
      }
      this.verifiedTools = tools;
      return {
        cacheStatus:
          catalog.cacheable === false
            ? ConnectorCatalogCacheStatus.Unstable
            : ConnectorCatalogCacheStatus.Refreshed,
        tools,
      };
    } catch (error) {
      if (!standing()) return superseded;
      const permanentFailure = isPermanentCatalogFailure(error);
      this.lastFailureAt = permanentFailure ? null : Date.now();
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

  private async validate(
    generation: number,
    signal: AbortSignal,
    initial: InitialLoad<ListConnectorToolsResponse> | undefined
  ): Promise<InternalCatalogResolution> {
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

    let revision;
    let revisionEndpointUnsupported = false;
    // An offered catalog is already in hand; probing the revision would add
    // a request ahead of an answer that supersedes it anyway.
    if (
      !offered &&
      (this.cachedTools !== null || this.lastObservedRevision !== undefined)
    ) {
      try {
        const previousRevision = this.lastObservedRevision;
        const previousCacheable = this.lastObservedCacheable;
        revision = await this.fetchRevision({
          timeoutMs: REVISION_TIMEOUT_MS,
          signal,
        });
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
        if (!this.isCurrent(generation)) {
          return {
            cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
            tools: null,
            superseded: true,
          };
        }
        // A lost probe is answered by the snapshot, the listing, or the
        // listing cooldown; only a permanent refusal warns, below.
        revisionEndpointUnsupported = isFetchErrorWithStatus(error, [404]);
        if (!revisionEndpointUnsupported && isPermanentCatalogFailure(error)) {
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
        }
        if (!revisionEndpointUnsupported && !this.forceRefresh) {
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
      return { cacheStatus, tools: this.cachedTools.tools };
    }

    const fallbackAllowed =
      !revisionEndpointUnsupported &&
      (revision?.cacheable ?? this.lastObservedCacheable) !== false;
    const fallbackRevision = revision?.revision ?? this.lastObservedRevision;
    if (
      this.lastFailureAt !== null &&
      Date.now() - this.lastFailureAt < FETCH_FAILURE_COOLDOWN_MS
    ) {
      return this.resolveFallback({
        revision: fallbackRevision,
        allowed: fallbackAllowed,
      });
    }

    const refresh = await this.refresh(generation, signal, initial, claim);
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
