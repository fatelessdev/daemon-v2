/**
 * Embedded keytar native module management.
 *
 * Handles the embedded keytar.node binary that is bundled into the CLI SEA build.
 * Extracts the embedded binary to ~/.factory/bin/ and loads it via dlopen.
 *
 * The binary location can be overridden via (in priority order):
 *   1. FACTORY_KEYTAR_PATH -- absolute path to keytar.node or its package root
 *   2. FACTORY_NPM_MODULES_DIR -- node_modules dir containing keytar
 */

import { createHash } from 'crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from 'fs';
import path from 'path';

import { logInfo, logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import embeddedKeytarPath from '@/generated/bin/keytar' with { type: 'file' };
import { BundledBinaryState, NpmDepKind } from '@/utils/enums';
import { inspectNpmDep, resolveNpmDep } from '@/utils/npmDepResolver';
import type { BundledBinaryInspection } from '@/utils/types';

// Static import from generated location - exists after prepare-keytar.ts runs

import type { KeytarModule } from '@factory/runtime/auth';

const SHA_FILE_NAME = '.keytar-sha256';

function computeSha256(filePath: string): string {
  const content = readFileSync(filePath);
  return createHash('sha256').update(content).digest('hex');
}

function extractedKeytarPaths() {
  const binDir = path.join(getFactoryHome(), getFactoryDirName(), 'bin');
  return {
    binDir,
    targetPath: path.join(binDir, 'keytar.node'),
    shaPath: path.join(binDir, SHA_FILE_NAME),
  };
}

/** Whether the extracted copy is stamped with this build's digest. */
function isExtractedKeytarCurrent(
  { targetPath, shaPath }: ReturnType<typeof extractedKeytarPaths>,
  embeddedSha: string
): boolean {
  return (
    existsSync(targetPath) &&
    existsSync(shaPath) &&
    readFileSync(shaPath, 'utf8').trim() === embeddedSha
  );
}

/**
 * The keytar.node {@link getEmbeddedKeytar} would load, and whether it would
 * extract a copy first. Never extracts or loads anything.
 */
export function inspectKeytarBinary(): BundledBinaryInspection {
  const override = inspectNpmDep(NpmDepKind.Keytar);
  if (override && 'path' in override) {
    return { state: BundledBinaryState.Override, path: override.path };
  }
  if (override) {
    return { state: BundledBinaryState.OverrideIgnored, ...override.ignored };
  }
  const paths = extractedKeytarPaths();
  const { targetPath, shaPath } = paths;
  if (!existsSync(targetPath)) {
    return {
      state: existsSync(shaPath)
        ? BundledBinaryState.Removed
        : BundledBinaryState.Missing,
      path: targetPath,
    };
  }
  return {
    state: isExtractedKeytarCurrent(paths, computeSha256(embeddedKeytarPath))
      ? BundledBinaryState.Current
      : BundledBinaryState.Stale,
    path: targetPath,
  };
}

/**
 * Extracts the embedded keytar.node to ~/.factory/bin/ and returns the path.
 * Uses SHA verification to only re-extract when the embedded binary changes.
 */
function extractKeytarBinary(): string {
  const paths = extractedKeytarPaths();
  const { binDir, targetPath, shaPath } = paths;

  const embeddedSha = computeSha256(embeddedKeytarPath);
  if (!isExtractedKeytarCurrent(paths, embeddedSha)) {
    if (existsSync(targetPath)) {
      logInfo('Keytar binary SHA mismatch, updating');
    }
    try {
      mkdirSync(binDir, { recursive: true });

      if (existsSync(targetPath)) {
        unlinkSync(targetPath);
      }

      writeFileSync(targetPath, readFileSync(embeddedKeytarPath), {
        mode: 0o755,
      });
      writeFileSync(shaPath, embeddedSha);
      logInfo('Extracted keytar binary', { path: targetPath });
    } catch (error) {
      logWarn('Failed to extract keytar binary', {
        cause: error,
        path: targetPath,
      });
      throw error;
    }
  }

  return targetPath;
}

/** Loads the native module at `keytarPath`; throws when it cannot load. */
export function loadKeytarModule(keytarPath: string): KeytarModule {
  // SAFETY: dlopen replaces `exports` with keytar.node's bindings or throws, and
  // callers check for getPassword before using the result.
  const keytarModule = { exports: {} as KeytarModule };
  // SAFETY: process.dlopen exists in Node and Bun but is missing from the
  // process typings this package uses.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (process as any).dlopen(keytarModule, keytarPath);
  return keytarModule.exports;
}

function loadKeytarFromPath(keytarPath: string): KeytarModule | null {
  try {
    return loadKeytarModule(keytarPath);
  } catch (error) {
    logWarn('Failed to load keytar native module via dlopen', {
      cause: error,
      path: keytarPath,
    });
    return null;
  }
}

let cachedKeytar: KeytarModule | null | undefined;

/**
 * Returns the embedded keytar module, extracting and loading it if necessary.
 * Returns null if keytar cannot be loaded (graceful degradation).
 *
 * Resolution order:
 *   1. FACTORY_KEYTAR_PATH per-dep override
 *   2. FACTORY_NPM_MODULES_DIR canonical sub-path (keytar/build/Release/keytar.node)
 *   3. Extract embedded binary from CLI SEA bundle
 */
export async function getEmbeddedKeytar(): Promise<KeytarModule | null> {
  if (cachedKeytar !== undefined) {
    return cachedKeytar;
  }

  try {
    // Check for user-provided override before extracting.
    const overridePath = resolveNpmDep(NpmDepKind.Keytar);
    const keytarPath = overridePath ?? extractKeytarBinary();
    cachedKeytar = loadKeytarFromPath(keytarPath);

    if (cachedKeytar) {
      logInfo('Loaded keytar', { path: keytarPath });
    }

    return cachedKeytar;
  } catch (error) {
    logWarn('Failed to load keytar', { cause: error });
    cachedKeytar = null;
    return null;
  }
}
