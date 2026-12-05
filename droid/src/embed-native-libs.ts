/**
 * Embed native bun-pty libraries for single-file distribution
 *
 * This module embeds all platform-specific native libraries and automatically
 * sets BUN_PTY_LIB to the correct embedded library based on the current platform.
 *
 * Note: The bun-pty package ships separate libraries for each architecture.
 * CI ensures all platform libraries exist before SEA builds.
 */

import path from 'path';

// Embed all platform-specific native libraries
// These are special Bun file imports that TypeScript doesn't recognize

// @ts-expect-error - Bun file import (macOS x64)
import libDarwinX64 from 'bun-pty/rust-pty/target/release/librust_pty.dylib' with { type: 'file' };
// @ts-expect-error - Bun file import (Linux x64)
import libLinuxX64 from 'bun-pty/rust-pty/target/release/librust_pty.so' with { type: 'file' };
// @ts-expect-error - Bun file import (macOS arm64)
import libDarwinArm64 from 'bun-pty/rust-pty/target/release/librust_pty_arm64.dylib' with { type: 'file' };
// @ts-expect-error - Bun file import (Linux arm64)
import libLinuxArm64 from 'bun-pty/rust-pty/target/release/librust_pty_arm64.so' with { type: 'file' };
// @ts-expect-error - Bun file import (Windows x64)
import libWindows from 'bun-pty/rust-pty/target/release/rust_pty.dll' with { type: 'file' };
// @ts-expect-error - Bun file import (Windows arm64)
import libWindowsArm64 from 'bun-pty/rust-pty/target/release/rust_pty_arm64.dll' with { type: 'file' };

import { isBunVirtualFilesystemPath } from '@factory/runtime/cli';
import { loadBunFfi } from '@factory/runtime/host';

import { publishEmbeddedLibrary } from '@/utils/sqliteEmbedded';

// Auto-detect and set BUN_PTY_LIB based on current platform and architecture
// This must happen BEFORE bun-pty is imported anywhere
const platform = process.platform;
const arch = process.arch;

/** The one place this process tells bun-pty which library to load. */
function useBunPtyLibrary(libPath: string): void {
  // eslint-disable-next-line no-restricted-syntax -- process boot, before any agent; bun-pty reads process.env directly.
  process.env.BUN_PTY_LIB = libPath;
}

let embeddedLibPath: string | undefined;

if (platform === 'darwin') {
  embeddedLibPath = arch === 'arm64' ? libDarwinArm64 : libDarwinX64;
} else if (platform === 'linux') {
  embeddedLibPath = arch === 'arm64' ? libLinuxArm64 : libLinuxX64;
} else if (platform === 'win32') {
  // A native arm64 process cannot load the x64 DLL.
  embeddedLibPath = arch === 'arm64' ? libWindowsArm64 : libWindows;
}

if (embeddedLibPath) {
  useBunPtyLibrary(embeddedLibPath);
} else {
  // eslint-disable-next-line no-console
  console.warn(
    `Warning: No embedded library found for platform=${platform} arch=${arch}`
  );
}

type BunFfi = Pick<typeof import('bun:ffi'), 'dlopen' | 'FFIType'>;

/**
 * Point BUN_PTY_LIB at an on-disk copy of the embedded library in `binDir`.
 *
 * Bun can only dlopen a library embedded in the executable by first writing
 * it to its temp directory (BUN_TMPDIR, TMPDIR, else /tmp) on every launch.
 * On hosts where that directory is missing, read-only, or mounted noexec,
 * the load fails and every terminal spawn fails with it. Bun names embedded
 * files by content hash, so each library build is copied once and reused.
 *
 * Must run before bun-pty is first imported. Throws when the copy cannot be
 * made or loaded, leaving BUN_PTY_LIB on the embedded path.
 */
export function materializeBunPtyLibrary(binDir: string): void {
  if (!embeddedLibPath || !isBunVirtualFilesystemPath(embeddedLibPath)) return;
  const target = path.join(binDir, path.basename(embeddedLibPath));
  publishEmbeddedLibrary({ embeddedPath: embeddedLibPath, target });
  // `binDir` can be unloadable where the temp directory is not (mounted
  // noexec, or blocked by AV/EDR), so switch only to a copy that loads.
  const { dlopen, FFIType } = loadBunFfi<BunFfi>();
  dlopen(target, {
    bun_pty_close: { args: [FFIType.i32], returns: FFIType.void },
  }).close();
  useBunPtyLibrary(target);
}
