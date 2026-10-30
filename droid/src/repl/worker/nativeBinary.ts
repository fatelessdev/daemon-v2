import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';

import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import embeddedRuntimePath from '@/generated/bin/script-runtime' with { type: 'file' };

let runtime: Promise<string> | undefined;

/**
 * WebCrypto copies the input on the JavaScript thread and hashes the copy
 * off-thread (Bun 1.4.2 dispatches digests of 64+ bytes to a work queue);
 * `createHash` would hash the whole 58MB inline.
 */
async function sha256Hex(bytes: Buffer): Promise<string> {
  const { buffer, byteOffset, byteLength } = bytes;
  // The view below adds no copy of our own. File reads are never backed by
  // shared memory; WebCrypto's input type excludes SharedArrayBuffer, which
  // Buffer's typing cannot express.
  if (!types.isArrayBuffer(buffer)) {
    throw new MetaError('Script runtime bytes are not an ArrayBuffer view');
  }
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new Uint8Array(buffer, byteOffset, byteLength)
  );
  return Buffer.from(digest).toString('hex');
}

async function readInstalledRuntime(file: string): Promise<Buffer | undefined> {
  try {
    return await fs.promises.readFile(file);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function extractScriptRuntimeBinary(): Promise<string> {
  let bytes: Buffer;
  try {
    // Bun 1.4.2 compiled executables serve embedded assets through readFile
    // (async form runs on its work pool) but not open or streams, so the
    // asset is read whole rather than piped.
    bytes = await fs.promises.readFile(embeddedRuntimePath);
  } catch (error) {
    throw new MetaError(
      'The isolated Script runtime is not installed. Rebuild or reinstall Droid.',
      { cause: error }
    );
  }
  const hash = await sha256Hex(bytes);
  const directory = path.join(
    getFactoryHome(),
    getFactoryDirName(),
    'bin',
    `script-runtime-${hash}`
  );
  const target = path.join(
    directory,
    process.platform === 'win32'
      ? 'droid-script-runtime.exe'
      : 'droid-script-runtime'
  );
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  // Content-addressing permits different CLI versions to run concurrently.
  // Verify an existing file rather than trusting a version stamp. A byte
  // comparison verifies it without a second digest, whose input copy would
  // land on the JavaScript thread again.
  if (!(await readInstalledRuntime(target))?.equals(bytes)) {
    const temporary = path.join(directory, `${randomUUID()}.tmp`);
    try {
      await fs.promises.writeFile(temporary, bytes, {
        mode: 0o700,
        flag: 'wx',
      });
      await fs.promises.rename(temporary, target);
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }
  return target;
}

/**
 * Extract the exact bundled native worker; never resolve a worker from PATH.
 * Concurrent callers share one in-flight extraction, and a failed attempt is
 * forgotten so the next caller retries instead of replaying the rejection.
 */
export function ensureScriptRuntimeBinary(): Promise<string> {
  runtime ??= extractScriptRuntimeBinary().catch((error: unknown) => {
    runtime = undefined;
    throw error;
  });
  return runtime;
}
