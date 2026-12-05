import {
  AttentionEventKind,
  AttentionRequestKind,
} from '@factory/common/api/inbox';
import { describeHistogram, logWarn, Metric, Metrics } from '@factory/logging';
import {
  loadJsonFileWithBackup,
  mutateJsonFileAtomic,
} from '@factory/runtime/json-store';
import { buildInboxDedupeKey } from '@factory/utils/inbox';

import {
  ATTENTION_OUTBOX_EVICTION_LOG_INTERVAL_MS,
  ATTENTION_OUTBOX_EVICTION_LOG_MAX_COUNT,
  ATTENTION_OUTBOX_EVICTION_LOG_MAX_SESSIONS,
  ATTENTION_OUTBOX_FILE_VERSION,
  ATTENTION_OUTBOX_MAX_EVENTS,
  ATTENTION_OUTBOX_MAX_REVISIONS,
} from './constants';
import { AttentionEventDropReason } from './enums';
import { AttentionOutboxFileSchema } from './schemas';

import type { AttentionOutboxFile } from './schemas';
import type { AttentionOutboxOptions } from './types';
import type { AttentionEvent } from '@factory/common/api/inbox';

const INFORMATIONAL_REQUEST_KINDS: ReadonlySet<AttentionRequestKind> = new Set([
  AttentionRequestKind.SessionCompletion,
  AttentionRequestKind.MissionCompletion,
]);

function isOutboxFile(data: unknown): data is AttentionOutboxFile {
  return AttentionOutboxFileSchema.safeParse(data).success;
}

function emptyOutboxFile(): AttentionOutboxFile {
  return { version: ATTENTION_OUTBOX_FILE_VERSION, events: [], revisions: {} };
}

function revisionKeyFor(event: AttentionEvent): string {
  return buildInboxDedupeKey({
    sessionId: event.sessionId,
    requestKind: event.requestKind,
    requestId: event.requestId,
  });
}

/**
 * Trims `events` in place to the capacity, evicting the oldest informational
 * events before touching anything actionable. Returns what was removed.
 */
function evictOverCapacity(
  events: AttentionEvent[],
  maxEvents: number
): AttentionEvent[] {
  let overflow = events.length - maxEvents;
  if (overflow <= 0) {
    return [];
  }
  const evicted: AttentionEvent[] = [];
  for (let index = 0; index < events.length && overflow > 0;) {
    if (INFORMATIONAL_REQUEST_KINDS.has(events[index]!.requestKind)) {
      evicted.push(...events.splice(index, 1));
      overflow -= 1;
    } else {
      index += 1;
    }
  }
  if (overflow > 0) {
    evicted.push(...events.splice(0, overflow));
  }
  return evicted;
}

/**
 * Removes queued requests that `event` makes stale: an earlier
 * `AttentionRequested` for the same request key at a lower revision. The
 * backend would discard it as stale on arrival anyway, so a session that
 * keeps re-raising one request no longer fills the outbox with its history.
 */
function dropSupersededRequests(
  events: AttentionEvent[],
  event: AttentionEvent,
  key: string
): AttentionEvent[] {
  if (event.kind !== AttentionEventKind.AttentionRequested) {
    return [];
  }
  const superseded: AttentionEvent[] = [];
  for (let index = 0; index < events.length;) {
    const queued = events[index]!;
    if (
      queued.eventId !== event.eventId &&
      queued.kind === AttentionEventKind.AttentionRequested &&
      queued.sourceRevision < event.sourceRevision &&
      revisionKeyFor(queued) === key
    ) {
      superseded.push(...events.splice(index, 1));
    } else {
      index += 1;
    }
  }
  return superseded;
}

/** Evictions not yet reported; one warning stands for a window of them. */
interface EvictionTally {
  count: number;
  byRequestKind: Partial<Record<AttentionRequestKind, number>>;
  /** The first `ATTENTION_OUTBOX_EVICTION_LOG_MAX_SESSIONS` sessions evicted from. */
  sessionIds: Set<string>;
}

function emptyEvictionTally(): EvictionTally {
  return { count: 0, byRequestKind: {}, sessionIds: new Set() };
}

/**
 * Request kinds whose `requestId` is the session or mission id, so the same
 * revision key is reused for the lifetime of that session/mission. Forgetting
 * such a key would restart its revision at 0 and the backend would classify
 * every later event as stale, so these are never pruned; the one-shot
 * AskUser/permission keys (a fresh id per prompt) are what actually accumulate.
 */
const RECURRING_REVISION_KEY_PREFIXES: readonly string[] = [
  AttentionRequestKind.SessionCompletion,
  AttentionRequestKind.MissionAttention,
  AttentionRequestKind.MissionCompletion,
].map((requestKind) => `${requestKind}:`);

function isRecurringRevisionKey(key: string): boolean {
  return RECURRING_REVISION_KEY_PREFIXES.some((prefix) =>
    key.startsWith(prefix)
  );
}

/**
 * Evicts the oldest one-shot revision keys past the cap. `currentKey` is the
 * key just written; an existing key keeps its original insertion position, so
 * without this exemption a long-lived key could be evicted by its own update.
 */
function pruneRevisions(
  revisions: Record<string, number>,
  maxRevisions: number,
  currentKey: string
): void {
  const keys = Object.keys(revisions);
  let overflow = keys.length - maxRevisions;
  if (overflow <= 0) {
    return;
  }
  // JSON object key order is insertion order, so the leading keys are oldest.
  for (const key of keys) {
    if (overflow <= 0) {
      return;
    }
    if (key === currentKey || isRecurringRevisionKey(key)) {
      continue;
    }
    delete revisions[key];
    overflow -= 1;
  }
}

function removeEvents(
  events: AttentionEvent[],
  eventIds: ReadonlySet<string>
): AttentionEvent[] {
  return events.filter((event) => !eventIds.has(event.eventId));
}

/**
 * The event as it goes to disk: without `actor`. The store is shared with
 * sibling cores (an in-process TUI core next to the daemon), and one from a
 * build before the field reads it with a strict schema: a file carrying the
 * field fails to parse there and is replaced by its backup or an empty
 * store, losing the queue. Attribution stays in memory and on the wire; a
 * resolution still queued when this process exits is published by the next
 * one without it.
 */
function persistedEvent(event: AttentionEvent): AttentionEvent {
  const { actor: _actor, ...persisted } = event;
  return persisted;
}

function countDropped(
  events: readonly AttentionEvent[],
  reason: AttentionEventDropReason
): void {
  for (const event of events) {
    Metrics.addToCounter(Metric.DAEMON_ATTENTION_EVENT_DROPPED_COUNT, 1, {
      reason,
      type: event.requestKind,
    });
  }
}

/**
 * File-backed queue of attention events for one principal partition.
 *
 * Memory is authoritative for this process: every mutation applies to the
 * in-memory copy synchronously and is then replayed onto the on-disk store
 * under a cross-process lock, so a sibling core sharing the same Factory home
 * (daemon + in-process TUI core) cannot clobber this process's writes. Events
 * another process left behind are picked up at construction.
 */
export class AttentionOutbox {
  private readonly backupPath: string;

  private readonly maxEvents: number;

  private readonly maxRevisions: number;

  private readonly state: AttentionOutboxFile;

  private writeChain: Promise<void> = Promise.resolve();

  private readonly now: () => number;

  private evictions: EvictionTally = emptyEvictionTally();

  private evictionsLoggedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly storePath: string,
    options: AttentionOutboxOptions = {}
  ) {
    this.backupPath = `${storePath}.bak`;
    this.maxEvents = options.maxEvents ?? ATTENTION_OUTBOX_MAX_EVENTS;
    this.maxRevisions = options.maxRevisions ?? ATTENTION_OUTBOX_MAX_REVISIONS;
    this.now = options.now ?? Date.now;
    this.state = loadJsonFileWithBackup(
      storePath,
      this.backupPath,
      isOutboxFile,
      emptyOutboxFile
    );
  }

  /** Issues the next monotonic revision for a request key; persisted by the following `append`. */
  nextRevision(key: string): number {
    const next = (this.state.revisions[key] ?? -1) + 1;
    this.state.revisions[key] = next;
    return next;
  }

  currentRevision(key: string): number | undefined {
    return this.state.revisions[key];
  }

  size(): number {
    return this.state.events.length;
  }

  /**
   * Oldest pending events that share the oldest event's session, in insertion
   * order, skipping sessions in `excludeSessionIds` when picking that session.
   */
  peekBatchBySession(
    limit: number,
    excludeSessionIds: ReadonlySet<string> = new Set()
  ): AttentionEvent[] {
    const first = this.state.events.find(
      (event) => !excludeSessionIds.has(event.sessionId)
    );
    if (!first) {
      return [];
    }
    const batch: AttentionEvent[] = [];
    for (const event of this.state.events) {
      if (event.sessionId !== first.sessionId) {
        continue;
      }
      batch.push(event);
      if (batch.length >= limit) {
        break;
      }
    }
    return batch;
  }

  append(event: AttentionEvent): Promise<void> {
    if (!this.state.events.some((queued) => queued.eventId === event.eventId)) {
      this.state.events.push(event);
    }
    const key = revisionKeyFor(event);
    this.state.revisions[key] = Math.max(
      this.state.revisions[key] ?? -1,
      event.sourceRevision
    );
    pruneRevisions(this.state.revisions, this.maxRevisions, key);
    countDropped(
      dropSupersededRequests(this.state.events, event, key),
      AttentionEventDropReason.Superseded
    );
    this.recordEvictions(evictOverCapacity(this.state.events, this.maxEvents));

    return this.persist((store) => {
      if (!store.events.some((queued) => queued.eventId === event.eventId)) {
        store.events.push(persistedEvent(event));
      }
      store.revisions[key] = Math.max(
        store.revisions[key] ?? -1,
        event.sourceRevision
      );
      pruneRevisions(store.revisions, this.maxRevisions, key);
      dropSupersededRequests(store.events, event, key);
      evictOverCapacity(store.events, this.maxEvents);
      return true;
    });
  }

  /**
   * Counts evictions as they happen and warns about them at most once per
   * `ATTENTION_OUTBOX_EVICTION_LOG_INTERVAL_MS` (sooner past
   * `ATTENTION_OUTBOX_EVICTION_LOG_MAX_COUNT`): an outbox at capacity evicts
   * on every append, and one line per append is what hid the few sessions
   * behind hundreds of thousands of evictions a day. The first eviction after
   * a quiet period is reported at once.
   */
  private recordEvictions(evicted: readonly AttentionEvent[]): void {
    if (evicted.length === 0) {
      return;
    }
    countDropped(evicted, AttentionEventDropReason.Evicted);
    const tally = this.evictions;
    for (const event of evicted) {
      tally.count += 1;
      tally.byRequestKind[event.requestKind] =
        (tally.byRequestKind[event.requestKind] ?? 0) + 1;
      if (tally.sessionIds.size < ATTENTION_OUTBOX_EVICTION_LOG_MAX_SESSIONS) {
        tally.sessionIds.add(event.sessionId);
      }
    }
    const now = this.now();
    if (
      now - this.evictionsLoggedAt <
        ATTENTION_OUTBOX_EVICTION_LOG_INTERVAL_MS &&
      tally.count < ATTENTION_OUTBOX_EVICTION_LOG_MAX_COUNT
    ) {
      return;
    }
    logWarn('[Daemon] Attention evicted events over capacity', {
      count: tally.count,
      totalCount: this.state.events.length,
      type: describeHistogram(Object.entries(tally.byRequestKind)),
      sessionIds: [...tally.sessionIds],
    });
    this.evictions = emptyEvictionTally();
    this.evictionsLoggedAt = now;
  }

  /** Removes events the backend acknowledged (accepted or duplicate). */
  ack(eventIds: readonly string[]): Promise<void> {
    return this.remove(eventIds);
  }

  /** Removes events that will never be retried (rejected or non-retryable failure). */
  drop(eventIds: readonly string[]): Promise<void> {
    return this.remove(eventIds);
  }

  private remove(eventIds: readonly string[]): Promise<void> {
    if (eventIds.length === 0) {
      return this.writeChain;
    }
    const ids = new Set(eventIds);
    this.state.events = removeEvents(this.state.events, ids);
    return this.persist((store) => {
      const before = store.events.length;
      store.events = removeEvents(store.events, ids);
      return store.events.length !== before;
    });
  }

  private persist(
    mutator: (store: AttentionOutboxFile) => boolean
  ): Promise<void> {
    const run = async (): Promise<void> => {
      try {
        await mutateJsonFileAtomic(
          this.storePath,
          this.backupPath,
          isOutboxFile,
          emptyOutboxFile,
          mutator
        );
      } catch (error) {
        logWarn('[Daemon] Attention failed to persist outbox', {
          cause: error,
        });
      }
    };
    this.writeChain = this.writeChain.then(run);
    return this.writeChain;
  }
}
