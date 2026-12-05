import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';

import {
  EXTERNAL_IMPORT_FINAL_JOB_STATES,
  ExternalImportItemKind,
  ExternalImportItemState,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { withFileLock } from '../../../file-lock/src';
import { sessionKeyOf } from '../ids';
import { JOB_FILE_MAX_AGE_MS, JOB_FILES_KEPT } from './constants';
import { StateUnwritableCause } from './enums';
import { StateUnwritable } from './errors';
import { owesRecovery } from './journal-text';
import {
  backupPathFor,
  jobFilePath,
  jobsDir,
  journalPath,
  manifestPath,
} from './paths';
import {
  isKnownItem,
  JobFileSchema,
  unreadJobSelectionOf,
  unreadSourceProgressOf,
} from './schema';
import {
  readStampedStateFile,
  readStateFile,
  readStateFileForUpdate,
  stateFileStamp,
  stateFileWrites,
  writeStateFile,
} from './state-file';

import type { ImporterHost, ItemResult, JobSourceProgress } from '../types';
import type { JobFile, JobItem, ListedJobFile, SourceTally } from './types';

const JOB_FILE_SUFFIX = '.json';

/**
 * The job files the last listing of each jobs folder parsed, by path.
 * Recovery lists every retained run on each discovery, listing and removal,
 * so a job file is parsed again only once its stamp or this process's
 * writes to it changed. Every listing hands out the same jobs, so they are
 * frozen.
 */
const listedJobFiles = new Map<string, Map<string, ListedJobFile>>();

/** Freezes the value and everything it holds, fields under a symbol included. */
function freezeDeep<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) {
      freezeDeep(Reflect.get(value, key));
    }
  }
  return value;
}

type ResultCounts = Pick<
  JobSourceProgress['sessions'],
  'imported' | 'updated' | 'skipped' | 'failed'
>;

/** The count a result adds one to; undefined for one that counts in none. */
function countedAs(
  item: ItemResult,
  selected: ReadonlySet<string>
): keyof ResultCounts | undefined {
  if (item.kind !== ExternalImportItemKind.Session || !selected.has(item.key)) {
    return undefined;
  }
  switch (item.state) {
    case ExternalImportItemState.Imported:
      return 'imported';
    case ExternalImportItemState.Updated:
      return 'updated';
    case ExternalImportItemState.Skipped:
      return 'skipped';
    default:
      return 'failed';
  }
}

/** A tally of the sources of `job` that has counted no result yet. */
export function createSourceTally(job: JobFile): SourceTally {
  const selected = new Set(
    job.selection.sessions.map((ref) =>
      sessionKeyOf(ref.source, ref.sourceSessionId)
    )
  );
  const counts = new Map<string, ResultCounts>(
    job.sources.map((progress) => [
      progress.source,
      { imported: 0, updated: 0, skipped: 0, failed: 0 },
    ])
  );
  const add = (item: JobItem, by: number): void => {
    if (!isKnownItem(item)) return;
    const as = countedAs(item, selected);
    const sessions = counts.get(item.source);
    if (as !== undefined && sessions) sessions[as] += by;
  };
  return {
    replace(before, after) {
      if (before) add(before, -1);
      add(after, 1);
    },
    sources: (current) =>
      current.sources.map((progress) => {
        const sessions = counts.get(progress.source);
        return sessions
          ? { ...progress, sessions: { ...progress.sessions, ...sessions } }
          : progress;
      }),
  };
}

/**
 * The run's sources with their imported, updated, skipped and failed counts
 * taken from its results: the latest result of each selected session counts
 * once. `total` and `olderThan30Days` stay as the run set them.
 */
export function countedSources(job: JobFile): JobSourceProgress[] {
  const tally = createSourceTally(job);
  for (const item of job.items) tally.replace(undefined, item);
  return tally.sources(job);
}

/**
 * Whether nothing more happens to a run in this state. A state a later
 * importer added is not listed, so it counts as not final.
 */
export function isFinalJobState(state: string): boolean {
  const finalStates: ReadonlySet<string> = EXTERNAL_IMPORT_FINAL_JOB_STATES;
  return finalStates.has(state);
}

/**
 * The run's own job file, read for an update or a delete (see
 * `readStateFileForUpdate`); undefined when the run never wrote one.
 */
function readJobFileForUpdate(
  host: ImporterHost,
  importId: string
): JobFile | undefined {
  const read = readStateFileForUpdate(
    jobFilePath(host, importId),
    JobFileSchema
  );
  if (read.kind === 'absent') return undefined;
  if (read.kind === 'newer') {
    throw new StateUnwritable(StateUnwritableCause.NewerVersion);
  }
  if (read.value.importId !== importId) {
    throw new StateUnwritable(StateUnwritableCause.Unreadable);
  }
  return read.value;
}

/**
 * The job as it is written: its sources, filters and selection with the
 * values this build could not read put back.
 */
export function jobToDisk(job: JobFile): unknown {
  const unread = unreadSourceProgressOf(job);
  const selection = unreadJobSelectionOf(job);
  const disk =
    unread.length === 0
      ? job
      : { ...job, sources: [...job.sources, ...unread] };
  if (!selection) return disk;
  const { extraRoots } = job.filters;
  return {
    ...disk,
    filters: {
      ...job.filters,
      sources: [...job.filters.sources, ...selection.sources],
      ...(extraRoots === undefined && selection.extraRoots.length === 0
        ? {}
        : { extraRoots: [...(extraRoots ?? []), ...selection.extraRoots] }),
    },
    selection: {
      ...job.selection,
      sessions: [...job.selection.sessions, ...selection.sessions],
    },
  };
}

/**
 * Writes the job file atomically (mode 0600, previous copy kept as backup):
 * over a job file of the same run that can be read, or as the first one of a
 * run that has neither a job file nor a backup. A job file that cannot be
 * read is refused with `StateUnwritable` and left as it is, backup included.
 */
export function writeJobFileSync(host: ImporterHost, job: JobFile): void {
  readJobFileForUpdate(host, job.importId);
  writeStateFile(jobFilePath(host, job.importId), jobToDisk(job));
}

/**
 * Deletes the journal of an id that has no job file, before a start writes
 * the first job file under it. Such a journal is what a prune that stopped
 * partway left of a settled run, and the new run would fold its lines as
 * its own. Only for the holder of the lease, once no job file is found.
 */
export async function removeOrphanJournal(
  host: ImporterHost,
  importId: string
): Promise<void> {
  try {
    await rm(journalPath(host, importId), { force: true });
  } catch (error) {
    throw new StateUnwritable(StateUnwritableCause.WriteFailed, {
      cause: error,
    });
  }
}

/** `writeJobFileSync`, for callers that await. */
export async function writeJobFile(
  host: ImporterHost,
  job: JobFile
): Promise<void> {
  writeJobFileSync(host, job);
}

/**
 * Changes a run's job file under the lock its folds take, on the copy read
 * inside it. `update` returns the job to write, or undefined to leave it.
 * A run with no job file is left alone; one that cannot be read is refused.
 */
export async function updateJobFile(
  host: ImporterHost,
  importId: string,
  update: (job: JobFile) => JobFile | undefined
): Promise<void> {
  const path = jobFilePath(host, importId);
  await withFileLock(`${path}.lock`, async () => {
    const current = readJobFileForUpdate(host, importId);
    if (current === undefined) return;
    const next = update(current);
    if (next !== undefined) writeStateFile(path, jobToDisk(next));
  });
}

/**
 * One run's job file, or undefined when there is none. A file from a newer
 * Factory, or one that cannot be read together with its backup, throws
 * `StateUnwritable`.
 */
export async function readJobFile(
  host: ImporterHost,
  importId: string
): Promise<JobFile | undefined> {
  const read = readStateFile(jobFilePath(host, importId), JobFileSchema);
  if (read.kind === 'absent') return undefined;
  if (read.kind === 'newer') {
    throw new StateUnwritable(StateUnwritableCause.NewerVersion);
  }
  if (read.value.importId !== importId) {
    throw new StateUnwritable(StateUnwritableCause.Unreadable);
  }
  return read.value;
}

/**
 * A job file as a listing reads it: one that cannot be used is skipped and
 * logged by its code.
 */
export async function readListedJobFile(
  host: ImporterHost,
  importId: string
): Promise<JobFile | undefined> {
  try {
    return await readJobFile(host, importId);
  } catch (error) {
    if (!(error instanceof StateUnwritable)) throw error;
    logWarn('Skipped an external import job file', error.logFields());
    return undefined;
  }
}

/**
 * A job file for a listing: the one the last listing parsed while the file
 * and this process's writes to it are unchanged, else the file parsed
 * again. Only a job parsed from the file itself is kept for the next
 * listing; one read from its backup, or a file that cannot be used, goes
 * through `readListedJobFile` each time.
 */
async function listedJobFile(
  host: ImporterHost,
  importId: string,
  known: ListedJobFile | undefined
): Promise<{ job: JobFile | undefined; listed?: ListedJobFile }> {
  const path = jobFilePath(host, importId);
  const writes = stateFileWrites(path);
  if (
    known?.writes === writes &&
    known.stamp === (await stateFileStamp(path))
  ) {
    return { job: known.job, listed: known };
  }
  const file = await readStampedStateFile(path, JobFileSchema).catch(
    (error: unknown) => {
      // `readListedJobFile` reads it again and logs why it cannot be used.
      if (error instanceof StateUnwritable) return undefined;
      throw error;
    }
  );
  if (file?.read.kind === 'current' && file.read.value.importId === importId) {
    const listed = {
      job: freezeDeep(file.read.value),
      stamp: file.stamp,
      writes,
    };
    return { job: listed.job, listed };
  }
  return { job: await readListedJobFile(host, importId) };
}

/**
 * Every readable job file, newest first. A file that cannot be used is
 * skipped and logged by its code. The jobs are frozen and may be the same
 * objects an earlier listing returned.
 */
export async function listJobFiles(host: ImporterHost): Promise<JobFile[]> {
  const dir = jobsDir(host);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      listedJobFiles.delete(dir);
      return [];
    }
    throw error;
  }
  const known = listedJobFiles.get(dir);
  const listedNow = new Map<string, ListedJobFile>();
  const jobs: JobFile[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(JOB_FILE_SUFFIX)) continue;
    const importId = name.slice(0, -JOB_FILE_SUFFIX.length);
    const path = jobFilePath(host, importId);
    const { job, listed } = await listedJobFile(
      host,
      importId,
      known?.get(path)
    );
    if (listed) listedNow.set(path, listed);
    if (job) jobs.push(job);
  }
  listedJobFiles.set(dir, listedNow);
  return jobs.sort(
    (a, b) =>
      b.createdAtMs - a.createdAtMs || b.importId.localeCompare(a.importId)
  );
}

/**
 * Deletes finished runs' job files and journals that are older than 90 days
 * or beyond the newest 20. A run that is not finished, that has a setup
 * manifest, or that recovery still owes work (see `owesRecovery`) is never
 * pruned: its journal is all that names a pair it may have written. Returns
 * how many runs were deleted.
 */
export async function pruneJobFiles(
  host: ImporterHost,
  nowMs: number
): Promise<number> {
  const jobs = await listJobFiles(host);
  let pruned = 0;
  for (const [index, job] of jobs.entries()) {
    if (!isFinalJobState(job.state)) continue;
    const ageMs = nowMs - (job.endedAtMs ?? job.updatedAtMs);
    if (index < JOB_FILES_KEPT && ageMs <= JOB_FILE_MAX_AGE_MS) continue;
    // Which manifest states allow pruning is decided with the setup
    // manifests; until then any manifest keeps its run.
    if (existsSync(manifestPath(host, job.importId))) continue;
    // A run whose job file or journal cannot be read is kept, even when the
    // listing read the job file's backup: deleting it would decide on older
    // state.
    try {
      readJobFileForUpdate(host, job.importId);
      if (await owesRecovery(host, job)) {
        logWarn(
          '[ExternalImport] Kept an old run that recovery has not settled',
          { reason: 'recovery_owed' }
        );
        continue;
      }
    } catch (error) {
      if (!(error instanceof StateUnwritable)) throw error;
      logWarn(
        '[ExternalImport] Kept an old run whose state files cannot be read',
        error.logFields()
      );
      continue;
    }
    // The journal goes first: a job file left by a delete that failed is
    // pruned next time, but a journal left without one is listed nowhere,
    // and a start that reuses the id would fold its lines.
    const jobPath = jobFilePath(host, job.importId);
    for (const path of [
      journalPath(host, job.importId),
      backupPathFor(jobPath),
      jobPath,
    ]) {
      await rm(path, { force: true });
    }
    pruned++;
  }
  return pruned;
}
