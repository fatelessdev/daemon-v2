import * as fs from 'fs';

import { logWarn } from '@factory/logging';
import { getErrorCode, getErrorKind } from '@factory/utils/errors';

import { isPathOutsideCwd } from '../../server/handlers/canonical-path-safety';
import {
  detachInFlightListings,
  listFilesWithChangeTracking,
} from '../file-listing';

import type { RipgrepListing, RipgrepListingLoad } from './types';

/**
 * The ripgrep listing cache: one uncapped scan per cwd, shared by the
 * fuzzy-search fallback and file link resolution, dropped on TTL, LRU
 * pressure, or a workspace change.
 */

const RIPGREP_INDEX_TTL_MS = 15_000;
/** Covers clicks that alternate between a few open workspaces. */
const MAX_RIPGREP_LISTINGS = 4;

interface CachedRipgrepListing {
  listing: RipgrepListing;
  expiry: ReturnType<typeof setTimeout>;
}

/** Keyed by {@link ripgrepListingKey}, least recently used first. */
const ripgrepListings = new Map<string, CachedRipgrepListing>();

function ripgrepListingKey(cwd: string, showHidden: boolean): string {
  return `${showHidden ? 'hidden' : 'visible'}:${cwd}`;
}

function dropRipgrepListing(key: string): void {
  const cached = ripgrepListings.get(key);
  if (cached) {
    clearTimeout(cached.expiry);
    ripgrepListings.delete(key);
  }
}

function getCachedRipgrepListing(
  cwd: string,
  showHidden: boolean
): RipgrepListing | undefined {
  const key = ripgrepListingKey(cwd, showHidden);
  const cached = ripgrepListings.get(key);
  if (!cached) {
    return undefined;
  }
  // A hit only moves the entry in the eviction order; it keeps its TTL.
  ripgrepListings.delete(key);
  ripgrepListings.set(key, cached);
  return cached.listing;
}

/**
 * Cache `listing` until its TTL ends, evicting the least recently used
 * listing past the cap. The timer drops it rather than a check on the next
 * read, so an idle daemon does not keep a large tree's listing.
 */
function cacheRipgrepListing(listing: RipgrepListing): void {
  const key = ripgrepListingKey(listing.cwd, listing.showHidden);
  dropRipgrepListing(key);
  for (const oldest of ripgrepListings.keys()) {
    if (ripgrepListings.size < MAX_RIPGREP_LISTINGS) {
      break;
    }
    dropRipgrepListing(oldest);
  }
  const expiry = setTimeout(() => {
    dropRipgrepListing(key);
  }, RIPGREP_INDEX_TTL_MS);
  expiry.unref();
  ripgrepListings.set(key, { listing, expiry });
}

/**
 * Drop cached listings and detach scans in flight for any cwd inside
 * `workspaceRoot`: a detached scan's possibly stale result is neither cached
 * nor handed to later requests.
 */
export function invalidateRipgrepListings(workspaceRoot: string): void {
  for (const [key, { listing }] of ripgrepListings) {
    if (!isPathOutsideCwd(workspaceRoot, listing.realCwd)) {
      dropRipgrepListing(key);
    }
  }
  detachInFlightListings((cwd) => !isPathOutsideCwd(workspaceRoot, cwd));
}

/**
 * The listing for cwd/showHidden: the cached one when it is current as of
 * `scannedSince` (epoch ms, the bound `listFilesWithChangeTracking`
 * defines), else a new scan, which concurrent loads of one cwd share
 * through file-listing. Fuzzy search passes no bound and takes any cached
 * listing. An unavailable ripgrep executable and a missing cwd or binary
 * (ENOENT) reject; any other scan failure is logged, resolves `ok: false`,
 * and is not cached.
 */
export async function loadRipgrepListing(params: {
  cwd: string;
  showHidden: boolean;
  resolveRipgrepPath: () => Promise<string>;
  scannedSince?: number;
}): Promise<RipgrepListingLoad> {
  const { cwd, showHidden, resolveRipgrepPath, scannedSince } = params;
  const cached = getCachedRipgrepListing(cwd, showHidden);
  if (
    cached &&
    (scannedSince === undefined || cached.scanStartedAt > scannedSince)
  ) {
    return { ok: true, listing: cached };
  }
  // Resolve outside the scan catch so an unavailable executable fails the
  // request instead of being cached as an empty search index.
  const ripgrepPath = await resolveRipgrepPath();

  try {
    const realCwd = await fs.promises.realpath(cwd);
    // Scan the canonical cwd: invalidation matches it against canonical
    // workspace roots.
    const { result, detached, displaced, scanStartedAt } =
      await listFilesWithChangeTracking(realCwd, {
        showHidden,
        ripgrepPath,
        scannedSince,
      });
    const listing: RipgrepListing = {
      cwd,
      realCwd,
      showHidden,
      scanStartedAt,
      files: result.files,
      truncated: result.truncated || detached,
      fuseByMaxResults: new Map(),
    };
    if (!detached && !displaced) {
      cacheRipgrepListing(listing);
    }
    return { ok: true, listing };
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') throw error;
    // Scan errors can embed the cwd; log only their kind.
    logWarn('[Daemon] File search ripgrep fallback failed to list files', {
      error: getErrorKind(error),
    });
    return { ok: false };
  }
}

/** Drop every cached listing. Exported for tests. */
export function _resetRipgrepListingsForTesting(): void {
  for (const key of [...ripgrepListings.keys()]) {
    dropRipgrepListing(key);
  }
}
