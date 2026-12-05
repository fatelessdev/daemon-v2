import {
  ExternalImportFidelity,
  ExternalImportHintKind,
  ExternalImportPreState,
  ExternalImportReasonCode,
  ExternalImportSessionClass,
  ExternalImportSource,
} from '@factory/droid-sdk-core/protocol/daemon';

import { LedgerEntryState } from '../enums';
import { parseSessionKey, sessionKeyOf } from '../ids';
import { isCopyContainedIn } from '../sources/codex/copies';
import { CursorNoteCode } from '../sources/cursor/enums';
import { CONTINUATION_HINT_MIN_CHARS } from './constants';
import { RerunAction } from './enums';
import { copyOriginalOf, resolvedCopyLinks } from './plan';

import type {
  LedgerEntry,
  LedgerView,
  SessionFacts,
  SessionItem,
  SessionKey,
} from '../types';
import type {
  CopyCheck,
  CrossSourceIndex,
  Plan,
  PlannedSession,
  RerunDecision,
} from './types';

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Indexes every session the plan has facts for, across its sources. */
export function buildCrossSourceIndex(plan: Plan): CrossSourceIndex {
  const keys = new Set<SessionKey>();
  const byFirstUserMessage = new Map<string, PlannedSession[]>();
  const copiesByOriginal = new Map<SessionKey, PlannedSession[]>();
  for (const planSource of plan.sources.values()) {
    for (const candidate of planSource.candidates) {
      const facts = planSource.facts.get(candidate.path);
      if (!facts || facts.skip) continue;
      const key = sessionKeyOf(planSource.source, facts.sourceSessionId);
      if (keys.has(key)) continue;
      keys.add(key);
      const full = planSource.fullReads.get(candidate.path);
      const planned: PlannedSession = { key, source: planSource.source };
      if (facts.cwd) planned.cwd = facts.cwd;
      if (full?.comparison) planned.comparison = full.comparison;
      const listing = full?.copyListing ?? facts.copyListing;
      if (listing) planned.copyListing = listing;
      if (facts.firstUserMessageSha256) {
        push(byFirstUserMessage, facts.firstUserMessageSha256, planned);
      }
      const sessionClass = full?.class ?? facts.class;
      const links = full?.links ?? facts.links;
      const original = copyOriginalOf(links && resolvedCopyLinks(plan, links));
      if (
        sessionClass === ExternalImportSessionClass.ImportedFromOtherTool &&
        original
      ) {
        push(copiesByOriginal, original, planned);
      }
    }
  }
  return { byFirstUserMessage, copiesByOriginal };
}

function duplicate(
  reason: ExternalImportReasonCode,
  relatedKey: SessionKey
): { decision: RerunDecision; relatedKey: SessionKey } {
  return {
    decision: {
      preState: ExternalImportPreState.CannotImport,
      action: RerunAction.None,
      selectable: false,
      defaultSelected: false,
      reason,
    },
    relatedKey,
  };
}

/**
 * Of two copies with equal messages, whether `a` is the one kept: a copy the
 * copying tool's list names, then the newer copy by that list, then the key
 * that sorts first.
 */
function keptBefore(
  a: Pick<CopyCheck, 'key' | 'copyListing'>,
  b: Pick<CopyCheck, 'key' | 'copyListing'>
): boolean {
  const aNamed = a.copyListing?.named === true;
  const bNamed = b.copyListing?.named === true;
  if (aNamed !== bNamed) return aNamed;
  const aAtMs = a.copyListing?.importedAtMs ?? Number.NEGATIVE_INFINITY;
  const bAtMs = b.copyListing?.importedAtMs ?? Number.NEGATIVE_INFINITY;
  if (aAtMs !== bAtMs) return aAtMs > bAtMs;
  return a.key.localeCompare(b.key) < 0;
}

/**
 * The copy rules for a session with no ledger entry. A copy another tool
 * made is not imported while its original is present (selected in this run,
 * or in the ledger in any state but `failed`), unless it holds turns of its
 * own that the original lacks. When the original is gone, or the copy went
 * on, a copy whose messages another copy of the same original starts with is
 * not imported either. `siblings` are the copies that count: those that will be
 * or are imported. Of two equal copies, one already imported is kept;
 * otherwise `keptBefore` picks.
 */
export function copyDecision(
  check: CopyCheck,
  context: {
    originalPresent(key: SessionKey): boolean;
    siblings(original: SessionKey): readonly PlannedSession[];
    imported(key: SessionKey): boolean;
  }
): { decision: RerunDecision; relatedKey: SessionKey } | undefined {
  if (check.sessionClass !== ExternalImportSessionClass.ImportedFromOtherTool) {
    return undefined;
  }
  const original = copyOriginalOf(check.links);
  if (!original) return undefined;
  if (check.ownTurns !== true && context.originalPresent(original)) {
    return duplicate(ExternalImportReasonCode.DuplicateOfOtherSource, original);
  }
  const own = check.comparison;
  if (!own) return undefined;
  for (const sibling of context.siblings(original)) {
    if (sibling.key === check.key || !sibling.comparison) continue;
    if (!isCopyContainedIn(own, sibling.comparison)) continue;
    if (
      own.length < sibling.comparison.length ||
      context.imported(sibling.key) ||
      keptBefore(sibling, check)
    ) {
      return duplicate(ExternalImportReasonCode.SupersededCopy, sibling.key);
    }
  }
  return undefined;
}

/**
 * The imported copies of the same original whose messages a copy that is
 * written starts with, so that it links to each of them.
 */
export function copiesContainedIn(
  check: CopyCheck,
  context: {
    siblings(original: SessionKey): readonly PlannedSession[];
    imported(key: SessionKey): boolean;
  }
): SessionKey[] {
  const original = copyOriginalOf(check.links);
  const own = check.comparison;
  if (
    check.sessionClass !== ExternalImportSessionClass.ImportedFromOtherTool ||
    !original ||
    !own
  ) {
    return [];
  }
  return context
    .siblings(original)
    .filter(
      (sibling) =>
        sibling.key !== check.key &&
        sibling.comparison !== undefined &&
        context.imported(sibling.key) &&
        isCopyContainedIn(sibling.comparison, own)
    )
    .map((sibling) => sibling.key);
}

/**
 * Whether a copy another tool made went on past the copied history: only
 * such a copy is read at full fidelity (see the Codex adapter).
 */
export function hasOwnTurns(
  sessionClass: ExternalImportSessionClass,
  fidelity: string
): boolean {
  return (
    sessionClass === ExternalImportSessionClass.ImportedFromOtherTool &&
    fidelity === ExternalImportFidelity.Full
  );
}

/**
 * Whether a duplicate entry may no longer hold: a copy that now has turns of
 * its own, which its original no longer stands in for, or a superseded copy
 * whose file changed, which the copy that held it may no longer hold. The
 * copy rules then decide it again.
 */
export function isOutgrownDuplicate(
  entry: LedgerEntry,
  ownTurns: boolean,
  sourceChanged: boolean
): boolean {
  if (entry.state !== LedgerEntryState.Duplicate) return false;
  switch (entry.reason) {
    case ExternalImportReasonCode.DuplicateOfOtherSource:
      return ownTurns;
    case ExternalImportReasonCode.SupersededCopy:
      return sourceChanged;
    default:
      return false;
  }
}

/** Whether the ledger already holds the original of a copy. */
export function inLedger(view: LedgerView, key: SessionKey): boolean {
  const entry = view.get(key);
  return entry !== undefined && entry.state !== LedgerEntryState.Failed;
}

/** The sources a session's first message is compared with for a continuation hint. */
function comparedSources(
  source: ExternalImportSource,
  facts: SessionFacts
): ReadonlySet<ExternalImportSource> | undefined {
  if (source === ExternalImportSource.Cursor) {
    return new Set([
      ExternalImportSource.ClaudeCode,
      ExternalImportSource.Codex,
    ]);
  }
  if (
    source === ExternalImportSource.Codex &&
    facts.class === ExternalImportSessionClass.ImportedFromOtherTool &&
    copyOriginalOf(facts.links) === undefined
  ) {
    return new Set([
      ExternalImportSource.ClaudeCode,
      ExternalImportSource.Cursor,
    ]);
  }
  return undefined;
}

/**
 * A hint for a session that may continue, or copy, a session of another
 * source that this importer cannot prove: Cursor's own sign of a Claude Code
 * continuation, or an equal first user message in the same folder or of at
 * least 40 characters. Hints never skip anything.
 */
export function continuationHint(input: {
  source: ExternalImportSource;
  key: SessionKey;
  facts: SessionFacts;
  index: CrossSourceIndex;
  ledger: LedgerView;
}): SessionItem['hint'] {
  const { source, facts } = input;
  const compared = comparedSources(source, facts);
  const sha256 = facts.firstUserMessageSha256;
  if (compared && sha256) {
    const long =
      (facts.firstPrompt?.length ?? 0) >= CONTINUATION_HINT_MIN_CHARS;
    const matches = (cwd: string | undefined): boolean =>
      long || (cwd !== undefined && cwd === facts.cwd);
    for (const planned of input.index.byFirstUserMessage.get(sha256) ?? []) {
      if (planned.key === input.key || !compared.has(planned.source)) continue;
      if (!matches(planned.cwd)) continue;
      const entry = input.ledger.get(planned.key);
      return {
        kind: ExternalImportHintKind.PossibleContinuation,
        relatedKey: planned.key,
        ...(entry ? { relatedFactorySessionId: entry.factorySessionId } : {}),
      };
    }
    for (const hit of input.ledger.findByFirstUserMessageSha256(sha256)) {
      const hitSource = parseSessionKey(hit.key)?.source;
      if (hit.key === input.key || !hitSource || !compared.has(hitSource)) {
        continue;
      }
      if (!matches(hit.entry.filedUnder)) continue;
      return {
        kind: ExternalImportHintKind.PossibleContinuation,
        relatedKey: hit.key,
        relatedFactorySessionId: hit.entry.factorySessionId,
      };
    }
  }
  if (
    facts.notes?.some(
      (note) => note.code === CursorNoteCode.ProbablyContinuedFromClaudeCode
    )
  ) {
    return { kind: ExternalImportHintKind.ProbablyContinuedFromClaudeCode };
  }
  return undefined;
}
