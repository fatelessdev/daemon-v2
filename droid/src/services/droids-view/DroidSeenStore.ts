import { logWarn } from '@factory/logging';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import { mutateJsonFileAtomicSync } from '@factory/runtime/json-store';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import {
  DROIDS_SEEN_FILE_NAME,
  DROIDS_SEEN_FORMAT_VERSION,
  DROIDS_SEEN_MAX_ENTRIES,
} from '@/services/droids-view/constants';
import {
  SeenEntrySchema,
  SeenFileSchema,
  StoredSeenFileSchema,
} from '@/services/droids-view/schemas';
import type { DroidSeenSnapshot } from '@/services/droids-view/types';
import { createChangeSignal } from '@/utils/changeSignal';

import type { z } from 'zod';

type SeenFile = z.infer<typeof SeenFileSchema>;

type StoredSeenFile = z.infer<typeof StoredSeenFileSchema>;

const isStoredSeenFile = (data: unknown): data is StoredSeenFile =>
  StoredSeenFileSchema.safeParse(data).success;

/**
 * Whether this build may write `file`. Up to this build's version, the
 * stored schema admits only files in this build's layout.
 */
function isWritable(file: StoredSeenFile): file is SeenFile {
  return file.version <= DROIDS_SEEN_FORMAT_VERSION;
}

function readEntry(entry: unknown) {
  const parsed = SeenEntrySchema.safeParse(entry);
  return parsed.success ? parsed.data : undefined;
}

function toSeen(file: SeenFile): Map<string, number> {
  const seen = new Map<string, number>();
  for (const [sessionId, entry] of Object.entries(file.sessions)) {
    const at = readEntry(entry)?.at;
    if (at !== undefined) seen.set(sessionId, at);
  }
  return seen;
}

/**
 * Keeps the most recently seen entries. Dropped droids stay seen because the
 * baseline moves up to the newest of them. Entries this build can't read
 * have no time to rank by and are kept.
 */
function pruneSessions(file: SeenFile): void {
  if (Object.keys(file.sessions).length <= DROIDS_SEEN_MAX_ENTRIES) return;
  const ranked = Object.entries(file.sessions)
    .flatMap(([sessionId, entry]) => {
      const at = readEntry(entry)?.at;
      return at === undefined ? [] : [{ sessionId, at }];
    })
    .sort((left, right) => right.at - left.at);
  for (const { sessionId, at } of ranked.slice(DROIDS_SEEN_MAX_ENTRIES)) {
    delete file.sessions[sessionId];
    file.baselineAt = Math.max(file.baselineAt, at);
  }
}

/**
 * When each droid was last on screen, saved under the Factory home so it
 * outlasts the TUI. A droid is new when its last activity is later than
 * that. The file is read on first use. Marks are saved together once the
 * current task ends, merged under a file lock into what is on disk, keeping
 * the later time per droid, so TUIs running side by side never undo each
 * other's marks and each save takes in the others'. Disk failures leave the
 * list without new marks rather than failing the view.
 */
export class DroidSeenStore {
  private snapshot: DroidSeenSnapshot | undefined;

  private saveQueued = false;

  private readonly changes = createChangeSignal('DroidSeenStore');

  private readonly filePath: string;

  private readonly backupPath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.backupPath = `${filePath}.bak`;
  }

  readonly subscribe = this.changes.subscribe;

  readonly getSnapshot = (): DroidSeenSnapshot => {
    this.snapshot ??= this.load();
    return this.snapshot;
  };

  /**
   * Records the droid as seen now, while it is on screen. Its
   * `lastActivityAt` counts too, in case its clock reads ahead of this
   * machine's. Times only move forward.
   */
  markSeen(sessionId: string, lastActivityAt: number): void {
    const current = this.getSnapshot();
    const at = Math.max(lastActivityAt, Date.now());
    if (at <= (current.seen.get(sessionId) ?? current.baselineAt)) return;
    this.snapshot = {
      baselineAt: current.baselineAt,
      seen: new Map(current.seen).set(sessionId, at),
    };
    this.changes.notify();
    if (this.saveQueued) return;
    this.saveQueued = true;
    queueMicrotask(() => {
      this.saveQueued = false;
      this.save();
    });
  }

  private load(): DroidSeenSnapshot {
    // The first run, a file past repair, or a newer build's file this build
    // can't read: droids listed so far count as seen. The baseline is saved
    // unless a newer build owns the file.
    const fresh: SeenFile = {
      version: DROIDS_SEEN_FORMAT_VERSION,
      baselineAt: Date.now(),
      sessions: {},
    };
    let file: StoredSeenFile = fresh;
    try {
      file = mutateJsonFileAtomicSync<StoredSeenFile>(
        this.filePath,
        this.backupPath,
        isStoredSeenFile,
        () => fresh,
        (store) => store === fresh
      );
    } catch (error) {
      logWarn('[DroidsView] Could not load the seen droids file', {
        reason: getErrorKind(error),
      });
    }
    const parsed = SeenFileSchema.safeParse(file);
    const readable = parsed.success ? parsed.data : fresh;
    return { baselineAt: readable.baselineAt, seen: toSeen(readable) };
  }

  /** Merges every mark into the file on disk and takes in what others wrote. */
  private save(): void {
    const current = this.getSnapshot();
    let file: StoredSeenFile;
    try {
      file = mutateJsonFileAtomicSync<StoredSeenFile>(
        this.filePath,
        this.backupPath,
        isStoredSeenFile,
        () => ({
          version: DROIDS_SEEN_FORMAT_VERSION,
          baselineAt: current.baselineAt,
          sessions: {},
        }),
        (store) => {
          if (!isWritable(store)) return false;
          let changed = false;
          for (const [sessionId, at] of current.seen) {
            const stored = store.sessions[sessionId];
            const existing = readEntry(stored);
            // An entry this build can't read is a newer build's to change.
            if (stored !== undefined && !existing) continue;
            if (at <= (existing?.at ?? store.baselineAt)) continue;
            store.sessions[sessionId] = { ...existing, at };
            changed = true;
          }
          pruneSessions(store);
          return changed;
        }
      );
    } catch (error) {
      logWarn('[DroidsView] Could not save the seen droids file', {
        reason: getErrorKind(error),
      });
      return;
    }
    const parsed = SeenFileSchema.safeParse(file);
    if (parsed.success) this.takeIn(parsed.data);
  }

  /** Adds marks other TUIs saved to this one's, keeping the later time. */
  private takeIn(file: SeenFile): void {
    const current = this.getSnapshot();
    const baselineAt = Math.max(current.baselineAt, file.baselineAt);
    const seen = new Map<string, number>();
    for (const marks of [toSeen(file), current.seen]) {
      for (const [sessionId, at] of marks) {
        if (at > (seen.get(sessionId) ?? baselineAt)) seen.set(sessionId, at);
      }
    }
    const unchanged =
      baselineAt === current.baselineAt &&
      seen.size === current.seen.size &&
      [...seen].every(([sessionId, at]) => current.seen.get(sessionId) === at);
    if (unchanged) return;
    this.snapshot = { baselineAt, seen };
    this.changes.notify();
  }
}

let store: DroidSeenStore | undefined;

export function getDroidSeenStore(): DroidSeenStore {
  store ??= new DroidSeenStore(
    getFactoryHomeOperationalPath('state', DROIDS_SEEN_FILE_NAME)
  );
  return store;
}
