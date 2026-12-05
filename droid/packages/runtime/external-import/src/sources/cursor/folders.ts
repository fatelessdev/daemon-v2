import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { ExternalImportSessionFlag } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import {
  getErrorCode,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';

import { isWindowsNetworkPath } from '../roots';
import {
  CURSOR_NO_FOLDER_PROJECT_NAMES,
  CURSOR_PROBE_LIMIT,
  CURSOR_PROBE_SEPARATORS,
} from './constants';
import { CursorFolderSource, RecordedPathState } from './enums';
import { cursorSlug } from './text';

import type { CursorFolderInput, CursorFolderResult } from './types';

const POSIX_HOME_PART = /^\/(?:home|Users)\/[^/]+/;
const WINDOWS_HOME_PART = /^[A-Za-z]:\\Users\\[^\\]+/i;
const WINDOWS_STYLE = /^(?:[A-Za-z]:[\\/]|\\\\)/;

// Folder recovery tests whether a folder exists; it never lists or opens one,
// and these paths are the user's project folders, not source files.
async function entryKind(
  path: string
): Promise<'directory' | 'other' | 'none'> {
  try {
    return (await stat(path)).isDirectory() ? 'directory' : 'other';
  } catch (error) {
    if (!isMissingPathError(error)) {
      logWarn('[ExternalImport] Cursor folder check failed', {
        reason: getErrorCode(error) ?? 'unknown',
      });
    }
    return 'none';
  }
}

function isInside(path: string, folder: string): boolean {
  return (
    path === folder ||
    path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`)
  );
}

function isForeignStyle(path: string): boolean {
  return process.platform === 'win32'
    ? path.startsWith('/')
    : WINDOWS_STYLE.test(path);
}

/**
 * Whether a folder Cursor recorded is usable here. A path of another
 * operating system's style, a Windows network or device path, or a path
 * under a home folder that is neither this user's nor present on this
 * computer, ran elsewhere.
 */
export async function recordedPathState(
  path: string,
  homeDir: string
): Promise<RecordedPathState> {
  if (isForeignStyle(path) || isWindowsNetworkPath(path)) {
    return RecordedPathState.Remote;
  }
  if (!isAbsolute(path)) return RecordedPathState.Missing;
  const homePart = (
    process.platform === 'win32' ? WINDOWS_HOME_PART : POSIX_HOME_PART
  ).exec(path)?.[0];
  if (
    homePart !== undefined &&
    !isInside(resolve(path), resolve(homeDir)) &&
    (await entryKind(homePart)) === 'none'
  ) {
    return RecordedPathState.Remote;
  }
  return (await entryKind(path)) === 'directory'
    ? RecordedPathState.Present
    : RecordedPathState.Missing;
}

function slugsEqual(slug: string, projectFolder: string): boolean {
  if (slug === projectFolder) return true;
  if (process.platform !== 'win32') return false;
  const [first = '', ...rest] = slug.split('-');
  const [otherFirst = '', ...otherRest] = projectFolder.split('-');
  return (
    first.toLowerCase() === otherFirst.toLowerCase() &&
    rest.join('-') === otherRest.join('-')
  );
}

/**
 * The only known folder, or parent of one, whose slug is the project folder
 * name: Cursor may have slugged a parent (the first workspace folder or a
 * git root) of the folder another tool recorded.
 */
export function matchKnownFolder(
  projectFolder: string,
  knownFolders: Iterable<string>,
  homeDir: string
): string | undefined {
  const home = resolve(homeDir);
  const matches = new Set<string>();
  for (const folder of knownFolders) {
    if (!isAbsolute(folder) || isForeignStyle(folder)) continue;
    let current = resolve(folder);
    for (;;) {
      if (slugsEqual(cursorSlug(current), projectFolder)) matches.add(current);
      const parent = dirname(current);
      if (parent === current || current === home) break;
      current = parent;
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

/**
 * Rebuilds paths from the parts of a project folder name by trying the
 * separators between them, testing only whether each candidate is a folder.
 * Gives up at the probe limit or when a second folder exists.
 */
export async function probeProjectFolder(
  projectFolder: string
): Promise<string | undefined> {
  const parts = projectFolder.split('-').filter((part) => part !== '');
  const driveLetter =
    process.platform === 'win32' && /^[A-Za-z]$/.test(parts[0] ?? '');
  const base = driveLetter ? `${parts[0]}:\\` : '/';
  const rest = driveLetter ? parts.slice(1) : parts;
  const first = rest[0];
  if (first === undefined) return undefined;
  const tested = new Map<string, boolean>();
  const found = new Set<string>();
  let tests = 0;

  async function isFolder(path: string): Promise<boolean> {
    const known = tested.get(path);
    if (known !== undefined) return known;
    if (tests >= CURSOR_PROBE_LIMIT) return false;
    tests += 1;
    const result = (await entryKind(path)) === 'directory';
    tested.set(path, result);
    return result;
  }

  async function walk(
    dir: string,
    segment: string,
    index: number
  ): Promise<void> {
    if (found.size > 1 || tests >= CURSOR_PROBE_LIMIT) return;
    const next = rest[index];
    const closed = join(dir, segment);
    if (next === undefined) {
      if (await isFolder(closed)) found.add(closed);
      return;
    }
    if (await isFolder(closed)) await walk(closed, next, index + 1);
    for (const separator of CURSOR_PROBE_SEPARATORS) {
      await walk(dir, `${segment}${separator}${next}`, index + 1);
    }
  }

  await walk(base, first, 1);
  return found.size === 1 ? [...found][0] : undefined;
}

function fromRecorded(
  path: string,
  state: RecordedPathState
): CursorFolderResult {
  if (state === RecordedPathState.Present) {
    return {
      cwd: resolve(path),
      folderSource: CursorFolderSource.Recorded,
      flags: [],
    };
  }
  return {
    originalCwd: path,
    folderSource: CursorFolderSource.Recorded,
    flags: [
      state === RecordedPathState.Remote
        ? ExternalImportSessionFlag.Remote
        : ExternalImportSessionFlag.FolderMissing,
    ],
  };
}

/** Cursor folder recovery, steps 0 to 6, stopping at the first answer. */
export async function recoverFolder(
  input: CursorFolderInput
): Promise<CursorFolderResult> {
  if (input.cloud) {
    // Named after the folder the download ran in: neither kept nor matched.
    return {
      folderSource: CursorFolderSource.None,
      flags: [ExternalImportSessionFlag.Remote],
    };
  }
  const nothing: CursorFolderResult = {
    folderSource: CursorFolderSource.None,
    flags: [],
    sourceProjectFolderName: input.projectFolder,
  };
  if (CURSOR_NO_FOLDER_PROJECT_NAMES.has(input.projectFolder)) return nothing;

  const { meta } = input;
  if (meta?.cwd !== undefined) {
    return fromRecorded(
      meta.cwd,
      await recordedPathState(meta.cwd, input.homeDir)
    );
  }
  if (meta?.bucket !== undefined) {
    for (const folder of input.knownFolders) {
      if (!isAbsolute(folder)) continue;
      const digest = createHash('md5').update(resolve(folder)).digest('hex');
      if (digest === meta.bucket) {
        return fromRecorded(
          folder,
          await recordedPathState(folder, input.homeDir)
        );
      }
    }
  }
  const trusted = input.workspaceTrustedPath;
  if (
    trusted !== undefined &&
    slugsEqual(cursorSlug(trusted), input.projectFolder)
  ) {
    return fromRecorded(
      trusted,
      await recordedPathState(trusted, input.homeDir)
    );
  }
  const matched = matchKnownFolder(
    input.projectFolder,
    input.knownFolders,
    input.homeDir
  );
  if (matched !== undefined) {
    return {
      cwd: matched,
      folderSource: CursorFolderSource.Matched,
      flags: [ExternalImportSessionFlag.FolderGuessed],
    };
  }
  let probe = input.probeCache.get(input.projectFolder);
  if (!probe) {
    probe = probeProjectFolder(input.projectFolder);
    input.probeCache.set(input.projectFolder, probe);
  }
  const probed = await probe;
  if (probed !== undefined) {
    return {
      cwd: probed,
      folderSource: CursorFolderSource.Probed,
      flags: [ExternalImportSessionFlag.FolderGuessed],
    };
  }
  return nothing;
}
