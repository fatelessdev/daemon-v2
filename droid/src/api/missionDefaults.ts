import {
  DEFAULT_USER_MISSION_DEFAULT_SETTINGS,
  GetUserMissionDefaultSettingsResponseSchema,
} from '@factory/common/api/user';
import { fetch } from '@factory/droid-core/api/fetch';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getActiveOrganizationId,
  getAuthedUser,
  getCachedPrincipalKind,
} from '@factory/runtime/auth';

import { MissionDefaultsAccess } from '@/api/enums';
import { getRuntimeAuthConfig, isAirgapEnabled } from '@/environment';

import type { UserMissionDefaultSettings } from '@factory/common/api/user';

const MISSION_DEFAULTS_PATH = '/api/user/settings/mission-defaults';

/** How long a read trusts the cache before refreshing behind it. */
const CACHE_TTL_MS = 60_000;
/** A failed refresh waits this long before the next attempt. */
const RETRY_DELAY_MS = CACHE_TTL_MS;
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * `settings` is null for a user who never saved any. `key` names the backend,
 * user and organization the settings belong to, so a process that changes
 * identity does not keep serving another principal's defaults.
 */
let cache:
  | { key: string; settings: UserMissionDefaultSettings | null; readAt: number }
  | undefined;
let retryNotBefore = 0;
let pendingRefresh: Promise<void> | undefined;

async function resolveCacheKey(): Promise<string | undefined> {
  const config = getRuntimeAuthConfig();
  const user = await getAuthedUser(config);
  if (!user) return undefined;
  const organizationId = (await getActiveOrganizationId(config)) ?? user.orgId;
  return `${config.apiBaseUrl}|${user.userId}|${organizationId ?? ''}`;
}

/** Whether this session can read and change the user's Mission Defaults. */
export function getMissionDefaultsAccess(): MissionDefaultsAccess {
  if (getRuntimeAuthConfig().deployment?.kind === 'customer-prem') {
    return MissionDefaultsAccess.Unsupported;
  }
  // The route admits humans only; a service principal has no mission
  // defaults and would only collect a 403 per request.
  if (isAirgapEnabled() || getCachedPrincipalKind() === 'service') {
    return MissionDefaultsAccess.NeedsAccount;
  }
  return MissionDefaultsAccess.Available;
}

/** Whether Mission Defaults exist for this session at all, to show or open. */
export function isMissionDefaultsSupported(
  access: MissionDefaultsAccess = getMissionDefaultsAccess()
): boolean {
  return access !== MissionDefaultsAccess.Unsupported;
}

async function parseMissionDefaultsResponse(
  response: Response
): Promise<UserMissionDefaultSettings | null> {
  const parsed = GetUserMissionDefaultSettingsResponseSchema.safeParse(
    await response.json()
  );
  if (!parsed.success) {
    throw new MetaError('Invalid workstream defaults response', {
      serializedErrors: parsed.error.issues,
    });
  }
  return parsed.data.settings;
}

async function fetchMissionDefaults(): Promise<UserMissionDefaultSettings | null> {
  return await parseMissionDefaultsResponse(
    await fetch(MISSION_DEFAULTS_PATH, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  );
}

async function refresh(): Promise<void> {
  if (getMissionDefaultsAccess() !== MissionDefaultsAccess.Available) return;
  const key = await resolveCacheKey();
  if (key === undefined) return;
  const now = Date.now();
  if (cache?.key === key && now - cache.readAt < CACHE_TTL_MS) return;
  if (now < retryNotBefore) return;
  try {
    const settings = await fetchMissionDefaults();
    // A save that landed while this read was in flight is newer.
    if (cache?.key === key && cache.readAt > now) return;
    cache = { key, settings, readAt: Date.now() };
  } catch (error) {
    retryNotBefore = Date.now() + RETRY_DELAY_MS;
    logWarn('Failed to read mission defaults; keeping the last known value', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  }
}

/**
 * Brings the cache up to date for the current identity when it is stale or
 * missing; overlapping calls share one request. Never throws: a failed read
 * leaves the last known settings in place.
 */
export function refreshMissionDefaults(): Promise<void> {
  if (!pendingRefresh) {
    pendingRefresh = refresh().finally(() => {
      pendingRefresh = undefined;
    });
  }
  return pendingRefresh;
}

/**
 * The signed-in user's Missions 2.0 defaults as last read from the backend,
 * without waiting: a stale cache is served and refreshed behind the read.
 * Undefined until the first read lands (or when nothing can be read), null
 * for a user who never saved any; callers fall back to the defaults either way.
 */
export function getCachedMissionDefaults():
  | UserMissionDefaultSettings
  | null
  | undefined {
  void refreshMissionDefaults();
  return cache?.settings;
}

async function resolveAccessibleCacheKey(): Promise<string | undefined> {
  return getMissionDefaultsAccess() === MissionDefaultsAccess.Available
    ? await resolveCacheKey()
    : undefined;
}

/**
 * Reads the settings from the backend now, past the cache, and caches them;
 * the built-in defaults for a user who never saved any, and undefined when
 * no signed-in account can read them. Throws when the read fails.
 */
export async function readMissionDefaults(): Promise<
  UserMissionDefaultSettings | undefined
> {
  const key = await resolveAccessibleCacheKey();
  if (key === undefined) return undefined;
  const settings = await fetchMissionDefaults();
  cache = { key, settings, readAt: Date.now() };
  return settings ?? DEFAULT_USER_MISSION_DEFAULT_SETTINGS;
}

/**
 * Saves `edit` applied to the settings as the backend holds them now, so a
 * change made elsewhere since they were shown is kept: the PUT replaces the
 * whole object. Resolves with the saved settings; throws when the read or
 * the save fails.
 */
export async function updateMissionDefaults(
  edit: (current: UserMissionDefaultSettings) => UserMissionDefaultSettings
): Promise<UserMissionDefaultSettings> {
  const key = await resolveAccessibleCacheKey();
  if (key === undefined) {
    throw new MetaError('Workstream defaults need a signed-in account');
  }
  const current =
    (await fetchMissionDefaults()) ?? DEFAULT_USER_MISSION_DEFAULT_SETTINGS;
  const settings = await parseMissionDefaultsResponse(
    await fetch(MISSION_DEFAULTS_PATH, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: edit(current) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  );
  cache = { key, settings, readAt: Date.now() };
  return settings ?? DEFAULT_USER_MISSION_DEFAULT_SETTINGS;
}
