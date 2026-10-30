import * as crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import * as yaml from 'js-yaml';

import { type WorktreeSetupProfileFile } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli';
import { resolveRepoRoot } from '@factory/runtime/git';
import { resolveSandboxPath } from '@factory/runtime/settings';
import { getFactoryDirName } from '@factory/utils/environment';
import { serializeWorktreeSetupProfile } from '@factory/utils/worktreeProfiles';

import {
  MAX_PROFILE_FILE_BYTES,
  MAX_PROFILES_PER_PROJECT,
  MAX_RETIRED_FILE_NAMES,
  MAX_SCRIPT_LENGTH,
  PROFILE_DIR_MODE,
  PROFILE_FILE_MODE,
  PROFILE_INDEX_FILE_NAME,
  RETIRED_PROFILE_DIR_NAME,
  WORKTREE_SETUPS_DIR_NAME,
} from './constants';
import {
  WorktreeProfileNotFoundError,
  WorktreeProfileReadOnlyError,
  WorktreeProfileStoreError,
} from './errors';
import {
  allocateProfileFileName,
  deriveProfileId,
  listProfileFileNames,
  readProfileFile,
  serializeIndexContents,
} from './profile-files';
import { listRepositoryProfiles, loadRepositoryProfile } from './repo-profiles';
import { WorktreeSetupProfileIndexSchema } from './schemas';

import type { WorktreeSetupProfileIndex } from './schemas';
import type {
  ProfileStoreParams,
  SaveProfileParams,
  StoredProfile,
  WorktreeSetupProfileCatalog,
} from './types';

function getSafeErrorMetadata(error: unknown): {
  errnoCode?: string;
  errorName: string;
} {
  return {
    ...(typeof error === 'object' && error !== null && 'code' in error
      ? { errnoCode: String(error.code) }
      : {}),
    errorName: error instanceof Error ? error.name : typeof error,
  };
}

/**
 * Compute a SHA-256 hash of the canonical repo root and return the hex
 * digest. Used as the directory name for per-project profile storage.
 */
function hashRepoRoot(repoRoot: string): string {
  return crypto.createHash('sha256').update(repoRoot).digest('hex');
}

/**
 * Validate that a resolved path is contained within a parent directory.
 * Rejects symlinks that escape the parent and path traversal attempts.
 */
function validateContainment(resolvedPath: string, parentDir: string): void {
  const normalizedParent = path.resolve(parentDir);
  const normalizedPath = path.resolve(resolvedPath);

  if (!normalizedPath.startsWith(normalizedParent + path.sep)) {
    throw new WorktreeProfileStoreError(
      'Path is outside the allowed directory',
      {
        path: normalizedPath,
      }
    );
  }

  // Check for symlinks in the path components between parent and target.
  // lstat each intermediate directory to detect symlink-based escapes.
  const relative = path.relative(normalizedParent, normalizedPath);
  const segments = relative.split(path.sep);
  let current = normalizedParent;
  for (const segment of segments) {
    if (segment === '..') {
      throw new WorktreeProfileStoreError(
        'Path traversal detected in profile path',
        { path: normalizedPath }
      );
    }
    if (segment === '.' || segment === '') continue;
    current = path.join(current, segment);
    try {
      const stats = fs.lstatSync(current);
      if (stats.isSymbolicLink()) {
        const real = fs.realpathSync(current);
        if (!real.startsWith(normalizedParent + path.sep)) {
          throw new WorktreeProfileStoreError(
            'Symlink escapes the profile directory',
            { path: current }
          );
        }
      }
    } catch (error) {
      if (error instanceof WorktreeProfileStoreError) throw error;
      // ENOENT is expected for new files; other errors are security-relevant.
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String(error.code)
          : undefined;
      if (code === 'ENOENT') continue;
      throw new WorktreeProfileStoreError(
        'Failed to validate path containment',
        { path: current, cause: error }
      );
    }
  }
}

/**
 * Atomically write a file: write to a temp file then rename. Sets file
 * permissions to 0600 on the temp file before rename.
 */
function atomicWriteFile(
  filePath: string,
  data: string,
  mode: number = PROFILE_FILE_MODE
): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, data, { encoding: 'utf-8', mode });
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (cleanupError) {
      logWarn('[Daemon] Failed to remove temporary worktree profile file', {
        reason: 'temporary_file_cleanup_failed',
        ...getSafeErrorMetadata(cleanupError),
      });
    }
    throw error;
  }
}

/**
 * Ensure a directory exists with the correct permissions (0700). If the
 * directory already exists, verify its permissions are restrictive enough.
 */
function ensureSecureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: PROFILE_DIR_MODE });
  }
  try {
    const stats = fs.lstatSync(dirPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new WorktreeProfileStoreError(
        'Profile directory must be a real directory',
        { path: dirPath }
      );
    }
    if (stats.mode % 0o1000 !== PROFILE_DIR_MODE) {
      fs.chmodSync(dirPath, PROFILE_DIR_MODE);
    }
  } catch (error) {
    if (error instanceof WorktreeProfileStoreError) throw error;
    throw new WorktreeProfileStoreError('Failed to secure profile directory', {
      path: dirPath,
      cause: error,
    });
  }
}

/**
 * Verify an existing profile directory without repairing permissions. Listing
 * must remain a read-only operation.
 */
function validateExistingProfileDir(dirPath: string): void {
  try {
    const stats = fs.lstatSync(dirPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new WorktreeProfileStoreError(
        'Profile directory must be a real directory'
      );
    }
  } catch (error) {
    if (error instanceof WorktreeProfileStoreError) throw error;
    throw new WorktreeProfileStoreError(
      'Failed to validate profile directory',
      { cause: error }
    );
  }
}

/**
 * Resolve the per-project directory for storing worktree setup profiles.
 * Path: ~/.factory[-dev]/worktree-setups/<sha256(canonical-repo-root)>/
 * Profiles inside it are named after themselves, e.g. `full-stack-setup.yaml`.
 */
function getProjectProfileDir(repoRoot: string): string {
  const baseDir = path.join(
    getFactoryHome(),
    getFactoryDirName(),
    WORKTREE_SETUPS_DIR_NAME
  );
  const hash = hashRepoRoot(repoRoot);
  const projectDir = path.join(baseDir, hash);
  return projectDir;
}

/**
 * Identity of a local profile: the project directory's repo hash plus the file
 * name, so the same file name in two projects still resolves to distinct IDs.
 */
function getIdentityKey(projectDir: string, fileName: string): string {
  return path.posix.join(path.basename(projectDir), fileName);
}

/** Read one local profile file, resolving its derived identity. */
function readLocalProfile(
  projectDir: string,
  fileName: string
): StoredProfile | undefined {
  return readProfileFile({
    dir: projectDir,
    fileName,
    source: 'local',
    identityKey: getIdentityKey(projectDir, fileName),
  });
}

/** List the local profile file names for a project, in stable order. */
function listLocalProfileFileNames(projectDir: string): string[] {
  return listProfileFileNames(projectDir, MAX_PROFILES_PER_PROJECT);
}

/**
 * Resolve the file name of the local profile with the given derived ID.
 */
function findLocalProfileFileName(
  projectDir: string,
  profileId: string
): string | undefined {
  return listLocalProfileFileNames(projectDir).find(
    (fileName) =>
      deriveProfileId('local', getIdentityKey(projectDir, fileName)) ===
      profileId
  );
}

/**
 * Resolve the path for the index file.
 */
function getIndexFilePath(projectDir: string): string {
  return path.join(projectDir, PROFILE_INDEX_FILE_NAME);
}

/**
 * Read and parse the index file. Returns a default empty index when the file
 * does not exist, and degrades to one — losing only the last-used marker and
 * the retired names — when the file is malformed: unlike a profile file, the
 * index is bookkeeping, and a bad one must not take the whole store down
 * with it.
 */
function readIndexFile(indexPath: string): WorktreeSetupProfileIndex {
  let raw: string;
  try {
    raw = fs.readFileSync(indexPath, 'utf-8');
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
    if (code === 'ENOENT') {
      return { repoRoot: '' };
    }
    throw new WorktreeProfileStoreError('Failed to read index file', {
      path: indexPath,
      cause: error,
    });
  }

  let document: unknown;
  try {
    document = yaml.load(raw);
  } catch (error) {
    logWarn(
      '[Daemon] Worktree profile index is not valid YAML; starting over',
      {
        reason: 'profile_index_yaml_invalid',
        ...getSafeErrorMetadata(error),
      }
    );
    return { repoRoot: '' };
  }
  const parsed = WorktreeSetupProfileIndexSchema.safeParse(document);
  if (!parsed.success) {
    logWarn('[Daemon] Worktree profile index is malformed; starting over', {
      reason: 'profile_index_schema_invalid',
      errorName: parsed.error.name,
    });
    return { repoRoot: '' };
  }
  return parsed.data;
}

/**
 * Write the index file atomically.
 */
function writeIndexFile(
  indexPath: string,
  index: WorktreeSetupProfileIndex
): void {
  atomicWriteFile(
    indexPath,
    serializeIndexContents({
      repoRoot: index.repoRoot,
      lastUsedProfileId: index.lastUsedProfileId,
      retiredFileNames: index.retiredFileNames?.length
        ? index.retiredFileNames
        : undefined,
    })
  );
}

/**
 * Resolve the canonical main repo root from a working directory. Falls back
 * to the provided cwd when the daemon cannot resolve a git root. The
 * daemon-resolved root is authoritative; client-provided paths are never
 * trusted.
 *
 * The git root is only lexically resolved, so symlink aliases of the same
 * repository (`/tmp/repo` vs `/private/tmp/repo`) would otherwise hash to
 * different projects. Canonicalizing here keys every entry point on one path.
 */
function resolveCanonicalRepoRootIfAny(cwd: string): string | undefined {
  const repoRoot = resolveRepoRoot(cwd);
  if (!repoRoot) {
    return undefined;
  }
  return resolveSandboxPath({ rawPath: repoRoot });
}

function resolveCanonicalRepoRoot(cwd: string): string {
  const repoRoot = resolveCanonicalRepoRootIfAny(cwd);
  if (!repoRoot) {
    throw new WorktreeProfileStoreError(
      'Working directory is not inside a git repository',
      { cwd }
    );
  }
  return repoRoot;
}

// ============================================================
// Public API
// ============================================================

/**
 * List all worktree setup profiles for the project identified by `cwd`:
 * the user's local profiles plus the shareable profiles committed to the
 * repo. The canonical repo root is daemon-resolved; the client-provided cwd
 * is only used to locate the git repo.
 *
 * Repository profiles are listed first (they are the project's shared
 * defaults), then local profiles most-recently-updated first.
 */
export function listProfiles(
  params: ProfileStoreParams
): WorktreeSetupProfileCatalog {
  const repoRoot = resolveCanonicalRepoRootIfAny(params.cwd);
  if (!repoRoot) {
    // A directory outside any git repository has no project to key profiles
    // on: the empty list is the answer, not an error.
    return { profiles: [], lastUsedProfileId: undefined, repoRoot: undefined };
  }
  const projectDir = getProjectProfileDir(repoRoot);

  // Read local state only when the directory existed at the moment it was
  // verified: a directory that appears afterwards (possibly as a symlink)
  // was never secured, so nothing under it may be trusted.
  const projectDirExists = fs.existsSync(projectDir);
  if (projectDirExists) {
    validateExistingProfileDir(projectDir);
  }
  const indexPath = getIndexFilePath(projectDir);
  validateContainment(indexPath, projectDir);
  const index = projectDirExists ? readIndexFile(indexPath) : { repoRoot: '' };

  const localProfiles: WorktreeSetupProfileCatalog['profiles'] = [];
  if (projectDirExists) {
    for (const fileName of listLocalProfileFileNames(projectDir)) {
      const stored = readLocalProfile(projectDir, fileName);
      if (stored) localProfiles.push(stored.file);
    }
  }

  localProfiles.sort(
    (a, b) =>
      b.updatedAt.localeCompare(a.updatedAt) || b.name.localeCompare(a.name)
  );

  const profiles = [...listRepositoryProfiles(repoRoot), ...localProfiles];

  return {
    profiles,
    lastUsedProfileId: profiles.some(
      (profile) => profile.id === index.lastUsedProfileId
    )
      ? index.lastUsedProfileId
      : undefined,
    repoRoot,
  };
}

/**
 * Load a profile by ID, resolving both local profiles and the repo's committed
 * shareable profiles. Always reads the file as it stands now, so a profile
 * edited since the client listed it runs as edited. Throws
 * WorktreeProfileNotFoundError if the profile does not exist.
 */
export function loadProfile(
  params: ProfileStoreParams,
  profileId: string
): StoredProfile {
  const repoRoot = resolveCanonicalRepoRoot(params.cwd);
  const projectDir = getProjectProfileDir(repoRoot);
  const fileName = findLocalProfileFileName(projectDir, profileId);

  const stored = fileName
    ? readLocalProfile(projectDir, fileName)
    : loadRepositoryProfile(repoRoot, profileId);
  if (!stored) {
    throw new WorktreeProfileNotFoundError(profileId);
  }

  return stored;
}

/**
 * Save a profile (create or update). When `profileId` is provided, that
 * profile's file is rewritten; otherwise a new file named after the profile is
 * created. The file only ever holds the name, scripts, and prompts, so it stays
 * readable and editable by hand. Returns the saved profile as a later list
 * would resolve it.
 */
export function saveProfile(
  params: ProfileStoreParams,
  { name, script, profileId, initialPrompt, cleanupScript }: SaveProfileParams
): WorktreeSetupProfileFile {
  const repoRoot = resolveCanonicalRepoRoot(params.cwd);
  const projectDir = getProjectProfileDir(repoRoot);

  if (profileId && loadRepositoryProfile(repoRoot, profileId)) {
    throw new WorktreeProfileReadOnlyError(profileId);
  }

  ensureSecureDir(projectDir);

  for (const value of [script, cleanupScript]) {
    if ((value?.length ?? 0) > MAX_SCRIPT_LENGTH) {
      throw new WorktreeProfileStoreError(
        'Profile exceeds maximum script length',
        { count: value?.length ?? 0 }
      );
    }
  }

  // Bound the serialized file, not just each field: a file over the byte cap
  // would pass every write-side check and then be rejected by the read-back,
  // leaving an unlistable orphan where the profile used to be.
  const serialized = serializeWorktreeSetupProfile({
    name,
    script,
    initialPrompt,
    cleanupScript,
  });
  const serializedBytes = Buffer.byteLength(serialized, 'utf-8');
  if (serializedBytes > MAX_PROFILE_FILE_BYTES) {
    throw new WorktreeProfileStoreError(
      'Profile exceeds the maximum file size',
      { count: serializedBytes }
    );
  }

  const existingFileName = profileId
    ? findLocalProfileFileName(projectDir, profileId)
    : undefined;
  if (profileId && !existingFileName) {
    throw new WorktreeProfileNotFoundError(profileId);
  }

  // Check profile count limit for new profiles.
  if (!existingFileName) {
    const existing = listLocalProfileFileNames(projectDir);
    if (existing.length >= MAX_PROFILES_PER_PROJECT) {
      throw new WorktreeProfileStoreError(
        'Maximum profile count reached for this project',
        { count: existing.length }
      );
    }
  }

  const indexPath = getIndexFilePath(projectDir);
  validateContainment(indexPath, projectDir);
  const index = readIndexFile(indexPath);
  if (index.repoRoot && index.repoRoot !== repoRoot) {
    throw new WorktreeProfileStoreError(
      'Profile index repository identity does not match',
      { path: projectDir }
    );
  }

  // An update keeps the file it already has: the profile's identity is derived
  // from the file name, so renaming the file on a rename would invalidate the
  // ID the client holds and the one sessions recorded for cleanup.
  const fileName =
    existingFileName ??
    allocateProfileFileName(
      projectDir,
      name,
      new Set(index.retiredFileNames ?? [])
    );
  const filePath = path.join(projectDir, fileName);
  validateContainment(filePath, projectDir);

  atomicWriteFile(filePath, serialized);

  // Re-read so the returned identity and timestamps are the ones a later list
  // will derive from the file, rather than a parallel computation.
  const stored = readLocalProfile(projectDir, fileName);
  if (!stored) {
    throw new WorktreeProfileStoreError('Saved profile failed to validate', {
      path: filePath,
    });
  }

  writeIndexFile(indexPath, {
    repoRoot,
    lastUsedProfileId: index.lastUsedProfileId,
    retiredFileNames: index.retiredFileNames,
  });
  return stored.file;
}

/**
 * Delete a profile by ID. Returns true if the profile was deleted, false
 * if it did not exist. Profiles committed to the repo are read-only and
 * cannot be deleted from the app.
 */
export function deleteProfile(
  params: ProfileStoreParams,
  profileId: string
): boolean {
  const repoRoot = resolveCanonicalRepoRoot(params.cwd);
  const projectDir = getProjectProfileDir(repoRoot);

  // Scan and unlink only under a directory that existed and was verified to
  // be a real, restricted directory; a symlink planted at the project path
  // must not redirect the deletion elsewhere.
  const projectDirExists = fs.existsSync(projectDir);
  if (projectDirExists) {
    ensureSecureDir(projectDir);
  }
  const fileName = projectDirExists
    ? findLocalProfileFileName(projectDir, profileId)
    : undefined;

  if (!fileName) {
    if (loadRepositoryProfile(repoRoot, profileId)) {
      throw new WorktreeProfileReadOnlyError(profileId);
    }
    return false;
  }

  const filePath = path.join(projectDir, fileName);
  validateContainment(filePath, projectDir);

  // Preserve the cleanup recipe under the profile's stable file identity
  // before removing the visible profile. Existing worktrees retain the
  // profile ID and can use this cleanup-only tombstone during teardown.
  const stored = readLocalProfile(projectDir, fileName);
  if (!stored) {
    throw new WorktreeProfileStoreError(
      'Profile could not be preserved before deletion'
    );
  }
  const retiredDir = path.join(projectDir, RETIRED_PROFILE_DIR_NAME);
  ensureSecureDir(retiredDir);
  validateContainment(retiredDir, projectDir);
  const retiredFilePath = path.join(retiredDir, fileName);
  validateContainment(retiredFilePath, projectDir);
  atomicWriteFile(
    retiredFilePath,
    serializeWorktreeSetupProfile({
      name: stored.file.name,
      cleanupScript: stored.file.cleanupScript,
    })
  );

  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
    if (code === 'ENOENT') return false;
    throw new WorktreeProfileStoreError('Failed to delete profile file', {
      path: filePath,
      cause: error,
    });
  }

  // Retire the file name so a recreated profile can never inherit this
  // profile's derived ID, and clear last-used if it points to the deleted
  // profile.
  const indexPath = getIndexFilePath(projectDir);
  validateContainment(indexPath, projectDir);
  const index = readIndexFile(indexPath);
  writeIndexFile(indexPath, {
    repoRoot,
    lastUsedProfileId:
      index.lastUsedProfileId === profileId
        ? undefined
        : index.lastUsedProfileId,
    retiredFileNames: [...(index.retiredFileNames ?? []), fileName].slice(
      -MAX_RETIRED_FILE_NAMES
    ),
  });

  return true;
}

/**
 * Update the last-used profile ID in the index file. Called only after
 * a profile has been successfully loaded and executed during session
 * initialization.
 */
export function rememberLastUsedProfile(
  params: ProfileStoreParams,
  profileId: string
): void {
  const repoRoot = resolveCanonicalRepoRoot(params.cwd);
  const projectDir = getProjectProfileDir(repoRoot);
  ensureSecureDir(projectDir);
  const indexPath = getIndexFilePath(projectDir);
  validateContainment(indexPath, projectDir);

  const index = readIndexFile(indexPath);
  index.repoRoot = repoRoot;
  index.lastUsedProfileId = profileId;
  writeIndexFile(indexPath, index);
}
