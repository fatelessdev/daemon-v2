import { logWarn } from '@factory/logging';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import type { ProcessEnv } from '@/sandbox/types';
import { getChildControlChannel } from '@/sandbox/wholeProcessControlChannel';

const ORG_SETTINGS_CACHE_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Supervisor-side handler for a sealed child's org settings snapshot
 * mutations. The snapshot sits on the sandbox deny-write floor because the
 * pre-auth seal reads it as org sandbox policy, so the child cannot commit
 * its own stale-while-revalidate refresh; it asks the supervisor instead.
 * The frame is validated with the cache's own write schema before it is
 * applied through the process-local writer, which in a sealed intermediate
 * supervisor (a Task subagent's parent) is itself the forwarding writer, so
 * the mutation climbs to the unsandboxed root. The request arrives over the
 * inherited control fd, which authenticates the child; no MAC is needed.
 * The supervisor is off the child's startup path, so it can afford the
 * settings barrel for the schema.
 */
export async function handleWholeProcessOrgSettingsCacheRequest(
  payload: unknown
): Promise<void> {
  const [{ OrgSettingsDiskCacheWriteSchema }, { writeOrgSettingsDiskCache }] =
    await Promise.all([
      import('@factory/runtime/settings'),
      import('@factory/runtime/settings/org-settings-disk-cache'),
    ]);
  writeOrgSettingsDiskCache(OrgSettingsDiskCacheWriteSchema.parse(payload));
}

/**
 * Routes the sealed child's snapshot mutations to its supervisor over the
 * inherited control fd. Awaited at the seal so no settings load can persist
 * before the writer is in place. The cache leaf is imported lazily: the seal
 * probe already loaded it whenever a snapshot exists, and a sealed child
 * with no snapshot yet pays only the leaf, not the settings module graph.
 */
export async function installWholeProcessOrgSettingsCacheBroker(
  env: ProcessEnv
): Promise<void> {
  const channel = getChildControlChannel(env);
  if (!channel) {
    return;
  }
  const { setOrgSettingsDiskCacheWriter } =
    await import('@factory/runtime/settings/org-settings-disk-cache');
  setOrgSettingsDiskCacheWriter((write) => {
    channel
      .request(
        'org_settings_cache',
        write,
        ORG_SETTINGS_CACHE_REQUEST_TIMEOUT_MS
      )
      .catch((error: unknown) => {
        // The snapshot only shortens the next launch's cold start; the live
        // resolution already holds the fresh policy.
        logWarn(
          '[Sandbox] Whole-process org settings cache write was not applied',
          { operation: write.op, reason: getErrorKind(error) }
        );
      });
  });
}
