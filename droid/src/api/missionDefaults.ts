import {
  DEFAULT_USER_MISSION_DEFAULT_SETTINGS,
  GetUserMissionDefaultSettingsResponseSchema,
  MISSION_DEFAULTS_INCLUDE_DEFAULT_MACHINE_PARAM,
} from '@factory/common/api/user';
import { fetch } from '@factory/droid-core/api/fetch';
import { MissionMachineTargetKind } from '@factory/droid-sdk-core/protocol/session';
import { logWarn } from '@factory/logging';
import { FetchError, MetaError } from '@factory/logging/errors';
import {
  getActiveOrganizationId,
  getAuthedUser,
  getCachedPrincipalKind,
} from '@factory/runtime/auth';
import {
  loadMissionDefaultsDraft,
  saveMissionDefaultsDraft,
  toMissionDefaultsSaveRequest,
  toMissionDefaultsWithSizes,
} from '@factory/utils/mission';

import { MissionDefaultsAccess } from '@/api/enums';
import type {
  MissionDefaultsRead,
  MissionDefaultsSaveResult,
} from '@/api/types';
import { getRuntimeAuthConfig, isAirgapEnabled } from '@/environment';

import type {
  GetUserMissionDefaultSettingsResponse,
  UserMissionDefaultSettingsWithSizes,
} from '@factory/common/api/user';
import type { MissionDefaultsDraft } from '@factory/utils/mission';

const MISSION_DEFAULTS_ROUTE = '/api/user/settings/mission-defaults';
/** Asks for a computer default, which released clients are not sent. */
const MISSION_DEFAULTS_PATH = `${MISSION_DEFAULTS_ROUTE}?${MISSION_DEFAULTS_INCLUDE_DEFAULT_MACHINE_PARAM}=true`;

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
  | {
      key: string;
      settings: UserMissionDefaultSettingsWithSizes | null;
      computerDefaultSupported: boolean;
      readAt: number;
    }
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
  if (
    isAirgapEnabled() ||
    getRuntimeAuthConfig().deployment?.kind === 'customer-prem'
  ) {
    return MissionDefaultsAccess.Unsupported;
  }
  // The route admits humans only; a service principal has no mission
  // defaults and would only collect a 403 per request.
  if (getCachedPrincipalKind() === 'service') {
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

interface MissionDefaultsResponse {
  settings: GetUserMissionDefaultSettingsResponse['settings'];
  current: GetUserMissionDefaultSettingsResponse['current'];
  computerDefaultSupported: boolean;
}

async function parseMissionDefaultsResponse(
  response: Response
): Promise<MissionDefaultsResponse> {
  const raw: unknown = await response.json();
  const parsed = GetUserMissionDefaultSettingsResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new MetaError('Invalid workstream defaults response', {
      serializedErrors: parsed.error.issues,
    });
  }
  return {
    settings: parsed.data.settings,
    current: parsed.data.current,
    computerDefaultSupported: parsed.data.computerDefaultSupported === true,
  };
}

async function fetchMissionDefaults(): Promise<MissionDefaultsResponse> {
  return await parseMissionDefaultsResponse(
    await fetch(MISSION_DEFAULTS_PATH, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  );
}

function withSizes(
  response: MissionDefaultsResponse
): UserMissionDefaultSettingsWithSizes {
  return toMissionDefaultsWithSizes(
    loadMissionDefaultsDraft(response, DEFAULT_USER_MISSION_DEFAULT_SETTINGS)
  );
}

function cacheEntry(key: string, response: MissionDefaultsResponse) {
  return {
    key,
    settings: response.settings === null ? null : withSizes(response),
    computerDefaultSupported: response.computerDefaultSupported,
    readAt: Date.now(),
  };
}

async function refresh(): Promise<void> {
  if (getMissionDefaultsAccess() !== MissionDefaultsAccess.Available) return;
  const key = await resolveCacheKey();
  if (key === undefined) return;
  const now = Date.now();
  if (cache?.key === key && now - cache.readAt < CACHE_TTL_MS) return;
  if (now < retryNotBefore) return;
  try {
    const read = await fetchMissionDefaults();
    // A save that landed while this read was in flight is newer.
    if (cache?.key === key && cache.readAt > now) return;
    cache = cacheEntry(key, read);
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
  | UserMissionDefaultSettingsWithSizes
  | null
  | undefined {
  void refreshMissionDefaults();
  return cache?.settings;
}

/**
 * Whether the backend last read saves a computer as the default machine.
 * One that cannot drops a computer default from a save, along with the
 * default it replaced.
 */
export function isComputerDefaultSupported(): boolean {
  return cache?.computerDefaultSupported ?? false;
}

function hasMachineSize({
  defaultMachine,
  machines,
}: UserMissionDefaultSettingsWithSizes): boolean {
  return [...(defaultMachine ? [defaultMachine] : []), ...machines].some(
    ({ size }) => size !== undefined
  );
}

function toRead(response: MissionDefaultsResponse): MissionDefaultsRead {
  const { current } = response;
  return {
    settings: withSizes(response),
    ...(current && { current }),
    computerDefaultSupported: response.computerDefaultSupported,
  };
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
  MissionDefaultsRead | undefined
> {
  const key = await resolveAccessibleCacheKey();
  if (key === undefined) return undefined;
  const read = await fetchMissionDefaults();
  cache = cacheEntry(key, read);
  return toRead(read);
}

/** Sends one save; a 409 resolves with the settings the backend holds now. */
async function putMissionDefaults(
  draft: MissionDefaultsDraft,
  current: MissionDefaultsRead['current']
): Promise<{ conflict: boolean; response: MissionDefaultsResponse }> {
  const { query, body } = toMissionDefaultsSaveRequest(draft, { current });
  const response = await fetch(`${MISSION_DEFAULTS_ROUTE}?${query}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    throwOnHttpError: false,
  });
  const conflict = response.status === 409;
  if (!response.ok && !conflict) {
    throw new FetchError(await response.text(), response, {
      isFactoryBackendApi: true,
    });
  }
  return { conflict, response: await parseMissionDefaultsResponse(response) };
}

/**
 * Saves `draft`, edited from `opened`. Where `opened` has the one list the
 * save replaces it only while it still has that revision, with no read
 * first; when it changed meanwhile, `saveMissionDefaultsDraft` merges and
 * resends once, or nothing is saved and the conflicts come back with the
 * draft moved onto the new list. Without the one list it saves the
 * released view, which the backend merges into what it stores. Throws when
 * the save fails.
 */
export async function saveMissionDefaults(
  draft: MissionDefaultsDraft,
  opened: MissionDefaultsRead
): Promise<MissionDefaultsSaveResult> {
  const key = await resolveAccessibleCacheKey();
  if (key === undefined) {
    throw new MetaError('Workstream defaults need a signed-in account');
  }
  const settings = toMissionDefaultsWithSizes(draft);
  if (
    settings.defaultMachine?.target.kind ===
      MissionMachineTargetKind.Computer &&
    !opened.computerDefaultSupported
  ) {
    throw new MetaError(
      'This server cannot save a computer as the default machine yet'
    );
  }
  if (!opened.current) {
    if (hasMachineSize(settings)) {
      throw new MetaError('This server cannot save machine sizes yet');
    }
    const { conflict, response } = await putMissionDefaults(draft, undefined);
    if (conflict) {
      throw new MetaError('The server refused the save; try again.');
    }
    cache = cacheEntry(key, response);
    return { read: toRead(response), conflicts: [] };
  }
  const outcome = await saveMissionDefaultsDraft({
    draft,
    opened: opened.current,
    send: async (mine, current) => {
      const sent = await putMissionDefaults(mine, current);
      cache = cacheEntry(key, sent.response);
      return sent;
    },
  });
  const read = toRead(outcome.response);
  if (outcome.saved) return { read, conflicts: [] };
  if (outcome.conflicts.length === 0) {
    throw new MetaError(
      'Workstream defaults kept changing elsewhere while saving. Nothing was saved; try again.'
    );
  }
  return { read, draft: outcome.draft, conflicts: outcome.conflicts };
}
