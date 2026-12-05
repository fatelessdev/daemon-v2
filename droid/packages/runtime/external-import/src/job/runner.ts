import { randomUUID } from 'node:crypto';

import {
  ExternalImportItemKind,
  ExternalImportItemStage,
  ExternalImportItemState,
  ExternalImportFidelity,
  ExternalImportJobState,
  ExternalImportReasonCode,
  ExternalImportRunner,
  ExternalImportSessionClass,
  ExternalImportSessionFlag,
  ExternalImportSourceAvailability,
  ExternalImportSourceState,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo, logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  CloudRecordState,
  IdentityProblem,
  LedgerEntryState,
  ReadOutcomeKind,
  RecordOutcomeKind,
  SessionLinkRelation,
  SessionOpenState,
} from '../enums';
import { SourceReadRefusal } from '../errors';
import { parseSessionKey, sha256Hex } from '../ids';
import { copyComparisonList } from '../sources/codex/copies';
import { CursorSubagentEvidence } from '../sources/cursor/enums';
import { StateFailureCode, StateUnwritableCause } from '../state/enums';
import { StateUnwritable } from '../state/errors';
import {
  createSourceTally,
  isFinalJobState,
  pruneJobFiles,
  writeJobFile,
  writeJobFileSync,
} from '../state/jobs';
import {
  appendJournalLine,
  appendJournalLineSync,
  foldJournal,
} from '../state/journal';
import {
  confirmLease,
  confirmLeaseSync,
  releaseLease,
  releaseLeaseSync,
  renewLease,
} from '../state/lease';
import {
  addSighting,
  cloudRecordAfter,
  isUnreadLedgerKey,
  mutateLedger,
  owedDeletionsAfter,
} from '../state/ledger';
import { announceRemovedPair, announceWrittenPair } from '../writer/announce';
import { IMPORTER_VERSION } from '../writer/constants';
import { PairState, WriteOutcomeKind } from '../writer/enums';
import {
  checkPairOrChanged,
  deleteImportedPair,
  importedSessionsDir,
  writeImportedSession,
} from '../writer/write';
import { ledgerScopeOf, sameScope } from './access';
import {
  CONVERT_CONCURRENCY,
  DEFAULT_WINDOW_MS,
  FOLD_EVERY_RESULTS,
  FOLD_WAIT_FACTOR,
  JOB_FILE_INTERVAL_MS,
  LARGE_FILE_BYTES,
  SHARED_READ_LIMITS,
  LEASE_RENEW_INTERVAL_MS,
  NEVER_WRITTEN_CLASSES,
  PROGRESS_INTERVAL_MS,
  RECORD_SETTLE_MS,
  SOURCE_ORDER,
} from './constants';
import {
  buildCrossSourceIndex,
  copiesContainedIn,
  copyDecision,
  hasOwnTurns,
  inLedger,
  isOutgrownDuplicate,
} from './duplicates';
import { DeadlineOutcome, RerunAction, SourceHistoryChange } from './enums';
import { ImportRunStopped } from './errors';
import { historyChangeSince } from './history';
import { computedSessionId, eligibleSessions } from './list';
import {
  contextFor,
  entryFor,
  refreshPlanLedger,
  resolvedCopyLinks,
  runWithDeadline,
  sourceFileChanged,
} from './plan';
import { markRemoved } from './remove';
import { decideRerun, isStaleDuplicate, mayRewriteImportedPair } from './rerun';
import { jobSnapshot } from './snapshot';
import { continuationExcludedOf, keyOfRef } from './start';

import type {
  JobFile,
  JournalLine,
  LeaseFile,
  LedgerFile,
} from '../state/types';
import type {
  Candidate,
  ImporterHost,
  ItemResult,
  JobSnapshot,
  JobSourceProgress,
  LedgerEntry,
  NormalizedSession,
  ReadOutcome,
  SessionKey,
  SessionLink,
} from '../types';
import type { WrittenPair } from '../writer/types';
import type {
  ActiveRun,
  CopyCheck,
  DeadlineResult,
  PlannedSession,
  PlanSource,
  RerunDecision,
  RunItem,
  RunSetup,
  RunStop,
} from './types';
import type { ExternalImportSource } from '@factory/droid-sdk-core/protocol/daemon';

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** The reason a run stops for, when an error means it must stop writing. */
function stopReasonOf(error: unknown): ExternalImportReasonCode | undefined {
  if (error instanceof ImportRunStopped) return error.reason;
  if (error instanceof StateUnwritable) {
    return error.reason === StateUnwritableCause.DiskFull
      ? ExternalImportReasonCode.DiskFull
      : ExternalImportReasonCode.StateUnwritable;
  }
  return undefined;
}

/**
 * A state failure the same file gives again until it changes: a state file
 * of a newer Factory or of another scope, one that is not JSON or that
 * parsed and is not a state file, or a backup left without its file.
 * Folding again cannot get past it.
 */
function isStateRefusal(error: unknown): boolean {
  return (
    error instanceof StateUnwritable &&
    (error.reason === StateUnwritableCause.NewerVersion ||
      error.reason === StateUnwritableCause.ScopeMismatch ||
      error.fsCode === StateFailureCode.Rejected ||
      error.fsCode === StateFailureCode.InvalidJson ||
      error.fsCode === StateFailureCode.BackupWithoutFile)
  );
}

/** The one log line of a run stopped by a state file it cannot use. */
function logStateStop(error: unknown): void {
  if (!(error instanceof StateUnwritable)) return;
  logWarn(
    '[ExternalImport] External import run stopped on unusable state',
    error.logFields()
  );
}

/** The fields of an adapter's failure detail that a result carries. */
function itemDetailOf(
  detail: Record<string, string | number> | undefined
): ItemResult['detail'] | undefined {
  if (!detail) return undefined;
  const picked: NonNullable<ItemResult['detail']> = {};
  const { sizeBytes, limitBytes, previousSourceId } = detail;
  if (typeof sizeBytes === 'number') picked.sizeBytes = sizeBytes;
  if (typeof limitBytes === 'number') picked.limitBytes = limitBytes;
  if (typeof previousSourceId === 'string') {
    picked.previousSourceId = previousSourceId;
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

function itemResult(
  item: RunItem,
  state: ExternalImportItemState,
  reason?: ExternalImportReasonCode,
  stage?: ExternalImportItemStage
): ItemResult {
  const result: ItemResult = {
    kind: ExternalImportItemKind.Session,
    source: item.source,
    key: item.key,
    state,
  };
  if (item.title !== undefined) result.title = item.title;
  if (reason !== undefined) result.reason = reason;
  if (stage !== undefined) result.stage = stage;
  return result;
}

/**
 * Whether a full read is still the session the plan listed for this item. A
 * source file can change between the listing and the run (Codex reads its id
 * from the rollout again), and what the read returns is written under the
 * item's key.
 */
function readMatchesItem(session: NormalizedSession, item: RunItem): boolean {
  return (
    session.source === item.source &&
    (session.sourceSessionId === item.sourceSessionId ||
      (session.aliases ?? []).includes(item.sourceSessionId))
  );
}

/** The ledger entry for a session a run wrote, or recorded as a duplicate. */
function ledgerEntryFor(input: {
  importId: string;
  nowMs: number;
  session: NormalizedSession;
  candidate: Candidate;
  existing: LedgerEntry | undefined;
  factorySessionId: string;
  firstImportRunId: string;
  state: LedgerEntryState;
  reason?: ExternalImportReasonCode;
  filedUnder: string;
  flags: ExternalImportSessionFlag[];
  written?: WrittenPair;
  ownSourceSessionId: string;
  extraAliases: readonly string[];
  extraLinks: readonly SessionLink[];
}): LedgerEntry {
  const { session, existing } = input;
  const entry: LedgerEntry = {
    factorySessionId: input.factorySessionId,
    state: input.state,
    firstImportRunId: input.firstImportRunId,
    lastImportRunId: input.importId,
    importedAtMs: input.nowMs,
    importerVersion: IMPORTER_VERSION,
    fidelity: session.fidelity,
    readPath: session.readPath,
    filedUnder: input.filedUnder,
    flags: input.flags,
    sightings: existing?.sightings ?? [],
    sourceFingerprint: session.fingerprint,
  };
  if (input.reason !== undefined) entry.reason = input.reason;
  if (session.sourceStore !== undefined)
    entry.sourceStore = session.sourceStore;
  if (session.folderSource !== undefined) {
    entry.folderSource = session.folderSource;
  }
  if (session.sourceProjectFolderName !== undefined) {
    entry.sourceProjectFolderName = session.sourceProjectFolderName;
  }
  if (session.originalCwd !== undefined)
    entry.originalCwd = session.originalCwd;
  if (existing?.originator !== undefined)
    entry.originator = existing.originator;
  if (session.inProgressMark !== undefined) {
    entry.inProgressMark = session.inProgressMark;
  }
  if (session.firstUserMessageSha256 !== undefined) {
    entry.firstUserMessageSha256 = session.firstUserMessageSha256;
  }
  const firstKey = session.messages[0]?.key;
  if (firstKey !== undefined) entry.firstKeySha256 = sha256Hex(firstKey);
  const aliases = uniqueStrings([
    ...(existing?.aliases ?? []),
    ...(session.aliases ?? []),
    ...input.extraAliases,
  ]).filter((alias) => alias !== input.ownSourceSessionId);
  if (aliases.length > 0) entry.aliases = aliases;
  const links = new Map<string, SessionLink>();
  for (const link of [...session.links, ...input.extraLinks]) {
    links.set(`${link.relation} ${link.key}`, link);
  }
  if (links.size > 0) entry.links = [...links.values()];
  if (session.subagents && session.subagents.length > 0) {
    entry.subagents = session.subagents;
  }
  if (input.written) entry.written = input.written;
  const owedDeletions = owedDeletionsAfter(existing, input.factorySessionId);
  if (owedDeletions.length > 0) entry.owedDeletions = owedDeletions;
  return addSighting(entry, {
    root: input.candidate.root.path,
    path: input.candidate.path,
    sizeBytes: input.candidate.sizeBytes,
    mtimeMs: input.candidate.mtimeMs,
    seenAtMs: input.nowMs,
    ...(input.candidate.remote ? { remote: true } : {}),
  });
}

/**
 * Whether the next item of a source may start: a large file converts alone,
 * any other while no large one does and fewer than `CONVERT_CONCURRENCY`
 * are in flight. A session that turns out larger than its file converts
 * alone too, after the rest of its source.
 */
/** Settles once `task` has, or at once when `signal` aborts. */
function settledOrAborted(
  task: Promise<void>,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    void task.then(done, done);
  });
}

function canStart(next: {
  /** The item's file is above `LARGE_FILE_BYTES`. */
  large: boolean;
  /** Items of the source in flight. */
  inFlight: number;
  /** One of the items in flight is large. */
  largeInFlight: boolean;
}): boolean {
  if (next.large) return next.inFlight === 0;
  return !next.largeInFlight && next.inFlight < CONVERT_CONCURRENCY;
}

/**
 * Drives one run: sources one after another, up to `CONVERT_CONCURRENCY`
 * sessions of a source at a time, every result journaled before it counts,
 * the ledger folded as `FOLD_EVERY_RESULTS` allows and at the end of each
 * source. Returns at once; `finished` settles with the final snapshot.
 */
export function createRun(host: ImporterHost, setup: RunSetup): ActiveRun {
  const { identity, plan, items } = setup;
  let job: JobFile = setup.job;
  let lease: LeaseFile = setup.lease;
  const controller = new AbortController();
  const sessionsDir = importedSessionsDir(host);
  const index = buildCrossSourceIndex(plan);
  const runKeys = new Set(items.map((item) => item.key));
  const replaceRewritten = new Set(job.options?.replaceRewritten ?? []);
  const includeRemoved = job.options?.includeRemoved === true;
  const olderThanMs = job.createdAtMs - DEFAULT_WINDOW_MS;
  /** The latest result of each run item, by the item's own key. */
  const results = new Map<SessionKey, ItemResult>();
  const tally = createSourceTally(job);
  /** `job.items` is behind `results`; `jobNow` brings it up to date. */
  let itemsStale = false;
  /** Run items that have a result, by their own key. */
  const answered = new Set<SessionKey>();
  /** Ledger keys whose pair this run wrote, to the key of the item that wrote it. */
  const writtenKeys = new Map<SessionKey, SessionKey>();
  /** Items of the source in hand that have started and not settled, by key. */
  const inFlightItems = new Map<SessionKey, Promise<void>>();
  /** Copies waiting for the in-flight session they duplicate, by the copy's key. */
  const waitsFor = new Map<SessionKey, SessionKey>();
  let current: JobSnapshot['current'];
  /** Set by a synchronous shutdown: nothing more is written. */
  let stopped = false;
  /** The lease was lost: another process may be recovering this run. */
  let leaseLost = false;
  let cancelRequested = false;
  let writtenSinceLast = 0;
  let resultsSinceFold = 0;
  /** `performance.now()` before which no fold starts after a result. */
  let foldAgainAt = 0;
  let lastJobWriteMs = host.now();
  let lastProgressMs = 0;
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  let folding: Promise<void> = Promise.resolve();
  let settled = false;
  let resolveFinished: (snapshot: JobSnapshot) => void = () => undefined;
  const finished = new Promise<JobSnapshot>((resolve) => {
    resolveFinished = resolve;
  });

  /** The job with an item for every result so far. */
  function jobNow(): JobFile {
    if (itemsStale) {
      job = { ...job, items: [...results.values()] };
      itemsStale = false;
    }
    return job;
  }

  function setResult(result: ItemResult): void {
    tally.replace(results.get(result.key), result);
    results.set(result.key, result);
    itemsStale = true;
  }

  const snapshot = (): JobSnapshot =>
    jobSnapshot(jobNow(), ExternalImportRunner.ThisDaemon, current);

  function emitNow(final: boolean): void {
    clearTimeout(progressTimer);
    progressTimer = undefined;
    lastProgressMs = host.now();
    const sessionsWrittenSinceLast = writtenSinceLast;
    writtenSinceLast = 0;
    try {
      setup.onProgress?.({ job: snapshot(), final, sessionsWrittenSinceLast });
    } catch (error) {
      logWarn('[ExternalImport] External import progress listener failed', {
        reason: getErrorCode(error) ?? 'unknown',
      });
    }
  }

  /** Progress at most once per `PROGRESS_INTERVAL_MS`; a change of state goes out at once. */
  function emit(force: boolean): void {
    if (!setup.onProgress || settled) return;
    if (force || host.now() - lastProgressMs >= PROGRESS_INTERVAL_MS) {
      emitNow(false);
      return;
    }
    if (progressTimer !== undefined) return;
    progressTimer = setTimeout(() => {
      progressTimer = undefined;
      if (!settled) emitNow(false);
    }, PROGRESS_INTERVAL_MS);
    progressTimer.unref?.();
  }

  /** The job file at most once per `JOB_FILE_INTERVAL_MS`; a change of state is written at once. */
  async function persist(force: boolean): Promise<void> {
    if (stopped || leaseLost) return;
    const nowMs = host.now();
    if (!force && nowMs - lastJobWriteMs < JOB_FILE_INTERVAL_MS) return;
    lastJobWriteMs = nowMs;
    job = { ...jobNow(), updatedAtMs: nowMs };
    await writeJobFile(host, job);
  }

  async function setState(state: ExternalImportJobState): Promise<void> {
    job = { ...job, state };
    await persist(true);
    emit(true);
  }

  function setSourceState(
    source: ExternalImportSource,
    state: ExternalImportSourceState
  ): void {
    job = {
      ...job,
      sources: job.sources.map((progress) =>
        progress.source === source ? { ...progress, state } : progress
      ),
    };
  }

  /**
   * Puts the counts of the results so far in the sources, as a fold counts
   * them; a session's first result also counts it as older than the default
   * window when it is.
   */
  function count(
    result: ItemResult,
    fresh: boolean,
    lastActivityMs: number
  ): void {
    const older =
      fresh &&
      (result.state === ExternalImportItemState.Imported ||
        result.state === ExternalImportItemState.Updated) &&
      lastActivityMs > 0 &&
      lastActivityMs < olderThanMs;
    job = {
      ...job,
      sources: tally.sources(job).map((progress): JobSourceProgress => {
        if (!older || progress.source !== result.source) return progress;
        const { sessions } = progress;
        return {
          ...progress,
          sessions: {
            ...sessions,
            olderThan30Days: (sessions.olderThan30Days ?? 0) + 1,
          },
        };
      }),
    };
  }

  async function keepLease(): Promise<void> {
    const renewed = await renewLease(host, lease);
    if (!renewed) {
      leaseLost = true;
      throw new ImportRunStopped(ExternalImportReasonCode.Interrupted);
    }
    lease = renewed;
  }

  // One read or setup item can outlast the lease; renewing only between
  // items would let the run's own lease expire under it.
  const renewTimer = setInterval(() => {
    if (settled || stopped || leaseLost) return;
    keepLease().catch((error: unknown) => {
      if (leaseLost) controller.abort();
      else {
        logWarn('[ExternalImport] External import lease was not renewed', {
          reason: stopReasonOf(error) ?? getErrorCode(error) ?? 'unknown',
          ...StateUnwritable.fieldsOf(error),
        });
      }
    });
  }, LEASE_RENEW_INTERVAL_MS);
  renewTimer.unref?.();

  /** Stops the run unless its lease is still the one on disk. */
  async function holdLease(): Promise<void> {
    if (await confirmLease(host, lease)) return;
    leaseLost = leaseLost || !stopped;
    throw new ImportRunStopped(ExternalImportReasonCode.Interrupted);
  }

  /** Folds the journal into the ledger; folds of this run never overlap. */
  function fold(): Promise<void> {
    const next = folding.then(async () => {
      if (stopped || leaseLost) return;
      // A fold after the lease passed to another process would apply this
      // run's results over the ledger changes made since.
      await holdLease();
      resultsSinceFold = 0;
      const startedAt = performance.now();
      const folded = await foldJournal(host, jobNow());
      job = {
        ...job,
        journalFoldedThrough: folded.journalFoldedThrough,
        updatedAtMs: folded.updatedAtMs,
      };
      lastJobWriteMs = host.now();
      await refreshPlanLedger(plan);
      const endedAt = performance.now();
      foldAgainAt = endedAt + (endedAt - startedAt) * FOLD_WAIT_FACTOR;
      await keepLease();
    });
    folding = next.catch(() => undefined);
    return next;
  }

  /** Journals one result, then counts it. */
  async function record(
    item: RunItem,
    ledgerKey: SessionKey,
    result: ItemResult,
    options: { ledger?: LedgerEntry | null; lastActivityMs?: number } = {}
  ): Promise<void> {
    if (stopped || leaseLost) return;
    // An explicit null deletes the entry when folded; an omitted one leaves it.
    const line: JournalLine = {
      t: 'result',
      key: ledgerKey,
      item: result,
      ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
    };
    await holdLease();
    await appendJournalLine(host, job.importId, line);
    const fresh = !answered.has(item.key);
    answered.add(item.key);
    setResult(result);
    count(result, fresh, options.lastActivityMs ?? item.lastActivityMs);
    resultsSinceFold++;
    if (
      resultsSinceFold >= FOLD_EVERY_RESULTS &&
      performance.now() >= foldAgainAt
    ) {
      await fold();
    }
    await persist(false);
    emit(false);
  }

  /**
   * Whether a session stands for its copies: written by this run, or in the
   * ledger in any state but `failed`. A selected session whose read or
   * write failed does not.
   */
  /** Whether the copies waiting from `from` on lead to `target`. */
  function waitReaches(from: SessionKey, target: SessionKey): boolean {
    const seen = new Set<SessionKey>();
    for (
      let key: SessionKey | undefined = from;
      key !== undefined && !seen.has(key);
      key = waitsFor.get(key)
    ) {
      if (key === target) return true;
      seen.add(key);
    }
    return false;
  }

  function represented(key: SessionKey): boolean {
    const state = results.get(key)?.state;
    return (
      state === ExternalImportItemState.Imported ||
      state === ExternalImportItemState.Updated ||
      writtenKeys.has(key) ||
      inLedger(plan.ledger.view, key)
    );
  }

  /** The gate turned off mid-run: the sessions in hand finish, no new one starts. */
  function checkGate(): void {
    if (!host.isEnabled()) {
      throw new ImportRunStopped(ExternalImportReasonCode.FeatureUnavailable);
    }
  }

  async function checkIdentity(): Promise<void> {
    const now = await host.identity();
    if (now === IdentityProblem.Absent) {
      throw new ImportRunStopped(ExternalImportReasonCode.NotSignedIn);
    }
    if (now === IdentityProblem.Unavailable) {
      throw new ImportRunStopped(ExternalImportReasonCode.IdentityUnavailable);
    }
    if (!sameScope(ledgerScopeOf(now), job.scope)) {
      throw new ImportRunStopped(ExternalImportReasonCode.OrganizationChanged);
    }
  }

  /** The ledger's entries that name a session as their original, for the ledger the plan holds. */
  let copyIndex:
    | { file: LedgerFile; byOriginal: Map<string, [string, LedgerEntry][]> }
    | undefined;

  function copiesIn(
    file: LedgerFile,
    originalKey: SessionKey
  ): readonly [string, LedgerEntry][] {
    if (copyIndex?.file !== file) {
      const byOriginal = new Map<string, [string, LedgerEntry][]>();
      for (const [raw, entry] of Object.entries(file.entries)) {
        for (const link of entry.links ?? []) {
          if (link.relation !== SessionLinkRelation.CopyOf) continue;
          const copies = byOriginal.get(link.key);
          if (copies === undefined) byOriginal.set(link.key, [[raw, entry]]);
          else if (copies.at(-1)?.[0] !== raw) copies.push([raw, entry]);
        }
      }
      copyIndex = { file, byOriginal };
    }
    return copyIndex.byOriginal.get(originalKey) ?? [];
  }

  async function retireCopy(
    originalKey: SessionKey,
    raw: string,
    entry: LedgerEntry
  ): Promise<void> {
    const parsed = parseSessionKey(raw);
    const { written } = entry;
    if (
      !parsed ||
      parsed.key === originalKey ||
      entry.state !== LedgerEntryState.Imported ||
      !written ||
      entry.fidelity === ExternalImportFidelity.Full ||
      !entry.links?.some(
        (link) =>
          link.relation === SessionLinkRelation.CopyOf &&
          link.key === originalKey
      ) ||
      !mayRewriteImportedPair(host, entry.factorySessionId)
    ) {
      return;
    }
    const state = await deleteImportedPair(written, {
      sessionsDir,
      mayDelete: () => mayRewriteImportedPair(host, entry.factorySessionId),
    });
    if (state !== PairState.Untouched) return;
    await announceRemovedPair(host, {
      factorySessionId: entry.factorySessionId,
      transcriptPath: written.transcriptPath,
    });
    let recordDeleted = true;
    try {
      await host.deleteImportedSessionRecord(entry.factorySessionId);
    } catch (error) {
      recordDeleted = false;
      logWarn(
        '[ExternalImport] Cloud record of a removed copy was not deleted',
        {
          reason: getErrorCode(error) ?? 'unknown',
        }
      );
    }
    await mutateLedger(host, job.scope, (file) => {
      const now = file.entries[parsed.key];
      if (!now || now.factorySessionId !== entry.factorySessionId) return;
      const duplicate: LedgerEntry = {
        ...now,
        state: LedgerEntryState.Duplicate,
        reason: ExternalImportReasonCode.DuplicateOfOtherSource,
      };
      delete duplicate.written;
      if (recordDeleted) delete duplicate.cloudRecord;
      else {
        duplicate.cloudRecord = {
          state: CloudRecordState.DeletePending,
          attempts: 1,
          lastAttemptAtMs: host.now(),
        };
      }
      file.entries[parsed.key] = duplicate;
    });
    const removedIds = new Set([entry.factorySessionId]);
    for (const runId of new Set([
      entry.firstImportRunId,
      entry.lastImportRunId,
    ])) {
      // This run's job file is the runner's to write, and would put its own
      // result back over the mark.
      if (runId !== job.importId) await markRemoved(host, runId, removedIds);
    }
  }

  /**
   * An original written in this run takes the place of the copies another
   * tool made of it that were imported earlier: an untouched copy's pair is
   * deleted, its entry becomes a duplicate and the run that imported it marks
   * it removed. A copy that changed, that holds turns of its own (imported at
   * full fidelity), or that the host does not confirm closed is kept. A copy
   * that cannot be retired is left as it is, and the original stays imported.
   */
  async function retireCopiesOf(originalKey: SessionKey): Promise<void> {
    for (const [raw, entry] of copiesIn(plan.ledger.file, originalKey)) {
      try {
        await retireCopy(originalKey, raw, entry);
      } catch (error) {
        if (stopReasonOf(error) !== undefined) throw error;
        logWarn(
          '[ExternalImport] Copy of an imported original was not retired',
          {
            reason: getErrorCode(error) ?? 'unknown',
            ...StateUnwritable.fieldsOf(error),
          }
        );
      }
    }
  }
  /** Writes or rebuilds one session the table says to write. */
  async function writeSession(input: {
    item: RunItem;
    candidate: Candidate;
    session: NormalizedSession;
    decision: RerunDecision;
    found: { ledgerKey: SessionKey; entry: LedgerEntry } | undefined;
    /** Links of this run's own, kept in the ledger entry beside the session's. */
    extraLinks: readonly SessionLink[];
  }): Promise<void> {
    const { item, candidate, session, decision, found } = input;
    const existing = found?.entry;
    const ledgerKey = found?.ledgerKey ?? item.key;
    const rebuild = decision.action === RerunAction.Rebuild;
    // A deletion still owed for the old id may land after this write, sent
    // by a pass that does not hold the lease, so the session moves to a fresh
    // id that deletion cannot reach. A rebuild replaces its pair in place and
    // keeps its id.
    const factorySessionId =
      !rebuild &&
      existing?.cloudRecord?.state === CloudRecordState.DeletePending
        ? randomUUID()
        : (existing?.factorySessionId ??
          computedSessionId(plan, item.source, item.sourceSessionId));
    const firstImportRunId =
      rebuild && existing ? existing.firstImportRunId : job.importId;
    const itemState = rebuild
      ? ExternalImportItemState.Updated
      : ExternalImportItemState.Imported;
    const nowMs = host.now();
    const entryOf = (
      written: WrittenPair,
      filedUnder: string,
      flags: ExternalImportSessionFlag[]
    ): LedgerEntry =>
      ledgerEntryFor({
        importId: job.importId,
        nowMs,
        session,
        candidate,
        existing,
        factorySessionId,
        firstImportRunId,
        state: LedgerEntryState.Imported,
        filedUnder,
        flags,
        written,
        ownSourceSessionId:
          parseSessionKey(ledgerKey)?.id ?? item.sourceSessionId,
        extraAliases: ledgerKey === item.key ? [] : [item.sourceSessionId],
        extraLinks: input.extraLinks,
      });
    const resultOf = (
      written: WrittenPair,
      filedUnder: string,
      flags: ExternalImportSessionFlag[],
      loss: ItemResult['loss']
    ): ItemResult => {
      const result = itemResult(item, itemState);
      result.title = written.title;
      result.factorySessionId = factorySessionId;
      result.filedUnder = filedUnder;
      if (session.folderSource !== undefined) {
        result.folderSource = session.folderSource;
      }
      if (loss && Object.keys(loss).length > 0) result.loss = loss;
      if (flags.length > 0) result.flags = flags;
      return result;
    };
    current = { source: item.source, stage: ExternalImportItemStage.Writing };
    let outcome;
    try {
      outcome = await writeImportedSession({
        host,
        identity,
        session,
        sessionKey: ledgerKey,
        factorySessionId,
        sessionsDir,
        importedAtMs: nowMs,
        ...(rebuild && existing?.written
          ? {
              replace: existing.written,
              replaceFiledUnder: existing.filedUnder,
              mayReplace: () => mayRewriteImportedPair(host, factorySessionId),
            }
          : {}),
        ownsPublication: () => {
          if (!stopped && confirmLeaseSync(host, lease)) return true;
          leaseLost = leaseLost || !stopped;
          return false;
        },
        signal: controller.signal,
        onIntent: async (intent) => {
          if (stopped || !(await confirmLease(host, lease))) {
            leaseLost = leaseLost || !stopped;
            throw new ImportRunStopped(ExternalImportReasonCode.Interrupted);
          }
          await appendJournalLine(host, job.importId, {
            t: 'intent',
            key: ledgerKey,
            factorySessionId,
            transcriptPath: intent.transcriptPath,
            sidecarPath: intent.sidecarPath,
            transcriptSha256: intent.transcriptSha256,
            sidecarSha256: intent.sidecarSha256,
            tempPaths: intent.tempPaths,
            ...(intent.replacing ? { replacing: intent.replacing } : {}),
            ledger: entryOf(intent.written, intent.filedUnder, intent.flags),
            item: resultOf(
              intent.written,
              intent.filedUnder,
              intent.flags,
              intent.loss
            ),
          });
        },
      });
    } catch (error) {
      if (stopReasonOf(error) !== undefined) throw error;
      logWarn('[ExternalImport] Imported session could not be written', {
        source: item.source,
        reason: getErrorCode(error) ?? 'write_failed',
      });
      await record(
        item,
        item.key,
        itemResult(
          item,
          ExternalImportItemState.Failed,
          ExternalImportReasonCode.InternalError,
          ExternalImportItemStage.Writing
        )
      );
      return;
    }
    switch (outcome.kind) {
      case WriteOutcomeKind.Written: {
        await record(
          item,
          ledgerKey,
          resultOf(
            outcome.written,
            outcome.filedUnder,
            outcome.flags,
            outcome.loss
          ),
          {
            ledger: entryOf(outcome.written, outcome.filedUnder, outcome.flags),
            lastActivityMs: session.lastActivityAtMs,
          }
        );
        writtenSinceLast++;
        writtenKeys.set(ledgerKey, item.key);
        await announceWrittenPair(host, {
          factorySessionId,
          transcriptPath: outcome.written.transcriptPath,
          replaced: rebuild && existing?.written !== undefined,
          signal: controller.signal,
        });
        if (!rebuild) await retireCopiesOf(ledgerKey);
        return;
      }
      case WriteOutcomeKind.Changed:
        await record(
          item,
          ledgerKey,
          itemResult(
            item,
            ExternalImportItemState.Skipped,
            ExternalImportReasonCode.ChangedInFactory
          )
        );
        return;
      default:
        break;
    }
    if (outcome.reason === ExternalImportReasonCode.Cancelled) return;
    if (outcome.reason === ExternalImportReasonCode.TargetExists) {
      await record(
        item,
        item.key,
        itemResult(
          item,
          ExternalImportItemState.Skipped,
          ExternalImportReasonCode.TargetExists
        )
      );
      return;
    }
    if (outcome.reason === ExternalImportReasonCode.SessionOpen) {
      // The session was opened between the decision and the replacement.
      await record(
        item,
        ledgerKey,
        itemResult(
          item,
          ExternalImportItemState.Skipped,
          ExternalImportReasonCode.SessionOpen
        )
      );
      return;
    }
    const failed = itemResult(
      item,
      ExternalImportItemState.Failed,
      outcome.reason,
      outcome.stage
    );
    if (outcome.detail) failed.detail = outcome.detail;
    await record(item, item.key, failed);
    if (outcome.reason === ExternalImportReasonCode.DiskFull) {
      throw new ImportRunStopped(ExternalImportReasonCode.DiskFull);
    }
  }

  /** The re-run table again, on the full read, and what it says to do. */
  async function handleSession(
    item: RunItem,
    candidate: Candidate,
    session: NormalizedSession
  ): Promise<void> {
    current = {
      source: item.source,
      stage: ExternalImportItemStage.Converting,
    };
    const view = plan.ledger.view;
    const sessionClass = session.class;
    if (
      NEVER_WRITTEN_CLASSES.has(sessionClass) &&
      session.subagentEvidence !== CursorSubagentEvidence.DelegatedPrompt
    ) {
      await record(
        item,
        item.key,
        itemResult(
          item,
          ExternalImportItemState.Skipped,
          sessionClass === ExternalImportSessionClass.Subagent
            ? ExternalImportReasonCode.Subagent
            : ExternalImportReasonCode.InternalHelper
        )
      );
      return;
    }
    const aliasKeys = (session.aliases ?? []).map((alias) =>
      keyOfRef({ source: item.source, sourceSessionId: alias })
    );
    // A newer importer recorded this session in a form this build cannot
    // read; the view lacks it, so writing would import it twice and the fold
    // would refuse the entry. Listing refuses it the same way.
    if (
      [item.key, ...aliasKeys].some((key) =>
        isUnreadLedgerKey(plan.ledger.file, key)
      )
    ) {
      await record(
        item,
        item.key,
        itemResult(
          item,
          ExternalImportItemState.Skipped,
          ExternalImportReasonCode.UnsupportedVersion
        )
      );
      return;
    }
    let found = entryFor(view, item.source, item.sourceSessionId);
    for (const aliasKey of aliasKeys) {
      if (found) break;
      const entry = view.get(aliasKey);
      if (entry) found = { ledgerKey: aliasKey, entry };
    }
    let pair = found?.entry.written
      ? await checkPairOrChanged(found.entry.written, {
          fast: false,
          sessionsDir,
        })
      : undefined;
    // The same conversation under another id whose copy changed in Factory
    // is written as a session of its own; a duplicate whose original never
    // landed is decided again by the copy rules.
    if (
      (found && found.ledgerKey !== item.key && pair !== PairState.Untouched) ||
      (found && isStaleDuplicate(found.entry, represented))
    ) {
      found = undefined;
      pair = undefined;
    }
    const ownTurns = hasOwnTurns(sessionClass, session.fidelity);
    const fileChanged =
      found !== undefined && sourceFileChanged(found.entry, candidate);
    let decision: RerunDecision;
    let duplicateOf: SessionKey | undefined;
    let extraLinks: SessionLink[] = [];
    // A duplicate of a copy that went on is decided by the copy rules, with
    // its entry kept for the write (its id, and any deletion it still owes).
    if (found && !isOutgrownDuplicate(found.entry, ownTurns, fileChanged)) {
      const { entry } = found;
      let change = SourceHistoryChange.Same;
      if (entry.written && pair === PairState.Untouched) {
        change =
          (await historyChangeSince(session, found.ledgerKey, entry.written)) ??
          (fileChanged
            ? SourceHistoryChange.Diverged
            : SourceHistoryChange.Same);
      }
      decision = decideRerun({
        entry,
        targetExists: false,
        ...(pair === undefined ? {} : { pair }),
        openState: host.sessionOpenState(entry.factorySessionId),
        change,
        sourceFileChanged: fileChanged,
        sourceBusy: false,
        includeRemoved,
        replaceRewritten: replaceRewritten.has(item.key),
      });
    } else {
      const check: CopyCheck = {
        key: item.key,
        sessionClass,
        links: resolvedCopyLinks(plan, session.links),
        ...(sessionClass === ExternalImportSessionClass.ImportedFromOtherTool
          ? { comparison: copyComparisonList(session.messages) }
          : {}),
        ...(session.copyListing ? { copyListing: session.copyListing } : {}),
        ...(ownTurns ? { ownTurns } : {}),
      };
      const imported = (key: SessionKey): boolean =>
        view.get(key)?.state === LedgerEntryState.Imported;
      // Only a copy that this run imports, or that is imported already, can
      // stand in for another.
      const siblings = (original: SessionKey): PlannedSession[] =>
        (index.copiesByOriginal.get(original) ?? []).filter(
          (sibling) =>
            (sibling.key !== item.key && runKeys.has(sibling.key)) ||
            imported(sibling.key)
        );
      const copy = copyDecision(check, {
        originalPresent: (original) =>
          (original !== item.key && runKeys.has(original)) ||
          inLedger(view, original),
        siblings,
        imported,
      });
      duplicateOf = copy?.relatedKey;
      if (!copy) {
        // As for a file that extends an imported session: written as a
        // session of its own, linked to each earlier copy it contains.
        extraLinks = copiesContainedIn(check, { siblings, imported }).map(
          (key) => ({ relation: SessionLinkRelation.ForkedFrom, key })
        );
      }
      decision =
        copy?.decision ??
        decideRerun({
          targetExists: false,
          openState: SessionOpenState.NotLoaded,
          change: SourceHistoryChange.Same,
          sourceFileChanged: false,
          sourceBusy: false,
          includeRemoved,
          replaceRewritten: false,
        });
    }
    if (decision.action !== RerunAction.None) {
      await writeSession({
        item,
        candidate,
        session,
        decision,
        found,
        extraLinks,
      });
      return;
    }
    const skipped = itemResult(
      item,
      ExternalImportItemState.Skipped,
      decision.reason ?? ExternalImportReasonCode.Unknown
    );
    if (session.title) skipped.title = session.title;
    if (found && decision.markRemoved) {
      await record(item, found.ledgerKey, skipped, {
        ledger: { ...found.entry, state: LedgerEntryState.Removed },
      });
      return;
    }
    if (!found && duplicateOf !== undefined) {
      // A copy is recorded as a duplicate only once the session it duplicates
      // is represented. That session may be in flight beside it, and is
      // waited for; one that failed or has not started leaves the copy
      // skipped without an entry, so a later run decides it again. Two
      // copies whose files changed since planning can each find the other
      // holds them: the second does not wait, so neither waits for good.
      const related = inFlightItems.get(duplicateOf);
      if (related && !waitReaches(duplicateOf, item.key)) {
        waitsFor.set(item.key, duplicateOf);
        try {
          await settledOrAborted(related, controller.signal);
        } finally {
          waitsFor.delete(item.key);
        }
        if (controller.signal.aborted) return;
      }
      if (!represented(duplicateOf)) {
        await record(item, item.key, skipped);
        return;
      }
      await record(item, item.key, skipped, {
        ledger: ledgerEntryFor({
          importId: job.importId,
          nowMs: host.now(),
          session,
          candidate,
          existing: undefined,
          factorySessionId: computedSessionId(
            plan,
            item.source,
            item.sourceSessionId
          ),
          firstImportRunId: job.importId,
          state: LedgerEntryState.Duplicate,
          ...(decision.reason === undefined ? {} : { reason: decision.reason }),
          filedUnder: session.cwd ?? host.homeDir(),
          flags: session.flags,
          ownSourceSessionId: item.sourceSessionId,
          extraAliases: [],
          extraLinks: [
            { relation: SessionLinkRelation.CopyOf, key: duplicateOf },
          ],
        }),
      });
      return;
    }
    await record(item, found?.ledgerKey ?? item.key, skipped);
  }

  /**
   * One item. Given `overShared`, it is read beside others under
   * `SHARED_READ_LIMITS`, and one too large for them goes there unrecorded.
   */
  async function processItem(
    planSource: PlanSource,
    item: RunItem,
    overShared?: RunItem[]
  ): Promise<void> {
    if (controller.signal.aborted) return;
    checkGate();
    await checkIdentity();
    await keepLease();
    const { candidate } = item;
    if (!candidate) {
      await record(
        item,
        item.key,
        itemResult(
          item,
          ExternalImportItemState.Skipped,
          ExternalImportReasonCode.NotFound
        )
      );
      return;
    }
    current = { source: item.source, stage: ExternalImportItemStage.Reading };
    const found = entryFor(plan.ledger.view, item.source, item.sourceSessionId);
    let read: DeadlineResult<ReadOutcome>;
    try {
      read = await runWithDeadline(
        controller.signal,
        setup.itemDeadlineMs,
        (signal, deadline) =>
          planSource.adapter.read(candidate, {
            ...contextFor(plan, signal, deadline, found?.entry),
            ...(overShared ? { limits: SHARED_READ_LIMITS } : {}),
          })
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!(error instanceof SourceReadRefusal)) {
        logWarn('[ExternalImport] Session could not be read', {
          source: item.source,
          reason: 'read_failed',
        });
      }
      await record(
        item,
        item.key,
        itemResult(
          item,
          ExternalImportItemState.Failed,
          error instanceof SourceReadRefusal
            ? error.reason
            : ExternalImportReasonCode.Unreadable,
          ExternalImportItemStage.Reading
        )
      );
      return;
    }
    if (read.kind === DeadlineOutcome.Cancelled) return;
    if (read.kind === DeadlineOutcome.TimedOut) {
      await record(
        item,
        item.key,
        itemResult(
          item,
          ExternalImportItemState.Failed,
          ExternalImportReasonCode.TimedOut,
          ExternalImportItemStage.Reading
        )
      );
      return;
    }
    const outcome = read.value;
    if (outcome.kind === ReadOutcomeKind.Skip) {
      await record(
        item,
        item.key,
        itemResult(item, ExternalImportItemState.Skipped, outcome.reason)
      );
      return;
    }
    if (outcome.kind === ReadOutcomeKind.Fail) {
      if (outcome.reason === ExternalImportReasonCode.Cancelled) return;
      if (overShared && outcome.reason === ExternalImportReasonCode.TooLarge) {
        overShared.push(item);
        return;
      }
      const failed = itemResult(
        item,
        ExternalImportItemState.Failed,
        outcome.reason,
        outcome.stage
      );
      const detail = itemDetailOf(outcome.detail);
      if (detail) failed.detail = detail;
      await record(item, item.key, failed);
      return;
    }
    if (!readMatchesItem(outcome.session, item)) {
      await record(
        item,
        item.key,
        itemResult(
          item,
          ExternalImportItemState.Skipped,
          ExternalImportReasonCode.ChangedSinceReview
        )
      );
      return;
    }
    await handleSession(item, candidate, outcome.session);
  }

  /** One item; an error that is not a reason to stop fails only this item. */
  async function processSafely(
    planSource: PlanSource,
    item: RunItem,
    overShared?: RunItem[]
  ): Promise<RunStop | undefined> {
    try {
      await processItem(planSource, item, overShared);
      return undefined;
    } catch (error) {
      const reason = stopReasonOf(error);
      if (reason !== undefined) {
        logStateStop(error);
        return { reason, cause: error };
      }
      logWarn('[ExternalImport] Imported session failed', {
        source: item.source,
        reason: getErrorCode(error) ?? 'unknown',
      });
      try {
        await record(
          item,
          item.key,
          itemResult(
            item,
            ExternalImportItemState.Failed,
            ExternalImportReasonCode.InternalError,
            ExternalImportItemStage.Converting
          )
        );
        return undefined;
      } catch (recordError) {
        const stop =
          stopReasonOf(recordError) ?? ExternalImportReasonCode.InternalError;
        logWarn('[ExternalImport] Imported session failure was not recorded', {
          reason: stop,
          ...StateUnwritable.fieldsOf(recordError),
        });
        return { reason: stop, cause: recordError };
      }
    }
  }

  /** The sessions of one source; resolves with the reason to stop, if any. */
  async function runSource(
    source: ExternalImportSource,
    sourceItems: readonly RunItem[]
  ): Promise<RunStop | undefined> {
    const planSource = plan.sources.get(source);
    if (
      !planSource ||
      planSource.availability !== ExternalImportSourceAvailability.Available
    ) {
      const reason =
        planSource?.unavailableReason ?? ExternalImportReasonCode.NotFound;
      for (const item of sourceItems) {
        await record(
          item,
          item.key,
          itemResult(
            item,
            ExternalImportItemState.Failed,
            reason,
            ExternalImportItemStage.Reading
          )
        );
      }
      return undefined;
    }
    setSourceState(source, ExternalImportSourceState.Running);
    await persist(true);
    emit(true);
    const inFlight = new Set<Promise<void>>();
    const largeInFlight = new Set<Promise<void>>();
    const stops: RunStop[] = [];
    const overShared: RunItem[] = [];
    const start = (item: RunItem, large: boolean): Promise<void> => {
      const task = processSafely(
        planSource,
        item,
        large ? undefined : overShared
      ).then((stop) => {
        if (stop !== undefined) {
          stops.push(stop);
          if (stop.reason !== ExternalImportReasonCode.FeatureUnavailable) {
            controller.abort();
          }
        }
        largeInFlight.delete(task);
        inFlight.delete(task);
        inFlightItems.delete(item.key);
      });
      inFlight.add(task);
      inFlightItems.set(item.key, task);
      if (large) largeInFlight.add(task);
      return task;
    };
    for (const item of sourceItems) {
      const large = (item.candidate?.sizeBytes ?? 0) > LARGE_FILE_BYTES;
      while (
        !canStart({
          large,
          inFlight: inFlight.size,
          largeInFlight: largeInFlight.size > 0,
        })
      ) {
        await Promise.race(inFlight);
      }
      if (stops.length > 0 || controller.signal.aborted) break;
      // Held in `inFlight`, and awaited with the rest below.
      void start(item, large);
    }
    await Promise.all(inFlight);
    for (const item of overShared) {
      if (stops.length > 0 || controller.signal.aborted) break;
      await start(item, true);
    }
    const [stop] = stops;
    if (stop !== undefined) return stop;
    setSourceState(source, ExternalImportSourceState.Done);
    return undefined;
  }

  /** Sends the cloud records this run owes; what has not landed stays pending. */
  async function syncRecords(): Promise<void> {
    const owed: {
      key: SessionKey;
      itemKey: SessionKey;
      factorySessionId: string;
      reviveDeleted: boolean;
    }[] = [];
    for (const [key, itemKey] of writtenKeys) {
      const entry = plan.ledger.view.get(key);
      if (entry?.cloudRecord?.state === CloudRecordState.Pending) {
        owed.push({
          key,
          itemKey,
          factorySessionId: entry.factorySessionId,
          reviveDeleted: entry.cloudRecord.reviveDeleted === true,
        });
      }
    }
    if (owed.length === 0) return;
    current = undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), RECORD_SETTLE_MS);
      timer.unref?.();
    });
    let outcomes;
    try {
      outcomes = await Promise.race([
        host.syncImportedSessionRecords(
          owed.map(({ factorySessionId, reviveDeleted }) =>
            reviveDeleted
              ? { factorySessionId, reviveDeleted }
              : { factorySessionId }
          )
        ),
        timedOut,
      ]);
    } catch (error) {
      logWarn('[ExternalImport] Cloud records were not sent', {
        reason: getErrorCode(error) ?? 'unknown',
      });
      outcomes = undefined;
    } finally {
      clearTimeout(timer);
    }
    const byId = new Map(
      (outcomes ?? []).map((outcome) => [outcome.factorySessionId, outcome])
    );
    const nowMs = host.now();
    const stillPending = new Set<SessionKey>();
    await mutateLedger(host, job.scope, (file) => {
      for (const { key, factorySessionId } of owed) {
        const entry = file.entries[key];
        if (
          !entry?.cloudRecord ||
          entry.factorySessionId !== factorySessionId ||
          entry.cloudRecord.state !== CloudRecordState.Pending
        ) {
          continue;
        }
        const outcome = byId.get(factorySessionId);
        let { cloudRecord } = entry;
        if (outcome) {
          cloudRecord = cloudRecordAfter(cloudRecord, outcome, nowMs);
          file.entries[key] = { ...entry, cloudRecord };
          if (outcome.outcome === RecordOutcomeKind.Refused) {
            logWarn('[ExternalImport] Cloud record registration was refused', {
              reason: cloudRecord.reason ?? 'refused',
              ...(outcome.httpStatus === undefined
                ? {}
                : { httpStatus: outcome.httpStatus }),
            });
          }
        }
        if (cloudRecord.state === CloudRecordState.Pending) {
          stillPending.add(key);
        }
      }
    });
    // A session whose record has not landed yet says so in the results.
    for (const { key, itemKey } of owed) {
      if (!stillPending.has(key)) continue;
      const result = results.get(itemKey);
      if (!result) continue;
      const flags = new Set(result.flags ?? []);
      flags.add(ExternalImportSessionFlag.CloudRecordPending);
      const updated: ItemResult = { ...result, flags: [...flags] };
      await appendJournalLine(host, job.importId, {
        t: 'result',
        key,
        item: updated,
      });
      setResult(updated);
    }
  }

  /** "Import the next 1,000": sessions of the filters this run did not take. */
  async function countRemaining(): Promise<number | undefined> {
    try {
      return (
        await eligibleSessions(plan, job.filters, continuationExcludedOf(job))
      ).length;
    } catch (error) {
      logWarn('[ExternalImport] Remaining sessions could not be counted', {
        reason: getErrorCode(error) ?? 'unknown',
        ...StateUnwritable.fieldsOf(error),
      });
      return undefined;
    }
  }

  function settle(): void {
    if (settled) return;
    clearInterval(renewTimer);
    if (setup.onProgress) emitNow(true);
    settled = true;
    const ended = snapshot();
    logInfo('[ExternalImport] External import run ended', {
      state: ended.state,
      processedCount: ended.sources.reduce(
        (sum, s) => sum + s.sessions.imported,
        0
      ),
      updatedCount: ended.sources.reduce(
        (sum, s) => sum + s.sessions.updated,
        0
      ),
      skippedCount: ended.sources.reduce(
        (sum, s) => sum + s.sessions.skipped,
        0
      ),
      errorCount: ended.sources.reduce((sum, s) => sum + s.sessions.failed, 0),
    });
    resolveFinished(ended);
  }

  async function finish(stoppedFor: RunStop | undefined): Promise<void> {
    let stop = stoppedFor?.reason;
    let cause = stoppedFor?.cause;
    current = undefined;
    if (stopped) return;
    if (stop === ExternalImportReasonCode.Interrupted || leaseLost) {
      // Another process may hold the lease and recover this run; nothing more
      // is written here.
      job = {
        ...job,
        state: ExternalImportJobState.Interrupted,
        endedAtMs: host.now(),
      };
      settle();
      return;
    }
    let state: ExternalImportJobState;
    try {
      await folding;
      if (stop === undefined && cancelRequested) {
        for (const item of items) {
          if (answered.has(item.key)) continue;
          await record(
            item,
            item.key,
            itemResult(
              item,
              ExternalImportItemState.Failed,
              ExternalImportReasonCode.Cancelled
            )
          );
        }
      }
      // With the gate off the run pauses: nothing is rolled back, and Resume
      // takes up the sessions it did not reach once the gate is on again.
      state =
        stop === ExternalImportReasonCode.FeatureUnavailable
          ? ExternalImportJobState.Interrupted
          : stop !== undefined
            ? ExternalImportJobState.Failed
            : cancelRequested
              ? ExternalImportJobState.Cancelled
              : ExternalImportJobState.Completed;
      if (state === ExternalImportJobState.Completed) {
        await setState(ExternalImportJobState.Finishing);
      }
      if (!isStateRefusal(cause)) await fold();
      if (
        state === ExternalImportJobState.Completed ||
        state === ExternalImportJobState.Cancelled
      ) {
        await syncRecords();
      }
      if (state === ExternalImportJobState.Completed) {
        const remaining = await countRemaining();
        if (remaining !== undefined) job = { ...job, remaining };
      }
    } catch (error) {
      state = ExternalImportJobState.Failed;
      stop = stopReasonOf(error) ?? ExternalImportReasonCode.InternalError;
      cause = error;
      logWarn('[ExternalImport] External import run could not finish', {
        reason: stop,
        ...StateUnwritable.fieldsOf(error),
      });
    }
    if (stopped) return;
    if (leaseLost) {
      job = {
        ...job,
        state: ExternalImportJobState.Interrupted,
        endedAtMs: host.now(),
      };
      settle();
      return;
    }
    const endedJob = (): JobFile => ({
      ...jobNow(),
      state,
      endedAtMs: host.now(),
      ...(stop === undefined ? {} : { failureReason: stop }),
    });
    // The journal keeps the end either way. After a refusal the same file
    // gives again, so the end is not folded a second time. The job file is
    // still saved when the fold did not land: `writeJobFile` refuses to
    // write over a job file it cannot read or one a newer Factory wrote.
    const refused = isStateRefusal(cause);
    let folded = false;
    try {
      await appendJournalLine(host, job.importId, {
        t: 'state',
        state,
        ...(stop === undefined ? {} : { failureReason: stop }),
      });
      if (!refused) {
        job = await foldJournal(host, jobNow());
        itemsStale = false;
        folded = true;
      }
    } catch (error) {
      logWarn('[ExternalImport] External import run end was not recorded', {
        reason: stopReasonOf(error) ?? 'unknown',
        ...StateUnwritable.fieldsOf(error),
      });
    }
    if (!folded) {
      job = endedJob();
      try {
        await writeJobFile(host, job);
      } catch (writeError) {
        logWarn(
          '[ExternalImport] External import job file was not written at the end',
          {
            reason: stopReasonOf(writeError) ?? 'unknown',
            ...StateUnwritable.fieldsOf(writeError),
          }
        );
      }
    }
    try {
      await pruneJobFiles(host, host.now());
    } catch (error) {
      logWarn('[ExternalImport] Old external import runs were not pruned', {
        reason: getErrorCode(error) ?? 'unknown',
        ...StateUnwritable.fieldsOf(error),
      });
    }
    try {
      await releaseLease(host, lease);
    } catch (error) {
      logWarn('[ExternalImport] External import lease was not released', {
        reason: getErrorCode(error) ?? 'unknown',
        ...StateUnwritable.fieldsOf(error),
      });
    }
    settle();
  }

  /** Journals one result of the setup step; it then counts in the results. */
  async function recordSetupItem(result: ItemResult): Promise<void> {
    if (stopped || leaseLost) return;
    await appendJournalLine(host, job.importId, {
      t: 'result',
      key: result.key,
      item: result,
    });
    setResult(result);
    await persist(false);
    emit(false);
  }

  async function applySetup(): Promise<void> {
    const { setupStep } = setup;
    if (!setupStep?.hasItems(jobNow())) return;
    await setState(ExternalImportJobState.ApplyingSetup);
    checkGate();
    await checkIdentity();
    await keepLease();
    await setupStep.run({
      importId: job.importId,
      job: jobNow(),
      signal: controller.signal,
      recordItem: recordSetupItem,
    });
  }

  async function drive(): Promise<void> {
    let stop: RunStop | undefined;
    try {
      await applySetup();
      // A cancel during setup starts no session.
      if (!controller.signal.aborted) {
        await setState(ExternalImportJobState.ImportingSessions);
        logInfo('[ExternalImport] External import run started', {
          totalCount: items.length,
        });
        for (const source of SOURCE_ORDER) {
          const sourceItems = items.filter((item) => item.source === source);
          if (sourceItems.length === 0) continue;
          if (controller.signal.aborted) break;
          stop = await runSource(source, sourceItems);
          if (stop !== undefined) break;
          await fold();
        }
      }
    } catch (error) {
      stop = {
        reason: stopReasonOf(error) ?? ExternalImportReasonCode.InternalError,
        cause: error,
      };
      if (stopReasonOf(error) === undefined) {
        logWarn('[ExternalImport] External import run failed', {
          reason: getErrorCode(error) ?? 'unknown',
        });
      } else {
        logStateStop(error);
      }
    }
    await finish(stop);
  }

  void drive().catch((error: unknown) => {
    logWarn('[ExternalImport] External import run could not be ended', {
      reason: getErrorCode(error) ?? 'unknown',
      ...StateUnwritable.fieldsOf(error),
    });
    settle();
  });

  return {
    importId: job.importId,
    job: jobNow,
    current: () => current,
    finished,
    cancel() {
      if (
        settled ||
        stopped ||
        cancelRequested ||
        isFinalJobState(job.state) ||
        job.state === ExternalImportJobState.Finishing
      ) {
        return;
      }
      cancelRequested = true;
      controller.abort();
      job = { ...job, state: ExternalImportJobState.Cancelling };
      persist(true).catch((error: unknown) => {
        logWarn(
          '[ExternalImport] External import job file was not written on cancel',
          {
            reason: stopReasonOf(error) ?? 'unknown',
            ...StateUnwritable.fieldsOf(error),
          }
        );
      });
      emit(true);
    },
    shutdown() {
      if (settled || stopped) return;
      stopped = true;
      controller.abort();
      const nowMs = host.now();
      job = {
        ...jobNow(),
        state: ExternalImportJobState.Interrupted,
        updatedAtMs: nowMs,
        endedAtMs: nowMs,
      };
      if (!leaseLost) {
        try {
          appendJournalLineSync(host, job.importId, {
            t: 'state',
            state: ExternalImportJobState.Interrupted,
          });
          writeJobFileSync(host, job);
        } catch (error) {
          logWarn(
            '[ExternalImport] External import run was not marked interrupted',
            {
              reason: stopReasonOf(error) ?? 'unknown',
              ...StateUnwritable.fieldsOf(error),
            }
          );
        }
        releaseLeaseSync(host, lease);
      }
      current = undefined;
      settle();
    },
  };
}
