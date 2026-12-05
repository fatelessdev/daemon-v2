import { readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';

import {
  ExternalImportPreState,
  ExternalImportReasonCode,
  ExternalImportSessionClass,
  ExternalImportSessionFlag,
  ExternalImportSessionGroup,
  ExternalImportSource,
  ExternalImportSourceAvailability,
  externalImportSessionGroupOf,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo, logWarn } from '@factory/logging';
import {
  getErrorCode,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';
import { mapConcurrently } from '@factory/utils/promise';

import {
  sanitizePathToDirectoryName,
  sessionFilePathsForProjectKey,
} from '../../../session-paths/src';
import { LedgerEntryState, ReadOutcomeKind, SessionOpenState } from '../enums';
import { computeImportedSessionId, sessionKeyOf } from '../ids';
import { CursorSubagentEvidence } from '../sources/cursor/enums';
import { isWindowsNetworkPath } from '../sources/roots';
import { isUnreadLedgerKey } from '../state/ledger';
import { unreadLedgerEntriesOf } from '../state/schema';
import { PairState } from '../writer/enums';
import { checkPairOrChanged, importedSessionsDir } from '../writer/write';
import {
  DEFAULT_PRESELECTED_PER_SOURCE,
  NEVER_WRITTEN_CLASSES,
  NOT_INCLUDED_REASONS,
} from './constants';
import {
  buildCrossSourceIndex,
  continuationHint,
  copyDecision,
  hasOwnTurns,
  inLedger,
  isOutgrownDuplicate,
} from './duplicates';
import { RerunAction, SourceHistoryChange } from './enums';
import {
  defaultWindowStart,
  ensureWindow,
  entryFor,
  inWindow,
  isPartialImport,
  refreshPlanLedger,
  resolvedCopyLinks,
  sourceFileChanged,
  sourceSummary,
  windowKey,
} from './plan';
import { cannotImport, decideRerun, isStaleDuplicate } from './rerun';
import { sessionPageOf } from './snapshot';

import type { JobFile, LedgerFile } from '../state/types';
import type {
  Candidate,
  ListSessionsParams,
  ListSessionsResult,
  SessionFacts,
  SessionItem,
  SessionKey,
} from '../types';
import type {
  CrossSourceIndex,
  EvaluatedItem,
  FullReadSummary,
  Plan,
  PlanSource,
  RerunDecision,
} from './types';

/**
 * How many listed sessions are checked at once: an imported session's check
 * waits on a `stat` of its transcript, and thousands in a row would stall a
 * page for seconds.
 */
const LIST_CHECK_CONCURRENCY = 32;

/** Evaluations kept per plan, one per source, window and folder. */
const MAX_KEPT_EVALUATIONS = 8;

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    // Anything but "not there" is taken as there, so nothing is written over it.
    logWarn('[ExternalImport] Imported session target could not be checked', {
      reason: getErrorCode(error) ?? 'unknown',
    });
    return true;
  }
}

/** The Factory id a session without a ledger entry gets. */
export function computedSessionId(
  plan: Plan,
  source: ExternalImportSource,
  sourceSessionId: string
): string {
  return computeImportedSessionId({
    source,
    sourceSessionId,
    userId: plan.identity.userId,
    organizationId: plan.identity.organizationId,
    hostId: plan.identity.hostId,
  });
}

/**
 * The names in one folder of imported sessions. `exact` leaves out links,
 * whose targets only `stat` can tell; `folded` holds every name in lower
 * case, for a disk that ignores case.
 */
interface FolderNames {
  exact: ReadonlySet<string>;
  folded: ReadonlySet<string>;
}

/**
 * Where one evaluation's new sessions would be written: each session folder's
 * key, which resolves the folder on disk, and the names in each folder of
 * imported sessions, each read once rather than a `stat` per session.
 */
interface TargetFolders {
  sessionsDir: string;
  projectKeys: Map<string, string>;
  /** Undefined for a folder that could not be read. */
  names: Map<string, Promise<FolderNames | undefined>>;
}

function targetFoldersOf(plan: Plan): TargetFolders {
  return {
    sessionsDir: importedSessionsDir(plan.host),
    projectKeys: new Map(),
    names: new Map(),
  };
}

async function readFolderNames(
  folder: string
): Promise<FolderNames | undefined> {
  try {
    const exact = new Set<string>();
    const folded = new Set<string>();
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (!entry.isSymbolicLink()) exact.add(entry.name);
      folded.add(entry.name.toLowerCase());
    }
    return { exact, folded };
  } catch (error) {
    if (isMissingPathError(error)) {
      return { exact: new Set(), folded: new Set() };
    }
    // Its targets are then left to `stat`, one by one.
    logWarn('[ExternalImport] Imported sessions folder could not be listed', {
      reason: getErrorCode(error) ?? 'unknown',
    });
    return undefined;
  }
}

/** `transcriptPathFor`, with each folder's key resolved once per evaluation. */
function targetPathFor(
  targets: TargetFolders,
  folder: string,
  factorySessionId: string
): string | undefined {
  let projectKey = targets.projectKeys.get(folder);
  if (projectKey === undefined) {
    projectKey = sanitizePathToDirectoryName(folder);
    targets.projectKeys.set(folder, projectKey);
  }
  return sessionFilePathsForProjectKey({
    sessionsDir: targets.sessionsDir,
    projectKey,
    sessionId: factorySessionId,
  })?.transcriptPath;
}

/** Whether `stat` would find `path`, from its folder's names where they decide it. */
async function targetPresent(
  targets: TargetFolders,
  path: string
): Promise<boolean> {
  const folder = dirname(path);
  let names = targets.names.get(folder);
  if (!names) {
    names = readFolderNames(folder);
    targets.names.set(folder, names);
  }
  const listed = await names;
  const name = basename(path);
  if (listed?.exact.has(name)) return true;
  if (listed && !listed.folded.has(name.toLowerCase())) return false;
  return pathExists(path);
}

/** Whether a transcript already exists where a new session would be written. */
async function targetExists(
  plan: Plan,
  targets: TargetFolders,
  source: ExternalImportSource,
  facts: SessionFacts
): Promise<boolean> {
  const id = computedSessionId(plan, source, facts.sourceSessionId);
  const folders = new Set([facts.cwd, plan.host.homeDir()]);
  for (const folder of folders) {
    // Resolving a network folder's key would contact the host it names.
    if (folder === undefined || isWindowsNetworkPath(folder)) continue;
    const path = targetPathFor(targets, folder, id);
    if (path !== undefined && (await targetPresent(targets, path))) return true;
  }
  return false;
}

function realPathOf(plan: Plan, path: string): Promise<string | undefined> {
  let known = plan.realPaths.get(path);
  if (!known) {
    // Resolving a network folder would contact the host a source file names.
    known = isWindowsNetworkPath(path)
      ? Promise.resolve(resolve(path))
      : realpath(path).then(
          (resolved) => resolved,
          (error: unknown) => {
            logInfo('[ExternalImport] Session folder could not be resolved', {
              reason: getErrorCode(error) ?? 'unknown',
            });
            return undefined;
          }
        );
    plan.realPaths.set(path, known);
  }
  return known;
}

/** The folder filter: the session's folder is the folder asked for or lies below it. */
async function isUnderFolder(
  plan: Plan,
  cwd: string | undefined,
  flags: readonly ExternalImportSessionFlag[],
  projectPath: string
): Promise<boolean> {
  if (
    cwd === undefined ||
    flags.includes(ExternalImportSessionFlag.FolderMissing) ||
    flags.includes(ExternalImportSessionFlag.Remote)
  ) {
    return false;
  }
  const [folder, wanted] = await Promise.all([
    realPathOf(plan, cwd),
    realPathOf(plan, projectPath),
  ]);
  if (folder === undefined || wanted === undefined) return false;
  const prefix = wanted.endsWith(sep) ? wanted : `${wanted}${sep}`;
  return folder === wanted || folder.startsWith(prefix);
}

/** The decision for a session with no ledger entry it is imported under. */
async function decideWithoutEntry(input: {
  plan: Plan;
  ledger: Plan['ledger'];
  targets: TargetFolders;
  planSource: PlanSource;
  key: SessionKey;
  facts: SessionFacts;
  sessionClass: ExternalImportSessionClass;
  links: SessionFacts['links'];
  comparison?: string[];
  copyListing?: SessionFacts['copyListing'];
  ownTurns: boolean;
  skipReason: ExternalImportReasonCode | undefined;
  index: CrossSourceIndex;
}): Promise<RerunDecision> {
  const { plan, ledger, facts, sessionClass } = input;
  if (input.skipReason !== undefined) {
    return cannotImport(input.skipReason);
  }
  if (sessionClass === ExternalImportSessionClass.Subagent) {
    if (facts.subagentEvidence === CursorSubagentEvidence.DelegatedPrompt) {
      return {
        preState: ExternalImportPreState.New,
        action: RerunAction.Write,
        selectable: true,
        defaultSelected: false,
      };
    }
    return cannotImport(ExternalImportReasonCode.Subagent);
  }
  if (sessionClass === ExternalImportSessionClass.Internal) {
    return cannotImport(ExternalImportReasonCode.InternalHelper);
  }
  const copy = copyDecision(
    {
      key: input.key,
      sessionClass,
      ...(input.links ? { links: input.links } : {}),
      ...(input.comparison ? { comparison: input.comparison } : {}),
      ...(input.copyListing ? { copyListing: input.copyListing } : {}),
      ...(input.ownTurns ? { ownTurns: true } : {}),
    },
    {
      // Nothing is selected yet: an original that is only listed leaves its
      // copy selectable, and the run skips the copy if both are selected.
      originalPresent: (original) => inLedger(ledger.view, original),
      siblings: (original) => input.index.copiesByOriginal.get(original) ?? [],
      imported: (key) =>
        ledger.view.get(key)?.state === LedgerEntryState.Imported,
    }
  );
  if (copy) return copy.decision;
  return decideRerun({
    targetExists: await targetExists(
      plan,
      input.targets,
      input.planSource.source,
      facts
    ),
    openState: SessionOpenState.NotLoaded,
    change: SourceHistoryChange.Same,
    sourceFileChanged: false,
    sourceBusy: false,
    includeRemoved: false,
    replaceRewritten: false,
  });
}

/** A listed candidate before its decision: one per session key, in the window. */
interface SourceRow {
  candidate: Candidate;
  facts: SessionFacts;
  full: FullReadSummary | undefined;
  key: SessionKey;
  lastActivityMs: number;
}

/** The rows of one source in a window, as the plan holds them now. */
function sourceRows(
  planSource: PlanSource,
  sinceMs: number | undefined
): SourceRow[] {
  const seen = new Set<SessionKey>();
  const rows: SourceRow[] = [];
  for (const candidate of planSource.candidates) {
    if (!inWindow(candidate, sinceMs)) continue;
    const facts = planSource.facts.get(candidate.path);
    if (!facts) continue;
    if (facts.skip && NOT_INCLUDED_REASONS.has(facts.skip.reason)) continue;
    const key = sessionKeyOf(planSource.source, facts.sourceSessionId);
    if (seen.has(key)) continue;
    seen.add(key);
    const lastActivityMs = facts.lastActivityAtMs ?? candidate.mtimeMs;
    if (sinceMs !== undefined && lastActivityMs < sinceMs) continue;
    rows.push({
      candidate,
      facts,
      full: planSource.fullReads.get(candidate.path),
      key,
      lastActivityMs,
    });
  }
  return rows;
}

/** One row's item, or undefined when the folder filter leaves it out. */
async function evaluateRow(
  context: {
    plan: Plan;
    ledger: Plan['ledger'];
    targets: TargetFolders;
    planSource: PlanSource;
    projectPath: string | undefined;
    index: CrossSourceIndex;
  },
  row: SourceRow
): Promise<EvaluatedItem | undefined> {
  const { plan, ledger, planSource, index } = context;
  const { source } = planSource;
  const { candidate, facts, full, key, lastActivityMs } = row;
  const view = ledger.view;
  const flags = full?.flags ?? facts.flags;
  const links = full?.links ?? facts.links;
  if (
    context.projectPath !== undefined &&
    !(await isUnderFolder(plan, facts.cwd, flags, context.projectPath))
  ) {
    return undefined;
  }
  const sessionClass = full?.class ?? facts.class;
  const skipReason =
    full === undefined
      ? facts.skip?.reason
      : full.kind === ReadOutcomeKind.Session
        ? undefined
        : full.reason;

  let found = entryFor(view, source, facts.sourceSessionId);
  for (const alias of full?.aliases ?? []) {
    if (found) break;
    const aliasKey = sessionKeyOf(source, alias);
    const entry = view.get(aliasKey);
    if (entry) found = { ledgerKey: aliasKey, entry };
  }
  const pair = found?.entry.written
    ? await checkPairOrChanged(found.entry.written, {
        fast: true,
        sessionsDir: context.targets.sessionsDir,
      })
    : undefined;
  // The same conversation under another id whose copy changed in Factory
  // is written as a session of its own. A duplicate whose original never
  // landed is decided again by the copy rules.
  if (
    (found && found.ledgerKey !== key && pair !== PairState.Untouched) ||
    (found &&
      isStaleDuplicate(found.entry, (original) => inLedger(view, original)))
  ) {
    found = undefined;
  }

  const ownTurns = hasOwnTurns(sessionClass, full?.fidelity ?? facts.fidelity);
  const changed =
    found !== undefined && sourceFileChanged(found.entry, candidate);
  let decision: RerunDecision;
  if (found && !isOutgrownDuplicate(found.entry, ownTurns, changed)) {
    const { entry } = found;
    decision = decideRerun({
      entry,
      targetExists: false,
      ...(pair === undefined ? {} : { pair }),
      openState: plan.host.sessionOpenState(entry.factorySessionId),
      // Until the full read answers, a changed file is taken to have grown;
      // the run reads it again before it writes anything.
      change: changed
        ? (full?.change ?? SourceHistoryChange.Grew)
        : isPartialImport(entry)
          ? (full?.change ?? SourceHistoryChange.Same)
          : SourceHistoryChange.Same,
      sourceFileChanged: changed,
      sourceBusy: skipReason === ExternalImportReasonCode.SourceBusy,
      includeRemoved: false,
      replaceRewritten: false,
    });
    // The run reads a changed file under the same limits, so a refusal here
    // is the refusal it would meet.
    if (
      changed &&
      decision.selectable &&
      full?.kind === ReadOutcomeKind.Fail &&
      full.reason !== undefined &&
      full.reason !== ExternalImportReasonCode.SourceBusy &&
      full.reason !== ExternalImportReasonCode.Cancelled
    ) {
      decision = cannotImport(full.reason);
    }
  } else {
    decision = await decideWithoutEntry({
      plan,
      ledger,
      targets: context.targets,
      planSource,
      key,
      facts,
      sessionClass,
      links: links && resolvedCopyLinks(plan, links),
      ...(full?.comparison ? { comparison: full.comparison } : {}),
      ...((full?.copyListing ?? facts.copyListing)
        ? { copyListing: full?.copyListing ?? facts.copyListing }
        : {}),
      ownTurns,
      skipReason,
      index,
    });
  }
  if (
    NEVER_WRITTEN_CLASSES.has(sessionClass) &&
    decision.action !== RerunAction.None &&
    facts.subagentEvidence !== CursorSubagentEvidence.DelegatedPrompt
  ) {
    decision = cannotImport(
      sessionClass === ExternalImportSessionClass.Subagent
        ? ExternalImportReasonCode.Subagent
        : ExternalImportReasonCode.InternalHelper
    );
  }
  // A newer importer recorded this session in a form this build cannot
  // read; writing it again would import it twice.
  if (isUnreadLedgerKey(ledger.file, key)) {
    decision = cannotImport(ExternalImportReasonCode.UnsupportedVersion);
  }
  const item: EvaluatedItem = {
    source,
    candidate,
    facts,
    key,
    ledgerKey: found?.ledgerKey ?? key,
    sessionClass,
    flags,
    lastActivityMs,
    decision,
    provisional: full === undefined,
  };
  if (found) item.entry = found.entry;
  const hint = continuationHint({ source, key, facts, index, ledger: view });
  if (hint) item.hint = hint;
  return item;
}

/**
 * Every listed session of one source in a window, newest first, with its
 * pre-state from `ledger`, the Factory copy and the rules for two sources.
 * Each is decided against the same ledger, though a list on another page
 * may read a newer one in the meantime.
 */
async function evaluateSource(
  plan: Plan,
  ledger: Plan['ledger'],
  planSource: PlanSource,
  filter: { sinceMs?: number; projectPath?: string },
  index: CrossSourceIndex
): Promise<EvaluatedItem[]> {
  const context = {
    plan,
    ledger,
    targets: targetFoldersOf(plan),
    planSource,
    projectPath: filter.projectPath,
    index,
  };
  const items = await mapConcurrently(
    sourceRows(planSource, filter.sinceMs),
    LIST_CHECK_CONCURRENCY,
    (row) => evaluateRow(context, row)
  );
  return items
    .filter((item): item is EvaluatedItem => item !== undefined)
    .sort(
      (a, b) =>
        b.lastActivityMs - a.lastActivityMs || a.key.localeCompare(b.key)
    );
}

/**
 * What an evaluation read from the plan: the ledger, and of every source
 * (the rules for two sources look at all of them) the candidates with the
 * facts and full reads each had.
 */
interface EvaluationInputs {
  ledger: Plan['ledger'];
  sources: {
    planSource: PlanSource;
    candidates: readonly Candidate[];
    facts: (SessionFacts | undefined)[];
    fullReads: (FullReadSummary | undefined)[];
  }[];
}

const keptEvaluations = new WeakMap<
  Plan,
  Map<string, { inputs: EvaluationInputs; items: EvaluatedItem[] }>
>();

function evaluationInputsOf(
  plan: Plan,
  ledger: Plan['ledger']
): EvaluationInputs {
  return {
    ledger,
    sources: [...plan.sources.values()].map((planSource) => ({
      planSource,
      candidates: planSource.candidates,
      facts: planSource.candidates.map((candidate) =>
        planSource.facts.get(candidate.path)
      ),
      fullReads: planSource.candidates.map((candidate) =>
        planSource.fullReads.get(candidate.path)
      ),
    })),
  };
}

function isEmptyLedger(file: LedgerFile): boolean {
  return (
    Object.keys(file.entries).length === 0 &&
    Object.keys(unreadLedgerEntriesOf(file)).length === 0
  );
}

function sameEvaluationInputs(
  plan: Plan,
  ledger: Plan['ledger'],
  inputs: EvaluationInputs
): boolean {
  // Without a ledger file the plan reads it again on every page, each time
  // as a new empty ledger.
  const sameLedger =
    inputs.ledger === ledger ||
    (isEmptyLedger(inputs.ledger.file) && isEmptyLedger(ledger.file));
  if (!sameLedger || inputs.sources.length !== plan.sources.size) {
    return false;
  }
  let index = 0;
  for (const planSource of plan.sources.values()) {
    const kept = inputs.sources[index++];
    if (
      kept?.planSource !== planSource ||
      kept.candidates !== planSource.candidates
    ) {
      return false;
    }
    for (const [at, candidate] of planSource.candidates.entries()) {
      if (
        kept.facts[at] !== planSource.facts.get(candidate.path) ||
        kept.fullReads[at] !== planSource.fullReads.get(candidate.path)
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * `evaluateSource` for a list page, kept for the next page while the ledger
 * the plan holds and every source's facts and full reads stay the same, so
 * paging through thousands of sessions decides them once. What only the disk
 * or the host says (an imported transcript changed or removed in Factory, a
 * transcript at a new session's target, whether a session is open) is
 * therefore as of that evaluation until one of those changes; a run checks
 * each session again before it writes.
 */
async function evaluateListed(
  plan: Plan,
  ledger: Plan['ledger'],
  planSource: PlanSource,
  filter: { sinceMs?: number; projectPath?: string }
): Promise<EvaluatedItem[]> {
  let kept = keptEvaluations.get(plan);
  if (!kept) {
    kept = new Map();
    keptEvaluations.set(plan, kept);
  }
  const key = JSON.stringify([
    planSource.source,
    windowKey(filter.sinceMs),
    filter.projectPath ?? null,
  ]);
  const known = kept.get(key);
  if (known && sameEvaluationInputs(plan, ledger, known.inputs)) {
    return known.items;
  }
  // Taken in the same synchronous step as the evaluation's own reads of the
  // plan, so facts that land while it waits make the next page evaluate again.
  const inputs = evaluationInputsOf(plan, ledger);
  const items = await evaluateSource(
    plan,
    ledger,
    planSource,
    filter,
    buildCrossSourceIndex(plan)
  );
  kept.delete(key);
  kept.set(key, { inputs, items });
  for (const oldest of kept.keys()) {
    if (kept.size <= MAX_KEPT_EVALUATIONS) break;
    kept.delete(oldest);
  }
  return items;
}

/** When this source last had a session imported by this importer. */
function lastImportOf(
  file: LedgerFile,
  source: ExternalImportSource
): number | undefined {
  let last: number | undefined;
  const prefix = `${source}:`;
  for (const [key, entry] of Object.entries(file.entries)) {
    if (!key.startsWith(prefix)) continue;
    if (entry.state !== LedgerEntryState.Imported) continue;
    last = Math.max(last ?? 0, entry.importedAtMs);
  }
  return last;
}

/**
 * Whether a bulk selection takes a listed session: it can be ticked, is new
 * or has an update, and is in no group that starts off or in one of
 * `groups`. The default ticks, `--all` and "Import the next 1,000" all pick
 * by it, so a run's first page and its continuation take the same sessions.
 */
export function isEligibleSession(
  session: Pick<
    SessionItem,
    'source' | 'flags' | 'class' | 'selectable' | 'preState'
  >,
  groups: readonly ExternalImportSessionGroup[]
): boolean {
  if (!session.selectable) return false;
  if (
    session.preState !== ExternalImportPreState.New &&
    session.preState !== ExternalImportPreState.UpdateAvailable
  ) {
    return false;
  }
  const group = externalImportSessionGroupOf(session);
  return group === undefined || groups.includes(group);
}

function isEligibleItem(
  item: EvaluatedItem,
  groups: readonly ExternalImportSessionGroup[]
): boolean {
  return isEligibleSession(
    {
      source: item.source,
      flags: item.flags,
      class: item.sessionClass,
      selectable: item.decision.selectable,
      preState: item.decision.preState,
    },
    groups
  );
}

/**
 * The default ticks of one source (section 2.4), among the sessions
 * `isEligibleSession` takes with no group switched on: inside the default
 * window, every update and the newest 50 new sessions, plus every new one
 * active since the last import. No tick is placed before the counts are
 * complete.
 */
function defaultSelection(
  plan: Plan,
  lastImportMs: number | undefined,
  items: readonly EvaluatedItem[],
  complete: boolean
): Set<SessionKey> {
  const selected = new Set<SessionKey>();
  if (!complete) return selected;
  const windowStart = defaultWindowStart(plan);
  let preselected = 0;
  for (const item of items) {
    const { decision } = item;
    if (!decision.defaultSelected || !isEligibleItem(item, [])) continue;
    if (item.lastActivityMs < windowStart) continue;
    if (decision.preState === ExternalImportPreState.UpdateAvailable) {
      selected.add(item.key);
      continue;
    }
    if (preselected < DEFAULT_PRESELECTED_PER_SOURCE) {
      preselected++;
      selected.add(item.key);
    } else if (
      lastImportMs !== undefined &&
      item.lastActivityMs > lastImportMs
    ) {
      selected.add(item.key);
    }
  }
  return selected;
}

function sessionItem(
  item: EvaluatedItem,
  defaultSelected: boolean
): SessionItem {
  const { facts, decision, entry } = item;
  const listed: SessionItem = {
    source: item.source,
    sourceSessionId: facts.sourceSessionId,
    key: item.key,
    title: facts.title ?? '',
    lastActivityMs: item.lastActivityMs,
    approxBytes: item.candidate.sizeBytes,
    class: item.sessionClass,
    preState: decision.preState,
    selectable: decision.selectable,
    defaultSelected,
    fidelity: facts.fidelity,
    provisional: item.provisional,
    flags: item.flags,
  };
  if (facts.firstPrompt !== undefined) listed.firstPrompt = facts.firstPrompt;
  if (facts.cwd !== undefined) listed.projectPath = facts.cwd;
  if (facts.createdAtMs !== undefined) listed.createdMs = facts.createdAtMs;
  if (decision.reason !== undefined) listed.reason = decision.reason;
  if (item.hint) listed.hint = item.hint;
  if (
    entry &&
    entry.state === LedgerEntryState.Imported &&
    decision.preState !== ExternalImportPreState.RemovedByUser
  ) {
    listed.factorySessionId = entry.factorySessionId;
  }
  return listed;
}

function emptyList(): ListSessionsResult {
  return {
    items: [],
    counts: { byClass: {}, byPreState: {}, newSinceLastImport: 0 },
    countsComplete: true,
    level1: { done: 0, total: 0 },
  };
}

/** Whether a new session counts as new since the source's last import. */
function isNewSince(
  item: EvaluatedItem,
  lastImportMs: number | undefined
): boolean {
  return (
    item.decision.preState === ExternalImportPreState.New &&
    lastImportMs !== undefined &&
    item.lastActivityMs > lastImportMs
  );
}

/** One page of a source's sessions, with counts over the whole filtered list. */
export async function listSessions(
  plan: Plan,
  params: ListSessionsParams
): Promise<ListSessionsResult> {
  const sinceMs = params.window?.sinceMs;
  // Counts are asked for other windows too (the source cards); only a
  // listing of sessions is what a selection is made from.
  if (!params.countsOnly) {
    plan.lastListed = {
      ...(sinceMs === undefined ? {} : { sinceMs }),
      ...(params.projectPath === undefined
        ? {}
        : { projectPath: params.projectPath }),
    };
  }
  const planSource = plan.sources.get(params.source);
  if (!planSource) return emptyList();
  if (planSource.availability !== ExternalImportSourceAvailability.Available) {
    return { ...emptyList(), summary: sourceSummary(plan, planSource) };
  }
  const pass = ensureWindow(plan, planSource, sinceMs);
  if (params.waitForCounts) {
    await pass;
    await planSource.level1Default;
  }
  await refreshPlanLedger(plan);
  // A list on another page may read a newer ledger while this one waits.
  const ledger = plan.ledger;
  const complete = planSource.completeWindows.has(windowKey(sinceMs));
  const evaluated = await evaluateListed(plan, ledger, planSource, {
    ...(sinceMs === undefined ? {} : { sinceMs }),
    ...(params.projectPath === undefined
      ? {}
      : { projectPath: params.projectPath }),
  });
  const lastImportMs = lastImportOf(ledger.file, planSource.source);
  const selected = defaultSelection(plan, lastImportMs, evaluated, complete);
  const byClass: ListSessionsResult['counts']['byClass'] = {};
  const byPreState: ListSessionsResult['counts']['byPreState'] = {};
  let newSinceLastImport = 0;
  for (const item of evaluated) {
    byClass[item.sessionClass] = (byClass[item.sessionClass] ?? 0) + 1;
    const { preState } = item.decision;
    byPreState[preState] = (byPreState[preState] ?? 0) + 1;
    if (isNewSince(item, lastImportMs)) newSinceLastImport++;
  }
  const inWindowCandidates = planSource.candidates.filter((candidate) =>
    inWindow(candidate, sinceMs)
  );
  const result: ListSessionsResult = {
    items: [],
    counts: { byClass, byPreState, newSinceLastImport },
    countsComplete: complete,
    level1: {
      done: inWindowCandidates.filter(
        (candidate) =>
          planSource.facts.has(candidate.path) ||
          planSource.refused.has(candidate.path)
      ).length,
      total: inWindowCandidates.length,
    },
    summary: sourceSummary(plan, planSource),
  };
  if (!params.countsOnly) {
    const { page, nextCursor } = sessionPageOf(
      evaluated,
      params.cursor,
      params.limit
    );
    result.items = page.map((item) =>
      sessionItem(item, selected.has(item.key))
    );
    if (nextCursor !== undefined) result.nextCursor = nextCursor;
  }
  return result;
}

/**
 * Sessions "Import the next 1,000" would take under a run's filters: those
 * `isEligibleSession` takes under the filters' groups, not in `excluded`,
 * newest first across sources.
 */
export async function eligibleSessions(
  plan: Plan,
  filters: JobFile['filters'],
  excluded: ReadonlySet<SessionKey>
): Promise<EvaluatedItem[]> {
  const eligible: EvaluatedItem[] = [];
  const sinceMs = filters.sinceMs;
  for (const source of filters.sources) {
    const planSource = plan.sources.get(source);
    if (
      !planSource ||
      planSource.availability !== ExternalImportSourceAvailability.Available
    ) {
      continue;
    }
    await ensureWindow(plan, planSource, sinceMs);
  }
  await refreshPlanLedger(plan);
  const ledger = plan.ledger;
  const index = buildCrossSourceIndex(plan);
  for (const source of filters.sources) {
    const planSource = plan.sources.get(source);
    if (
      !planSource ||
      planSource.availability !== ExternalImportSourceAvailability.Available
    ) {
      continue;
    }
    const items = await evaluateSource(
      plan,
      ledger,
      planSource,
      {
        ...(sinceMs === undefined ? {} : { sinceMs }),
        ...(filters.projectPath === undefined
          ? {}
          : { projectPath: filters.projectPath }),
      },
      index
    );
    for (const item of items) {
      if (isEligibleItem(item, filters.groups) && !excluded.has(item.key)) {
        eligible.push(item);
      }
    }
  }
  return eligible.sort(
    (a, b) => b.lastActivityMs - a.lastActivityMs || a.key.localeCompare(b.key)
  );
}
