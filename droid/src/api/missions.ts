import { SESSION_METADATA_PATH } from '@factory/common/api/sessions';
import { ErrorSchema } from '@factory/common/api/v0/errors';
import { ListChildSessionsResponseSchema } from '@factory/common/api/v0/sessions';
import { fetch } from '@factory/droid-core/api/fetch';
import { isFetchError, MetaError } from '@factory/logging/errors';

import type { RegisterSessionMetadataRequest } from '@factory/common/api/sessions';
import type { ChildSession } from '@factory/common/api/v0/sessions';
import type { ZodType, ZodTypeDef } from 'zod';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const ERROR_BODY_MAX_LENGTH = 300;

/**
 * The one line a caller can act on when a mission API call fails: the v0 error
 * detail when the body is one, otherwise the raw text. Framework 404 pages are
 * HTML and say nothing useful, so they collapse to the status.
 */
export function getMissionApiErrorMessage(error: unknown): string {
  if (!isFetchError(error)) {
    return error instanceof Error ? error.message : String(error);
  }
  const body =
    typeof error.metadata?.errorMessage === 'string'
      ? error.metadata.errorMessage.trim()
      : '';
  if (body.startsWith('{')) {
    try {
      // The live body carries fields the schema does not declare
      // (requestId), so a strict parse would reject every real error.
      const parsed = ErrorSchema.strip().safeParse(JSON.parse(body));
      if (parsed.success) return parsed.data.detail;
    } catch {
      // Not JSON after all; fall through to the raw body.
    }
  }
  if (!body || body.startsWith('<')) {
    return error.response.statusText || `HTTP ${error.response.status}`;
  }
  return body.length > ERROR_BODY_MAX_LENGTH
    ? `${body.slice(0, ERROR_BODY_MAX_LENGTH)}…`
    : body;
}

function parseResponse<T>(
  schema: ZodType<T, ZodTypeDef, unknown>,
  data: unknown
): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new MetaError('Invalid workstream API response', {
      serializedErrors: result.error.issues,
    });
  }
  return result.data;
}

/** Lists all child sessions; mission callers must filter by the mission-v2 tag. */
export async function listChildSessions(
  parentSessionId: string,
  options: { includeAttention?: boolean; includeArtifacts?: boolean } = {}
): Promise<ChildSession[]> {
  const query = new URLSearchParams();
  if (options.includeAttention) query.set('includeAttention', 'true');
  if (options.includeArtifacts) query.set('includeArtifacts', 'true');
  const response = await fetch(
    `/api/v0/sessions/${encodeURIComponent(parentSessionId)}/children${query.size > 0 ? `?${query.toString()}` : ''}`
  );
  return parseResponse(ListChildSessionsResponseSchema, await response.json())
    .sessions;
}

/** Registers only consented sync-off metadata; never spread caller-owned state. */
export async function registerMissionSessionMetadata({
  id,
  computerId,
  callingSessionId,
  privacyLevel,
  createdAt,
  updatedAt,
  tags,
}: RegisterSessionMetadataRequest): Promise<void> {
  await fetch(SESSION_METADATA_PATH, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      id,
      computerId,
      callingSessionId,
      privacyLevel,
      createdAt,
      updatedAt,
      tags,
    }),
  });
}
