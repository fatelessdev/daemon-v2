import fs from 'fs';
import path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logInfo, logWarnOnce } from '@factory/logging';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorKind } from '@factory/utils/errors';
import { sleep } from '@factory/utils/time';

import { getFactoryHome } from '../../cli/src';
import { getFlag } from '../../feature-flags/src';
import { defaultCachePath, openIndexCache } from './cache';
import {
  APPEND_REFRESH_DELAY_MS,
  DELIBERATE_BUSY_TIMEOUT_MS,
  INTEGRITY_CHECK_MAX_AGE_MS,
  MUTATION_RETRY_DELAY_MS,
  MUTATION_RETRY_MAX_DELAY_MS,
  OPPORTUNISTIC_BUSY_TIMEOUT_MS,
  REFRESH_LEASE_MS,
  SQLITE_SIDECAR_SUFFIXES,
} from './constants';
import {
  bestEffort,
  configureSqliteLibrary,
  databaseFailureMetadata,
  isBusyDatabaseError,
  loggableSessionId,
  openSqliteSnapshot,
  quarantineDatabase,
} from './driver';
import {
  DatabaseFailure,
  QuarantineOperation,
  QuarantineOutcome,
  RefreshPace,
  SessionIndexStatus,
} from './enums';
import { needsBackfillSince } from './ingest';
import { createSessionIndexStore } from './record';
import { configureRipgrep, emptySearchResult, searchSessions } from './search';
import { semanticSearchResult } from './semantic';
import { embeddingPermitted } from './vectors';

import type {
  SessionAppendFacts,
  SessionIndexAvailability,
  SessionIndexStore,
  SessionMutationFacts,
  SessionSettingsMutationFacts,
  SessionIndexUploadScope,
  SessionSearchOptions,
  SessionSearchResult,
  SessionSearchScope,
  SessionSemanticSearchOptions,
  SessionSemanticSearchResult,
} from './types';

/**
 * The single process-level entry point to the session index.
 *
 * Nothing else may open the file. A second open would get its own connection
 * and its own answer to a corrupt file, so the rule is:
 * add a query here, not a second open. This is the same discipline the ESLint ban
 * in `packages/runtime/.eslintrc.js` enforces one level down, where `driver.ts`
 * is the only module allowed to name a SQLite module.
 *
 * The index is a cache over the transcripts, and the transcripts on disk
 * remain the truth. No failure below propagates into a session: a write that
 * fails is left to the next refresh, and a listing that cannot read the index
 * rejects, since there is no other listing to fall back to.
 */

/** Resolved once per process, under the Factory config dir. */
export function sessionIndexCachePath(): string {
  return defaultCachePath(path.join(getFactoryHome(), getFactoryDirName()));
}

/**
 * The directory every indexed transcript lives under, which is what turns a
 * stored `project_key` back into a path. Resolved here rather than inside
 * `record.ts` because the Factory home is process-level state and that module is
 * deliberately free of it.
 */
function sessionsDirectoryPath(): string {
  return path.join(getFactoryHome(), getFactoryDirName(), 'sessions');
}

/**
 * Whether local session search answers from the session index: the one check
 * every search caller and entry point makes, and the gate on refreshes
 * building and extending each session's search projection (its spans and
 * term filter, and the embeddings that follow them). Off, the search entry
 * points answer nothing, refreshes build nothing and schedule no rebuild;
 * what is built stays, except that a refresh advancing a session's transcript
 * deletes its term filter. A gate that cannot be read is off.
 */
export function isSessionIndexSearchEnabled(): boolean {
  try {
    return getFlag(FactoryFeatureFlags.SessionIndexSearch);
  } catch (error) {
    logWarnOnce(
      'session-index-search-gate-unreadable',
      'Could not read the session index search gate; local search is off',
      { source: 'session-index', reason: getErrorKind(error) }
    );
    return false;
  }
}

let opened: Promise<SessionIndexAvailability> | undefined;
let settled: SessionIndexAvailability | undefined;
let scheduled: NodeJS.Timeout | undefined;

/**
 * How long a failed open stays the answer, so a user who frees disk space or
 * fixes a permission does not have to restart.
 */
const FAILED_OPEN_RETRY_MS = 10_000;
let failedAt: number | undefined;

/**
 * What the host's startup is still waiting on, while it waits; see
 * {@link configureSessionIndexHost}. Host configuration rather than index
 * state, so a close leaves it alone.
 */
let openGate: Promise<void> | undefined;

/**
 * How the host rebuilds an index that no refresh has covered; see
 * {@link configureSessionIndexHost}. Host configuration, so a close leaves it
 * alone.
 */
let rebuildHost: (() => void) | undefined;

/**
 * Whether an append schedules a re-read of its session; see
 * {@link configureSessionIndexHost}. Host configuration, so a close leaves it
 * alone.
 */
let refreshesAppendedSessions = false;

/**
 * One pending re-read per appended transcript, restarted by each append so it
 * runs once the session has been quiet for {@link APPEND_REFRESH_DELAY_MS}.
 */
const appendRefreshes = new Map<string, NodeJS.Timeout>();

function clearAppendRefreshes(): void {
  for (const timer of appendRefreshes.values()) clearTimeout(timer);
  appendRefreshes.clear();
}

/**
 * When this process last asked its host for a rebuild. A rebuild holds the
 * refresh lease while it runs, so asking again within one lease period would
 * only start a refresh that finds the lease taken.
 */
let lastRebuildRequestAt: number | undefined;

/**
 * The inode each store's file had when it opened, and when this process last
 * compared it with the path; see {@link isStoreReplaced}.
 */
const storeInodes = new WeakMap<SessionIndexStore, number | undefined>();
let lastReplacementCheckAt = 0;
const REPLACEMENT_CHECK_INTERVAL_MS = 1_000;

/** The background refresh in flight, joined by any call made meanwhile. */
let backgroundRefresh: Promise<void> | undefined;

/**
 * Which round of open/close the state above belongs to. Bumped by every close.
 *
 * An open is asynchronous and a close is not, so a close can land between the
 * two halves of an open and leave the second half writing into state the close
 * has already reset. Without a generation to compare against, that second half
 * republished `settled` as ready and re-registered the exit listener, and the
 * close's own continuation then closed that very handle: `readySessionIndexStore`
 * went on handing out a closed store whose reads throw and whose writes drop
 * every row, and because it was not undefined the mutation path never asked for
 * another open. Daemon shutdown is exactly a close during a possible in-flight
 * open, so this is not a theoretical ordering.
 */
let generation = 0;

/**
 * Mutations reported before the store was open, or refused by it for a reason
 * that passes with time, keyed by session so the latest facts for a session
 * replace the earlier ones. Replayed into the store the moment it opens or the
 * retry comes due ({@link scheduleHeldRetry}), written out by
 * {@link closeSessionIndex}, and dropped if the open settles as anything but
 * ready.
 *
 * Without this the first mutations of every process were lost: the mutation
 * path cannot wait for the open, so it asked for one and returned. That was
 * tolerable while nothing read the rows before the daemon's next refresh. An
 * indexed picker reads them at once, and a picker that opens a store carrying
 * a covering refresh marker from an earlier run trusts it — so a session this
 * process created or appended to before its first listing would be missing or
 * stale, in a way the transcript on disk could have answered.
 *
 * Bounded because a process that never gets to open — the file unwritable —
 * must not accumulate facts forever. The bound is far above what
 * any process reports in the few loop turns before its scheduled open runs.
 */
const heldMutations = new Map<string, SessionMutationFacts>();
/**
 * Settings mutations held the same way, apart from {@link heldMutations}
 * because they cannot create a row: replayed after them, they update the rows
 * those create.
 */
const heldSettingsMutations = new Map<string, SessionSettingsMutationFacts>();
/**
 * Appends held the same way, summed per session, and replayed after both of
 * the above so a row a held mutation creates takes them too.
 */
const heldAppends = new Map<string, SessionAppendFacts>();
const HELD_MUTATIONS_CAP = 256;

/** `facts` added to what is already held for the session. */
function withHeldAppend(facts: SessionAppendFacts): SessionAppendFacts {
  const held = heldAppends.get(facts.sessionId);
  if (held === undefined) return facts;
  return {
    sessionId: facts.sessionId,
    lineEnds: [...held.lineEnds, ...facts.lineEnds],
    modifiedTimeMs: Math.max(held.modifiedTimeMs, facts.modifiedTimeMs),
    userVisible: held.userVisible || facts.userVisible,
  };
}

function holdMutation<Facts extends { readonly sessionId: string }>(
  held: Map<string, Facts>,
  facts: Facts
): void {
  held.delete(facts.sessionId);
  held.set(facts.sessionId, facts);
  if (held.size <= HELD_MUTATIONS_CAP) return;
  const oldest = held.keys().next().value;
  if (oldest !== undefined) held.delete(oldest);
  // Once per process: a process that reaches the cap is holding through a
  // peer's long migration or refresh while it writes to many sessions, and
  // the rows it drops here stay missing until the daemon's next refresh.
  logWarnOnce(
    'session-index-held-mutations-cap',
    'Dropped the oldest held session mutation at the cap',
    {
      source: 'session-index',
      state: 'held-mutations-cap',
      count: HELD_MUTATIONS_CAP,
    }
  );
}

/**
 * Transcripts {@link noteSessionFilesChanged} and
 * {@link noteSessionFilesReplaced} were told about before the store was open,
 * re-read or dropped once it opens; the value is whether the files were
 * removed or replaced whole. Held for the reason mutations are: a store that opens covered from
 * an earlier run would otherwise keep the row as it was until the next
 * refresh. Bounded like them, and cleared with them.
 */
const heldSessionFiles = new Map<string, boolean>();

/**
 * The held-file replay in flight, shared by startup and retries. The set can
 * be empty while its rereads still run, so search must also see this promise.
 */
let replayingSessionFiles: Promise<boolean> | undefined;

/**
 * A replacement held once stays one: it reads a copy that is back from its
 * first line, so it also covers a change noted after it.
 */
function holdSessionFile(transcriptPath: string, replaced: boolean): void {
  const wasReplaced = heldSessionFiles.get(transcriptPath);
  if (
    wasReplaced === undefined &&
    heldSessionFiles.size >= HELD_MUTATIONS_CAP
  ) {
    return;
  }
  heldSessionFiles.set(transcriptPath, replaced || wasReplaced === true);
}

/** Never rejects; false when refused for a reason that passes with time. */
function writeSessionFile(
  store: SessionIndexStore,
  transcriptPath: string,
  replaced: boolean,
  skipIfMoved = false
): Promise<boolean> {
  return replaced
    ? store.forgetSession(transcriptPath)
    : store.refreshSession(transcriptPath, skipIfMoved);
}

/**
 * Awaited by the open that replays them, so a caller joining that open, a
 * listing or a daemon write, sees the rows re-read. True when a re-read was
 * refused and held again, for the caller to schedule the retry.
 */
function replayHeldSessionFiles(store: SessionIndexStore): Promise<boolean> {
  if (replayingSessionFiles !== undefined) return replayingSessionFiles;
  const held = [...heldSessionFiles];
  heldSessionFiles.clear();
  const replay = Promise.all(
    held.map(([transcriptPath, replaced]) =>
      writeSessionFile(store, transcriptPath, replaced)
    )
  ).then((landed) => {
    const refused = held.filter((_, index) => !landed[index]);
    for (const [transcriptPath, replaced] of refused) {
      holdSessionFile(transcriptPath, replaced);
    }
    return heldSessionFiles.size > 0;
  });
  replayingSessionFiles = replay;
  const clearReplay = () => {
    if (replayingSessionFiles === replay) replayingSessionFiles = undefined;
  };
  void replay.then(clearReplay, clearReplay);
  return replay;
}

/**
 * The pending retry of held writes a store refused, and the pause before the
 * next one; see {@link MUTATION_RETRY_DELAY_MS}. While one is pending, new
 * writes join the held ones instead of each paying the busy wait against the
 * same peer, and the retry writes the latest facts per session.
 */
let retryTimer: NodeJS.Timeout | undefined;
let retryDelayMs = MUTATION_RETRY_DELAY_MS;

function clearHeldMutations(): void {
  heldMutations.clear();
  heldSettingsMutations.clear();
  heldAppends.clear();
  heldSessionFiles.clear();
  if (retryTimer !== undefined) clearTimeout(retryTimer);
  retryTimer = undefined;
  retryDelayMs = MUTATION_RETRY_DELAY_MS;
}

function hasHeldWrites(): boolean {
  return (
    heldMutations.size > 0 ||
    heldSettingsMutations.size > 0 ||
    heldAppends.size > 0 ||
    heldSessionFiles.size > 0 ||
    replayingSessionFiles !== undefined
  );
}

/**
 * A later report from this process carries summary fields at least as fresh
 * as an earlier held one that read the summary, so replacing that one must
 * not demote the replay to a write that keeps the row's.
 */
function keepingHeldSummaryRead(
  facts: SessionMutationFacts
): SessionMutationFacts {
  const held = heldMutations.get(facts.sessionId);
  if (held?.summaryRead !== true || facts.summaryRead) return facts;
  // The summary fields a producer keeps no copy of come from the held report
  // that read them; the rest are the producer's own and as fresh.
  return {
    ...facts,
    summaryRead: true,
    hostId: held.hostId,
    parent: held.parent,
    callingSessionId: held.callingSessionId,
    callingToolUseId: held.callingToolUseId,
  };
}

/**
 * Hold a mutation, dropping the appends held for its session: they were
 * reported before it, so the mutation's count, the producer's own total,
 * already includes them, and replaying them after it would count them twice.
 * Appends reported after it are held again and replay after it.
 */
function holdSessionMutation(facts: SessionMutationFacts): void {
  heldAppends.delete(facts.sessionId);
  holdMutation(heldMutations, keepingHeldSummaryRead(facts));
}

/**
 * Write everything held, one transaction per kind, and hold again whatever
 * the store refused for a reason that passes with time. True when something
 * was held again, for the caller to schedule the retry.
 */
function replayHeldMutations(store: SessionIndexStore): boolean {
  const held = [...heldMutations.values()];
  const heldSettings = [...heldSettingsMutations.values()];
  const appends = [...heldAppends.values()];
  // Not the held session files: those are re-read once the open is known to
  // have survived these writes; see `replayHeldSessionFiles`.
  heldMutations.clear();
  heldSettingsMutations.clear();
  heldAppends.clear();
  if (held.length === 0 && heldSettings.length === 0 && appends.length === 0) {
    return false;
  }
  // One transaction for each kind of burst. Row by row, a replay of more rows
  // than `WAL_CHECKPOINT_WRITE_CAP` would have the tail declined, since nothing
  // yields between the rows for the scheduled checkpoint to run. Settings and
  // appends go only after the rows they update have landed. A burst that fails
  // for any other reason is left to the next refresh, like any other missed
  // row: retrying it would meet the same failure.
  let rowsLanded = false;
  let settingsLanded = false;
  let appendsLanded = false;
  const completed = bestEffort(
    'session-index-replay-failed',
    'Could not replay the held session mutations',
    () => {
      rowsLanded = store.recordMutations(held);
      settingsLanded =
        rowsLanded && store.recordSettingsMutations(heldSettings);
      appendsLanded = rowsLanded && store.recordAppends(appends);
    }
  );
  if (!completed || (rowsLanded && settingsLanded && appendsLanded)) {
    retryDelayMs = MUTATION_RETRY_DELAY_MS;
    return false;
  }
  if (!rowsLanded) {
    for (const facts of held) holdMutation(heldMutations, facts);
  }
  if (!settingsLanded) {
    for (const facts of heldSettings) {
      holdMutation(heldSettingsMutations, facts);
    }
  }
  if (!appendsLanded) {
    for (const facts of appends) holdMutation(heldAppends, facts);
  }
  retryDelayMs = Math.min(retryDelayMs * 2, MUTATION_RETRY_MAX_DELAY_MS);
  return true;
}

/**
 * Close the handle and forget the memoized outcome.
 *
 * Writes what is held first. A write still waiting on its retry is often its
 * session's final state, and an exiting process runs no timers, so this is its
 * last chance; one attempt and no more, and what the store still refuses is
 * left to the next refresh. A store that must not take those writes closes
 * through {@link closeSessionIndexDroppingHeld} instead.
 *
 * Closes whatever has already opened *synchronously*, and only falls back to a
 * promise for a handle still in flight. That split is the whole point: the main
 * caller is a `process.once('exit')` listener, and an exiting process runs no
 * microtasks, so a close deferred behind `.then` never happens at all. Left that
 * way it takes the write-ahead log with it: the log survives a process that had,
 * on paper, closed the database.
 */
export function closeSessionIndex(): void {
  // First, while the store is still the open one: a write that meets
  // corruption here closes it through the recovery, and what follows then
  // finds nothing left to close.
  const heldFor = settled?.kind === 'ready' ? settled.store : undefined;
  if (
    heldFor !== undefined &&
    (heldMutations.size > 0 ||
      heldSettingsMutations.size > 0 ||
      heldAppends.size > 0)
  ) {
    // Writes the log cap declined are among the held, and the drain that
    // would reopen the budget is unref'd, so an exiting process never runs it.
    bestEffort(
      'session-index-close-checkpoint-failed',
      'Could not drain the session index log before writing the held rows',
      () => {
        heldFor.checkpoint();
      }
    );
    replayHeldMutations(heldFor);
  }
  // Paired with the registration in `openOnce`, which adds one listener per
  // successful open. Without this an open/close cycle leaves the listener behind
  // and the next open adds another, so a process that reopens the index warns
  // about a leak and then closes an already-closed store on the way out. A
  // no-op when the exit listener is what called us, since `once` has already
  // removed it by then.
  process.removeListener('exit', closeSessionIndex);
  // Before anything is read, so an open that resolves later cannot mistake
  // itself for the current one; see {@link generation}.
  generation += 1;
  const pending = opened;
  const openStore = settled?.kind === 'ready' ? settled.store : undefined;
  if (scheduled !== undefined) clearTimeout(scheduled);
  scheduled = undefined;
  settled = undefined;
  opened = undefined;
  failedAt = undefined;
  replayingSessionFiles = undefined;
  clearHeldMutations();
  clearAppendRefreshes();

  openStore?.close();

  // A promise only where there is no handle yet, which is an open still in flight
  // and therefore not an exiting process's problem.
  if (openStore === undefined && pending !== undefined) {
    void pending.then((availability) => {
      if (availability.kind === 'ready') availability.store.close();
    });
  }
}

/**
 * Close without writing what is held: for a store whose file was replaced or
 * damaged, so the held writes belong to a file this process no longer writes
 * to.
 */
function closeSessionIndexDroppingHeld(): void {
  clearHeldMutations();
  closeSessionIndex();
}

/**
 * Whether the path no longer holds the file this store opened.
 *
 * Quarantine renames the file, and every other process keeps its handle on
 * the renamed inode: its writes land in the quarantined copy and its listings
 * read the damage. An `lstat` is the only way to learn that without an
 * error to prompt it, and it is cheap, but it is still a syscall on the
 * mutation path, so it runs at most once per interval. A failed `lstat` is no
 * evidence of a replacement and keeps the store.
 */
function isStoreReplaced(store: SessionIndexStore): boolean {
  const now = Date.now();
  if (now - lastReplacementCheckAt < REPLACEMENT_CHECK_INTERVAL_MS) {
    return false;
  }
  lastReplacementCheckAt = now;
  const inode = storeInodes.get(store);
  if (inode === undefined) return false;
  try {
    const current = fs.lstatSync(sessionIndexCachePath(), {
      throwIfNoEntry: false,
    });
    return current?.ino !== inode;
  } catch (error) {
    logWarnOnce(
      'session-index-replacement-check-failed',
      'Could not check whether the session index file was replaced',
      databaseFailureMetadata(error)
    );
    return false;
  }
}

/**
 * The open cache, or undefined when there is not one yet. Never starts an open.
 *
 * This is what an interactive caller uses. `getSessionIndex` returns a promise
 * whose first resolution runs the migrations, so awaiting it from the session
 * path is exactly the blocking first open this exists to avoid; a caller that
 * cannot afford to wait asks whether the work is already done and moves on.
 */
export function readySessionIndexStore(): SessionIndexStore | undefined {
  const store = settled?.kind === 'ready' ? settled.store : undefined;
  if (store === undefined) return undefined;
  if (isStoreReplaced(store)) {
    // A peer quarantined the file this handle still reads and writes. Closed
    // so the next open reads the path, and the fresh file's missing coverage
    // asks for its rebuild.
    closeSessionIndexDroppingHeld();
    return undefined;
  }
  return store;
}

/**
 * Replay the held writes once {@link retryDelayMs} has passed, into whatever
 * store is open then. None means the open is still to come, which replays
 * them, or the store was closed, which dropped them.
 */
function scheduleHeldRetry(): void {
  if (retryTimer !== undefined) return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    const store = readySessionIndexStore();
    if (store === undefined) return;
    if (replayHeldMutations(store)) scheduleHeldRetry();
    if (heldSessionFiles.size === 0) return;
    void replayHeldSessionFiles(store).then((reheld) => {
      if (!reheld) {
        if (!hasHeldWrites()) retryDelayMs = MUTATION_RETRY_DELAY_MS;
        return;
      }
      retryDelayMs = Math.min(retryDelayMs * 2, MUTATION_RETRY_MAX_DELAY_MS);
      scheduleHeldRetry();
    });
  }, retryDelayMs);
  // A pending retry must not hold a short-lived `droid exec` open; the close
  // on exit writes what is still held.
  retryTimer.unref();
}

/**
 * Whether this file needs the host's rebuild: no refresh has covered it, the
 * last covering refresh predates a migration's backfill, or no integrity check
 * has vouched for it recently. The last two are what let a host that only
 * lists get a backfill or a check where only an older daemon runs, because
 * that daemon does neither and keeps the file covered.
 */
function needsRebuild(store: SessionIndexStore): boolean {
  try {
    if (store.lastFullRefreshAtMs() === undefined) return true;
    if (needsBackfillSince(store.lastFullRefreshSchemaVersion())) return true;
    const checkedAt = store.lastIntegrityCheckAtMs();
    return (
      checkedAt === undefined ||
      Date.now() - checkedAt >= INTEGRITY_CHECK_MAX_AGE_MS
    );
  } catch (error) {
    // A store that cannot read its own markers is not one to rebuild from
    // here; the failure surfaces on its next read.
    logWarnOnce(
      'session-index-coverage-read-failed',
      'Could not read the session index coverage marker',
      databaseFailureMetadata(error)
    );
    return false;
  }
}

/**
 * Ask the host to rebuild an index that needs it (see {@link needsRebuild}):
 * a fresh file, one a migration marked for re-reading, the file a quarantine
 * left behind, or one no recent integrity check has vouched for. The indexed
 * listing serves an uncovered file as it fills, so something has to fill it.
 * The host decides where the refresh runs; none of it may run on the thread
 * that renders the TUI.
 *
 * At most once per lease period unless `force`: a quarantine that has just
 * moved the file forces it, because a rebuild requested earlier may be
 * refreshing the file that was moved.
 */
function askForRebuild({ force = false }: { force?: boolean } = {}): void {
  if (rebuildHost === undefined) return;
  const now = Date.now();
  if (
    !force &&
    lastRebuildRequestAt !== undefined &&
    now - lastRebuildRequestAt < REFRESH_LEASE_MS
  ) {
    return;
  }
  try {
    lastRebuildRequestAt = now;
    rebuildHost();
  } catch (error) {
    // The kind only: a host that spawns a process throws errors that name the
    // executable's path.
    logWarnOnce(
      'session-index-rebuild-request-failed',
      'Could not request a session index rebuild',
      {
        source: 'session-index',
        state: 'rebuild-request-failed',
        reason: getErrorKind(error),
      }
    );
  }
}

/**
 * How many times this process has quarantined the file after the open;
 * `refreshSessionIndexInBackground` compares before and after a refresh to
 * learn that the refresh met damage and the fresh file needs a pass.
 */
let recoveries = 0;

/**
 * Answer corruption found after the open: close the handle, quarantine the
 * file, and let the next open start over.
 *
 * The open already does this for a file it cannot read on the way in, but a
 * damaged page is only discovered by whatever first reads it, and that is as
 * likely to be a refresh, a listing or a mutation write weeks later as the
 * open.
 *
 * Only for the store that is current, and only for the file it opened. A stale
 * store reporting corruption after a close and reopen must not move the file
 * the new store is using, and neither may this one if a peer has replaced the
 * file since it opened; the inode recorded at open is what the quarantine
 * compares. Either way the store is closed and the next open reads the path.
 *
 * A move the filesystem refuses — Windows while a peer holds the file — leaves
 * the damaged file at the path. It is not memoized as a failure: listings
 * answer only from the index, so the next one pays a failed query and a
 * `quick_check` to try the move again, and the peer holding the file may have
 * let go.
 */
function recoverCorruptIndex(
  store: SessionIndexStore,
  inode: number | undefined,
  error: unknown,
  operation: QuarantineOperation
): void {
  if (readySessionIndexStore() !== store) return;
  closeSessionIndexDroppingHeld();
  const outcome = quarantineDatabase(
    sessionIndexCachePath(),
    inode,
    error,
    operation
  );
  // Only a move leaves a fresh file that needs a refresh; a file a peer has
  // already replaced is the peer's to fill.
  if (outcome === QuarantineOutcome.Moved) {
    recoveries += 1;
    askForRebuild({ force: true });
  }
}

/**
 * Why a permission failure happened, as far as `stat` can tell: the database
 * and its sidecars are all this user's and merely unwritable (`not-writable`:
 * a mode or an immutable flag), or one of them belongs to another account
 * (`owned-by-another-user`: a home that `sudo droid` or a service account has
 * also written into, which is what every field report of SQLITE_READONLY so
 * far turned out to be). The `-wal` and `-shm` count because SQLite fails the
 * same way on a sidecar it cannot write as on the main file. Undefined where
 * uids do not exist or nothing could be inspected. No uid is reported; the
 * comparison is.
 */
function unwritableFileSubtype(filePath: string): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const owners: number[] = [];
  bestEffort(
    'session-index-owner-check',
    'Could not inspect the session index file owner',
    () => {
      for (const suffix of ['', ...SQLITE_SIDECAR_SUFFIXES]) {
        const owner = fs.statSync(`${filePath}${suffix}`, {
          throwIfNoEntry: false,
        })?.uid;
        if (owner !== undefined) owners.push(owner);
      }
    }
  );
  if (owners.length === 0) return undefined;
  return owners.every((owner) => owner === uid)
    ? 'not-writable'
    : 'owned-by-another-user';
}

async function openCache(
  upgradeTimeoutMs: number
): Promise<SessionIndexAvailability> {
  // `openCache` is the memoized value every caller awaits, so it is not
  // allowed to reject.
  try {
    const cache = await openIndexCache({
      filePath: sessionIndexCachePath(),
      upgradeTimeoutMs,
    });
    // The only place the driver and the store meet. Everything the caller
    // receives from here on is typed operations; see {@link SessionIndexStore}.
    const store: SessionIndexStore = createSessionIndexStore(
      cache.driver,
      sessionsDirectoryPath(),
      cache.close,
      (error, operation) => {
        recoverCorruptIndex(store, cache.driver.inode, error, operation);
      },
      isSessionIndexSearchEnabled,
      hasHeldWrites
    );
    storeInodes.set(store, cache.driver.inode);
    return { kind: 'ready', store };
  } catch (error) {
    if (isBusyDatabaseError(error)) {
      // Not warned about at all. A peer holding the writer slot for an instant is
      // the expected shape of CLI-beside-daemon startup, it is retried rather than
      // memoized, and it self-heals — so it is not news. It was also actively
      // harmful to report: `logWarnOnce` deduplicates on the key alone, so this
      // outcome spent the key that a corrupt file or an unwritable home needed
      // later, and in a long-lived daemon "later" is the rest of the process.
      return { kind: 'unavailable', reason: SessionIndexStatus.Busy };
    }
    const failure = databaseFailureMetadata(error);
    const subtype =
      failure.reason === DatabaseFailure.Permission
        ? unwritableFileSubtype(sessionIndexCachePath())
        : undefined;
    // Once per *failure class*, not once per process: a corrupt file, a read-only
    // home and a device error are three different things an operator would act on
    // differently, and each has to survive the others having already happened.
    logWarnOnce(
      `session-index-unavailable:${failure.reason}`,
      'Session index unavailable; continuing without it',
      { ...failure, ...(subtype === undefined ? {} : { subtype }) }
    );
    return {
      kind: 'unavailable',
      reason: SessionIndexStatus.Failed,
      failure: failure.reason,
    };
  }
}

/**
 * Whether this outcome is worth asking about again right away.
 *
 * Only contention is. Everything else — corrupt, unwritable, no such path —
 * describes the file or the environment rather than the
 * instant we asked, so a second attempt would fail identically and the memo is
 * what keeps the feature from retrying on every session. A failed open is asked
 * about again after {@link FAILED_OPEN_RETRY_MS}. See {@link getSessionIndex}.
 */
function isRetryableOutcome(availability: SessionIndexAvailability): boolean {
  return (
    availability.kind === 'unavailable' &&
    availability.reason === SessionIndexStatus.Busy
  );
}

/**
 * The open this process shares, or undefined when the next caller must start
 * one: none has, or the one that did failed {@link FAILED_OPEN_RETRY_MS} ago.
 */
function currentOpen(): Promise<SessionIndexAvailability> | undefined {
  if (failedAt !== undefined && Date.now() - failedAt >= FAILED_OPEN_RETRY_MS) {
    return undefined;
  }
  return opened;
}

function openOnce(upgradeTimeoutMs: number): Promise<SessionIndexAvailability> {
  const current = currentOpen();
  if (current !== undefined) return current;
  failedAt = undefined;
  const openedFor = generation;
  opened = openCache(upgradeTimeoutMs).then((availability) => {
    // Publishing an open the current generation did not ask for would resurrect
    // state a close has already torn down. The handle itself is not leaked: the
    // close that bumped the generation kept this promise and closes whatever it
    // resolves to. Leaving `settled` and `opened` alone is what keeps the index
    // reopenable afterwards; see {@link generation}.
    if (openedFor !== generation) return availability;
    settled = availability;
    if (isRetryableOutcome(availability)) {
      // Dropping the memo lets the next `openOnce` start a fresh attempt.
      // `settled` keeps the busy outcome, which `readySessionIndexStore`
      // already reads as "no store". The next write would ask again, but a
      // turn's last append has no next write, so the held ones ask on a
      // timer, backing off like a refused write's retry. Not while the
      // startup gate is closed: it asks for the open when it settles.
      opened = undefined;
      if (hasHeldWrites() && scheduled === undefined) {
        scheduled = setTimeout(() => {
          scheduled = undefined;
          if (openGate === undefined && hasHeldWrites()) {
            void openOnce(OPPORTUNISTIC_BUSY_TIMEOUT_MS);
          }
        }, retryDelayMs);
        scheduled.unref();
        retryDelayMs = Math.min(retryDelayMs * 2, MUTATION_RETRY_MAX_DELAY_MS);
      }
      return availability;
    }
    if (availability.kind === 'ready') {
      // Close on the way out so the WAL is checkpointed by SQLite rather than
      // left for the next open to replay. Registered here rather than at module
      // load so a process that never opens the index adds no listener.
      process.once('exit', closeSessionIndex);
      // Before `settled` is observable to a reader: the memo is published
      // above, but nothing has yielded since, so the first listing after this
      // open sees the replayed rows.
      if (replayHeldMutations(availability.store)) scheduleHeldRetry();
      // A replayed write that met corruption has already closed this store
      // and quarantined its file. Every caller awaiting this open would
      // otherwise receive a closed store, so they get the reopened one.
      if (openedFor !== generation) return openOnce(upgradeTimeoutMs);
      if (needsRebuild(availability.store)) askForRebuild();
      if (heldSessionFiles.size > 0) {
        const replay = replayHeldSessionFiles(availability.store).then(
          (reheld) => {
            if (reheld) scheduleHeldRetry();
            else if (!hasHeldWrites()) retryDelayMs = MUTATION_RETRY_DELAY_MS;
          }
        );
        return replay.then(() => availability);
      }
    } else {
      // Nothing will open until a failed open is retried.
      if (availability.reason === SessionIndexStatus.Failed) {
        failedAt = Date.now();
      }
      clearHeldMutations();
    }
    return availability;
  });
  return opened;
}

/**
 * Open the cache once per process, or report why it is unavailable.
 *
 * For a caller that awaits the result and therefore *wants* the file brought up
 * to this build before it proceeds — the ingest and search slices, and the tests
 * here. Such a caller gets {@link DELIBERATE_BUSY_TIMEOUT_MS} around the
 * migrations, because abandoning that work leaves the database behind the code
 * that reads it. Anything on an interactive path must use
 * {@link prepareSessionIndex}, {@link readySessionIndexStore} or
 * {@link openSessionIndexForRead} instead.
 *
 * Fails closed for anything that will not improve on its own: a file that could
 * not be quarantined, an unreadable or unwritable home, a full disk, disables
 * the feature for {@link FAILED_OPEN_RETRY_MS} rather than being retried on
 * every session, because an immediate second attempt would fail the same way.
 * The *outcome* is memoized, not just the handle. (A file that is merely
 * corrupt is quarantined and reopened, and is not one of these.)
 *
 * `busy` is the deliberate exception. It says a peer held the writer slot at the
 * moment we asked — a fact about timing, not about the file — and the peer's grip
 * is bounded by work that can run for seconds: a first-open migration, or a
 * refresh batch. Memoizing that would let one collision during CLI startup
 * disable the index for the entire process, so a busy outcome is not kept and
 * the next caller opens again.
 *
 * Retrying is affordable exactly because {@link OPPORTUNISTIC_BUSY_TIMEOUT_MS} is
 * zero, which makes a contended attempt fail instead of wait: a contended open
 * costs less than the successful open it is retrying towards, so the retry is
 * cheaper than the thing it retries. A longer wait cannot substitute for it,
 * because it would have to be shorter than a perceptible stall and longer than a
 * peer's migration at once.
 *
 * Callers never see a rejection. They see `kind: 'unavailable'` and skip the
 * feature.
 */
export function getSessionIndex(): Promise<SessionIndexAvailability> {
  // For its replacement check alone: a store whose file a peer replaced is
  // closed here, so the open below reads the path.
  readySessionIndexStore();
  return openOnce(DELIBERATE_BUSY_TIMEOUT_MS);
}

/**
 * Pauses before each retry of a read-path open that met a peer's writer slot.
 * About three quarters of a second in all: longer than a peer's row write or a
 * migration on a large corpus, and every pause yields the loop.
 */
const READ_OPEN_RETRY_DELAYS_MS = [50, 100, 200, 400] as const;

/**
 * The store for a read, opening it now if this process has not.
 *
 * For a listing: a request for rows made by someone waiting for them, so it
 * neither waits for the host's startup gate nor falls back while an open is
 * merely pending. It shares the process's one open — an open already in
 * flight, scheduled by the mutation path or not, is joined rather than
 * repeated, and an open this starts is the one the mutation path would have
 * run, replaying the mutations held for it.
 *
 * The open takes {@link OPPORTUNISTIC_BUSY_TIMEOUT_MS}, so a peer holding the
 * writer slot during a migration costs a failed attempt rather than a blocked
 * thread, and the attempt is repeated after a pause that yields. Only `busy`
 * is repeated; every other outcome is as final for the process here as it is
 * for any open.
 */
export async function openSessionIndexForRead(): Promise<SessionIndexAvailability> {
  const ready = readySessionIndexStore();
  // While the open re-reads held files, the ready store still holds the rows
  // as they were before the writes that held them, so the read joins the
  // open, which resolves once they are re-read.
  if (ready !== undefined && replayingSessionFiles === undefined) {
    return { kind: 'ready', store: ready };
  }
  let availability = await openOnce(OPPORTUNISTIC_BUSY_TIMEOUT_MS);
  for (const delayMs of READ_OPEN_RETRY_DELAYS_MS) {
    if (!isRetryableOutcome(availability)) return availability;
    await sleep(delayMs);
    availability = await openOnce(OPPORTUNISTIC_BUSY_TIMEOUT_MS);
  }
  return availability;
}

/** Whether the index is unavailable because its open found the disk full. */
export function isSessionIndexDiskFull(): boolean {
  return (
    settled?.kind === 'unavailable' &&
    settled.failure === DatabaseFailure.DiskFull
  );
}

/**
 * The index as the main file holds it, read-only, for a listing while the
 * disk is full: what was indexed, less what is still in the `-wal`. The
 * caller closes it. Undefined when even that cannot be read.
 */
export async function openSessionIndexSnapshot(): Promise<
  SessionIndexStore | undefined
> {
  try {
    const driver = await openSqliteSnapshot(sessionIndexCachePath());
    return createSessionIndexStore(driver, sessionsDirectoryPath(), () => {
      driver.close();
    });
  } catch (error) {
    logWarnOnce(
      'session-index-snapshot-failed',
      'Could not read the session index snapshot',
      databaseFailureMetadata(error)
    );
    return undefined;
  }
}

/**
 * For the host's graceful shutdown, before the process exits: open the store
 * for writes held while no store was open, so the open replays them.
 *
 * The close on exit writes held rows only into a store that is already open,
 * because an exiting process cannot open one: the open is asynchronous. That
 * leaves the writes of a process whose open met a peer's writer slot, or
 * whose startup gate had not settled, and a short-lived `droid exec` or a TUI
 * closed straight after a turn is gone before the retry. So this opens the
 * way a read does, without the gate and repeating a busy attempt, and the
 * exit listener the open registers closes the store. Does nothing with
 * nothing held or a store already open, so a process that never wrote opens
 * nothing on its way out. Never rejects.
 */
export async function flushSessionIndex(): Promise<void> {
  if (!hasHeldWrites() || readySessionIndexStore() !== undefined) return;
  await openSessionIndexForRead();
}

/**
 * How hard a background refresh of `store` works. Fast while no refresh has
 * covered the file: a listing serves an uncovered file as it fills, so a user
 * is waiting on the pass. Slow once one has, because the listing then answers
 * in full and the pass is upkeep: a daemon catching up as it starts, a
 * migration's backfill, the daily integrity check.
 */
function backgroundRefreshPace(store: SessionIndexStore): RefreshPace {
  try {
    return store.lastFullRefreshAtMs() === undefined
      ? RefreshPace.Fast
      : RefreshPace.Slow;
  } catch (error) {
    // A marker that cannot be read may be the damage the refresh's integrity
    // check exists to find and quarantine, so the refresh still runs, at full
    // speed as for a file no refresh has covered.
    logWarnOnce(
      'session-index-coverage-read-failed',
      'Could not read the session index coverage marker',
      databaseFailureMetadata(error)
    );
    return RefreshPace.Fast;
  }
}

async function runBackgroundRefresh(): Promise<void> {
  try {
    const availability = await getSessionIndex();
    if (availability.kind !== 'ready') return;

    logInfo('[SessionIndex] starting a background refresh', {
      source: 'session-index',
    });
    const recoveriesBefore = recoveries;
    await availability.store.refresh(backgroundRefreshPace(availability.store));
    // A refresh that met corruption has quarantined the file out from under
    // itself, and the fresh file holds nothing until something refreshes it.
    // Keyed on a completed move rather than on the store being gone, so a close
    // during shutdown, or a peer's replacement, does not reopen the index.
    // Once, deliberately: a second quarantine in one run is the start of a loop.
    if (recoveries !== recoveriesBefore) {
      const reopened = await getSessionIndex();
      if (reopened.kind === 'ready') {
        await reopened.store.refresh(backgroundRefreshPace(reopened.store));
      }
    }
  } catch (error) {
    logWarnOnce(
      'session-index-background-refresh-failed',
      'Could not run the background session index refresh',
      { source: 'session-index', cause: error }
    );
  }
}

/**
 * Run one best-effort reconciliation pass.
 *
 * Owned here with the process-level store lifecycle so callers cannot obtain a
 * database handle. The daemon invokes this
 * after it is ready and for each rebuild it is asked for; the one-shot refresh
 * process invokes it once. A call made while a pass is running joins that pass,
 * which already reruns on a file it had to quarantine. The pass is slow unless
 * no refresh has covered the file; see {@link backgroundRefreshPace}.
 */
export function refreshSessionIndexInBackground(): Promise<void> {
  backgroundRefresh ??= runBackgroundRefresh().finally(() => {
    backgroundRefresh = undefined;
  });
  return backgroundRefresh;
}

/**
 * Ask for the index to be opened later, without opening it now. Idempotent.
 *
 * The first open is the expensive one: it applies migrations, all of it
 * synchronous. None of that may happen inside a
 * call from the CLI's session-discovery path, so this schedules the open on a
 * later turn of the loop and bounds its maintenance at
 * {@link OPPORTUNISTIC_BUSY_TIMEOUT_MS} rather than the deliberate wait. Being
 * off the mutation's frame is not licence to block: this runs on the same loop
 * that renders the TUI, so a contended open here gives up at once instead of
 * stalling, and is asked for again after a pause that later writes join — see
 * {@link getSessionIndex} on why a busy outcome is the one that is not
 * memoized. While the host's startup gate is closed nothing is scheduled; the
 * gate asks again when it settles.
 *
 * `unref` so a scheduled open cannot hold a short-lived `droid exec` alive.
 */
export function prepareSessionIndex(): void {
  if (openGate !== undefined) return;
  if (currentOpen() !== undefined || scheduled !== undefined) return;
  scheduled = setTimeout(() => {
    scheduled = undefined;
    void openOnce(OPPORTUNISTIC_BUSY_TIMEOUT_MS);
  }, 0);
  scheduled.unref();
}

/**
 * Tell the index what only the host process knows, once, before anything can
 * open it.
 *
 * `sqliteLibrary` names the SQLite library the host ships; see
 * `configureSqliteLibrary`.
 *
 * `startupSettled` holds the mutation path's open until it resolves or
 * rejects. The first open loads SQLite, reads the ledger and may apply
 * migrations, all synchronously on the calling thread, and the mutation path
 * asks for it as soon as a session is created — which the TUI does before its
 * composer mounts. Both are required so that no host can name its library
 * without also deciding when the index may open: an interactive host passes
 * the end of its startup, and a host with nothing to protect passes a resolved
 * promise. Mutations reported meanwhile are held and replayed by the open like
 * any others reported before it runs; a process that reported none opens
 * nothing when the gate settles.
 *
 * `requestRebuild` runs a refresh of an index no refresh has covered, which
 * the indexed listing serves as it fills. It is asked for when an open finds
 * the file uncovered and when a quarantine moves the file, at most once per
 * refresh lease period otherwise.
 * It must return at once and never refresh on the calling thread: the daemon
 * runs `refreshSessionIndexInBackground` on its own loop, and the TUI starts
 * a separate process that holds the refresh lease and outlives it. A host
 * that lists nothing, like `droid exec`, may do nothing: the next host that
 * lists asks again when it opens the file.
 *
 * `resolveRipgrepPath` is the ripgrep the host ships, the same lazy resolver
 * its daemon is given; lexical search asks it at each search, so a host that
 * extracts its binary on first use need not have done so yet. Without one, or
 * when it rejects, search reports its matcher unavailable rather than scan.
 *
 * `refreshesAppendedSessions` is for a host that outlives its sessions'
 * turns (the daemon, the TUI, `droid exec`): an append it reports through
 * {@link noteSessionIndexAppend} re-reads that session's transcript once the
 * session has had no append for {@link APPEND_REFRESH_DELAY_MS}. The timer
 * does not keep the process alive, and a host that sets nothing schedules
 * nothing.
 *
 * A read does not wait for the gate; see {@link openSessionIndexForRead}. A
 * later call replaces the earlier configuration, and an earlier gate's
 * settling is then ignored.
 */
export function configureSessionIndexHost({
  sqliteLibrary,
  startupSettled,
  requestRebuild,
  resolveRipgrepPath,
  refreshesAppendedSessions: refreshesAppends = false,
}: {
  sqliteLibrary: () => string | undefined;
  startupSettled: Promise<unknown>;
  requestRebuild: () => void;
  resolveRipgrepPath?: () => Promise<string>;
  refreshesAppendedSessions?: boolean;
}): void {
  configureSqliteLibrary(sqliteLibrary);
  configureRipgrep(resolveRipgrepPath);
  rebuildHost = requestRebuild;
  refreshesAppendedSessions = refreshesAppends;
  if (!refreshesAppends) clearAppendRefreshes();
  lastRebuildRequestAt = undefined;
  const gate = startupSettled.then(
    () => undefined,
    (error: unknown) => {
      // A startup that failed has still ended; the open proceeds.
      logWarnOnce(
        'session-index-open-gate-rejected',
        'Startup gate for the session index open rejected',
        { source: 'session-index', cause: error }
      );
    }
  );
  openGate = gate;
  void gate.then(() => {
    if (openGate !== gate) return;
    openGate = undefined;
    if (hasHeldWrites()) prepareSessionIndex();
  });
}

/** A re-read a peer's lock or the log cap refused is held for the retry. */
async function writeOrHold(
  store: SessionIndexStore,
  transcriptPath: string,
  replaced: boolean,
  skipIfMoved: boolean
): Promise<void> {
  if (await writeSessionFile(store, transcriptPath, replaced, skipIfMoved)) {
    return;
  }
  holdSessionFile(transcriptPath, replaced);
  scheduleHeldRetry();
}

async function noteSessionFiles(
  transcriptPath: string,
  replaced: boolean,
  skipIfMoved: boolean
): Promise<void> {
  const ready = readySessionIndexStore();
  if (ready !== undefined) {
    await writeOrHold(ready, transcriptPath, replaced, skipIfMoved);
    return;
  }
  if (openGate === undefined) {
    const availability = await openSessionIndexForRead();
    if (availability.kind === 'ready') {
      await writeOrHold(
        availability.store,
        transcriptPath,
        replaced,
        skipIfMoved
      );
      return;
    }
    if (!isRetryableOutcome(availability)) return;
  }
  holdSessionFile(transcriptPath, replaced);
  prepareSessionIndex();
}

/**
 * Re-read one session's files into its row, for a writer that changed them
 * without the facts {@link noteSessionIndexMutation} needs: the daemon's own
 * edits, which rewrite a transcript's summary or a settings file directly. The
 * row is recomputed the way a refresh computes it, from the files.
 *
 * Resolves once the row is written, so a caller that lists next sees it; the
 * transcript is read asynchronously and only the row write blocks, for no
 * longer than a mutation write may. Never rejects.
 *
 * With no store open yet it opens one the way a listing does
 * ({@link openSessionIndexForRead}): a user is waiting on the write's reply.
 * Two cases hold the file instead, for the open to re-read: the host's startup
 * is still running, since that is what the gate exists to protect, and a peer
 * held the writer slot through every retry.
 *
 * `skipIfMoved` is for a re-read nobody asked for after a change, such as
 * an append's: it yields to a mutation that lands while it reads, and the
 * retry reads the files again.
 */
export async function noteSessionFilesChanged(
  transcriptPath: string,
  skipIfMoved = false
): Promise<void> {
  await noteSessionFiles(transcriptPath, false, skipIfMoved);
}

/**
 * Tell the index that the writer that owns one session's files deleted them
 * or replaced them whole, as the external importer does when it removes a
 * session or writes a newer copy of one. The row is dropped when no copy is
 * left, and otherwise read again from the transcript's first line:
 * {@link noteSessionFilesChanged} resumes at the stored offset, which is
 * right only for an append, so a replaced transcript read that way keeps the
 * old recency. Opens, holds and never rejects as that does; a call refused
 * because a write landed on the row meanwhile is held and tried again.
 */
export async function noteSessionFilesReplaced(
  transcriptPath: string
): Promise<void> {
  await noteSessionFiles(transcriptPath, true, false);
}

/**
 * An append moves only a row's count and recency; the spans and term filter
 * that search reads come from re-reading the transcript, so a live session
 * is re-read once it pauses rather than at the next full refresh.
 */
function scheduleAppendRefresh(transcriptPath: string): void {
  if (!refreshesAppendedSessions) return;
  const pending = appendRefreshes.get(transcriptPath);
  if (pending !== undefined) clearTimeout(pending);
  const timer = setTimeout(() => {
    appendRefreshes.delete(transcriptPath);
    void noteSessionFilesChanged(transcriptPath, true);
  }, APPEND_REFRESH_DELAY_MS);
  timer.unref();
  appendRefreshes.set(transcriptPath, timer);
}

/**
 * Record one session mutation, or do nothing.
 *
 * Never throws. The caller is a synchronous bookkeeping method on the
 * session-discovery path, so an index that is not open yet, an
 * index that would not open at all and a failed write are all indistinguishable
 * from success at the call site.
 *
 * Synchronous, and that is the point rather than an implementation detail. An
 * `async` version could await the first open, which applies migrations —
 * seconds of synchronous work on the thread
 * rendering the TUI, under a raised `busy_timeout`, on whichever mutation
 * happened to be first. Being unable to await makes that structurally
 * impossible: this function only ever uses a store somebody else has already
 * finished opening, and merely asks for one to be opened later. The mutations
 * reported before that open completes are held and replayed into the store the
 * moment it is ready; see {@link heldMutations}.
 *
 * The write itself is still synchronous and still blocks, so two separate things
 * bound how long for. `MUTATION_BUSY_TIMEOUT_MS` bounds waiting on a peer:
 * against a writer that holds the slot longer it drops the row rather than
 * stalling the interface. The
 * write-ahead-log cadence in `record.ts` bounds the work the write does *itself*,
 * which no timeout can, because a checkpoint is not contention. Catching a
 * failure is not a substitute for either, since the catch only runs once the
 * blocking is over.
 *
 * Lives here rather than in `record.ts` because it is the only row operation that
 * needs the process-level lifecycle, and `record.ts` may not import this module:
 * the cycle that would create is banned by `lint:ox`.
 */
export function noteSessionIndexMutation(facts: SessionMutationFacts): void {
  const store = readySessionIndexStore();
  if (store === undefined) {
    holdSessionMutation(facts);
    prepareSessionIndex();
    return;
  }
  // Behind a pending retry, so the latest facts for the session are the ones
  // the retry writes.
  if (retryTimer !== undefined) {
    holdSessionMutation(facts);
    return;
  }
  try {
    if (!store.recordMutation(facts)) {
      holdSessionMutation(facts);
      scheduleHeldRetry();
    }
  } catch (error) {
    // Once per process: this fires per session mutation, and a store that
    // rejects one write will reject the next few thousand for the same reason.
    // The id names which session's row was lost, which is the only way to check
    // the transcript and the stored row against each other afterwards.
    logWarnOnce(
      'session-index-write-failed',
      'Could not record a session mutation in the session index',
      {
        ...databaseFailureMetadata(error),
        sessionId: loggableSessionId(facts.sessionId),
      }
    );
  }
}

/**
 * Record lines appended to a session this process holds no summary for, or
 * do nothing. Synchronous, never throws, and held for replay like
 * {@link noteSessionIndexMutation}; held appends for one session add up. With
 * the session's `transcriptPath`, a host that refreshes appended sessions
 * also schedules its re-read; see {@link configureSessionIndexHost}.
 */
export function noteSessionIndexAppend(
  facts: SessionAppendFacts,
  transcriptPath?: string
): void {
  if (transcriptPath !== undefined) scheduleAppendRefresh(transcriptPath);
  const store = readySessionIndexStore();
  if (store === undefined) {
    holdMutation(heldAppends, withHeldAppend(facts));
    prepareSessionIndex();
    return;
  }
  if (retryTimer !== undefined) {
    holdMutation(heldAppends, withHeldAppend(facts));
    return;
  }
  try {
    if (!store.recordAppends([facts])) {
      holdMutation(heldAppends, withHeldAppend(facts));
      scheduleHeldRetry();
    }
  } catch (error) {
    logWarnOnce(
      'session-index-append-failed',
      'Could not record a session append in the session index',
      {
        ...databaseFailureMetadata(error),
        sessionId: loggableSessionId(facts.sessionId),
      }
    );
  }
}

/**
 * Tell the index that a session's settings file was rewritten by a writer that
 * did not read its transcript: the daemon archiving or restoring a session. The
 * facts a full mutation needs are not in hand there, and without this the row
 * keeps the old `archived_at` until a refresh, so a picker served from the index
 * shows an archived session again. Synchronous and best effort, like
 * {@link noteSessionIndexMutation}, and held for replay the same way: a peer's
 * covering refresh marker can make this process's first listing trust a row
 * that predates the write.
 */
export function noteSessionIndexSettingsMutation(
  facts: SessionSettingsMutationFacts
): void {
  try {
    const store = readySessionIndexStore();
    if (store === undefined) {
      holdMutation(heldSettingsMutations, facts);
      prepareSessionIndex();
      return;
    }
    // Behind a pending retry, since the row it updates may be among the held.
    if (retryTimer !== undefined) {
      holdMutation(heldSettingsMutations, facts);
      return;
    }
    if (!store.recordSettingsMutations([facts])) {
      holdMutation(heldSettingsMutations, facts);
      scheduleHeldRetry();
    }
  } catch (error) {
    logWarnOnce(
      'session-index-settings-write-failed',
      'Could not record a session settings mutation in the session index',
      {
        ...databaseFailureMetadata(error),
        sessionId: loggableSessionId(facts.sessionId),
      }
    );
  }
}

/**
 * Search parsed transcript content only while `session_index_search` is on.
 * A failed or busy database falls back to a scoped disk scan; a search gate
 * that is off or cannot be read never reads transcripts or opens the cache.
 * Never opens a second cache.
 */
export async function searchSessionIndex(
  scope: SessionSearchScope,
  options: SessionSearchOptions
): Promise<SessionSearchResult> {
  const started = Date.now();
  const empty = () => emptySearchResult(started);
  const gateEnabled = isSessionIndexSearchEnabled;
  // The memoized store can belong to an earlier organization. Check before
  // opening, again after waiting on an in-flight open, and before returning a
  // scan that yielded to a flag/identity change.
  if (!gateEnabled()) return empty();
  const availability = await getSessionIndex();
  if (!gateEnabled()) return empty();
  const result =
    availability.kind === 'ready'
      ? await availability.store.searchSessions(scope, options)
      : await searchSessions(
          undefined,
          sessionsDirectoryPath(),
          scope,
          options
        );
  return gateEnabled() ? result : empty();
}

/**
 * Semantic search never falls back to scanning disk or to a different transport.
 * Both gates and both permissions are checked before opening and after every
 * async boundary; the store checks again before query egress and result reading.
 */
export async function searchSessionIndexSemantic(
  scope: SessionIndexUploadScope,
  options: SessionSemanticSearchOptions
): Promise<SessionSemanticSearchResult> {
  const started = Date.now();
  const denied = () => semanticSearchResult(started);
  const permitted = () =>
    embeddingPermitted(options, isSessionIndexSearchEnabled);
  if (!permitted()) return denied();
  const availability = await getSessionIndex();
  if (!permitted() || availability.kind !== 'ready') return denied();
  const result = await availability.store.searchSessionsSemantic(
    scope,
    options
  );
  return permitted() ? result : denied();
}
