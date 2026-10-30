import fs from 'node:fs';
import path from 'node:path';

import { logWarn } from '@factory/logging';

import { MAX_PROFILES_PER_PROJECT, REPOSITORY_PROFILE_DIR } from './constants';
import {
  deriveProfileId,
  listProfileFileNames,
  readProfileFile,
} from './profile-files';

import type { StoredProfile } from './types';
import type { WorktreeSetupProfileFile } from '@factory/droid-sdk-core/protocol/daemon';

interface RepositoryProfileLocation {
  profileDir: string;
  repoRoot: string;
}

function getErrorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function isContainedPath(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Resolve the repository profile directory without trusting committed
 * symlinks. A symlink is allowed only when its real target remains beneath
 * the repository's canonical root.
 */
function resolveRepositoryProfileLocation(
  repoRoot: string
): RepositoryProfileLocation | undefined {
  try {
    const canonicalRepoRoot = fs.realpathSync(repoRoot);
    const profileDir = fs.realpathSync(
      path.join(canonicalRepoRoot, ...REPOSITORY_PROFILE_DIR.split('/'))
    );
    if (
      !fs.statSync(profileDir).isDirectory() ||
      !isContainedPath(profileDir, canonicalRepoRoot)
    ) {
      logWarn('[Daemon] Rejected worktree setup profile directory', {
        reason: 'profile_directory_outside_repository',
      });
      return undefined;
    }
    return { profileDir, repoRoot: canonicalRepoRoot };
  } catch (error) {
    const errorCode = getErrorCode(error);
    if (errorCode !== 'ENOENT') {
      logWarn('[Daemon] Could not resolve worktree setup profile directory', {
        reason: 'profile_directory_resolution_failed',
        errnoCode: errorCode,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
    return undefined;
  }
}

/**
 * Identity of a committed profile: its path relative to the repo root, so the
 * same file resolves to the same ID for everyone working in the repo.
 */
function getIdentityKey(fileName: string): string {
  return path.posix.join(REPOSITORY_PROFILE_DIR, fileName);
}

function readRepositoryProfile(
  location: RepositoryProfileLocation,
  fileName: string
): StoredProfile | undefined {
  return readProfileFile({
    dir: location.profileDir,
    fileName,
    source: 'repository',
    identityKey: getIdentityKey(fileName),
    allowedRoot: location.repoRoot,
  });
}

/**
 * List the shareable setup profiles committed to
 * `<repoRoot>/.factory/worktree-setups/`. These are read-only: they belong
 * to the repo, not to the user's local profile store.
 */
export function listRepositoryProfiles(
  repoRoot: string
): WorktreeSetupProfileFile[] {
  const location = resolveRepositoryProfileLocation(repoRoot);
  if (!location) return [];
  const fileNames = listProfileFileNames(
    location.profileDir,
    MAX_PROFILES_PER_PROJECT
  );

  const profiles: WorktreeSetupProfileFile[] = [];
  for (const fileName of fileNames) {
    const stored = readRepositoryProfile(location, fileName);
    if (stored) profiles.push(stored.file);
  }
  return profiles;
}

/** Load a single repository profile by its derived ID, if it exists. */
export function loadRepositoryProfile(
  repoRoot: string,
  profileId: string
): StoredProfile | undefined {
  const location = resolveRepositoryProfileLocation(repoRoot);
  if (!location) return undefined;
  const fileNames = listProfileFileNames(
    location.profileDir,
    MAX_PROFILES_PER_PROJECT
  );

  for (const fileName of fileNames) {
    if (deriveProfileId('repository', getIdentityKey(fileName)) !== profileId) {
      continue;
    }
    return readRepositoryProfile(location, fileName);
  }
  return undefined;
}
