import { createHash } from 'crypto';
import path from 'path';

import { getFactoryHome } from '@factory/runtime/cli/home';
import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  COMMAND_CATALOG_CACHE_VERSION,
  parseSlashCommandCatalogCache,
  parseSlashCommandCatalogStartupMetadata,
  type SlashCommandCatalogCache,
  type SlashCommandCatalogStartupMetadata,
} from '@/commands/commandCatalogCache/schema';
import { readBoundedRegularFile } from '@/utils/boundedFileRead';

const COMMAND_CATALOG_CACHE_DIRECTORY = 'cache/slash-command-catalogs';
const COMMAND_CATALOG_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const COMMAND_CATALOG_STARTUP_METADATA_MAX_BYTES = 16 * 1024;
const MAX_CACHED_COMMAND_CATALOG_CWDS = 8;
const cacheReadsByCwd = new Map<
  string,
  Promise<SlashCommandCatalogCache | null>
>();
const startupMetadataReadsByCwd = new Map<
  string,
  Promise<SlashCommandCatalogStartupMetadata | null>
>();

function rememberCwdRead<T>(
  reads: Map<string, Promise<T>>,
  cwd: string,
  read: Promise<T>
): void {
  reads.delete(cwd);
  reads.set(cwd, read);
  while (reads.size > MAX_CACHED_COMMAND_CATALOG_CWDS) {
    const oldestCwd = reads.keys().next().value;
    if (oldestCwd === undefined) break;
    reads.delete(oldestCwd);
  }
}

function getCommandCatalogCacheKey(cwd: string): string {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 32);
}

function getCommandCatalogCacheDirectory(): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    COMMAND_CATALOG_CACHE_DIRECTORY
  );
}

export function getCommandCatalogCachePath(cwd: string): string {
  return path.join(
    getCommandCatalogCacheDirectory(),
    `${getCommandCatalogCacheKey(cwd)}.json`
  );
}

export function getCommandCatalogStartupMetadataPath(cwd: string): string {
  return path.join(
    getCommandCatalogCacheDirectory(),
    `${getCommandCatalogCacheKey(cwd)}.startup.json`
  );
}

export function serializeCommandCatalogStartupMetadata(
  cwd: string,
  skillsCount: number
): string | null {
  const payload = JSON.stringify({
    version: COMMAND_CATALOG_CACHE_VERSION,
    cwd,
    skillsCount,
  });
  if (
    Buffer.byteLength(payload, 'utf8') >
    COMMAND_CATALOG_STARTUP_METADATA_MAX_BYTES
  ) {
    return null;
  }
  return payload;
}

async function readBoundedCatalogFile(
  filePath: string,
  maxBytes: number
): Promise<string | undefined> {
  try {
    return (await readBoundedRegularFile(filePath, maxBytes)).content;
  } catch (error) {
    // A missing cache is an ordinary cold-cache startup.
    if (['ENOENT', 'ENOTDIR'].includes(getErrorCode(error) ?? '')) {
      return undefined;
    }
    throw error;
  }
}

async function readCommandCatalogStartupMetadataFromDisk(
  cwd: string
): Promise<SlashCommandCatalogStartupMetadata | null> {
  const content = await readBoundedCatalogFile(
    getCommandCatalogStartupMetadataPath(cwd),
    COMMAND_CATALOG_STARTUP_METADATA_MAX_BYTES
  );
  if (content === undefined) return null;
  const metadata = parseSlashCommandCatalogStartupMetadata(JSON.parse(content));
  return metadata?.cwd === cwd ? metadata : null;
}

export function readCommandCatalogStartupMetadata(
  cwd: string
): Promise<SlashCommandCatalogStartupMetadata | null> {
  const existingRead = startupMetadataReadsByCwd.get(cwd);
  if (existingRead) return existingRead;

  const read = readCommandCatalogStartupMetadataFromDisk(cwd);
  rememberCwdRead(startupMetadataReadsByCwd, cwd, read);
  return read;
}

async function readCommandCatalogCacheFromDisk(
  cwd: string
): Promise<SlashCommandCatalogCache | null> {
  const content = await readBoundedCatalogFile(
    getCommandCatalogCachePath(cwd),
    COMMAND_CATALOG_CACHE_MAX_BYTES
  );
  if (content === undefined) return null;
  const cache = parseSlashCommandCatalogCache(JSON.parse(content));
  if (!cache || cache.cwd !== cwd) {
    return null;
  }
  return cache;
}

export function readCommandCatalogCache(
  cwd: string
): Promise<SlashCommandCatalogCache | null> {
  const existingRead = cacheReadsByCwd.get(cwd);
  if (existingRead) return existingRead;

  const read = readCommandCatalogCacheFromDisk(cwd);
  rememberCwdRead(cacheReadsByCwd, cwd, read);
  return read;
}

export function invalidateCommandCatalogCacheRead(cwd: string): void {
  cacheReadsByCwd.delete(cwd);
  startupMetadataReadsByCwd.delete(cwd);
}
