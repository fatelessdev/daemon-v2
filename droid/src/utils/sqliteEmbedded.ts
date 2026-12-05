/**
 * The SQLite library `bun:sqlite` is pinned to on macOS.
 *
 * Bun statically links its own SQLite on Linux and Windows but dlopens Apple's
 * `/usr/lib/libsqlite3.dylib` on macOS, so the version there is whatever the OS
 * release shipped: 3.43.2 on macOS 14 and 15, 3.51.0 on macOS 26. All of them
 * predate the WAL-reset corruption fix in 3.51.3, and the older ones lack
 * `jsonb()`, which the session index stores its tags with. The CLI therefore
 * carries the same amalgamation Bun links elsewhere (`scripts/download-sqlite.ts`)
 * and hands it to the session index, which pins it before its first open.
 *
 * A dylib cannot be dlopened out of the SEA's embedded filesystem, so it is
 * extracted to `~/.factory/bin/` once. The file is named by its own SHA-256,
 * computed at build time (`scripts/prepare-sqlite.ts`), so the steady-state
 * cost of resolving it is one `existsSync`: nothing is hashed or read at
 * runtime, and a new CLI build with the same library reuses the same file.
 *
 * Every failure here degrades to "no pin", which is exactly the behaviour
 * before this module existed: `bun:sqlite` falls back to the system library
 * and the session index reports the version it actually got.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import path from 'path';

import { logInfo, logWarnOnce } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorKind } from '@factory/utils/errors';

import embeddedLibraryPath from '@/generated/bin/libsqlite3.dylib' with { type: 'file' };
import embeddedLibrarySha256 from '@/generated/bin/libsqlite3.sha256' with { type: 'text' };
import { BundledBinaryState } from '@/utils/enums';
import type { BundledBinaryInspection } from '@/utils/types';

/** A SHA-256 as prepare-sqlite.ts writes it; anything else is a placeholder. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Copy the library at `embeddedPath` to `target`, executable, unless `target`
 * already exists; true when this call wrote it. For libraries named by their
 * content, so an existing file is always the right one. Throws when the copy
 * cannot be made, leaving no partial file behind.
 */
export function publishEmbeddedLibrary({
  embeddedPath,
  target,
}: {
  embeddedPath: string;
  target: string;
}): boolean {
  if (existsSync(target)) return false;

  mkdirSync(path.dirname(target), { recursive: true });
  // Written beside the target and renamed into place, so a CLI and a daemon
  // extracting at the same moment can never hand each other a partial file;
  // rename is atomic and the loser's rename simply replaces identical bytes.
  const staging = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(staging, readFileSync(embeddedPath));
    chmodSync(staging, 0o755);
    renameSync(staging, target);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
  return true;
}

/**
 * Where this build's library goes in `binDir`; `undefined` when `digest` is a
 * placeholder and there is no library.
 */
function sqliteLibraryTarget(
  digest: string,
  binDir: string
): { sha256: string; target: string } | undefined {
  const sha256 = digest.trim();
  if (!SHA256_HEX.test(sha256)) return undefined;
  const fileName = `libsqlite3-${sha256.slice(0, 16)}.dylib`;
  return { sha256, target: path.join(binDir, fileName) };
}

/**
 * The library {@link embeddedSqliteLibraryPath} would return, and whether it
 * would extract it first. Never creates anything.
 */
export function inspectSqliteLibrary(): BundledBinaryInspection {
  if (process.platform !== 'darwin') {
    return { state: BundledBinaryState.NotBundled };
  }
  const location = sqliteLibraryTarget(
    embeddedLibrarySha256,
    path.join(getFactoryHome(), getFactoryDirName(), 'bin')
  );
  if (location === undefined) return { state: BundledBinaryState.NotBundled };
  return {
    state: existsSync(location.target)
      ? BundledBinaryState.Current
      : BundledBinaryState.Missing,
    path: location.target,
  };
}

/**
 * Put the library at `<binDir>/libsqlite3-<digest prefix>.dylib` and return
 * that path, or `undefined` when it cannot be done.
 *
 * Separate from {@link embeddedSqliteLibraryPath} so it can be exercised
 * against a real directory: the two generated imports above resolve to one
 * stand-in under vitest and cannot be given distinct values.
 */
export function materializeSqliteLibrary({
  embeddedPath,
  digest,
  binDir,
}: {
  embeddedPath: string;
  digest: string;
  binDir: string;
}): string | undefined {
  // Not a digest means prepare-sqlite.ts wrote placeholders (a non-macOS build
  // being run on macOS, or a test stand-in); there is no library to extract.
  const location = sqliteLibraryTarget(digest, binDir);
  if (location === undefined) return undefined;

  const { sha256, target } = location;
  try {
    if (!publishEmbeddedLibrary({ embeddedPath, target })) return target;
    // The digest prefix rather than the path: the path is under the user's
    // home, and the prefix already names the file within it.
    logInfo('Extracted the bundled SQLite library', {
      source: 'session-index',
      key: sha256.slice(0, 16),
    });
    return target;
  } catch (error) {
    // Errno only. An fs error's message repeats the path it failed on.
    logWarnOnce(
      'sqlite-embedded-extract',
      'Could not extract the bundled SQLite library; using the system SQLite',
      { source: 'session-index', reason: getErrorKind(error) }
    );
    return undefined;
  }
}

/**
 * Where the bundled library lives on disk, extracting it if this build's copy
 * is not there yet; `undefined` when there is nothing to pin.
 *
 * Synchronous because it runs inside the session index's first open, between
 * loading `bun:sqlite` and constructing the first `Database`, and that is the
 * only window in which `Database.setCustomSQLite` takes effect.
 */
export function embeddedSqliteLibraryPath(): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  return materializeSqliteLibrary({
    embeddedPath: embeddedLibraryPath,
    digest: embeddedLibrarySha256,
    binDir: path.join(getFactoryHome(), getFactoryDirName(), 'bin'),
  });
}
