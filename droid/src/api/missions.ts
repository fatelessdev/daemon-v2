import { BackendRoute } from '@factory/common/api/backend';
import {
  SESSION_METADATA_PATH,
  WorkstreamInstructionsResponseSchema,
} from '@factory/common/api/sessions';
import { ErrorSchema } from '@factory/common/api/v0/errors';
import {
  ListChildSessionsResponseSchema,
  SetSessionWatchResponseSchema,
} from '@factory/common/api/v0/sessions';
import { fetch } from '@factory/droid-core/api/fetch';
import {
  HttpStatusCode,
  isFetchError,
  isFetchErrorWithStatus,
  MetaError,
} from '@factory/logging/errors';

import { BackendClient } from '@/api/BackendClient';
import {
  OwnedWorkListSchema,
  OwnedWorkRowSchema,
  parseEachDroppingUnreadable,
  PendingSessionPromptSchema,
  SessionElicitationListSchema,
} from '@/api/schemas';
import type { OwnedWorkRow, PendingSessionPrompt } from '@/api/types';
import { UnsupportedWorkFilterError } from '@/services/mission-v2/errors';

import type { RegisterSessionMetadataRequest } from '@factory/common/api/sessions';
import type {
  ChildSession,
  SetSessionWatchRequest,
} from '@factory/common/api/v0/sessions';
import type { AnswerSessionElicitationRequest } from '@factory/droid-sdk-core/sessions';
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

/**
 * Lists all child sessions; mission callers must filter by the mission-v2 tag.
 * Archived children are included, as a mission's roster reports them as gone
 * rather than forgetting them.
 */
export async function listChildSessions(
  parentSessionId: string,
  options: {
    includeAttention?: boolean;
    includeArtifacts?: boolean;
    includeUsage?: boolean;
  } = {}
): Promise<ChildSession[]> {
  const query = new URLSearchParams();
  if (options.includeAttention) query.set('includeAttention', 'true');
  if (options.includeArtifacts) query.set('includeArtifacts', 'true');
  if (options.includeUsage) query.set('includeUsage', 'true');
  query.set('includeArchived', 'true');
  const response = await fetch(
    `/api/v0/sessions/${encodeURIComponent(parentSessionId)}/children${query.size > 0 ? `?${query.toString()}` : ''}`
  );
  return parseResponse(ListChildSessionsResponseSchema, await response.json())
    .sessions;
}

/** Rows per page of the caller's work list. */
const OWNED_WORK_PAGE_SIZE = 25;

/**
 * One page of the caller's own sessions, workstreams and workstream agents,
 * newest first, from `cursor` (the latest without one). `watchedBy` keeps
 * the sessions on that top-level session's watch list. Unreadable rows are
 * dropped one by one. Rejects with {@link UnsupportedWorkFilterError} when
 * the server did not apply `watchedBy`.
 */
export async function listOwnedWork({
  cursor,
  watchedBy,
}: { cursor?: string; watchedBy?: string } = {}): Promise<{
  rows: OwnedWorkRow[];
  nextCursor: string | null;
}> {
  const query = new URLSearchParams({ limit: String(OWNED_WORK_PAGE_SIZE) });
  if (cursor) query.set('cursor', cursor);
  if (watchedBy) {
    query.set('watching', 'true');
    query.set('topLevelSessionId', watchedBy);
  }
  const response = await fetch(`/api/v0/sessions/work?${query.toString()}`);
  const list = parseResponse(OwnedWorkListSchema, await response.json());
  // A server that predates the filter ignores it and lists everything.
  if (watchedBy && list.filters?.watching !== true) {
    throw new UnsupportedWorkFilterError();
  }
  return {
    rows: parseEachDroppingUnreadable(
      list.sessions,
      OwnedWorkRowSchema,
      '[Tool] Dropped unreadable work rows'
    ),
    nextCursor: list.pagination?.nextCursor ?? null,
  };
}

/**
 * Adds a session to, or removes it from, a top-level session's watch list.
 * Answers whether the list changed. Watch lists live on Prem, with no hosted
 * fallback.
 */
export async function setSessionWatch(
  watch: SetSessionWatchRequest,
  { signal }: { signal?: AbortSignal } = {}
): Promise<boolean> {
  const response = await new BackendClient().request({
    route: BackendRoute.SetSessionWatch,
    init: { headers: JSON_HEADERS, body: JSON.stringify(watch), signal },
    requireCredentials: true,
  });
  return parseResponse(SetSessionWatchResponseSchema, await response.json())
    .changed;
}

/**
 * One of the caller's own sessions as {@link listOwnedWork} lists it. Rejects
 * with the backend's 404 when the caller has no such live session.
 */
export async function readOwnedWork(
  sessionId: string,
  { signal }: { signal?: AbortSignal } = {}
): Promise<OwnedWorkRow> {
  const response = await fetch(
    `/api/v0/sessions/work/${encodeURIComponent(sessionId)}`,
    { signal }
  );
  return parseResponse(OwnedWorkRowSchema, await response.json());
}

function sessionElicitationsPath(sessionId: string): string {
  return `/api/v0/sessions/${encodeURIComponent(sessionId)}/elicitations`;
}

/**
 * The permission prompts and AskUser questions one of the caller's sessions
 * waits on, read from its computer through the backend. A prompt of a kind
 * this client cannot read is dropped.
 */
export async function listSessionElicitations(
  sessionId: string
): Promise<PendingSessionPrompt[]> {
  const response = await fetch(sessionElicitationsPath(sessionId));
  const list = parseResponse(
    SessionElicitationListSchema,
    await response.json()
  );
  return parseEachDroppingUnreadable(
    list.elicitations,
    PendingSessionPromptSchema,
    '[Tool] Dropped unreadable session elicitations'
  );
}

/**
 * Answers one pending prompt of the caller's session on its computer. The
 * backend checks the answer against the prompt and rejects with 409 when it
 * is no longer pending.
 */
export async function answerSessionElicitation(
  sessionId: string,
  requestId: string,
  body: AnswerSessionElicitationRequest
): Promise<void> {
  await fetch(
    `${sessionElicitationsPath(sessionId)}/${encodeURIComponent(requestId)}`,
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }
  );
}

/**
 * The custom instructions of the agent profile a workstream runs as, read by
 * its orchestrator for the agents it starts. Undefined when the workstream
 * runs as no profile or its profile has none, and when the server does not
 * know the workstream or predates this read. Agent profiles live on Prem,
 * with no hosted fallback.
 */
export async function readWorkstreamInstructions(
  orchestratorSessionId: string,
  { signal }: { signal?: AbortSignal } = {}
): Promise<string | undefined> {
  try {
    const response = await new BackendClient().request({
      route: BackendRoute.ReadWorkstreamInstructions,
      params: { sessionId: orchestratorSessionId },
      init: { signal },
      requireCredentials: true,
    });
    return parseResponse(
      WorkstreamInstructionsResponseSchema,
      await response.json()
    ).customInstructions;
  } catch (error) {
    if (isFetchErrorWithStatus(error, [HttpStatusCode.NotFound])) {
      return undefined;
    }
    throw error;
  }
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
