/** Snapshot pending user prompts before shutdown and restore them before
 * transports start. The resumed tool call supplies the new worker callback.
 */
import { readFile } from 'fs/promises';

import {
  DaemonAskUserSchema,
  DaemonRequestPermissionSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  AskUserResultSchema,
  RequestPermissionResultSchema,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, logWarn } from '@factory/logging';
import { PENDING_ELICITATION_REQUESTS_FILE_NAME } from '@factory/runtime/settings';
import {
  resolveUserSettingsFilePath,
  writeSettingsFile,
} from '@factory/runtime/settings/user-settings-files';
import { getErrorCode } from '@factory/utils/errors';

import type { PendingDaemonRequestStore } from '../handlers/pending-daemon-request-store';

/** Discard a persisted request older than this rather than resurrect a stale prompt. */
const MAX_PERSISTED_REQUEST_AGE_MS = 24 * 60 * 60 * 1000;

type PersistedElicitationRequest = ReturnType<
  PendingDaemonRequestStore['getPendingElicitationRequests']
>[number];

interface PersistedElicitationRequestsFile {
  version: 1;
  requests: PersistedElicitationRequest[];
}

function getPersistedRequestsPath(): string {
  return resolveUserSettingsFilePath(PENDING_ELICITATION_REQUESTS_FILE_NAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPersistedElicitationRequest(
  value: unknown
): value is PersistedElicitationRequest {
  if (!isRecord(value)) {
    return false;
  }
  const askUser = DaemonAskUserSchema.safeParse(value.payload);
  const permission = DaemonRequestPermissionSchema.safeParse(value.payload);
  const validPayload =
    (askUser.success &&
      askUser.data.id === value.requestId &&
      askUser.data.params.sessionId === value.sessionId) ||
    (permission.success &&
      permission.data.id === value.requestId &&
      permission.data.params.sessionId === value.sessionId);
  return (
    typeof value.requestId === 'string' &&
    typeof value.sessionId === 'string' &&
    typeof value.listenerSessionId === 'string' &&
    Number.isFinite(value.createdAt) &&
    validPayload &&
    (value.bufferedAnswer === undefined ||
      // Only valid responses may be buffered for a resumed tool.
      (askUser.success
        ? AskUserResultSchema.safeParse(value.bufferedAnswer).success
        : RequestPermissionResultSchema.safeParse(value.bufferedAnswer)
            .success))
  );
}

/** Loose shape check for the persisted file envelope; entries are validated separately. */
function isPersistedElicitationRequestsFileShape(
  value: unknown
): value is { version: 1; requests: unknown[] } {
  return (
    isRecord(value) && value.version === 1 && Array.isArray(value.requests)
  );
}

/**
 * Snapshot the store's current pending user prompts to disk. Called from
 * a shutdown hook before the in-memory store is torn down; a persistence
 * failure must never block shutdown, so this only logs on error.
 */
export async function persistPendingElicitationRequests(
  store: Pick<PendingDaemonRequestStore, 'getPendingElicitationRequests'>
): Promise<void> {
  try {
    const requests = store.getPendingElicitationRequests();
    const file: PersistedElicitationRequestsFile = { version: 1, requests };
    await writeSettingsFile(
      getPersistedRequestsPath(),
      `${JSON.stringify(file, null, 2)}\n`
    );
    if (requests.length > 0) {
      logInfo('[Daemon] Pending elicitation persisted pending requests', {
        count: requests.length,
      });
    }
  } catch (error) {
    logWarn('[Daemon] Pending elicitation failed to persist requests', {
      cause: error,
    });
  }
}

/**
 * Restore pending user prompts from disk into the given store. Called
 * during daemon startup, before the daemon accepts client connections, so a
 * client that already reconnected and answers a still-pending question does
 * not race a request that has not been restored yet.
 */
export async function restorePendingElicitationRequests(
  store: Pick<PendingDaemonRequestStore, 'restoreElicitationRequest'>
): Promise<void> {
  const filePath = getPersistedRequestsPath();

  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      logWarn(
        '[Daemon] Pending elicitation failed to read persisted requests',
        {
          cause: error,
        }
      );
    }
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    logWarn('[Daemon] Pending elicitation persisted file was not valid JSON', {
      cause: error,
    });
    return;
  }

  if (!isPersistedElicitationRequestsFileShape(parsed)) {
    logWarn(
      '[Daemon] Pending elicitation persisted file had an unexpected shape'
    );
    return;
  }

  const now = Date.now();
  let restoredCount = 0;
  for (const candidate of parsed.requests) {
    if (!isPersistedElicitationRequest(candidate)) {
      logWarn(
        '[Daemon] Pending elicitation skipping malformed persisted request'
      );
      continue;
    }
    if (now - candidate.createdAt > MAX_PERSISTED_REQUEST_AGE_MS) {
      logInfo(
        '[Daemon] Pending elicitation discarding stale persisted request',
        {
          requestId: candidate.requestId,
        }
      );
      continue;
    }
    try {
      store.restoreElicitationRequest(candidate);
      restoredCount += 1;
    } catch (error) {
      logWarn(
        '[Daemon] Pending elicitation failed to restore a pending request',
        {
          requestId: candidate.requestId,
          cause: error,
        }
      );
    }
  }

  if (restoredCount > 0) {
    logInfo('[Daemon] Pending elicitation restored pending requests', {
      count: restoredCount,
    });
  }
  // The trusted path is deny-write in sealed processes. Clear it through the
  // same supervisor-backed writer used for the snapshot, not direct unlink.
  // On failure, preserve the original file for the next startup.
  try {
    await writeSettingsFile(
      filePath,
      JSON.stringify({ version: 1, requests: [] })
    );
  } catch (error) {
    logWarn('[Daemon] Pending elicitation failed to consume persisted file', {
      cause: error,
    });
  }
}
