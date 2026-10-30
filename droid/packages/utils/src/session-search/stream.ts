import {
  CloudSessionSearchCoverageReason,
  CloudSyncSessionSearchStreamEventSchema,
} from '@factory/common/api/prem';
import { logWarnOnce } from '@factory/logging';

import type { CloudSessionSearchAnswer } from './types';
import type {
  CloudSyncSessionSearchCoverage,
  CloudSyncSessionSearchRequest,
  CloudSyncSessionSearchResponse,
  CloudSyncSessionSearchStreamEvent,
} from '@factory/common/api/prem';

type ExactSession = CloudSyncSessionSearchResponse['sessions'][number];

/** Abort a stream that sends nothing for this long; Prem sends a heartbeat at least every 10 s. */
const CLOUD_SESSION_SEARCH_IDLE_MS = 30_000;

/** Continuations in a row that may fail to move the frontier before the search stops. */
const NON_ADVANCING_LIMIT = 3;

function throwIfAborted(error: unknown, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (error instanceof Error && error.name === 'AbortError') throw error;
}

function unavailableCoverage(
  coverage?: CloudSyncSessionSearchCoverage
): CloudSyncSessionSearchCoverage {
  return {
    ...coverage,
    complete: false,
    completeAsOf: undefined,
    reason: CloudSessionSearchCoverageReason.SourceUnavailable,
  };
}

/** Everything verified so far, across every response of one search. */
class SearchAccumulator {
  readonly request: CloudSyncSessionSearchRequest;

  readonly sessions = new Map<string, ExactSession>();

  readonly titleMatchedSessionIds = new Set<string>();

  /** A frame was unreadable; no later `done` can make the result complete. */
  malformed = false;

  coverage: CloudSyncSessionSearchCoverage = { complete: false };

  /** The resume point of the latest progress frame. */
  cursor: string | undefined;

  /** New hits or title matches, which show a continuation advanced. */
  added = 0;

  constructor(request: CloudSyncSessionSearchRequest) {
    this.request = request;
  }

  snapshot(): CloudSessionSearchAnswer {
    return {
      query: this.request.query,
      sessions: [...this.sessions.values()],
      titleMatchedSessionIds: [...this.titleMatchedSessionIds],
      coverage: { ...this.coverage },
    };
  }

  addExact(
    { sessionId, title, updatedAt, matchScore }: ExactSession,
    hits: readonly ExactSession['hits'][number][]
  ): void {
    const existing = this.sessions.get(sessionId);
    const merged = new Map(
      (existing?.hits ?? []).map((existingHit) => [
        existingHit.docId,
        existingHit,
      ])
    );
    // Each continuation is a fresh Prem request, so the per-session hit cap
    // holds only across the whole answer here.
    const cap = this.request.limitHitsPerSession ?? Number.POSITIVE_INFINITY;
    for (const hit of hits) {
      if (!merged.has(hit.docId)) {
        if (merged.size >= cap) continue;
        this.added += 1;
      }
      merged.set(hit.docId, hit);
    }
    this.sessions.set(sessionId, {
      ...existing,
      sessionId,
      ...(title === undefined ? {} : { title }),
      ...(updatedAt === undefined
        ? {}
        : { updatedAt: Math.max(existing?.updatedAt ?? updatedAt, updatedAt) }),
      // A continuation scores only its own hits; the best score covers them all.
      ...(matchScore === undefined
        ? {}
        : {
            matchScore: Math.max(
              existing?.matchScore ?? matchScore,
              matchScore
            ),
          }),
      hits: [...merged.values()],
    });
  }

  matchTitle(sessionId: string): void {
    if (!this.titleMatchedSessionIds.has(sessionId)) this.added += 1;
    this.titleMatchedSessionIds.add(sessionId);
  }
}

type SegmentEnd = { kind: 'done'; resume?: string } | { kind: 'ended' };

async function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<void> {
  try {
    await reader.cancel();
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError'))
      logWarnOnce(
        'cloud-search-reader-close',
        'Could not close a cloud search reader',
        { errorName: error instanceof Error ? error.name : 'NonError' }
      );
  }
}

/** Reads one response into `state`; `onActivity` runs for every chunk received. */
async function readSegment(
  response: Response,
  state: SearchAccumulator,
  {
    signal,
    onProgress,
    onActivity,
  }: {
    signal?: AbortSignal;
    onProgress?: (progress: CloudSessionSearchAnswer) => void;
    onActivity?: () => void;
  }
): Promise<SegmentEnd> {
  signal?.throwIfAborted();
  if (
    !response.body ||
    !response.headers
      .get('content-type')
      ?.toLowerCase()
      .includes('application/x-ndjson')
  ) {
    logWarnOnce(
      'cloud-search-stream-body',
      'Cloud search response is not a stream',
      { reason: 'invalid_response' }
    );
    state.coverage = unavailableCoverage();
    return { kind: 'done' };
  }
  const reader = response.body.getReader();
  const abort = () => {
    void cancelReader(reader);
  };
  signal?.addEventListener('abort', abort, { once: true });
  let done = false;
  let resume: string | undefined;
  const consume = (line: string) => {
    if (!line.trim() || done) return;
    let event: CloudSyncSessionSearchStreamEvent | undefined;
    try {
      const raw: unknown = JSON.parse(line);
      event = CloudSyncSessionSearchStreamEventSchema.parse(raw);
      if (
        event === undefined &&
        typeof raw === 'object' &&
        raw !== null &&
        'type' in raw &&
        (raw.type === 'coverage' ||
          raw.type === 'done' ||
          raw.type === 'progress' ||
          raw.type === 'resume' ||
          (raw.type === 'hit' &&
            (!('arm' in raw) ||
              typeof raw.arm !== 'string' ||
              raw.arm === 'exact' ||
              raw.arm === 'semantic')))
      ) {
        state.malformed = true;
        state.coverage = unavailableCoverage(state.coverage);
        logWarnOnce(
          'cloud-search-stream-known-frame',
          'Cloud search stream contains an unreadable known frame',
          { reason: 'invalid_frame' }
        );
      }
    } catch (error) {
      logWarnOnce(
        'cloud-search-stream-frame',
        'Could not read a cloud search stream frame',
        { errorName: error instanceof Error ? error.name : 'NonError' }
      );
      state.malformed = true;
      state.coverage = unavailableCoverage(state.coverage);
      return;
    }
    if (event === undefined) return;
    switch (event.type) {
      case 'done': {
        // A frontier the progress frames reported stays when done omits it.
        const coverage =
          event.coverage.searchedBackTo === undefined &&
          state.coverage.searchedBackTo !== undefined &&
          !event.coverage.complete
            ? {
                ...event.coverage,
                searchedBackTo: state.coverage.searchedBackTo,
              }
            : event.coverage;
        state.coverage = state.malformed
          ? unavailableCoverage(coverage)
          : coverage;
        done = true;
        return;
      }
      case 'resume':
        resume = event.cursor;
        return;
      case 'coverage':
      case 'progress':
        state.coverage = {
          ...state.coverage,
          complete: false,
          searchedBackTo: event.searchedBackTo,
          ...(event.type === 'coverage' && event.reason !== undefined
            ? { reason: event.reason }
            : {}),
        };
        if (event.type === 'progress') {
          if (event.cursor !== undefined) state.cursor = event.cursor;
        }
        break;
      case 'hit': {
        // Cloud requests are lexical-only; a meaning hit is not this search's.
        if (event.arm !== 'exact') return;
        const {
          type: _type,
          arm: _arm,
          sessionId,
          title,
          updatedAt,
          matchScore,
          summaryField: _summaryField,
          ...hit
        } = event;
        // A title hit is the session's title, which the result already shows.
        const title_ = event.summaryField === 'title';
        state.addExact(
          { sessionId, title, updatedAt, matchScore, hits: [] },
          title_ ? [] : [hit]
        );
        if (title_) state.matchTitle(sessionId);
        break;
      }
      default:
        break;
    }
    onProgress?.(state.snapshot());
  };
  const decoder = new TextDecoder();
  let pending = '';
  try {
    while (!done) {
      signal?.throwIfAborted();
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        throwIfAborted(error, signal);
        logWarnOnce(
          'cloud-search-stream-read',
          'Cloud search stream ended unexpectedly',
          { errorName: error instanceof Error ? error.name : 'NonError' }
        );
        state.coverage = unavailableCoverage(state.coverage);
        break;
      }
      signal?.throwIfAborted();
      onActivity?.();
      pending += decoder.decode(chunk.value, { stream: !chunk.done });
      let end = pending.indexOf('\n');
      while (end >= 0 && !done) {
        consume(pending.slice(0, end));
        pending = pending.slice(end + 1);
        end = pending.indexOf('\n');
      }
      if (chunk.done) {
        if (pending) consume(pending);
        break;
      }
    }
    if (!done) {
      state.coverage = unavailableCoverage(state.coverage);
      logWarnOnce(
        'cloud-search-stream-incomplete',
        'Cloud search stream ended before completion',
        { reason: 'missing_done' }
      );
      return { kind: 'ended' };
    }
    return { kind: 'done', ...(resume === undefined ? {} : { resume }) };
  } finally {
    signal?.removeEventListener('abort', abort);
    await cancelReader(reader);
    reader.releaseLock();
  }
}

const IDLE = Symbol('idle');

/**
 * One cloud search to the end of its window: each `resume` frame and the last
 * progress cursor of a stream that broke off or went quiet for `idleMs`
 * re-send the same request with that cursor, and every response merges into
 * one result. A `done` without `resume`, a continuation
 * that fails, or three continuations in a row that move nothing leaves the
 * result incomplete. The first response's failure rejects, so the
 * caller can fall back to another route.
 */
export async function streamCloudSessionSearch({
  request,
  open,
  signal,
  onProgress,
  idleMs = CLOUD_SESSION_SEARCH_IDLE_MS,
}: {
  request: CloudSyncSessionSearchRequest;
  /** Sends `body` and passes its response to `read` before settling. */
  open: (
    body: CloudSyncSessionSearchRequest,
    read: (response: Response) => Promise<void>,
    segmentSignal: AbortSignal
  ) => Promise<void>;
  signal?: AbortSignal;
  onProgress?: (progress: CloudSessionSearchAnswer) => void;
  idleMs?: number;
}): Promise<CloudSessionSearchAnswer> {
  const state = new SearchAccumulator(request);
  const stopIncomplete = () => {
    state.coverage = {
      ...state.coverage,
      complete: false,
      completeAsOf: undefined,
      reason: CloudSessionSearchCoverageReason.ScanBudget,
    };
    return state.snapshot();
  };
  let cursor: string | undefined;
  let stalls = 0;
  for (let first = true; ; first = false) {
    signal?.throwIfAborted();
    const segment = new AbortController();
    const segmentSignal = AbortSignal.any([
      segment.signal,
      ...(signal ? [signal] : []),
    ]);
    let idle: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => segment.abort(IDLE), idleMs);
    };
    const before = {
      searchedBackTo: state.coverage.searchedBackTo,
      added: state.added,
    };
    const outcome: { end: SegmentEnd } = { end: { kind: 'ended' } };
    touch();
    try {
      await open(
        cursor === undefined ? request : { ...request, cursor },
        async (response) => {
          outcome.end = await readSegment(response, state, {
            signal: segmentSignal,
            onProgress,
            onActivity: touch,
          });
        },
        segmentSignal
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      const idled = segment.signal.aborted;
      if (!idled && first) throw error;
      logWarnOnce(
        'cloud-search-stream-continuation',
        'Cloud search response ended before completion',
        {
          reason: idled ? 'idle_timeout' : 'continuation_failed',
          errorName: error instanceof Error ? error.name : 'NonError',
        }
      );
      state.coverage = unavailableCoverage(state.coverage);
      if (!idled) return state.snapshot();
      // Quiet for `idleMs`: continue like a stream that broke off.
      outcome.end = { kind: 'ended' };
    } finally {
      clearTimeout(idle);
    }
    const settled = outcome.end;
    const next = settled.kind === 'done' ? settled.resume : state.cursor;
    if (next === undefined) return state.snapshot();
    const advanced =
      next !== cursor &&
      (state.added > before.added ||
        before.searchedBackTo === undefined ||
        (state.coverage.searchedBackTo ?? Infinity) < before.searchedBackTo);
    stalls = advanced ? 0 : stalls + 1;
    if (stalls >= NON_ADVANCING_LIMIT) return stopIncomplete();
    cursor = next;
  }
}
