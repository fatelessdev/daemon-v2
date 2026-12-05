/**
 * Collects an automation's skills and memory files for the local -> Firestore
 * content mirror (AUT-955). Read-only over the scaffold: `<path>/skills/**`
 * (one entry per skill directory containing SKILL.md, plus its supporting
 * files) and `<path>/memory/**` (excluding secrets). Oversized or binary
 * files sync metadata only (`contentSynced: false`).
 *
 * Each collected array is a complete manifest of the on-disk truth: the
 * backend converges the mirror to it, deleting docs that are no longer
 * present (AUT-1223). Because of that, a section whose state cannot be
 * determined (an unexpected FS error mid-walk) is omitted entirely rather
 * than reported as empty, so a transient error never wipes the mirror. The
 * exceptions are a `daemon_owned` memory upload (`AutomationMemorySyncMode`),
 * which lists only the files the daemon writes and is merged rather than
 * converged, and a `cloud_owned` skills upload (`AutomationSkillsSyncMode`),
 * which lists no skills and says so.
 *
 * The scaffold is also the run session's default cwd, so an agent can grow
 * `memory/` or a skill directory without bound (clones, build output, logs).
 * The bounds in `@factory/common/automations` exist so that a sync over
 * such a directory degrades to a smaller manifest instead of taking the
 * daemon down with it: files are stat'ed before they are read, oversized
 * files are never read at all, reads are sequential, directories are
 * streamed rather than listed, and a section with too many files to report
 * faithfully is omitted rather than serialized.
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  AUTOMATION_DAEMON_OWNED_MEMORY_FILES,
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_RUN_RECORDS_FILE,
  AUTOMATION_SECRETS_FILE,
  AUTOMATION_SKILLS_DIR,
  AUTOMATION_SKILL_FILE,
  MAX_AUTOMATION_MEMORY_FILE_READ_BYTES,
  MAX_SYNCED_AUTOMATION_MEMORY_FILES,
  MAX_SYNCED_AUTOMATION_SKILL_FILES,
  MAX_SYNCED_CONTENT_BYTES_PER_AUTOMATION,
  MAX_SYNCED_FILE_BYTES,
} from '@factory/common/automations';
import { logWarn, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { automationRunRecordKey } from '@factory/utils/automations';
import { assertNever } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { loadAutomationState } from './automation-state';
import { AutomationFileOverReadBoundError } from './errors';
import {
  lstatIfExists,
  readRegularFileNoFollow,
  sha256Hex,
} from './memory-files';
import { AutomationRunRecordKeySchema } from './schemas';

import type {
  AutomationMemorySyncMode,
  AutomationSkillsSyncMode,
  CollectAutomationSyncContentOptions,
} from './types';
import type { AutomationContentSection } from '@factory/common/automations';
import type {
  AutomationSyncContent,
  AutomationSyncFileEntry,
  AutomationSyncSkillEntry,
} from '@factory/common/backend';

/**
 * Never sync these files, at any depth (by basename). Applies to memory files
 * and skill supporting files alike so host secrets can't be mirrored.
 */
const EXCLUDED_SYNC_FILES = new Set([AUTOMATION_SECRETS_FILE]);

/**
 * One static message for every omitted section; `reason` says which case.
 * `file_cap` is a steady state that persists until the directory shrinks, so
 * it is reported once per automation section per process; `collect_failed`
 * is a transient FS error and is reported on every occurrence. The scaffold
 * path is deliberately not logged, neither as a field nor inside an attached
 * error (it holds the user's home directory and the automation name);
 * `source` names the section instead.
 */
const OMITTED_SECTION_MESSAGE = '[Automation] Section omitted from sync';

/**
 * Inline-content budget for one automation's sync. Charges made while a
 * section is being collected are provisional until the section is complete:
 * a section that ends up omitted is not in the request, so its bytes must
 * not starve the section collected after it.
 */
interface ContentBudget {
  /** Charges `bytes` to the section in progress when they still fit. */
  tryCharge(bytes: number): boolean;
  /** The section in progress is in the request: keep its charges. */
  commitSection(): void;
  /** The section in progress was omitted: release its charges. */
  discardSection(): void;
}

function createContentBudget(limitBytes: number): ContentBudget {
  let committedBytes = 0;
  let pendingBytes = 0;
  return {
    tryCharge(bytes) {
      if (committedBytes + pendingBytes + bytes > limitBytes) {
        return false;
      }
      pendingBytes += bytes;
      return true;
    },
    commitSection() {
      committedBytes += pendingBytes;
      pendingBytes = 0;
    },
    discardSection() {
      pendingBytes = 0;
    },
  };
}

/** Thrown by the walk on the file that crosses a section's cap. */
class SectionTooLargeError extends MetaError {
  constructor(readonly limit: number) {
    super('Automation sync section exceeds the file cap', { limit });
    this.name = 'SectionTooLargeError';
    Object.setPrototypeOf(this, SectionTooLargeError.prototype);
  }
}

/** Per-section file counter; `count` throws on the file that crosses the cap. */
interface SectionFileCounter {
  count(): void;
}

function createSectionFileCounter(limit: number): SectionFileCounter {
  let seen = 0;
  return {
    count() {
      seen += 1;
      if (seen > limit) {
        throw new SectionTooLargeError(limit);
      }
    },
  };
}

function isBinary(buffer: Buffer): boolean {
  return buffer.includes(0);
}

function isMissingFileError(error: unknown): boolean {
  return getErrorCode(error) === 'ENOENT';
}

/** The manifest entry for a file's bytes, already read and under the per-file cap. */
function fileEntryFromBuffer({
  fileId,
  buffer,
  updatedAt,
  budget,
}: {
  fileId: string;
  buffer: Buffer;
  updatedAt: number;
  budget: ContentBudget;
}): AutomationSyncFileEntry {
  const contentSynced =
    !isBinary(buffer) && budget.tryCharge(buffer.byteLength);
  return {
    fileId,
    ...(contentSynced && { content: buffer.toString('utf-8') }),
    contentSynced,
    fingerprint: sha256Hex(buffer),
    sizeBytes: buffer.byteLength,
    updatedAt,
  };
}

/**
 * Read one file into a manifest entry. Returns null only when the file is
 * gone (raced a local deletion; dropping it from the manifest is correct).
 * Any other read failure throws: the file exists but its state is unknown,
 * so the whole section must be omitted this sync instead of converging the
 * mirror to a manifest that silently lost it.
 *
 * The file is stat'ed first and only read when it is under the per-file cap.
 * An oversized file is fingerprinted from its size and mtime instead of its
 * bytes: the fingerprint only has to change when the file does (the backend
 * uses it to skip unchanged docs), and hashing a multi-gigabyte file every
 * sync interval is exactly the load this module must never generate.
 *
 * Text that no longer fits the automation's content budget is reported with
 * `contentSynced: false` but the same byte-hash fingerprint it would carry
 * inlined. The backend pairs the fingerprint with its stored `contentSynced`
 * to decide what to do: it keeps a content-bearing doc for unchanged bytes
 * that arrive withheld, and writes the content once the same bytes arrive
 * inlined again, so a budget squeeze never destroys mirrored content and
 * never leaves it unrestorable either.
 */
async function readFileEntry({
  filePath,
  fileId,
  budget,
}: {
  filePath: string;
  fileId: string;
  budget: ContentBudget;
}): Promise<AutomationSyncFileEntry | null> {
  try {
    const stats = await fs.promises.stat(filePath);
    const updatedAt = Math.round(stats.mtimeMs);
    if (stats.size > MAX_SYNCED_FILE_BYTES) {
      return {
        fileId,
        contentSynced: false,
        fingerprint: sha256Hex(`${stats.size}:${updatedAt}`),
        sizeBytes: stats.size,
        updatedAt,
      };
    }

    return fileEntryFromBuffer({
      fileId,
      buffer: await fs.promises.readFile(filePath),
      updatedAt,
      budget,
    });
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
}

/** Sequential reads keep at most one file's bytes in memory at a time. */
async function readFileEntries({
  rootDir,
  relPaths,
  budget,
}: {
  rootDir: string;
  relPaths: readonly string[];
  budget: ContentBudget;
}): Promise<AutomationSyncFileEntry[]> {
  const entries: AutomationSyncFileEntry[] = [];
  for (const relPath of relPaths) {
    const entry = await readFileEntry({
      filePath: path.join(rootDir, relPath),
      fileId: encodeURIComponent(relPath),
      budget,
    });
    if (entry) {
      entries.push(entry);
    }
  }
  return entries;
}

/**
 * Regular files under `dir`, recursive, as paths relative to `dir`, sorted so
 * the content budget lands on the same files from one sync to the next.
 * Streams each directory with `opendir` and stops on the entry that crosses
 * the section's file cap, so neither a deep tree nor one flat directory with
 * a million entries is ever materialized in memory.
 */
async function listFilesRecursive(
  dir: string,
  counter: SectionFileCounter
): Promise<string[]> {
  const files: string[] = [];
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) {
      break;
    }
    const handle = await fs.promises.opendir(current);
    try {
      for await (const entry of handle) {
        const entryPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          pending.push(entryPath);
        } else if (entry.isFile()) {
          counter.count();
          files.push(path.relative(dir, entryPath));
        }
      }
    } catch (error) {
      // Async iteration closes the handle on normal completion only; on a
      // throw mid-iteration it must be closed here or the fd leaks.
      await handle.close().catch(() => undefined);
      throw error;
    }
  }
  return files.sort();
}

/**
 * Runs one section's collection and settles its budget charges: a complete
 * manifest commits them, an omitted section (`undefined`) discards them.
 * Any failure means the section's on-disk state is unknown, so it is
 * omitted rather than reported in part.
 */
async function collectSection<T>({
  automationPath,
  source,
  budget,
  collect,
}: {
  automationPath: string;
  /** The mirrored section; the only location detail the logs carry. */
  source: AutomationContentSection;
  budget: ContentBudget;
  collect: () => Promise<T>;
}): Promise<T | undefined> {
  try {
    const manifest = await collect();
    budget.commitSection();
    return manifest;
  } catch (error) {
    budget.discardSection();
    if (error instanceof SectionTooLargeError) {
      // The key only dedupes in memory; it is never emitted.
      logWarnOnce(
        `automation-sync-file-cap:${automationPath}:${source}`,
        OMITTED_SECTION_MESSAGE,
        { source, reason: 'file_cap', limit: error.limit }
      );
    } else {
      // A Node FS error embeds the offending path in its message, so the
      // error is summarized rather than attached whole.
      const code = getErrorCode(error);
      logWarn(OMITTED_SECTION_MESSAGE, {
        source,
        reason: 'collect_failed',
        errorName: error instanceof Error ? error.name : typeof error,
        ...(code !== undefined && { code }),
      });
    }
    return undefined;
  }
}

/**
 * Complete skills manifest, `[]` when the skills dir does not exist, or
 * undefined when its state cannot be determined (omit the section so the
 * mirror is left untouched).
 */
async function collectSkills(
  automationPath: string,
  budget: ContentBudget
): Promise<AutomationSyncSkillEntry[] | undefined> {
  const skillsDir = path.join(automationPath, AUTOMATION_SKILLS_DIR);
  return collectSection({
    automationPath,
    source: AUTOMATION_SKILLS_DIR,
    budget,
    collect: async () => {
      let skillDirs: fs.Dirent[];
      try {
        skillDirs = (
          await fs.promises.readdir(skillsDir, { withFileTypes: true })
        )
          .filter((entry) => entry.isDirectory())
          .sort((left, right) => left.name.localeCompare(right.name));
      } catch (error) {
        if (isMissingFileError(error)) {
          return [];
        }
        throw error;
      }

      const counter = createSectionFileCounter(
        MAX_SYNCED_AUTOMATION_SKILL_FILES
      );
      const skills: AutomationSyncSkillEntry[] = [];
      for (const dir of skillDirs) {
        const skillDir = path.join(skillsDir, dir.name);
        const skillEntry = await readFileEntry({
          filePath: path.join(skillDir, AUTOMATION_SKILL_FILE),
          fileId: AUTOMATION_SKILL_FILE,
          budget,
        });
        if (!skillEntry) {
          continue;
        }

        const relPaths = (await listFilesRecursive(skillDir, counter)).filter(
          (relPath) =>
            relPath !== AUTOMATION_SKILL_FILE &&
            !EXCLUDED_SYNC_FILES.has(path.basename(relPath))
        );
        const supportingFiles = await readFileEntries({
          rootDir: skillDir,
          relPaths,
          budget,
        });

        skills.push({
          name: dir.name,
          ...(skillEntry.content !== undefined && {
            content: skillEntry.content,
          }),
          contentSynced: skillEntry.contentSynced,
          fingerprint: skillEntry.fingerprint,
          sizeBytes: skillEntry.sizeBytes,
          updatedAt: skillEntry.updatedAt,
          supportingFiles,
        });
      }
      return skills;
    },
  });
}

/**
 * Complete memory-files manifest, `[]` when the memory dir does not exist,
 * or undefined when its state cannot be determined (omit the section so the
 * mirror is left untouched).
 */
async function collectMemoryFiles(
  automationPath: string,
  budget: ContentBudget
): Promise<AutomationSyncFileEntry[] | undefined> {
  const memoryDir = path.join(automationPath, AUTOMATION_MEMORY_DIR);
  return collectSection({
    automationPath,
    source: AUTOMATION_MEMORY_DIR,
    budget,
    collect: async () => {
      let relPaths: string[];
      try {
        relPaths = await listFilesRecursive(
          memoryDir,
          createSectionFileCounter(MAX_SYNCED_AUTOMATION_MEMORY_FILES)
        );
      } catch (error) {
        // Only a missing memory dir itself means "no memory files". A
        // subdirectory that vanished mid-walk also surfaces as ENOENT, but
        // that is an unknown state and must omit the section, not report it
        // empty.
        if (isMissingFileError(error) && !fs.existsSync(memoryDir)) {
          return [];
        }
        throw error;
      }
      return readFileEntries({
        rootDir: memoryDir,
        relPaths: relPaths.filter(
          (relPath) => !EXCLUDED_SYNC_FILES.has(path.basename(relPath))
        ),
        budget,
      });
    },
  });
}

/**
 * The records of a `runs.json` text that belong to the run `key` names, or
 * undefined when the text is not the daemon's record list. The rest of the
 * file is the history the run restored at start, which the mirror already
 * holds in a possibly newer form; uploading it back would present it as
 * news (`otherRuns`). Records of another shape are dropped, not the file,
 * and counted apart (`malformed`): a key is all that is read here, and a
 * malformed record of the current run would otherwise vanish into an
 * apparently successful empty upload.
 */
function selectRunRecords(
  text: string,
  key: string | undefined
): { records: unknown[]; malformed: number; otherRuns: number } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!Array.isArray(parsed)) return undefined;
  const records: unknown[] = [];
  let malformed = 0;
  let otherRuns = 0;
  for (const entry of parsed) {
    // Each entry on its own, as the read path reads them: one of another
    // shape is counted, not the file. The entry travels as written.
    const keyed = AutomationRunRecordKeySchema.safeParse(entry);
    if (!keyed.success) malformed += 1;
    else if (automationRunRecordKey(keyed.data) !== key) otherRuns += 1;
    else records.push(entry);
  }
  return { records, malformed, otherRuns };
}

/**
 * The daemon-owned memory files only (`state.json`, `runs.json`): each is
 * listed when it exists on disk as a regular file and could be read, and
 * one that could not be (a symlink or other non-regular file, a read past
 * its bound, a `runs.json` that is not a record list) is logged and left
 * out while the other is still uploaded, so the list may be shorter than
 * the files on disk, or empty. Undefined only when the section as a whole
 * fails (`collectSection`). No directory walk: the paths are fixed, and a
 * file the daemon has not written yet is simply absent. Each path is read
 * the way the memory store reads a file (`readRegularFileNoFollow`): opened
 * without following a symlink and read through a descriptor checked to be a
 * regular file, so a `runs.json` swapped for a symlink to `secrets.json`
 * between a check and the read cannot send the secrets under the allowed
 * file id. `runs.json` is reduced to the records keyed by `runRecordKey`
 * (`selectRunRecords`). Not a manifest, so an empty result tells the
 * backend nothing to prune.
 */
async function collectDaemonOwnedMemoryFiles(
  automationPath: string,
  budget: ContentBudget,
  runRecordKey: string | undefined
): Promise<AutomationSyncFileEntry[] | undefined> {
  const memoryDir = path.join(automationPath, AUTOMATION_MEMORY_DIR);
  return collectSection({
    automationPath,
    source: AUTOMATION_MEMORY_DIR,
    budget,
    collect: async () => {
      const entries: AutomationSyncFileEntry[] = [];
      for (const relPath of AUTOMATION_DAEMON_OWNED_MEMORY_FILES) {
        const filePath = path.join(memoryDir, relPath);
        const fileId = encodeURIComponent(relPath);
        // The upload of `runs.json` is the current run's records, not the
        // file, so the per-file cap applies to that selection: the restored
        // history can sit just under the cap and the run's own terminal
        // record push the whole file over it, and skipping the file there
        // would lose the outcome with the temporary Computer.
        // The read bound is the one the daemon writes the file under
        // (`writeRunOutcomeRecords`), so any history it kept is read.
        const readLimit =
          relPath === AUTOMATION_RUN_RECORDS_FILE
            ? MAX_AUTOMATION_MEMORY_FILE_READ_BYTES
            : MAX_SYNCED_FILE_BYTES;
        const stats = lstatIfExists(filePath);
        if (stats === undefined) continue;
        let buffer: Buffer | undefined;
        try {
          // Bounded as it is read: the size just checked does not hold a
          // file a run script is still appending to.
          buffer = readRegularFileNoFollow(filePath, readLimit);
        } catch (error) {
          if (error instanceof AutomationFileOverReadBoundError) {
            logWarn(
              '[Automation] Daemon-owned memory file exceeds the per-file cap; not uploaded',
              { path: relPath, limit: readLimit }
            );
          } else {
            // A symlink, FIFO or device at the path, or an unreadable file.
            logWarn(
              '[Automation] Daemon-owned memory file could not be read; not uploaded',
              { path: relPath, errnoCode: getErrorCode(error) }
            );
          }
          continue;
        }
        if (buffer === undefined) continue;
        const updatedAt = Math.round(stats.mtimeMs);
        if (relPath === AUTOMATION_RUN_RECORDS_FILE) {
          const selected = isBinary(buffer)
            ? undefined
            : selectRunRecords(buffer.toString('utf-8'), runRecordKey);
          if (selected === undefined) {
            logWarn(
              '[Automation] Daemon-owned run records are not a record list; not uploaded',
              { path: relPath }
            );
            continue;
          }
          if (selected.malformed > 0) {
            // Apart from the records of other runs, which are left out by
            // design; a malformed record of this run must not vanish into
            // an apparently successful empty upload.
            logWarn(
              '[Automation] Daemon-owned run records skipped as malformed',
              {
                path: relPath,
                skippedCount: selected.malformed,
                count: selected.records.length,
                totalCount: selected.records.length + selected.otherRuns,
              }
            );
          }
          buffer = Buffer.from(
            JSON.stringify(selected.records, null, 2),
            'utf-8'
          );
          if (buffer.byteLength > MAX_SYNCED_FILE_BYTES) {
            logWarn(
              '[Automation] Daemon-owned run records exceed the per-file cap; not uploaded',
              { path: relPath, limit: MAX_SYNCED_FILE_BYTES }
            );
            continue;
          }
        }
        entries.push(
          fileEntryFromBuffer({ fileId, buffer, updatedAt, budget })
        );
      }
      return entries;
    },
  });
}

/** The memory section in the form `mode` asks for; undefined when it is omitted. */
async function collectMemorySection(
  automationPath: string,
  budget: ContentBudget,
  mode: AutomationMemorySyncMode
): Promise<
  | Pick<AutomationSyncContent, 'memoryFiles' | 'daemonOwnedMemoryFiles'>
  | undefined
> {
  switch (mode.kind) {
    case 'manifest': {
      const memoryFiles = await collectMemoryFiles(automationPath, budget);
      return memoryFiles === undefined ? undefined : { memoryFiles };
    }
    case 'daemon_owned': {
      const daemonOwnedMemoryFiles = await collectDaemonOwnedMemoryFiles(
        automationPath,
        budget,
        mode.runRecordKey
      );
      return daemonOwnedMemoryFiles === undefined
        ? undefined
        : { daemonOwnedMemoryFiles };
    }
    case 'omit':
      return undefined;
    default:
      return assertNever(mode);
  }
}

/** The skills section in the form `mode` asks for; undefined when it is omitted. */
async function collectSkillsSection(
  automationPath: string,
  budget: ContentBudget,
  mode: AutomationSkillsSyncMode
): Promise<
  Pick<AutomationSyncContent, 'skills' | 'skillsUploadMode'> | undefined
> {
  switch (mode.kind) {
    case 'manifest': {
      const skills = await collectSkills(automationPath, budget);
      return skills === undefined ? undefined : { skills };
    }
    case 'cloud_owned':
      return { skillsUploadMode: 'cloud_owned' };
    case 'omit':
      return undefined;
    default:
      return assertNever(mode);
  }
}

/**
 * How an automation's memory and skills sections are uploaded. An
 * automation hosted on an execution-template Computer uploads only the
 * memory files the daemon writes (`daemonOwnedMemoryFiles`): every other
 * memory write of its run already went through the backend, and a
 * whole-folder upload from the temporary disk would undo cloud edits. Its
 * `runs.json` is reduced to the current run's own records, the ones keyed
 * by the session `registerAutomationRun` stamped as `lastRunSessionId`;
 * the rest is restored history. Likewise it uploads no skills at all
 * (`skillsUploadMode: 'cloud_owned'`): the run's skill changes went through
 * the backend too, and a manifest from the temporary disk would replace the
 * cloud copy's edits made during the run.
 *
 * The marker is `hostedOnExecutionTemplate` in state.json, written by the
 * RUN_AUTOMATION dispatch from the backend's explicit word and from nothing
 * else, so the backend's decision is the only source here: this daemon's
 * own copy of the file-tools flag is not consulted, since it can disagree
 * with the run worker's. A setup session on the same kind of Computer
 * scaffolds an automation that has no such marker yet, so it keeps
 * uploading the whole folder: that upload is what creates the mirror the
 * first run restores from. An unreadable state.json tells neither story,
 * and the manifest fallback would prune the cloud edits of a
 * template-hosted run, so both sections are omitted instead.
 */
export function resolveSyncModes(
  automationPath: string
): Required<Pick<CollectAutomationSyncContentOptions, 'memory' | 'skills'>> {
  const loaded = loadAutomationState(automationPath);
  switch (loaded.kind) {
    case 'missing':
      return { memory: { kind: 'manifest' }, skills: { kind: 'manifest' } };
    case 'unreadable':
      return { memory: { kind: 'omit' }, skills: { kind: 'omit' } };
    case 'state': {
      const { hostedOnExecutionTemplate, lastRunSessionId } = loaded.state;
      if (hostedOnExecutionTemplate !== true) {
        return { memory: { kind: 'manifest' }, skills: { kind: 'manifest' } };
      }
      return {
        memory: { kind: 'daemon_owned', runRecordKey: lastRunSessionId },
        skills: { kind: 'cloud_owned' },
      };
    }
    default:
      return assertNever(loaded);
  }
}

/**
 * Collect the automation's syncable content manifests. Empty arrays are
 * meaningful (they converge the mirror to "nothing on disk"), so they are
 * always sent; a section is omitted only when its on-disk state could not be
 * determined. Returns undefined when neither section is determinable.
 *
 * Sections are collected in a fixed order over sorted paths, sharing one
 * content budget, so which files carry inline content is stable across
 * syncs. Memory goes first: it is the run state the prompt tells agents to
 * rely on and exists only in the mirror, while skills are static and
 * recoverable elsewhere, so a large skill corpus must not starve it.
 *
 * `options.memory` picks the memory section's form (`AutomationMemorySyncMode`):
 * the complete manifest, the daemon-owned files alone as
 * `daemonOwnedMemoryFiles`, or no memory section at all. `options.skills`
 * picks the skills section's (`AutomationSkillsSyncMode`): the complete
 * manifest, the `cloud_owned` mark alone, or no skills section at all.
 */
export async function collectAutomationSyncContent(
  automationPath: string,
  options: CollectAutomationSyncContentOptions = {}
): Promise<AutomationSyncContent | undefined> {
  const budget = createContentBudget(MAX_SYNCED_CONTENT_BYTES_PER_AUTOMATION);
  const memory = await collectMemorySection(
    automationPath,
    budget,
    options.memory ?? { kind: 'manifest' }
  );
  const skills = await collectSkillsSection(
    automationPath,
    budget,
    options.skills ?? { kind: 'manifest' }
  );
  if (skills === undefined && memory === undefined) {
    return undefined;
  }
  return { ...skills, ...memory };
}
