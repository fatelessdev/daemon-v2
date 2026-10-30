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
 * than reported as empty, so a transient error never wipes the mirror.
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
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SECRETS_FILE,
  AUTOMATION_SKILLS_DIR,
  MAX_SYNCED_AUTOMATION_MEMORY_FILES,
  MAX_SYNCED_AUTOMATION_SKILL_FILES,
  MAX_SYNCED_CONTENT_BYTES_PER_AUTOMATION,
  MAX_SYNCED_FILE_BYTES,
} from '@factory/common/automations';
import { logWarn, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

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

const SKILL_FILE = 'SKILL.md';

/** The two mirrored sections; the only location detail the logs carry. */
type SyncSection = typeof AUTOMATION_MEMORY_DIR | typeof AUTOMATION_SKILLS_DIR;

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

/** The errno code (`ENOENT`, `EACCES`, ...) of a Node FS error, if any. */
function getErrorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function isMissingFileError(error: unknown): boolean {
  return getErrorCode(error) === 'ENOENT';
}

function sha256(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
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
        fingerprint: sha256(`${stats.size}:${updatedAt}`),
        sizeBytes: stats.size,
        updatedAt,
      };
    }

    const buffer = await fs.promises.readFile(filePath);
    const contentSynced =
      !isBinary(buffer) && budget.tryCharge(buffer.byteLength);
    return {
      fileId,
      ...(contentSynced && { content: buffer.toString('utf-8') }),
      contentSynced,
      fingerprint: sha256(buffer),
      sizeBytes: buffer.byteLength,
      updatedAt,
    };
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
  source: SyncSection;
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
          filePath: path.join(skillDir, SKILL_FILE),
          fileId: SKILL_FILE,
          budget,
        });
        if (!skillEntry) {
          continue;
        }

        const relPaths = (await listFilesRecursive(skillDir, counter)).filter(
          (relPath) =>
            relPath !== SKILL_FILE &&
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
 */
export async function collectAutomationSyncContent(
  automationPath: string
): Promise<AutomationSyncContent | undefined> {
  const budget = createContentBudget(MAX_SYNCED_CONTENT_BYTES_PER_AUTOMATION);
  const memoryFiles = await collectMemoryFiles(automationPath, budget);
  const skills = await collectSkills(automationPath, budget);
  if (skills === undefined && memoryFiles === undefined) {
    return undefined;
  }
  return {
    ...(skills !== undefined && { skills }),
    ...(memoryFiles !== undefined && { memoryFiles }),
  };
}
