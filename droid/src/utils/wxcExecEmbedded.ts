/**
 * Embedded Windows sandbox runtime (MXC's `wxc-exec.exe`) management.
 *
 * The runtime enforces the Windows sandbox, so like the Linux seccomp helper
 * only the copy bundled into the CLI is trusted: it is written to a
 * content-addressed path under the Factory home and its hash is verified each
 * time the sandbox starts. Non-Windows builds embed an empty placeholder.
 */

import { createHash, randomUUID } from 'crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';

import { EnvironmentVariable, resolveEnv } from '@factory/environment';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import embeddedWxcExecPath from '@/generated/bin/wxc-exec' with { type: 'file' };
import {
  SANDBOX_RUNTIME_FACTORY_DIR_NAME,
  WXC_EXEC_FILE_NAME,
} from '@/sandbox/constants';
import { BundledBinaryState } from '@/utils/enums';
import type { BundledBinaryInspection } from '@/utils/types';

function sha256(contents: Buffer): string {
  return createHash('sha256').update(contents).digest('hex');
}

/** The embedded runtime, or `undefined` when this build bundles none. */
function embeddedContents(): Buffer | undefined {
  if (process.platform !== 'win32') return undefined;
  const contents = readFileSync(embeddedWxcExecPath);
  return contents.length > 0 ? contents : undefined;
}

/**
 * Each digest gets its own directory so the file keeps the name MXC ships it
 * under, and an upgrade never overwrites a runtime another Droid is running.
 */
function runtimeLocation(contents: Buffer) {
  const digest = sha256(contents);
  const directory = join(
    getFactoryHome(),
    getFactoryDirName(),
    SANDBOX_RUNTIME_FACTORY_DIR_NAME,
    'mxc',
    digest
  );
  return { digest, directory, target: join(directory, WXC_EXEC_FILE_NAME) };
}

/** Throws for a runtime directory Droid refuses to use. */
function assertNotLinked(directory: string): void {
  // Node reports junctions as symbolic links too.
  if (lstatSync(directory).isSymbolicLink()) {
    throw new MetaError('Refusing linked Windows sandbox runtime directory', {
      path: directory,
    });
  }
}

function isVerifiedRuntime(target: string, digest: string): boolean {
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (!existing?.isFile()) return false;
  try {
    return sha256(readFileSync(target)) === digest;
  } catch {
    return false;
  }
}

/** The runtime `FACTORY_MXC_BIN_DIR` names, which Droid runs instead of its own. */
export function getWxcExecOverridePath(): string | undefined {
  const override = resolveEnv({
    name: EnvironmentVariable.FACTORY_MXC_BIN_DIR,
  })?.trim();
  return override ? join(override, WXC_EXEC_FILE_NAME) : undefined;
}

/** A manual install, which a build that bundles no runtime runs. */
export function getManualWxcExecPath(): string {
  return join(
    getFactoryHome(),
    getFactoryDirName(),
    'bin',
    'mxc',
    WXC_EXEC_FILE_NAME
  );
}

/**
 * The runtime Droid would run, and whether it would write a fresh copy of
 * the bundled one first. Never writes anything.
 */
export function inspectWxcExecBinary(): BundledBinaryInspection {
  const override = getWxcExecOverridePath();
  if (override) return { state: BundledBinaryState.Override, path: override };
  const contents = embeddedContents();
  if (!contents) {
    const manual = getManualWxcExecPath();
    return lstatSync(manual, { throwIfNoEntry: false })
      ? { state: BundledBinaryState.Override, path: manual }
      : { state: BundledBinaryState.NotBundled };
  }

  const { digest, directory, target } = runtimeLocation(contents);
  if (!lstatSync(directory, { throwIfNoEntry: false })) {
    return { state: BundledBinaryState.Missing, path: target };
  }
  assertNotLinked(directory);
  if (isVerifiedRuntime(target, digest)) {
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
 * Write the embedded runtime if needed and return its path, or `undefined`
 * when this build bundles none.
 */
export function ensureWxcExecBinary(): string | undefined {
  const contents = embeddedContents();
  if (!contents) return undefined;
  const { digest, directory, target } = runtimeLocation(contents);

  mkdirSync(directory, { recursive: true });
  assertNotLinked(directory);
  if (isVerifiedRuntime(target, digest)) return target;

  if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) {
    throw new MetaError(
      'Refusing to replace directory at Windows sandbox runtime path',
      { path: target }
    );
  }
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { flag: 'wx' });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  return target;
}
