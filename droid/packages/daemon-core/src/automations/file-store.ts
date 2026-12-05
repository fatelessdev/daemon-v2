/**
 * Disk store for an automation's mirrored content sections, `memory/` and
 * `skills/`: the one path every local writer (the daemon, a run's session
 * process, a user's Droid session, a CLI command) takes to change a file
 * under either, or to create, move, or delete a skill directory whole. Each
 * operation is applied under a per-automation file lock that covers read,
 * apply, and write, so the engine always applies against what is on disk
 * and no retry loop is needed.
 *
 * The rules live in `applyAutomationFileEdit` (`@factory/utils/automations`),
 * with what differs between the sections in its section policies; this
 * module adds the filesystem: path safety (no symlinked directory under a
 * section is followed), atomic writes that keep a file's mode, the lock, a
 * directory operation that lands only while the directory's text files
 * still have the digest the caller read (`automationDirectoryDigest`), and
 * the sync-limit warnings measured after a write the way the sync measures
 * them. The path and atomic-write primitives live in `./memory-files.ts`,
 * shared with the daemon's own `state.json` / `runs.json` writers.
 */

import * as fs from 'fs';
import * as path from 'path';

import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SECRETS_FILE,
  AUTOMATION_SKILLS_DIR,
  MAX_AUTOMATION_MEMORY_FILE_READ_BYTES,
  MAX_SYNCED_FILE_BYTES,
  ATOMIC_TEMP_FILE_PATTERN,
} from '@factory/common/automations';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  type HeldFileLock,
  withFileLockSyncSection,
} from '@factory/runtime/file-lock';
import {
  applyAutomationFileEdit,
  automationDirectoryDigest,
  automationSectionPolicy,
  classifyAutomationFilePath,
  classifyAutomationMemoryPath,
  collectAutomationSectionLimitWarnings,
  decideAutomationDirectoryCreate,
  decideAutomationDirectoryDelete,
  decideAutomationDirectoryMove,
  findAutomationMemoryPathCollision,
  protectedNameKey,
  sumAutomationMemoryInlineBytes,
  textSha256,
  validateAutomationSkillFile,
} from '@factory/utils/automations';
import { assertNever } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { readAutomationStateId } from './automation-state';
import {
  AutomationBinaryFileError,
  AutomationFilePathError,
  AutomationFileTooLargeError,
  AutomationIdentityMismatchError,
} from './errors';
import {
  checkRegularDirectoryChain,
  compareStrings,
  deleteContainedFile,
  ensureRegularDirectoryChain,
  findOnDiskParentAlias,
  getAutomationMemoryLockPath,
  lstatIfExists,
  onDiskSegmentsUnder,
  readContainedFile,
  sameNameIgnoringCase,
  sniffBinaryFile,
  statIfExists,
  walkRegularFiles,
  withAutomationEditLock,
  writeTextFileAtomic,
} from './memory-files';

import type {
  AutomationFileOperationRequest,
  AutomationFileOperationResult,
  AutomationFilePathRefusal,
  AutomationFileRead,
  AutomationMemoryFile,
  AutomationMemoryFileVersion,
  AutomationMemoryReadableAccess,
  AutomationSkillEntry,
  AutomationSkillFile,
  MemoryFileContent,
  SyncFileTally,
} from './types';
import type { AutomationContentSection } from '@factory/common/automations';
import type {
  AutomationDirectoryConflict,
  AutomationDirectoryDefinition,
  AutomationFileStamp,
  AutomationMemoryEdit,
  AutomationMemoryLimitWarning,
} from '@factory/utils/automations';

// =============================================================================
// Paths
// =============================================================================

function getSectionDir(
  automationPath: string,
  section: AutomationContentSection
): string {
  return path.join(automationPath, section);
}

/** @param relativePath - Posix path relative to the section directory */
function getFilePath(
  automationPath: string,
  section: AutomationContentSection,
  relativePath: string
): string {
  return path.join(
    getSectionDir(automationPath, section),
    ...relativePath.split('/')
  );
}

/** The automation-relative spelling of a section-relative path, the one every result reports. */
function describePath(
  section: AutomationContentSection,
  relativePath: string
): string {
  return `${section}/${relativePath}`;
}

/** A file of a section as the store operates on it. */
interface FileTarget {
  section: AutomationContentSection;
  /** Posix path relative to the section directory. */
  path: string;
  /**
   * The defined directory the file sits in (`triage` for
   * `skills/triage/scripts/run.sh`); absent for a file of a section with no
   * defined directories (`memory/`).
   */
  directory?: string;
}

/** A defined directory of a section (`skills/<name>`) as the store operates on it. */
interface DirectoryTarget {
  section: AutomationContentSection;
  name: string;
  definition: AutomationDirectoryDefinition;
}

/**
 * Whether `filePath` and `otherPath` name the same file or directory: on a
 * case-insensitive filesystem, two spellings of one name do.
 */
function isSameFile(filePath: string, otherPath: string): boolean {
  const a = statIfExists(filePath);
  const b = statIfExists(otherPath);
  return (
    a !== undefined && b !== undefined && a.ino === b.ino && a.dev === b.dev
  );
}

/**
 * Classify a caller's path, throwing for anything other than a readable
 * file; with `forEdit`, also for the daemon-owned files. A skill directory
 * is not a file: it is created, moved, and deleted whole.
 */
function resolveFile(
  input: string,
  forEdit: boolean
): { target: FileTarget; access: AutomationMemoryReadableAccess } {
  const classified = classifyAutomationFilePath(input);
  switch (classified.access) {
    case 'invalid':
    case 'hidden':
      throw new AutomationFilePathError(input, classified.access);
    case 'read_only':
      if (forEdit) throw new AutomationFilePathError(input, 'read_only');
      return {
        target: { section: classified.section, path: classified.path },
        access: 'read_only',
      };
    case 'editable':
      break;
    default:
      return assertNever(classified);
  }
  const { section, path: relativePath } = classified;
  if (classified.kind === 'directory') {
    throw new AutomationFilePathError(
      input,
      'invalid',
      `${input} is a skill directory, not a file: address a file inside it, or create, move, or delete the directory.`
    );
  }
  const slash = relativePath.indexOf('/');
  const directory =
    automationSectionPolicy(section).directoryDefinition === null ||
    slash === -1
      ? {}
      : { directory: relativePath.slice(0, slash) };
  return {
    target: { section, path: relativePath, ...directory },
    access: 'editable',
  };
}

/** Classify a caller's path as a defined directory (`skills/<name>`), throwing for anything else. */
function resolveDirectory(input: string): DirectoryTarget {
  const classified = classifyAutomationFilePath(input);
  if (classified.access !== 'editable' || classified.kind !== 'directory') {
    throw new AutomationFilePathError(
      input,
      'invalid',
      `${input} is not a skill directory: a create, move, or delete of a directory names ${AUTOMATION_SKILLS_DIR}/<name>.`
    );
  }
  const definition = automationSectionPolicy(
    classified.section
  ).directoryDefinition;
  if (definition === null) {
    throw new AutomationFilePathError(input, 'invalid');
  }
  return { section: classified.section, name: classified.path, definition };
}

/** The name a writer picks for a new or moved directory, which the loader must accept. */
function resolveNewDirectoryName(
  target: DirectoryTarget,
  input: string
): DirectoryTarget {
  const classified = classifyAutomationFilePath(input);
  if (
    classified.access !== 'editable' ||
    classified.kind !== 'directory' ||
    classified.section !== target.section ||
    !target.definition.isValidName(classified.path)
  ) {
    throw new AutomationFilePathError(input, 'invalid_name');
  }
  return { ...target, name: classified.path };
}

/**
 * Refuse `relativePath` (within directory `directory` of `section`) when a
 * file among `keys` would have to be a directory for it, or it one for
 * them. Compared lowercased (`key`), as duplicates are: on a
 * case-insensitive filesystem `A` and `a/b.md` cannot both be written
 * either.
 */
function assertNoPathCollision(
  reported: string,
  key: string,
  keys: Iterable<string>
): void {
  if (findAutomationMemoryPathCollision(key, keys) !== undefined) {
    throw new AutomationFilePathError(reported, 'invalid');
  }
}

/**
 * Refuse a new file (`relativePath` is not among `existing`) whose
 * lowercased key an existing file already has: `docs/readme.md` next to
 * `docs/README.md` are two files here and one on a case-insensitive
 * filesystem the mirror is restored to, where one would silently replace
 * the other.
 */
function assertNoPathAlias(
  reported: string,
  relativePath: string,
  key: string,
  existing: ReadonlyMap<string, string>
): void {
  if (existing.has(relativePath)) return;
  for (const existingKey of existing.values()) {
    if (existingKey === key) {
      throw new AutomationFilePathError(reported, 'duplicate_path');
    }
  }
}

/**
 * The files of a new directory, each classified and distinct (lowercased,
 * since a case-insensitive filesystem would hold only one of two
 * spellings), and no two where one would have to be a directory holding
 * the other (`a.md` and `a.md/b.md`): a disk cannot hold both, and a
 * refused create must leave no partial directory. Paths are relative to
 * the new directory.
 */
function resolveNewDirectoryFiles(
  target: DirectoryTarget,
  files: ReadonlyArray<{ path: string; content: string }>
): Array<{ path: string; content: string }> {
  const seenFolded = new Set<string>();
  return files.map((file) => {
    const reported = describePath(
      target.section,
      `${target.name}/${file.path}`
    );
    const resolved = resolveFile(reported, true).target;
    const relativePath = resolved.path.slice(target.name.length + 1);
    const key = relativePath.toLowerCase();
    if (seenFolded.has(key)) {
      throw new AutomationFilePathError(reported, 'duplicate_path');
    }
    assertNoPathCollision(reported, key, seenFolded);
    seenFolded.add(key);
    return { path: relativePath, content: file.content };
  });
}

/**
 * Whether `<section>/<name>/` exists as a regular directory. A symlink or a
 * file in its place is refused rather than treated as the directory, as
 * every read and write under a section refuses to go through one.
 */
function directoryExists(
  automationPath: string,
  section: AutomationContentSection,
  name: string
): boolean {
  return checkRegularDirectoryChain(
    getSectionDir(automationPath, section),
    getFilePath(automationPath, section, name),
    false
  );
}

/**
 * The entry under the section directory that is `name` under another
 * spelling (case or Unicode form), or `undefined`. Spellings are compared
 * by `protectedNameKey`: folded as a case-insensitive volume folds (so
 * `ſkill` and `skill`, which NTFS's upcase table equates, compare equal
 * where a lowercase alone keeps them apart), without the trailing periods
 * and spaces Windows drops; a skill name is lowercase ASCII, so its own key
 * is itself. The engine never writes such a pair, but a directory written
 * past the tools can be one, and two directories one spelling apart merge
 * into one when the cloud copy is restored to a case-insensitive Computer;
 * so a create or move into the pair is refused as `directory_exists`.
 * `exceptDir` is the directory a move moves away from, which may itself be
 * another spelling of the new name (`TRIAGE` to `triage`) and is not the
 * pair it looks for. It is told apart by filesystem identity, not by
 * spelling: a case-insensitive volume lists it under the one spelling it
 * stores (`Triage`), which need be neither the name the caller addressed it
 * by nor the new one, while on a case-sensitive disk a directory of another
 * spelling is a distinct one, and still the pair.
 */
function aliasedDirectoryName(
  automationPath: string,
  section: AutomationContentSection,
  name: string,
  exceptDir?: string
): string | undefined {
  const key = protectedNameKey(name);
  const sectionDir = getSectionDir(automationPath, section);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sectionDir, { withFileTypes: true });
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  return entries.find(
    (entry) =>
      entry.name !== name &&
      protectedNameKey(entry.name) === key &&
      (exceptDir === undefined ||
        !isSameFile(path.join(sectionDir, entry.name), exceptDir))
  )?.name;
}

/** The `directory_exists` conflict of the operation on `reported` for the directory `target` (created or moved to). */
function directoryExistsConflict(
  reported: string,
  target: string,
  alias?: string
): AutomationFileOperationResult {
  return {
    kind: 'conflict',
    path: reported,
    reason: 'directory_exists',
    detail:
      alias === undefined
        ? `${target}/ already exists.`
        : `${alias}/ already exists, which is ${target} under another spelling.`,
  };
}

/** A conflict the shared directory decisions report, about a section-relative path, as this store reports it: automation-relative. */
function reportConflict(
  section: AutomationContentSection,
  conflict: AutomationDirectoryConflict
): AutomationFileOperationResult {
  return { ...conflict, path: describePath(section, conflict.path) };
}
// =============================================================================
// On-disk names
// =============================================================================

/**
 * Classify an existing file, or a defined directory, under the name the
 * filesystem itself gives it, and refuse the operation when that name is
 * not an allowed one or when the caller addressed it under another name.
 * On an NTFS volume with 8.3 names enabled, `secrets.json` is also
 * reachable as `SECRET~1.JSO`, `configuration.json` as `CONFIG~1.JSO`, and
 * a dot-named skill directory under a short name of its own: the
 * classifier reads those as editable names and the regular-file checks see
 * a regular file or directory, so a protected file could be read or
 * edited, and a JSON file corrupted past the JSON rule, under a name the
 * edit rules never see. The on-disk long name is resolved
 * (`fs.realpathSync.native` expands NTFS short names) relative to the
 * on-disk section directory and classified again: a hidden or
 * unaddressable name is refused for every operation, a daemon-owned name
 * for an edit, and a name that is not the `kind` addressed (a directory
 * for a file) as invalid. A file or directory addressed under any other
 * spelling than its on-disk name (ignoring case, which the volume ignores)
 * is then refused as an alias, so the edit rules and the directory digest
 * always run on the real name. A name that falls outside the section is
 * refused as not a regular file, since only a link the directory checks
 * did not see could put it there. Returns the on-disk access of an allowed
 * operation.
 *
 * Case-insensitive volumes need no such step: the classifier already
 * matches protected names and the JSON extension case-insensitively.
 *
 * @param relativePath - The file's section-relative path, or the directory
 *   name for `kind: 'directory'`
 */
export function checkOnDiskPathAccess(
  automationPath: string,
  section: AutomationContentSection,
  relativePath: string,
  kind: 'file' | 'directory',
  forEdit: boolean
): AutomationMemoryReadableAccess {
  const sectionDir = getSectionDir(automationPath, section);
  const targetPath = getFilePath(automationPath, section, relativePath);
  const addressed = describePath(section, relativePath);
  const segments = onDiskSegmentsUnder(sectionDir, targetPath);
  if (segments === undefined) {
    throw new MetaError('Automation file is not a regular file', {
      path: targetPath,
    });
  }
  const onDiskPath = describePath(section, segments.join('/'));
  const classified = classifyAutomationFilePath(onDiskPath);
  const refuse = (
    access: AutomationFilePathRefusal,
    message?: string
  ): never => {
    throw new AutomationFilePathError(addressed, access, message);
  };
  switch (classified.access) {
    case 'hidden':
    case 'invalid':
      return refuse(classified.access);
    case 'read_only':
      // Worded for the daemon-owned file itself: the message is chosen by
      // that file's name, which an alias of it (`RUNS~1.JSO`) does not spell.
      if (forEdit) {
        return refuse(
          'read_only',
          new AutomationFilePathError(onDiskPath, 'read_only').message
        );
      }
      break;
    case 'editable':
      if (classified.kind !== kind) return refuse('invalid');
      break;
    default:
      return assertNever(classified);
  }
  if (!sameNameIgnoringCase(addressed, onDiskPath)) {
    return refuse(
      'invalid',
      `${addressed} is a short-name alias of ${onDiskPath}; address the ${kind} by its full name.`
    );
  }
  return classified.access;
}

/** {@link checkOnDiskPathAccess} where an alias can exist (Windows); nowhere else can one reach a protected name. */
function assertOnDiskPathAccess(
  automationPath: string,
  section: AutomationContentSection,
  relativePath: string,
  kind: 'file' | 'directory'
): void {
  if (process.platform === 'win32') {
    checkOnDiskPathAccess(automationPath, section, relativePath, kind, true);
  }
}

/**
 * Refuse to create a file under a directory addressed by a name that is
 * not its own. {@link checkOnDiskPathAccess} resolves the whole path of an
 * existing file, so an alias among its parents is refused with the leaf; a
 * file that does not exist yet has no leaf to resolve, and a create through
 * `LONGDI~1/new.md` would land in `long directory/` and come back under a
 * path every later read or edit of it refuses as an alias. So the deepest
 * existing ancestor is resolved to its on-disk long name and compared with
 * the addressed spelling segment by segment (ignoring case, which the
 * volume ignores). The levels below it are created by the write under the
 * addressed spelling, which is then their on-disk name.
 *
 * @param relativePath - Posix path relative to the section directory
 */
export function checkOnDiskParentAccess(
  automationPath: string,
  section: AutomationContentSection,
  relativePath: string
): void {
  const alias = findOnDiskParentAlias(
    getSectionDir(automationPath, section),
    relativePath
  );
  if (alias !== undefined) {
    throw new AutomationFilePathError(
      describePath(section, relativePath),
      'invalid',
      `${describePath(section, alias.addressed)} is a short-name alias of ${describePath(section, alias.onDisk)}; address the directory by its full name.`
    );
  }
}

// =============================================================================
// Reads
// =============================================================================

/**
 * The content of the file at `target`, or `undefined` when there is no
 * file; see {@link readContainedFile} for what is refused. A file larger
 * than the edit engine's read bound is refused from its size alone
 * ({@link AutomationFileTooLargeError}), before any of it is read, and
 * again should it grow past that bound while it is read: the engine
 * refuses to produce such a file, and a file a run dropped under a section
 * is not loaded whole under the edit lock for a result that is bounded
 * anyway. On Windows, an existing file is also checked under its on-disk
 * long name ({@link checkOnDiskPathAccess}), so every read of a file about
 * to be served or edited takes both.
 *
 * @param forEdit - Whether the content is read to be edited, which the
 *   daemon-owned files refuse
 */
function readFile(
  automationPath: string,
  target: FileTarget,
  forEdit: boolean
): MemoryFileContent | undefined {
  const { section, path: relativePath } = target;
  const filePath = getFilePath(automationPath, section, relativePath);
  let access: AutomationMemoryReadableAccess | undefined;
  const content = readContainedFile(
    getSectionDir(automationPath, section),
    filePath,
    (stat) => {
      if (stat.size > MAX_AUTOMATION_MEMORY_FILE_READ_BYTES) {
        throw new AutomationFileTooLargeError(
          describePath(section, relativePath),
          stat.size
        );
      }
      if (process.platform === 'win32') {
        access = checkOnDiskPathAccess(
          automationPath,
          section,
          relativePath,
          'file',
          forEdit
        );
      }
    }
  );
  if (content?.kind === 'too_large') {
    // Grown past the bound since the size check, by a writer outside the
    // edit lock; its size now is the one reported.
    throw new AutomationFileTooLargeError(
      describePath(section, relativePath),
      fs.statSync(filePath).size
    );
  }
  return content?.kind === 'text' && access !== undefined
    ? { ...content, access }
    : content;
}

/**
 * Every regular file under `memory/`, recursively, as sorted posix paths
 * relative to `memory/`. `secrets.json` is never listed (at any depth, like
 * the sync); symlinks, the atomic writer's temp files, and files the path
 * classifier cannot address are skipped, as is an entry that vanishes
 * mid-walk (another writer's temp file being renamed into place). Empty when
 * `memory/` does not exist.
 */
export function listAutomationMemoryFiles(
  automationPath: string
): AutomationMemoryFile[] {
  const files: AutomationMemoryFile[] = [];
  const memoryDir = getSectionDir(automationPath, AUTOMATION_MEMORY_DIR);
  walkRegularFiles(memoryDir, memoryDir, ({ relativePath, name, filePath }) => {
    if (ATOMIC_TEMP_FILE_PATTERN.test(name)) return true;
    // Classified in the automation-relative spelling, the one form the
    // classifier reads unambiguously; its result is this file's path
    // relative to `memory/`, or invalid for a file it could not address.
    const classified = classifyAutomationMemoryPath(
      describePath(AUTOMATION_MEMORY_DIR, relativePath)
    );
    if (classified.access === 'hidden' || classified.access === 'invalid') {
      return true;
    }
    const stat = statIfExists(filePath);
    if (stat !== undefined) {
      files.push({
        path: classified.path,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        access: classified.access,
      });
    }
    return true;
  });
  return files.sort((a, b) => compareStrings(a.path, b.path));
}

/**
 * The files of one defined directory the store can address, as sorted
 * directory-relative paths. Symlinks and the atomic writer's temp files are
 * skipped, and so is a file the classifier would address under another
 * spelling, unless it is the defining file under another case on a
 * case-insensitive filesystem (`skill.md`, which the loader reads there as
 * `SKILL.md`), which is listed under the classifier's spelling; on a
 * case-sensitive one such a file is not the defining file and the loader
 * does not read it either. Empty when the directory does not exist.
 */
function listDirectoryFilePaths(
  automationPath: string,
  section: AutomationContentSection,
  name: string
): Array<{ path: string; filePath: string }> {
  const files: Array<{ path: string; filePath: string }> = [];
  const dir = getFilePath(automationPath, section, name);
  walkRegularFiles(
    getSectionDir(automationPath, section),
    dir,
    ({ relativePath, name: fileName, filePath }) => {
      if (ATOMIC_TEMP_FILE_PATTERN.test(fileName)) return true;
      // Classified in the automation-relative spelling, the one form the
      // classifier reads unambiguously.
      const classified = classifyAutomationFilePath(
        describePath(section, `${name}/${relativePath}`)
      );
      if (classified.access !== 'editable' || classified.kind !== 'file') {
        return true;
      }
      const directoryRelative = classified.path.slice(name.length + 1);
      if (
        directoryRelative === relativePath ||
        isSameFile(filePath, path.join(dir, directoryRelative))
      ) {
        files.push({ path: directoryRelative, filePath });
      }
      return true;
    }
  );
  return files.sort((a, b) => compareStrings(a.path, b.path));
}

/**
 * Every file the directory holds, by its directory-relative path, with its
 * folded key: the files the store addresses under the classifier's
 * spelling, and the files the addressable listing leaves out (`skill.md`
 * beside no `SKILL.md` on a case-sensitive disk), which still occupy their
 * names where the mirror is restored to a disk that folds case.
 */
function existingDirectoryPathKeys(
  automationPath: string,
  section: AutomationContentSection,
  name: string
): Map<string, string> {
  const listed = listDirectoryFilePaths(automationPath, section, name);
  const keys = new Map(
    listed.map((file) => [file.path, file.path.toLowerCase()])
  );
  const listedFiles = new Set(listed.map((file) => file.filePath));
  walkRegularFiles(
    getSectionDir(automationPath, section),
    getFilePath(automationPath, section, name),
    ({ relativePath, name: fileName, filePath }) => {
      if (
        !ATOMIC_TEMP_FILE_PATTERN.test(fileName) &&
        !listedFiles.has(filePath) &&
        !keys.has(relativePath)
      ) {
        keys.set(relativePath, relativePath.toLowerCase());
      }
      return true;
    }
  );
  return keys;
}

/**
 * The content of a listed file of a directory: `too_large` from its size
 * alone for one past the edit engine's read bound, so a large generated
 * artifact dropped into a skill directory is not loaded under the edit
 * lock, and {@link readContainedFile}'s answer otherwise. Such a file, like
 * one that is not UTF-8 text, has no text to stamp: it is listed by size, a
 * move takes it with its directory, and a delete is refused over it.
 */
function readListedFile(
  sectionDir: string,
  file: { filePath: string; size: number }
): MemoryFileContent | { kind: 'too_large' } | undefined {
  if (file.size > MAX_AUTOMATION_MEMORY_FILE_READ_BYTES) {
    return { kind: 'too_large' };
  }
  return readContainedFile(sectionDir, file.filePath);
}

/** A listed file with no text to stamp: not UTF-8 text, or past the read bound. */
interface UnreadableFile {
  path: string;
  reason: 'binary_file' | 'too_large';
}

/** The stamp of one text file: its directory-relative path, digest, and UTF-8 size. */
function stampFile(filePath: string, content: string): AutomationFileStamp {
  return {
    path: filePath,
    sha256: textSha256(content),
    sizeBytes: Buffer.byteLength(content, 'utf-8'),
  };
}

/**
 * Every addressable file of a directory, stamped, in path order: each text
 * file is read and hashed on its own and its text dropped before the next
 * is read, so a directory of many files costs one file's memory at a time
 * (a local directory is not held to the sync's caps, which only warn),
 * along with the first file that is not text (`unreadable`; see
 * {@link readListedFile}), which a directory delete refuses over. A file
 * that vanishes mid-walk is left out. `keep` names the one file whose text
 * the caller needs besides its stamp (`kept`, from the same read as the
 * stamp). `known` is a stamp the caller holds from its own read of that
 * file, which stands in for reading the file again: the digest then covers
 * the text the caller was given, so a change to the file between that read
 * and this walk leaves the caller with a stale base, as a change after the
 * walk would.
 */
function stampDirectoryFiles(
  automationPath: string,
  section: AutomationContentSection,
  name: string,
  options: { keep?: string; known?: AutomationFileStamp } = {}
): {
  stamps: AutomationFileStamp[];
  kept?: string;
  unreadable?: UnreadableFile;
} {
  const { keep, known } = options;
  const sectionDir = getSectionDir(automationPath, section);
  const stamps: AutomationFileStamp[] = [];
  let kept: string | undefined;
  let unreadable: UnreadableFile | undefined;
  let knownListed = false;
  for (const file of listDirectoryFilePaths(automationPath, section, name)) {
    if (known !== undefined && file.path === known.path) {
      stamps.push(known);
      knownListed = true;
      continue;
    }
    const stat = statIfExists(file.filePath);
    if (stat === undefined) continue;
    const read = readListedFile(sectionDir, {
      filePath: file.filePath,
      size: stat.size,
    });
    if (read?.kind === 'text') {
      stamps.push(stampFile(file.path, read.text));
      if (file.path === keep) kept = read.text;
    } else if (read !== undefined && unreadable === undefined) {
      unreadable = {
        path: file.path,
        reason: read.kind === 'binary' ? 'binary_file' : 'too_large',
      };
    }
  }
  // A known file the walk no longer lists was removed or replaced since the
  // caller read it; its stamp keeps the caller's base stale.
  if (known !== undefined && !knownListed) stamps.push(known);
  return {
    stamps,
    ...(kept === undefined ? {} : { kept }),
    ...(unreadable === undefined ? {} : { unreadable }),
  };
}

/**
 * One skill as listed: its files, each text file with its digest and the
 * skill with the digest of them all (`sha256`, the base a move or delete
 * names), and what its `SKILL.md` declares, the loader's verdict (`errors`)
 * kept apart from the engine's own rule that the name match the directory
 * (`loadedAs`). `undefined` when `skills/<name>/` is not a regular
 * directory.
 */
export function describeAutomationSkill(
  automationPath: string,
  name: string
): AutomationSkillEntry | undefined {
  const section = AUTOMATION_SKILLS_DIR;
  if (!directoryExists(automationPath, section, name)) return undefined;
  const definition = automationSectionPolicy(section).directoryDefinition;
  const sectionDir = getSectionDir(automationPath, section);
  const files: AutomationSkillFile[] = [];
  const stamps: Array<Pick<AutomationFileStamp, 'path' | 'sha256'>> = [];
  let skillFile: MemoryFileContent | { kind: 'too_large' } | undefined;
  for (const file of listDirectoryFilePaths(automationPath, section, name)) {
    const stat = statIfExists(file.filePath);
    if (stat === undefined) continue;
    const read = readListedFile(sectionDir, {
      filePath: file.filePath,
      size: stat.size,
    });
    if (file.path === definition.fileName) skillFile = read;
    const listed: AutomationSkillFile = {
      path: file.path,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
    };
    if (read?.kind === 'text') {
      listed.sha256 = textSha256(read.text);
      stamps.push({ path: file.path, sha256: listed.sha256 });
    }
    files.push(listed);
  }
  const entry = { name, sha256: automationDirectoryDigest(stamps), files };
  if (skillFile === undefined) {
    return { ...entry, errors: [`${definition.fileName} is missing`] };
  }
  if (skillFile.kind === 'too_large') {
    return {
      ...entry,
      errors: [
        `${definition.fileName} is larger than ${MAX_AUTOMATION_MEMORY_FILE_READ_BYTES} bytes, so it is not read`,
      ],
    };
  }
  if (skillFile.kind === 'binary') {
    return {
      ...entry,
      errors: [`${definition.fileName} is not UTF-8 text`],
    };
  }
  const validation = validateAutomationSkillFile(skillFile.text);
  if (!validation.ok) return { ...entry, errors: validation.errors };
  return {
    ...entry,
    description: validation.description,
    ...(validation.name === name ? {} : { loadedAs: validation.name }),
  };
}

/** The directory entries of a section directory; none when it does not exist as a regular directory. */
function readSectionEntries(
  automationPath: string,
  section: AutomationContentSection
): fs.Dirent[] {
  const sectionDir = getSectionDir(automationPath, section);
  if (!checkRegularDirectoryChain(sectionDir, sectionDir, false)) return [];
  try {
    return fs.readdirSync(sectionDir, { withFileTypes: true });
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Every skill directory under `skills/`, sorted by name, with its files and
 * what its `SKILL.md` declares (or why it does not load). A directory the
 * classifier cannot address (a dot name, a name with a colon) and a
 * symlinked directory are skipped. Empty when `skills/` does not exist.
 */
export function listAutomationSkills(
  automationPath: string
): AutomationSkillEntry[] {
  return readSectionEntries(automationPath, AUTOMATION_SKILLS_DIR)
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const classified = classifyAutomationFilePath(
        describePath(AUTOMATION_SKILLS_DIR, entry.name)
      );
      if (classified.access !== 'editable') return [];
      const skill = describeAutomationSkill(automationPath, entry.name);
      return skill === undefined ? [] : [skill];
    })
    .sort((a, b) => compareStrings(a.name, b.name));
}

/**
 * Read one file of a section, addressed by automation-relative path
 * (`memory/notes.md`, `skills/triage/SKILL.md`). `undefined` when it does
 * not exist; throws {@link AutomationFilePathError} for a hidden or invalid
 * path and {@link AutomationBinaryFileError} for a file that is not UTF-8
 * text, which is refused on its first bytes without reading the rest. The
 * `sha256` is the one a whole-file `write` or a `delete` of this text names
 * as its base. A file of a skill directory also carries the directory's
 * digest as its files stand (`directorySha256`), so a read is enough to
 * move or delete the directory afterwards; the digest covers the text
 * returned here, not a second read of the file.
 */
export function readAutomationFile(
  automationPath: string,
  inputPath: string
): AutomationFileRead | undefined {
  const { target, access } = resolveFile(inputPath, false);
  const read = readFile(automationPath, target, false);
  if (read === undefined) return undefined;
  const reported = describePath(target.section, target.path);
  if (read.kind === 'binary') throw new AutomationBinaryFileError(reported);
  const content = read.text;
  const stamp = stampFile(target.path, content);
  const directorySha256 =
    target.directory === undefined
      ? {}
      : {
          directorySha256: automationDirectoryDigest(
            stampDirectoryFiles(
              automationPath,
              target.section,
              target.directory,
              {
                known: {
                  ...stamp,
                  path: target.path.slice(target.directory.length + 1),
                },
              }
            ).stamps
          ),
        };
  return {
    path: reported,
    content,
    sha256: stamp.sha256,
    sizeBytes: stamp.sizeBytes,
    access: read.access ?? access,
    ...directorySha256,
  };
}

/** The automation-relative spelling of a memory path a memory caller gives (`notes.md` or `memory/notes.md`); see `classifyAutomationMemoryPath`. Throws {@link AutomationFilePathError} for one that is no memory path. */
export function memoryPathOf(input: string): string {
  const classified = classifyAutomationMemoryPath(input);
  if (classified.access === 'invalid') {
    throw new AutomationFilePathError(input, 'invalid');
  }
  return describePath(AUTOMATION_MEMORY_DIR, classified.path);
}

/** A memory result's path: the file's path relative to `memory/`, as the memory API reports it. */
export function memoryRelative(reported: string): string {
  return reported.slice(AUTOMATION_MEMORY_DIR.length + 1);
}

/** A text with the sha256 the next edit of it names; nothing for a missing file. */
function fileVersion(
  content: string | undefined
): { file: AutomationMemoryFileVersion } | Record<never, never> {
  return content === undefined
    ? {}
    : { file: { content, sha256: textSha256(content) } };
}

// =============================================================================
// Sync limit warnings
// =============================================================================

/**
 * Add the regular files under `dir` (a directory under `root`, or `root`
 * itself) to `tally` the way the sync counts and carries them: every
 * regular file counts toward the section's file cap (the sync counts before
 * it excludes `secrets.json`, so a listing that hides it must not count
 * from what it shows), only a file the sync would inline counts toward the
 * content budget (a binary file, one with a NUL byte, never does, so each
 * file under the per-file cap is sniffed and marked `binary`), and the scan
 * stops on the file that crosses the cap as the sync's does, so an edit
 * never walks an arbitrarily large tree inside the critical section; `false`
 * once the cap is crossed. Another writer's in-flight temp file is transient
 * and not counted, and so is a file that vanishes mid-scan. Each file is
 * tallied under `pathPrefix` followed by its path relative to `dir`.
 */
function tallySyncFiles(
  root: string,
  dir: string,
  fileCap: number,
  pathPrefix: string,
  tally: SyncFileTally
): boolean {
  let underCap = true;
  walkRegularFiles(root, dir, ({ relativePath, name, filePath }) => {
    if (ATOMIC_TEMP_FILE_PATTERN.test(name)) return true;
    tally.fileCount += 1;
    if (tally.fileCount > fileCap) {
      underCap = false;
      return false;
    }
    if (name === AUTOMATION_SECRETS_FILE) return true;
    const stat = statIfExists(filePath);
    if (stat === undefined) return true;
    // An oversized file syncs metadata only, so its bytes are not read.
    const binary =
      stat.size > MAX_SYNCED_FILE_BYTES ? false : sniffBinaryFile(filePath);
    if (binary !== undefined) {
      tally.files.push({
        path: `${pathPrefix}${relativePath}`,
        sizeBytes: stat.size,
        binary,
      });
    }
    return true;
  });
  return underCap;
}

/**
 * The files of `memory/` as the sync would count and carry them
 * ({@link tallySyncFiles}). The skills section's content budget is charged
 * these files first.
 */
function scanAutomationMemoryFiles(automationPath: string): SyncFileTally {
  const tally: SyncFileTally = { files: [], fileCount: 0 };
  const memoryDir = getSectionDir(automationPath, AUTOMATION_MEMORY_DIR);
  tallySyncFiles(
    memoryDir,
    memoryDir,
    automationSectionPolicy(AUTOMATION_MEMORY_DIR).maxSyncedFiles,
    '',
    tally
  );
  return tally;
}

/**
 * The files of `skills/` as the sync would count and carry them: only a
 * directory holding a `SKILL.md` is a skill, its files are counted and
 * carried as the sync does ({@link tallySyncFiles}) until the section's
 * file cap is crossed.
 */
function scanAutomationSkillFiles(automationPath: string): SyncFileTally {
  const section = AUTOMATION_SKILLS_DIR;
  const { fileName } = automationSectionPolicy(section).directoryDefinition;
  const sectionDir = getSectionDir(automationPath, section);
  const tally: SyncFileTally = { files: [], fileCount: 0 };
  for (const entry of readSectionEntries(automationPath, section)) {
    if (
      !entry.isDirectory() ||
      !lstatIfExists(path.join(sectionDir, entry.name, fileName))?.isFile()
    ) {
      continue;
    }
    const underCap = tallySyncFiles(
      sectionDir,
      path.join(sectionDir, entry.name),
      automationSectionPolicy(section).maxSyncedFiles,
      `${entry.name}/`,
      tally
    );
    if (!underCap) break;
  }
  return tally;
}

/**
 * The sync limits a section is over, measured the way the sync measures
 * them, with the skills section's content budget charged the inline bytes
 * of `memory/` first, as the sync charges them. A scan failure can never
 * fail an operation that already landed, so it is logged and no warning is
 * returned.
 */
export function scanAutomationSectionLimitWarnings(
  automationPath: string,
  section: AutomationContentSection
): AutomationMemoryLimitWarning[] {
  try {
    if (section === AUTOMATION_MEMORY_DIR) {
      const { files, fileCount } = scanAutomationMemoryFiles(automationPath);
      return collectAutomationSectionLimitWarnings(section, files, fileCount);
    }
    const { files, fileCount } = scanAutomationSkillFiles(automationPath);
    return collectAutomationSectionLimitWarnings(
      section,
      files,
      fileCount,
      sumAutomationMemoryInlineBytes(
        scanAutomationMemoryFiles(automationPath).files
      )
    );
  } catch (error) {
    logWarn(
      section === AUTOMATION_MEMORY_DIR
        ? '[Automation] Failed to scan memory files for sync-limit warnings'
        : '[Automation] Failed to scan skill files for sync-limit warnings',
      { errnoCode: getErrorCode(error) }
    );
    return [];
  }
}

// =============================================================================
// File edits
// =============================================================================

/** What every operation's wait for the lock and its critical section answer to; see `AutomationFileOperationRequest`. */
interface OperationGuard {
  signal: AbortSignal | undefined;
  expectedAutomationId: string | undefined;
}

/**
 * {@link withAutomationEditLock} for an operation: once the lock is held,
 * and before `fn` writes anything, the directory must still record the id
 * the operation was addressed by, when the caller named one.
 */
function withGuardedEditLock<T>(
  automationPath: string,
  guard: OperationGuard,
  fn: (lock: HeldFileLock) => T
): Promise<T> {
  return withAutomationEditLock(
    automationPath,
    (lock) => {
      if (
        guard.expectedAutomationId !== undefined &&
        readAutomationStateId(automationPath) !== guard.expectedAutomationId
      ) {
        throw new AutomationIdentityMismatchError(guard.expectedAutomationId);
      }
      return fn(lock);
    },
    guard.signal
  );
}

/**
 * Apply one edit to a file on disk, under the automation's edit lock. Every
 * way the edit rules can refuse to apply (missing or ambiguous snippet, a
 * write or delete whose base is not the text on disk, a whole-file write
 * onto a file larger than one view, a JSON file that would stop parsing, a
 * SKILL.md the loader would refuse) comes back as a `conflict` result
 * carrying the current text and its sha256; so does a file that is not
 * UTF-8 text (`binary_file`, without a current text, since no text edit may
 * touch it), and an edit addressed to a skill directory that does not exist
 * (`directory_not_found`: a skill is created whole). Rejects for a path
 * that may not be edited ({@link AutomationFilePathError}) and for storage
 * failures: the lock not becoming available or being reclaimed while held
 * (a `MetaError` with reason `file_lock_lost`, with nothing written), or a
 * read, write, or delete under the section failing or being refused
 * through a symlink. The sync-limit warnings of an applied edit are
 * gathered after the lock is released, so no other writer waits on the
 * scan.
 */
async function editFile(
  automationPath: string,
  target: FileTarget,
  edit: AutomationMemoryEdit,
  guard: OperationGuard
): Promise<AutomationFileOperationResult> {
  const { section, path: relativePath, directory } = target;
  const sectionDir = getSectionDir(automationPath, section);
  const filePath = getFilePath(automationPath, section, relativePath);
  const reported = describePath(section, relativePath);
  // The daemon's `runs.json` writers take this same lock synchronously
  // (`withFileLockSync`, which parks the event loop while it waits). Holding
  // the lock across an `await` here would leave such a waiter in the same
  // process spinning until it timed out, because the release it waits for
  // needs the event loop it is blocking. So the wait is async but the
  // critical section runs and releases synchronously.
  const result = await withGuardedEditLock(
    automationPath,
    guard,
    (lock): AutomationFileOperationResult => {
      if (directory !== undefined) {
        if (!directoryExists(automationPath, section, directory)) {
          return {
            kind: 'conflict',
            path: reported,
            reason: 'directory_not_found',
          };
        }
        // The directory under its on-disk name too: a file that does not
        // exist yet is read by nothing before it is written.
        assertOnDiskPathAccess(automationPath, section, directory, 'directory');
        // A path the directory does not hold under this spelling may not be
        // one it holds under another case, nor one a file of the directory
        // would have to be a directory for (or it for one), as a create's
        // files may not; decided from the directory's listing, before the
        // read, so the answer is the same whether or not the filesystem
        // folds case itself.
        if (edit.kind !== 'delete') {
          const existing = existingDirectoryPathKeys(
            automationPath,
            section,
            directory
          );
          const inDirectory = relativePath.slice(directory.length + 1);
          if (!existing.has(inDirectory)) {
            const key = inDirectory.toLowerCase();
            assertNoPathAlias(reported, inDirectory, key, existing);
            assertNoPathCollision(reported, key, existing.values());
          }
        }
      }
      const read = readFile(automationPath, target, true);
      // A file that does not exist yet was not checked under its on-disk
      // name; the directory it would be created in is, so the path the
      // result reports stays one a later read or edit accepts.
      if (
        read === undefined &&
        edit.kind !== 'delete' &&
        process.platform === 'win32'
      ) {
        checkOnDiskParentAccess(automationPath, section, relativePath);
      }
      if (read?.kind === 'binary') {
        return { kind: 'conflict', path: reported, reason: 'binary_file' };
      }
      const current = read?.text;
      const outcome = applyAutomationFileEdit({
        section,
        path: relativePath,
        current,
        edit,
      });
      if (outcome.kind === 'unchanged') {
        return { kind: 'unchanged', path: reported };
      }
      if (outcome.kind === 'conflict') {
        return {
          kind: 'conflict',
          path: reported,
          reason: outcome.reason,
          ...(outcome.matches === undefined
            ? {}
            : { matches: outcome.matches }),
          ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
          ...fileVersion(current),
        };
      }
      // The lock is reclaimable by age even from a live holder (below), so
      // a holder paused since its read may have lost it to a writer whose
      // edit this write would silently undo. Refuse before anything lands.
      lock.assertHeld();
      if (outcome.content === undefined) {
        deleteContainedFile(sectionDir, filePath);
      } else {
        ensureRegularDirectoryChain(sectionDir, path.dirname(filePath));
        writeTextFileAtomic(filePath, outcome.content);
      }
      return {
        kind: 'applied',
        path: reported,
        ...fileVersion(outcome.content),
        // Filled in below, outside the lock.
        warnings: [],
      };
    }
  );
  if (result.kind !== 'applied') return result;
  // Outside the lock, since the scan is advisory and no other writer should
  // wait on it.
  return {
    ...result,
    warnings: scanAutomationSectionLimitWarnings(automationPath, section),
  };
}

// =============================================================================
// Directory operations
// =============================================================================

/**
 * Remove the directory a failed create made, with whatever it had written
 * under it, so a retry finds no partial directory in its way and is not
 * told the directory exists. Best effort, as the rollback is.
 */
function removeCreatedDirectory(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    logWarn(
      '[Automation] A directory create failed midway and its new directory could not be removed',
      { errnoCode: getErrorCode(error) }
    );
  }
}

/**
 * Create a skill directory from `files`, each a path relative to the new
 * directory with its content, written under the edit lock. `SKILL.md` must
 * be among them and must be one the loader accepts under the directory
 * name, which is held to the loader's rule for a skill name, so the
 * directory, the frontmatter `name`, and the name runs invoke it by agree.
 * A create onto a directory that exists is a `directory_exists` conflict,
 * as a move onto one is; an existing skill is changed file by file. Every
 * file is decided before any is written, so a refused one (a supporting
 * `*.json` that does not parse) leaves no partial directory behind, and a
 * write that fails midway removes the new directory again.
 */
async function createDirectory(
  automationPath: string,
  target: DirectoryTarget,
  files: ReadonlyArray<{ path: string; content: string }>,
  guard: OperationGuard
): Promise<AutomationFileOperationResult> {
  const { section, name } = target;
  const reported = describePath(section, name);
  const writes = resolveNewDirectoryFiles(target, files);
  const sectionDir = getSectionDir(automationPath, section);
  const dir = getFilePath(automationPath, section, name);
  const result = await withGuardedEditLock(
    automationPath,
    guard,
    (lock): AutomationFileOperationResult => {
      if (lstatIfExists(dir) !== undefined) {
        return directoryExistsConflict(reported, reported);
      }
      const alias = aliasedDirectoryName(automationPath, section, name);
      if (alias !== undefined) {
        return directoryExistsConflict(
          reported,
          reported,
          describePath(section, alias)
        );
      }
      const decided = decideAutomationDirectoryCreate(section, name, writes);
      if (decided.kind === 'conflict') return reportConflict(section, decided);
      lock.assertHeld();
      ensureRegularDirectoryChain(sectionDir, sectionDir);
      try {
        fs.mkdirSync(dir);
      } catch (error) {
        // Made by a writer outside the lock since the check above; the
        // rollback below must not remove a directory this create did not
        // make.
        if (getErrorCode(error) === 'EEXIST') {
          return directoryExistsConflict(reported, reported);
        }
        throw error;
      }
      try {
        for (const file of decided.files) {
          const filePath = path.join(dir, ...file.path.split('/'));
          ensureRegularDirectoryChain(sectionDir, path.dirname(filePath));
          writeTextFileAtomic(filePath, file.content);
        }
      } catch (error) {
        removeCreatedDirectory(dir);
        throw error;
      }
      return {
        kind: 'applied',
        path: reported,
        files: stampDirectoryFiles(automationPath, section, name).stamps,
        warnings: [],
      };
    }
  );
  if (result.kind !== 'applied') return result;
  return {
    ...result,
    warnings: scanAutomationSectionLimitWarnings(automationPath, section),
  };
}

/**
 * Move a skill directory to `destination` (`skills/<new-name>`): rename it
 * and set the frontmatter `name` of its `SKILL.md` to the new name, which
 * is held to the loader's rule. Refused when the target directory exists
 * (`directory_exists`): a move onto another skill is a mistake; a case-only
 * move on a case-insensitive filesystem finds its own directory there and
 * goes ahead. Refused unless the caller's `baseSha256` is the digest of the
 * directory's text files as they stand (`changed_since_read`, with the
 * files), as a stale `baseSha256` refuses a write. A `SKILL.md` the move
 * cannot leave valid under the new name (no name line to rewrite, or other
 * loader errors) is an `invalid_skill` conflict; one whose rewritten text
 * would pass the read bound is a `too_large` conflict, as an edit with that
 * result is. The move and the rewrite stand or fall together: a rewrite
 * that fails moves the directory back before the failure is raised.
 */
async function moveDirectory(
  automationPath: string,
  target: DirectoryTarget,
  destination: string,
  baseSha256: string,
  guard: OperationGuard
): Promise<AutomationFileOperationResult> {
  const { section, name, definition } = target;
  const reported = describePath(section, name);
  const newName = resolveNewDirectoryName(target, destination).name;
  const reportedDestination = describePath(section, newName);
  if (name === newName) return { kind: 'unchanged', path: reported };
  const fromDir = getFilePath(automationPath, section, name);
  const toDir = getFilePath(automationPath, section, newName);
  const definingFilePath = describePath(
    section,
    `${name}/${definition.fileName}`
  );
  const result = await withGuardedEditLock(
    automationPath,
    guard,
    (lock): AutomationFileOperationResult => {
      if (!directoryExists(automationPath, section, name)) {
        return {
          kind: 'conflict',
          path: reported,
          reason: 'directory_not_found',
        };
      }
      assertOnDiskPathAccess(automationPath, section, name, 'directory');
      if (lstatIfExists(toDir) !== undefined && !isSameFile(fromDir, toDir)) {
        return directoryExistsConflict(reported, reportedDestination);
      }
      const alias = aliasedDirectoryName(
        automationPath,
        section,
        newName,
        fromDir
      );
      if (alias !== undefined) {
        return directoryExistsConflict(
          reported,
          reportedDestination,
          describePath(section, alias)
        );
      }
      const { stamps, kept: definingFile } = stampDirectoryFiles(
        automationPath,
        section,
        name,
        { keep: definition.fileName }
      );
      const decided = decideAutomationDirectoryMove(
        section,
        name,
        newName,
        stamps,
        definingFile,
        baseSha256
      );
      if (decided.kind === 'conflict') return reportConflict(section, decided);
      // The loader reads a skill file past the read bound, one that is not
      // UTF-8 text, or one behind a symlink (which the store never
      // follows); the moved directory would keep declaring the old name,
      // so such a skill is moved by hand.
      if (
        definingFile === undefined &&
        lstatIfExists(path.join(fromDir, definition.fileName)) !== undefined
      ) {
        return {
          kind: 'conflict',
          path: definingFilePath,
          reason: 'invalid_skill',
          detail: `${definition.fileName} is larger than ${MAX_AUTOMATION_MEMORY_FILE_READ_BYTES} bytes, not UTF-8 text, or not a regular file, so its name cannot be rewritten here; move the skill by hand.`,
          files: stamps,
        };
      }
      const renamedFile = decided.definingFile;
      lock.assertHeld();
      fs.renameSync(fromDir, toDir);
      if (renamedFile !== undefined) {
        try {
          writeTextFileAtomic(
            path.join(toDir, definition.fileName),
            renamedFile
          );
        } catch (error) {
          try {
            fs.renameSync(toDir, fromDir);
          } catch (revertError) {
            // The skill name is user-authored; the warning names the
            // automation only.
            logWarn(
              '[Automation] Moved a skill directory but could not rewrite its skill file nor move it back',
              { errnoCode: getErrorCode(revertError) }
            );
          }
          throw error;
        }
      }
      return {
        kind: 'applied',
        path: reportedDestination,
        files: stampDirectoryFiles(automationPath, section, newName).stamps,
        warnings: [],
      };
    }
  );
  if (result.kind !== 'applied') return result;
  return {
    ...result,
    warnings: scanAutomationSectionLimitWarnings(automationPath, section),
  };
}

/**
 * Delete a skill directory whole, under the edit lock. Refused unless the
 * caller's `baseSha256` is the digest of the directory's text files as they
 * stand (`changed_since_read`, with the files), so a file another writer
 * added or changed is never deleted unseen. A directory holding a file that
 * is not UTF-8 text, or one past the read bound, is refused (`binary_file`
 * or `too_large`, with the file's `path`): it has no text in the digest, so
 * no caller can show it read the file, and the directory is deleted by
 * hand. Deleting a directory that does not exist is `unchanged`.
 */
async function deleteDirectory(
  automationPath: string,
  target: DirectoryTarget,
  baseSha256: string,
  guard: OperationGuard
): Promise<AutomationFileOperationResult> {
  const { section, name } = target;
  const reported = describePath(section, name);
  const dir = getFilePath(automationPath, section, name);
  const result = await withGuardedEditLock(
    automationPath,
    guard,
    (lock): AutomationFileOperationResult => {
      if (!directoryExists(automationPath, section, name)) {
        return { kind: 'unchanged', path: reported };
      }
      assertOnDiskPathAccess(automationPath, section, name, 'directory');
      const { stamps, unreadable } = stampDirectoryFiles(
        automationPath,
        section,
        name
      );
      const decided = decideAutomationDirectoryDelete(name, stamps, baseSha256);
      if (decided.kind === 'conflict') return reportConflict(section, decided);
      if (unreadable !== undefined) {
        return {
          kind: 'conflict',
          path: describePath(section, `${name}/${unreadable.path}`),
          reason: unreadable.reason,
          files: stamps,
        };
      }
      // Reading every file of the directory can outlast the lock's lease;
      // the removal is the step another writer must not see undone.
      lock.assertHeld();
      // `rmSync` unlinks a symlink it meets rather than following it, and
      // the directory itself was just checked to be a regular one.
      fs.rmSync(dir, { recursive: true, force: true });
      return { kind: 'applied', path: reported, files: [], warnings: [] };
    }
  );
  if (result.kind !== 'applied') return result;
  return {
    ...result,
    warnings: scanAutomationSectionLimitWarnings(automationPath, section),
  };
}

// =============================================================================
// The one write path
// =============================================================================

/**
 * Apply one operation to a path under `memory/` or `skills/`: a `replace`,
 * `write`, `append`, or `delete` to a file ({@link editFile}); a `create`,
 * `move`, or `delete` to a skill directory. Which it is follows from the
 * path: `skills/<name>` is a directory, everything else a file, and an
 * operation that does not fit its path ({@link AutomationFilePathError})
 * is a caller's mistake, not a conflict. Every result names the path it is
 * about, automation-relative; a conflict about one file of a directory
 * operation names that file.
 */
export async function applyAutomationFileOperation(
  request: AutomationFileOperationRequest
): Promise<AutomationFileOperationResult> {
  const { automationPath, operation } = request;
  const guard: OperationGuard = {
    signal: request.signal,
    expectedAutomationId: request.expectedAutomationId,
  };
  const classified = classifyAutomationFilePath(request.path);
  const isDirectory =
    classified.access === 'editable' && classified.kind === 'directory';
  switch (operation.kind) {
    case 'create':
      return createDirectory(
        automationPath,
        resolveNewDirectoryName(resolveDirectory(request.path), request.path),
        operation.files,
        guard
      );
    case 'move':
      return moveDirectory(
        automationPath,
        resolveDirectory(request.path),
        operation.destination,
        operation.baseSha256,
        guard
      );
    case 'delete':
      if (isDirectory) {
        return deleteDirectory(
          automationPath,
          resolveDirectory(request.path),
          operation.baseSha256,
          guard
        );
      }
      return editFile(
        automationPath,
        resolveFile(request.path, true).target,
        operation,
        guard
      );
    case 'replace':
    case 'write':
    case 'append':
      return editFile(
        automationPath,
        resolveFile(request.path, true).target,
        operation,
        guard
      );
    default:
      return assertNever(operation);
  }
}

/**
 * Bring the local copy of one memory file in line with the copy another
 * store holds (the cloud mirror of a template-hosted automation), under the
 * automation's edit lock: `content` is written, `undefined` removes the
 * file. Like an edit, it rejects a path that may not be edited
 * ({@link AutomationFilePathError}). The copy is written under the exact
 * name the other store keys it by; a directory still holding files where
 * the file would go makes the write fail, which the caller logs.
 */
export async function reconcileAutomationMemoryFile(request: {
  automationPath: string;
  path: string;
  content: string | undefined;
}): Promise<void> {
  const { automationPath, content } = request;
  const { target } = resolveFile(memoryPathOf(request.path), true);
  const sectionDir = getSectionDir(automationPath, target.section);
  const filePath = getFilePath(automationPath, target.section, target.path);
  await withFileLockSyncSection(
    getAutomationMemoryLockPath(automationPath),
    (lock): void => {
      // The lock is reclaimable by age even from a live holder (as the
      // edit's is), so a holder paused before its write may have lost it
      // to a writer whose result this would silently undo.
      lock.assertHeld();
      if (content === undefined) {
        deleteContainedFile(sectionDir, filePath);
        return;
      }
      ensureRegularDirectoryChain(sectionDir, path.dirname(filePath));
      writeTextFileAtomic(filePath, content);
    },
    // Reclaimable past the stale horizon from a live pid, as the edit's is:
    // a crashed writer's pid can be reused, and a lock it left would
    // otherwise keep every later reconciliation out, and the copy stale.
    { reclaimStaleWhileAlive: true }
  );
}
