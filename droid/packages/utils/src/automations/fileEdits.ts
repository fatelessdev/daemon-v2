/**
 * Rules for editing the files of an automation's mirrored content sections,
 * `memory/` and `skills/`, addressed by automation-relative path
 * (`memory/notes.md`, `skills/triage/SKILL.md`). Pure, like
 * `./memoryEdits.ts`, whose text rules every file shares: every store (disk,
 * cloud) reads the current text, calls `applyAutomationFileEdit`, and
 * persists what it returns, so runs, users, the daemon, and the backend
 * resolve concurrent writes the same way.
 *
 * What differs between the sections is one table, `SECTION_POLICIES`: how
 * many files the sync carries, and whether the section is made of defined
 * directories. A skill is a directory `skills/<name>/` whose `SKILL.md` the
 * skill loader accepts (valid frontmatter, a name that is the directory's,
 * a prompt body): this module adds that rule on top of the text rules for
 * the one file it covers, and the digest a store checks before it moves or
 * deletes such a directory whole.
 */

import * as yaml from 'js-yaml';

import {
  AUTOMATION_CONTENT_SECTIONS,
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SECRETS_FILE,
  AUTOMATION_SKILL_FILE,
  AUTOMATION_SKILLS_DIR,
  MAX_AUTOMATION_MEMORY_FILE_READ_BYTES,
  MAX_AUTOMATION_SKILL_NAME_LENGTH,
  MAX_AUTOMATION_SKILL_PATH_LENGTH,
  MAX_SYNCED_AUTOMATION_MEMORY_FILES,
  MAX_SYNCED_AUTOMATION_SKILL_FILES,
  MAX_SYNCED_CONTENT_BYTES_PER_AUTOMATION,
  MAX_SYNCED_FILE_BYTES,
} from '@factory/common/automations';
import { MetaError } from '@factory/common/errors';

import { assertNever } from '../errors';
import { parseFrontmatter } from '../frontmatter/parseFrontmatter';
import {
  parseSkillFileContent,
  validateSkillDefinition,
} from '../frontmatter/parseSkillFrontmatter';
import { textSha256 } from '../security';
import { sanitizeSkillName } from '../skills/skillNames';
import { exceedsUtf8Bytes, utf8ByteLength } from '../text/unicode';
import {
  applyAutomationMemoryEdit,
  classifyAutomationMemoryPath,
  findAutomationMemoryPathCollision,
  isInvalidAutomationPathSegment,
  protectedNameKey,
  splitAutomationPath,
  splitAutomationRelativePath,
  sumAutomationMemoryInlineBytes,
} from './memoryEdits';

import type {
  AutomationDirectoryConflict,
  AutomationDirectoryDefinition,
  AutomationFileEditConflict,
  AutomationFileEditInput,
  AutomationFileEditOutcome,
  AutomationFilePath,
  AutomationFilePlan,
  AutomationFilePlanInput,
  AutomationFileStamp,
  AutomationMemoryEdit,
  AutomationMemoryLimitWarning,
  AutomationNewDirectoryFile,
  AutomationPlannedWrite,
  AutomationSectionPolicy,
  AutomationSkillFilePath,
  AutomationSkillFileValidation,
  AutomationStoredFiles,
  AutomationSyncedFileAccounting,
} from './types';
import type { AutomationContentSection } from '@factory/common/automations';

// =============================================================================
// Skill names and paths
// =============================================================================

/**
 * Whether `name` may name a skill directory the tools create: the loader's
 * own rule for a skill name (lowercase letters, digits, and hyphens, at
 * least one letter or digit), nothing `sanitizeSkillName` would change, so
 * the directory, the frontmatter `name`, and the ledger identity agree, no
 * longer than `MAX_AUTOMATION_SKILL_NAME_LENGTH`, and nothing the path
 * segment rule refuses (a Windows device name such as `con` or `nul`), so
 * the directory can be made on every Computer the mirror is restored to.
 * Existing directories under `skills/` are addressed more loosely (see
 * `classifyAutomationSkillPath`); this is the rule for a name a writer picks.
 */
export function isValidAutomationSkillName(name: string): boolean {
  return (
    /^[a-z0-9-]+$/.test(name) &&
    sanitizeSkillName(name) === name &&
    name.length <= MAX_AUTOMATION_SKILL_NAME_LENGTH &&
    !isInvalidAutomationPathSegment(name)
  );
}

/**
 * Whether `name` can address an existing skill directory: one path segment
 * with no separators, not a dot name, nothing a filesystem the mirror is
 * restored to would drop or mangle (a control character, a trailing period
 * or space, which Windows strips, a name too long for its disk:
 * `isInvalidAutomationPathSegment`), and nothing the mirror's doc id
 * encoding would mangle (a colon). The skill loader reads any such
 * directory, so the tools must be able to read and fix what the loader
 * reads.
 */
function isAddressableSkillDirectory(name: string): boolean {
  return (
    !name.startsWith('.') &&
    !/[/\\:]/.test(name) &&
    !isInvalidAutomationPathSegment(name) &&
    name === name.trim()
  );
}

/**
 * Whether `segment` is the skill file under one of the spellings a
 * case-insensitive filesystem would alias to it.
 */
function isSkillFileName(segment: string): boolean {
  return protectedNameKey(segment) === protectedNameKey(AUTOMATION_SKILL_FILE);
}

/**
 * Normalize the skill and path a caller gives for a skill file and say what
 * may be done with it. `path` is relative to the skill directory (`SKILL.md`,
 * `scripts/run.sh`); the automation-relative form `skills/<skill>/<path>` is
 * accepted too when it names the same skill, and `./` segments are dropped.
 * An omitted path names the skill file. The returned `path` is the posix
 * skill-relative form, with the skill file spelled `SKILL.md` whatever the
 * caller's case (the file a case-insensitive filesystem opens for
 * `skill.md`), so feeding it back addresses the same file and the SKILL.md
 * rule finds it. A skill-relative path that itself starts with
 * `skills/<skill>/` would be read as the automation-relative form, so the
 * only spelling that could reach such a file
 * (`skills/<skill>/skills/<skill>/...`) is `invalid` rather than silently
 * redirected, as the memory classifier does for `memory/memory/...`.
 *
 * `hidden` covers a secrets file at any depth, matching the sync, which
 * excludes it by basename everywhere so that host credentials are never
 * mirrored. `invalid` covers a skill name no directory can have, a path
 * `splitAutomationRelativePath` refuses (absolute, escaping, empty, with a
 * colon in it, or with a segment the memory classifier refuses), a path
 * that names another skill's file (`skills/<other>/...`), and a
 * skill-relative path longer than `MAX_AUTOMATION_SKILL_PATH_LENGTH`, the
 * bound every request and listing that carries a path keeps to, so a file
 * deeper than it is one no store lists or stamps rather than one a listing
 * names and a request cannot carry.
 */
export function classifyAutomationSkillPath(input: {
  skill: string;
  path?: string;
}): AutomationSkillFilePath {
  const skill = input.skill;
  const rawPath = input.path ?? AUTOMATION_SKILL_FILE;
  const invalid = { skill, path: rawPath, access: 'invalid' as const };
  if (!isAddressableSkillDirectory(skill)) return invalid;
  const segments = splitAutomationRelativePath(rawPath, [
    AUTOMATION_SKILLS_DIR,
    skill,
  ]);
  if (segments === undefined) return invalid;
  // `skills/<other>/...` names another skill's file, not a file nested in
  // this one under a `skills/` directory; it is a mistake to refuse, not a
  // path to create.
  if (segments.length > 2 && segments[0] === AUTOMATION_SKILLS_DIR) {
    return invalid;
  }
  if (segments.join('/').length > MAX_AUTOMATION_SKILL_PATH_LENGTH) {
    return invalid;
  }
  if (
    segments.some(
      (segment) =>
        protectedNameKey(segment) === protectedNameKey(AUTOMATION_SECRETS_FILE)
    )
  ) {
    return { skill, path: segments.join('/'), access: 'hidden' };
  }
  if (segments.length === 1 && isSkillFileName(segments[0] ?? '')) {
    return { skill, path: AUTOMATION_SKILL_FILE, access: 'editable' };
  }
  return { skill, path: segments.join('/'), access: 'editable' };
}

// =============================================================================
// Automation-relative paths
// =============================================================================

function isAutomationContentSection(
  segment: string
): segment is AutomationContentSection {
  return AUTOMATION_CONTENT_SECTIONS.some((section) => section === segment);
}

/**
 * Normalize the automation-relative path a caller gives for a file of a
 * mirrored section, or for a skill directory, and say what may be done with
 * it. The first segment names the section (`memory`, `skills`); the rest is
 * classified by that section's own rule (`classifyAutomationMemoryPath`,
 * `classifyAutomationSkillPath`), so a path reaches the same file through
 * this classifier as through the section's own API. `path` is relative to
 * the section (`notes.md`, `triage/SKILL.md`, `triage` for the skill
 * directory); `${section}/${path}` addresses the same file again.
 *
 * `kind` is `directory` for `skills/<name>` alone, the entity a store
 * creates, moves, and deletes whole; every other editable path is a file.
 * `memory/` has no defined directories, so `memory/notes` is a file named
 * `notes`. A path with no section, an unknown section, or a section alone
 * (`memory`, which a listing names and an edit cannot) is `invalid`.
 */
export function classifyAutomationFilePath(input: string): AutomationFilePath {
  const invalid = { path: input, access: 'invalid' as const };
  const segments = splitAutomationPath(input);
  if (segments === undefined) return invalid;
  const [section, ...rest] = segments;
  if (section === undefined || !isAutomationContentSection(section)) {
    return invalid;
  }
  if (rest.length === 0) return invalid;
  if (section === AUTOMATION_MEMORY_DIR) {
    const classified = classifyAutomationMemoryPath(input);
    if (classified.access === 'invalid') return invalid;
    return classified.access === 'editable'
      ? { section, path: classified.path, access: 'editable', kind: 'file' }
      : { section, path: classified.path, access: classified.access };
  }
  const [skill = '', ...skillPath] = rest;
  const classified = classifyAutomationSkillPath({
    skill,
    ...(skillPath.length === 0 ? {} : { path: input }),
  });
  if (classified.access === 'invalid') return invalid;
  if (skillPath.length === 0) {
    return { section, path: skill, access: 'editable', kind: 'directory' };
  }
  const path = `${skill}/${classified.path}`;
  return classified.access === 'editable'
    ? { section, path, access: 'editable', kind: 'file' }
    : { section, path, access: classified.access };
}

// =============================================================================
// The SKILL.md rule
// =============================================================================

/**
 * Whether `content` is a SKILL.md the skill loader accepts, and what it
 * declares. The rule is the loader's own (`SkillFrontmatterSchema`, then
 * `validateSkillDefinition`), so a skill this accepts is one a run loads,
 * under the frontmatter `name`, whatever directory it sits in.
 */
export function validateAutomationSkillFile(
  content: string
): AutomationSkillFileValidation {
  const { validated, systemPrompt } = parseSkillFileContent(content);
  if (!validated.success) {
    return {
      ok: false,
      errors: validated.error.issues.map((issue) => {
        const where = issue.path.length > 0 ? issue.path.join('.') : '<root>';
        return `${where}: ${issue.message}`;
      }),
    };
  }
  const { errors } = validateSkillDefinition({
    metadata: validated.data,
    systemPrompt,
    frontmatterIssues: [],
  });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    name: validated.data.name,
    description: validated.data.description,
  };
}

/**
 * The rule that holds a skill's frontmatter `name` to its directory name:
 * the directory is how the tools address the skill, the name is what runs
 * invoke it by, and the two are chosen together on create and move.
 */
function describeNameRule(directory: string, found: string): string {
  return `name: must be "${directory}", the skill's directory name (found "${found}"); move the skill to change the name runs invoke it by`;
}

/**
 * Whether `content` is a SKILL.md the loader accepts under the directory
 * `name`: valid, and named `name`. The rule for a SKILL.md written whole
 * into a directory chosen with it (a create, a move).
 */
export function validateNewAutomationSkillFile(
  content: string,
  name: string
): AutomationSkillFileValidation {
  const validation = validateAutomationSkillFile(content);
  if (!validation.ok || validation.name === name) return validation;
  return { ok: false, errors: [describeNameRule(name, validation.name)] };
}

/**
 * `content` with its frontmatter `name` set to `name`: the frontmatter is
 * read as the loader reads it (`parseFrontmatter`, its fallback parser
 * included) and written back as YAML, as the automation loader rewrites
 * HEARTBEAT.md fields, with the body kept as it was. `undefined` when
 * there is no frontmatter `name` to set, which the stores report as an
 * invalid skill rather than guess at.
 */
export function setAutomationSkillFileName(
  content: string,
  name: string
): string | undefined {
  const { metadata, body } = parseFrontmatter(content);
  if (!('name' in metadata)) return undefined;
  const frontmatter = yaml
    .dump({ ...metadata, name }, { lineWidth: -1 })
    .trimEnd();
  return `---\n${frontmatter}\n---\n${body}`;
}

// =============================================================================
// Section policies
// =============================================================================

/**
 * What differs between the two mirrored sections, in one place. `memory/`
 * is a tree of plain files with the daemon's own at its root (which the
 * memory classifier keeps read-only); `skills/` is a flat set of defined
 * directories, each a skill the loader reads by its `SKILL.md`, which the
 * engine validates (`applyAutomationFileEdit`) and a store creates, moves,
 * and deletes whole. Every other rule, the text rules and the path rules
 * among them, is the same for both.
 */
const SECTION_POLICIES = {
  [AUTOMATION_MEMORY_DIR]: {
    maxSyncedFiles: MAX_SYNCED_AUTOMATION_MEMORY_FILES,
    directoryDefinition: null,
  },
  [AUTOMATION_SKILLS_DIR]: {
    maxSyncedFiles: MAX_SYNCED_AUTOMATION_SKILL_FILES,
    directoryDefinition: {
      fileName: AUTOMATION_SKILL_FILE,
      isValidName: isValidAutomationSkillName,
      validate: validateNewAutomationSkillFile,
      rename: setAutomationSkillFileName,
    },
  },
} satisfies Record<AutomationContentSection, AutomationSectionPolicy>;

/** The policy of `section`, typed to it: a store that names the skills section gets its directory definition without a null check. */
export function automationSectionPolicy<S extends AutomationContentSection>(
  section: S
): (typeof SECTION_POLICIES)[S] {
  return SECTION_POLICIES[section];
}

/**
 * The directory `path` (section-relative) sits in and the definition it is
 * held to, when the section is made of defined directories and the path
 * is that directory's defining file (`triage/SKILL.md`); `undefined` for
 * every other file, which the text rules alone cover.
 */
function definingFileOf(
  section: AutomationContentSection,
  path: string
):
  | { directory: string; definition: AutomationDirectoryDefinition }
  | undefined {
  const definition = SECTION_POLICIES[section].directoryDefinition;
  if (definition === null) return undefined;
  const slash = path.indexOf('/');
  if (slash === -1 || path.slice(slash + 1) !== definition.fileName) {
    return undefined;
  }
  return { directory: path.slice(0, slash), definition };
}

function invalidSkill(
  current: string | undefined,
  errors: readonly string[]
): AutomationFileEditConflict {
  return {
    kind: 'conflict',
    reason: 'invalid_skill',
    detail: errors.join('; '),
    current,
  };
}

/**
 * Why a SKILL.md edited in place is refused, or none: the result must be a
 * SKILL.md the loader accepts, like a `*.json` memory file must still
 * parse, and the edit may not move the frontmatter `name` away from the
 * directory name `expectedName`. Both are "did not break it" rules, as the
 * JSON rule is: a SKILL.md the loader already refuses may be edited toward
 * a valid one in steps, and a skill whose name already differs from its
 * directory (one the loader reads under that other name) may be edited as
 * long as the edit does not change the name again. A new file, and a write
 * of the whole file, must satisfy both outright.
 */
function skillFileEditProblems({
  current,
  result,
  expectedName,
  whole,
}: {
  current: string | undefined;
  result: string;
  expectedName: string;
  /** Whether the caller gave the whole text (a `write`, a new file). */
  whole: boolean;
}): string[] {
  const after = validateAutomationSkillFile(result);
  const before =
    current === undefined ? undefined : validateAutomationSkillFile(current);
  if (!after.ok) {
    const brokeLoadingFile = whole || before === undefined || before.ok;
    return brokeLoadingFile ? after.errors : [];
  }
  if (after.name === expectedName) return [];
  const keptName = before?.ok === true && before.name === after.name;
  return keptName ? [] : [describeNameRule(expectedName, after.name)];
}

/**
 * Apply one edit to the current text of a file of a mirrored section
 * (`current` is `undefined` when the file does not exist) and return what
 * the store should persist. The text and `*.json` rules are
 * `applyAutomationMemoryEdit`'s for every file, including the sha256 rule
 * of a whole-file write and a delete and the large-file rule of a write.
 * For a skill's own `SKILL.md` (`skills/<name>/SKILL.md`) the SKILL.md rule
 * applies on top (`skillFileEditProblems`): an edit whose result the loader
 * refuses, or that moves the frontmatter `name` away from the directory
 * name, is refused as `invalid_skill` with the errors in `detail`, so the
 * caller can fix its text. Deleting `SKILL.md` is refused too: a skill
 * directory without it is no skill, so a skill is removed whole by a
 * store's directory delete. A `SKILL.md` deeper in the skill is a
 * supporting file: the loader never descends into a directory that holds a
 * skill file.
 *
 * `path` is relative to the section, as `classifyAutomationFilePath`
 * reports it.
 */
export function applyAutomationFileEdit(
  input: AutomationFileEditInput
): AutomationFileEditOutcome {
  const { section, path, current, edit } = input;
  const defining = definingFileOf(section, path);
  if (defining === undefined) {
    return applyAutomationMemoryEdit({ path, current, edit });
  }
  const { directory, definition } = defining;
  if (edit.kind === 'delete') {
    return invalidSkill(current, [
      `${definition.fileName} cannot be deleted on its own; delete the whole skill instead.`,
    ]);
  }
  const problemsOf = (result: string, whole: boolean) =>
    skillFileEditProblems({
      current,
      result,
      expectedName: directory,
      whole,
    });
  if (edit.kind === 'write') {
    const own = problemsOf(edit.content, true);
    if (own.length > 0) return invalidSkill(current, own);
  }
  const outcome = applyAutomationMemoryEdit({ path, current, edit });
  if (outcome.kind !== 'applied' || outcome.content === undefined) {
    return outcome;
  }
  const problems = problemsOf(outcome.content, edit.kind === 'write');
  return problems.length === 0 ? outcome : invalidSkill(current, problems);
}

// =============================================================================
// Whole-directory operations: the directory's digest
// =============================================================================

/**
 * The sha256 of a directory as its text files stand (lower-case hex): the
 * digest of the sorted `<path>\n<sha256>\n` lines of `stamps`, so two
 * listings of the same files agree whatever order the store walked them
 * in. The listing and every file read report it, and a move or a delete of
 * the directory names it as its `baseSha256`: the store computes it again
 * under its lock and refuses the operation when it differs, so a file
 * another writer added, changed, or removed since stops the operation the
 * way a stale sha256 stops a write. A file that is not UTF-8 text, or is
 * past the read bound, has no stamp and no part in the digest; a delete is
 * refused over such a file on its own.
 */
export function automationDirectoryDigest(
  stamps: ReadonlyArray<Pick<AutomationFileStamp, 'path' | 'sha256'>>
): string {
  const lines = stamps
    .map((stamp) => `${stamp.path}\n${stamp.sha256}\n`)
    .sort();
  return textSha256(lines.join(''));
}

// =============================================================================
// Whole-directory operations: the decisions every store shares
// =============================================================================

/**
 * Why a move or a delete may not go ahead on the directory's files as they
 * stand (`stamps`), or `undefined` when it may: the caller's `baseSha256`
 * must be the digest of the directory's text files now
 * (`automationDirectoryDigest`), the one the listing and every file read
 * report, so a file another caller added, changed, or removed since stops
 * the operation the way a stale sha256 stops a write, whoever the caller
 * is. Every store, disk or cloud, refuses with this one wording.
 */
function describeStaleAutomationDirectoryDigest(
  stamps: ReadonlyArray<Pick<AutomationFileStamp, 'path' | 'sha256'>>,
  baseSha256: string
): string | undefined {
  if (baseSha256.toLowerCase() !== automationDirectoryDigest(stamps)) {
    return "The directory's files are not the ones baseSha256 covers: a file changed, was added, or was removed since the directory was read.";
  }
  return undefined;
}

/** The directory definition of `section`, which a directory operation needs; `memory/` has none. */
function directoryDefinitionOf(
  section: AutomationContentSection
): AutomationDirectoryDefinition | undefined {
  return SECTION_POLICIES[section].directoryDefinition ?? undefined;
}

/**
 * Decide a create of the defined directory `name` of `section` from
 * `files`, each a path relative to the new directory with its text, already
 * distinct and classified by the store. The defining file (`SKILL.md`) must
 * be among them and must be one the loader accepts under the directory
 * name, so the directory, the frontmatter `name`, and the name runs invoke
 * the skill by agree; every file is held to the text rules of its path
 * (`applyAutomationFileEdit` as a write of a new file). Every file is
 * decided before any is written, so a refused one leaves no partial
 * directory behind. Returns the texts to write, or the conflict with the
 * section-relative path it is about.
 */
export function decideAutomationDirectoryCreate(
  section: AutomationContentSection,
  name: string,
  files: ReadonlyArray<AutomationNewDirectoryFile>
):
  | { kind: 'create'; files: AutomationNewDirectoryFile[] }
  | AutomationDirectoryConflict {
  const definition = directoryDefinitionOf(section);
  if (definition === undefined) {
    throw new MetaError(
      'The section holds no directories a store creates whole',
      { reason: section }
    );
  }
  const definingFile = files.find((file) => file.path === definition.fileName);
  if (definingFile === undefined) {
    return {
      kind: 'conflict',
      path: name,
      reason: 'invalid_skill',
      detail: `${definition.fileName} is required among the files of a new skill.`,
    };
  }
  const validation = definition.validate(definingFile.content, name);
  if (!validation.ok) {
    return {
      kind: 'conflict',
      path: `${name}/${definition.fileName}`,
      reason: 'invalid_skill',
      detail: validation.errors.join('; '),
    };
  }
  const writes: AutomationNewDirectoryFile[] = [];
  for (const file of files) {
    const outcome = applyAutomationFileEdit({
      section,
      path: `${name}/${file.path}`,
      current: undefined,
      edit: { kind: 'write', content: file.content },
    });
    if (outcome.kind === 'conflict') {
      return {
        kind: 'conflict',
        path: `${name}/${file.path}`,
        reason: outcome.reason,
        ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
      };
    }
    // A write of a new file is never `unchanged`, and never deletes.
    if (outcome.kind === 'applied' && outcome.content !== undefined) {
      writes.push({ path: file.path, content: outcome.content });
    }
  }
  return { kind: 'create', files: writes };
}

/**
 * Decide a move of the defined directory `name` of `section` to `newName`,
 * from its text files as they stand (`stamps`) and the text of its
 * defining file (`undefined` when the directory has none the store can
 * read as text, which the store reports on its own before deciding). The
 * caller's `baseSha256` must be the directory's digest
 * (`changed_since_read`, with the files). The defining file's declared
 * name moves with the directory (`AutomationDirectoryDefinition.rename`),
 * and the result must be one the loader accepts under the new name
 * (`invalid_skill`) and one a store can read back (`too_large`), as an edit
 * with that result is held to. Returns the rewritten defining file, when
 * there is one, or the conflict.
 */
export function decideAutomationDirectoryMove(
  section: AutomationContentSection,
  name: string,
  newName: string,
  stamps: readonly AutomationFileStamp[],
  definingFile: string | undefined,
  baseSha256: string
): { kind: 'move'; definingFile?: string } | AutomationDirectoryConflict {
  const definition = directoryDefinitionOf(section);
  if (definition === undefined) {
    throw new MetaError(
      'The section holds no directories a store moves whole',
      { reason: section }
    );
  }
  const stale = describeStaleAutomationDirectoryDigest(stamps, baseSha256);
  if (stale !== undefined) {
    return {
      kind: 'conflict',
      path: name,
      reason: 'changed_since_read',
      detail: stale,
      files: [...stamps],
    };
  }
  if (definingFile === undefined) return { kind: 'move' };
  const definingFilePath = `${name}/${definition.fileName}`;
  const renamed = definition.rename(definingFile, newName);
  const validation =
    renamed === undefined
      ? {
          ok: false as const,
          errors: [
            `${definition.fileName} has no "name" in its frontmatter to rename`,
          ],
        }
      : definition.validate(renamed, newName);
  if (!validation.ok || renamed === undefined) {
    return {
      kind: 'conflict',
      path: definingFilePath,
      reason: 'invalid_skill',
      detail: validation.ok ? '' : validation.errors.join('; '),
      files: [...stamps],
    };
  }
  // The edit rules refuse a result no store could read back; a longer name
  // grows a SKILL.md at the bound past it, and the store could then neither
  // read, edit, move nor delete the skill.
  if (exceedsUtf8Bytes(renamed, MAX_AUTOMATION_MEMORY_FILE_READ_BYTES)) {
    return {
      kind: 'conflict',
      path: definingFilePath,
      reason: 'too_large',
      files: [...stamps],
    };
  }
  return { kind: 'move', definingFile: renamed };
}

/**
 * Decide a delete of the directory `name` whole, from its text files as
 * they stand: the caller's `baseSha256` must be their digest
 * (`changed_since_read`, with the files), so a file another writer added
 * or changed is never deleted unseen. A file the store cannot read as text
 * has no part in the digest and is the store's to refuse before deciding.
 */
export function decideAutomationDirectoryDelete(
  name: string,
  stamps: readonly AutomationFileStamp[],
  baseSha256: string
): { kind: 'delete' } | AutomationDirectoryConflict {
  const stale = describeStaleAutomationDirectoryDigest(stamps, baseSha256);
  if (stale !== undefined) {
    return {
      kind: 'conflict',
      path: name,
      reason: 'changed_since_read',
      detail: stale,
      files: [...stamps],
    };
  }
  return { kind: 'delete' };
}

// =============================================================================
// One operation on the files a store holds (the cloud copies)
// =============================================================================

/**
 * The key under which two section-relative paths are one file on a
 * case-insensitive filesystem the mirror may be restored to (macOS,
 * Windows): `protectedNameKey` per segment.
 */
function caseFoldedAutomationPathKey(path: string): string {
  return path.split('/').map(protectedNameKey).join('/');
}

/** The files of the directory `name` among `files`, by path relative to the directory. */
function filesOfDirectory(
  files: AutomationStoredFiles,
  name: string
): Map<string, string | undefined> {
  const prefix = `${name}/`;
  const held = new Map<string, string | undefined>();
  for (const [path, content] of files) {
    if (path.startsWith(prefix)) held.set(path.slice(prefix.length), content);
  }
  return held;
}

/** The directory among `files` spelled as `name` under another case or Unicode form, which a case-insensitive disk would merge with it; `undefined` when there is none. */
function aliasedDirectoryOf(
  files: AutomationStoredFiles,
  name: string
): string | undefined {
  const key = protectedNameKey(name);
  for (const path of files.keys()) {
    const directory = path.slice(0, path.indexOf('/'));
    if (directory !== name && protectedNameKey(directory) === key) {
      return directory;
    }
  }
  return undefined;
}

/** Every file with text, stamped and sorted by path; a file held by name and size only has no text to stamp. */
function stampStoredFiles(
  files: ReadonlyMap<string, string | undefined>,
  hash: (text: string) => string
): AutomationFileStamp[] {
  const stamps: AutomationFileStamp[] = [];
  for (const [path, content] of files) {
    if (content === undefined) continue;
    stamps.push({
      path,
      sha256: hash(content),
      sizeBytes: utf8ByteLength(content),
    });
  }
  return stamps.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  );
}

/** The `directory_exists` conflict of the operation on `path` for the directory `target` (created or moved to), worded as the disk store words it, automation-relative. */
function directoryExistsConflict(
  section: AutomationContentSection,
  path: string,
  target: string,
  alias?: string
): Extract<AutomationFilePlan, { kind: 'conflict' }> {
  return {
    kind: 'conflict',
    path,
    reason: 'directory_exists',
    detail:
      alias === undefined
        ? `${section}/${target}/ already exists.`
        : `${section}/${alias}/ already exists, which is ${section}/${target} under another spelling.`,
  };
}

/** A write past the per-file cap would sync by name and size only and lose the edit. */
function tooLargeToStore(path: string, content: string): boolean {
  return utf8ByteLength(content) > MAX_SYNCED_FILE_BYTES;
}

function planStoredFileEdit(
  input: AutomationFilePlanInput,
  edit: AutomationMemoryEdit
): AutomationFilePlan {
  const { target, files, occupiedPaths } = input;
  const { section, path } = target;
  const definition = directoryDefinitionOf(section);
  if (definition !== undefined) {
    // A file of a directory that does not exist is not created on its own:
    // the directory is created whole, with its defining file.
    const directory = path.slice(0, path.indexOf('/'));
    if (filesOfDirectory(files, directory).size === 0) {
      return { kind: 'conflict', path, reason: 'directory_not_found' };
    }
  }
  const current = files.get(path);
  if (files.has(path) && current === undefined) {
    return { kind: 'refused', reason: 'content_not_synced', path };
  }
  if (!files.has(path) && edit.kind !== 'delete') {
    // A new file is compared with the section's as a case-insensitive disk
    // would, spelling for spelling: one of them under another case, in a
    // directory spelled otherwise, or where one would have to be a
    // directory for the other, cannot be restored next to it.
    const collision = findAutomationMemoryPathCollision(path, [
      ...files.keys(),
      ...(occupiedPaths ?? []),
    ]);
    if (collision !== undefined) {
      return { kind: 'refused', reason: 'path_collision', path };
    }
  }
  const outcome = applyAutomationFileEdit({ section, path, current, edit });
  if (outcome.kind === 'unchanged') return { kind: 'unchanged', path };
  if (outcome.kind === 'conflict') {
    return {
      kind: 'conflict',
      path,
      reason: outcome.reason,
      ...(outcome.matches === undefined ? {} : { matches: outcome.matches }),
      ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
      ...(current === undefined ? {} : { current }),
    };
  }
  if (outcome.content === undefined) {
    return { kind: 'applied', path, writes: [], removes: [path] };
  }
  if (tooLargeToStore(path, outcome.content)) {
    return { kind: 'refused', reason: 'too_large', path };
  }
  return {
    kind: 'applied',
    path,
    writes: [{ path, content: outcome.content }],
    removes: [],
    file: { content: outcome.content },
  };
}

function planStoredDirectoryCreate(
  input: AutomationFilePlanInput,
  newFiles: ReadonlyArray<AutomationNewDirectoryFile>
): AutomationFilePlan {
  const { target, files, occupiedPaths, sha256: hash } = input;
  const { section, path: name } = target;
  const definition = directoryDefinitionOf(section);
  if (definition === undefined || target.kind !== 'directory') {
    return { kind: 'refused', reason: 'invalid_operation', path: name };
  }
  if (!definition.isValidName(name)) {
    return { kind: 'refused', reason: 'invalid_name', path: name };
  }
  // Each new file is classified as a file of the directory, and the files
  // are distinct under any case, since a case-insensitive filesystem would
  // hold only one of two spellings.
  const seen = new Set<string>();
  const classifiedFiles: AutomationNewDirectoryFile[] = [];
  for (const file of newFiles) {
    const classified = classifyAutomationFilePath(
      `${section}/${name}/${file.path}`
    );
    if (classified.access !== 'editable' || classified.kind !== 'file') {
      return { kind: 'refused', reason: 'invalid_operation', path: file.path };
    }
    const relative = classified.path.slice(name.length + 1);
    const key = caseFoldedAutomationPathKey(relative);
    if (seen.has(key)) {
      return { kind: 'refused', reason: 'duplicate_path', path: relative };
    }
    seen.add(key);
    classifiedFiles.push({ path: relative, content: file.content });
  }
  if (filesOfDirectory(files, name).size > 0) {
    return directoryExistsConflict(section, name, name);
  }
  const alias = aliasedDirectoryOf(files, name);
  if (alias !== undefined) {
    return directoryExistsConflict(section, name, name, alias);
  }
  const decided = decideAutomationDirectoryCreate(
    section,
    name,
    classifiedFiles
  );
  if (decided.kind === 'conflict') return decided;
  // The paths a new file may not collide with, compared as a
  // case-insensitive disk would: the ones the store holds under the name
  // that no operation addresses, and the files given before it.
  const held = [...(occupiedPaths ?? [])];
  const writes: AutomationPlannedWrite[] = [];
  for (const file of decided.files) {
    const full = `${name}/${file.path}`;
    if (findAutomationMemoryPathCollision(full, held) !== undefined) {
      return { kind: 'refused', reason: 'path_collision', path: full };
    }
    held.push(full);
    if (tooLargeToStore(full, file.content)) {
      return { kind: 'refused', reason: 'too_large', path: full };
    }
    writes.push({ path: full, content: file.content });
  }
  return {
    kind: 'applied',
    path: name,
    writes,
    removes: [],
    files: stampStoredFiles(
      new Map(decided.files.map((file) => [file.path, file.content])),
      hash
    ),
  };
}

function planStoredDirectoryMove(
  input: AutomationFilePlanInput,
  destination: string,
  baseSha256: string
): AutomationFilePlan {
  const { target, files, sha256: hash } = input;
  const { section, path: name } = target;
  const definition = directoryDefinitionOf(section);
  if (definition === undefined || target.kind !== 'directory') {
    return { kind: 'refused', reason: 'invalid_operation', path: name };
  }
  const classified = classifyAutomationFilePath(destination);
  if (
    classified.access !== 'editable' ||
    classified.kind !== 'directory' ||
    classified.section !== section
  ) {
    return { kind: 'refused', reason: 'invalid_name', path: destination };
  }
  const newName = classified.path;
  if (!definition.isValidName(newName)) {
    return { kind: 'refused', reason: 'invalid_name', path: destination };
  }
  if (name === newName) return { kind: 'unchanged', path: name };
  const held = filesOfDirectory(files, name);
  if (held.size === 0) {
    return { kind: 'conflict', path: name, reason: 'directory_not_found' };
  }
  if (filesOfDirectory(files, newName).size > 0) {
    return directoryExistsConflict(section, name, newName);
  }
  const alias = aliasedDirectoryOf(files, newName);
  if (alias !== undefined && alias !== name) {
    return directoryExistsConflict(section, name, newName, alias);
  }
  const stamps = stampStoredFiles(held, hash);
  const definingFile = held.get(definition.fileName);
  // The rename rewrites the declared name, which a file held by name and
  // size only has no text for.
  if (held.has(definition.fileName) && definingFile === undefined) {
    return {
      kind: 'refused',
      reason: 'content_not_synced',
      path: `${name}/${definition.fileName}`,
    };
  }
  const decided = decideAutomationDirectoryMove(
    section,
    name,
    newName,
    stamps,
    definingFile,
    baseSha256
  );
  if (decided.kind === 'conflict') return decided;
  const after = new Map(held);
  if (decided.definingFile !== undefined) {
    if (tooLargeToStore(definition.fileName, decided.definingFile)) {
      return {
        kind: 'refused',
        reason: 'too_large',
        path: `${name}/${definition.fileName}`,
      };
    }
    after.set(definition.fileName, decided.definingFile);
  }
  return {
    kind: 'applied',
    path: newName,
    writes: [...after].map(([path, content]) => ({
      path: `${newName}/${path}`,
      content,
    })),
    removes: [...held.keys()].map((path) => `${name}/${path}`),
    files: stampStoredFiles(after, hash),
  };
}

function planStoredDirectoryDelete(
  input: AutomationFilePlanInput,
  baseSha256: string
): AutomationFilePlan {
  const { target, files, sha256: hash } = input;
  const { path: name } = target;
  const held = filesOfDirectory(files, name);
  if (held.size === 0) return { kind: 'unchanged', path: name };
  const stamps = stampStoredFiles(held, hash);
  const decided = decideAutomationDirectoryDelete(name, stamps, baseSha256);
  if (decided.kind === 'conflict') return decided;
  // A file held by name and size only has no text in the digest, so no
  // caller can show it read the file; the directory is deleted by hand, as
  // the disk store refuses a directory holding a file it cannot read as
  // text.
  const unsynced = [...held.keys()]
    .filter((path) => held.get(path) === undefined)
    .sort()[0];
  if (unsynced !== undefined) {
    return {
      kind: 'refused',
      reason: 'content_not_synced',
      path: `${name}/${unsynced}`,
    };
  }
  return {
    kind: 'applied',
    path: name,
    writes: [],
    removes: [...held.keys()].map((path) => `${name}/${path}`),
    files: [],
  };
}

/**
 * Decide one operation on the files a store holds for a section, so every
 * store that keeps a section as a set of named texts (the cloud copy in
 * Firestore or Prem) applies the rules the disk store applies
 * (`applyAutomationFileOperation` in daemon-core): a file edit is
 * `applyAutomationFileEdit`'s, and goes to no skill directory that does not
 * exist (`directory_not_found`); a create must carry a `SKILL.md` the
 * loader accepts under the name and is refused when the directory exists
 * (`directory_exists`), under another spelling too; a move is refused when
 * the destination exists, sets the declared name, and moves every file; a
 * move or delete is refused unless its `baseSha256` is the digest of the
 * directory's text files as they stand (`changed_since_read`, with the
 * files). A file held by name and size only cannot be edited or renamed,
 * and a directory holding one cannot be deleted whole
 * (`content_not_synced`); a write past the per-file cap is refused
 * (`too_large`), since the mirror would hold it by name and size only and
 * lose the edit. The operation must fit the path (`invalid_operation`), a
 * new or moved directory's name must be one the loader accepts
 * (`invalid_name`), and a create's files must be distinct
 * (`duplicate_path`).
 */
export function planAutomationFileOperation(
  input: AutomationFilePlanInput
): AutomationFilePlan {
  const { target, operation } = input;
  switch (operation.kind) {
    case 'create':
      return planStoredDirectoryCreate(input, operation.files);
    case 'move':
      return planStoredDirectoryMove(
        input,
        operation.destination,
        operation.baseSha256
      );
    case 'delete':
      if (target.kind === 'directory') {
        return planStoredDirectoryDelete(input, operation.baseSha256);
      }
      return planStoredFileEdit(input, operation);
    case 'replace':
    case 'write':
    case 'append':
      if (target.kind !== 'file') {
        return {
          kind: 'refused',
          reason: 'invalid_operation',
          path: target.path,
        };
      }
      return planStoredFileEdit(input, operation);
    default:
      return assertNever(operation);
  }
}
// =============================================================================
// Sync limit warnings
// =============================================================================

/**
 * Which sync limits a content section is over after an edit. Warnings never
 * block an edit: the file is on disk either way, the warning says what the
 * cloud mirror will leave out. An oversized file syncs metadata only, and so
 * does a binary one, so neither counts toward the content budget; a section
 * past its file cap (`SECTION_POLICIES`) is left out of the sync entirely.
 * The content budget is one for the automation and the sync charges
 * `memory/` to it first, so the skills section counts the memory bytes
 * already charged before the budget is compared, and the memory section's
 * budget warning is a lower bound. A warning about `memory/`, the first
 * section to carry these, names no section.
 *
 * @param files - The files the sync would carry, with their sizes; `binary`
 *   marks a file whose content the sync never inlines
 * @param fileCount - Every regular file under the section as the sync counts
 *   them, before it excludes `secrets.json`
 * @param alreadyChargedBytes - The inline bytes of `memory/` the sync
 *   charges to the budget before any skill file
 *   (`sumAutomationMemoryInlineBytes`)
 */
export function collectAutomationSectionLimitWarnings(
  section: AutomationContentSection,
  files: ReadonlyArray<AutomationSyncedFileAccounting>,
  fileCount: number = files.length,
  alreadyChargedBytes = 0
): AutomationMemoryLimitWarning[] {
  const tag = section === AUTOMATION_MEMORY_DIR ? {} : { section };
  const warnings: AutomationMemoryLimitWarning[] = [];
  for (const file of files) {
    if (file.sizeBytes > MAX_SYNCED_FILE_BYTES) {
      warnings.push({
        kind: 'file_too_large',
        path: file.path,
        bytes: file.sizeBytes,
        limitBytes: MAX_SYNCED_FILE_BYTES,
        ...tag,
      });
    }
  }
  const limit = SECTION_POLICIES[section].maxSyncedFiles;
  if (fileCount > limit) {
    warnings.push({ kind: 'too_many_files', count: fileCount, limit, ...tag });
  }
  const inlineBytes =
    alreadyChargedBytes + sumAutomationMemoryInlineBytes(files);
  if (inlineBytes > MAX_SYNCED_CONTENT_BYTES_PER_AUTOMATION) {
    warnings.push({
      kind: 'content_budget_exceeded',
      bytes: inlineBytes,
      limitBytes: MAX_SYNCED_CONTENT_BYTES_PER_AUTOMATION,
      ...tag,
    });
  }
  return warnings;
}

/**
 * The sync limits `memory/` is over; see
 * {@link collectAutomationSectionLimitWarnings}. The memory stores' spelling.
 *
 * @param fileCount - Defaults to `files.length`
 */
export function collectAutomationMemoryLimitWarnings(
  files: ReadonlyArray<AutomationSyncedFileAccounting>,
  fileCount: number = files.length
): AutomationMemoryLimitWarning[] {
  return collectAutomationSectionLimitWarnings(
    AUTOMATION_MEMORY_DIR,
    files,
    fileCount
  );
}
