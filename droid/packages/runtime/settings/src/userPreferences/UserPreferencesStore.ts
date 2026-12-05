import { createHash } from 'node:crypto';
import { copyFileSync, existsSync } from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { UserPreferencesSchema } from '@factory/common/api/prem';
import { AutonomyModeSchema } from '@factory/common/settings';
import { logException, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { parseAutonomyMode } from '@factory/utils/autonomy';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors';
import { canonicalJsonStringify } from '@factory/utils/json';

import { getFactoryHome } from '../../../cli/src';
import { getFactoryHomeOperationalPath } from '../../../cli/src/home';
import { withFileLock } from '../../../file-lock/src';
import {
  loadJsonFileWithBackup,
  saveJsonFileAtomic,
} from '../../../json-store/src';
import { LEGACY_SESSION_FIELDS } from '../constants';
import { isObjectRecord, normalizeGeneralSettings } from '../SettingsParsing';
import {
  UserPreferencesAcknowledgementKind,
  UserPreferencesPullDecision,
} from './enums';
import {
  CloudUserPreferencesPullMarkerStoreSchema,
  CompatibleCloudUserPreferencesPullMarkerStoreSchema,
} from './schemas';

import type {
  LocalUserPreferencesConflict,
  UserPreferencesAcknowledgement,
  UserPreferencesHistoryScope,
} from './types';
import type {
  GetUserPreferencesResponse,
  UserPreferences,
} from '@factory/common/api/prem';
import type { z } from 'zod';

type JsonRecord = Record<string, unknown>;
type MarkerStore = z.infer<typeof CloudUserPreferencesPullMarkerStoreSchema>;
type CompatibleMarkerStore = z.infer<
  typeof CompatibleCloudUserPreferencesPullMarkerStoreSchema
>;

const PREFERENCE_KEYS = UserPreferencesSchema.keyof().options;
const PREFERENCE_SECTION_KEYS = {
  sessionDefaultSettings: UserPreferencesSchema.shape.sessionDefaultSettings
    .unwrap()
    .keyof().options,
  missionModelSettings: UserPreferencesSchema.shape.missionModelSettings
    .unwrap()
    .keyof().options,
  subagentModelSettings: UserPreferencesSchema.shape.subagentModelSettings
    .unwrap()
    .keyof().options,
};

export function readPullRelevantSettings(raw: JsonRecord): JsonRecord {
  return Object.fromEntries(
    [...PREFERENCE_KEYS, ...LEGACY_SESSION_FIELDS, 'cloudConfigSync'].map(
      (key) => [key, raw[key]]
    )
  );
}

function normalizePreferenceContainers(
  settings: UserPreferences
): UserPreferences {
  const result = { ...settings };
  for (const key of [
    'sessionDefaultSettings',
    'missionModelSettings',
    'subagentModelSettings',
  ] as const) {
    if (result[key] && Object.keys(result[key]).length === 0)
      delete result[key];
  }
  return result;
}

/** Project only the shared allowlist before normalizing persisted user aliases. */
export function projectUserPreferences(
  raw: JsonRecord
): UserPreferences | undefined {
  const picked = Object.fromEntries(
    [...PREFERENCE_KEYS, ...LEGACY_SESSION_FIELDS]
      .filter((key) => raw[key] !== undefined)
      .map((key) => [key, raw[key]])
  );
  for (const key of [
    'sessionDefaultSettings',
    'missionModelSettings',
    'subagentModelSettings',
  ] as const) {
    const value = picked[key];
    if (value === undefined) continue;
    if (!isObjectRecord(value)) return undefined;
    const fields: readonly string[] =
      key === 'sessionDefaultSettings'
        ? [...PREFERENCE_SECTION_KEYS[key], 'autonomyMode']
        : PREFERENCE_SECTION_KEYS[key];
    picked[key] = Object.fromEntries(
      fields
        .filter((field) => value[field] !== undefined)
        .map((field) => [field, value[field]])
    );
  }
  const normalized = normalizeGeneralSettings(picked);
  const session = normalized.sessionDefaultSettings;
  if (isObjectRecord(session) && session.autonomyMode !== undefined) {
    const legacy = AutonomyModeSchema.safeParse(session.autonomyMode);
    if (!legacy.success) return undefined;
    const { mode, level } = parseAutonomyMode(legacy.data);
    if (session.interactionMode === undefined) session.interactionMode = mode;
    if (session.autonomyLevel === undefined) session.autonomyLevel = level;
    delete session.autonomyMode;
  }
  const parsed = UserPreferencesSchema.safeParse(normalized);
  return parsed.success
    ? normalizePreferenceContainers(parsed.data)
    : undefined;
}

/** Empty safe sections do not turn excluded local fields into synced changes. */
export function equalUserPreferences(
  left: UserPreferences | null | undefined,
  right: UserPreferences | null | undefined
): boolean {
  return isDeepStrictEqual(
    normalizePreferenceContainers(left ?? {}),
    normalizePreferenceContainers(right ?? {})
  );
}

/** Replace syncable fields while retaining excluded fields and JSONC formatting. */
export function buildCloudUserPreferencesRawPatch(
  settings: UserPreferences,
  raw: JsonRecord
): JsonRecord | undefined {
  const patch: JsonRecord = {};
  for (const key of PREFERENCE_KEYS) {
    const current = raw[key];
    let value: unknown = settings[key];
    if (
      key === 'sessionDefaultSettings' ||
      key === 'missionModelSettings' ||
      key === 'subagentModelSettings'
    ) {
      if (current !== undefined && !isObjectRecord(current)) return undefined;
      const next = { ...current };
      for (const field of PREFERENCE_SECTION_KEYS[key]) delete next[field];
      if (key === 'sessionDefaultSettings') delete next.autonomyMode;
      Object.assign(next, value);
      value = Object.keys(next).length > 0 ? next : undefined;
    } else if (
      (key === 'compactionTokenLimitPerModel' || key === 'modelFallbacks') &&
      current !== undefined &&
      !isObjectRecord(current)
    ) {
      return undefined;
    }
    if (!isDeepStrictEqual(current, value)) patch[key] = value;
  }
  for (const key of LEGACY_SESSION_FIELDS) {
    if (Object.hasOwn(raw, key)) patch[key] = undefined;
  }
  return patch;
}

export function getPullMarkerPath(): string {
  return getFactoryHomeOperationalPath('state', 'cloud-user-preferences.json');
}

function isCompatiblePullMarkerStore(
  value: unknown
): value is CompatibleMarkerStore {
  return CompatibleCloudUserPreferencesPullMarkerStoreSchema.safeParse(value)
    .success;
}

function isCanonicalUserPreferencesStore(
  store: CompatibleMarkerStore
): store is MarkerStore {
  for (const entry of Object.values(store.principals)) {
    if ('pendingCloud' in entry) return false;
  }
  return true;
}

function normalizeUserPreferencesStore(store: CompatibleMarkerStore): {
  migrated: boolean;
  store: MarkerStore;
} {
  if (isCanonicalUserPreferencesStore(store)) {
    return { migrated: false, store };
  }
  const principals = Object.fromEntries(
    Object.entries(store.principals).map(([key, entry]) => {
      if (!('pendingCloud' in entry)) return [key, entry];
      const { pendingCloud, ...acknowledgement } = entry;
      return [
        key,
        {
          ...acknowledgement,
          pending: { kind: 'conflict' as const, cloud: pendingCloud },
        },
      ];
    })
  );
  return {
    migrated: true,
    store: {
      ...(store.activePrincipal !== undefined
        ? { activePrincipal: store.activePrincipal }
        : {}),
      principals,
    },
  };
}

function saveUserPreferencesStore(store: MarkerStore): void {
  const markerPath = getPullMarkerPath();
  saveJsonFileAtomic(markerPath, `${markerPath}.backup`, store, {
    throwOnError: true,
  });
  // Recovery must not roll a successful first sync back to bootstrap state.
  copyFileSync(markerPath, `${markerPath}.backup`);
}

function readUserPreferencesStore(): MarkerStore {
  const markerPath = getPullMarkerPath();
  let importedLegacyStore = false;
  const compatible = loadJsonFileWithBackup<CompatibleMarkerStore>(
    markerPath,
    `${markerPath}.backup`,
    isCompatiblePullMarkerStore,
    () => {
      // Keep acknowledgments durable but inside the sandbox's writable state
      // root. Import the prior root-level store before the older cache without
      // changing principal scope or repairing files in the read-only root.
      const factoryDir = path.join(getFactoryHome(), getFactoryDirName());
      for (const legacyPath of [
        path.join(factoryDir, path.basename(markerPath)),
        path.join(factoryDir, 'cache', path.basename(markerPath)),
      ]) {
        if (!existsSync(legacyPath) && !existsSync(`${legacyPath}.backup`)) {
          continue;
        }
        importedLegacyStore = true;
        return loadJsonFileWithBackup<CompatibleMarkerStore>(
          legacyPath,
          `${legacyPath}.backup`,
          isCompatiblePullMarkerStore,
          () => ({ principals: {} }),
          { throwOnError: true, readOnly: true }
        );
      }
      return { principals: {} };
    },
    { throwOnError: true }
  );
  const { migrated, store } = normalizeUserPreferencesStore(compatible);
  if (importedLegacyStore || migrated) saveUserPreferencesStore(store);
  return store;
}

/** Both copies become inactive before a local replacement can commit. */
function invalidateActivePrincipal(store: MarkerStore): void {
  try {
    saveUserPreferencesStore({ ...store, activePrincipal: undefined });
  } catch (error) {
    try {
      saveUserPreferencesStore(store);
    } catch (restoreError) {
      logWarn('Could not restore cloud user preferences marker', {
        code: getErrorCode(restoreError) ?? 'unknown',
      });
    }
    throw error;
  }
}

/** Unknown local baselines stay conservative except for a proven first Computer sync. */
export function decidePreferencePull(params: {
  local: UserPreferences;
  cloud: UserPreferences | null;
  acknowledged: UserPreferences | null | undefined;
  firstComputerSync?: boolean;
  /** This device has no history at all for the principal. */
  firstPrincipalSync?: boolean;
}): UserPreferencesPullDecision {
  const { local, cloud, acknowledged } = params;
  if (equalUserPreferences(local, cloud))
    return UserPreferencesPullDecision.Acknowledge;
  if (params.firstComputerSync && cloud !== null)
    return UserPreferencesPullDecision.Replace;
  if (acknowledged === undefined) {
    if (cloud === null) return UserPreferencesPullDecision.Acknowledge;
    // On a principal's first sync, only a value this device actually set can
    // lose to cloud, so unset sections adopt it. A returning principal's
    // history (such as a pending Keep Local clear) is not a fresh device.
    if (!params.firstPrincipalSync) return UserPreferencesPullDecision.Conflict;
    const normalizedLocal = normalizePreferenceContainers(local);
    const normalizedCloud = normalizePreferenceContainers(cloud);
    return PREFERENCE_KEYS.every(
      (key) =>
        normalizedLocal[key] === undefined ||
        isDeepStrictEqual(normalizedLocal[key], normalizedCloud[key])
    )
      ? UserPreferencesPullDecision.Replace
      : UserPreferencesPullDecision.Conflict;
  }
  if (equalUserPreferences(cloud, acknowledged))
    return UserPreferencesPullDecision.Acknowledge;
  return equalUserPreferences(local, acknowledged)
    ? UserPreferencesPullDecision.Replace
    : UserPreferencesPullDecision.Conflict;
}

function bindHistory(scope: UserPreferencesHistoryScope, store: MarkerStore) {
  const principalKey = createHash('sha256')
    .update(
      `${scope.principal.userId}\0${scope.principal.orgId}\0${scope.premBaseUrl}`
    )
    .digest('hex');
  const computerKey = scope.computer
    ? createHash('sha256')
        .update(
          `${scope.computer.hostId}\0${scope.computer.computerRegistration.computerId}`
        )
        .digest('hex')
    : undefined;
  const entry = () => store.principals[principalKey];
  const pending = () => {
    const intent = entry()?.pending;
    return computerKey &&
      intent?.computerKey &&
      intent.computerKey !== computerKey
      ? undefined
      : intent;
  };
  const intentComputer = () => computerKey ?? pending()?.computerKey;
  const isObsolete = (updatedAt: string | null) => {
    const intent = pending();
    const newest =
      (intent && intent.kind !== 'keep-local'
        ? intent.cloud.updatedAt
        : undefined) ?? entry()?.updatedAt;
    return newest != null && (updatedAt === null || updatedAt < newest);
  };
  const firstComputerSync = () =>
    computerKey !== undefined &&
    !entry()?.completedComputers?.[computerKey] &&
    (pending() === undefined || pending()?.kind === 'recovery');
  const assertCurrent = () => {
    if (scope.commitCheck() !== true)
      throw new MetaError('Preference history operation was superseded');
  };
  return {
    principalKey,
    get active() {
      return store.activePrincipal === principalKey;
    },
    get updatedAt() {
      return entry()?.updatedAt;
    },
    get acknowledgedSettings() {
      return entry()?.acknowledgedSettings;
    },
    get pending() {
      return pending();
    },
    get canReconcile() {
      return computerKey !== undefined || pending()?.kind !== 'recovery';
    },
    get firstComputerSync() {
      return firstComputerSync();
    },
    decidePull(local: UserPreferences, cloud: UserPreferences | null) {
      if (pending()?.kind === 'conflict' && !equalUserPreferences(local, cloud))
        return UserPreferencesPullDecision.Conflict;
      return decidePreferencePull({
        local,
        cloud,
        acknowledged:
          store.activePrincipal === principalKey
            ? entry()?.acknowledgedSettings
            : undefined,
        firstComputerSync: firstComputerSync(),
        firstPrincipalSync: entry() === undefined,
      });
    },
    isObsolete,
    invalidate() {
      assertCurrent();
      invalidateActivePrincipal(store);
      store.activePrincipal = undefined;
    },
    remember(
      cloud: GetUserPreferencesResponse,
      kind: 'conflict' | 'recovery' = 'conflict'
    ) {
      assertCurrent();
      if (isObsolete(cloud.updatedAt))
        throw new MetaError(
          'Preference conflict response is older than the stored snapshot'
        );
      const origin = intentComputer();
      const nextPending = {
        kind,
        cloud,
        ...(origin ? { computerKey: origin } : {}),
      };
      if (isDeepStrictEqual(entry()?.pending, nextPending)) return;
      store.principals[principalKey] = {
        ...entry(),
        updatedAt: entry()?.updatedAt ?? null,
        pending: nextPending,
      };
      saveUserPreferencesStore(store);
    },
    acknowledge({
      cloud,
      disposition,
    }: {
      cloud: GetUserPreferencesResponse;
      disposition: 'adopted' | 'observed' | 'kept-local';
    }): UserPreferencesAcknowledgement {
      try {
        const verdict = scope.commitCheck();
        if (verdict !== true)
          return {
            kind: UserPreferencesAcknowledgementKind.Rejected,
            reason: verdict,
          };
        const previous = entry();
        const origin = intentComputer();
        const completedComputers = { ...previous?.completedComputers };
        if (computerKey && cloud.settings !== null && disposition === 'adopted')
          completedComputers[computerKey] = true;
        const next: MarkerStore['principals'][string] = {
          updatedAt: cloud.updatedAt,
          acknowledgedSettings: cloud.settings,
          ...(Object.keys(completedComputers).length > 0
            ? { completedComputers }
            : {}),
          ...(disposition === 'kept-local' ||
          (disposition === 'observed' &&
            previous?.pending?.kind === 'keep-local')
            ? {
                pending: {
                  kind: 'keep-local' as const,
                  ...(origin ? { computerKey: origin } : {}),
                },
              }
            : {}),
        };
        if (
          store.activePrincipal === principalKey &&
          isDeepStrictEqual(previous, next)
        )
          return { kind: UserPreferencesAcknowledgementKind.Committed };
        store.principals[principalKey] = next;
        store.activePrincipal = principalKey;
        saveUserPreferencesStore(store);
        return { kind: UserPreferencesAcknowledgementKind.Committed };
      } catch (error) {
        logException(
          new MetaError('Cloud user preferences pull marker persist failed', {
            code: getErrorCode(error) ?? 'unknown',
          }),
          'Failed to persist cloud user preferences pull marker'
        );
        return { kind: UserPreferencesAcknowledgementKind.Failed };
      }
    },
  };
}

/** Lock, load/import, and bind the shared history before any operation observes it. */
export async function transactUserPreferencesHistory<T>(params: {
  scope: UserPreferencesHistoryScope;
  operation: (history: ReturnType<typeof bindHistory>) => Promise<T>;
  waitMs: number;
  /** Ends the lock wait early; `waitMs` still caps it. */
  signal?: AbortSignal;
}): Promise<T> {
  const { operation, scope, waitMs, signal } = params;
  return await withFileLock(
    `${getPullMarkerPath()}.lock`,
    async () => {
      if (scope.commitCheck() !== true)
        throw new MetaError('Preference history operation was superseded');
      return await operation(bindHistory(scope, readUserPreferencesStore()));
    },
    { waitMs, signal }
  );
}

/** Bind a local decision to the exact principal and both displayed snapshots. */
export function preferenceConflictView(params: {
  principalKey: string;
  local: UserPreferences;
  cloud: GetUserPreferencesResponse;
}): LocalUserPreferencesConflict {
  const { principalKey } = params;
  const local = normalizePreferenceContainers(params.local);
  const cloud = {
    ...params.cloud,
    settings:
      params.cloud.settings === null
        ? null
        : normalizePreferenceContainers(params.cloud.settings),
  };
  const differences = PREFERENCE_KEYS.flatMap((key) => {
    const localValue = local[key];
    const cloudValue = cloud.settings?.[key];
    if (isDeepStrictEqual(localValue, cloudValue)) return [];
    return [
      {
        path: key,
        localValue:
          localValue === undefined
            ? undefined
            : canonicalJsonStringify(localValue),
        cloudValue:
          cloudValue === undefined
            ? undefined
            : canonicalJsonStringify(cloudValue),
      },
    ];
  });
  return {
    token: createHash('sha256')
      .update(canonicalJsonStringify({ principalKey, local, cloud }))
      .digest('hex'),
    updatedAt: cloud.updatedAt,
    differences,
  };
}
