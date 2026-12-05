import {
  ExternalImportItemKind,
  ExternalImportItemState,
  ExternalImportReasonCode,
  ExternalImportSessionFlag,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo, logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { CloudRecordState, LedgerEntryState } from '../enums';
import { parseSessionKey } from '../ids';
import { StateUnwritable } from '../state/errors';
import { updateJobFile } from '../state/jobs';
import {
  claimLease,
  confirmLeaseSync,
  currentLeaseSelf,
  releaseLease,
  renewLease,
} from '../state/lease';
import { loadLedger, mutateLedger } from '../state/ledger';
import { isKnownItem } from '../state/schema';
import { announceRemovedPair } from '../writer/announce';
import { PairState } from '../writer/enums';
import {
  checkPairOrChanged,
  deleteImportedPair,
  importedSessionsDir,
} from '../writer/write';
import { mayRewriteImportedPair } from './rerun';
import { ownerKindOf } from './start';

import type { ExternalImportRequestFailure } from '../errors';
import type { LeaseFile } from '../state/types';
import type {
  ImporterHost,
  ImporterIdentity,
  ItemResult,
  LedgerEntry,
  RemoveRunParams,
  RemoveRunResult,
  SessionKey,
} from '../types';
import type { WrittenPair } from '../writer/types';
import type { RemovableRun } from './types';
import type { ExternalImportSource } from '@factory/droid-sdk-core/protocol/daemon';

/** A session a run owns: it first imported it, and its pair is the importer's. */
interface OwnedSession {
  key: SessionKey;
  source: ExternalImportSource;
  entry: LedgerEntry;
  written: WrittenPair;
}

function ownedSessions(
  entries: Record<string, LedgerEntry>,
  importId: string
): OwnedSession[] {
  const owned: OwnedSession[] = [];
  for (const [raw, entry] of Object.entries(entries)) {
    const parsed = parseSessionKey(raw);
    const { written } = entry;
    if (
      parsed &&
      written &&
      entry.state === LedgerEntryState.Imported &&
      entry.firstImportRunId === importId
    ) {
      owned.push({ key: parsed.key, source: parsed.source, entry, written });
    }
  }
  return owned.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Whether the ledger still knows a run: an entry names it as the run that
 * first or last imported it. Remove finds a run whose job file was pruned
 * this way.
 */
export function ledgerNamesRun(
  entries: Record<string, LedgerEntry>,
  importId: string
): boolean {
  return Object.values(entries).some(
    (entry) =>
      entry.firstImportRunId === importId || entry.lastImportRunId === importId
  );
}

/** The session as the run's results named it, or as the ledger has it. */
function resultFor(run: RemovableRun, owned: OwnedSession): ItemResult {
  const known = run.items
    ?.filter(isKnownItem)
    .find((item) => item.factorySessionId === owned.entry.factorySessionId);
  if (known) return known;
  return {
    kind: ExternalImportItemKind.Session,
    source: owned.source,
    key: owned.key,
    title: owned.written.title,
    state: ExternalImportItemState.Imported,
    factorySessionId: owned.entry.factorySessionId,
    filedUnder: owned.entry.filedUnder,
  };
}

/** A session kept, with why. */
function keptResult(
  run: RemovableRun,
  owned: OwnedSession,
  reason: ExternalImportReasonCode
): ItemResult {
  return { ...resultFor(run, owned), reason };
}

function withRemovedFlag(item: ItemResult): ItemResult {
  const flags = (item.flags ?? []).filter(
    (flag) => flag !== ExternalImportSessionFlag.Removed
  );
  return { ...item, flags: [...flags, ExternalImportSessionFlag.Removed] };
}

/**
 * Why a closed session's pair must be kept, if it must. A session continued
 * anywhere may still be open in a process the host cannot see, so it is never
 * deleted; a tick reaches only one whose header or sidecar alone changed.
 */
function keptReasonOf(
  state: PairState,
  ticked: boolean
): ExternalImportReasonCode | undefined {
  if (state === PairState.Continued) {
    return ExternalImportReasonCode.ContinuedAfterImport;
  }
  if (state === PairState.OutsideSessions) {
    return ExternalImportReasonCode.OutsideRoot;
  }
  if (state === PairState.Changed && !ticked) {
    return ExternalImportReasonCode.ChangedInFactory;
  }
  if (state === PairState.SessionOpen) {
    return ExternalImportReasonCode.SessionOpen;
  }
  return undefined;
}

/** What would be removed and kept, without changing anything. */
async function previewRemoval(
  host: ImporterHost,
  run: RemovableRun,
  owned: readonly OwnedSession[],
  includeChanged: ReadonlySet<string>
): Promise<RemoveRunResult> {
  const removed: ItemResult[] = [];
  const kept: ItemResult[] = [];
  for (const session of owned) {
    const id = session.entry.factorySessionId;
    const reason = mayRewriteImportedPair(host, id)
      ? keptReasonOf(
          await checkPairOrChanged(session.written, {
            fast: false,
            sessionsDir: importedSessionsDir(host),
          }),
          includeChanged.has(id)
        )
      : ExternalImportReasonCode.SessionOpen;
    if (reason === undefined) removed.push(resultFor(run, session));
    else kept.push(keptResult(run, session, reason));
  }
  return { removed, kept };
}

/**
 * Marks the run's results for the sessions just deleted, so that `get`
 * reports them as removed. The deletions stand if this fails.
 */
export async function markRemoved(
  host: ImporterHost,
  importId: string,
  removedIds: ReadonlySet<string>
): Promise<void> {
  try {
    await updateJobFile(host, importId, (current) => {
      let marked = false;
      const items = current.items.map((item) => {
        if (
          !isKnownItem(item) ||
          item.factorySessionId === undefined ||
          !removedIds.has(item.factorySessionId)
        ) {
          return item;
        }
        marked = true;
        return withRemovedFlag(item);
      });
      return marked
        ? { ...current, items, updatedAtMs: host.now() }
        : undefined;
    });
  } catch (error) {
    logWarn('[ExternalImport] Removed sessions were not marked in the run', {
      reason: getErrorCode(error) ?? 'unknown',
      ...StateUnwritable.fieldsOf(error),
    });
  }
}

/** A deleted pair: the entry it is saved as, and the pair as the entry named it. */
interface Removal {
  next: LedgerEntry;
  deleted: WrittenPair;
}

function isSamePair(a: WrittenPair, b: WrittenPair): boolean {
  return (
    a.transcriptPath === b.transcriptPath &&
    a.transcriptSha256 === b.transcriptSha256 &&
    a.sidecarSha256 === b.sidecarSha256
  );
}

/**
 * Saves the entries of deleted pairs as removed, and marks the run's
 * results. An entry is replaced only while it still names the pair that was
 * deleted: another process may have written the session again since.
 */
async function saveRemovals(
  host: ImporterHost,
  run: RemovableRun,
  changes: ReadonlyMap<SessionKey, Removal>
): Promise<void> {
  if (changes.size === 0) return;
  const saved = new Set<string>();
  await mutateLedger(host, run.scope, (file) => {
    for (const [key, { next, deleted }] of changes) {
      const now = file.entries[key];
      if (
        now?.state === LedgerEntryState.Imported &&
        now.factorySessionId === next.factorySessionId &&
        now.written !== undefined &&
        isSamePair(now.written, deleted)
      ) {
        file.entries[key] = next;
        saved.add(next.factorySessionId);
      }
    }
  });
  if (run.items !== undefined && saved.size > 0) {
    await markRemoved(host, run.importId, saved);
  }
}

/**
 * Removes what one run imported: every session whose ledger entry names the
 * run as the one that first imported it. In this order: a session the host
 * does not report closed is kept (`session_open`); one whose transcript rows
 * changed is kept (`continued_after_import`); one outside the sessions
 * folder is kept (`outside_root`); one whose header or sidecar
 * alone changed is kept unless its Factory id is in `includeChanged`
 * (`changed_in_factory`). Every other pair is deleted under its locks, with
 * the hashes and the open state checked again inside them; the index is told, the
 * cloud record is deleted and the entry becomes `removed`.
 *
 * A run whose job file was pruned is removed the same way from its ledger
 * entries; its results then come from the ledger (no loss counts or flags),
 * and there is no job file to mark the removed sessions in.
 */
export async function removeRun(input: {
  host: ImporterHost;
  identity: ImporterIdentity;
  run: RemovableRun;
  params: RemoveRunParams;
  /** The refusal when another run holds the lease (see the service's `busyRefusal`). */
  busyRefusal: (
    holderImportId: string | undefined
  ) => Promise<ExternalImportRequestFailure>;
}): Promise<RemoveRunResult> {
  const { host, identity, run, params } = input;
  const includeChanged = new Set(params.includeChanged ?? []);
  if (params.dryRun) {
    return await previewRemoval(
      host,
      run,
      ownedSessions((await loadLedger(host, run.scope)).entries, run.importId),
      includeChanged
    );
  }
  const claim = await claimLease(host, {
    importId: run.importId,
    ownerKind: ownerKindOf(host),
    self: currentLeaseSelf(identity.hostId),
  });
  if (!claim.claimed) throw await input.busyRefusal(claim.holder?.importId);
  let lease: LeaseFile = claim.lease;
  try {
    // Read without the backup's fallback, so a primary that cannot be read
    // refuses the removal before any pair is deleted.
    const ledger = await mutateLedger(host, run.scope, () => undefined);
    const owned = ownedSessions(ledger.entries, run.importId);
    const removed: ItemResult[] = [];
    const kept: ItemResult[] = [];
    const changes = new Map<SessionKey, Removal>();
    // Another process may hold the lease now: delete nothing more.
    const keepRest = (index: number): void => {
      for (const left of owned.slice(index)) {
        kept.push(keptResult(run, left, ExternalImportReasonCode.Interrupted));
      }
    };
    try {
      for (const [index, session] of owned.entries()) {
        const { entry, written } = session;
        const renewed = await renewLease(host, lease);
        if (!renewed) {
          keepRest(index);
          break;
        }
        lease = renewed;
        if (!mayRewriteImportedPair(host, entry.factorySessionId)) {
          kept.push(
            keptResult(run, session, ExternalImportReasonCode.SessionOpen)
          );
          continue;
        }
        const ticked = includeChanged.has(entry.factorySessionId);
        const held = renewed;
        // The lease is confirmed last inside the locks, as a run confirms it
        // before it publishes, so no takeover lands before the deletion.
        const state = await deleteImportedPair(written, {
          sessionsDir: importedSessionsDir(host),
          includeChanged: ticked,
          mayDelete: () =>
            mayRewriteImportedPair(host, entry.factorySessionId) &&
            confirmLeaseSync(host, held),
        });
        if (state === PairState.SessionOpen && !confirmLeaseSync(host, held)) {
          keepRest(index);
          break;
        }
        const keptReason = keptReasonOf(state, ticked);
        if (keptReason !== undefined) {
          kept.push(keptResult(run, session, keptReason));
          continue;
        }
        // Recorded at once, and completed below, so a failure further on
        // still saves this deletion.
        const next: LedgerEntry = { ...entry, state: LedgerEntryState.Removed };
        changes.set(session.key, { next, deleted: written });
        await announceRemovedPair(host, {
          factorySessionId: entry.factorySessionId,
          transcriptPath: written.transcriptPath,
        });
        try {
          await host.deleteImportedSessionRecord(entry.factorySessionId);
          delete next.cloudRecord;
        } catch (error) {
          logWarn(
            '[ExternalImport] Cloud record of a removed session was not deleted',
            {
              reason: getErrorCode(error) ?? 'unknown',
            }
          );
          // Attempts count deletions only, never the registration before.
          const deletions =
            entry.cloudRecord?.state === CloudRecordState.DeletePending
              ? entry.cloudRecord.attempts
              : 0;
          next.cloudRecord = {
            state: CloudRecordState.DeletePending,
            attempts: deletions + 1,
            lastAttemptAtMs: host.now(),
          };
        }
        removed.push(withRemovedFlag(resultFor(run, session)));
      }
    } catch (error) {
      // The pairs deleted before the failure are gone: their entries say so
      // before the failure is reported.
      try {
        await saveRemovals(host, run, changes);
      } catch (saveError) {
        logWarn('[ExternalImport] Removed sessions were not recorded', {
          reason: getErrorCode(saveError) ?? 'unknown',
          ...StateUnwritable.fieldsOf(saveError),
        });
      }
      throw error;
    }
    await saveRemovals(host, run, changes);
    logInfo('[ExternalImport] External import run removed', {
      deletedCount: removed.length,
      skippedCount: kept.length,
    });
    return { removed, kept };
  } finally {
    await releaseLease(host, lease);
  }
}
