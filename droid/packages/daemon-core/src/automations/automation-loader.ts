/**
 * Automation loader for daemon-core.
 *
 * This module provides the daemon-side automation discovery and loading
 * capabilities. It re-exports the core discovery primitives from droid-core
 * and adds daemon-specific functionality for managing automation state.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import * as yaml from 'js-yaml';

import {
  AUTOMATION_HEARTBEAT_FILE,
  AUTOMATION_SCAFFOLD_BUILD_DIR_PREFIX,
  AUTOMATION_VISUAL_FILE,
  AUTOMATION_VISUAL_PLACEHOLDER_TEXT,
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_REPORTS_DIR,
  AUTOMATION_SECRETS_FILE,
  AUTOMATION_SKILL_FILE,
  AUTOMATION_SKILLS_DIR,
  AUTOMATION_STATE_FILE,
  AutomationsHeartbeatSchema,
  type AutomationDescriptor,
  type AutomationDiscoveryResult,
  type AutomationsHeartbeat,
  type ValidAutomationDescriptor,
} from '@factory/common/automations';
import {
  getAutomationsPath,
  parseAutomationIdFromState,
} from '@factory/droid-core/automations';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isPathEqualOrDescendant } from '@factory/runtime/shell/path-comparison';
import {
  buildAutomationSlug,
  buildDisambiguatedAutomationSlug,
} from '@factory/utils/automations';
import { isErrnoException } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  setAutomationStateTemplateMark,
  writeAutomationState,
  writeAutomationStateIdentity,
} from './automation-state';
import {
  ensureRegularDirectoryChain,
  lstatIfExists,
  sha256Hex,
  writeTextFileAtomic,
} from './memory-files';

import type {
  CreateAutomationScaffoldOptions,
  MutateAutomationHeartbeatOptions,
  ReconcileAutomationHeartbeatConfig,
} from './types';
import type {
  AutomationScaffoldSkill,
  AutomationScaffoldSkillFile,
} from '@factory/droid-sdk-core/protocol/daemon';

// =============================================================================
// File System Helpers
// =============================================================================

async function ensureDirectory(dirPath: string): Promise<void> {
  await fs.promises.mkdir(dirPath, { recursive: true });
}

const EXCLUDED_MIRRORED_FILE_BASENAMES = new Set([AUTOMATION_SECRETS_FILE]);

/**
 * Resolve `relativePath` against `baseDir`, returning null unless the result
 * lands strictly inside `baseDir`. Rejects empty and absolute inputs.
 */
function resolveContainedPath(
  baseDir: string,
  relativePath: string
): string | null {
  if (!relativePath || path.isAbsolute(relativePath)) {
    return null;
  }
  const resolvedBase = path.resolve(baseDir);
  const resolved = path.resolve(resolvedBase, relativePath);
  if (
    resolved === resolvedBase ||
    !isPathEqualOrDescendant(resolved, resolvedBase)
  ) {
    return null;
  }
  return resolved;
}

function fingerprintMatches(content: string, fingerprint: string): boolean {
  return sha256Hex(content) === fingerprint;
}

/**
 * Restore one mirrored file under `rootDir` through the memory store's
 * writer: the directories from `rootDir` down to the file are created as
 * needed and refused through a symlink or a non-directory at any level, and
 * the file lands atomically without following a symlink at its own path
 * (the rename replaces a link at `filePath` rather than writing through
 * it). Every file of a scaffold is written this way.
 */
function writeMirroredFile(
  rootDir: string,
  filePath: string,
  content: string
): void {
  ensureRegularDirectoryChain(rootDir, path.dirname(filePath));
  writeTextFileAtomic(filePath, content);
}

function writeMirroredFiles({
  rootDir,
  files,
  label,
  excludedBasenames = new Set<string>(),
}: {
  rootDir: string;
  files: AutomationScaffoldSkillFile[];
  label: string;
  excludedBasenames?: ReadonlySet<string>;
}): void {
  for (const file of files) {
    if (file.content === undefined) {
      logWarn(
        '[Automation] Skipping mirrored automation file without synced content',
        {
          name: file.fileId,
          type: label,
          reason: 'missing_synced_content',
        }
      );
      continue;
    }
    let relativePath: string;
    try {
      relativePath = decodeURIComponent(file.fileId);
    } catch (cause) {
      logWarn(
        '[Automation] Skipping mirrored automation file with malformed id',
        {
          name: file.fileId,
          type: label,
          reason: 'malformed_id',
          cause,
        }
      );
      continue;
    }
    if (excludedBasenames.has(path.basename(relativePath))) {
      logWarn(
        '[Automation] Skipping mirrored automation file with excluded basename',
        {
          name: file.fileId,
          type: label,
          reason: 'excluded_basename',
        }
      );
      continue;
    }
    const filePath = resolveContainedPath(rootDir, relativePath);
    if (!filePath) {
      logWarn(
        '[Automation] Skipping mirrored automation file resolving outside root',
        {
          name: file.fileId,
          type: label,
          reason: 'outside_root',
        }
      );
      continue;
    }
    if (!fingerprintMatches(file.content, file.fingerprint)) {
      logWarn(
        '[Automation] Skipping mirrored automation file with mismatched fingerprint',
        {
          name: file.fileId,
          type: label,
          reason: 'fingerprint_mismatch',
        }
      );
      continue;
    }
    writeMirroredFile(rootDir, filePath, file.content);
  }
}

/**
 * Write one skill directory (`skills/<name>/SKILL.md` + supporting files)
 * from mirrored content. Entries are skipped (never fatal) when they carry no
 * content (metadata-only mirror docs), when their name/path would escape the
 * skill directory, or when the payload bytes do not match the mirrored
 * fingerprint.
 */
function writeAutomationSkill(
  skillsRoot: string,
  skill: AutomationScaffoldSkill
): void {
  if (skill.content === undefined) {
    logWarn('[Automation] Skipping automation skill without synced content', {
      name: skill.name,
    });
    return;
  }
  // Skill names are directory names: a single path segment, mirroring the
  // automation-id validation above.
  if (
    skill.name.includes('/') ||
    skill.name.includes('\\') ||
    skill.name === '.' ||
    skill.name === '..'
  ) {
    logWarn('[Automation] Skipping automation skill with invalid name', {
      name: skill.name,
    });
    return;
  }
  const skillDir = resolveContainedPath(skillsRoot, skill.name);
  if (!skillDir) {
    logWarn(
      '[Automation] Skipping automation skill resolving outside skills directory',
      {
        name: skill.name,
      }
    );
    return;
  }
  if (!fingerprintMatches(skill.content, skill.fingerprint)) {
    logWarn(
      '[Automation] Skipping automation skill with mismatched fingerprint',
      {
        name: skill.name,
      }
    );
    return;
  }

  writeMirroredFile(
    skillsRoot,
    path.join(skillDir, AUTOMATION_SKILL_FILE),
    skill.content
  );

  writeMirroredFiles({
    rootDir: skillDir,
    files: skill.supportingFiles ?? [],
    label: 'automation skill file',
    excludedBasenames: EXCLUDED_MIRRORED_FILE_BASENAMES,
  });
}

/**
 * Write mirrored skills into an automation directory. Best-effort per skill:
 * one bad entry (or a filesystem error under it) is logged and skipped so the
 * scaffold that carried it still lands; the automation heals content-wise on
 * later deliveries.
 */
export async function writeAutomationSkills(
  automationPath: string,
  skills: AutomationScaffoldSkill[]
): Promise<void> {
  const skillsRoot = path.join(automationPath, AUTOMATION_SKILLS_DIR);
  for (const skill of skills) {
    try {
      writeAutomationSkill(skillsRoot, skill);
    } catch (cause) {
      logWarn('[Automation] Failed to write automation skill', {
        name: skill.name,
        cause,
      });
    }
  }
}

/**
 * The directory a scaffold is built in: inside `automations/` itself, the
 * one place known to be on the filesystem the rename into place ends on
 * (`automations/` may be a link or a mount point, and a rename across
 * filesystems fails with EXDEV), under a name discovery skips, so a build
 * under way is never listed. A build the process did not live to finish
 * leaves its directory behind, inert, skipped the same way.
 */
function newScaffoldBuildDir(automationsPath: string): string {
  return path.join(
    automationsPath,
    `${AUTOMATION_SCAFFOLD_BUILD_DIR_PREFIX}${crypto.randomUUID()}`
  );
}

/**
 * Publish the scaffold built in `buildDir` at `automationPath` by renaming
 * it there. Whatever stands at the path when the rename fails names the
 * refusal: a directory is an automation (another build of the same one
 * published since this build looked), anything else is in the way; the
 * rename's own error is kept when the path turned out free.
 */
async function publishScaffold(
  buildDir: string,
  automationPath: string,
  record: { automationId?: string }
): Promise<void> {
  try {
    await fs.promises.rename(buildDir, automationPath);
  } catch (error) {
    const existing = lstatIfExists(automationPath);
    if (existing === undefined) throw error;
    throw new MetaError(
      existing.isDirectory()
        ? 'Automation already exists'
        : 'Automation path already exists and is not a directory',
      record
    );
  }
}

/**
 * Build the scaffold from `options` in `buildDir`; see
 * `createAutomationScaffold` for what is built.
 */
async function buildAutomationScaffold(
  buildDir: string,
  options: CreateAutomationScaffoldOptions,
  record: { automationId?: string }
): Promise<void> {
  const {
    uuid,
    name,
    description,
    instructions,
    schedule,
    model,
    reasoningEffort,
    visualDescription,
    memoryStrategy,
    paused,
    workstreamId,
    creationSource,
    creationSessionId,
    skills,
    memoryFiles,
    sessionPrivacy,
    tags,
    privacyLevel,
    targetSessionId,
    hostedOnExecutionTemplate,
  } = options;

  // Not recursive: the name is fresh, and a directory already there is not
  // this build's.
  await fs.promises.mkdir(buildDir);
  // Create HEARTBEAT.md with frontmatter. Emit it with js-yaml (the same
  // library the read/update path uses) so values like cron schedules starting
  // with `*` or names containing quotes round-trip safely.
  const heartbeatFrontmatter: AutomationsHeartbeat = {
    name,
    ...(description ? { description } : {}),
    schedule,
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(creationSource ? { creationSource } : {}),
    ...(creationSessionId ? { creationSessionId } : {}),
    ...(paused ? { paused: true } : {}),
    ...(sessionPrivacy ? { sessionPrivacy } : {}),
    // Both fields round-trip through the daemon sync, which reports what the
    // file carries: a scaffold that carries them keeps reporting the set and
    // the visibility the record was created with, instead of reporting nothing
    // and leaving the backend to guess.
    //
    // The two frontmatter writers in this file apply deliberately different
    // absence rules for these keys, and this is the documented owner of both:
    //
    // - Here (a create), an empty `tags` list is dropped rather than written.
    //   A fresh scaffold with no tags has nothing to say, and an empty
    //   `tags: []` line would be inert anyway: the frontmatter parser turns it
    //   back into no value, so no file can ever report zero tags.
    // - In `reconcileAutomationHeartbeat` (an edit driven by the cloud doc), an
    //   empty list IS written, because there the empty list is the instruction.
    //   That is what lets the API clear tags: the backend writes `[]` into the
    //   file, persists `[]` on the doc, and the next sync reports nothing and
    //   preserves the stored `[]` -- stable, with no oscillation.
    //
    // Net contract for `tags`: the file can add or replace a non-empty list,
    // and clearing is an API operation (see `AutomationsHeartbeatSchema`).
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(privacyLevel ? { privacyLevel } : {}),
    ...(targetSessionId ? { targetSessionId } : {}),
  };
  const frontmatter = [
    '---',
    yaml.dump(heartbeatFrontmatter, { lineWidth: -1 }).trimEnd(),
    '---',
    '',
    // Synced instructions already contain the full body; adding a heading
    // here would accumulate one on every scaffold restore.
    instructions ?? '# Heartbeat\n\nYour automation prompt goes here.',
    '',
    // Optional guidance sections become part of the per-run prompt so the
    // agent honors them on every heartbeat run.
    ...(visualDescription
      ? ['## Visualization', '', visualDescription, '']
      : []),
    ...(memoryStrategy
      ? ['## Memory & Evolution', '', memoryStrategy, '']
      : []),
  ].join('\n');

  // Create empty VISUAL.html placeholder
  const visualPlaceholder = [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '  <meta charset="utf-8">',
    `  <title>${name}</title>`,
    '</head>',
    '<body>',
    `  <p>${AUTOMATION_VISUAL_PLACEHOLDER_TEXT}</p>`,
    '</body>',
    '</html>',
  ].join('\n');

  writeMirroredFile(
    buildDir,
    path.join(buildDir, AUTOMATION_VISUAL_FILE),
    visualPlaceholder
  );

  // Create empty directories
  await ensureDirectory(path.join(buildDir, AUTOMATION_MEMORY_DIR));
  await ensureDirectory(path.join(buildDir, AUTOMATION_REPORTS_DIR));

  if (memoryFiles && memoryFiles.length > 0) {
    writeMirroredFiles({
      rootDir: path.join(buildDir, AUTOMATION_MEMORY_DIR),
      files: memoryFiles,
      label: 'automation memory file',
      excludedBasenames: EXCLUDED_MIRRORED_FILE_BASENAMES,
    });
  }

  if (skills && skills.length > 0) {
    await writeAutomationSkills(buildDir, skills);
  }

  // A restored state.json that is not a JSON object takes neither the mark
  // nor the identity below (they are refused rather than written over it);
  // a scaffold published without them would run as a local automation and
  // lose the run's edits of the cloud-owned sections with the Computer, so
  // the build fails here, unpublished, and the next dispatch builds it again.
  if (hostedOnExecutionTemplate !== undefined) {
    // The mark goes in on the file as it is: a restored mark that is not a
    // boolean is repaired by it, where a write that reads the file as state
    // (`writeAutomationState`) is dropped over it.
    if (!setAutomationStateTemplateMark(buildDir, hostedOnExecutionTemplate)) {
      throw new MetaError(
        'Automation scaffold could not record its template mark: the restored state file is unreadable',
        record
      );
    }
  }

  // Persist backend-owned identifiers into memory/state.json (never HEARTBEAT.md
  // frontmatter, so the file stays shareable across orgs): the stable backend
  // UUID so the local id matches its Firestore record (remote scaffolds
  // always pass this), or a freshly minted one for a local scaffold, so it is
  // addressable by id before its first load; and the Software Factory
  // workstream linkage. Written on the file as it is, like the mark: a
  // restored state.json with one malformed bookkeeping field would otherwise
  // keep the id it carries, and the scaffold would publish under that id,
  // where the dispatched one never finds it.
  const recorded = writeAutomationStateIdentity(buildDir, {
    id: uuid || crypto.randomUUID(),
    ...(workstreamId ? { workstreamId } : {}),
    ...(workstreamId && paused ? { workstreamLifecyclePaused: true } : {}),
  });
  if (!recorded) {
    throw new MetaError(
      'Automation scaffold could not record its identity: the restored state file is unreadable',
      record
    );
  }

  // HEARTBEAT.md last: the sync service discovers an automation by it, and
  // must find the restored content, the identity, and the template mark in
  // place when it does. The build directory is never discovered, but the
  // order keeps the published directory one that was never without them,
  // whatever reads it.
  writeMirroredFile(
    buildDir,
    path.join(buildDir, AUTOMATION_HEARTBEAT_FILE),
    frontmatter
  );
}

/**
 * Create the directory scaffold for a new automation.
 *
 * Creates the following structure:
 * ```
 * .factory/automations/<id>/
 * ├── HEARTBEAT.md      # With provided config as frontmatter
 * ├── VISUAL.html       # Empty placeholder
 * ├── memory/           # Empty or restored from mirrored files
 * ├── reports/          # Empty directory
 * └── skills/<name>/    # Only when mirrored skills are provided
 * ```
 *
 * The scaffold is built whole in a build directory inside `automations/`
 * (one discovery skips) and renamed into place, so discovery never finds
 * it half built, and a build that fails leaves nothing at the automation's
 * path. Two builds of one automation each build their own; the rename of
 * the second finds the first's published and is refused as an automation
 * that exists, which the caller then discovers.
 *
 * @throws MetaError if the automation exists, or anything else stands at its
 *   path
 * @throws MetaError if the restored state file cannot take the identity or
 *   the template mark; nothing is published
 * @throws Error if write would occur outside target automation directory
 */
export async function createAutomationScaffold(
  options: CreateAutomationScaffoldOptions
): Promise<string> {
  const { id, basePath, factoryDirName = '.factory' } = options;

  // Validate ID (no path traversal)
  if (id.includes('/') || id.includes('\\') || id === '.' || id === '..') {
    throw new MetaError('Invalid automation ID', { name: id });
  }
  if (
    factoryDirName.includes('/') ||
    factoryDirName.includes('\\') ||
    factoryDirName === '.' ||
    factoryDirName === '..'
  ) {
    throw new MetaError('Invalid Factory directory name', {
      name: factoryDirName,
    });
  }

  const automationsPath = getAutomationsPath(basePath, factoryDirName);
  const automationPath = path.join(automationsPath, id);

  // Security: Verify we're writing to the correct location
  const resolvedAutomationPath = path.resolve(automationPath);
  const resolvedAutomationsPath = path.resolve(automationsPath);
  if (
    resolvedAutomationPath === resolvedAutomationsPath ||
    !isPathEqualOrDescendant(resolvedAutomationPath, resolvedAutomationsPath)
  ) {
    throw new MetaError(
      'Security violation: Attempted write outside automation directory'
    );
  }

  // The directory name is the user's; the record id alone goes into an
  // error's metadata or a log.
  const record =
    options.uuid === undefined ? {} : { automationId: options.uuid };
  // Refused before the build rather than at the rename alone, since the
  // build restores the automation's cloud copy. A link at the path is
  // refused as not a directory, so the rename never replaces it.
  const existing = lstatIfExists(automationPath);
  if (existing !== undefined) {
    throw new MetaError(
      existing.isDirectory()
        ? 'Automation already exists'
        : 'Automation path already exists and is not a directory',
      record
    );
  }

  await ensureDirectory(automationsPath);
  const buildDir = newScaffoldBuildDir(automationsPath);
  try {
    await buildAutomationScaffold(buildDir, options, record);
    await publishScaffold(buildDir, automationPath, record);
  } catch (error) {
    // The build's failure is the one to report; a build directory left
    // behind is skipped by discovery. The removal's error names the file it
    // stopped at, a mirrored path the telemetry must not carry, so only its
    // code is logged.
    await fs.promises
      .rm(buildDir, { recursive: true, force: true })
      .catch((removeError: unknown) => {
        logWarn(
          '[Automation] Could not remove the build directory a failed scaffold build left',
          { ...record, errnoCode: getErrorCode(removeError) }
        );
      });
    throw error;
  }
  return automationPath;
}

/**
 * Who holds an automation folder, read from its `memory/state.json` the way
 * discovery reads identity (`parseAutomationIdFromState`), so a malformed
 * bookkeeping field elsewhere in the file does not hide the id.
 */
function readAutomationFolderHolder(
  folderPath: string
): { kind: 'vacant' } | { kind: 'id'; id: string } | { kind: 'unidentified' } {
  if (!fs.existsSync(folderPath)) {
    return { kind: 'vacant' };
  }
  let content: string;
  try {
    content = fs.readFileSync(
      path.join(folderPath, AUTOMATION_MEMORY_DIR, AUTOMATION_STATE_FILE),
      'utf-8'
    );
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { kind: 'unidentified' };
    }
    throw error;
  }
  const parsed = parseAutomationIdFromState(content);
  return parsed.kind === 'id'
    ? { kind: 'id', id: parsed.id }
    : { kind: 'unidentified' };
}

/**
 * The folder an automation should be written to in the automations directory
 * of `basePath` (resolved like {@link createAutomationScaffold}).
 * Folder names derive from the mutable name, so another automation can
 * already hold the name-derived one; the automation then takes the id-suffixed
 * folder. A folder holding this automation's own id stays the answer, so the
 * caller's write refuses it instead of duplicating it. `unidentifiedHolder`
 * decides a folder whose state carries no readable id: `foreign` for a new
 * automation (its id was just minted, so the folder cannot be its own),
 * `possibly-own` for a rebuild, where it may be this automation's damaged copy.
 * The returned folder can itself exist; callers whose write does not refuse
 * an existing folder must check.
 */
export function chooseAutomationDirName({
  basePath,
  factoryDirName = '.factory',
  name,
  automationId,
  unidentifiedHolder,
}: {
  basePath: string;
  factoryDirName?: string;
  name: string;
  automationId: string;
  unidentifiedHolder: 'foreign' | 'possibly-own';
}): string {
  const preferred = buildAutomationSlug(name, automationId);
  const holder = readAutomationFolderHolder(
    path.join(getAutomationsPath(basePath, factoryDirName), preferred)
  );
  const keepsPreferred =
    holder.kind === 'vacant' ||
    (holder.kind === 'id' && holder.id === automationId) ||
    (holder.kind === 'unidentified' && unidentifiedHolder === 'possibly-own');
  return keepsPreferred
    ? preferred
    : buildDisambiguatedAutomationSlug(name, automationId);
}

/**
 * Read-modify-write primitive for an automation's HEARTBEAT.md. Centralizes the
 * frontmatter parsing/serialization shared by the per-field daemon edit RPCs
 * (prompt, schedule, model, privacy, rename) and the backend reconcile.
 *
 * - `mutateFrontmatter` parses + re-serializes the frontmatter; when omitted the
 *   existing frontmatter block is preserved verbatim.
 * - `body` replaces the markdown body; when omitted the existing body (and its
 *   exact whitespace) is preserved.
 * - `rejectSymlink` opts into a symlink guard for client-driven edits.
 *
 * Throws when the file is missing or has no frontmatter; callers translate that
 * into their own result/error shape.
 */
export async function mutateAutomationHeartbeat(
  automationPath: string,
  options: MutateAutomationHeartbeatOptions
): Promise<void> {
  const heartbeatPath = path.join(automationPath, AUTOMATION_HEARTBEAT_FILE);

  if (options.rejectSymlink) {
    const stats = await fs.promises.lstat(heartbeatPath);
    if (stats.isSymbolicLink()) {
      throw new MetaError('HEARTBEAT.md must not be a symlink');
    }
  }

  const content = await fs.promises.readFile(heartbeatPath, 'utf-8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match || match[1] === undefined) {
    throw new MetaError('No frontmatter found in HEARTBEAT.md');
  }

  let frontmatterBlock = match[1];
  if (options.mutateFrontmatter) {
    const frontmatter = AutomationsHeartbeatSchema.parse(yaml.load(match[1]));
    options.mutateFrontmatter(frontmatter);
    frontmatterBlock = yaml.dump(frontmatter, { lineWidth: -1 }).trimEnd();
  }

  const newContent =
    options.body !== undefined
      ? `---\n${frontmatterBlock}\n---\n\n${options.body.trim()}\n`
      : `---\n${frontmatterBlock}\n---${content.slice(match[0].length)}`;

  await fs.promises.writeFile(heartbeatPath, newContent, 'utf-8');
}

/**
 * Rewrite an existing automation's HEARTBEAT.md so its config matches the
 * backend record. Used to reconcile a computer automation whose cloud config
 * was edited in the UI while the file is the source of truth: backend-owned
 * frontmatter fields are overwritten (file-only fields like `workingDirectory`
 * and the persisted `id` survive via {@link mutateAutomationHeartbeat}) and the
 * body is replaced with the backend prompt.
 *
 * Unlike {@link createAutomationScaffold} this does not create the directory or
 * sibling files; the caller guarantees the automation already exists on disk.
 */
export async function reconcileAutomationHeartbeat(
  automationPath: string,
  config: ReconcileAutomationHeartbeatConfig
): Promise<void> {
  await mutateAutomationHeartbeat(automationPath, {
    body: config.prompt,
    mutateFrontmatter: (frontmatter) => {
      frontmatter.name = config.name;
      frontmatter.schedule = config.schedule;
      if (config.description) {
        frontmatter.description = config.description;
      } else {
        delete frontmatter.description;
      }
      if (config.model) {
        frontmatter.model = config.model;
      } else {
        delete frontmatter.model;
      }
      if (config.reasoningEffort) {
        frontmatter.reasoningEffort = config.reasoningEffort;
      } else {
        delete frontmatter.reasoningEffort;
      }
      // An empty list is written here rather than dropped (unlike
      // `createAutomationScaffold`, which owns the comparison): the cloud doc
      // is the instruction on this path, so `[]` means "clear the tags".
      if (config.tags !== undefined) {
        frontmatter.tags = config.tags;
      }
      if (config.privacyLevel !== undefined) {
        frontmatter.privacyLevel = config.privacyLevel;
      }
      if (config.sessionPrivacy !== undefined) {
        frontmatter.sessionPrivacy = config.sessionPrivacy;
      }
      if (config.paused !== undefined) {
        frontmatter.paused = config.paused;
      }
      // `workingDirectory` is a file-only field: callers that omit it (e.g. the
      // backend apply-config reconcile) preserve the on-disk value. The unified
      // update RPC passes it explicitly so a non-empty value is written and an
      // empty string clears it.
      if (config.workingDirectory !== undefined) {
        if (config.workingDirectory) {
          frontmatter.workingDirectory = config.workingDirectory;
        } else {
          delete frontmatter.workingDirectory;
        }
      }
    },
  });

  // `workstreamId` lives in memory/state.json (not frontmatter), so the
  // frontmatter rewrite above can never clobber it. Persist it here when the
  // caller provides it (a defensive backfill mirroring the backend record);
  // never cleared, since the workstream linkage is immutable once stamped.
  if (config.workstreamId) {
    writeAutomationState(automationPath, { workstreamId: config.workstreamId });
  }
}

/**
 * Resolve a path to its real filesystem location.
 *
 * Uses fs.realpathSync to resolve symlinks. If the path doesn't exist,
 * resolves the longest existing prefix and appends the remaining path.
 * This ensures consistent resolution even for paths that don't exist yet.
 *
 * @param targetPath - Path to resolve
 * @returns Real filesystem path with symlinks resolved
 */
function resolveRealPath(targetPath: string): string {
  // First normalize the path to handle . and ..
  const normalizedPath = path.resolve(targetPath);

  try {
    // Try to resolve the full path (works if it exists)
    return fs.realpathSync(normalizedPath);
  } catch (err) {
    logWarn(
      '[Automation] Path does not exist, resolving longest existing prefix',
      {
        cause: err,
      }
    );
    // Path doesn't exist - find the longest existing prefix and resolve that
    // Then append the non-existent suffix
    const parts = normalizedPath.split(path.sep);
    let existingPath = '';
    let remainingParts: string[] = [];

    // Start from root and find the longest existing prefix
    for (let i = 0; i < parts.length; i++) {
      const testPath =
        parts.slice(0, i + 1).join(path.sep) || (path.sep === '/' ? '/' : '');
      try {
        fs.realpathSync(testPath);
        existingPath = testPath;
        remainingParts = parts.slice(i + 1);
      } catch (innerErr) {
        // This part doesn't exist, stop here
        logWarn(
          '[Automation] Path segment does not exist, stopping resolution',
          {
            cause: innerErr,
          }
        );
        break;
      }
    }

    if (existingPath) {
      // Resolve the existing part and append the rest
      const resolvedExisting = fs.realpathSync(existingPath);
      return path.join(resolvedExisting, ...remainingParts);
    }

    // Nothing exists (shouldn't happen for absolute paths), fall back
    return normalizedPath;
  }
}

/**
 * Check if a path is within an automation directory.
 *
 * This is used to enforce isolation - writes during automation execution
 * should only occur within the automation's own directory.
 *
 * SECURITY: Uses fs.realpathSync to resolve symlinks and prevent symlink-based
 * escape attacks where a symlink inside the automation directory points to
 * files outside. The check compares the resolved real paths, not logical paths.
 *
 * @param targetPath - The path being written to
 * @param automationPath - The root path of the automation
 * @returns true if targetPath is within automationPath (after symlink resolution)
 */
export function isWithinAutomationDirectory(
  targetPath: string,
  automationPath: string
): boolean {
  // Resolve symlinks to get the real filesystem paths
  const resolvedTarget = resolveRealPath(targetPath);
  const resolvedAutomation = resolveRealPath(automationPath);

  // Check if target starts with automation path followed by separator
  return (
    resolvedTarget === resolvedAutomation ||
    resolvedTarget.startsWith(resolvedAutomation + path.sep)
  );
}

/**
 * Get automation by ID from a discovery result.
 */
export function getAutomationById(
  result: AutomationDiscoveryResult,
  id: string
): AutomationDescriptor | undefined {
  return result.automations.find((a) => a.id === id);
}

/**
 * Get automation by directory slug (`id`) or persisted config UUID
 * (`config.id`) from a discovery result.
 *
 * Surfaces that view an automation off its owning machine (e.g. the web app)
 * identify it by its config UUID rather than the on-disk directory name, so
 * lookups serving those callers must accept either form, mirroring the
 * resolution the daemon request handlers use for other automation operations.
 */
export function getAutomationByIdOrUuid(
  result: AutomationDiscoveryResult,
  idOrUuid: string
): AutomationDescriptor | undefined {
  return result.automations.find(
    (a) => a.id === idOrUuid || a.config?.id === idOrUuid
  );
}

/**
 * Get only valid automations from a discovery result.
 */
export function getValidAutomations(
  result: AutomationDiscoveryResult
): ValidAutomationDescriptor[] {
  return result.automations.filter(
    (a): a is ValidAutomationDescriptor => a.isValid
  );
}
