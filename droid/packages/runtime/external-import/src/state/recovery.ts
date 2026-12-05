import {
  ExternalImportItemStage,
  ExternalImportItemState,
  ExternalImportJobState,
  ExternalImportReasonCode,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { FileLockTimeoutError, withFileLock } from '../../../file-lock/src';
import { announceWrittenPair } from '../writer/announce';
import { InterruptedWriteState } from '../writer/enums';
import { importedSessionsDir, settleInterruptedWrite } from '../writer/write';
import { StateUnwritableCause } from './enums';
import { StateUnwritable } from './errors';
import {
  isFinalJobState,
  listJobFiles,
  readJobFile,
  readListedJobFile,
} from './jobs';
import { appendJournalLine, foldJournal, truncateTornJournal } from './journal';
import { owesRecovery, readJournal, unansweredIntents } from './journal-text';
import {
  deleteStaleLease,
  inspectLease,
  isLeaseHeld,
  isLeaseUnknown,
} from './lease';
import { jobFilePath } from './paths';

import type { ImporterHost, ItemResult } from '../types';
import type { JobFile, JournalLine, LeaseFile, LeaseSelf } from './types';

type IntentLine = Extract<JournalLine, { t: 'intent' }>;

const KNOWN_JOB_STATES: ReadonlySet<string> = new Set(
  Object.values(ExternalImportJobState)
);

/** The state the run is in once the lines past its fold are folded. */
function stateAfterFold(
  job: JobFile,
  lines: readonly (JournalLine | undefined)[]
): string {
  let state: string = job.state;
  for (const line of lines.slice(job.journalFoldedThrough)) {
    if (line?.t === 'state') state = line.state;
  }
  return state;
}

function interruptedItem(item: ItemResult): ItemResult {
  const result: ItemResult = {
    kind: item.kind,
    source: item.source,
    key: item.key,
    state: ExternalImportItemState.Failed,
    reason: ExternalImportReasonCode.Interrupted,
    stage: ExternalImportItemStage.Writing,
  };
  if (item.title !== undefined) result.title = item.title;
  return result;
}

/**
 * Settles one intent: written when both files carry its hashes (once a
 * transcript left under its temporary name is put in place), else
 * interrupted. An intent whose files cannot be read stays open, so a later
 * recovery can still find the pair written.
 */
async function settleIntent(
  host: ImporterHost,
  importId: string,
  intent: IntentLine
): Promise<void> {
  let state: InterruptedWriteState;
  try {
    state = await settleInterruptedWrite(importedSessionsDir(host), intent);
  } catch (error) {
    logWarn('[ExternalImport] Recovery left a write it could not check', {
      reason: getErrorCode(error) ?? 'unknown',
      ...StateUnwritable.fieldsOf(error),
    });
    return;
  }
  if (state === InterruptedWriteState.NotOwn) {
    logWarn(
      '[ExternalImport] Recovery found a write naming files it does not own',
      {
        reason: 'not_own',
      }
    );
  }
  if (state === InterruptedWriteState.Written) {
    await appendJournalLine(host, importId, {
      t: 'result',
      key: intent.key,
      item: intent.item,
      ledger: intent.ledger,
    });
    await announceWrittenPair(host, {
      factorySessionId: intent.factorySessionId,
      transcriptPath: intent.transcriptPath,
      replaced: intent.replacing !== undefined,
    });
    return;
  }
  await appendJournalLine(host, importId, {
    t: 'result',
    key: intent.key,
    item: interruptedItem(intent.item),
  });
}

/** Whether the lease on disk is the running hold of this job's own owner. */
function ownerHoldsLease(
  job: JobFile,
  lease: LeaseFile | undefined,
  self: LeaseSelf,
  nowMs: number,
  isAlive: ((pid: number) => boolean) | undefined
): boolean {
  return (
    lease !== undefined &&
    lease.importId === job.importId &&
    lease.pid === job.owner.pid &&
    lease.hostId === job.owner.hostId &&
    lease.hostname === job.owner.hostname &&
    isLeaseHeld(lease, self, nowMs, isAlive)
  );
}

async function recoverJob(host: ImporterHost, job: JobFile): Promise<void> {
  // Read whole before anything is written: a journal with a line this build
  // cannot read, such as one a newer importer added, is left byte for byte,
  // a last line a crash cut short included, for that importer to finish.
  const read = await readJournal(host, job.importId);
  // So is a run in a state a newer importer added: only that importer knows
  // what recovering it means.
  if (!KNOWN_JOB_STATES.has(stateAfterFold(job, read))) {
    logWarn(
      '[ExternalImport] Recovery left a run in a state it does not know',
      {
        reason: 'job_state_unknown',
      }
    );
    return;
  }
  await truncateTornJournal(host, job.importId);
  const folded = await foldJournal(host, job);
  const lines = await readJournal(host, job.importId);
  for (const intent of unansweredIntents(lines)) {
    await settleIntent(host, job.importId, intent);
  }
  if (!isFinalJobState(folded.state)) {
    await appendJournalLine(host, job.importId, {
      t: 'state',
      state: ExternalImportJobState.Interrupted,
    });
  }
  await foldJournal(host, folded);
}

/**
 * Recovers one run when `shouldRecover` says so of its job file as it is
 * once the run's recovery lock is held. The lock is kept from that check to
 * the last fold, so two recoveries never both settle one intent: the second
 * reads the job file the first left, and finds nothing more to do.
 */
async function recoverUnderLock(
  host: ImporterHost,
  importId: string,
  shouldRecover: (job: JobFile) => Promise<boolean>
): Promise<void> {
  const lockPath = `${jobFilePath(host, importId)}.recovery.lock`;
  try {
    await withFileLock(lockPath, async () => {
      const job = await readJobFile(host, importId);
      if (job && (await shouldRecover(job))) await recoverJob(host, job);
    });
  } catch (error) {
    if (!(error instanceof FileLockTimeoutError)) throw error;
    throw new StateUnwritable(StateUnwritableCause.LockTimeout, {
      cause: error,
    });
  }
}

/**
 * Recovers every run that is not finished and whose owner does not hold the
 * lease: folds its journal, settles each intent that has no result (see
 * `settleInterruptedWrite`: written when the pair carries the intent's
 * hashes, otherwise the item is `interrupted`), and sets the
 * run `interrupted`. Then deletes a lease no one holds. A finished run,
 * whatever state it ended in, is folded and settled the same way, and keeps
 * its state, while recovery still owes it work (see `owesRecovery`): a
 * shutdown cannot wait for a fold, and a fold or a result a failed run could
 * not write leaves a published pair that only its journal names. A run in a
 * state this build does not know, in its job file or in its journal, is left
 * as it is for the newer importer that wrote it. A run whose job file,
 * journal or ledger cannot be read or updated is skipped and left as it is.
 * Lease bytes that cannot be read and may still be held stop recovery of
 * every run.
 *
 * Returns every readable job file as `listJobFiles` gives it, with each run
 * that recovery took up read again after it.
 */
export async function recoverJobs(
  host: ImporterHost,
  self: LeaseSelf,
  options: { isAlive?: (pid: number) => boolean } = {}
): Promise<JobFile[]> {
  const leaseRead = await inspectLease(host);
  if (isLeaseUnknown(leaseRead, host.now())) {
    logWarn('[ExternalImport] Recovery waits for an unreadable import lease', {
      reason:
        leaseRead.kind === 'newer' ? 'lease_newer_version' : 'lease_unreadable',
    });
    return await listJobFiles(host);
  }
  // The lease is read again after each job file: a start claims the lease
  // before it writes its job file, so a job file read before that claim's
  // lease would look unowned.
  const shouldRecover = async (job: JobFile): Promise<boolean> => {
    if (isFinalJobState(job.state)) return await owesRecovery(host, job);
    const read = await inspectLease(host);
    const nowMs = host.now();
    if (isLeaseUnknown(read, nowMs)) return false;
    const lease = read.kind === 'lease' ? read.lease : undefined;
    return !ownerHoldsLease(job, lease, self, nowMs, options.isAlive);
  };
  const jobs: JobFile[] = [];
  for (const listed of await listJobFiles(host)) {
    let tookUp = false;
    try {
      // Checked first without the lock, so a run with nothing to do takes none.
      if (await shouldRecover(listed)) {
        tookUp = true;
        await recoverUnderLock(host, listed.importId, shouldRecover);
      }
    } catch (error) {
      // A run whose job file or ledger cannot be updated is left as it is,
      // and the next recovery tries again; the other runs still recover.
      if (!(error instanceof StateUnwritable)) throw error;
      logWarn(
        '[ExternalImport] Recovery left a run whose state it cannot update',
        error.logFields()
      );
    }
    const job = tookUp
      ? await readListedJobFile(host, listed.importId)
      : listed;
    if (job) jobs.push(job);
  }
  await deleteStaleLease(host, self, options.isAlive);
  return jobs;
}
