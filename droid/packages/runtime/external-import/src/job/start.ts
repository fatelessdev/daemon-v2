import {
  EXTERNAL_IMPORT_RUN_LIMIT,
  ExternalImportItemKind,
  ExternalImportItemState,
  ExternalImportJobState,
  ExternalImportReasonCode,
  ExternalImportRequestErrorCode,
  ExternalImportRetryItems,
  ExternalImportSourceAvailability,
  ExternalImportSourceState,
  externalImportSessionGroupOf,
} from '@factory/droid-sdk-core/protocol/daemon';

import { ImporterHostKind } from '../enums';
import { ExternalImportRequestFailure } from '../errors';
import { sessionKeyOf } from '../ids';
import { STATE_FILE_VERSION } from '../state/constants';
import { LeaseOwnerKind } from '../state/enums';
import { currentLeaseSelf } from '../state/lease';
import { isKnownItem } from '../state/schema';
import { ledgerScopeOf } from './access';
import { SOURCE_ORDER } from './constants';
import { eligibleSessions } from './list';
import { ensureWindow } from './plan';

import type { JobFile } from '../state/types';
import type {
  ImporterHost,
  ImporterIdentity,
  JobSourceProgress,
  SessionFacts,
  SessionKey,
  SessionRef,
  StartParams,
} from '../types';
import type { Plan, PlanSource, RunItem } from './types';
import type { ExternalImportSource } from '@factory/droid-sdk-core/protocol/daemon';

/** The kind of process a lease and a job file name for this host. */
export function ownerKindOf(host: ImporterHost): LeaseOwnerKind {
  return host.kind === ImporterHostKind.Daemon
    ? LeaseOwnerKind.Daemon
    : LeaseOwnerKind.Terminal;
}

export function keyOfRef(ref: SessionRef): SessionKey {
  return sessionKeyOf(ref.source, ref.sourceSessionId);
}

/** The sessions a continuation of `job` leaves out: see `JobFile.continuationExcluded`. */
export function continuationExcludedOf(job: JobFile): Set<SessionKey> {
  return new Set([
    ...job.continuationExcluded,
    ...job.selection.sessions.map(keyOfRef),
  ]);
}

/** The run a start continues ("Import the next 1,000"), if it continues one. */
export function continuedRun(params: StartParams): string | undefined {
  const { sessions } = params.selection;
  return Array.isArray(sessions) ? undefined : sessions.continueOf;
}

/** The sessions a start names directly. */
function namedRefs(params: StartParams): SessionRef[] {
  const { sessions } = params.selection;
  return Array.isArray(sessions) ? sessions : [];
}

function overRunLimit(): ExternalImportRequestFailure {
  return new ExternalImportRequestFailure({
    reason: ExternalImportRequestErrorCode.OverRunLimit,
  });
}

/** Refuses a start that names more sessions than one run takes, before any work. */
export function assertWithinRunLimit(params: StartParams): void {
  if (namedRefs(params).length > EXTERNAL_IMPORT_RUN_LIMIT)
    throw overRunLimit();
}

function unique(refs: readonly SessionRef[]): SessionRef[] {
  const byKey = new Map<SessionKey, SessionRef>();
  for (const ref of refs) {
    const key = keyOfRef(ref);
    if (!byKey.has(key)) {
      byKey.set(key, {
        source: ref.source,
        sourceSessionId: ref.sourceSessionId,
      });
    }
  }
  return [...byKey.values()];
}

/**
 * The sessions of an earlier run that a retry takes up: those without a
 * result, or stopped by a cancel or an interruption (`unfinished`), or those
 * that failed (`failed`).
 */
function retryRefs(
  earlier: JobFile,
  items: ExternalImportRetryItems
): SessionRef[] {
  const results = new Map(
    earlier.items.filter(isKnownItem).map((item) => [item.key, item])
  );
  // A session with a result this build cannot read has an outcome; it is
  // not taken for unfinished.
  const unread = new Set(
    earlier.items
      .filter(
        (item) =>
          !isKnownItem(item) && item.kind === ExternalImportItemKind.Session
      )
      .map((item) => item.key)
  );
  return earlier.selection.sessions.filter((ref) => {
    const key = keyOfRef(ref);
    const result = results.get(key);
    if (items === ExternalImportRetryItems.Failed) {
      return result?.state === ExternalImportItemState.Failed;
    }
    if (result === undefined) return !unread.has(key);
    return (
      result.state === ExternalImportItemState.Failed &&
      (result.reason === ExternalImportReasonCode.Interrupted ||
        result.reason === ExternalImportReasonCode.Cancelled)
    );
  });
}

/**
 * The opt-ins of a retry: the earlier run's, so a session it was told to
 * import although removed or rewritten is still imported when taken up
 * again, with the retry's own. A rewrite opt-in is kept only for a session
 * the retry takes up.
 */
function retryOptions(
  earlier: JobFile,
  refs: readonly SessionRef[],
  own: StartParams['options']
): StartParams['options'] {
  const keys = new Set(refs.map(keyOfRef));
  const replaceRewritten = new Set([
    ...(earlier.options?.replaceRewritten ?? []).filter((key) => keys.has(key)),
    ...(own?.replaceRewritten ?? []),
  ]);
  const options: NonNullable<StartParams['options']> = {};
  if (earlier.options?.includeRemoved || own?.includeRemoved) {
    options.includeRemoved = true;
  }
  if (replaceRewritten.size > 0)
    options.replaceRewritten = [...replaceRewritten];
  return Object.keys(options).length > 0 ? options : undefined;
}

function findInSource(
  planSource: PlanSource,
  ids: ReadonlySet<string>
): Map<
  string,
  { candidate: PlanSource['candidates'][number]; facts: SessionFacts }
> {
  const found = new Map<
    string,
    { candidate: PlanSource['candidates'][number]; facts: SessionFacts }
  >();
  for (const candidate of planSource.candidates) {
    const facts = planSource.facts.get(candidate.path);
    if (!facts || !ids.has(facts.sourceSessionId)) continue;
    if (!found.has(facts.sourceSessionId)) {
      found.set(facts.sourceSessionId, { candidate, facts });
    }
  }
  return found;
}

/**
 * The plan's candidate for each named session, in run order: sources in
 * their order, newest first inside one. A session outside the windows read
 * so far makes the whole source be described first.
 */
async function resolveRunItems(
  plan: Plan,
  refs: readonly SessionRef[]
): Promise<RunItem[]> {
  const items: RunItem[] = [];
  for (const source of SOURCE_ORDER) {
    const ids = new Set(
      refs
        .filter((ref) => ref.source === source)
        .map((ref) => ref.sourceSessionId)
    );
    if (ids.size === 0) continue;
    const planSource = plan.sources.get(source);
    let found = new Map<
      string,
      { candidate: PlanSource['candidates'][number]; facts: SessionFacts }
    >();
    if (
      planSource &&
      planSource.availability === ExternalImportSourceAvailability.Available
    ) {
      await planSource.level1Default;
      found = findInSource(planSource, ids);
      if (found.size < ids.size) {
        await ensureWindow(plan, planSource, undefined);
        found = findInSource(planSource, ids);
      }
    }
    const sourceItems: RunItem[] = [...ids].map((sourceSessionId) => {
      const hit = found.get(sourceSessionId);
      const item: RunItem = {
        source,
        key: sessionKeyOf(source, sourceSessionId),
        sourceSessionId,
        lastActivityMs: hit
          ? (hit.facts.lastActivityAtMs ?? hit.candidate.mtimeMs)
          : 0,
      };
      if (hit) {
        item.candidate = hit.candidate;
        const group = externalImportSessionGroupOf({
          source,
          flags: hit.facts.flags,
          class: hit.facts.class,
        });
        if (group !== undefined) item.group = group;
        if (hit.facts.title !== undefined) item.title = hit.facts.title;
      }
      return item;
    });
    sourceItems.sort(
      (a, b) =>
        b.lastActivityMs - a.lastActivityMs || a.key.localeCompare(b.key)
    );
    items.push(...sourceItems);
  }
  return items;
}

/**
 * The filters "Import the next 1,000" reuses: the sources, window and
 * switched-on groups of this run. The sources and groups are those the start
 * names, else those of the selected sessions.
 */
function filtersFor(
  plan: Plan,
  items: readonly RunItem[],
  params: Pick<StartParams, 'window' | 'sources' | 'groups'>
): JobFile['filters'] {
  const window = params.window ?? plan.lastListed;
  const requested = params.sources;
  const filters: JobFile['filters'] = {
    sources: SOURCE_ORDER.filter((source) =>
      requested === undefined
        ? items.some((item) => item.source === source)
        : requested.includes(source)
    ),
    groups: [
      ...new Set(params.groups ?? items.flatMap((item) => item.group ?? [])),
    ],
  };
  if (window.sinceMs !== undefined) filters.sinceMs = window.sinceMs;
  if (window.projectPath !== undefined) {
    filters.projectPath = window.projectPath;
  }
  if (plan.extraRoots && plan.extraRoots.length > 0) {
    filters.extraRoots = plan.extraRoots;
  }
  return filters;
}

function sourcesProgress(
  plan: Plan,
  items: readonly RunItem[]
): JobSourceProgress[] {
  const sources: ExternalImportSource[] = SOURCE_ORDER.filter(
    (source) =>
      plan.sources.has(source) || items.some((item) => item.source === source)
  );
  return sources.map((source) => {
    const total = items.filter((item) => item.source === source).length;
    const planSource = plan.sources.get(source);
    const available =
      planSource?.availability === ExternalImportSourceAvailability.Available;
    const progress: JobSourceProgress = {
      source,
      state:
        total === 0
          ? ExternalImportSourceState.NotSelected
          : available
            ? ExternalImportSourceState.Pending
            : ExternalImportSourceState.Unavailable,
      sessions: { total, imported: 0, updated: 0, skipped: 0, failed: 0 },
    };
    if (total > 0 && !available) {
      progress.unavailableReason =
        planSource?.unavailableReason ?? ExternalImportReasonCode.NotFound;
    }
    return progress;
  });
}

/**
 * What a start runs: the sessions it names (and, for a retry, the earlier
 * run's unfinished or failed ones), or for a continuation the next newest
 * sessions of the earlier run's filters that it did not select; and the job
 * file in state `queued`.
 */
export async function prepareStart(input: {
  host: ImporterHost;
  identity: ImporterIdentity;
  params: StartParams;
  plan: Plan;
  earlier?: JobFile;
}): Promise<{ job: JobFile; items: RunItem[] }> {
  const { host, identity, params, plan, earlier } = input;
  const continueOf = continuedRun(params);
  let refs: SessionRef[];
  let excluded: Set<SessionKey> | undefined;
  if (continueOf !== undefined && earlier) {
    excluded = continuationExcludedOf(earlier);
    const eligible = await eligibleSessions(plan, earlier.filters, excluded);
    refs = eligible.slice(0, EXTERNAL_IMPORT_RUN_LIMIT).map((item) => ({
      source: item.source,
      sourceSessionId: item.facts.sourceSessionId,
    }));
  } else {
    const retried =
      params.retry && earlier ? retryRefs(earlier, params.retry.items) : [];
    refs = unique([...retried, ...namedRefs(params)]);
  }
  if (refs.length > EXTERNAL_IMPORT_RUN_LIMIT) throw overRunLimit();
  const items = await resolveRunItems(plan, refs);
  const nowMs = host.now();
  const self = currentLeaseSelf(identity.hostId);
  const job: JobFile = {
    version: STATE_FILE_VERSION,
    importId: params.importId,
    owner: { kind: ownerKindOf(host), ...self },
    scope: ledgerScopeOf(identity),
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    state: ExternalImportJobState.Queued,
    filters: earlier?.filters ?? filtersFor(plan, items, params),
    selection: { sessions: refs },
    sources: sourcesProgress(plan, items),
    items: [],
    journalFoldedThrough: 0,
    continuationExcluded: excluded ? [...excluded] : [],
  };
  if (params.planId !== undefined && earlier === undefined) {
    job.planId = params.planId;
  }
  if (params.retry) job.retryOf = params.retry.of;
  if (continueOf !== undefined) job.continueOf = continueOf;
  const options =
    params.retry && earlier
      ? retryOptions(earlier, refs, params.options)
      : params.options;
  if (options) job.options = options;
  return { job, items };
}
