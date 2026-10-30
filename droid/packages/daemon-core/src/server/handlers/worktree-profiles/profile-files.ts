import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import * as yaml from 'js-yaml';

import {
  type WorktreeSetupProfileFile,
  type WorktreeSetupProfileSource,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { parseWorktreeSetupProfile } from '@factory/utils/worktreeProfiles';

import {
  MAX_PROFILE_FILE_BYTES,
  PROFILE_FILE_EXTENSION,
  PROFILE_FILE_EXTENSIONS,
  PROFILE_INDEX_FILE_NAME,
  RETIRED_PROFILE_DIR_NAME,
} from './constants';

import type { StoredProfile } from './types';

/**
 * Namespaces used to derive stable profile IDs. The ID has to be a UUID (the
 * protocol validates it) but must also be stable across daemon restarts, and
 * for repository profiles across machines, so that a session started from a
 * setup can still resolve it at cleanup time.
 */
const PROFILE_ID_NAMESPACES: Record<WorktreeSetupProfileSource, string> = {
  repository: 'factory:worktree-setup:repository-profile',
  local: 'factory:worktree-setup:local-profile',
};

/** Fallback file-name stem when a profile name has no usable characters. */
const FALLBACK_PROFILE_SLUG = 'setup';

/** Maximum length of the slug derived from a profile name. */
const MAX_PROFILE_SLUG_LENGTH = 60;

function getErrorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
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
 * Derive a deterministic UUID for a profile file from its identity key, so
 * the same file always yields the same ID: for repository profiles the key is
 * the repo-relative path, which makes the ID identical for every user of the
 * repo.
 */
export function deriveProfileId(
  source: WorktreeSetupProfileSource,
  identityKey: string
): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${PROFILE_ID_NAMESPACES[source]}:${identityKey}`)
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  // Stamp version 5 and the RFC 4122 variant so protocol UUID validation passes.
  bytes[6] = 0x50 + (bytes.readUInt8(6) % 0x10);
  bytes[8] = 0x80 + (bytes.readUInt8(8) % 0x40);
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/** Derive a display name from the file name when the YAML omits one. */
function deriveProfileName(fileName: string): string {
  const base = path.basename(fileName, path.extname(fileName));
  return base.replace(/[-_]+/g, ' ').trim() || fileName;
}

/**
 * Turn a profile name into a file-name stem a human can recognize in a
 * directory listing. Restricted to lowercase alphanumerics and hyphens so the
 * result can never traverse out of the profile directory.
 */
function slugifyProfileName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_PROFILE_SLUG_LENGTH)
    .replace(/-+$/g, '');
  return slug || FALLBACK_PROFILE_SLUG;
}

/**
 * Pick a file name for a new profile: the name's slug, suffixed when a file
 * of that name already exists so two profiles can share a display name.
 *
 * The index file's name is reserved (a profile named "index" would otherwise
 * be written over the index and corrupt the store), and `retiredFileNames`
 * are never handed out again: a profile's ID is derived from its file name,
 * so a recreated profile taking a deleted one's file would inherit its ID —
 * and with it the cleanup script of every session recorded under the old
 * profile.
 */
export function allocateProfileFileName(
  dir: string,
  name: string,
  retiredFileNames?: ReadonlySet<string>
): string {
  const slug = slugifyProfileName(name);
  for (let attempt = 1; ; attempt += 1) {
    const fileName =
      attempt === 1
        ? `${slug}${PROFILE_FILE_EXTENSION}`
        : `${slug}-${attempt}${PROFILE_FILE_EXTENSION}`;
    if (
      fileName === PROFILE_INDEX_FILE_NAME ||
      retiredFileNames?.has(fileName) ||
      fs.existsSync(path.join(dir, RETIRED_PROFILE_DIR_NAME, fileName)) ||
      fs.existsSync(path.join(dir, fileName))
    ) {
      continue;
    }
    return fileName;
  }
}

/**
 * Serialize the profile index, dropping absent fields. Profiles themselves go
 * through `serializeWorktreeSetupProfile`, which the app copying a profile to
 * the clipboard shares.
 */
export function serializeIndexContents(
  contents: Record<string, unknown>
): string {
  const defined = Object.fromEntries(
    Object.entries(contents).filter(([, value]) => value !== undefined)
  );
  return yaml.dump(defined, { lineWidth: -1, noRefs: true });
}

/** List the profile file names in a directory, in stable order. */
export function listProfileFileNames(dir: string, limit: number): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    const errorCode = getErrorCode(error);
    if (errorCode !== 'ENOENT') {
      logWarn('[Daemon] Could not list worktree setup profiles', {
        reason: 'profile_directory_read_failed',
        errnoCode: errorCode,
        errorName: getErrorName(error),
      });
    }
    return [];
  }

  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name !== PROFILE_INDEX_FILE_NAME &&
        PROFILE_FILE_EXTENSIONS.includes(path.extname(entry.name).toLowerCase())
    )
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right))
    .slice(0, limit);
}

interface ReadProfileFileParams {
  /** Directory holding the profile files. */
  dir: string;
  /** File name within `dir`. */
  fileName: string;
  /** Where the file lives, which the daemon reports as the profile's source. */
  source: WorktreeSetupProfileSource;
  /**
   * Key the profile's stable ID is derived from. Must identify the file within
   * its scope without depending on the absolute path, so repository profiles
   * resolve to the same ID on every machine.
   */
  identityKey: string;
  /**
   * Canonical root that the resolved file must remain under. Repository
   * profiles supply this to reject profile directories that escape through a
   * committed symlink.
   */
  allowedRoot?: string;
}

/**
 * Read one profile file and resolve it into a full profile.
 *
 * Returns undefined when the file is missing, not a regular file, too large,
 * not valid YAML, or does not match the strict schema, so that one bad file
 * cannot break the list. Everything except the contents is derived here: the
 * ID from `identityKey`, the timestamps from the file's own metadata, and the
 * source from the directory it sits in.
 */
export function readProfileFile({
  dir,
  fileName,
  source,
  identityKey,
  allowedRoot,
}: ReadProfileFileParams): StoredProfile | undefined {
  const filePath = path.join(dir, fileName);
  if (path.dirname(path.resolve(filePath)) !== path.resolve(dir)) {
    return undefined;
  }

  let raw: string;
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(filePath);
    if (!stats.isFile() || stats.size > MAX_PROFILE_FILE_BYTES) {
      return undefined;
    }
    if (
      allowedRoot &&
      !isContainedPath(fs.realpathSync(filePath), path.resolve(allowedRoot))
    ) {
      logWarn('[Daemon] Rejected worktree setup profile outside repository', {
        reason: 'profile_path_outside_repository',
      });
      return undefined;
    }
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    const errorCode = getErrorCode(error);
    if (errorCode !== 'ENOENT') {
      logWarn('[Daemon] Could not read worktree setup profile', {
        reason: 'profile_file_read_failed',
        errnoCode: errorCode,
        errorName: getErrorName(error),
      });
    }
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(raw);
  } catch (error) {
    logWarn('[Daemon] Ignored malformed worktree setup profile', {
      reason: 'profile_yaml_invalid',
      errorName: getErrorName(error),
    });
    return undefined;
  }

  const contents = parseWorktreeSetupProfile(parsed);
  if (!contents) return undefined;

  // birthtime is 0 on filesystems that do not record it; fall back to mtime so
  // the timestamp the client sorts and displays is still meaningful.
  const createdAt = (
    stats.birthtimeMs > 0 ? stats.birthtime : stats.mtime
  ).toISOString();
  const file: WorktreeSetupProfileFile = {
    id: deriveProfileId(source, identityKey),
    name: contents.name ?? deriveProfileName(fileName),
    script: contents.script,
    initialPrompt: contents.initialPrompt,
    cleanupScript: contents.cleanupScript,
    source,
    createdAt,
    updatedAt: stats.mtime.toISOString(),
  };
  return { file, filePath };
}
