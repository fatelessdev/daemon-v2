import { isSessionCloudSyncExcluded } from '@factory/utils/session';

import { isCloudSessionSyncEnabled } from '../../utils/settings';
import { CLOUD_SESSION_SYNC_SETTING_TTL_MS } from '../constants/constants';
import { CloudSessionSyncIneligibility } from './enums';

import type { SessionRuntimeSettings } from '../../droid/types';
import type { ResolveCloudSessionSyncIneligibilityOptions } from './types';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * The last answer read from disk and when it was read, per directory and
 * runtime settings overlay asked (the daemon-wide read under the empty key).
 * Reading the setting reloads the whole settings hierarchy (every settings
 * folder, re-merged and cloned) and drops the SettingsManager's resolved
 * cache for every other consumer in the process, so one read answers for a
 * short window instead of each attention event paying for its own;
 * concurrent callers share one read in flight.
 */
const cachedSettings = new Map<string, { enabled: boolean; readAt: number }>();
const readsInFlight = new Map<string, Promise<boolean>>();

/**
 * Forget every read. One still in flight answers its own caller and is not
 * kept. Exported for tests; in production an entry ages out by itself.
 */
export function _resetCloudSessionSyncSettingsForTesting(): void {
  cachedSettings.clear();
  readsInFlight.clear();
}

/**
 * Two sessions in one directory with different overlays, or one overlay
 * approved under different bytes, must not take each other's answer.
 */
function settingsReadKey(
  cwd: string | undefined,
  runtimeSettings: SessionRuntimeSettings | undefined
): string {
  return [
    cwd ?? '',
    runtimeSettings?.path ?? '',
    runtimeSettings?.authority?.sha256 ?? '',
  ].join('\0');
}

function readCloudSessionSyncEnabledFromDisk(
  cwd: string | undefined,
  runtimeSettings: SessionRuntimeSettings | undefined
): Promise<boolean> {
  const key = settingsReadKey(cwd, runtimeSettings);
  const read = isCloudSessionSyncEnabled(cwd, runtimeSettings).then(
    (enabled) => {
      // A read a later `fresh` one overtook must not overwrite the newer
      // answer with its older one.
      if (readsInFlight.get(key) === read) {
        const now = Date.now();
        // Each hosted session's overlay is its own entry; one that is no
        // longer asked about must not stay for the daemon's lifetime.
        for (const [staleKey, entry] of cachedSettings) {
          if (now - entry.readAt >= CLOUD_SESSION_SYNC_SETTING_TTL_MS) {
            cachedSettings.delete(staleKey);
          }
        }
        cachedSettings.set(key, { enabled, readAt: now });
        readsInFlight.delete(key);
      }
      return enabled;
    }
  );
  readsInFlight.set(key, read);
  return read;
}

function readCloudSessionSyncEnabled(
  cwd: string | undefined,
  runtimeSettings: SessionRuntimeSettings | undefined
): Promise<boolean> {
  const key = settingsReadKey(cwd, runtimeSettings);
  const inFlight = readsInFlight.get(key);
  if (inFlight !== undefined) {
    return inFlight;
  }
  const cached = cachedSettings.get(key);
  if (
    cached !== undefined &&
    Date.now() - cached.readAt < CLOUD_SESSION_SYNC_SETTING_TTL_MS
  ) {
    return Promise.resolve(cached.enabled);
  }
  return readCloudSessionSyncEnabledFromDisk(cwd, runtimeSettings);
}

/**
 * Why a session's contents stay on this machine, or `undefined` when the
 * daemon's session cloud sync would carry them off it. A tag the sync
 * excludes (`local-only`, a btw fork) decides first, without touching the
 * settings; otherwise the cloud session sync setting does (the user's, or
 * the organization's managed one, with `cwd` that directory's project and
 * folder settings too, and with `runtimeSettings` the session's own overlay,
 * as the process running the session reads them), read from disk once the
 * last read for that directory and overlay is
 * {@link CLOUD_SESSION_SYNC_SETTING_TTL_MS} old or when `fresh` asks for it,
 * so a setting flipped mid-session takes effect within that window. The
 * archive mirror, the automation run report and the attention producer all
 * apply exactly this rule, so nothing of a transcript leaves a machine
 * through a side channel that the transcript sync itself would have kept
 * local. Airgap is each caller's own first check.
 */
export async function resolveCloudSessionSyncIneligibility(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined,
  options: ResolveCloudSessionSyncIneligibilityOptions = {}
): Promise<CloudSessionSyncIneligibility | undefined> {
  if (isSessionCloudSyncExcluded(tags)) {
    return CloudSessionSyncIneligibility.SessionExcluded;
  }
  const enabled = await (options.fresh
    ? readCloudSessionSyncEnabledFromDisk(options.cwd, options.runtimeSettings)
    : readCloudSessionSyncEnabled(options.cwd, options.runtimeSettings));
  if (!enabled) {
    return CloudSessionSyncIneligibility.CloudSyncDisabled;
  }
  return undefined;
}
