/**
 * Utility for listing files using ripgrep
 */

import { execFile } from 'child_process';
import { promisify } from 'util';

import {
  FILE_LISTING_EXCLUDED_DIRS,
  FILE_LISTING_EXCLUDED_FILE,
} from './constants';
import {
  applyByteCap,
  buildBreadthFirstSkeleton,
  normalizeRipgrepStdout,
  sortShallowestFirst,
} from './file-listing-utils';

import type { DaemonListFilesResult } from '@factory/droid-sdk-core/protocol/daemon';

const execFileAsync = promisify(execFile);

const RIPGREP_DEFAULTS = {
  TIMEOUT: 10_000, // 10 seconds
  MAX_BUFFER: 100 * 1024 * 1024, // 100MB
};

// Budgets for the breadth-first fallback walk used when a ripgrep scan dies
// partway (timeout, maxBuffer overflow, or exit-code-2 partial output).
const BREADTH_FIRST_DEFAULTS = {
  MAX_ENTRIES: 25_000,
  MAX_DEPTH: 8,
  TIMEOUT: 5_000,
};

type FileListingResult = DaemonListFilesResult & { truncated: boolean };

interface FileListingOptions {
  /** Host-resolved path to the ripgrep executable. */
  ripgrepPath: string;
  showHidden?: boolean;
  timeout?: number;
  maxBuffer?: number;
  /**
   * Cap the number of returned paths. When the listing exceeds the cap,
   * results are sorted shallowest-first before truncation so top-level
   * project files survive and deeply nested (usually vendored) paths are
   * dropped.
   */
  maxFiles?: number;
  /** Approximate UTF-8 byte budget for the serialized path array. */
  maxBytes?: number;
}

interface InFlightListing {
  cwd: string;
  /** Epoch ms when the scan started: what it lists is at least that current. */
  scanStartedAt: number;
  result: Promise<FileListingResult>;
  detached: boolean;
  /** A later caller needed a newer scan and replaced this one in the registry. */
  displaced: boolean;
}

const inFlightListings = new Map<string, InFlightListing>();

function getListingCacheKey(cwd: string, options: FileListingOptions): string {
  return JSON.stringify([
    cwd,
    options.showHidden ?? false,
    options.timeout ?? RIPGREP_DEFAULTS.TIMEOUT,
    options.maxBuffer ?? RIPGREP_DEFAULTS.MAX_BUFFER,
    options.ripgrepPath,
    options.maxFiles ?? null,
    options.maxBytes ?? null,
  ]);
}

async function listFilesUncoalesced(
  cwd: string,
  options: FileListingOptions
): Promise<FileListingResult> {
  const {
    showHidden = false,
    timeout = RIPGREP_DEFAULTS.TIMEOUT,
    maxBuffer = RIPGREP_DEFAULTS.MAX_BUFFER,
    maxFiles,
    maxBytes,
  } = options;

  const args = [
    '--files',
    '--no-messages', // Suppress error messages about permission denied
    '--null', // NUL-terminated paths: a path can itself contain a newline
    '--path-separator',
    '/',
  ];

  if (showHidden) {
    args.push('--hidden');
  }

  // Prefix with `**/`: rg globs containing a slash are otherwise anchored
  // to the search root and miss nested workspace caches.
  for (const dir of FILE_LISTING_EXCLUDED_DIRS) {
    args.push('--glob', `!**/${dir}/**`);
  }
  args.push('--glob', `!**/${FILE_LISTING_EXCLUDED_FILE}`);

  args.push('.');

  const parseOutput = (stdout: string): FileListingResult => {
    let files = normalizeRipgrepStdout(stdout);
    const totalFiles = files.length;
    let truncated = false;
    if (maxFiles !== undefined && files.length > maxFiles) {
      files = sortShallowestFirst(files).slice(0, maxFiles);
      truncated = true;
    }
    if (maxBytes !== undefined) {
      const byteCap = applyByteCap(files, maxBytes);
      files = byteCap.files;
      truncated = truncated || byteCap.capped;
    }
    return {
      files,
      totalFiles,
      truncated,
    };
  };

  // A "dirty" scan died partway through ripgrep's DEPTH-first walk, so the
  // surviving stdout is an arbitrary walk prefix: entire top-level folders
  // can be missing. Restore breadth-first completeness with a bounded
  // level-order walk and merge it with whatever ripgrep produced.
  const buildDirtyResult = async (
    partialStdout: string
  ): Promise<FileListingResult> => {
    const skeleton = await buildBreadthFirstSkeleton(cwd, {
      showHidden,
      maxEntries: BREADTH_FIRST_DEFAULTS.MAX_ENTRIES,
      maxDepth: BREADTH_FIRST_DEFAULTS.MAX_DEPTH,
      timeoutMs: BREADTH_FIRST_DEFAULTS.TIMEOUT,
      excludedDirNames: FILE_LISTING_EXCLUDED_DIRS,
    });
    let files = sortShallowestFirst([
      ...new Set([...skeleton.files, ...normalizeRipgrepStdout(partialStdout)]),
    ]);
    let capped = false;
    if (maxFiles !== undefined && files.length > maxFiles) {
      files = files.slice(0, maxFiles);
      capped = true;
    }
    if (maxBytes !== undefined) {
      const byteCap = applyByteCap(files, maxBytes);
      files = byteCap.files;
      capped = capped || byteCap.capped;
    }
    let completeDepth = skeleton.completeDepth;
    if (capped) {
      // The caps cut the depth-sorted merged list, so the cut level is the
      // depth of the last retained entry; only levels shallower than it are
      // guaranteed intact.
      const cutDepth =
        files.length > 0 ? files[files.length - 1]!.split('/').length : 1;
      completeDepth = Math.min(completeDepth, cutDepth - 1);
    }
    const directories = skeleton.directories.filter(
      (dir) => dir.split('/').length <= completeDepth
    );
    return { files, directories, completeDepth, truncated: true };
  };

  try {
    const result = await execFileAsync(options.ripgrepPath, args, {
      cwd,
      encoding: 'utf8',
      timeout,
      maxBuffer,
    });

    if (!result.stdout) {
      return { files: [], totalFiles: 0, truncated: false };
    }

    return parseOutput(result.stdout);
  } catch (error: unknown) {
    // Handle ripgrep errors
    if (error && typeof error === 'object') {
      const code = 'code' in error ? error.code : undefined;
      const stdout =
        'stdout' in error && typeof error.stdout === 'string'
          ? error.stdout
          : undefined;
      const killed = 'killed' in error ? error.killed : undefined;
      const outputLimitExceeded = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

      // Exit code 1 means "no matches found" which is OK for file listing
      if (code === 1) {
        return { files: [], totalFiles: 0, truncated: false };
      }

      // Exit code 2 means ripgrep encountered errors (e.g. permission denied on some dirs)
      // but may still have produced partial results in stdout
      if (code === 2 && stdout) {
        return buildDirtyResult(stdout);
      }

      if (outputLimitExceeded && stdout) {
        const lastCompletePathEnd = stdout.lastIndexOf('\0');
        return buildDirtyResult(stdout.slice(0, lastCompletePathEnd + 1));
      }

      // Process killed (e.g. timeout exceeded). The error object may still
      // carry a partial stdout; keep it (sliced to the last complete path).
      if (killed) {
        const lastCompletePathEnd = stdout?.lastIndexOf('\0') ?? -1;
        return buildDirtyResult(
          stdout?.slice(0, lastCompletePathEnd + 1) ?? ''
        );
      }
    }

    // Re-throw other errors
    throw error;
  }
}

/**
 * Lists files with truncation metadata. Identical concurrent scans share one
 * ripgrep process, which avoids duplicate CPU and I/O when multiple renderer
 * observers request the same workspace at once. `detached` reports that
 * {@link detachInFlightListings} dropped the scan while it ran, so its result
 * may predate a file change.
 *
 * A listing is current as of a moment when its scan started strictly after
 * that moment: a scan started in the same millisecond may have passed a
 * directory before a change in that millisecond landed there. A caller
 * that needs the tree as of `scannedSince` (epoch ms) therefore joins only
 * a scan started after it, starting one otherwise. The scan it replaces
 * still answers the callers already waiting on it, whose own bound it met,
 * but is flagged `displaced` so that no cache keeps it over the newer scan.
 * Every cache of these listings reads `scanStartedAt` against the same
 * bound.
 */
export async function listFilesWithChangeTracking(
  cwd: string,
  options: FileListingOptions & { scannedSince?: number }
): Promise<{
  result: FileListingResult;
  detached: boolean;
  displaced: boolean;
  scanStartedAt: number;
}> {
  const { scannedSince, ...listingOptions } = options;
  const cacheKey = getListingCacheKey(cwd, listingOptions);
  let entry = inFlightListings.get(cacheKey);
  if (
    !entry ||
    (scannedSince !== undefined && entry.scanStartedAt <= scannedSince)
  ) {
    if (entry) entry.displaced = true;
    const created: InFlightListing = {
      cwd,
      scanStartedAt: Date.now(),
      result: listFilesUncoalesced(cwd, listingOptions),
      detached: false,
      displaced: false,
    };
    // A detached entry may already have been replaced by a fresh scan.
    const release = () => {
      if (inFlightListings.get(cacheKey) === created) {
        inFlightListings.delete(cacheKey);
      }
    };
    void created.result.then(release, release);
    inFlightListings.set(cacheKey, created);
    entry = created;
  }
  const result = await entry.result;
  return {
    result,
    detached: entry.detached,
    displaced: entry.displaced,
    scanStartedAt: entry.scanStartedAt,
  };
}

/**
 * Detach in-flight scans whose cwd a file change may have made stale: later
 * calls start a fresh scan instead of joining one, while callers already
 * waiting still get the old result, flagged `detached`.
 */
export function detachInFlightListings(
  isAffected: (cwd: string) => boolean
): void {
  for (const [key, entry] of inFlightListings) {
    if (isAffected(entry.cwd)) {
      entry.detached = true;
      inFlightListings.delete(key);
    }
  }
}

/** Lists files with truncation metadata, sharing identical concurrent scans. */
export async function listFilesWithMetadata(
  cwd: string,
  options: FileListingOptions
): Promise<FileListingResult> {
  return (await listFilesWithChangeTracking(cwd, options)).result;
}

/**
 * List all files in a directory using ripgrep
 */
export async function listFiles(
  cwd: string,
  options: FileListingOptions
): Promise<string[]> {
  return (await listFilesWithMetadata(cwd, options)).files;
}
