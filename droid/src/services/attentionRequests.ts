import { z } from 'zod';

import {
  AttentionRequestSchema,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { logException } from '@factory/logging';

import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { getSessionService } from '@/services/SessionService';
import {
  appendTranscriptMetadataRecordSync,
  readLastTranscriptRecordSync,
} from '@/services/sessionTranscriptEvents';

import type { AttentionRequestEvent } from '@factory/common/session';
import type { AttentionRequest } from '@factory/droid-sdk-core/protocol/droid';

/**
 * Each session's doc request. A newer request replaces the older one. The
 * transcript keeps every change, so a restarted process reads it back with
 * {@link loadAttentionRequests}.
 */
const requests = new Map<string, AttentionRequest>();

const AttentionRequestRecordSchema = z.object({
  type: z.literal('attention_request'),
  request: AttentionRequestSchema.nullable(),
}) satisfies z.ZodType<AttentionRequestEvent>;

export function getAttentionRequests(sessionId: string): AttentionRequest[] {
  const request = requests.get(sessionId);
  return request ? [request] : [];
}

function emitAttentionRequestsChanged(sessionId: string): void {
  agentEventBus.emit(AgentEvent.ProjectNotification, {
    notification: {
      type: SessionNotificationType.ATTENTION_REQUESTS_CHANGED,
      requests: getAttentionRequests(sessionId),
    },
  });
}

/** A failed write is logged: the request still holds until the process ends. */
function appendAttentionRequestRecord(
  sessionId: string,
  request: AttentionRequest | null
): void {
  try {
    const sessionService = getSessionService();
    if (sessionService.isTranscriptFrozen()) return;
    const sessionPath = sessionService.getSessionTranscriptPath(sessionId);
    if (!sessionPath) return;
    const record: AttentionRequestEvent = {
      type: 'attention_request',
      request,
    };
    appendTranscriptMetadataRecordSync(sessionPath, JSON.stringify(record));
  } catch (error) {
    logException(error, 'Failed to persist the doc request');
  }
}

/** Keeps the session's request, replacing its older one, and tells every window. */
export function setAttentionRequest(
  sessionId: string,
  request: AttentionRequest
): void {
  requests.set(sessionId, request);
  appendAttentionRequestRecord(sessionId, request);
  emitAttentionRequestsChanged(sessionId);
}

/**
 * Drops the request and tells every window the session's current list. When
 * the session no longer holds the request (another window already cleared it,
 * or a newer request replaced it), the list is unchanged, but the window that
 * asked still learns what the session holds.
 */
export function clearAttentionRequest(
  sessionId: string,
  requestId: string
): void {
  if (requests.get(sessionId)?.requestId === requestId) {
    requests.delete(sessionId);
    appendAttentionRequestRecord(sessionId, null);
  }
  emitAttentionRequestsChanged(sessionId);
}

/**
 * Reads the session's request back from its transcript, without telling any
 * window: the caller returns it in the load result. A request this process
 * already holds or cleared is newer than nothing on disk, so it is kept.
 */
export function loadAttentionRequests(sessionId: string): void {
  if (requests.has(sessionId)) return;
  try {
    const sessionPath = getSessionService().getSessionTranscriptPath(sessionId);
    if (!sessionPath) return;
    const record = readLastTranscriptRecordSync({
      sessionPath,
      recordType: 'attention_request',
    });
    if (!record) return;
    const parsed = AttentionRequestRecordSchema.safeParse(JSON.parse(record));
    if (parsed.success && parsed.data.request) {
      requests.set(sessionId, parsed.data.request);
    }
  } catch (error) {
    logException(error, 'Failed to read the doc request from the transcript');
  }
}
