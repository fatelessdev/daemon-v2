import * as fs from 'fs';
import * as path from 'path';

import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SKILLS_DIR,
  AUTOMATION_STATE_FILE,
  AUTOMATIONS_DIR_NAME,
  MAX_AUTOMATION_MEMORY_FILE_READ_BYTES,
} from '@factory/common/automations';
import { readRegularFileNoFollow } from '@factory/daemon-core/automations';
import {
  getAutomationsPath,
  parseAutomationIdFromState,
} from '@factory/droid-core/automations';
import { logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  expandTilde,
  resolveExistingAncestors,
  resolveWriteTarget,
} from '@factory/runtime/shell';
import { isPathDescendant } from '@factory/runtime/shell/path-comparison';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { isRecord } from '@factory/utils/json';
import { extractExecutableInvocationsWithContext } from '@factory/utils/shell';

import { parseGitInvocation } from '@/tools/executors/client/shell/git-scope-planner';
import type { AutomationRunDirs } from '@/utils/types';

import type { AutomationContentSection } from '@factory/common/automations';
import type { AutomationRunContextTagMetadata } from '@factory/common/session';

const escapeRegExp = (segment: string): string =>
  segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Path separator on any platform, absolute or relative paths. */
const SEP = String.raw`[/\\]`;

/** `<...>/.factory[-dev]/automations/<name>`: one automation's scaffold. */
const AUTOMATION_DIR_PREFIX =
  `(^|${SEP})\\.factory(-dev)?${SEP}${escapeRegExp(AUTOMATIONS_DIR_NAME)}` +
  `${SEP}[^/\\\\]+`;

/**
 * Matches `<...>/.factory[-dev]/automations/<name>/memory/state.json`,
 * composed from the canonical layout constants so a layout change cannot
 * leave the guard matching a stale path.
 */
const AUTOMATION_STATE_FILE_PATTERN = new RegExp(
  `${AUTOMATION_DIR_PREFIX}${SEP}${escapeRegExp(AUTOMATION_MEMORY_DIR)}` +
    `${SEP}${escapeRegExp(AUTOMATION_STATE_FILE)}$`,
  'i'
);

/**
 * Matches a path strictly beneath
 * `<...>/.factory[-dev]/automations/<name>/<section>/` (`memory/` or
 * `skills/`), at any depth. The directory itself is not matched: creating
 * it is how a scaffold starts.
 */
const insideAutomationSectionDirPattern = (
  section: AutomationContentSection
): RegExp =>
  new RegExp(
    `${AUTOMATION_DIR_PREFIX}${SEP}${escapeRegExp(section)}${SEP}.`,
    'i'
  );

/** The pattern of each section, built once from the layout constants. */
const INSIDE_AUTOMATION_SECTION_DIR_PATTERNS: Readonly<
  Record<AutomationContentSection, RegExp>
> = {
  [AUTOMATION_MEMORY_DIR]: insideAutomationSectionDirPattern(
    AUTOMATION_MEMORY_DIR
  ),
  [AUTOMATION_SKILLS_DIR]: insideAutomationSectionDirPattern(
    AUTOMATION_SKILLS_DIR
  ),
};

/**
 * Matches each automation directory of a path that lies strictly beneath its
 * `<...>/.factory[-dev]/automations/<name>/<section>/`, at any depth; like
 * the section patterns, the directory itself is not matched. Global, so a
 * scaffold nested under another's `skills/` (a fixture) is matched along
 * with the enclosing one: the match ends where the automation directory
 * does, the section below it is looked ahead.
 */
const automationDirsOfSectionPattern = (
  section: AutomationContentSection
): RegExp =>
  new RegExp(
    `${AUTOMATION_DIR_PREFIX}(?=${SEP}${escapeRegExp(section)}${SEP}.)`,
    'gi'
  );

const AUTOMATION_DIRS_OF_SECTION_PATTERNS: Readonly<
  Record<AutomationContentSection, RegExp>
> = {
  [AUTOMATION_MEMORY_DIR]: automationDirsOfSectionPattern(
    AUTOMATION_MEMORY_DIR
  ),
  [AUTOMATION_SKILLS_DIR]: automationDirsOfSectionPattern(
    AUTOMATION_SKILLS_DIR
  ),
};
/**
 * Matches a path strictly beneath an automation directory. The directory
 * itself is deliberately not matched: cloning a scaffold kept in git *as*
 * the automation directory is a legitimate way to install one, and the
 * daemon mirrors only `memory/` and `skills/` beneath it.
 */
const INSIDE_AUTOMATION_DIR_PATTERN = new RegExp(
  `${AUTOMATION_DIR_PREFIX}${SEP}.`,
  'i'
);

/**
 * The path a write would land on, or the lexical path when it cannot be
 * resolved; the file tools refuse unresolvable paths before these checks.
 */
function resolveThroughAncestors(filePath: string): string {
  return resolveWriteTarget(filePath) ?? path.resolve(filePath);
}

/**
 * Checks whether a path is an automation's `memory/state.json`.
 *
 * That file is daemon-owned: it carries the automation's identity (the cloud
 * record UUID) plus run bookkeeping, and an agent write that drops the `id`
 * makes the next discovery pass register the folder as a brand-new automation
 * (duplicate cloud records). The file-write tools refuse the path so agent
 * state lands in a sibling file instead (see AUTOMATION_STATE_FILE in
 * `@factory/common/automations`).
 *
 * Resolves symlinks (like the mission-file guard) so a link elsewhere in the
 * path cannot dodge the pattern.
 */
export function isAutomationStateFile(filePath: string): boolean {
  return AUTOMATION_STATE_FILE_PATTERN.test(resolveThroughAncestors(filePath));
}

/**
 * Checks whether a path is a file (or directory) under any automation's
 * `section` (`memory/` or `skills/`), by its spelling. During an automation
 * run the file-write tools refuse the run's own so the run changes them
 * through EditAutomationFiles, the one write path that never overwrites a
 * user's concurrent edit unseen (and for skills keeps every SKILL.md
 * loadable; see AUTOMATION_FILES_RUN_WRITE_LLM_ERROR in `@/utils/constants`);
 * this is the fallback for when the run's own section
 * directory cannot be located (see {@link resolveAutomationRunDirs}): then
 * every automation's section is refused rather than none. Matches the path
 * as written (normalized) as well as the file it resolves to: a symlink
 * elsewhere that leads into the section is caught by the resolved form, and
 * a `.factory` or `automations` directory that is itself a symlink to a
 * differently named directory is caught by the lexical form, which the
 * resolution would strip.
 */
export function isAutomationSectionPath(
  filePath: string,
  section: AutomationContentSection
): boolean {
  const pattern = INSIDE_AUTOMATION_SECTION_DIR_PATTERNS[section];
  return (
    pattern.test(path.resolve(filePath)) ||
    pattern.test(resolveThroughAncestors(filePath))
  );
}

/** A path that is absent, or whose parent is not a directory: the expected miss. */
function isMissingPathError(error: unknown): boolean {
  const code = getErrorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Resolves a path to the name the filesystem itself gives it (`fs.realpathSync.native`). */
type OnDiskPathResolver = (filePath: string) => string;

/**
 * The resolver for the names a directory is also reachable under on this
 * platform, or `undefined` where a directory has one name only. On NTFS
 * with 8.3 names enabled, `DAILY-~1\memory\notes.md` addresses the same
 * file as `daily-report\memory\notes.md`; on the case-insensitive volumes
 * macOS formats by default, `Daily-Report/memory/notes.md` does. Neither
 * `path.resolve` nor the symlink resolution of `resolveWriteTarget` (the
 * JavaScript `fs.realpathSync`) changes the spelling; the native resolver
 * answers with the name the volume stores. Linux volumes are case-sensitive
 * and have no short names, so there nothing is resolved. Read per call so
 * the platform decides at the time of the check.
 */
function resolveOnDiskPathForPlatform(): OnDiskPathResolver | undefined {
  switch (process.platform) {
    case 'win32':
    case 'darwin':
      return fs.realpathSync.native;
    default:
      return undefined;
  }
}

/**
 * `target` with each existing ancestor under its on-disk name, keeping the
 * segments that do not exist yet. Returned as given when an ancestor cannot
 * be resolved for another reason than being absent (which the shared walk
 * logs): the alias check is then skipped, and the spelling-based checks
 * still run on it.
 */
function expandOnDiskNames(
  target: string,
  resolveOnDiskPath: OnDiskPathResolver
): string {
  return resolveExistingAncestors(target, resolveOnDiskPath) ?? target;
}

/** What an automation's `memory/state.json` says about whose scaffold it is. */
interface AutomationStateIdentity {
  /** The cloud record id, once the automation has synced. */
  id: string | undefined;
  /** The session of the run the daemon last registered on this scaffold. */
  lastRunSessionId: string | undefined;
}

/**
 * The text of an automation's `memory/state.json`, or `undefined` when there
 * is none or it cannot be read. A missing file is the ordinary case (a
 * scaffold that has not run yet); any other failure to read it is logged by
 * its code, since the lookup then falls back to guarding every automation's
 * memory and the reason should not be invisible. Neither the path nor the
 * file's text is logged.
 *
 * This reads every sibling automation's state file, not only the run's own,
 * so it is read the way the memory store reads a file: a symlink, a FIFO or
 * a device at the path is refused rather than followed or waited on, and a
 * file over the store's size bound is refused from its size alone.
 */
function readAutomationStateText(automationDir: string): string | undefined {
  const statePath = path.join(
    automationDir,
    AUTOMATION_MEMORY_DIR,
    AUTOMATION_STATE_FILE
  );
  let bytes: Buffer | undefined;
  try {
    bytes = readRegularFileNoFollow(
      statePath,
      MAX_AUTOMATION_MEMORY_FILE_READ_BYTES
    );
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    logWarn('[automation-protect] Could not read automation state file', {
      errnoCode: getErrorCode(error),
    });
    return undefined;
  }
  if (bytes === undefined) return undefined;
  return bytes.toString('utf-8');
}

/**
 * Whether the dispatch marked an automation's scaffold as hosted on an
 * execution-template Computer (`hostedOnExecutionTemplate` in its
 * `memory/state.json`), where the cloud copy of `memory/` and `skills/` is
 * the one that survives the run, read like {@link readAutomationStateText}
 * reads the file: a file without the mark carries none, and so does one
 * that is not JSON, not an object, or whose mark is not a boolean, which is
 * logged (neither its path nor its text), since the reader then treats the
 * sections as the run's own and the reason should not be invisible. The
 * mark is read on its own, so another field another writer malformed does
 * not hide it.
 */
export function isScaffoldHostedOnExecutionTemplate(
  automationDir: string
): boolean {
  const text = readAutomationStateText(automationDir);
  if (text === undefined) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    logWarn('[automation-protect] Automation state file is not JSON');
    return false;
  }
  if (!isRecord(parsed)) {
    logWarn('[automation-protect] Automation state file is not state', {
      reason: 'not_object',
    });
    return false;
  }
  const mark = parsed.hostedOnExecutionTemplate;
  if (mark === undefined) return false;
  if (typeof mark !== 'boolean') {
    logWarn(
      '[automation-protect] Automation state file carries a template mark that is not a boolean'
    );
    return false;
  }
  return mark;
}
/**
 * The identity recorded in an automation's `memory/state.json`, or
 * `undefined` when there is no readable file or it is not a JSON object
 * (logged by kind); see {@link readAutomationStateText} for how the file is
 * read, and what is logged.
 */
export function readAutomationStateIdentity(
  automationDir: string
): AutomationStateIdentity | undefined {
  const text = readAutomationStateText(automationDir);
  if (text === undefined) return undefined;
  const parsed = parseAutomationIdFromState(text);
  switch (parsed.kind) {
    case 'id':
      return { id: parsed.id, lastRunSessionId: parsed.lastRunSessionId };
    case 'no_id':
      return { id: undefined, lastRunSessionId: parsed.lastRunSessionId };
    case 'not_object':
    case 'not_json':
      logWarn(
        '[automation-protect] Automation state file is not a JSON object',
        { reason: parsed.kind }
      );
      return undefined;
    default:
      return assertNever(parsed);
  }
}

/**
 * Subdirectories of `automationsDir`, or none when there is no such
 * directory. Any other listing failure is logged, for the same reason as in
 * {@link readAutomationStateIdentity}.
 */
export function listAutomationDirs(automationsDir: string): string[] {
  try {
    return fs
      .readdirSync(automationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => path.join(automationsDir, entry.name));
  } catch (error) {
    if (!isMissingPathError(error)) {
      logWarn('[automation-protect] Could not list automations directory', {
        errnoCode: getErrorCode(error),
      });
    }
    return [];
  }
}

/**
 * The automation directories a session can address, project level before
 * user level as discovery orders them: the project-level
 * `.factory/automations` of the session cwd and of each directory above it
 * (discovery reads only the cwd's, but a run's cwd is its scaffold, whose
 * project root is an ancestor), nearest first, then the user-level
 * `~/<factory dir>/automations`. The home directory is never a project root
 * (there `.factory` is production's user-level directory, which a dev build
 * must not read as a project's). Spelled from the cwd alone, without
 * touching the disk: a directory that does not exist is for the caller's
 * listing to find empty.
 */
export function candidateAutomationsDirs(cwd: string): string[] {
  const home = path.resolve(getFactoryHome());
  const dirs: string[] = [];
  for (
    let dir = path.resolve(cwd), parent = path.dirname(dir);
    ;
    dir = parent, parent = path.dirname(dir)
  ) {
    if (dir !== home) {
      dirs.push(getAutomationsPath(dir));
    }
    if (parent === dir) break;
  }
  const userLevel = getAutomationsPath(home, getFactoryDirName());
  if (!dirs.includes(userLevel)) dirs.push(userLevel);
  return dirs;
}

/**
 * `dirs` with each scaffold once, by the directory it really is: a
 * `.factory/automations` that links to another's (`/repo/sub` to `/repo`)
 * lists the same scaffold from two candidates, and so does a session cwd
 * spelled in another case or by a short name than the user-level directory
 * (`C:\Users\RUNNER~1` beside `C:\Users\runneradmin`), so the on-disk
 * name decides where a directory has several. Two listings of one scaffold
 * must not count as two copies of it. A directory whose real path cannot be
 * read keeps its spelling, which is logged; a missing one is just absent,
 * as the existence checks that follow treat it.
 */
function uniqueByRealPath(dirs: readonly string[]): string[] {
  const realpath = resolveOnDiskPathForPlatform() ?? fs.realpathSync;
  const seen = new Set<string>();
  return dirs.filter((dir) => {
    let key = dir;
    try {
      key = realpath(dir);
    } catch (error) {
      if (!isMissingPathError(error)) {
        logWarn('[automation-protect] Could not resolve automation directory', {
          errnoCode: getErrorCode(error),
        });
      }
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Whether a scaffold's `state.json` records the run as the last run the
 * daemon registered there: the one tie between a run and a scaffold that a
 * name or a cloud id alone cannot give, since several scaffolds can carry
 * either.
 */
export function recordsRunSession(
  identity: AutomationStateIdentity | undefined,
  context: Pick<AutomationRunContextTagMetadata, 'runSessionId'>
): boolean {
  return identity?.lastRunSessionId === context.runSessionId;
}

/**
 * The directories of the automation a run works for: the run's own when it
 * can be tied to one scaffold, several when it cannot be told which of them
 * is the run's, none when it cannot be found. The automation is matched by
 * the cloud id its `state.json` records when the run context carries one (a
 * name alone could pick another automation of the same name on this
 * machine). Several scaffolds can record one id (a folder copied with its
 * `state.json`, which the sync service tolerates); of those, the one whose
 * `state.json` records the run's session as the last run the daemon
 * registered is the run's, and when none or more than one does, every one
 * of them counts as possibly the run's, since a direct write into the copy
 * that is would bypass the tool. Without a cloud id, it is the directory of that
 * name whose `state.json` records the run's session: a run can execute in
 * a `workingDirectory` other than its scaffold's project, so the namesake
 * nearest the cwd is not necessarily the run's own, and a namesake that
 * cannot be tied to the run is never picked.
 */
function resolveAutomationDirs(
  context: Pick<
    AutomationRunContextTagMetadata,
    'automationId' | 'automationUuid' | 'runSessionId'
  >,
  cwd: string
): string[] {
  const automationsDirs = candidateAutomationsDirs(cwd);
  if (context.automationUuid !== undefined) {
    const sameId = uniqueByRealPath(automationsDirs.flatMap(listAutomationDirs))
      .map((dir) => ({ dir, identity: readAutomationStateIdentity(dir) }))
      .filter(({ identity }) => identity?.id === context.automationUuid);
    const recordingRun = sameId.filter(({ identity }) =>
      recordsRunSession(identity, context)
    );
    return (recordingRun.length === 1 ? recordingRun : sameId).map(
      ({ dir }) => dir
    );
  }
  const ownNamesakes = uniqueByRealPath(
    automationsDirs.map((dir) => path.join(dir, context.automationId))
  ).filter((dir) =>
    recordsRunSession(readAutomationStateIdentity(dir), context)
  );
  // Two scaffolds recording the same run session is a copy of one; neither
  // is known to be the run's.
  return ownNamesakes.length === 1 ? ownNamesakes : [];
}

/**
 * The real path of an automation directory's `section` (`memory/` or
 * `skills/`), or `undefined` when it cannot be resolved for another reason
 * than being absent, or when neither it nor the automation directory can be
 * resolved; both are logged by their code. The session cwd the candidates
 * were built from may itself spell a directory by its short name
 * (`C:\Users\RUNNER~1`) or in another case than the volume stores, so where
 * that is possible the real path is the on-disk name.
 */
function resolveSectionDirRealPath(
  automationDir: string,
  section: AutomationContentSection
): string | undefined {
  const realpath = resolveOnDiskPathForPlatform() ?? fs.realpathSync;
  try {
    return realpath(path.join(automationDir, section));
  } catch (error) {
    if (!isMissingPathError(error)) {
      // A section that is there but cannot be resolved (EACCES, EIO) may be
      // a link to a directory the path built below would not name, so the
      // run guard falls back to refusing every automation's section instead.
      logWarn('[automation-protect] Could not resolve automation section dir', {
        type: section,
        errnoCode: getErrorCode(error),
      });
      return undefined;
    }
    // A fresh scaffold may not have the section yet; the automation
    // directory itself has to exist for a match, so its real path still
    // locates it.
    try {
      return path.join(realpath(automationDir), section);
    } catch (innerError) {
      logWarn(
        '[automation-protect] Could not resolve the directory of a missing automation section dir',
        { type: section, errnoCode: getErrorCode(innerError) }
      );
      return undefined;
    }
  }
}

/**
 * The automation directories a run may work for (see
 * {@link resolveAutomationDirs}) with the real paths of their `section`
 * directories (`memory/` or `skills/`) the run guard refuses writes into,
 * or `undefined` when the automation cannot be found or one of its
 * candidates cannot be resolved (then the run guard refuses every
 * automation's section by spelling). The section directories are resolved
 * through symlinks so a `.factory` or section directory that is a link to a
 * differently named directory still names the
 * directory the files really live in.
 */
export function resolveAutomationRunDirs(
  context: Pick<
    AutomationRunContextTagMetadata,
    'automationId' | 'automationUuid' | 'runSessionId'
  >,
  section: AutomationContentSection,
  { cwd }: { cwd: string }
): AutomationRunDirs | undefined {
  const automationDirs = resolveAutomationDirs(context, cwd);
  if (automationDirs.length === 0) return undefined;
  const scaffolds: AutomationRunDirs['scaffolds'] = [];
  for (const automationDir of automationDirs) {
    const sectionDir = resolveSectionDirRealPath(automationDir, section);
    if (sectionDir === undefined) return undefined;
    scaffolds.push({ automationDir, sectionDir });
  }
  return { scaffolds };
}

/**
 * The run's own automation directory, when {@link resolveAutomationRunDirs}
 * could tell it: the one scaffold, or `undefined` among several copies.
 */
export function soleAutomationRunDir(
  dirs: AutomationRunDirs
): string | undefined {
  return dirs.scaffolds.length === 1
    ? dirs.scaffolds[0]?.automationDir
    : undefined;
}

/**
 * The run's own automation and section directories, remembered per session,
 * run and section: the lookup reads the automation directories, and a
 * session's cwd does not change. The run can: a Task child is resumed under
 * a later run of the same automation with its own session id unchanged, and
 * two scaffolds of one slug are told apart by the run each records, so an
 * entry is keyed by the run session as well. An entry is looked up again
 * once it is older than {@link RUN_DIRS_CACHE_TTL_MS} or one of its section
 * directories no longer exists, so a scaffold moved or a section symlink
 * retargeted during a session is picked up within that window instead of
 * leaving the guard on the old directory. Only a found scaffold is
 * remembered, so one that appears later is still found.
 */
const RUN_DIRS_CACHE_LIMIT = 128;
const RUN_DIRS_CACHE_TTL_MS = 10_000;
const runDirsCache = new Map<
  string,
  { dirs: AutomationRunDirs; resolvedAt: number }
>();

/**
 * The scaffold the run a tool call runs for works on, with its `section`
 * directories, located from the tool's working directory, or `undefined`
 * when none can be tied to the run.
 */
export function resolveToolAutomationRunDirs(
  runContext: AutomationRunContextTagMetadata,
  section: AutomationContentSection,
  dependencies: { sessionId?: string; workingDirectoryFullPath: string }
): AutomationRunDirs | undefined {
  const key = [
    dependencies.sessionId ?? '',
    runContext.runSessionId,
    runContext.automationId,
    runContext.automationUuid ?? '',
    section,
  ].join('\0');
  const now = Date.now();
  const cached = runDirsCache.get(key);
  if (
    cached !== undefined &&
    now - cached.resolvedAt < RUN_DIRS_CACHE_TTL_MS &&
    cached.dirs.scaffolds.every(({ sectionDir }) => fs.existsSync(sectionDir))
  ) {
    return cached.dirs;
  }
  const dirs = resolveAutomationRunDirs(runContext, section, {
    cwd: dependencies.workingDirectoryFullPath,
  });
  if (dirs !== undefined) {
    runDirsCache.delete(key);
    runDirsCache.set(key, { dirs, resolvedAt: now });
    while (runDirsCache.size > RUN_DIRS_CACHE_LIMIT) {
      const oldest = runDirsCache.keys().next().value;
      if (oldest === undefined) break;
      runDirsCache.delete(oldest);
    }
  }
  return dirs;
}

/**
 * Whether a write to `filePath` lands under `sectionDir` (one of the real
 * paths {@link resolveAutomationRunDirs} returns): checked for the path as
 * written and for the file it resolves to, so neither an alias into the
 * directory nor the directory's real path when its spelling is aliased can
 * dodge the run guard. Where a directory has more than one name (Windows,
 * macOS) both sides are also compared under their on-disk names, so a
 * short-name alias (`DAILY-~1\memory`) or a differently cased spelling
 * (`Daily-Report/memory`) of the directory cannot either. Paths are
 * compared the way the platform's filesystem compares names (case folded
 * on Windows only), and the directory itself does not count as inside.
 */
export function isWriteInsideAutomationSectionDir(
  filePath: string,
  sectionDir: string
): boolean {
  const resolved = resolveThroughAncestors(filePath);
  if (
    isPathDescendant(path.resolve(filePath), sectionDir) ||
    isPathDescendant(resolved, sectionDir)
  ) {
    return true;
  }
  const resolveOnDiskPath = resolveOnDiskPathForPlatform();
  if (resolveOnDiskPath === undefined) return false;
  return isPathDescendant(
    expandOnDiskNames(resolved, resolveOnDiskPath),
    expandOnDiskNames(sectionDir, resolveOnDiskPath)
  );
}

/** The automation directories whose `section` one spelling of a path lies under, outermost first. */
function automationDirsOfSectionCandidate(
  candidate: string,
  section: AutomationContentSection
): string[] {
  return [
    ...candidate.matchAll(AUTOMATION_DIRS_OF_SECTION_PATTERNS[section]),
  ].map((match) => candidate.slice(0, match.index + match[0].length));
}

/**
 * Every automation directory whose `section` a path lies under, outermost
 * first, from the lexical form when it tells, otherwise from the resolved
 * one; empty for a path under no automation's `section`. A scaffold kept
 * under another's `skills/` (a fixture of a skill) makes a file there both
 * automations' business, so a guard reads every one's state before
 * deciding.
 */
export function automationDirsOfSectionPath(
  filePath: string,
  section: AutomationContentSection
): string[] {
  const lexical = path.resolve(filePath);
  const fromLexical = automationDirsOfSectionCandidate(lexical, section);
  if (fromLexical.length > 0) return fromLexical;
  // Resolving reads the disk (realpath, lstat, readlink along the path), so
  // it is done only once the spelling has not told.
  const resolved = resolveThroughAncestors(filePath);
  return resolved === lexical
    ? []
    : automationDirsOfSectionCandidate(resolved, section);
}
/** Whether `candidate` (any form) resolves to a path beneath an automation directory. */
function isInsideAutomationDir(candidate: string): boolean {
  return INSIDE_AUTOMATION_DIR_PATTERN.test(resolveThroughAncestors(candidate));
}

/**
 * A dequoted word whose value the shell would still change (variable or
 * command substitution). Such a path cannot be resolved here, so the guard
 * treats the location as unknown rather than refusing on the literal text.
 */
function isUnresolvableWord(word: string): boolean {
  return /[$`]/.test(word);
}

/** `git clone` options that consume the following token when written without `=`. */
const GIT_CLONE_OPTIONS_WITH_VALUE = new Set([
  '-o',
  '--origin',
  '-b',
  '--branch',
  '-u',
  '--upload-pack',
  '--reference',
  '--reference-if-able',
  '--separate-git-dir',
  '--depth',
  '--shallow-since',
  '--shallow-exclude',
  '-j',
  '--jobs',
  '--template',
  '-c',
  '--config',
  '--filter',
  '--bundle-uri',
  '--server-option',
]);

/** `git worktree add` options that consume the following token. */
const GIT_WORKTREE_ADD_OPTIONS_WITH_VALUE = new Set(['-b', '-B', '--reason']);

/**
 * Positional arguments of a git subcommand, with options and their values
 * removed. Best-effort: an unknown option that takes a separate value leaves
 * that value in the positionals, which at worst points the check at the
 * wrong token; it never lets a real target path escape.
 */
function positionalArgs(
  args: readonly string[],
  optionsWithValue: ReadonlySet<string>
): string[] {
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (arg.startsWith('-')) {
      if (optionsWithValue.has(arg)) {
        index += 1;
      }
      continue;
    }
    positionals.push(arg);
  }
  return positionals;
}

/** The directory `git clone <repo>` creates when no target is given. */
function defaultCloneDirectory(repo: string): string {
  const trimmed = repo.replace(/[/\\]+$/, '').replace(/\.git$/, '');
  const lastSegment = trimmed.split(/[/\\:]/).pop() ?? trimmed;
  return lastSegment.replace(/\.git$/, '');
}

/**
 * The cwd git itself would use after applying the invocation's `-C`
 * selectors (each relative to the one before), or `undefined` when a
 * selector cannot be resolved.
 */
function resolveGitCwd(
  selectors: readonly string[],
  cwd: string
): string | undefined {
  let gitCwd = cwd;
  for (let index = 0; index < selectors.length; index += 1) {
    const selector = selectors[index];
    // `-C <dir>` arrives as two entries, `-C<dir>` as one.
    const target = selector === '-C' ? selectors[++index] : selector.slice(2);
    if (target === undefined || isUnresolvableWord(target)) {
      return undefined;
    }
    gitCwd = path.resolve(gitCwd, expandTilde(target));
  }
  return gitCwd;
}

/**
 * The on-disk directory a `git` invocation would create, when it is one of
 * the invocations that create a checkout: `git clone` and `git worktree add`.
 * `undefined` for every other invocation, and for a target the shell would
 * still expand.
 */
function resolveGitCheckoutTarget(
  argv: string[],
  cwd: string
): string | undefined {
  const invocation = parseGitInvocation(argv);
  if (invocation === undefined) {
    return undefined;
  }
  const gitCwd = resolveGitCwd(invocation.selectors, cwd);
  if (gitCwd === undefined) {
    return undefined;
  }

  let target: string | undefined;
  if (invocation.subcommand === 'clone') {
    const [repo, directory] = positionalArgs(
      invocation.args,
      GIT_CLONE_OPTIONS_WITH_VALUE
    );
    if (repo === undefined) return undefined;
    target = directory ?? defaultCloneDirectory(repo);
  } else if (
    invocation.subcommand === 'worktree' &&
    invocation.args[0] === 'add'
  ) {
    [target] = positionalArgs(
      invocation.args.slice(1),
      GIT_WORKTREE_ADD_OPTIONS_WITH_VALUE
    );
  }
  if (target === undefined || isUnresolvableWord(target)) {
    return undefined;
  }
  return path.resolve(gitCwd, expandTilde(target));
}

/**
 * Finds a `git clone` or `git worktree add` in `command` whose target lands
 * inside an automation directory (`~/.factory[-dev]/automations/<name>/`),
 * returning the offending invocation, or `undefined` when there is none.
 *
 * An automation run's cwd is its own scaffold directory, and the run prompt
 * tells the agent to keep persistent state under `memory/`, so a checkout
 * "that should survive between runs" naturally ends up there. The daemon
 * mirrors `memory/` and `skills/` to the cloud on every sync, and a repo
 * checkout (with `node_modules`, build output, `.git`) is orders of magnitude
 * past what that mirror is for. Repos belong in a `workingDirectory`
 * configured in HEARTBEAT.md, never in the scaffold.
 *
 * Follows `cd` invocations earlier in the same command so a relative target
 * after `cd ~/.factory/automations/x` is resolved from there. A `cd` or
 * target the shell would still expand (`cd "$DIR"`) makes the location
 * unknown, and unknown never refuses. Best-effort by design: the prompt rule
 * carries the same instruction, and this guard exists to catch the
 * straightforward case at the moment it is attempted.
 */
export function findAutomationDirCheckout(
  command: string,
  cwd: string
): string | undefined {
  let effectiveCwd: string | undefined = cwd;
  for (const {
    argv,
    hasUnprovenArgs,
  } of extractExecutableInvocationsWithContext(command).invocations) {
    const executable = path.basename(argv[0] ?? '').toLowerCase();
    if (executable === 'cd') {
      const target = argv.slice(1).find((arg) => !arg.startsWith('-')) ?? '~';
      effectiveCwd =
        effectiveCwd === undefined ||
        hasUnprovenArgs ||
        isUnresolvableWord(target)
          ? undefined
          : path.resolve(effectiveCwd, expandTilde(target));
      continue;
    }
    if (effectiveCwd === undefined || hasUnprovenArgs) {
      continue;
    }
    const target = resolveGitCheckoutTarget(argv, effectiveCwd);
    if (target !== undefined && isInsideAutomationDir(target)) {
      return argv.join(' ');
    }
  }
  return undefined;
}
