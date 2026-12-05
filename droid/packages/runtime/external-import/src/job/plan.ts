import { randomUUID } from 'node:crypto';

import {
  ExternalImportFidelity,
  ExternalImportReasonCode,
  ExternalImportSessionClass,
  ExternalImportSessionFlag,
  ExternalImportSource,
  ExternalImportSourceAvailability,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo, logWarn } from '@factory/logging';
import { mapConcurrently } from '@factory/utils/promise';

import {
  LedgerEntryState,
  ReadOutcomeKind,
  SessionLinkRelation,
} from '../enums';
import { SourceReadRefusal, TestRootOverrideInvalid } from '../errors';
import { sessionKeyOf } from '../ids';
import { createClaudeCodeAdapter } from '../sources/claude-code/adapter';
import { createCodexAdapter } from '../sources/codex/adapter';
import { copyComparisonList } from '../sources/codex/copies';
import { createCursorAdapter } from '../sources/cursor/adapter';
import { isCancellation } from '../sources/read-fs';
import { EMPTY_LEDGER_VIEW } from '../state/constants';
import { createLedgerView, ledgerFileStamp, loadLedger } from '../state/ledger';
import { loadScanCache, saveScanCache } from '../state/scan-cache';
import { ledgerScopeOf } from './access';
import {
  ALL_TIME_WINDOW_KEY,
  DEFAULT_WINDOW_MS,
  DESCRIBE_CONCURRENCY,
  LARGE_FILE_BYTES,
  NOT_INCLUDED_REASONS,
  PLAN_TTL_MS,
  READ_LIMITS,
  SHARED_READ_LIMITS,
  SOURCE_PRECEDENCE,
} from './constants';
import { DeadlineOutcome } from './enums';
import { historyChangeSince } from './history';

import type { LedgerFile } from '../state/types';
import type {
  Candidate,
  DiscoverParams,
  FactsReuse,
  ImporterHost,
  ImporterIdentity,
  LedgerEntry,
  LedgerView,
  ListContext,
  MetadataSourceSummary,
  ReadContext,
  ReadOutcome,
  SessionFacts,
  SessionKey,
  SessionLink,
  SourceAdapter,
  SourceSummary,
} from '../types';
import type {
  DeadlineResult,
  FullReadSummary,
  Plan,
  PlanSource,
} from './types';

/** The adapters of one plan, one for every source; each plan gets fresh ones. */
export function createDefaultAdapters(): SourceAdapter[] {
  const adapters: Record<ExternalImportSource, SourceAdapter> = {
    [ExternalImportSource.ClaudeCode]: createClaudeCodeAdapter(),
    [ExternalImportSource.Codex]: createCodexAdapter(),
    [ExternalImportSource.Cursor]: createCursorAdapter(),
  };
  return Object.values(adapters);
}

/** The adapters in source precedence; none is left out. */
function inSourceOrder(adapters: readonly SourceAdapter[]): SourceAdapter[] {
  return [...adapters].sort(
    (a, b) => SOURCE_PRECEDENCE[a.source] - SOURCE_PRECEDENCE[b.source]
  );
}

export function windowKey(sinceMs: number | undefined): string {
  return sinceMs === undefined ? ALL_TIME_WINDOW_KEY : String(sinceMs);
}

/** One sighting of a file, as the metadata pass compares it. */
function sightingKey(path: string, sizeBytes: number, mtimeMs: number): string {
  return JSON.stringify([path, sizeBytes, mtimeMs]);
}

/** Level 0 test: a file last modified before the window cannot have later activity. */
export function inWindow(
  candidate: Candidate,
  sinceMs: number | undefined
): boolean {
  return sinceMs === undefined || candidate.mtimeMs >= sinceMs;
}

/** The start of the default window of a plan, as the dialog shows it. */
export function defaultWindowStart(plan: Plan): number {
  return plan.createdAtMs - DEFAULT_WINDOW_MS;
}

/**
 * Runs `run` with a progress deadline: if it does not call `touch` for
 * `timeoutMs`, its signal is aborted and the result is `timed_out` without
 * waiting for it to settle. A cancelled parent ends it the same way.
 */
export async function runWithDeadline<T>(
  parent: AbortSignal,
  timeoutMs: number,
  run: (signal: AbortSignal, deadline: { touch(): void }) => Promise<T>
): Promise<DeadlineResult<T>> {
  if (parent.aborted) return { kind: DeadlineOutcome.Cancelled };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settleEarly: (outcome: DeadlineResult<T>) => void = () => undefined;
  const early = new Promise<DeadlineResult<T>>((resolve) => {
    settleEarly = resolve;
  });
  const arm = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort();
      settleEarly({ kind: DeadlineOutcome.TimedOut });
    }, timeoutMs);
  };
  const onParentAbort = (): void => {
    controller.abort();
    settleEarly({ kind: DeadlineOutcome.Cancelled });
  };
  parent.addEventListener('abort', onParentAbort, { once: true });
  arm();
  try {
    const running = run(controller.signal, { touch: arm }).then(
      (value): DeadlineResult<T> => ({ kind: DeadlineOutcome.Done, value })
    );
    // The run may reject after the deadline won; nothing waits for it then.
    running.catch(() => undefined);
    return await Promise.race([running, early]);
  } catch (error) {
    if (parent.aborted) return { kind: DeadlineOutcome.Cancelled };
    if (controller.signal.aborted) return { kind: DeadlineOutcome.TimedOut };
    throw error;
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', onParentAbort);
  }
}

/**
 * The ledger entry a source session is imported under: its own key, or the
 * key of an entry that lists it as an alias.
 */
export function entryFor(
  view: LedgerView,
  source: ExternalImportSource,
  sourceSessionId: string
): { ledgerKey: SessionKey; entry: LedgerEntry } | undefined {
  const key = sessionKeyOf(source, sourceSessionId);
  const own = view.get(key);
  if (own) return { ledgerKey: key, entry: own };
  const alias = view.findByAlias(source, sourceSessionId);
  return alias ? { ledgerKey: alias.key, entry: alias.entry } : undefined;
}

/** Whether a source file differs in size or time from where the entry last saw it. */
export function sourceFileChanged(
  entry: LedgerEntry,
  candidate: Candidate
): boolean {
  const seen =
    entry.sightings.find((sighting) => sighting.path === candidate.path) ??
    entry.sightings[0];
  return (
    seen === undefined ||
    seen.sizeBytes !== candidate.sizeBytes ||
    seen.mtimeMs !== candidate.mtimeMs
  );
}

/**
 * An imported session written without part of its history. What it lacked
 * can arrive in another file, such as a restored Codex base, so the
 * session's own file is no sign of change.
 */
export function isPartialImport(entry: LedgerEntry): boolean {
  return (
    entry.state === LedgerEntryState.Imported &&
    entry.written !== undefined &&
    (entry.flags ?? []).includes(ExternalImportSessionFlag.Partial)
  );
}

/** Cursor keys of the paths the ledger saw Cursor transcripts at, per ledger read. */
const cursorKeysByLedgerPath = new WeakMap<
  LedgerFile,
  Map<string, SessionKey>
>();

/** The Cursor transcript at `path`, as the plan lists it or the ledger last saw it. */
function cursorKeyAt(plan: Plan, path: string): SessionKey | undefined {
  const cursor = ExternalImportSource.Cursor;
  const facts = plan.sources.get(cursor)?.facts.get(path);
  if (facts) return sessionKeyOf(cursor, facts.sourceSessionId);
  const { file } = plan.ledger;
  let byPath = cursorKeysByLedgerPath.get(file);
  if (!byPath) {
    byPath = new Map();
    const prefix = `${cursor}:`;
    for (const [key, entry] of Object.entries(file.entries)) {
      if (!key.startsWith(prefix)) continue;
      const cursorKey = sessionKeyOf(cursor, key.slice(prefix.length));
      for (const seen of [
        entry.readPath,
        ...entry.sightings.map((sighting) => sighting.path),
      ]) {
        if (seen !== undefined && !byPath.has(seen))
          byPath.set(seen, cursorKey);
      }
    }
    cursorKeysByLedgerPath.set(file, byPath);
  }
  return byPath.get(path);
}

/**
 * `links` with each `copy_of` link that names a Cursor file keyed by the
 * transcript at that file, when the plan or the ledger knows it.
 */
export function resolvedCopyLinks(
  plan: Plan,
  links: readonly SessionLink[]
): SessionLink[] {
  return links.map((link) => {
    if (
      link.relation !== SessionLinkRelation.CopyOf ||
      link.originPath === undefined
    ) {
      return link;
    }
    const key = cursorKeyAt(plan, link.originPath);
    return key === undefined || key === link.key ? link : { ...link, key };
  });
}

/** The original a copy that another tool made names, if any. */
export function copyOriginalOf(
  links: SessionFacts['links']
): SessionKey | undefined {
  return links?.find((link) => link.relation === SessionLinkRelation.CopyOf)
    ?.key;
}

/** Every key the plan has facts for, across its sources. */
function plannedKeys(plan: Plan): Set<SessionKey> {
  const keys = new Set<SessionKey>();
  for (const planSource of plan.sources.values()) {
    for (const facts of planSource.facts.values()) {
      if (facts.skip === undefined) {
        keys.add(sessionKeyOf(planSource.source, facts.sourceSessionId));
      }
    }
  }
  return keys;
}

function liveLedgerView(plan: Pick<Plan, 'ledger'>): LedgerView {
  return {
    get: (key) => plan.ledger.view.get(key),
    findByAlias: (source, id) => plan.ledger.view.findByAlias(source, id),
    findByFirstKeySha256: (sha256) =>
      plan.ledger.view.findByFirstKeySha256(sha256),
    findByFirstUserMessageSha256: (sha256) =>
      plan.ledger.view.findByFirstUserMessageSha256(sha256),
  };
}

/** Folders of sessions this plan found and of sessions already imported. */
function knownFolders(plan: Plan): Set<string> {
  const folders = new Set<string>();
  for (const planSource of plan.sources.values()) {
    for (const facts of planSource.facts.values()) {
      if (facts.cwd) folders.add(facts.cwd);
    }
  }
  for (const entry of Object.values(plan.ledger.file.entries)) {
    if (entry.filedUnder) folders.add(entry.filedUnder);
  }
  return folders;
}

/** What an adapter gets for one read of this plan. */
export function contextFor(
  plan: Plan,
  signal: AbortSignal,
  deadline: { touch(): void },
  ledgerEntry?: LedgerEntry
): ReadContext {
  const context: ReadContext = {
    host: plan.host,
    window: {},
    ledger: liveLedgerView(plan),
    knownFolders: async () => knownFolders(plan),
    signal,
    deadline,
    limits: READ_LIMITS,
  };
  if (ledgerEntry) context.ledgerEntry = ledgerEntry;
  return context;
}

function emptyPlanSource(adapter: SourceAdapter): PlanSource {
  return {
    source: adapter.source,
    adapter,
    availability: ExternalImportSourceAvailability.Unavailable,
    roots: [],
    candidates: [],
    facts: new Map(),
    refused: new Map(),
    fullReads: new Map(),
    windows: new Map(),
    completeWindows: new Set(),
    describing: new Map(),
    level1Default: Promise.resolve(),
  };
}

function unavailable(
  planSource: PlanSource,
  reason: ExternalImportReasonCode
): PlanSource {
  planSource.availability = ExternalImportSourceAvailability.Unavailable;
  planSource.unavailableReason = reason;
  return planSource;
}

/** Level 0: the roots of one source and its candidate files, without opening them. */
async function listSourceFiles(input: {
  host: ImporterHost;
  adapter: SourceAdapter;
  extraRoots: DiscoverParams['extraRoots'];
  signal: AbortSignal;
  itemDeadlineMs: number;
  context(signal: AbortSignal, deadline: { touch(): void }): ListContext;
}): Promise<PlanSource> {
  const { adapter } = input;
  const planSource = emptyPlanSource(adapter);
  const extra = (input.extraRoots ?? [])
    .filter((root) => root.source === adapter.source)
    .map((root) => root.path);
  let result;
  try {
    result = await runWithDeadline(
      input.signal,
      input.itemDeadlineMs,
      async (signal, deadline) => {
        const roots = await adapter.findRoots(input.host, extra);
        deadline.touch();
        const candidates: Candidate[] = [];
        const seen = new Set<string>();
        const context = input.context(signal, deadline);
        let refused: SourceReadRefusal | undefined;
        let listedRoots = 0;
        for (const root of roots) {
          try {
            for await (const candidate of adapter.listCandidates(
              root,
              context
            )) {
              deadline.touch();
              if (seen.has(candidate.path)) continue;
              seen.add(candidate.path);
              candidates.push(candidate);
            }
            listedRoots++;
          } catch (error) {
            if (
              !(error instanceof SourceReadRefusal) ||
              isCancellation(error, signal)
            ) {
              throw error;
            }
            // One unreadable root leaves the others available.
            logWarn('[ExternalImport] Source root could not be listed', {
              source: adapter.source,
              reason: error.reason,
            });
            refused ??= error;
          }
        }
        if (refused && listedRoots === 0) throw refused;
        return { roots, candidates };
      }
    );
  } catch (error) {
    // A test override of the wrong shape is a broken test setup, not a
    // source to show as unavailable.
    if (error instanceof TestRootOverrideInvalid) throw error;
    if (error instanceof SourceReadRefusal) {
      logWarn('[ExternalImport] Source could not be listed', {
        source: adapter.source,
        reason: error.reason,
      });
      return unavailable(planSource, error.reason);
    }
    logWarn('[ExternalImport] Source listing failed', {
      source: adapter.source,
      reason: 'list_failed',
    });
    return unavailable(planSource, ExternalImportReasonCode.Unreadable);
  }
  if (result.kind === DeadlineOutcome.TimedOut) {
    logWarn('[ExternalImport] Source listing timed out', {
      source: adapter.source,
    });
    return unavailable(planSource, ExternalImportReasonCode.TimedOut);
  }
  if (result.kind === DeadlineOutcome.Cancelled) {
    return unavailable(planSource, ExternalImportReasonCode.Cancelled);
  }
  const { roots, candidates } = result.value;
  if (roots.length === 0) {
    return unavailable(planSource, ExternalImportReasonCode.NotFound);
  }
  planSource.availability = ExternalImportSourceAvailability.Available;
  planSource.roots = roots;
  planSource.candidates = candidates.sort(
    (a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path)
  );
  return planSource;
}

/** Level 0 of one source for a plan, with its scan cache. */
async function discoverSource(
  plan: Plan,
  adapter: SourceAdapter
): Promise<PlanSource> {
  const planSource = await listSourceFiles({
    host: plan.host,
    adapter,
    extraRoots: plan.extraRoots,
    signal: plan.abort.signal,
    itemDeadlineMs: plan.itemDeadlineMs,
    context: (signal, deadline) => contextFor(plan, signal, deadline),
  });
  if (
    planSource.availability === ExternalImportSourceAvailability.Available &&
    adapter.usesFileFactsCache !== false
  ) {
    planSource.scanCache = await loadScanCache(plan.host, adapter.source);
  }
  return planSource;
}

const factsReuses = new WeakMap<PlanSource, Promise<FactsReuse | undefined>>();

/**
 * The source's check of cached facts, prepared once per plan. Undefined
 * when it could not be prepared, so every file is described again.
 */
function factsReuseFor(
  plan: Plan,
  planSource: PlanSource
): Promise<FactsReuse | undefined> {
  let reuse = factsReuses.get(planSource);
  if (!reuse) {
    reuse = (async () => {
      try {
        const result = await runWithDeadline(
          plan.abort.signal,
          plan.itemDeadlineMs,
          (signal, deadline) =>
            planSource.adapter.prepareReuse
              ? planSource.adapter.prepareReuse(
                  contextFor(plan, signal, deadline)
                )
              : Promise.resolve(undefined)
        );
        return result.kind === DeadlineOutcome.Done ? result.value : undefined;
      } catch (error) {
        if (!isCancellation(error, plan.abort.signal)) {
          logWarn('[ExternalImport] Cached facts could not be checked', {
            source: planSource.source,
            reason: 'reuse_failed',
          });
        }
        return undefined;
      }
    })();
    factsReuses.set(planSource, reuse);
  }
  return reuse;
}

/** Level 1 of one candidate, from the scan cache when size and time match. */
function describeCandidate(
  plan: Plan,
  planSource: PlanSource,
  candidate: Candidate
): Promise<void> {
  const known = planSource.describing.get(candidate.path);
  if (known) return known;
  const work = (async () => {
    const { adapter } = planSource;
    const cached = planSource.scanCache?.get(candidate.path);
    if (
      cached &&
      cached.sizeBytes === candidate.sizeBytes &&
      cached.mtimeMs === candidate.mtimeMs
    ) {
      // Reused facts are not written back: the entry keeps what `describe`
      // said, which is what the reuse check reads it as.
      const facts = adapter.prepareReuse
        ? (await factsReuseFor(plan, planSource))?.(candidate, cached.facts)
        : cached.facts;
      if (facts) {
        planSource.facts.set(candidate.path, facts);
        return;
      }
    }
    try {
      const result = await runWithDeadline(
        plan.abort.signal,
        plan.itemDeadlineMs,
        (signal, deadline) =>
          adapter.describe(candidate, contextFor(plan, signal, deadline))
      );
      if (result.kind === DeadlineOutcome.Done) {
        planSource.facts.set(candidate.path, result.value);
        planSource.scanCache?.set(candidate.path, {
          sizeBytes: candidate.sizeBytes,
          mtimeMs: candidate.mtimeMs,
          facts: result.value,
        });
      } else if (result.kind === DeadlineOutcome.TimedOut) {
        planSource.refused.set(
          candidate.path,
          ExternalImportReasonCode.TimedOut
        );
      }
    } catch (error) {
      if (error instanceof SourceReadRefusal) {
        if (error.reason !== ExternalImportReasonCode.Cancelled) {
          planSource.refused.set(candidate.path, error.reason);
        }
        return;
      }
      if (plan.abort.signal.aborted) return;
      logWarn('[ExternalImport] Session could not be described', {
        source: planSource.source,
        reason: 'describe_failed',
      });
      planSource.refused.set(
        candidate.path,
        ExternalImportReasonCode.Unreadable
      );
    }
  })();
  planSource.describing.set(candidate.path, work);
  return work;
}

/** What a full read says, without the messages. */
async function summarizeOutcome(
  outcome: ReadOutcome,
  found: { ledgerKey: SessionKey; entry: LedgerEntry } | undefined
): Promise<FullReadSummary> {
  if (outcome.kind === ReadOutcomeKind.Skip) {
    return { kind: outcome.kind, reason: outcome.reason };
  }
  if (outcome.kind === ReadOutcomeKind.Fail) {
    return { kind: outcome.kind, reason: outcome.reason };
  }
  const { session } = outcome;
  const summary: FullReadSummary = {
    kind: outcome.kind,
    class: session.class,
    flags: session.flags,
    links: session.links,
    messageCount: session.messages.length,
    title: session.title,
    fidelity: session.fidelity,
  };
  if (session.aliases) summary.aliases = session.aliases;
  if (session.class === ExternalImportSessionClass.ImportedFromOtherTool) {
    summary.comparison = copyComparisonList(session.messages);
    if (session.copyListing) summary.copyListing = session.copyListing;
  }
  const written = found?.entry.written;
  if (found && written) {
    const change = await historyChangeSince(session, found.ledgerKey, written);
    if (change !== undefined) summary.change = change;
  }
  return summary;
}

/**
 * Level 2 of one candidate. A read that does not finish leaves it
 * provisional. Under limits short of `READ_LIMITS`, a session too large for
 * them is left unrecorded and the result is true: it is read again alone.
 */
async function fullRead(
  plan: Plan,
  planSource: PlanSource,
  candidate: Candidate,
  limits: ReadContext['limits']
): Promise<boolean> {
  const facts = planSource.facts.get(candidate.path);
  if (!facts) return false;
  const found = entryFor(
    plan.ledger.view,
    planSource.source,
    facts.sourceSessionId
  );
  const shared = limits.maxSessionBytes < READ_LIMITS.maxSessionBytes;
  try {
    const result = await runWithDeadline(
      plan.abort.signal,
      plan.itemDeadlineMs,
      (signal, deadline) =>
        planSource.adapter.read(candidate, {
          ...contextFor(plan, signal, deadline, found?.entry),
          limits,
        })
    );
    if (result.kind !== DeadlineOutcome.Done) return false;
    const outcome = result.value;
    if (
      shared &&
      outcome.kind === ReadOutcomeKind.Fail &&
      outcome.reason === ExternalImportReasonCode.TooLarge
    ) {
      return true;
    }
    planSource.fullReads.set(
      candidate.path,
      await summarizeOutcome(outcome, found)
    );
  } catch (error) {
    if (error instanceof SourceReadRefusal) {
      if (error.reason !== ExternalImportReasonCode.Cancelled) {
        planSource.fullReads.set(candidate.path, {
          kind: ReadOutcomeKind.Fail,
          reason: error.reason,
        });
      }
      return false;
    }
    if (plan.abort.signal.aborted) return false;
    logWarn('[ExternalImport] Session could not be read in full', {
      source: planSource.source,
      reason: 'full_read_failed',
    });
  }
  return false;
}

/**
 * Candidates whose list entry needs the whole file: an imported session or a
 * superseded copy whose file changed, a partial import, files that share a
 * first row id, a copy another tool made whose facts read only the head of
 * the file, and copies of an original that is in neither the plan nor the
 * ledger, when there are several of them.
 */
function needingFullRead(
  plan: Plan,
  planSource: PlanSource,
  candidates: readonly Candidate[]
): Candidate[] {
  const firstRows = new Map<string, number>();
  const copies = new Map<SessionKey, number>();
  const planned = plannedKeys(plan);
  const orphanOriginal = (facts: SessionFacts): SessionKey | undefined => {
    if (facts.class !== ExternalImportSessionClass.ImportedFromOtherTool) {
      return undefined;
    }
    const original = copyOriginalOf(
      facts.links && resolvedCopyLinks(plan, facts.links)
    );
    if (!original || planned.has(original)) return undefined;
    return plan.ledger.view.get(original) ? undefined : original;
  };
  for (const candidate of candidates) {
    const facts = planSource.facts.get(candidate.path);
    if (!facts || facts.skip) continue;
    if (facts.firstRowId !== undefined) {
      firstRows.set(
        facts.firstRowId,
        (firstRows.get(facts.firstRowId) ?? 0) + 1
      );
    }
    const original = orphanOriginal(facts);
    if (original) copies.set(original, (copies.get(original) ?? 0) + 1);
  }
  return candidates.filter((candidate) => {
    if (planSource.fullReads.has(candidate.path)) return false;
    const facts = planSource.facts.get(candidate.path);
    if (!facts || facts.skip) return false;
    const found = entryFor(
      plan.ledger.view,
      planSource.source,
      facts.sourceSessionId
    );
    if (
      found !== undefined &&
      ((found.entry.state === LedgerEntryState.Imported &&
        found.entry.written !== undefined) ||
        (found.entry.state === LedgerEntryState.Duplicate &&
          found.entry.reason === ExternalImportReasonCode.SupersededCopy)) &&
      sourceFileChanged(found.entry, candidate)
    ) {
      return true;
    }
    if (found && isPartialImport(found.entry)) return true;
    if (
      facts.firstRowId !== undefined &&
      (firstRows.get(facts.firstRowId) ?? 0) > 1
    ) {
      return true;
    }
    // A copy's turns of its own may lie past the head its facts read.
    if (
      facts.headOnly &&
      facts.class === ExternalImportSessionClass.ImportedFromOtherTool &&
      facts.fidelity !== ExternalImportFidelity.Full &&
      copyOriginalOf(facts.links) !== undefined
    ) {
      return true;
    }
    const original = orphanOriginal(facts);
    return original !== undefined && (copies.get(original) ?? 0) > 1;
  });
}

/**
 * The full reads one window needs, as a run makes them: a file above
 * `LARGE_FILE_BYTES`, or one too large for `SHARED_READ_LIMITS`, is read
 * alone under `READ_LIMITS`, and the others `DESCRIBE_CONCURRENCY` at a time
 * under `SHARED_READ_LIMITS`. Windows of the plan take turns, so no read
 * alone overlaps another full read of the plan.
 */
function readInFull(
  plan: Plan,
  planSource: PlanSource,
  candidates: readonly Candidate[]
): Promise<void> {
  const turn = plan.fullReading.then(async () => {
    if (plan.abort.signal.aborted) return;
    const needing = needingFullRead(plan, planSource, candidates);
    const alone = needing.filter(
      (candidate) => candidate.sizeBytes > LARGE_FILE_BYTES
    );
    await mapConcurrently(
      needing.filter((candidate) => candidate.sizeBytes <= LARGE_FILE_BYTES),
      DESCRIBE_CONCURRENCY,
      async (candidate) => {
        if (await fullRead(plan, planSource, candidate, SHARED_READ_LIMITS)) {
          alone.push(candidate);
        }
      }
    );
    for (const candidate of alone) {
      if (plan.abort.signal.aborted) return;
      await fullRead(plan, planSource, candidate, READ_LIMITS);
    }
  });
  plan.fullReading = turn.catch(() => undefined);
  return turn;
}

/**
 * Levels 1 and 2 of one window of a source. Settles, and never rejects, once
 * every candidate of the window is described and the full reads it needs
 * are done; the window then counts as complete.
 */
export function ensureWindow(
  plan: Plan,
  planSource: PlanSource,
  sinceMs: number | undefined
): Promise<void> {
  const key = windowKey(sinceMs);
  const known = planSource.windows.get(key);
  if (known) return known;
  const work = (async () => {
    try {
      const candidates = planSource.candidates.filter((candidate) =>
        inWindow(candidate, sinceMs)
      );
      await mapConcurrently(candidates, DESCRIBE_CONCURRENCY, (candidate) =>
        describeCandidate(plan, planSource, candidate)
      );
      if (plan.abort.signal.aborted) return;
      await readInFull(plan, planSource, candidates);
      if (planSource.scanCache) {
        await saveScanCache(
          plan.host,
          planSource.source,
          planSource.scanCache,
          {
            roots: planSource.roots,
            listed: new Set(
              planSource.candidates.map((candidate) => candidate.path)
            ),
          }
        );
      }
    } catch (error) {
      logWarn('[ExternalImport] Source could not be read for the list', {
        source: planSource.source,
        reason:
          error instanceof SourceReadRefusal ? error.reason : 'read_failed',
      });
    } finally {
      if (!plan.abort.signal.aborted) planSource.completeWindows.add(key);
    }
  })();
  planSource.windows.set(key, work);
  return work;
}

/** The adapter's card facts, asked once level 1 of the default window is done. */
async function summarizeSource(
  plan: Plan,
  planSource: PlanSource
): Promise<void> {
  if (!planSource.adapter.summarize || plan.abort.signal.aborted) return;
  try {
    const result = await runWithDeadline(
      plan.abort.signal,
      plan.itemDeadlineMs,
      async (signal, deadline) =>
        planSource.adapter.summarize?.(contextFor(plan, signal, deadline))
    );
    if (result.kind === DeadlineOutcome.Done && result.value) {
      planSource.card = result.value;
    }
  } catch (error) {
    logWarn('[ExternalImport] Source card facts could not be read', {
      source: planSource.source,
      reason:
        error instanceof SourceReadRefusal ? error.reason : 'summary_failed',
    });
  }
}

async function readPlanLedger(
  host: ImporterHost,
  scope: Plan['scope'],
  stamp: string | undefined
): Promise<Plan['ledger']> {
  const file = await loadLedger(host, scope);
  const ledger: Plan['ledger'] = { file, view: createLedgerView(file) };
  if (stamp !== undefined) ledger.stamp = stamp;
  return ledger;
}

/**
 * Reads the ledger again when its file changed, so a list sees what runs
 * folded since. The stamp is taken before the read: a write in between
 * leaves the plan an older stamp, and the next refresh reads again. A file
 * that is missing or cannot be checked is always read.
 */
export async function refreshPlanLedger(plan: Plan): Promise<void> {
  const stamp = await ledgerFileStamp(plan.host, plan.scope);
  if (stamp !== undefined && stamp === plan.ledger.stamp) return;
  plan.ledger = await readPlanLedger(plan.host, plan.scope, stamp);
}

/**
 * Discovery: finds each source's roots and candidate files (level 0), and
 * starts levels 1 and 2 of the
 * default window in the background, one source after another in the run
 * order, so that a later source's folder recovery knows the folders of the
 * earlier ones.
 */
export async function createPlan(input: {
  host: ImporterHost;
  identity: ImporterIdentity;
  extraRoots: DiscoverParams['extraRoots'];
  adapters: readonly SourceAdapter[];
  itemDeadlineMs: number;
}): Promise<Plan> {
  const { host, identity } = input;
  const scope = ledgerScopeOf(identity);
  const ledger = await readPlanLedger(
    host,
    scope,
    await ledgerFileStamp(host, scope)
  );
  const nowMs = host.now();
  const plan: Plan = {
    planId: randomUUID(),
    createdAtMs: nowMs,
    expiresAtMs: nowMs + PLAN_TTL_MS,
    identity,
    scope,
    sources: new Map(),
    extraRoots: input.extraRoots,
    abort: new AbortController(),
    ledger,
    lastListed: {},
    realPaths: new Map(),
    fullReading: Promise.resolve(),
    host,
    itemDeadlineMs: input.itemDeadlineMs,
  };
  const discovered = await Promise.all(
    inSourceOrder(input.adapters).map((adapter) =>
      discoverSource(plan, adapter)
    )
  );
  let previous: Promise<void> = Promise.resolve();
  for (const planSource of discovered) {
    plan.sources.set(planSource.source, planSource);
    if (
      planSource.availability !== ExternalImportSourceAvailability.Available
    ) {
      continue;
    }
    const mine = previous
      .then(() => ensureWindow(plan, planSource, defaultWindowStart(plan)))
      .then(() => summarizeSource(plan, planSource));
    planSource.level1Default = mine;
    previous = mine;
  }
  logInfo('[ExternalImport] External import discovery listed its sources', {
    totalCount: discovered.length,
    count: discovered.filter(
      (planSource) =>
        planSource.availability === ExternalImportSourceAvailability.Available
    ).length,
    fileCount: discovered.reduce(
      (sum, planSource) => sum + planSource.candidates.length,
      0
    ),
  });
  return plan;
}

/** Codes counted on a source card: level 1 skips that are not listed, and refused reads. */
function notIncludedCounts(
  planSource: PlanSource
): Map<ExternalImportReasonCode, number> {
  const counts = new Map<ExternalImportReasonCode, number>();
  const add = (code: ExternalImportReasonCode): void => {
    counts.set(code, (counts.get(code) ?? 0) + 1);
  };
  for (const facts of planSource.facts.values()) {
    if (facts.skip && NOT_INCLUDED_REASONS.has(facts.skip.reason)) {
      add(facts.skip.reason);
    }
  }
  for (const reason of planSource.refused.values()) add(reason);
  return counts;
}

/** A source's card without level 1 progress; `inDefault` are its files of the default window. */
function foundSourceAt(
  planSource: PlanSource,
  inDefault: readonly Candidate[]
): Omit<SourceSummary, 'level1'> {
  const summary: Omit<SourceSummary, 'level1'> = {
    source: planSource.source,
    availability: planSource.availability,
    roots: planSource.roots.map((root) => ({
      path: root.path,
      kind: root.kind,
    })),
    files: {
      total: planSource.candidates.length,
      inDefaultWindow: inDefault.length,
    },
  };
  if (planSource.unavailableReason !== undefined) {
    summary.unavailableReason = planSource.unavailableReason;
  }
  const { card } = planSource;
  if (card?.oldestTranscriptMs !== undefined) {
    summary.oldestFoundMs = card.oldestTranscriptMs;
  }
  const notIncluded = [...notIncludedCounts(planSource)]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => a.code.localeCompare(b.code));
  if (notIncluded.length > 0) summary.notIncluded = notIncluded;
  if (card?.notices && card.notices.length > 0) {
    summary.notices = [...card.notices];
  }
  if (card?.chatsWithoutTranscript !== undefined) {
    summary.chatsWithoutTranscript = card.chatsWithoutTranscript;
  }
  return summary;
}

/** A source's card, with `defaultStart` as the start of the default window. */
function summaryAt(
  planSource: PlanSource,
  defaultStart: number
): SourceSummary {
  const inDefault = planSource.candidates.filter((candidate) =>
    inWindow(candidate, defaultStart)
  );
  return {
    ...foundSourceAt(planSource, inDefault),
    level1: {
      done: inDefault.filter(
        (candidate) =>
          planSource.facts.has(candidate.path) ||
          planSource.refused.has(candidate.path)
      ).length,
      total: inDefault.length,
    },
  };
}

/** A source's card as of now. */
export function sourceSummary(
  plan: Plan,
  planSource: PlanSource
): SourceSummary {
  return summaryAt(planSource, defaultWindowStart(plan));
}

/**
 * The metadata pass of the import step (level 0 only): each source's roots
 * and file counts, and the files of the default window that no ledger
 * sighting holds with the same path, size and modification time. It opens
 * no source file, starts no level 1 read and writes nothing. `ledger` is
 * undefined when nobody is signed in, and then every file counts.
 */
export async function countSourceFiles(input: {
  host: ImporterHost;
  ledger: LedgerFile | undefined;
  extraRoots: DiscoverParams['extraRoots'];
  adapters: readonly SourceAdapter[];
  itemDeadlineMs: number;
}): Promise<MetadataSourceSummary[]> {
  const { host, ledger } = input;
  const view = ledger ? createLedgerView(ledger) : EMPTY_LEDGER_VIEW;
  const sighted = new Set<string>();
  for (const entry of Object.values(ledger?.entries ?? {})) {
    if (entry.state === LedgerEntryState.Failed) continue;
    for (const sighting of entry.sightings) {
      sighted.add(
        sightingKey(sighting.path, sighting.sizeBytes, sighting.mtimeMs)
      );
    }
  }
  const signal = new AbortController().signal;
  const listed = await Promise.all(
    inSourceOrder(input.adapters).map((adapter) =>
      listSourceFiles({
        host,
        adapter,
        extraRoots: input.extraRoots,
        signal,
        itemDeadlineMs: input.itemDeadlineMs,
        context: (contextSignal, deadline) => ({
          host,
          window: {},
          ledger: view,
          knownFolders: async () => new Set<string>(),
          signal: contextSignal,
          deadline,
          limits: READ_LIMITS,
        }),
      })
    )
  );
  const defaultStart = host.now() - DEFAULT_WINDOW_MS;
  const summaries = listed.map((planSource): MetadataSourceSummary => {
    const inDefault = planSource.candidates.filter((candidate) =>
      inWindow(candidate, defaultStart)
    );
    const found = foundSourceAt(planSource, inDefault);
    return {
      ...found,
      files: {
        ...found.files,
        notImportedInDefaultWindow: inDefault.filter(
          (candidate) =>
            !sighted.has(
              sightingKey(
                candidate.path,
                candidate.sizeBytes,
                candidate.mtimeMs
              )
            )
        ).length,
      },
    };
  });
  logInfo(
    '[ExternalImport] External import metadata pass counted its sources',
    {
      totalCount: summaries.length,
      fileCount: summaries.reduce(
        (sum, summary) => sum + summary.files.total,
        0
      ),
      pendingCount: summaries.reduce(
        (sum, summary) => sum + summary.files.notImportedInDefaultWindow,
        0
      ),
    }
  );
  return summaries;
}
