import { AttentionRequestKind } from '@factory/common/api/inbox';
import { logWarn } from '@factory/logging';
import {
  loadJsonFileWithBackup,
  mutateJsonFileAtomic,
} from '@factory/runtime/json-store';
import { buildInboxDedupeKey } from '@factory/utils/inbox';

import {
  ATTENTION_OUTBOX_FILE_VERSION,
  ATTENTION_OUTBOX_MAX_EVENTS,
  ATTENTION_OUTBOX_MAX_REVISIONS,
} from './constants';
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
 * events before touching anything actionable. Returns how many were removed.
 */
function evictOverCapacity(
  events: AttentionEvent[],
  maxEvents: number
): number {
  let overflow = events.length - maxEvents;
  if (overflow <= 0) {
    return 0;
  }
  const evicted = overflow;
  for (let index = 0; index < events.length && overflow > 0;) {
    if (INFORMATIONAL_REQUEST_KINDS.has(events[index]!.requestKind)) {
      events.splice(index, 1);
      overflow -= 1;
    } else {
      index += 1;
    }
  }
  if (overflow > 0) {
    events.splice(0, overflow);
  }
  return evicted;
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

  constructor(
    private readonly storePath: string,
    options: AttentionOutboxOptions = {}
  ) {
    this.backupPath = `${storePath}.bak`;
    this.maxEvents = options.maxEvents ?? ATTENTION_OUTBOX_MAX_EVENTS;
    this.maxRevisions = options.maxRevisions ?? ATTENTION_OUTBOX_MAX_REVISIONS;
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
    const evictedCount = evictOverCapacity(this.state.events, this.maxEvents);
    if (evictedCount > 0) {
      logWarn('[Daemon] Attention evicted events over capacity', {
        count: evictedCount,
        totalCount: this.state.events.length,
      });
    }

    return this.persist((store) => {
      if (!store.events.some((queued) => queued.eventId === event.eventId)) {
        store.events.push(event);
      }
      store.revisions[key] = Math.max(
        store.revisions[key] ?? -1,
        event.sourceRevision
      );
      pruneRevisions(store.revisions, this.maxRevisions, key);
      evictOverCapacity(store.events, this.maxEvents);
      return true;
    });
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
