import { GetUserAmbientDefaultSettingsResponseSchema } from '@factory/common/api/user';
import {
  AmbientMode,
  AmbientSurface,
  MULTIPLAYER_AMBIENT_MODE,
} from '@factory/common/feature-flags';
import { fetch } from '@factory/droid-core/api/fetch';
import { logWarn } from '@factory/logging';
import { getCachedPrincipalKind } from '@factory/runtime/auth';
import { readDynamicConfig } from '@factory/runtime/feature-flags';
import { getAmbientModeSessionTags } from '@factory/utils/session';

import { getRuntimeAuthConfig, isAirgapEnabled } from '@/environment';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

const AMBIENT_DEFAULTS_PATH = '/api/user/settings/ambient-defaults';
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * The tags that record the signed-in user's Workstreams ambient mode default
 * on a new workstream orchestrator, as the desktop and web apps stamp them.
 * None while the org's app surface is off, for accounts the route does not
 * serve, or when the read fails: the session then follows the org config.
 */
export async function readWorkstreamAmbientModeTags(): Promise<SessionTag[]> {
  const surfaceMode =
    readDynamicConfig(MULTIPLAYER_AMBIENT_MODE)?.surfaces[AmbientSurface.App]
      .mode ?? AmbientMode.Off;
  if (
    surfaceMode === AmbientMode.Off ||
    getRuntimeAuthConfig().deployment?.kind === 'customer-prem' ||
    isAirgapEnabled() ||
    // The route admits humans only.
    getCachedPrincipalKind() === 'service'
  ) {
    return [];
  }
  try {
    const response = await fetch(AMBIENT_DEFAULTS_PATH, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const parsed = GetUserAmbientDefaultSettingsResponseSchema.parse(
      await response.json()
    );
    return getAmbientModeSessionTags(parsed.settings?.workstreams);
  } catch (error) {
    logWarn('Failed to read ambient defaults; leaving ambient mode on', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return [];
  }
}
