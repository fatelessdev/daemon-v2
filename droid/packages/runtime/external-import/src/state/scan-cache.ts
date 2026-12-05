import { createHash } from 'node:crypto';

import {
  ExternalImportReasonCode,
  type ExternalImportSource,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import { SourceReadRefusal } from '../errors';
import {
  ENTRIES_PER_TURN,
  STATE_FILE_VERSION,
  UNCACHED_SKIP_REASONS,
} from './constants';
import { StateUnwritable } from './errors';
import { scanCachePath } from './paths';
import { ScanCacheEntrySchema, ScanCacheFileSchema } from './schema';
import {
  nextTurn,
  readStampedStateFile,
  stateFileStamp,
  writeStateFileParts,
} from './state-file';

import type { ImporterHost, SourceRoot } from '../types';
import type { KnownScanCache, ScanCacheEntry } from './types';

// The cache keeps no backup: an entry is used only while the file it
// describes has the size and time it records, so losing the cache costs a
// scan, never a wrong answer, and a backup would double every write.

/** What this process last knew each cache file to hold, by path. */
const knownCaches = new Map<string, KnownScanCache>();

/** The save of each cache file in progress, by path: one waits for the other. */
const cacheSaves = new Map<string, Promise<void>>();

/**
 * Entries as the schema parsed them, every loaded one included: their
 * fields are in the schema's order, so two equal entries write the same
 * JSON. Any other entry is parsed before it is written.
 */
const parsedEntries = new WeakSet<ScanCacheEntry>();

/**
 * Whether the facts are a refusal that can pass without the file changing,
 * which the cache never keeps.
 */
function isRetriedRefusal(entry: ScanCacheEntry): boolean {
  const reason = entry.facts.skip?.reason;
  return reason !== undefined && UNCACHED_SKIP_REASONS.has(reason);
}

/** The entry as JSON, its fields in the schema's order. */
function entryJson(entry: ScanCacheEntry): string {
  if (parsedEntries.has(entry)) return JSON.stringify(entry);
  const parsed = ScanCacheEntrySchema.safeParse(entry);
  return JSON.stringify(parsed.success ? parsed.data : entry);
}

/**
 * The cache file's text for `entries`, compact and in their order, in parts
 * a turn each, with its SHA-256. Two saves of equal entries in the same
 * order hash the same.
 */
async function cacheText(
  entries: Iterable<readonly [string, ScanCacheEntry]>
): Promise<{ parts: string[]; sha256: string }> {
  const hash = createHash('sha256');
  const parts: string[] = [];
  let part = `{"version":${STATE_FILE_VERSION},"entries":{`;
  let count = 0;
  for (const [path, entry] of entries) {
    if (count > 0 && count % ENTRIES_PER_TURN === 0) {
      hash.update(part);
      parts.push(part);
      part = '';
      await nextTurn();
    }
    part += `${count === 0 ? '' : ','}${JSON.stringify(path)}:${entryJson(entry)}`;
    count++;
  }
  part += '}}';
  hash.update(part);
  parts.push(part);
  return { parts, sha256: hash.digest('hex') };
}

/**
 * The cache file read whole: its entries, without one that does not parse
 * or that holds a refusal the next read may not repeat, and what it holds,
 * undefined when it is missing. A file that cannot be read, or is no cache
 * of this version, is logged.
 */
async function readCache(path: string): Promise<{
  entries: Map<string, ScanCacheEntry>;
  known?: KnownScanCache;
  unreadable?: true;
}> {
  const entries = new Map<string, ScanCacheEntry>();
  let file;
  try {
    file = await readStampedStateFile(path, ScanCacheFileSchema);
  } catch (error) {
    if (!(error instanceof StateUnwritable)) throw error;
    logWarn('[ExternalImport] Scan cache could not be read', error.logFields());
    return { entries, unreadable: true };
  }
  if (file === undefined) return { entries };
  const { read } = file;
  if (read.kind === 'newer') {
    return { entries, known: { kind: 'newer', stamp: file.stamp } };
  }
  let dropped = false;
  for (const [index, [entryPath, value]] of Object.entries(
    read.value.entries
  ).entries()) {
    if (index > 0 && index % ENTRIES_PER_TURN === 0) await nextTurn();
    const parsed = ScanCacheEntrySchema.safeParse(value);
    if (parsed.success && !isRetriedRefusal(parsed.data)) {
      parsedEntries.add(parsed.data);
      entries.set(entryPath, parsed.data);
    } else {
      dropped = true;
    }
  }
  const { sha256 } = await cacheText(entries);
  return {
    entries,
    known: {
      kind: 'current',
      stamp: file.stamp,
      sha256: dropped ? undefined : sha256,
    },
  };
}

/**
 * The level 1 facts cached for one source, by file path. A missing,
 * unreadable or newer cache is empty; an entry that does not parse, or that
 * holds a refusal the next read may not repeat, is left out. The file is
 * read and parsed a few hundred entries a turn.
 */
export async function loadScanCache(
  host: ImporterHost,
  source: ExternalImportSource
): Promise<Map<string, ScanCacheEntry>> {
  const path = scanCachePath(host, source);
  const { entries, known } = await readCache(path);
  if (known) knownCaches.set(path, known);
  else knownCaches.delete(path);
  return entries;
}

/** Whether the read layer says the file is gone from every root that could hold it. */
async function isGone(
  host: ImporterHost,
  roots: readonly SourceRoot[],
  path: string
): Promise<boolean> {
  for (const root of roots) {
    try {
      await host.readSource.stat(root, path);
      return false;
    } catch (error) {
      if (!(error instanceof SourceReadRefusal)) throw error;
      if (
        error.reason === ExternalImportReasonCode.NotFound ||
        error.reason === ExternalImportReasonCode.OutsideRoot
      ) {
        continue;
      }
      logWarn('External import scan cache kept an entry it could not check', {
        reason: error.reason,
      });
      return false;
    }
  }
  return true;
}

async function saveCacheNow(
  host: ImporterHost,
  path: string,
  entries: Map<string, ScanCacheEntry>,
  prune:
    | { roots: readonly SourceRoot[]; listed: ReadonlySet<string> }
    | undefined
): Promise<void> {
  // The file is read again only when it is not the one this process last
  // loaded or wrote. Another process that replaces the file twice within one
  // tick of the file system's clock can get back the inode of the copy
  // known, and then, with the same size, the same stamp (see
  // `stateFileWrites`). One save may then be skipped, or write over that
  // process's cache, even a newer Factory's. Either costs a scan, never a
  // wrong answer.
  let known = knownCaches.get(path);
  let unreadable: true | undefined;
  const stamp = await stateFileStamp(path);
  if (stamp === undefined || known?.stamp !== stamp) {
    // An unreadable cache is replaced; the write moves it aside first.
    ({ known, unreadable } = await readCache(path));
  }
  if (known?.kind === 'newer') return;
  const kept: [string, ScanCacheEntry][] = [];
  for (const [entryPath, entry] of entries) {
    if (isRetriedRefusal(entry)) continue;
    if (
      prune &&
      !prune.listed.has(entryPath) &&
      (await isGone(host, prune.roots, entryPath))
    ) {
      continue;
    }
    kept.push([entryPath, entry]);
  }
  const { parts, sha256 } = await cacheText(kept);
  if (known?.kind === 'current' && known.sha256 === sha256) return;
  try {
    const written = await writeStateFileParts(path, parts, {
      moveAside: unreadable !== undefined,
    });
    knownCaches.set(path, { kind: 'current', stamp: written, sha256 });
  } catch (error) {
    knownCaches.delete(path);
    if (!(error instanceof StateUnwritable)) throw error;
    logWarn('External import scan cache not saved', error.logFields());
  }
}

/**
 * Writes the cache for one source, best effort, and only when the entries
 * it would write differ from the ones the file holds. With `prune`, an
 * entry the listing did not just see, and whose file the read layer no
 * longer finds under any of the roots, is dropped; an entry the listing saw
 * is kept without a check. An entry whose facts are a refusal such as
 * `permission_denied` is not written, so a later scan reads the file
 * again. A cache written by a newer Factory is left as it is. The file is
 * written compactly, a few hundred entries a turn, and two saves of one
 * source in this process take turns.
 */
export async function saveScanCache(
  host: ImporterHost,
  source: ExternalImportSource,
  entries: Map<string, ScanCacheEntry>,
  prune?: { roots: readonly SourceRoot[]; listed: ReadonlySet<string> }
): Promise<void> {
  const path = scanCachePath(host, source);
  const save = (cacheSaves.get(path) ?? Promise.resolve()).then(() =>
    saveCacheNow(host, path, entries, prune)
  );
  const settled = save.catch(() => undefined);
  cacheSaves.set(path, settled);
  try {
    await save;
  } finally {
    if (cacheSaves.get(path) === settled) cacheSaves.delete(path);
  }
}
