/**
 * Embedded apply-seccomp helper management.
 *
 * The seccomp helper installs the sandbox's network filter, so only the copy
 * bundled into the CLI is trusted: it is materialized to a content-addressed,
 * owner-only path under the Factory home and re-hashed before every reuse.
 */

import { createHash, randomUUID } from 'crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';

import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import embeddedApplySeccompPath from '@/generated/bin/apply-seccomp' with { type: 'file' };
import { SANDBOX_RUNTIME_FACTORY_DIR_NAME } from '@/sandbox/constants';
import { BundledBinaryState } from '@/utils/enums';
import type { BundledBinaryInspection } from '@/utils/types';

/** Helper and its directory are owner-only: nothing else may read or swap it. */
const HELPER_MODE = 0o700;

function sha256(contents: Buffer): string {
  return createHash('sha256').update(contents).digest('hex');
}

function ensureOwnerOnlyMode(path: string, mode: number): void {
  // Skip the write when the mode is already right so reuse from a sealed,
  // read-only Factory home never needs to touch the directory.
  // eslint-disable-next-line no-bitwise
  if ((mode & 0o777) !== HELPER_MODE) {
    chmodSync(path, HELPER_MODE);
  }
}

/**
 * The mode of `target` when it is a regular file whose bytes hash to
 * `digest`; `undefined` otherwise. Changes nothing.
 */
function verifiedHelperMode(
  target: string,
  digest: string
): number | undefined {
  let existing;
  try {
    existing = lstatSync(target);
  } catch {
    return undefined;
  }
  if (!existing.isFile()) {
    return undefined;
  }

  let descriptor: number | undefined;
  try {
    descriptor = openSync(target, constants.O_RDONLY + constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || sha256(readFileSync(descriptor)) !== digest) {
      return undefined;
    }
    return stat.mode;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
  }
}

/** True when `target` is a verified helper, made owner-only if it was not. */
function isVerifiedHelper(target: string, digest: string): boolean {
  const mode = verifiedHelperMode(target, digest);
  if (mode === undefined) {
    return false;
  }
  try {
    ensureOwnerOnlyMode(target, mode);
    return true;
  } catch {
    return false;
  }
}

/** The helper directory's stat; throws for one Droid refuses to use. */
function helperDirectoryStat(directory: string) {
  const stat = lstatSync(directory);
  if (stat.isSymbolicLink()) {
    throw new MetaError('Refusing symlinked seccomp helper directory', {
      path: directory,
    });
  }
  return stat;
}

function helperLocation(contents: Buffer) {
  const digest = sha256(contents);
  const directory = join(
    getFactoryHome(),
    getFactoryDirName(),
    SANDBOX_RUNTIME_FACTORY_DIR_NAME,
    'seccomp'
  );
  return {
    digest,
    directory,
    target: join(directory, `apply-seccomp-${digest}`),
  };
}

/**
 * The helper {@link ensureApplySeccompBinary} would return, and whether it
 * would write a fresh copy first. Throws where it would refuse the helper
 * directory. Never writes, creates, or changes the mode of anything.
 */
export function inspectApplySeccompBinary(): BundledBinaryInspection {
  if (process.platform !== 'linux') {
    return { state: BundledBinaryState.NotBundled };
  }
  // Non-Linux builds embed an empty placeholder.
  const contents = readFileSync(embeddedApplySeccompPath);
  if (contents.length === 0) return { state: BundledBinaryState.NotBundled };

  const { digest, directory, target } = helperLocation(contents);
  if (!lstatSync(directory, { throwIfNoEntry: false })) {
    return { state: BundledBinaryState.Missing, path: target };
  }
  helperDirectoryStat(directory);
  if (verifiedHelperMode(target, digest) !== undefined) {
    return { state: BundledBinaryState.Current, path: target };
  }
  return {
    state: lstatSync(target, { throwIfNoEntry: false })
      ? BundledBinaryState.Modified
      : BundledBinaryState.Missing,
    path: target,
  };
}

/**
 * Materializes the embedded helper and returns its real path. The target is
 * named by the digest of the embedded bytes, so an upgrade lands a fresh file
 * and a stale copy can never be mistaken for the current helper.
 */
export function ensureApplySeccompBinary(): string {
  const contents = readFileSync(embeddedApplySeccompPath);
  if (contents.length === 0) {
    throw new MetaError('Embedded apply-seccomp helper is empty', {
      path: embeddedApplySeccompPath,
    });
  }
  const { digest, directory, target } = helperLocation(contents);

  mkdirSync(directory, { recursive: true, mode: HELPER_MODE });
  ensureOwnerOnlyMode(directory, helperDirectoryStat(directory).mode);

  if (isVerifiedHelper(target, digest)) {
    return realpathSync(target);
  }

  let existing;
  try {
    existing = lstatSync(target);
  } catch {
    existing = undefined;
  }
  if (existing?.isDirectory()) {
    throw new MetaError(
      'Refusing to replace directory at seccomp helper path',
      {
        path: target,
      }
    );
  }

  // rename() swaps a fresh inode over any regular file or symlink at the
  // target, so concurrent starts each land a verified copy and never unlink
  // one another's helper (the pre-rename unlink race).
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { flag: 'wx', mode: HELPER_MODE });
    chmodSync(temporary, HELPER_MODE);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  return realpathSync(target);
}
