/**
 * Bounded, signature-cached settings-FILE reads for pre-render startup
 * consumers (sandbox policy resolution). Settings interpretation stays with
 * its single owner, `SettingsManager` in `@factory/runtime`: this module
 * never merges, validates, or defaults settings — it hands the raw parsed
 * object (or a typed miss) to callers that must classify outcomes before the
 * manager exists, without re-reading files the manager will read again.
 */
import fs from 'node:fs';
import path from 'node:path';

import { parse as parseJsonc, type ParseError } from 'jsonc-parser';

import { isMissingFileError } from '@factory/runtime/json-store';

import { readBoundedRegularFile } from '@/utils/boundedFileRead';
import { MAX_STARTUP_SETTINGS_FILE_BYTES } from '@/utils/constants';
import type { StartupSettingsFileResult } from '@/utils/types';

const MAX_CACHED_STARTUP_SETTINGS_FILES = 64;
const settledFiles = new Map<
  string,
  {
    result: StartupSettingsFileResult;
    signature: string | undefined;
  }
>();
const pendingFiles = new Map<string, Promise<StartupSettingsFileResult>>();

function rememberSettledFile(
  key: string,
  value: {
    result: StartupSettingsFileResult;
    signature: string | undefined;
  }
): void {
  settledFiles.delete(key);
  settledFiles.set(key, value);
  while (settledFiles.size > MAX_CACHED_STARTUP_SETTINGS_FILES) {
    const oldestKey = settledFiles.keys().next().value;
    if (oldestKey === undefined) break;
    settledFiles.delete(oldestKey);
  }
}

function isSettingsObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parses settings-file content the way the startup file reads do, including
 * the size bound: content the bounded read would refuse is invalid here too,
 * so a caller vetting content before it reaches disk sees the same verdict
 * the next startup will.
 */
export function parseStartupSettingsContent(
  content: string
): StartupSettingsFileResult {
  if (Buffer.byteLength(content, 'utf8') > MAX_STARTUP_SETTINGS_FILE_BYTES) {
    return { status: 'invalid' };
  }
  const errors: ParseError[] = [];
  const parsed = parseJsonc(content, errors) as unknown;
  if (errors.length > 0 || !isSettingsObject(parsed)) {
    return { status: 'invalid' };
  }
  return { status: 'loaded', value: parsed };
}

function classifyReadError(
  error: unknown,
  filePath: string
): StartupSettingsFileResult {
  return isMissingFileError(error, filePath)
    ? { status: 'missing' }
    : { status: 'error', error };
}

function getFileSignature(stats: fs.Stats): string {
  return [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(
    ':'
  );
}

async function getFileSignatureIfPresent(
  filePath: string
): Promise<string | undefined> {
  try {
    return getFileSignature(await fs.promises.stat(filePath));
  } catch (error) {
    return isMissingFileError(error, filePath) ? 'missing' : undefined;
  }
}

async function readAndCacheStartupSettingsFile(
  key: string
): Promise<StartupSettingsFileResult> {
  let result: StartupSettingsFileResult;
  let signature: string | undefined;
  try {
    const read = await readBoundedRegularFile(
      key,
      MAX_STARTUP_SETTINGS_FILE_BYTES
    );
    signature = getFileSignature(read.stats);
    result =
      read.content === undefined
        ? { status: 'invalid' }
        : parseStartupSettingsContent(read.content);
  } catch (error) {
    result = classifyReadError(error, key);
    signature = await getFileSignatureIfPresent(key);
  }
  rememberSettledFile(key, { result, signature });
  return result;
}

/**
 * Reads and parses one startup settings file, sharing a single flight across
 * concurrent callers. A settled result is served only while the file's stat
 * signature is unchanged, so settings written after the first read are
 * observed instead of served stale.
 */
export function readStartupSettingsFile(
  filePath: string
): Promise<StartupSettingsFileResult> {
  const key = path.resolve(filePath);

  const pending = pendingFiles.get(key);
  if (pending) return pending;

  const next = (async () => {
    const settled = settledFiles.get(key);
    if (settled) {
      const signature = await getFileSignatureIfPresent(key);
      if (signature === settled.signature) {
        return settled.result;
      }
    }
    return await readAndCacheStartupSettingsFile(key);
  })().finally(() => {
    if (pendingFiles.get(key) === next) {
      pendingFiles.delete(key);
    }
  });
  pendingFiles.set(key, next);
  return next;
}
