import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { getFactoryHome } from '@factory/runtime/cli/home';
import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';
import { getErrorCode, getErrorKind } from '@factory/utils/errors/errorCode';

import { getCliVersion } from '@/environment';
import { CHANGELOG_URL } from '@/services/changelog/constants';
import type { ChangelogEntry } from '@/services/changelog/types';
import { readBoundedRegularFileSync } from '@/utils/boundedFileRead';
import { deferStartupWarning } from '@/utils/startupTrace';

// First-frame path (header changelog hint): bounded like every other
// pre-render disk read so a corrupt oversized cache cannot delay paint.
const MAX_CHANGELOG_CACHE_BYTES = 1024 * 1024;

const DiskCacheSchema = z.object({
  cliVersion: z.string(),
  entry: z
    .object({
      version: z.string(),
      date: z.string(),
      features: z.array(z.string()),
    })
    .passthrough(),
  viewCount: z.number().int().nonnegative().optional(),
});

interface DiskCache {
  cliVersion: string;
  entry: ChangelogEntry;
  viewCount: number;
}

let cachedEntry: ChangelogEntry | undefined;
let changelogSuppressed = false;
let fetchStarted = false;
let diskCacheMemo:
  | { loaded: false }
  | {
      loaded: true;
      value: { entry: ChangelogEntry; viewCount: number } | undefined;
    } = { loaded: false };

/** Strip build metadata suffix (e.g. "0.85.1-build0004606" → "0.85.1"). */
function getBaseVersion(version: string): string {
  return version.replace(/-build\d+$/, '');
}

/** Extract major.minor from a version string (e.g. "v0.85.1" → "0.85"). */
function getMajorMinor(version: string): string {
  const stripped = version.replace(/^v/, '');
  const parts = stripped.split('.');
  return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : stripped;
}

function getCachePath(): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    'cache',
    'changelog.json'
  );
}

function loadDiskCache():
  | { entry: ChangelogEntry; viewCount: number }
  | undefined {
  if (diskCacheMemo.loaded) return diskCacheMemo.value;

  let value: { entry: ChangelogEntry; viewCount: number } | undefined;
  try {
    const { content } = readBoundedRegularFileSync(
      getCachePath(),
      MAX_CHANGELOG_CACHE_BYTES
    );
    // Startup telemetry carries no cache paths (they encode the user's home)
    // and no raw parse errors; the message plus a bounded reason is enough.
    if (content === undefined) {
      deferStartupWarning((warn) =>
        warn(
          '[ChangelogService] Ignoring oversized or irregular changelog disk cache'
        )
      );
      diskCacheMemo = { loaded: true, value: undefined };
      return undefined;
    }
    const parsed = DiskCacheSchema.safeParse(JSON.parse(content));
    if (!parsed.success) {
      deferStartupWarning((warn) =>
        warn('[ChangelogService] Ignoring malformed changelog disk cache', {
          count: parsed.error.issues.length,
        })
      );
    } else {
      const currentBase = getBaseVersion(getCliVersion() ?? '0.0.0');
      if (getBaseVersion(parsed.data.cliVersion) !== currentBase) {
        diskCacheMemo = { loaded: true, value: undefined };
        return undefined;
      }
      value = {
        entry: parsed.data.entry,
        viewCount: parsed.data.viewCount ?? 0,
      };
    }
  } catch (error) {
    // A missing cache is the ordinary first-launch case; anything else
    // (permissions, corrupt JSON) must stay distinguishable from it.
    if (getErrorCode(error) !== 'ENOENT') {
      deferStartupWarning((warn) =>
        warn('[ChangelogService] Failed to read changelog disk cache', {
          reason: getErrorKind(error),
        })
      );
    }
  }
  diskCacheMemo = { loaded: true, value };
  return value;
}

function persistDiskCache(entry: ChangelogEntry, viewCount: number): void {
  try {
    const cachePath = getCachePath();
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const data: DiskCache = {
      cliVersion: getCliVersion() ?? '0.0.0',
      entry,
      viewCount,
    };
    fs.writeFileSync(cachePath, JSON.stringify(data), 'utf-8');
    diskCacheMemo = { loaded: true, value: { entry, viewCount } };
  } catch (error) {
    // Non-critical for this session, but a persistent write failure would
    // re-show the changelog every launch; keep it visible in logs.
    deferStartupWarning((warn) =>
      warn('[ChangelogService] Failed to persist changelog disk cache', {
        reason: getErrorKind(error),
      })
    );
  }
}

/**
 * `## CLI v1.21.0 · Desktop v1.21.0 (November 25, 2026)`, or `## CLI v0.22.3
 * (October 21, 2025)` for a CLI-only release: one per release in the
 * generated changelog. The entry carries the CLI version.
 */
const RELEASE_HEADING =
  /^##\s+CLI\s+v([\w.-]+)(?:\s+·\s+Desktop\s+v[\w.-]+)?\s+\(([^)]+)\)\s*$/;
/** `<Update label="March 19" ...>` — entry wrapper Mintlify served. */
const LEGACY_ENTRY_START = /^<Update\s+label="([^"]+)"/;
const LEGACY_ENTRY_END = '</Update>';
/** Standalone `` `v0.82.0` `` line that carried a legacy entry's version. */
const LEGACY_VERSION_LINE = /^`(v[\d.]+)`$/;
const NEW_FEATURES_HEADING = /^#+\s+.*New features/i;
const SECTION_HEADING = /^#+\s+/;
const FEATURE_BULLET = /^[-*]\s+(.+)$/;

/**
 * Reads both shapes the docs changelog can serve: the release sections the
 * docs site generates from its structured records, and the `<Update>` blocks
 * Mintlify served. The legacy branch can go once Mintlify is retired.
 */
function parseChangelog(markdown: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  let legacyDate: string | null = null;
  let current: ChangelogEntry | null = null;
  let inNewFeatures = false;

  const closeEntry = (): void => {
    if (current && current.date) {
      entries.push(current);
    }
    current = null;
    inNewFeatures = false;
  };

  for (const line of markdown.split('\n')) {
    const trimmed = line.trim();

    const releaseHeading = trimmed.match(RELEASE_HEADING);
    if (releaseHeading) {
      closeEntry();
      current = {
        version: `v${releaseHeading[1]}`,
        date: releaseHeading[2],
        features: [],
      };
      continue;
    }

    const legacyStart = trimmed.match(LEGACY_ENTRY_START);
    if (legacyStart) {
      legacyDate = legacyStart[1];
      continue;
    }

    if (trimmed === LEGACY_ENTRY_END) {
      closeEntry();
      legacyDate = null;
      continue;
    }

    if (legacyDate !== null) {
      const legacyVersion = trimmed.match(LEGACY_VERSION_LINE);
      if (legacyVersion) {
        closeEntry();
        current = {
          version: legacyVersion[1],
          date: legacyDate,
          features: [],
        };
        legacyDate = null;
        continue;
      }
    }

    const entry: ChangelogEntry | null = current;
    if (entry === null) continue;

    if (NEW_FEATURES_HEADING.test(trimmed)) {
      inNewFeatures = true;
      continue;
    }
    if (inNewFeatures && SECTION_HEADING.test(trimmed)) {
      inNewFeatures = false;
      continue;
    }
    if (!inNewFeatures) continue;

    const bullet = trimmed.match(FEATURE_BULLET);
    if (bullet) {
      const feature = bullet[1].replace(/\*\*/g, '').trim();
      if (feature) {
        entry.features.push(feature);
      }
    }
  }

  closeEntry();
  return entries;
}

function findEntryForVersion(
  entries: ChangelogEntry[],
  cliVersion: string
): ChangelogEntry | undefined {
  if (entries.length === 0) return undefined;

  const normalized = cliVersion.startsWith('v') ? cliVersion : `v${cliVersion}`;

  // 1. Exact match on full version
  const exact = entries.find((e) => e.version === normalized);
  if (exact) return exact;

  // 2. Match on base version (strip build suffix)
  const base = getBaseVersion(normalized);
  if (base !== normalized) {
    const baseMatch = entries.find((e) => e.version === base);
    if (baseMatch) return baseMatch;
  }

  // 3. Match on major.minor (e.g. v0.85.1 matches entry v0.85.0)
  const mm = getMajorMinor(normalized);
  const mmMatch = entries.find((e) => getMajorMinor(e.version) === mm);
  if (mmMatch) return mmMatch;

  return undefined;
}

async function doFetch(): Promise<ChangelogEntry | undefined> {
  const { getRuntimeAuthConfig } = await import('@/environment');
  if (getRuntimeAuthConfig().airgapEnabled) {
    return undefined;
  }
  try {
    // eslint-disable-next-line no-restricted-globals -- CHANGELOG_URL is a public CDN, not the Factory backend
    const response = await fetch(CHANGELOG_URL, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      deferStartupWarning((warn) =>
        warn('[ChangelogService] Changelog fetch returned a non-OK status', {
          statusCode: response.status,
        })
      );
      return undefined;
    }
    const text = await response.text();
    const entries = parseChangelog(text);
    const version = getCliVersion() ?? '0.0.0';
    const entry = findEntryForVersion(entries, version);
    if (entry) {
      // Preserve existing viewCount when updating cached entry from network.
      // If no cache exists yet, start at 1 since this fetch will cause the
      // changelog to be shown for the first time in this session.
      const existing = loadDiskCache();
      persistDiskCache(entry, existing?.viewCount ?? 1);
    }
    return entry;
  } catch (error) {
    deferStartupWarning((warn) =>
      warn('[ChangelogService] Failed to fetch changelog', {
        reason: getErrorKind(error),
      })
    );
    return undefined;
  }
}

/**
 * Primes the header's changelog entry from the disk cache synchronously, so
 * the first frame can paint it, and refreshes the cache from the network once
 * `refreshAfter` settles (the TUI passes its post-input quiet window so the
 * fetch cannot contend with the first paint or typing).
 */
export function initChangelog(
  hideChangelog: boolean,
  refreshAfter: Promise<unknown> = Promise.resolve()
): void {
  if (hideChangelog) {
    changelogSuppressed = true;
  }

  // Suppressed processes (daemon/exec, or a hidden changelog) never paint the
  // header: return before marking the fetch started or spending the bounded
  // network fetch. Suppression is process-global; only `restoreChangelog`
  // re-enables a later visible init.
  if (changelogSuppressed) return;

  if (!cachedEntry) {
    const cached = loadDiskCache();
    if (cached) {
      cachedEntry = cached.entry;
    }
  }

  // Detached network fetch to update the disk cache for the next launch.
  // Never replace an entry already shown this session: the header is painted
  // from `cachedEntry` and must not change under an active screen.
  if (!fetchStarted) {
    fetchStarted = true;
    refreshAfter.then(doFetch).then(
      (entry) => {
        if (entry && !changelogSuppressed && !cachedEntry) {
          cachedEntry = entry;
        }
      },
      (error: unknown) => {
        // doFetch contains its own fetch handling; this covers a rejection
        // before its try (the environment import) so the detached task can
        // never become an unhandled rejection.
        deferStartupWarning((warn) =>
          warn('[ChangelogService] Detached changelog refresh failed', {
            reason: getErrorKind(error),
          })
        );
      }
    );
  }
}

export function dismissChangelog(): void {
  changelogSuppressed = true;
  cachedEntry = undefined;
  // Persist so it stays dismissed on next launch
  const cached = loadDiskCache();
  if (cached) {
    persistDiskCache(cached.entry, 2);
  }
}

export function restoreChangelog(): boolean {
  const cached = loadDiskCache();
  if (cached) {
    changelogSuppressed = false;
    cachedEntry = cached.entry;
    return true;
  }
  return false;
}

export function isChangelogDismissed(): boolean {
  return changelogSuppressed;
}

export function hasChangelogCache(): boolean {
  return loadDiskCache() !== undefined;
}

export function getChangelog(): ChangelogEntry | undefined {
  if (changelogSuppressed) return undefined;
  return cachedEntry;
}
