import {
  BackendRoute,
  UpdateSessionMissionSyncMode,
} from '@factory/common/api/backend';
import {
  CLOUD_SYNC_BATCH_MAX_MESSAGES,
  CLOUD_SYNC_BATCH_MAX_MESSAGES_PER_OPERATION,
  CLOUD_SYNC_BATCH_MAX_OPERATIONS,
  CLOUD_SYNC_MESSAGE_MAX_BYTES,
  CloudSyncBatchErrorCode,
  CloudSyncBatchOperationSchema,
  CloudSyncBatchOperationStatus,
  CloudSyncBatchOperationType,
  CloudSyncBatchResponseSchema,
  CloudSyncLaneWriteResponseSchema,
} from '@factory/common/api/prem';
import { SESSION_VERSION_RESULT_HEADER } from '@factory/common/api/sessions';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  DroidExecutionStatus,
  MissionV2SessionKind,
} from '@factory/common/session';
import { replaceImagesInMessage } from '@factory/droid-core/llms/client/image-limits';
import { stripChatCompletionReasoningDetails } from '@factory/droid-core/llms/client/openai-reasoning';
import {
  MessageContentBlockType,
  withMessageSenderHeaderInContent,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo, logWarn, logWarnOnce } from '@factory/logging';
import { FetchError, HttpStatusCode, MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  findSessionFilePath,
  readValidatedSessionOrganizationId,
} from '@factory/runtime/session-paths';
import { CredentialAvailability } from '@factory/utils/api';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever, getErrorKind } from '@factory/utils/errors';
import { canonicalJsonStringify, isRecord } from '@factory/utils/json';
import { promisePool } from '@factory/utils/promise';
import { toPullRequestLinkArtifacts } from '@factory/utils/sessionArtifacts';

import {
  BackendClient,
  compareRequestIdentity,
  readRequestIdentity,
} from '@/api/BackendClient';
import { getFactoryApiConfig } from '@/api/config';
import type { RequestIdentity } from '@/api/types';
import { getRuntimeAuthConfig } from '@/environment';
import { runOutsideAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import {
  CLOUD_SYNC_BATCH_BYTE_BUDGET,
  CLOUD_SYNC_BATCH_MAX_SHRINK_STEPS,
  CLOUD_SYNC_BATCH_UNSUPPORTED_TTL_MS,
  CLOUD_SYNC_EXPEDITED_FLUSH_DELAY_MS,
  CLOUD_SYNC_FINAL_FLUSH_BATCH_BYTE_BUDGET,
  CLOUD_SYNC_FINAL_FLUSH_BATCH_MAX_MESSAGES,
  CLOUD_SYNC_FINAL_FLUSH_BATCH_MAX_OPERATIONS,
  CLOUD_SYNC_FINAL_FLUSH_CONCURRENCY,
  CLOUD_SYNC_FLUSH_DELAY_MS,
  CLOUD_SYNC_FLUSH_TIMEOUT_MS,
  CLOUD_SYNC_LEGACY_REQUEST_CONCURRENCY,
  CLOUD_SYNC_OPERATION_MAX_ATTEMPTS,
  CLOUD_SYNC_OPERATION_RETRY_BASE_DELAY_MS,
  CLOUD_SYNC_QUEUED_MESSAGE_BYTES_MAX,
  CLOUD_SYNC_QUEUED_MESSAGES_MAX,
  CLOUD_SYNC_REQUEST_RETRY_MAX_DELAY_MS,
  CLOUD_SYNC_REQUEST_RETRY_MIN_DELAY_MS,
  CLOUD_SYNC_REQUEST_TIMEOUT_MS,
  CLOUD_SYNC_TRACKED_SESSIONS_MAX,
  SESSION_CREATE_FAILED_RETRY_MS,
  SESSION_CREATE_MAX_ATTEMPTS,
  SESSION_CREATE_RETRY_BASE_DELAY_MS,
  SESSION_MISSING_RETRY_MAX_MS,
} from '@/services/cloud-sync/constants';
import { LegacyRouteErrorBodySchema } from '@/services/cloud-sync/schemas';
import type {
  CloudSyncConsent,
  CloudSyncCreateOperation,
  CloudSyncLaneOperation,
  CloudSyncOperationBody,
  CloudSyncLaneType,
  CloudSyncWaiter,
} from '@/services/cloud-sync/types';
import { CloudSyncOperation, CloudSyncRefusal } from '@/services/enums';
import type {
  CloudSyncRequest,
  KnownLaneValue,
} from '@/services/exitCourier/types';
import { OrganizationSwitchedError } from '@/utils/errors';

import type {
  CloudSyncBatchOperation,
  CloudSyncBatchOperationResult,
  CloudSyncCreateMessageRequest,
  CloudSyncCreateSessionRequest,
  CloudSyncLaneWriteResponse,
  CloudSyncSessionMetadata,
  CloudSyncSuperseded,
  CloudSyncUpdateArtifactsRequest,
  CloudSyncUpdateDroidStatusRequest,
  CloudSyncUpdateMissionRequest,
  CloudSyncUpdateSettingsRequest,
  CloudSyncUpdateTitleRequest,
  CloudSyncV2Message,
} from '@factory/common/api/prem';
import type {
  TextBlock,
  ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

/** A message body the cloud write routes accept. */
type CloudSyncMessageWrite = CloudSyncCreateMessageRequest['message'];

/** Body of the single-operation route a lane write replaces. */
type CloudSyncLaneRequest =
  | CloudSyncUpdateSettingsRequest
  | CloudSyncUpdateTitleRequest
  | CloudSyncUpdateDroidStatusRequest
  | CloudSyncUpdateArtifactsRequest
  | CloudSyncUpdateMissionRequest;

/** Body of a single-operation route, sent live or spooled for a courier. */
type CloudSyncRequestBody =
  | CloudSyncCreateSessionRequest
  | CloudSyncCreateMessageRequest
  | CloudSyncLaneRequest;

interface EnqueueOptions {
  /** Live upload consent; the write is dropped instead of sent once revoked. */
  consent?: CloudSyncConsent;
  /** When the write was first queued; a handed-off write keeps its own. */
  queuedAtMs?: number;
  /**
   * Handed off by an exiting process. Its session is never recreated: a
   * missing-session result drops the session's writes instead.
   */
  handedOff?: boolean;
  /**
   * The account a handed-off write was queued under. A session first seen
   * through it binds to that account instead of the one signed in now.
   */
  userId?: string;
  /**
   * The organization a handed-off write was admitted under. A session first
   * seen through it, whose transcript records none, binds to it instead of
   * the one signed in now.
   */
  organizationId?: string | null;
  /** The lane's confirmed value in the process that handed off a state write. */
  confirmed?: KnownLaneValue;
  /** The lane's unanswered values in the process that handed off a state write. */
  unanswered?: KnownLaneValue[];
  /**
   * Sends the write after the expedited delay: the user just made it and may
   * exit before a coalesced flush, or its caller already coalesced it and
   * waits on it.
   */
  expedite?: boolean;
}

interface QueuedEntry {
  waiters: CloudSyncWaiter[];
  /** When the write was queued; a lane keeps the time of its newest value. */
  queuedAtMs: number;
  /** Per-operation error results consumed so far (create: ladder attempts). */
  attempts: number;
  /** Requeued behind a recreate after a missing-session result. */
  healed: boolean;
  /** Live upload consent; a write still queued when it is revoked is dropped. */
  consent?: CloudSyncConsent;
}

interface QueuedCreate extends QueuedEntry {
  operation: CloudSyncCreateOperation;
}

interface QueuedLane extends QueuedEntry {
  operation: CloudSyncLaneOperation;
  /** What became of a handed-off write a refusal found still its process's. */
  refusal?: CloudSyncRefusal;
}

interface QueuedMessage extends QueuedEntry {
  message: CloudSyncMessageWrite;
  bytes: number;
  /** Enqueue order, which requeued messages are restored to. */
  seq: number;
  /** Part of an explicit transcript replay, which the queue bound never drops. */
  capExempt: boolean;
  /**
   * Most messages an operation carrying this one may hold, set while a
   * rejected append is split to isolate the message that caused it.
   */
  operationLimit?: number;
}

/**
 * What a status, title or settings lane holds as this process last learned
 * it from an answer to its own write there (a create writes all three): the
 * value the write left once applied (see laneValueAfter), its fields this
 * process cannot know left unknown, or the value a refusal found, at the
 * session version the answer reported. `version` is 0 until then, and
 * follows each own write that found the session at it, so an own write that
 * found the session at `version` applied over `value` (see learnWrite).
 * `unanswered` holds the values this process's writes whose answers were
 * lost since that answer would have left in the lane: each may have landed,
 * so a refusal holding one found this process's own write. A write that was
 * answered, whatever the answer, adds none.
 */
interface LaneKnowledge {
  value?: KnownLaneValue;
  version: number;
  unanswered: KnownLaneValue[];
}

interface SessionState {
  sessionId: string;
  /**
   * The identity the session's writes belong to: the organization its
   * transcript records (else the one signed in) and the account a handed-off
   * write names, else the one signed in when this process first queued a
   * write for it, if it could be read; undefined when the organization could
   * not be read. Requests carry whichever identity is signed in when they go
   * out, so the session's writes are sent only as this one, handed off with
   * its organization and account, and dropped otherwise.
   */
  identity: Promise<RequestIdentity | undefined>;
  /** The organization of `identity` once read, with its account if known. */
  resolvedOrganization?: { id: string | null | undefined; userId?: string };
  /**
   * Latest create payload, kept to send again for a session the backend has
   * not acknowledged, or to replace its sync-off record. Absent once the
   * batch route's schema has refused it.
   */
  createOperation?: CloudSyncCreateOperation;
  /** Consent the latest create was queued with; a recreate carries it too. */
  createConsent?: CloudSyncConsent;
  /**
   * The backend has held the session: a write other than a registration
   * landed, or it answered the create as a conflict. From then on a write
   * that finds the session missing recreates it only over its sync-off
   * record; any other absence means the session was deleted. Nothing sets
   * this back.
   */
  acknowledged?: boolean;
  /** Create held for a session registered while cloud sync was off. */
  heldCreate?: () => CloudSyncCreateOperation;
  /** Whether a service in this process still hosts the held create's session. */
  isHeldCreateHosted?: () => boolean;
  /** Create for a session this process did not create, sent only if missing. */
  recreate?: () => CloudSyncCreateOperation;
  /** Whether a service in this process still hosts the recreate's session. */
  isRecreateHosted?: () => boolean;
  create?: QueuedCreate;
  messages: QueuedMessage[];
  messageBytes: number;
  lanes: Map<CloudSyncLaneType, QueuedLane>;
  /** When queued work wants to be sent; cleared once the queue empties. */
  dueAtMs?: number;
  /** Per-operation retry backoff for this session. */
  notBeforeMs?: number;
  /**
   * Completion time of the last create that failed outright (or of a
   * missing-session result with nothing to recreate from). Inside the window
   * the session's writes are retained, not sent; see failedCreateWindowMs.
   */
  createFailedAtMs?: number;
  /**
   * Consecutive missing-session results with nothing to recreate from. Each
   * doubles the failed-create window; reset to 0 once the session proves
   * reachable, is created explicitly, or starts a self-heal.
   */
  missingResults: number;
  droppedMessages: number;
  warnedForbidden: boolean;
  /** Holds writes an exiting process handed off; see EnqueueOptions. */
  handedOff: boolean;
  /** The backend refused the session's content because its org disables session sync. */
  contentSyncForbidden: boolean;
  lastSyncedMissionMetadata?: string;
  lastSyncedArtifacts?: string;
  lastSyncedMessageReactions?: string;
  lastSyncedPullRequestLinks?: string;
  knownLanes: Record<KnownLaneValue['type'], LaneKnowledge>;
  /**
   * The newest session version an answer to this process's writes reported;
   * 0, the version of a session not created yet, until one does. A status,
   * title or settings write is made against it as it stands when the write
   * is queued, and is moved on only by an own write that found the session
   * there (see followOwnWrites), so it lands only if no other writer moved
   * the session after its process last heard from it. A live process sends
   * it unfenced; only a hand-off sends the fence.
   */
  version: number;
}

type InFlightOperation =
  | {
      kind: 'create';
      session: SessionState;
      entry: QueuedCreate;
      body: CloudSyncBatchOperation;
    }
  | {
      kind: 'messages';
      session: SessionState;
      entries: QueuedMessage[];
      body: CloudSyncBatchOperation;
    }
  | {
      kind: 'lane';
      session: SessionState;
      entry: QueuedLane;
      opId: string;
    };

/** An unacknowledged write in the form an exit spool holds. */
interface PendingWrite {
  request: CloudSyncRequest;
  /** Enqueue order, for a message. */
  seq?: number;
  /** Its session's organization once read. */
  organization?: { id: string | null | undefined };
  /** Whether an exiting process handed its session's writes to this one. */
  handedOff: boolean;
}

/** A state lane's value with the consent that authorizes sending it. */
type QueuedLaneValue = Pick<QueuedLane, 'operation' | 'consent'>;

interface BatchBudget {
  maxOperations: number;
  maxMessages: number;
  byteBudget: number;
}

/** A batch being filled by takeBatch. */
interface BatchBuilder {
  operations: InFlightOperation[];
  messages: number;
  bytes: number;
  budget: BatchBudget;
  full: boolean;
}

const BATCH_BUDGET: BatchBudget = {
  maxOperations: CLOUD_SYNC_BATCH_MAX_OPERATIONS,
  maxMessages: CLOUD_SYNC_BATCH_MAX_MESSAGES,
  byteBudget: CLOUD_SYNC_BATCH_BYTE_BUDGET,
};

const FINAL_FLUSH_BATCH_BUDGET: BatchBudget = {
  maxOperations: CLOUD_SYNC_FINAL_FLUSH_BATCH_MAX_OPERATIONS,
  maxMessages: CLOUD_SYNC_FINAL_FLUSH_BATCH_MAX_MESSAGES,
  byteBudget: CLOUD_SYNC_FINAL_FLUSH_BATCH_BYTE_BUDGET,
};

/** A budget halved `steps` times, never below one operation and message. */
function shrinkBudget(budget: BatchBudget, steps: number): BatchBudget {
  if (steps === 0) return budget;
  const divisor = 2 ** steps;
  return {
    maxOperations: Math.max(1, Math.floor(budget.maxOperations / divisor)),
    maxMessages: Math.max(1, Math.floor(budget.maxMessages / divisor)),
    byteBudget: Math.max(1, Math.floor(budget.byteBudget / divisor)),
  };
}

/**
 * Append results that reject a whole operation for what may be one of its
 * messages, so splitting the operation can isolate that message.
 */
const SPLITTABLE_MESSAGE_STATUSES = new Set<CloudSyncBatchOperationStatus>([
  CloudSyncBatchOperationStatus.Invalid,
  CloudSyncBatchOperationStatus.TooLarge,
  CloudSyncBatchOperationStatus.Conflict,
]);

type RequestOutcome =
  | {
      kind: 'result';
      status: CloudSyncBatchOperationStatus;
      statusCode?: number;
      errorCode?: string;
      /** The session's `updated_at` as the operation found it. */
      previousUpdatedAtMs?: number;
      /** The session's `updated_at` after the operation. */
      updatedAtMs?: number;
      /** What a superseded state write found. */
      superseded?: CloudSyncSuperseded;
    }
  /** The whole request failed transiently; the operation is sent again. */
  | {
      kind: 'requeue';
      statusCode?: number;
      /** The request went out and may have landed: see mayFollowCommit. */
      lost?: boolean;
    }
  /** The whole request was rejected for its credentials. */
  | { kind: 'unauthorized' }
  /**
   * Consent was revoked, or the session's organization is not the one signed
   * in, before the write was sent; it is dropped unsent.
   */
  | { kind: 'revoked' };

type ResultOutcome = Extract<RequestOutcome, { kind: 'result' }>;

type OperationOutcome =
  | RequestOutcome
  /** The per-route fallback sent each message of an append on its own. */
  | {
      kind: 'messages';
      outcomes: ReadonlyMap<QueuedMessage, RequestOutcome>;
    };

const ERROR_OUTCOME: RequestOutcome = {
  kind: 'result',
  status: CloudSyncBatchOperationStatus.Error,
};

const REVOKED_OUTCOME: RequestOutcome = { kind: 'revoked' };

/** The lanes a session's version fences. */
const FENCED_LANE_ORDER: readonly KnownLaneValue['type'][] = [
  CloudSyncBatchOperationType.UpdateSettings,
  CloudSyncBatchOperationType.UpdateTitle,
  CloudSyncBatchOperationType.UpdateDroidStatus,
];

/**
 * State lanes are sent after create and messages, in this order. A metadata
 * registration goes first so a sync-off session exists before its status.
 */
const LANE_ORDER: readonly CloudSyncLaneType[] = [
  CloudSyncBatchOperationType.RegisterMetadata,
  ...FENCED_LANE_ORDER,
  CloudSyncBatchOperationType.UpdateArtifacts,
  CloudSyncBatchOperationType.UpdateMessageReactions,
  CloudSyncBatchOperationType.UpdatePullRequestLinks,
  CloudSyncBatchOperationType.UpdateMissionMetadata,
];

/**
 * Lanes that exist only as batch operations: no single-operation route takes
 * them, so a backend without them in its batch drops them, and an exit spool
 * cannot hold them.
 */
type BatchOnlyLaneType =
  | CloudSyncBatchOperationType.RegisterMetadata
  | CloudSyncBatchOperationType.UpdateMessageReactions;

type RoutedLaneType = Exclude<CloudSyncLaneType, BatchOnlyLaneType>;

type RoutedLaneOperation = Exclude<
  CloudSyncLaneOperation,
  { type: BatchOnlyLaneType }
>;

const LANE_ROUTES: Record<RoutedLaneType, BackendRoute> = {
  [CloudSyncBatchOperationType.UpdateSettings]: BackendRoute.UpdateSettings,
  [CloudSyncBatchOperationType.UpdateTitle]: BackendRoute.UpdateTitle,
  [CloudSyncBatchOperationType.UpdateDroidStatus]:
    BackendRoute.UpdateDroidStatus,
  [CloudSyncBatchOperationType.UpdateArtifacts]: BackendRoute.UpdateArtifacts,
  [CloudSyncBatchOperationType.UpdatePullRequestLinks]:
    BackendRoute.UpdatePullRequestLinks,
  [CloudSyncBatchOperationType.UpdateMissionMetadata]:
    BackendRoute.UpdateMissionMetadata,
};

function isRoutedLaneType(type: CloudSyncLaneType): type is RoutedLaneType {
  return Object.hasOwn(LANE_ROUTES, type);
}

function isRoutedLaneOperation(
  operation: CloudSyncLaneOperation
): operation is RoutedLaneOperation {
  return isRoutedLaneType(operation.type);
}

/** How a lane's write is named in an exit spool. */
const LANE_OPERATIONS: Record<RoutedLaneType, CloudSyncOperation> = {
  [CloudSyncBatchOperationType.UpdateSettings]: CloudSyncOperation.Settings,
  [CloudSyncBatchOperationType.UpdateTitle]: CloudSyncOperation.Title,
  [CloudSyncBatchOperationType.UpdateDroidStatus]:
    CloudSyncOperation.DroidStatus,
  [CloudSyncBatchOperationType.UpdateArtifacts]: CloudSyncOperation.Artifacts,
  [CloudSyncBatchOperationType.UpdatePullRequestLinks]:
    CloudSyncOperation.PullRequestLinks,
  [CloudSyncBatchOperationType.UpdateMissionMetadata]:
    CloudSyncOperation.MissionMetadata,
};

/** JSON framing of an appendMessages operation around its messages. */
const MESSAGE_OPERATION_OVERHEAD_BYTES = 256;

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

const IMAGE_NOT_SYNCED_TEXT =
  '[Image not synced because the message is too large]';
const MESSAGE_TOO_LARGE_TO_SYNC_TEXT = '[Message too large to sync]';

/**
 * The cloud never stores the `unknown` doc variant, so a thread whose doc this
 * client could not read is left off the synced copy.
 */
function toCloudSyncMessageWrite(
  message: CloudSyncV2Message
): CloudSyncMessageWrite {
  const { docCommentThread, ...rest } = message;
  if (!docCommentThread) return rest;
  const { doc } = docCommentThread;
  return doc.kind === 'unknown'
    ? rest
    : { ...rest, docCommentThread: { ...docCommentThread, doc } };
}

/**
 * The stub keeps the message's identity and a note. Web and desktop show a
 * tool result only by attaching it to its call through `toolUseId`, so a
 * result keeps that envelope with the note as its content.
 */
function toTooLargeToSyncStub(
  message: CloudSyncMessageWrite
): CloudSyncMessageWrite {
  const note: TextBlock = {
    type: MessageContentBlockType.Text,
    text: MESSAGE_TOO_LARGE_TO_SYNC_TEXT,
  };
  const toolResults = message.content.flatMap((block): ToolResultBlock[] =>
    block.type === MessageContentBlockType.ToolResult
      ? [
          {
            type: MessageContentBlockType.ToolResult,
            toolUseId: block.toolUseId,
            ...(block.isError !== undefined && { isError: block.isError }),
            content: [note],
          },
        ]
      : []
  );
  return { ...message, content: toolResults.length > 0 ? toolResults : [note] };
}

/**
 * The cloud rejects a message over the limit with 413 and the whole message
 * goes missing from web and desktop. Replay-only reasoning details go first,
 * since nothing shows them, then inline images, which usually push it over;
 * only when the rest is still too large does the synced copy become a stub.
 * The local transcript is never changed.
 */
function fitMessageToSyncLimit(message: CloudSyncMessageWrite): {
  message: CloudSyncMessageWrite;
  bytes: number;
} {
  const bytes = byteLength(JSON.stringify(message));
  if (bytes <= CLOUD_SYNC_MESSAGE_MAX_BYTES) return { message, bytes };

  const content = stripChatCompletionReasoningDetails(message.content);
  const withoutReplayDetails = { ...message, content };
  if (content !== message.content) {
    const withoutReplayDetailsBytes = byteLength(
      JSON.stringify(withoutReplayDetails)
    );
    if (withoutReplayDetailsBytes <= CLOUD_SYNC_MESSAGE_MAX_BYTES) {
      return {
        message: withoutReplayDetails,
        bytes: withoutReplayDetailsBytes,
      };
    }
  }

  const withoutImages = replaceImagesInMessage(
    withoutReplayDetails,
    IMAGE_NOT_SYNCED_TEXT
  ).message;
  const withoutImagesBytes = byteLength(JSON.stringify(withoutImages));
  if (withoutImagesBytes <= CLOUD_SYNC_MESSAGE_MAX_BYTES) {
    return { message: withoutImages, bytes: withoutImagesBytes };
  }

  const stub = toTooLargeToSyncStub(message);
  return { message: stub, bytes: byteLength(JSON.stringify(stub)) };
}

/**
 * A message from the user's top-level session with its sender written into
 * its text, the form daemons that predate the `top-level` sender store.
 * Undefined for any other message.
 */
function withTopLevelSenderInText(
  message: CloudSyncMessageWrite
): CloudSyncMessageWrite | undefined {
  const { sender, ...rest } = message;
  if (sender?.kind !== MissionV2SessionKind.TopLevel) return undefined;
  return {
    ...rest,
    content: withMessageSenderHeaderInContent(sender, rest.content),
  };
}

function getStatusCode(error: unknown): number | undefined {
  return error instanceof FetchError ? error.response.status : undefined;
}

/** The batch error code a single-operation route names in its error body. */
function getLegacyErrorCode(error: unknown): string | undefined {
  const body =
    error instanceof FetchError ? error.metadata?.errorMessage : undefined;
  if (typeof body !== 'string') return undefined;
  try {
    return LegacyRouteErrorBodySchema.safeParse(JSON.parse(body)).data?.code;
  } catch {
    // A body that is not JSON, such as a proxy's error page, names no code.
    return undefined;
  }
}

/**
 * A failed request that may still have applied its write: no response came
 * back, or a server error did, which can follow a commit.
 */
function mayFollowCommit(statusCode: number | undefined): boolean {
  return statusCode === undefined || statusCode >= 500;
}

/** A failure of the request itself (no response, timeout, 408, 429, 5xx). */
function isTransientRequestFailure(statusCode: number | undefined): boolean {
  return (
    mayFollowCommit(statusCode) ||
    statusCode === HttpStatusCode.RequestTimeout ||
    statusCode === HttpStatusCode.RateLimitExceeded
  );
}

/** Whether an operation's answer was lost, leaving open that it landed. */
function isAnswerLost(outcome: RequestOutcome): boolean {
  switch (outcome.kind) {
    case 'requeue':
      return outcome.lost === true;
    case 'result':
      return (
        outcome.status === CloudSyncBatchOperationStatus.Error &&
        mayFollowCommit(outcome.statusCode)
      );
    default:
      return false;
  }
}

/** Whether a request was aborted by its AbortSignal.timeout deadline. */
function isRequestTimeout(error: unknown): boolean {
  // Not `instanceof Error`: the abort reason is a DOMException, which is
  // not an Error subclass in every runtime.
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'TimeoutError'
  );
}

/** Mirrors the server's mapping of a single-route failure to a batch status. */
function statusForHttpStatus(
  statusCode: number | undefined
): CloudSyncBatchOperationStatus {
  switch (statusCode) {
    case HttpStatusCode.BadRequest:
    case HttpStatusCode.InvalidData:
      return CloudSyncBatchOperationStatus.Invalid;
    case HttpStatusCode.Unauthorized:
    case HttpStatusCode.Forbidden:
      return CloudSyncBatchOperationStatus.Forbidden;
    case HttpStatusCode.NotFound:
    case HttpStatusCode.Gone:
      return CloudSyncBatchOperationStatus.NotFound;
    case HttpStatusCode.Conflict:
      return CloudSyncBatchOperationStatus.Conflict;
    case HttpStatusCode.ContentTooLarge:
      return CloudSyncBatchOperationStatus.TooLarge;
    default:
      return CloudSyncBatchOperationStatus.Error;
  }
}

function isAppliedStatus(status: CloudSyncBatchOperationStatus): boolean {
  return (
    status === CloudSyncBatchOperationStatus.Applied ||
    status === CloudSyncBatchOperationStatus.AlreadyApplied
  );
}

function settle(entry: QueuedEntry, applied: boolean): void {
  for (const waiter of entry.waiters.splice(0)) {
    waiter(applied);
  }
}

function isConsentRevoked(entry: { consent?: CloudSyncConsent }): boolean {
  return entry.consent?.enabled === false;
}

function isRetryExhausted(entry: QueuedEntry): boolean {
  return entry.attempts >= CLOUD_SYNC_OPERATION_MAX_ATTEMPTS;
}

function highestAttempt(entries: readonly QueuedEntry[]): number {
  return entries.reduce(
    (highest, entry) => Math.max(highest, entry.attempts),
    0
  );
}

function operationEntries(operation: InFlightOperation): QueuedEntry[] {
  return operation.kind === 'messages' ? operation.entries : [operation.entry];
}

function hasQueuedWork(session: SessionState): boolean {
  return (
    session.create !== undefined ||
    session.messages.length > 0 ||
    session.lanes.size > 0
  );
}

function queuedOperationCount(session: SessionState): number {
  return (
    (session.create ? 1 : 0) + session.lanes.size + session.messages.length
  );
}

/**
 * A refresh registration carries fewer fields than the one made at creation,
 * and the backend keeps stored values for fields a registration leaves out,
 * so the older registration's fields survive unless the newer one sets them.
 * The backend also keeps the first creation time it stored. The title is the
 * exception: a registration without one clears the stored title, and with
 * it whether and when a person set it. Like the backend, a title a person
 * set is kept over a later-queued one unless a person set that one after it:
 * a registration can read its title before a rename and be queued after it.
 */
function mergeMetadataRegistration(
  previous: CloudSyncSessionMetadata,
  next: CloudSyncSessionMetadata
): CloudSyncSessionMetadata {
  const nextFields: Partial<CloudSyncSessionMetadata> = Object.fromEntries(
    Object.entries(next).filter(([, value]) => value !== undefined)
  );
  const merged: CloudSyncSessionMetadata = {
    ...previous,
    ...nextFields,
    createdAt: Math.min(previous.createdAt, next.createdAt),
  };
  if (next.title === undefined) {
    delete merged.title;
    delete merged.titleManuallySet;
    delete merged.titleUpdatedAt;
  } else if (
    previous.title !== undefined &&
    previous.titleManuallySet === true &&
    !(
      next.titleManuallySet === true &&
      (next.titleUpdatedAt ?? -1) > (previous.titleUpdatedAt ?? -1)
    )
  ) {
    merged.title = previous.title;
    merged.titleManuallySet = true;
    if (previous.titleUpdatedAt === undefined) delete merged.titleUpdatedAt;
    else merged.titleUpdatedAt = previous.titleUpdatedAt;
  }
  return merged;
}

/**
 * The manual flag a title write leaves over a stored one: Prem sets it only
 * for a write that sends it and never clears it, so it is unknown after a
 * write without it over a stored flag that is.
 */
function titleManuallySet(
  write: Readonly<{ isManuallySet?: boolean }>,
  stored: boolean | undefined
): boolean | undefined {
  return write.isManuallySet === true || stored;
}

/**
 * Folds a newer write into an older queued one for the same lane. The newest
 * value wins, except for what the older write carried that sending them in
 * order would still have left on the backend.
 */
function mergeLaneOperation(
  previous: CloudSyncLaneOperation,
  next: CloudSyncLaneOperation
): CloudSyncLaneOperation {
  if (
    previous.type === CloudSyncBatchOperationType.RegisterMetadata &&
    next.type === CloudSyncBatchOperationType.RegisterMetadata
  ) {
    return {
      ...next,
      metadata: mergeMetadataRegistration(previous.metadata, next.metadata),
    };
  }
  if (
    previous.type === CloudSyncBatchOperationType.UpdateDroidStatus &&
    next.type === CloudSyncBatchOperationType.UpdateDroidStatus &&
    next.attention === undefined &&
    previous.attention !== undefined
  ) {
    // An omitted attention leaves the stored one, so the older write's
    // attention would have survived the newer status.
    return { ...next, attention: previous.attention };
  }
  if (
    previous.type === CloudSyncBatchOperationType.UpdateTitle &&
    next.type === CloudSyncBatchOperationType.UpdateTitle
  ) {
    return titleManuallySet(next, previous.isManuallySet === true)
      ? { ...next, isManuallySet: true }
      : next;
  }
  if (
    previous.type === CloudSyncBatchOperationType.UpdateMissionMetadata &&
    next.type === CloudSyncBatchOperationType.UpdateMissionMetadata &&
    next.syncMode === UpdateSessionMissionSyncMode.Backfill &&
    previous.syncMode !== UpdateSessionMissionSyncMode.Backfill
  ) {
    // A backfill never displaces a live mission update.
    return previous;
  }
  return next;
}

/**
 * mergeLaneOperation over queued values: an older value it keeps stays
 * paired with the consent it was queued with.
 */
function mergeQueuedLane(
  previous: QueuedLaneValue,
  next: QueuedLaneValue
): QueuedLaneValue {
  const operation = mergeLaneOperation(previous.operation, next.operation);
  return {
    operation,
    consent: operation === previous.operation ? previous.consent : next.consent,
  };
}

function isMissionBackfill(operation: CloudSyncLaneOperation): boolean {
  return (
    operation.type === CloudSyncBatchOperationType.UpdateMissionMetadata &&
    operation.syncMode === UpdateSessionMissionSyncMode.Backfill
  );
}

/**
 * Spells out what a write does on the backend beyond its fields: an Idle
 * clears attention whatever it carries. A write folded into a later one then
 * keeps that clear without a merge rule that knows about it.
 */
function withExplicitEffects(
  operation: Readonly<CloudSyncLaneOperation>
): CloudSyncLaneOperation {
  return operation.type === CloudSyncBatchOperationType.UpdateDroidStatus &&
    operation.droidStatus === DroidExecutionStatus.Idle
    ? { ...operation, attention: null }
    : operation;
}

type FencedLaneOperation = Extract<
  CloudSyncLaneOperation,
  { type: KnownLaneValue['type'] }
>;

function isFencedLane(
  operation: Readonly<CloudSyncLaneOperation>
): operation is FencedLaneOperation {
  return FENCED_LANE_ORDER.some((type) => type === operation.type);
}

/**
 * A state write as it goes out. A live process's applies as it arrives, as
 * every write did before fences, so only a handed-off one carries its fence.
 */
function sentLaneOperation(
  session: SessionState,
  operation: CloudSyncLaneOperation
): CloudSyncLaneOperation {
  if (session.handedOff || !isFencedLane(operation)) return operation;
  const { fence: _fence, ...unfenced } = operation;
  return unfenced;
}

/**
 * The batch operation an in-flight operation sends. A state write's is its
 * queued write as it stands when it goes out: an own write answered since it
 * was taken has moved its fence on.
 */
function batchOperationOf(
  operation: InFlightOperation
): CloudSyncBatchOperation {
  return operation.kind === 'lane'
    ? {
        ...sentLaneOperation(operation.session, operation.entry.operation),
        opId: operation.opId,
      }
    : operation.body;
}

/** A write that sets fenced lanes: a create sets all three. */
type FencedLaneWrite = FencedLaneOperation | CloudSyncCreateOperation;

/** The lanes a write sets: a create sets all three. */
function lanesOf(
  write: Readonly<FencedLaneWrite>
): readonly KnownLaneValue['type'][] {
  return write.type === CloudSyncBatchOperationType.Create
    ? FENCED_LANE_ORDER
    : [write.type];
}

/**
 * What lane `type` holds once Prem's merge applies `write` over `held`, the
 * value the lane is known to have held when it applied, rather than the
 * write's fields as sent. A field the merge takes from what the lane held is
 * unknown where `held` does not know it or is not given. Every create sets
 * the title and clears the manual flag and the settings. It clears the
 * status too, but keeps that of a sync-off record it upgrades, which any
 * process may have written; a create still counts as clearing it, since a
 * handed-off write's process is gone and could not correct an Idle sent
 * over a live one.
 */
function laneValueAfter(
  write: Readonly<FencedLaneWrite>,
  type: KnownLaneValue['type'],
  held?: Readonly<KnownLaneValue>
): KnownLaneValue {
  if (write.type === CloudSyncBatchOperationType.Create) {
    switch (type) {
      case CloudSyncBatchOperationType.UpdateSettings:
        return { type, sessionSettings: null };
      case CloudSyncBatchOperationType.UpdateTitle:
        return { type, title: write.session.title, isManuallySet: false };
      case CloudSyncBatchOperationType.UpdateDroidStatus:
        return { type, droidStatus: null, droidProcessId: null };
      default:
        return assertNever(type);
    }
  }
  switch (write.type) {
    case CloudSyncBatchOperationType.UpdateDroidStatus:
      return {
        type: write.type,
        droidStatus: write.droidStatus,
        droidProcessId: write.droidProcessId,
      };
    case CloudSyncBatchOperationType.UpdateTitle: {
      const isManuallySet = titleManuallySet(
        write,
        held?.type === write.type ? held.isManuallySet : undefined
      );
      return {
        type: write.type,
        title: write.title,
        ...(isManuallySet !== undefined && { isManuallySet }),
      };
    }
    case CloudSyncBatchOperationType.UpdateSettings:
      return { type: write.type, sessionSettings: write.sessionSettings };
    default:
      return assertNever(write);
  }
}

/**
 * Records what an answer reported a lane holds, at the version it reported;
 * an answer without one leaves the version the lane was known at. What it
 * reports settles every write there whose answer was lost before it.
 */
function learnLane(
  session: SessionState,
  value: KnownLaneValue,
  version: number | undefined,
  unanswered: KnownLaneValue[] = []
): void {
  session.knownLanes[value.type] = {
    value,
    version: version ?? session.knownLanes[value.type].version,
    unanswered,
  };
}

/**
 * Records a write that landed at `version`: each lane it sets holds what
 * it left there. It applied over what a lane was known to hold only when
 * that lane was known at the version the write found, which followOwnWrites
 * has moved to `version`; otherwise, or with no version, another writer's
 * value may have been there. A create's answer reports nothing of the
 * writes whose answers were lost.
 */
function learnWrite(
  session: SessionState,
  write: Readonly<FencedLaneWrite>,
  version: number | undefined
): void {
  for (const type of lanesOf(write)) {
    const known = session.knownLanes[type];
    learnLane(
      session,
      laneValueAfter(
        write,
        type,
        version !== undefined && known.version === version
          ? known.value
          : undefined
      ),
      version,
      write.type === CloudSyncBatchOperationType.Create ? known.unanswered : []
    );
  }
}

/**
 * Whether a lane holding `held` holds `value`: alike, as the backend stores
 * them, in every field `value` knows, settings whole and in any key order,
 * unknown keys included. A field `value` does not know matches anything.
 */
function holdsLaneValue(
  held: Readonly<KnownLaneValue>,
  value: Readonly<KnownLaneValue>
): boolean {
  const heldFields: Readonly<Record<string, unknown>> = held;
  return Object.entries(value).every(
    ([field, known]) =>
      known === undefined ||
      canonicalJsonStringify(known) ===
        canonicalJsonStringify(heldFields[field])
  );
}

/** Whether a lane holding `held` already holds all `write` sets. */
function holdsLaneWrite(
  held: Readonly<KnownLaneValue>,
  write: Readonly<FencedLaneOperation>
): boolean {
  return holdsLaneValue(held, laneValueAfter(write, write.type, held));
}

/** Whether a lane holding `value` holds one of `values`. */
function isAmong(
  value: Readonly<KnownLaneValue>,
  values: readonly KnownLaneValue[]
): boolean {
  return values.some((candidate) => holdsLaneValue(value, candidate));
}

function withLaneValue(
  values: KnownLaneValue[],
  value: KnownLaneValue
): KnownLaneValue[] {
  return isAmong(value, values) ? values : [...values, value];
}

/**
 * Records a write whose answer was lost. It may have landed unfenced, over
 * a value this process never saw.
 */
function noteAnswerLost(
  knownLanes: SessionState['knownLanes'],
  write: Readonly<CloudSyncLaneOperation | CloudSyncCreateOperation>
): void {
  if (
    write.type !== CloudSyncBatchOperationType.Create &&
    !isFencedLane(write)
  ) {
    return;
  }
  for (const type of lanesOf(write)) {
    const known = knownLanes[type];
    known.unanswered = withLaneValue(
      known.unanswered,
      laneValueAfter(write, type)
    );
  }
}

/** The value a lane holds for certain: none while a write there has a lost answer. */
function settledLaneValue({
  value,
  unanswered,
}: LaneKnowledge): KnownLaneValue | undefined {
  return unanswered.length === 0 ? value : undefined;
}

/**
 * The session versions a single-operation route answer reports, and what a
 * refused state write found. Every route that reports them uses the same
 * fields.
 */
async function readWriteAnswer(
  response: Response
): Promise<CloudSyncLaneWriteResponse> {
  try {
    const answer = CloudSyncLaneWriteResponseSchema.safeParse(
      await response.json()
    ).data;
    return {
      previousUpdatedAtMs: answer?.previousUpdatedAtMs,
      updatedAtMs: answer?.updatedAtMs,
      superseded: answer?.superseded,
    };
  } catch {
    // An answer that is not JSON reports nothing.
    return {};
  }
}

/** Request body of the single-operation route a lane write replaces. */
function legacyLanePayload(
  operation: RoutedLaneOperation
): CloudSyncLaneRequest {
  const fence =
    'fence' in operation && operation.fence ? { fence: operation.fence } : {};
  switch (operation.type) {
    case CloudSyncBatchOperationType.UpdateSettings:
      return {
        sessionSettings: operation.sessionSettings,
        ...fence,
      } satisfies CloudSyncUpdateSettingsRequest;
    case CloudSyncBatchOperationType.UpdateTitle:
      return {
        title: operation.title,
        ...(operation.isManuallySet === true ? { isManuallySet: true } : {}),
        ...fence,
      } satisfies CloudSyncUpdateTitleRequest;
    case CloudSyncBatchOperationType.UpdateDroidStatus:
      return {
        droidStatus: operation.droidStatus,
        droidProcessId: operation.droidProcessId,
        ...(operation.attention !== undefined
          ? { attention: operation.attention }
          : {}),
        ...fence,
      } satisfies CloudSyncUpdateDroidStatusRequest;
    case CloudSyncBatchOperationType.UpdateArtifacts:
    case CloudSyncBatchOperationType.UpdatePullRequestLinks:
      return {
        artifacts: operation.artifacts,
      } satisfies CloudSyncUpdateArtifactsRequest;
    case CloudSyncBatchOperationType.UpdateMissionMetadata:
      return {
        mission: operation.mission,
        ...(operation.syncMode ? { syncMode: operation.syncMode } : {}),
      } satisfies CloudSyncUpdateMissionRequest;
    default:
      return assertNever(operation);
  }
}

function laneTypeOf(
  operation: CloudSyncOperation
): CloudSyncLaneType | undefined {
  for (const type of LANE_ORDER) {
    if (isRoutedLaneType(type) && LANE_OPERATIONS[type] === operation) {
      return type;
    }
  }
  return undefined;
}

function withoutOperationId<Operation extends CloudSyncBatchOperation>({
  opId: _opId,
  ...operation
}: Operation): Omit<Operation, 'opId'> {
  return operation;
}

/**
 * A parsed body laid over the raw one it was read from, so the fields this
 * build does not know, which a newer writer's spool may carry and the
 * schemas strip, are sent and re-spooled with it. Parsed fields win.
 */
function overRaw<Parsed extends object>(raw: object, parsed: Parsed): Parsed {
  return { ...raw, ...parsed };
}

/**
 * Turns a handed-off write back into the batch operation it was spooled
 * from. Spools hold single-operation route bodies, which batch operations
 * reuse; a body this build cannot read yields undefined.
 */
function parseHandedOffRequest(
  request: CloudSyncRequest
): CloudSyncOperationBody | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(request.body);
  } catch {
    return undefined;
  }
  if (typeof payload !== 'object' || payload === null) return undefined;
  const base = { opId: '0', sessionId: request.sessionId };
  let candidate: Record<string, unknown>;
  if (request.operation === CloudSyncOperation.SessionCreate) {
    candidate = {
      ...base,
      type: CloudSyncBatchOperationType.Create,
      session: payload,
    };
  } else if (request.operation === CloudSyncOperation.Message) {
    candidate = {
      ...base,
      type: CloudSyncBatchOperationType.AppendMessages,
      messages: 'message' in payload ? [payload.message] : [],
    };
  } else {
    const type = laneTypeOf(request.operation);
    if (!type) return undefined;
    candidate = { ...payload, ...base, type };
  }
  const parsed = CloudSyncBatchOperationSchema.safeParse(candidate);
  if (!parsed.success) return undefined;
  const operation = parsed.data;
  // One case per variant: a spread over the whole union would lose its
  // discriminant.
  switch (operation.type) {
    case CloudSyncBatchOperationType.Create:
      return withoutOperationId({
        ...operation,
        session: overRaw(payload, operation.session),
      });
    case CloudSyncBatchOperationType.AppendMessages: {
      const raw = 'message' in payload ? payload.message : undefined;
      return withoutOperationId({
        ...operation,
        messages: operation.messages.map((message) =>
          isRecord(raw) ? { ...raw, ...message } : message
        ),
      });
    }
    case CloudSyncBatchOperationType.UpdateSettings:
      return withoutOperationId(overRaw(payload, operation));
    case CloudSyncBatchOperationType.UpdateTitle:
      return withoutOperationId(overRaw(payload, operation));
    case CloudSyncBatchOperationType.UpdateDroidStatus:
      return withoutOperationId(overRaw(payload, operation));
    case CloudSyncBatchOperationType.UpdateArtifacts:
      return withoutOperationId(overRaw(payload, operation));
    case CloudSyncBatchOperationType.UpdatePullRequestLinks:
      return withoutOperationId(overRaw(payload, operation));
    case CloudSyncBatchOperationType.UpdateMissionMetadata:
      return withoutOperationId(overRaw(payload, operation));
    case CloudSyncBatchOperationType.RegisterMetadata:
    case CloudSyncBatchOperationType.UpdateMessageReactions:
      return undefined;
    default:
      return assertNever(operation);
  }
}

/** The identity requests go out as now; undefined when unreadable. */
async function readIdentity(): Promise<RequestIdentity | undefined> {
  try {
    return await readRequestIdentity(getRuntimeAuthConfig());
  } catch (error) {
    logWarnOnce(
      'cloud-sync-organization-unreadable',
      'Could not read the active organization or account for cloud sync',
      { reason: getErrorKind(error) }
    );
    return undefined;
  }
}

/** The organization a session's transcript records; undefined for none. */
async function readRecordedOrganizationId(
  sessionId: string
): Promise<string | undefined> {
  try {
    const sessionPath = findSessionFilePath({
      factoryHome: getFactoryHome(),
      factoryDirName: getFactoryDirName(),
      sessionId,
    });
    return sessionPath
      ? await readValidatedSessionOrganizationId(sessionPath)
      : undefined;
  } catch (error) {
    logWarnOnce(
      'cloud-sync-session-organization-unreadable',
      "Could not read a session's recorded organization for cloud sync",
      { reason: getErrorKind(error) }
    );
    return undefined;
  }
}

/**
 * Why a session bound to `sessionIdentity` may not send while
 * `activeIdentity` is signed in, or undefined when it may. A failed read of
 * the active identity keeps a bound session's writes for retry; an unbound
 * session, another organization, or another account drops them.
 */
function identityRefusal(
  sessionIdentity: RequestIdentity | undefined,
  activeIdentity: RequestIdentity | undefined
): RequestOutcome | undefined {
  if (sessionIdentity) {
    if (!activeIdentity) return { kind: 'requeue' };
    const match = compareRequestIdentity(sessionIdentity, activeIdentity);
    if (match === 'same') return undefined;
    if (match === 'unknown') return { kind: 'requeue' };
  }
  logWarnOnce(
    'cloud-sync-other-organization',
    'Cloud sync dropped writes queued under another organization or account'
  );
  return REVOKED_OUTCOME;
}

/**
 * Length of the session's failed-create window: SESSION_CREATE_FAILED_RETRY_MS
 * after a create ladder fails, doubling with each missing-session result the
 * session cannot recreate from, up to SESSION_MISSING_RETRY_MAX_MS.
 */
function failedCreateWindowMs({ missingResults }: SessionState): number {
  if (missingResults === 0) return SESSION_CREATE_FAILED_RETRY_MS;
  return Math.min(
    SESSION_CREATE_FAILED_RETRY_MS * 2 ** (missingResults - 1),
    SESSION_MISSING_RETRY_MAX_MS
  );
}

function createSessionState(
  sessionId: string,
  { userId: boundUserId, organizationId: boundOrganizationId }: EnqueueOptions
): SessionState {
  const session: SessionState = {
    sessionId,
    identity: Promise.all([
      readRecordedOrganizationId(sessionId),
      readIdentity(),
    ]).then(
      ([recorded, active]) =>
        active && {
          ...active,
          organizationId:
            recorded ??
            (boundOrganizationId === undefined
              ? active.organizationId
              : boundOrganizationId),
          ...(boundUserId !== undefined && { userId: boundUserId }),
        }
    ),
    messages: [],
    messageBytes: 0,
    lanes: new Map(),
    droppedMessages: 0,
    missingResults: 0,
    warnedForbidden: false,
    handedOff: false,
    contentSyncForbidden: false,
    knownLanes: {
      [CloudSyncBatchOperationType.UpdateSettings]: {
        version: 0,
        unanswered: [],
      },
      [CloudSyncBatchOperationType.UpdateTitle]: { version: 0, unanswered: [] },
      [CloudSyncBatchOperationType.UpdateDroidStatus]: {
        version: 0,
        unanswered: [],
      },
    },
    version: 0,
  };
  void session.identity.then((identity) => {
    session.resolvedOrganization = {
      id: identity?.organizationId,
      userId: identity?.userId,
    };
  });
  return session;
}

/**
 * Queues session writes per session and sends them as ordered batches.
 *
 * Each session holds an optional create, its transcript messages in order,
 * and one latest-wins slot per state lane. A flush goes out
 * CLOUD_SYNC_FLUSH_DELAY_MS after the first write is queued (sooner for
 * writes another surface waits on, or once a batch is full), with at most
 * one batch in flight per process. Where the batch route is missing or
 * disabled, the same operations go out over the single-operation routes.
 */
export class CloudSyncCoordinator {
  private readonly client = new BackendClient();

  /** Least recently written first. */
  private readonly sessions = new Map<string, SessionState>();

  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  private flushTimerDueAtMs: number | undefined;

  private inFlight: Promise<void> | undefined;

  /** Operations sent and not yet answered. */
  private readonly inFlightOperations = new Set<InFlightOperation>();

  /** Handed-off writes dropped because their session no longer exists. */
  private handedOffDropped = 0;

  private drainPromise: Promise<void> | undefined;

  /** Whether the current final-flush pass settled or recreated anything. */
  private cycleMadeProgress = false;

  private requestFailures = 0;

  private requestRetryAtMs = 0;

  private batchUnavailableUntilMs = 0;

  /** Whether a 401/403 batch was already retried since a request last succeeded. */
  private unauthorizedRetryUsed = false;

  /**
   * Times the batch budget is halved: once per batch request that timed
   * out, undone one step per batch the server answers quickly.
   */
  private batchShrinkSteps = 0;

  private nextMessageSeq = 0;

  private readonly unsupportedTypesUntilMs = new Map<
    CloudSyncBatchOperationType,
    number
  >();

  /**
   * Queues a create. A create carrying `consent` is dropped instead of sent
   * once it is revoked.
   */
  enqueueCreate(
    operation: CloudSyncCreateOperation,
    options: EnqueueOptions = {}
  ): Promise<boolean> {
    const session = this.touchSession(operation.sessionId, options);
    const queuedAtMs = options.queuedAtMs ?? Date.now();
    session.createOperation = operation;
    session.createConsent = options.consent;
    // An explicit create always runs its own ladder, as the window only
    // throttles recreates triggered by missing-session results.
    session.createFailedAtMs = undefined;
    session.missingResults = 0;
    const result = new Promise<boolean>((resolve) => {
      if (session.create) {
        session.create.operation = operation;
        session.create.consent = options.consent;
        session.create.queuedAtMs = queuedAtMs;
        session.create.waiters.push(resolve);
        session.create.attempts = 0;
        return;
      }
      session.create = {
        operation,
        consent: options.consent,
        queuedAtMs,
        waiters: [resolve],
        attempts: 0,
        healed: false,
      };
    });
    this.markDue(session, CLOUD_SYNC_EXPEDITED_FLUSH_DELAY_MS);
    return result;
  }

  /**
   * Holds the create of a session registered as a metadata-only record while
   * cloud sync was off. Only sync-on writes follow a registration, so the
   * session's first one means sync was turned on: the create goes ahead of
   * it and upgrades the record into the full session the write needs.
   */
  holdCreate(
    sessionId: string,
    resolve: () => CloudSyncCreateOperation,
    isHosted?: () => boolean
  ): void {
    const session = this.touchSession(sessionId);
    if (session.createOperation) return;
    session.heldCreate = resolve;
    session.isHeldCreateHosted = isHosted;
  }

  /**
   * Lets a session this process did not create, such as a resumed one, be
   * recreated when the backend reports it missing. Its record may be only the
   * metadata registered while cloud sync was off, which content writes
   * cannot land on. Nothing is sent unless a write finds the session missing.
   * Without `isHosted` the session counts as hosted and is never evicted.
   * Writes retained by missing-session results go out at once: the recreate
   * may now answer the next one, so they need not wait out a grown window.
   */
  recreateIfMissing(
    sessionId: string,
    resolve: () => CloudSyncCreateOperation,
    isHosted?: () => boolean
  ): void {
    const session = this.touchSession(sessionId);
    session.recreate = resolve;
    session.isRecreateHosted = isHosted;
    if (session.missingResults > 0 && hasQueuedWork(session)) {
      session.createFailedAtMs = undefined;
      this.markDue(session, CLOUD_SYNC_EXPEDITED_FLUSH_DELAY_MS);
    }
  }

  /**
   * Whether the backend refused the session's content because its
   * organization disables session sync, whatever the local setting says.
   */
  isContentSyncForbidden(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.contentSyncForbidden ?? false;
  }

  /** Forgets the refusal once the organization allows session contents again. */
  allowContentSync(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.contentSyncForbidden = false;
  }

  /** The held create is sent under the consent of the write releasing it. */
  private releaseHeldCreate(
    session: SessionState,
    options: Pick<EnqueueOptions, 'consent' | 'queuedAtMs'>
  ): void {
    const resolve = session.heldCreate;
    if (!resolve) return;
    session.heldCreate = undefined;
    session.isHeldCreateHosted = undefined;
    void this.enqueueCreate(resolve(), options);
  }

  /**
   * Queues a transcript message. A `replay` (a fork copying its source's
   * transcript) is exempt from the queue bound: it is finite, and dropping
   * its oldest messages would silently truncate the copy. A message carrying
   * `consent` is dropped instead of sent once it is revoked. A message over
   * the cloud size limit is queued in the smaller form the limit allows.
   */
  enqueueMessage(
    sessionId: string,
    queuedMessage: CloudSyncV2Message,
    options: EnqueueOptions & { replay?: boolean } = {}
  ): Promise<boolean> {
    const session = this.touchSession(sessionId, options);
    const queuedAtMs = options.queuedAtMs ?? Date.now();
    this.releaseHeldCreate(session, { consent: options.consent, queuedAtMs });
    const { message, bytes } = fitMessageToSyncLimit(
      toCloudSyncMessageWrite(queuedMessage)
    );
    const capExempt = options.replay === true;
    const result = new Promise<boolean>((resolve) => {
      const retained = this.isRetainingWrites(session);
      session.messages.push({
        message,
        bytes,
        seq: this.nextMessageSeq++,
        capExempt,
        consent: options.consent,
        queuedAtMs,
        waiters: retained ? [] : [resolve],
        attempts: 0,
        healed: false,
      });
      if (retained) resolve(false);
    });
    session.messageBytes += bytes;
    // A healthy queue drains in batches, however large a burst; the bound
    // applies only while failures hold the session's writes back.
    if (!capExempt && this.isHeldBackByFailure(session)) {
      this.enforceMessageCap(session);
    }
    this.markDue(session, CLOUD_SYNC_FLUSH_DELAY_MS);
    return result;
  }

  /**
   * Queues a state write, replacing any value still queued for its lane.
   * Resolves true once it (or a value that superseded it) is applied, or at
   * once when the backend already holds it. Resolves false once it is
   * dropped or its request fails, or at once while writes are retained after
   * a failure; a write that failed or was retained stays queued for retry.
   * A write carrying `consent` is dropped instead of sent once it is revoked.
   * A status, title or settings write is made against the session's version
   * as it stands now; a live process sends it unfenced, so it applies as it
   * arrives, and only a hand-off sends the fence. A handed-off write keeps
   * the fence its spool states; one a build before fences spooled states
   * none and applies as it arrives.
   */
  enqueueLane(
    write: CloudSyncLaneOperation,
    options: EnqueueOptions = {}
  ): Promise<boolean> {
    const queuedAtMs = options.queuedAtMs ?? Date.now();
    let operation = withExplicitEffects(write);
    const existing = this.sessions.get(operation.sessionId);
    if (existing && this.isRedundantLaneWrite(existing, operation)) {
      return Promise.resolve(true);
    }
    const session = this.touchSession(operation.sessionId, options);
    if (isFencedLane(operation)) {
      // A handed-off write's fence is the version its process had seen, not
      // one it knew the lane's value at.
      if (options.confirmed) {
        learnLane(session, options.confirmed, undefined, options.unanswered);
      } else if (options.unanswered) {
        session.knownLanes[operation.type].unanswered = options.unanswered;
      }
      if (!options.handedOff) {
        operation = { ...operation, fence: { updatedAtMs: session.version } };
      }
    }
    // Registration, droid status and pull request links are the writes
    // allowed while content sync is off, so none means sync was turned on.
    if (
      operation.type !== CloudSyncBatchOperationType.RegisterMetadata &&
      operation.type !== CloudSyncBatchOperationType.UpdateDroidStatus &&
      operation.type !== CloudSyncBatchOperationType.UpdatePullRequestLinks
    ) {
      this.releaseHeldCreate(session, {
        consent: options.consent,
        queuedAtMs,
      });
    }
    const result = new Promise<boolean>((resolve) => {
      const retained =
        operation.type === CloudSyncBatchOperationType.RegisterMetadata
          ? Date.now() < this.requestRetryAtMs
          : this.isRetainingWrites(session);
      const waiters = retained ? [] : [resolve];
      const queued = session.lanes.get(operation.type);
      if (queued) {
        const merged = mergeQueuedLane(queued, {
          operation,
          consent: options.consent,
        });
        queued.operation = merged.operation;
        queued.consent = merged.consent;
        queued.queuedAtMs = queuedAtMs;
        queued.waiters.push(...waiters);
        queued.attempts = 0;
        queued.healed = false;
      } else {
        session.lanes.set(operation.type, {
          operation,
          consent: options.consent,
          queuedAtMs,
          waiters,
          attempts: 0,
          healed: false,
        });
      }
      if (retained) resolve(false);
    });
    this.markDue(
      session,
      options.expedite
        ? CLOUD_SYNC_EXPEDITED_FLUSH_DELAY_MS
        : CLOUD_SYNC_FLUSH_DELAY_MS
    );
    return result;
  }

  /**
   * Sends everything queued now, ignoring the coalescing delay, retry
   * backoff, and failed-create windows, and waits up to `timeoutMs`. Writes
   * still unacknowledged at the deadline stay queued for the caller to hand
   * off, requeue, or retry.
   */
  async flush(timeoutMs: number = CLOUD_SYNC_FLUSH_TIMEOUT_MS): Promise<void> {
    if (this.pendingOperationCount() === 0) {
      return;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, timeoutMs);
      timeoutId.unref?.();
    });
    await Promise.race([this.drain(Date.now() + timeoutMs), timeoutPromise]);
    clearTimeout(timeoutId);
  }

  /**
   * Resolves once the session has no create queued or in flight: when it
   * lands or is dropped. A failed request that leaves it queued for retry
   * keeps waiting, so a caller never acts on a session not yet created.
   */
  whenCreateSettles(sessionId: string): Promise<void> {
    let create = this.sessions.get(sessionId)?.create;
    for (const operation of this.inFlightOperations) {
      if (
        operation.kind === 'create' &&
        operation.session.sessionId === sessionId
      ) {
        create ??= operation.entry;
      }
    }
    if (!create) return Promise.resolve();
    const pending = create;
    return new Promise((resolve) => {
      pending.waiters.push((applied) => {
        if (applied) {
          resolve();
          return;
        }
        // Waiters settle before a failed create is requeued; look again
        // once the outcome has been applied.
        queueMicrotask(() => resolve(this.whenCreateSettles(sessionId)));
      });
    });
  }

  /** The kind of every write not yet acknowledged, one per write. */
  pendingOperations(): CloudSyncOperation[] {
    return this.pendingWrites().map(({ request }) => request.operation);
  }

  /**
   * Every write the backend has not acknowledged, queued or in flight, in
   * the single-operation route form an exit spool holds: creates, then
   * messages in order, then each session's newest value per state lane.
   * Writes whose consent was revoked are left out.
   */
  snapshot(): CloudSyncRequest[] {
    return this.orderedPendingWrites().map(({ request }) => request);
  }

  /**
   * The snapshot grouped by the organization each write's session is bound
   * to; undefined for sessions whose organization is still being read.
   * Writes of sessions whose organization could not be read are left out,
   * as are writes another process handed off: they stay with the courier
   * replaying them, whose requeue owns their remainder.
   */
  snapshotByOrganization(): Map<string | null | undefined, CloudSyncRequest[]> {
    const groups = new Map<string | null | undefined, CloudSyncRequest[]>();
    for (const {
      request,
      organization,
      handedOff,
    } of this.orderedPendingWrites()) {
      if (handedOff) continue;
      if (organization && organization.id === undefined) continue;
      const organizationId = organization?.id;
      const group = groups.get(organizationId) ?? [];
      group.push(request);
      groups.set(organizationId, group);
    }
    return groups;
  }

  private orderedPendingWrites(): PendingWrite[] {
    const creates = new Map<string, PendingWrite>();
    const messages: (PendingWrite & { seq: number })[] = [];
    const lanes = new Map<string, PendingWrite>();
    for (const write of this.pendingWrites()) {
      const { request, seq } = write;
      if (seq !== undefined) {
        messages.push({ ...write, seq });
      } else if (request.operation === CloudSyncOperation.SessionCreate) {
        creates.set(request.sessionId, write);
      } else {
        // In-flight writes come first, and a queued value already folds
        // them in, so the last one per lane is the newest.
        lanes.set(`${request.sessionId}:${request.operation}`, write);
      }
    }
    messages.sort((a, b) => a.seq - b.seq);
    return [...creates.values(), ...messages, ...lanes.values()];
  }

  /**
   * Sends writes an exiting process handed off and waits up to
   * `timeoutMs`. Returns what is still unacknowledged, each write keeping
   * its original queue time, and how many writes were dropped: unreadable
   * ones, those queued under another account, and those of a session the
   * backend no longer has, which replay never recreates since its user may
   * have deleted it. A write whose account cannot be confirmed is returned
   * unsent. The courier admitted every write under the organization
   * requests go out as now, so sessions first seen here bind to it. What it
   * returns is the caller's to save: none of it stays queued here, where a
   * later flush (the courier's own exit's, say) would send it after the
   * caller saved it.
   */
  async replay(
    requests: readonly CloudSyncRequest[],
    timeoutMs: number
  ): Promise<{ remaining: CloudSyncRequest[]; dropped: number }> {
    let dropped = 0;
    let otherAccount = 0;
    const unconfirmed: CloudSyncRequest[] = [];
    const active = await readIdentity();
    for (const request of requests) {
      const { userId } = request;
      if (userId !== undefined) {
        const match = active
          ? compareRequestIdentity({ ...active, userId }, active)
          : 'unknown';
        if (match === 'unknown') {
          unconfirmed.push(request);
          continue;
        }
        if (match === 'switched') {
          otherAccount += 1;
          continue;
        }
      }
      const operation = parseHandedOffRequest(request);
      const options: EnqueueOptions = {
        queuedAtMs: request.createdAtMs,
        handedOff: true,
        userId,
        ...(active && { organizationId: active.organizationId }),
        confirmed: request.confirmed,
        unanswered: request.unanswered,
      };
      if (!operation) {
        dropped += 1;
        continue;
      }
      switch (operation.type) {
        case CloudSyncBatchOperationType.Create:
          void this.enqueueCreate(operation, options);
          break;
        case CloudSyncBatchOperationType.AppendMessages:
          for (const queued of operation.messages) {
            void this.enqueueMessage(operation.sessionId, queued, {
              ...options,
              replay: true,
            });
          }
          break;
        default:
          void this.enqueueLane(operation, options);
      }
    }
    if (dropped > 0) {
      logWarn('Cloud sync dropped unreadable handed-off writes', {
        count: dropped,
      });
    }
    if (otherAccount > 0) {
      logWarn(
        'Cloud sync dropped handed-off writes queued under another account',
        {
          count: otherAccount,
        }
      );
      dropped += otherAccount;
    }
    this.handedOffDropped = 0;
    await this.flush(timeoutMs);
    dropped += this.handedOffDropped;
    this.handedOffDropped = 0;
    const remaining = [...unconfirmed, ...this.snapshot()];
    for (const [sessionId, session] of this.sessions) {
      if (session.handedOff) this.sessions.delete(sessionId);
    }
    this.scheduleNextFlush();
    return { remaining, dropped };
  }

  /** Unacknowledged writes as spool requests, in flight first. */
  private pendingWrites(): PendingWrite[] {
    const writes: PendingWrite[] = [];
    const add = (
      session: SessionState,
      entry: Pick<QueuedEntry, 'consent' | 'queuedAtMs'>,
      operation: CloudSyncOperation,
      route: BackendRoute,
      body: CloudSyncRequestBody,
      {
        seq,
        confirmed,
        unanswered,
      }: {
        seq?: number;
        confirmed?: KnownLaneValue;
        unanswered?: KnownLaneValue[];
      } = {}
    ) => {
      if (isConsentRevoked(entry)) return;
      writes.push({
        request: {
          operation,
          sessionId: session.sessionId,
          route,
          body: JSON.stringify(body),
          createdAtMs: entry.queuedAtMs,
          ...(session.resolvedOrganization?.userId !== undefined && {
            userId: session.resolvedOrganization.userId,
          }),
          ...(confirmed && { confirmed }),
          ...(unanswered && unanswered.length > 0 && { unanswered }),
        },
        seq,
        organization: session.resolvedOrganization,
        handedOff: session.handedOff,
      });
    };
    const addCreate = (session: SessionState, entry: QueuedCreate) =>
      add(
        session,
        entry,
        CloudSyncOperation.SessionCreate,
        BackendRoute.CreateSession,
        entry.operation.session
      );
    const addMessage = (session: SessionState, entry: QueuedMessage) =>
      add(
        session,
        entry,
        CloudSyncOperation.Message,
        BackendRoute.CreateMessage,
        { message: entry.message },
        { seq: entry.seq }
      );
    const inFlightLanes = new Map<string, QueuedLane>();
    const laneKey = (session: SessionState, { operation }: QueuedLane) =>
      `${session.sessionId}:${operation.type}`;
    // An exiting process never hears the answers to its writes in flight.
    const knownAtExit = new Map<SessionState, SessionState['knownLanes']>();
    for (const operation of this.inFlightOperations) {
      if (operation.kind === 'messages') continue;
      const knownLanes =
        knownAtExit.get(operation.session) ??
        structuredClone(operation.session.knownLanes);
      knownAtExit.set(operation.session, knownLanes);
      noteAnswerLost(knownLanes, operation.entry.operation);
    }
    const addLane = (session: SessionState, entry: QueuedLane) => {
      const inFlight = inFlightLanes.get(laneKey(session, entry));
      // A queued value folds in the one in flight, as a requeue would.
      const { operation, consent } = inFlight
        ? mergeQueuedLane(inFlight, entry)
        : entry;
      // A batch-only write has no single-operation route a spool could hold.
      // The session's next activity refresh registers it again, and its next
      // load or reaction change sends the full reaction list again.
      if (!isRoutedLaneOperation(operation)) {
        return;
      }
      const known = isFencedLane(operation)
        ? (knownAtExit.get(session) ?? session.knownLanes)[operation.type]
        : undefined;
      add(
        session,
        { consent, queuedAtMs: entry.queuedAtMs },
        LANE_OPERATIONS[operation.type],
        LANE_ROUTES[operation.type],
        legacyLanePayload(operation),
        { confirmed: known?.value, unanswered: known?.unanswered }
      );
    };
    for (const operation of this.inFlightOperations) {
      const { session } = operation;
      switch (operation.kind) {
        case 'create':
          addCreate(session, operation.entry);
          break;
        case 'messages':
          for (const entry of operation.entries) addMessage(session, entry);
          break;
        case 'lane':
          inFlightLanes.set(laneKey(session, operation.entry), operation.entry);
          addLane(session, operation.entry);
          break;
        default:
          assertNever(operation);
      }
    }
    for (const session of this.sessions.values()) {
      if (session.create) addCreate(session, session.create);
      for (const entry of session.messages) addMessage(session, entry);
      for (const type of LANE_ORDER) {
        const entry = session.lanes.get(type);
        if (entry) addLane(session, entry);
      }
    }
    return writes;
  }

  private pendingOperationCount(): number {
    let count = this.inFlightOperations.size;
    for (const session of this.sessions.values()) {
      count += queuedOperationCount(session);
    }
    return count;
  }

  private touchSession(
    sessionId: string,
    options: EnqueueOptions = {}
  ): SessionState {
    const session =
      this.sessions.get(sessionId) ?? createSessionState(sessionId, options);
    if (options.handedOff) session.handedOff = true;
    this.sessions.delete(sessionId);
    // Evict before re-inserting so the session being written is never the
    // idle one chosen.
    this.evictIdleSessions(CLOUD_SYNC_TRACKED_SESSIONS_MAX - 1);
    this.sessions.set(sessionId, session);
    return session;
  }

  /**
   * Drops the least recently written sessions with nothing queued or in
   * flight. A session holding a create resolver is kept while its host
   * lives: nothing else could rebuild it, and a landed message clears the
   * recreate one. The held create or recreate of a session no service here
   * hosts any longer is not kept past the bound: a host that loads the
   * session again registers a recreate of its own.
   */
  private evictIdleSessions(
    limit: number = CLOUD_SYNC_TRACKED_SESSIONS_MAX
  ): void {
    if (this.sessions.size <= limit) return;
    const inFlightSessions = this.inFlightSessions();
    for (const [sessionId, session] of this.sessions) {
      if (this.sessions.size <= limit) return;
      if (
        !hasQueuedWork(session) &&
        !inFlightSessions.has(session) &&
        (!session.heldCreate || session.isHeldCreateHosted?.() === false) &&
        (!session.recreate || session.isRecreateHosted?.() === false)
      ) {
        // Expected at the bound. A late write for the session can no longer
        // recreate it; one arriving before a reload is retained with backoff.
        if (session.heldCreate) {
          logInfo('Cloud sync dropped the held create of an unhosted session', {
            sessionId,
          });
        }
        if (session.recreate) {
          logInfo('Cloud sync dropped the recreate of an unhosted session', {
            sessionId,
          });
        }
        this.sessions.delete(sessionId);
      }
    }
  }

  private isRedundantLaneWrite(
    session: SessionState,
    operation: CloudSyncLaneOperation
  ): boolean {
    // A queued or in-flight value can still overwrite the synced one, so
    // matching it is only redundant when nothing is pending for the lane.
    if (
      session.lanes.has(operation.type) ||
      this.isLaneInFlight(session, operation.type)
    ) {
      return false;
    }
    return this.isAlreadySynced(session, operation);
  }

  private isLaneInFlight(
    session: SessionState,
    type: CloudSyncLaneType
  ): boolean {
    for (const operation of this.inFlightOperations) {
      if (
        operation.kind === 'lane' &&
        operation.session === session &&
        operation.entry.operation.type === type
      ) {
        return true;
      }
    }
    return false;
  }

  private inFlightSessions(): Set<SessionState> {
    return new Set(
      [...this.inFlightOperations].map((operation) => operation.session)
    );
  }

  /** Whether the backend already holds exactly this state write. */
  private isAlreadySynced(
    session: SessionState,
    operation: CloudSyncLaneOperation
  ): boolean {
    switch (operation.type) {
      case CloudSyncBatchOperationType.UpdateTitle:
      case CloudSyncBatchOperationType.UpdateSettings: {
        // Manual renames always go out: the backend must learn the sticky
        // flag even for a title it already has.
        if (
          operation.type === CloudSyncBatchOperationType.UpdateTitle &&
          operation.isManuallySet === true
        ) {
          return false;
        }
        const known = settledLaneValue(session.knownLanes[operation.type]);
        return known !== undefined && holdsLaneWrite(known, operation);
      }
      case CloudSyncBatchOperationType.UpdateArtifacts:
        return session.lastSyncedArtifacts === JSON.stringify(operation);
      case CloudSyncBatchOperationType.UpdateMessageReactions:
        return session.lastSyncedMessageReactions === JSON.stringify(operation);
      case CloudSyncBatchOperationType.UpdatePullRequestLinks:
        return session.lastSyncedPullRequestLinks === JSON.stringify(operation);
      case CloudSyncBatchOperationType.UpdateMissionMetadata:
        // Backfills are never cached: they must not suppress a live update.
        return (
          !isMissionBackfill(operation) &&
          session.lastSyncedMissionMetadata === JSON.stringify(operation)
        );
      default:
        return false;
    }
  }

  /**
   * Records a state write that landed. Its lane holds what it left there at
   * the version the answer reported, whatever else moved the session before
   * it.
   */
  private recordSynced(
    session: SessionState,
    operation: CloudSyncLaneOperation,
    updatedAtMs: number | undefined
  ): void {
    if (isFencedLane(operation)) learnWrite(session, operation, updatedAtMs);
    switch (operation.type) {
      case CloudSyncBatchOperationType.UpdateArtifacts:
        session.lastSyncedArtifacts = JSON.stringify(operation);
        break;
      case CloudSyncBatchOperationType.UpdateMessageReactions:
        session.lastSyncedMessageReactions = JSON.stringify(operation);
        break;
      case CloudSyncBatchOperationType.UpdatePullRequestLinks:
        session.lastSyncedPullRequestLinks = JSON.stringify(operation);
        break;
      case CloudSyncBatchOperationType.UpdateMissionMetadata:
        if (!isMissionBackfill(operation)) {
          session.lastSyncedMissionMetadata = JSON.stringify(operation);
        }
        break;
      default:
        break;
    }
  }

  private isInsideFailedCreateWindow(
    session: SessionState,
    nowMs: number = Date.now()
  ): boolean {
    return (
      session.createFailedAtMs !== undefined &&
      nowMs - session.createFailedAtMs < failedCreateWindowMs(session)
    );
  }

  /**
   * Whether a new write for the session is queued only for a later retry,
   * its caller learning at once that it did not land: inside the session's
   * failed-create window, or while a failed request backs off. Callers then
   * learn the outcome as fast as a request failing again would tell them.
   */
  private isRetainingWrites(session: SessionState): boolean {
    const nowMs = Date.now();
    return (
      nowMs < this.requestRetryAtMs ||
      this.isInsideFailedCreateWindow(session, nowMs)
    );
  }

  /** Whether a failed request or operation is holding the session's writes back. */
  private isHeldBackByFailure(session: SessionState): boolean {
    return (
      this.requestFailures > 0 ||
      this.isRetainingWrites(session) ||
      (session.notBeforeMs ?? 0) > Date.now()
    );
  }

  /** Earliest time the session's queued work may be sent. */
  private sessionReadyAtMs(session: SessionState): number {
    let readyAt = session.notBeforeMs ?? 0;
    if (this.isInsideFailedCreateWindow(session)) {
      readyAt = Math.max(
        readyAt,
        (session.createFailedAtMs ?? 0) + failedCreateWindowMs(session)
      );
    }
    return readyAt;
  }

  /**
   * Earliest time the session's registration may be sent. It stores a
   * record of its own, so a failed create's window does not hold it back:
   * an exit inside the window could otherwise leave the session unrecorded.
   */
  private registrationReadyAtMs(session: SessionState): number | undefined {
    return session.lanes.has(CloudSyncBatchOperationType.RegisterMetadata)
      ? (session.notBeforeMs ?? 0)
      : undefined;
  }

  private sessionFlushAtMs(session: SessionState): number {
    const readyAt = this.sessionReadyAtMs(session);
    return Math.max(
      session.dueAtMs ?? Date.now(),
      Math.min(readyAt, this.registrationReadyAtMs(session) ?? readyAt),
      this.requestRetryAtMs
    );
  }

  /**
   * Whether the work that can go out now already fills a batch. Writes a
   * session's window or backoff holds back are in no batch until it ends,
   * so they do not hurry the other sessions' writes.
   */
  private isOverBatchBudget(): boolean {
    const nowMs = Date.now();
    let messages = 0;
    let messageBytes = 0;
    let entries = 0;
    for (const session of this.sessions.values()) {
      if (this.sessionReadyAtMs(session) > nowMs) continue;
      messages += session.messages.length;
      messageBytes += session.messageBytes;
      entries += (session.create ? 1 : 0) + session.lanes.size;
    }
    const messageOperations = Math.ceil(
      messages / CLOUD_SYNC_BATCH_MAX_MESSAGES_PER_OPERATION
    );
    return (
      messageBytes >= CLOUD_SYNC_BATCH_BYTE_BUDGET ||
      messages >= CLOUD_SYNC_BATCH_MAX_MESSAGES ||
      entries + messageOperations >= CLOUD_SYNC_BATCH_MAX_OPERATIONS
    );
  }

  private markDue(session: SessionState, delayMs: number): void {
    const nowMs = Date.now();
    const dueAt = this.isOverBatchBudget() ? nowMs : nowMs + delayMs;
    session.dueAtMs = Math.min(session.dueAtMs ?? Infinity, dueAt);
    this.scheduleFlushAt(this.sessionFlushAtMs(session));
  }

  /** Re-derives the next flush from every session's queued work. */
  private scheduleNextFlush(): void {
    let nextAt: number | undefined;
    for (const session of this.sessions.values()) {
      if (!hasQueuedWork(session)) continue;
      const at = this.sessionFlushAtMs(session);
      nextAt = nextAt === undefined ? at : Math.min(nextAt, at);
    }
    this.clearFlushTimer();
    if (nextAt !== undefined) {
      this.scheduleFlushAt(nextAt);
    }
  }

  private scheduleFlushAt(atMs: number): void {
    // A running batch or final flush reschedules once it settles.
    if (this.inFlight || this.drainPromise) return;
    if (
      this.flushTimer !== undefined &&
      this.flushTimerDueAtMs !== undefined &&
      this.flushTimerDueAtMs <= atMs
    ) {
      return;
    }
    this.clearFlushTimer();
    this.flushTimerDueAtMs = atMs;
    // The timer belongs to the process, not to whichever agent queued the
    // write, so it must not be cancelled with that agent's scope.
    this.flushTimer = runOutsideAgentRuntimeScope(() =>
      setTimeout(
        () => {
          this.flushTimer = undefined;
          this.flushTimerDueAtMs = undefined;
          void this.runCycle(false);
        },
        Math.max(0, atMs - Date.now())
      )
    );
    this.flushTimer.unref?.();
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = undefined;
    this.flushTimerDueAtMs = undefined;
  }

  /**
   * Sends final-flush passes until the queue empties, a pass settles
   * nothing, or `deadlineMs` passes.
   */
  private drain(deadlineMs: number): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.clearFlushTimer();
    // With no time left the body finishes synchronously, so its cleanup runs
    // before the promise exists and must not be undone by storing it.
    let finished = false;
    const drain = (async () => {
      try {
        while (Date.now() < deadlineMs) {
          if (this.inFlight) {
            await this.inFlight;
          }
          if (this.pendingOperationCount() === 0) break;
          this.cycleMadeProgress = false;
          await this.runCycle(true);
          // Nothing landed, was dropped or was resent: another pass would
          // only repeat the same failing request.
          if (!this.cycleMadeProgress) break;
        }
        this.reportDroppedMessages();
      } finally {
        finished = true;
        this.drainPromise = undefined;
        this.scheduleNextFlush();
      }
    })();
    if (!finished) this.drainPromise = drain;
    return drain;
  }

  private runCycle(final: boolean): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const batches = final
      ? this.takeFinalFlushBatches()
      : [this.takeBatch(false)].filter((operations) => operations.length > 0);
    if (batches.length === 0) {
      this.scheduleNextFlush();
      return Promise.resolve();
    }
    const cycle = Promise.all(
      batches.map((operations) =>
        this.sendOperations(operations).catch((error: unknown) => {
          logException(error, 'Cloud sync batch cycle failed', {
            count: operations.length,
          });
          for (const operation of operations) {
            for (const entry of operationEntries(operation)) {
              settle(entry, false);
            }
          }
        })
      )
    )
      .then(() => undefined)
      .finally(() => {
        this.inFlight = undefined;
        this.inFlightOperations.clear();
        this.evictIdleSessions();
        this.scheduleNextFlush();
      });
    this.inFlight = cycle;
    return cycle;
  }

  /**
   * Shutdown sends smaller batches, several at once, so more of the queue
   * lands before the deadline than one large request could. A session is in
   * at most one of them, keeping its writes in order.
   */
  private takeFinalFlushBatches(): InFlightOperation[][] {
    const batches: InFlightOperation[][] = [];
    const claimedSessions = new Set<SessionState>();
    while (batches.length < CLOUD_SYNC_FINAL_FLUSH_CONCURRENCY) {
      const operations = this.takeBatch(true, claimedSessions);
      if (operations.length === 0) break;
      for (const operation of operations) {
        claimedSessions.add(operation.session);
      }
      batches.push(operations);
    }
    return batches;
  }

  /**
   * Moves the next batch out of the queues: per session, create, then
   * messages in order, then state lanes, within the operation and byte
   * budgets. A final flush also takes sessions held by backoff or a
   * failed-create window, and fills smaller batches.
   */
  private takeBatch(
    final: boolean,
    claimedSessions: ReadonlySet<SessionState> = new Set()
  ): InFlightOperation[] {
    const nowMs = Date.now();
    if (!final && nowMs < this.requestRetryAtMs) return [];
    const batch: BatchBuilder = {
      operations: [],
      messages: 0,
      bytes: 0,
      budget: shrinkBudget(
        final ? FINAL_FLUSH_BATCH_BUDGET : BATCH_BUDGET,
        this.batchShrinkSteps
      ),
      full: false,
    };
    const sessions = [...this.sessions.values()].filter(
      (session) =>
        hasQueuedWork(session) &&
        !claimedSessions.has(session) &&
        (final ||
          this.sessionReadyAtMs(session) <= nowMs ||
          (this.registrationReadyAtMs(session) ?? Infinity) <= nowMs)
    );

    for (const session of sessions) {
      if (final || this.sessionReadyAtMs(session) <= nowMs) {
        this.takeCreate(session, batch);
        if (!batch.full) this.takeMessages(session, batch);
        if (!batch.full) this.takeLanes(session, batch);
      } else {
        this.takeLanes(session, batch, [
          CloudSyncBatchOperationType.RegisterMetadata,
        ]);
      }
      if (batch.full) break;
    }

    for (const session of sessions) {
      if (!hasQueuedWork(session)) {
        session.dueAtMs = undefined;
      }
    }
    return batch.operations;
  }

  private fitsBatch(batch: BatchBuilder, bytes: number): boolean {
    return (
      batch.operations.length < batch.budget.maxOperations &&
      (batch.operations.length === 0 ||
        batch.bytes + bytes <= batch.budget.byteBudget)
    );
  }

  private addToBatch(
    batch: BatchBuilder,
    operation: InFlightOperation,
    bytes: number
  ): void {
    this.inFlightOperations.add(operation);
    batch.bytes += bytes;
    batch.operations.push(operation);
  }

  private takeCreate(session: SessionState, batch: BatchBuilder): void {
    const create = session.create;
    if (!create) return;
    if (isConsentRevoked(create)) {
      session.create = undefined;
      settle(create, false);
      return;
    }
    const body: CloudSyncBatchOperation = {
      ...create.operation,
      opId: String(batch.operations.length),
    };
    const bytes = byteLength(JSON.stringify(body));
    if (!this.fitsBatch(batch, bytes)) {
      batch.full = true;
      return;
    }
    session.create = undefined;
    this.addToBatch(
      batch,
      { kind: 'create', session, entry: create, body },
      bytes
    );
  }

  private takeMessages(session: SessionState, batch: BatchBuilder): void {
    this.dropRevokedMessages(session);
    while (session.messages.length > 0) {
      if (batch.operations.length >= batch.budget.maxOperations) {
        batch.full = true;
        return;
      }
      const entries: QueuedMessage[] = [];
      let bytes = MESSAGE_OPERATION_OVERHEAD_BYTES;
      let limit = Math.min(
        CLOUD_SYNC_BATCH_MAX_MESSAGES_PER_OPERATION,
        batch.budget.maxMessages - batch.messages
      );
      for (const entry of session.messages) {
        limit = Math.min(limit, entry.operationLimit ?? limit);
        if (entries.length >= limit) {
          break;
        }
        const isFirstInBatch =
          batch.operations.length === 0 && entries.length === 0;
        if (
          !isFirstInBatch &&
          batch.bytes + bytes + entry.bytes + 1 > batch.budget.byteBudget
        ) {
          break;
        }
        entries.push(entry);
        bytes += entry.bytes + 1;
      }
      if (entries.length === 0) {
        batch.full = true;
        return;
      }
      session.messages.splice(0, entries.length);
      session.messageBytes -= entries.reduce(
        (total, entry) => total + entry.bytes,
        0
      );
      batch.messages += entries.length;
      this.addToBatch(
        batch,
        {
          kind: 'messages',
          session,
          entries,
          body: {
            opId: String(batch.operations.length),
            sessionId: session.sessionId,
            type: CloudSyncBatchOperationType.AppendMessages,
            messages: entries.map((entry) => entry.message),
          },
        },
        bytes
      );
    }
  }

  private dropRevokedMessages(session: SessionState): void {
    if (!session.messages.some(isConsentRevoked)) return;
    session.messages = session.messages.filter((entry) => {
      if (!isConsentRevoked(entry)) return true;
      session.messageBytes -= entry.bytes;
      settle(entry, false);
      return false;
    });
  }

  private takeLanes(
    session: SessionState,
    batch: BatchBuilder,
    types: readonly CloudSyncLaneType[] = LANE_ORDER
  ): void {
    for (const type of types) {
      const entry = session.lanes.get(type);
      if (!entry || entry.refusal === CloudSyncRefusal.HandedOn) continue;
      if (isConsentRevoked(entry)) {
        session.lanes.delete(type);
        settle(entry, false);
        continue;
      }
      if (this.isAlreadySynced(session, entry.operation)) {
        session.lanes.delete(type);
        settle(entry, true);
        continue;
      }
      const operation: InFlightOperation = {
        kind: 'lane',
        session,
        entry,
        opId: String(batch.operations.length),
      };
      const bytes = byteLength(JSON.stringify(batchOperationOf(operation)));
      if (!this.fitsBatch(batch, bytes)) {
        batch.full = true;
        return;
      }
      session.lanes.delete(type);
      this.addToBatch(batch, operation, bytes);
      // A reaction write whose answer is lost may still land, so the list
      // confirmed before it no longer says what the cloud holds; its success
      // records it again.
      if (type === CloudSyncBatchOperationType.UpdateMessageReactions) {
        session.lastSyncedMessageReactions = undefined;
      }
    }
  }

  private isBatchTransportEnabled(): boolean {
    return (
      !getFlag(FactoryFeatureFlags.CloudSyncBatchTransportDisabled) &&
      Date.now() >= this.batchUnavailableUntilMs
    );
  }

  private isOperationTypeUnsupported(type: CloudSyncBatchOperationType) {
    const until = this.unsupportedTypesUntilMs.get(type);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.unsupportedTypesUntilMs.delete(type);
    return false;
  }

  private async sendOperations(operations: InFlightOperation[]): Promise<void> {
    const outcomes = new Map<InFlightOperation, OperationOutcome>();
    // Signed out, every write could only be refused. A credential that is
    // present but unreadable right now is not absent and still retries.
    if (
      (await getFactoryApiConfig().getCredentialAvailability?.()) ===
      CredentialAvailability.Absent
    ) {
      this.setOutcomes(operations, outcomes, { kind: 'unauthorized' });
      return;
    }
    if (this.isBatchTransportEnabled()) {
      await this.sendBatch(
        operations.filter(
          (operation) =>
            !this.isOperationTypeUnsupported(batchOperationOf(operation).type)
        ),
        outcomes
      );
    }

    const legacyOperations = operations.filter(
      (operation) => !outcomes.has(operation)
    );
    if (legacyOperations.length === 0) return;
    const requestFailed = [...outcomes.values()].some(
      (outcome) => outcome.kind === 'requeue'
    );
    if (requestFailed) {
      this.setOutcomes(legacyOperations, outcomes, { kind: 'requeue' });
    } else {
      await this.sendLegacy(legacyOperations, outcomes);
    }
  }

  /**
   * Drops the writes of sessions bound to another identity (organization or
   * account) than the one requests now go out as, so a write queued before
   * the user switched is never sent, retried, or recreated as the new one;
   * keeps bound writes for a backed-off retry while the active identity
   * cannot be read; and returns the operations still to send with the
   * identity they go out as. Checked right before each request, since a
   * split resend can go out long after the batch was taken; the request
   * itself rechecks once its credentials resolve.
   */
  private async withoutOtherIdentityWrites(
    operations: InFlightOperation[],
    outcomes: Map<InFlightOperation, OperationOutcome>
  ): Promise<{
    operations: InFlightOperation[];
    identity: RequestIdentity | undefined;
  }> {
    const [identity, sessionIdentities] = await Promise.all([
      readIdentity(),
      Promise.all(operations.map(({ session }) => session.identity)),
    ]);
    let requeued = false;
    const admitted = operations.filter((operation, index) => {
      const refusal = identityRefusal(sessionIdentities[index], identity);
      if (!refusal) return true;
      this.recordOutcome(operation, outcomes, refusal);
      requeued ||= refusal.kind === 'requeue';
      return false;
    });
    if (requeued) this.backOffRequests();
    return { operations: admitted, identity };
  }

  /**
   * Sends operations through the batch route and records an outcome for
   * each. Operations left without one go out over the single-operation
   * routes because the batch route is missing.
   */
  private async sendBatch(
    taken: InFlightOperation[],
    outcomes: Map<InFlightOperation, OperationOutcome>
  ): Promise<void> {
    if (taken.length === 0 || Date.now() < this.batchUnavailableUntilMs) {
      return;
    }
    // A split resend can go out long after the batch was taken.
    const { operations: admitted, identity } =
      await this.withoutOtherIdentityWrites(
        this.withoutRevokedWrites(taken, outcomes),
        outcomes
      );
    // Consent can be revoked while the identity read waits on whoami.
    const operations = this.withoutRevokedWrites(admitted, outcomes);
    if (operations.length === 0) return;
    let response: Response;
    const startedAtMs = Date.now();
    try {
      response = await this.client.request({
        route: BackendRoute.CloudSyncBatch,
        init: {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            operations: operations.map(batchOperationOf),
          }),
          signal: AbortSignal.timeout(CLOUD_SYNC_REQUEST_TIMEOUT_MS),
        },
        identity,
      });
    } catch (error) {
      await this.handleBatchRequestFailure(operations, outcomes, error);
      return;
    }

    this.noteRequestSucceeded();
    // Regrow only on a clear margin, so a server that needs most of the
    // timeout for a full batch keeps getting the size it can apply.
    if (
      this.batchShrinkSteps > 0 &&
      Date.now() - startedAtMs < CLOUD_SYNC_REQUEST_TIMEOUT_MS / 4
    ) {
      this.batchShrinkSteps -= 1;
    }
    const results = await this.readBatchResults(response);
    const sourceFreeRetries: InFlightOperation[] = [];
    for (const operation of operations) {
      // The response schema skips unreadable results, so a response can
      // hold fewer results than operations. A missing result is an error to
      // retry, never a write that landed.
      const result = results.get(batchOperationOf(operation).opId);
      if (result?.status === CloudSyncBatchOperationStatus.Unsupported) {
        const { type } = batchOperationOf(operation);
        this.unsupportedTypesUntilMs.set(
          type,
          Date.now() + CLOUD_SYNC_BATCH_UNSUPPORTED_TTL_MS
        );
        logWarnOnce(
          `cloud-sync-batch-unsupported-${type}`,
          'Cloud sync batch does not support an operation type; using its single-operation route',
          { type }
        );
        // Left unanswered, it goes out over its own route.
        continue;
      }
      if (
        operation.kind === 'lane' &&
        operation.entry.operation.type ===
          CloudSyncBatchOperationType.RegisterMetadata &&
        result?.status === CloudSyncBatchOperationStatus.Invalid &&
        result.httpStatus === HttpStatusCode.BadRequest &&
        result.errorCode === CloudSyncBatchErrorCode.InvalidOperation &&
        operation.entry.operation.metadata.sessionSource &&
        ('delegationSessionId' in
          operation.entry.operation.metadata.sessionSource ||
          'automationId' in operation.entry.operation.metadata.sessionSource) &&
        CloudSyncBatchOperationSchema.safeParse(batchOperationOf(operation))
          .success
      ) {
        // Older Prem rejects delegated and automation source variants before
        // applying the operation. Preserve the baseline registration, never
        // strip fields for a policy refusal or an already locally-invalid
        // operation.
        const metadata = { ...operation.entry.operation.metadata };
        delete metadata.sessionSource;
        operation.entry.operation = {
          ...operation.entry.operation,
          metadata,
        };
        sourceFreeRetries.push(operation);
        continue;
      }
      // Pull request links found no record because their registration was
      // just refused for its source. LANE_ORDER put that registration ahead
      // of them, so they follow it into the retry.
      if (
        operation.kind === 'lane' &&
        operation.entry.operation.type ===
          CloudSyncBatchOperationType.UpdatePullRequestLinks &&
        result?.status === CloudSyncBatchOperationStatus.NotFound &&
        sourceFreeRetries.some((retry) => retry.session === operation.session)
      ) {
        sourceFreeRetries.push(operation);
        continue;
      }
      this.recordOutcome(operation, outcomes, {
        kind: 'result',
        status: result?.status ?? CloudSyncBatchOperationStatus.Error,
        statusCode: result?.httpStatus,
        errorCode: result?.errorCode,
        previousUpdatedAtMs: result?.previousUpdatedAtMs,
        updatedAtMs: result?.updatedAtMs,
        superseded: result?.superseded,
      });
    }
    // Removing the source bounds this downgrade to once per registration.
    // The normal send path rechecks account, organization, and consent.
    if (sourceFreeRetries.length > 0) {
      await this.sendBatch(sourceFreeRetries, outcomes);
    }
  }

  /**
   * Settles the writes whose consent was revoked since they were taken and
   * returns the operations still to send, narrowing an append to the
   * messages that keep their consent.
   */
  private withoutRevokedWrites(
    operations: InFlightOperation[],
    outcomes: Map<InFlightOperation, OperationOutcome>
  ): InFlightOperation[] {
    return operations.filter((operation) => {
      if (operation.kind !== 'messages') {
        if (!isConsentRevoked(operation.entry)) return true;
        this.recordOutcome(operation, outcomes, REVOKED_OUTCOME);
        return false;
      }
      if (!operation.entries.some(isConsentRevoked)) return true;
      const kept = operation.entries.filter(
        (entry) => !isConsentRevoked(entry)
      );
      if (kept.length === 0) {
        this.recordOutcome(operation, outcomes, REVOKED_OUTCOME);
        return false;
      }
      for (const entry of operation.entries) {
        if (isConsentRevoked(entry)) settle(entry, false);
      }
      operation.entries = kept;
      operation.body = {
        opId: operation.body.opId,
        sessionId: operation.session.sessionId,
        type: CloudSyncBatchOperationType.AppendMessages,
        messages: kept.map((entry) => entry.message),
      };
      return true;
    });
  }

  private async handleBatchRequestFailure(
    operations: InFlightOperation[],
    outcomes: Map<InFlightOperation, OperationOutcome>,
    error: unknown
  ): Promise<void> {
    if (error instanceof OrganizationSwitchedError) {
      this.setOutcomes(operations, outcomes, REVOKED_OUTCOME);
      return;
    }
    const statusCode = getStatusCode(error);
    switch (statusCode) {
      case HttpStatusCode.NotFound:
      case HttpStatusCode.MethodNotAllowed:
        // An older backend or Prem: leave every operation without an
        // outcome so this cycle falls back to the single-operation routes.
        this.batchUnavailableUntilMs =
          Date.now() + CLOUD_SYNC_BATCH_UNSUPPORTED_TTL_MS;
        logWarn('Cloud sync batch route unavailable; using per-route sync', {
          statusCode,
        });
        return;
      case HttpStatusCode.ContentTooLarge:
        if (operations.length > 1) {
          const middle = Math.ceil(operations.length / 2);
          await this.sendBatch(operations.slice(0, middle), outcomes);
          await this.sendBatch(operations.slice(middle), outcomes);
          return;
        }
        this.setOutcomes(operations, outcomes, {
          kind: 'result',
          status: CloudSyncBatchOperationStatus.TooLarge,
          statusCode,
        });
        return;
      case HttpStatusCode.Unauthorized:
      case HttpStatusCode.Forbidden:
        // A batch carries writes from every session, so one rejected
        // credential (e.g. mid-refresh) gets one backed-off retry before
        // they all drop. Only a request that succeeds re-arms the retry.
        if (!this.unauthorizedRetryUsed) {
          this.unauthorizedRetryUsed = true;
          const attempt = this.backOffRequests();
          logWarn('Cloud sync batch request was not authorized; retrying', {
            statusCode,
            count: operations.length,
            attempt,
          });
          this.setOutcomes(operations, outcomes, { kind: 'requeue' });
          return;
        }
        logWarnOnce(
          'cloud-sync-batch-unauthorized',
          'Cloud sync batch request was not authorized',
          { statusCode, count: operations.length }
        );
        this.setOutcomes(operations, outcomes, { kind: 'unauthorized' });
        return;
      case HttpStatusCode.BadRequest:
      case HttpStatusCode.InvalidData:
        this.setOutcomes(operations, outcomes, {
          kind: 'result',
          status: CloudSyncBatchOperationStatus.Invalid,
          statusCode,
        });
        return;
      default: {
        // Network failure, timeout, 408, 429, or 5xx: keep everything and
        // retry the whole request after a jittered backoff.
        const timedOut = isRequestTimeout(error);
        // The server may still be applying a batch the client gave up on:
        // resending the same size would time out again, so later batches
        // carry half as much.
        if (timedOut) {
          this.batchShrinkSteps = Math.min(
            this.batchShrinkSteps + 1,
            CLOUD_SYNC_BATCH_MAX_SHRINK_STEPS
          );
        }
        const attempt = this.backOffRequests();
        logWarn('Cloud sync batch request failed; retrying', {
          statusCode,
          count: operations.length,
          attempt,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        this.setOutcomes(operations, outcomes, {
          kind: 'requeue',
          lost: mayFollowCommit(statusCode),
        });
      }
    }
  }

  /**
   * Delays every send after a whole request failed transiently, by a
   * jittered backoff that grows with consecutive failures. Returns the
   * failure count.
   */
  private backOffRequests(): number {
    this.requestFailures += 1;
    const ceiling = Math.min(
      CLOUD_SYNC_REQUEST_RETRY_MAX_DELAY_MS,
      CLOUD_SYNC_REQUEST_RETRY_MIN_DELAY_MS * 2 ** (this.requestFailures - 1)
    );
    const delayMs = Math.max(
      CLOUD_SYNC_REQUEST_RETRY_MIN_DELAY_MS,
      ceiling / 2 + Math.random() * (ceiling / 2)
    );
    this.requestRetryAtMs = Date.now() + delayMs;
    return this.requestFailures;
  }

  private noteRequestSucceeded(): void {
    this.requestFailures = 0;
    this.requestRetryAtMs = 0;
    this.unauthorizedRetryUsed = false;
  }

  private setOutcomes(
    operations: InFlightOperation[],
    outcomes: Map<InFlightOperation, OperationOutcome>,
    outcome: OperationOutcome
  ): void {
    for (const operation of operations) {
      this.recordOutcome(operation, outcomes, outcome);
    }
  }

  private async readBatchResults(
    response: Response
  ): Promise<Map<string, CloudSyncBatchOperationResult>> {
    const results = new Map<string, CloudSyncBatchOperationResult>();
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    const parsed = CloudSyncBatchResponseSchema.safeParse(body);
    if (!parsed.success) {
      logWarnOnce(
        'cloud-sync-batch-malformed-response',
        'Cloud sync batch response was malformed'
      );
      return results;
    }
    for (const result of parsed.data.results) {
      results.set(result.opId, result);
    }
    return results;
  }

  /**
   * Sends operations over the single-operation routes: sessions run with
   * bounded concurrency, each session's operations in order, so a create
   * still lands before the writes queued behind it.
   */
  private async sendLegacy(
    operations: InFlightOperation[],
    outcomes: Map<InFlightOperation, OperationOutcome>
  ): Promise<void> {
    const bySession = new Map<SessionState, InFlightOperation[]>();
    for (const operation of operations) {
      const sessionOperations = bySession.get(operation.session) ?? [];
      sessionOperations.push(operation);
      bySession.set(operation.session, sessionOperations);
    }
    let failedStatusCode: number | undefined;
    let attempt: number | undefined;
    let requestSucceeded = false;
    await promisePool(
      [...bySession.values()].map((sessionOperations) => async () => {
        let sessionRequeued = false;
        for (const operation of sessionOperations) {
          // The session's later writes wait behind a requeued one, so they
          // still land in order once requests go through again.
          const outcome: OperationOutcome = sessionRequeued
            ? { kind: 'requeue' }
            : await this.sendLegacyOperation(operation);
          const requests =
            outcome.kind === 'messages'
              ? [...outcome.outcomes.values()]
              : [outcome];
          for (const request of requests) {
            if (request.kind === 'requeue') {
              sessionRequeued = true;
              // Backing off before the write is requeued holds its
              // session's messages to the outage bound.
              if (attempt === undefined) {
                failedStatusCode = request.statusCode;
                attempt = this.backOffRequests();
              }
            } else if (request.kind !== 'revoked') {
              requestSucceeded = true;
            }
          }
          this.recordOutcome(operation, outcomes, outcome);
        }
      }),
      CLOUD_SYNC_LEGACY_REQUEST_CONCURRENCY
    );
    if (attempt !== undefined) {
      logWarn('Cloud sync per-route request failed; retrying', {
        statusCode: failedStatusCode,
        count: operations.length,
        attempt,
      });
    } else if (requestSucceeded) {
      this.noteRequestSucceeded();
    }
  }

  /**
   * Per-route requests wait behind earlier ones, possibly long after the
   * batch was taken, so each write rechecks its consent and identity as it
   * is sent.
   */
  private async sendLegacyOperation(
    operation: InFlightOperation
  ): Promise<OperationOutcome> {
    const { session } = operation;
    switch (operation.kind) {
      case 'create': {
        const outcome = await this.sendLegacyRequest(
          BackendRoute.CreateSession,
          session,
          operation.entry,
          operation.entry.operation.session
        );
        // The session already exists: an earlier attempt whose response was
        // lost committed it, or another writer created it. Prem answers 204
        // and Backend 409, and neither wrote the create's title.
        return outcome.kind === 'result' &&
          (outcome.status === CloudSyncBatchOperationStatus.Conflict ||
            outcome.statusCode === HttpStatusCode.NoContent)
          ? { ...outcome, status: CloudSyncBatchOperationStatus.AlreadyApplied }
          : outcome;
      }
      case 'messages': {
        const { results } = await promisePool(
          operation.entries.map(
            (entry) => () =>
              this.sendLegacyRequest(
                BackendRoute.CreateMessage,
                session,
                entry,
                {
                  message: entry.message,
                }
              )
          ),
          CLOUD_SYNC_LEGACY_REQUEST_CONCURRENCY
        );
        return {
          kind: 'messages',
          outcomes: new Map(
            operation.entries.map((entry, index) => [
              entry,
              results[index] ?? ERROR_OUTCOME,
            ])
          ),
        };
      }
      case 'lane': {
        const laneOperation = sentLaneOperation(
          session,
          operation.entry.operation
        );
        if (!isRoutedLaneOperation(laneOperation)) {
          return {
            kind: 'result',
            status: CloudSyncBatchOperationStatus.Unsupported,
          };
        }
        return this.sendLegacyRequest(
          LANE_ROUTES[laneOperation.type],
          session,
          operation.entry,
          legacyLanePayload(laneOperation)
        );
      }
      default:
        return assertNever(operation);
    }
  }

  private async sendLegacyRequest(
    route: BackendRoute,
    session: SessionState,
    entry: { consent?: CloudSyncConsent },
    body: CloudSyncRequestBody
  ): Promise<RequestOutcome> {
    if (isConsentRevoked(entry)) return REVOKED_OUTCOME;
    const [identity, sessionIdentity] = await Promise.all([
      readIdentity(),
      session.identity,
    ]);
    // Consent can be revoked while the identity read waits on whoami.
    if (isConsentRevoked(entry)) return REVOKED_OUTCOME;
    const refusal = identityRefusal(sessionIdentity, identity);
    if (refusal) return refusal;
    try {
      const response = await this.client.request({
        route,
        params: { sessionId: session.sessionId },
        init: {
          headers: {
            'Content-Type': 'application/json',
            [SESSION_VERSION_RESULT_HEADER]: 'true',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(CLOUD_SYNC_REQUEST_TIMEOUT_MS),
        },
        identity,
      });
      const answer = await readWriteAnswer(response);
      return {
        kind: 'result',
        status: answer.superseded
          ? CloudSyncBatchOperationStatus.Superseded
          : CloudSyncBatchOperationStatus.Applied,
        statusCode: response.status,
        ...answer,
      };
    } catch (error) {
      if (error instanceof OrganizationSwitchedError) return REVOKED_OUTCOME;
      const statusCode = getStatusCode(error);
      // As on the batch route, a failed request keeps its write queued
      // through the outage instead of spending per-operation attempts.
      if (isTransientRequestFailure(statusCode)) {
        return {
          kind: 'requeue',
          statusCode,
          lost: mayFollowCommit(statusCode),
        };
      }
      return {
        kind: 'result',
        status: statusForHttpStatus(statusCode),
        statusCode,
        errorCode: getLegacyErrorCode(error),
      };
    }
  }

  /**
   * Applies an operation's answer the moment it arrives. A session's later
   * operations go out only after its earlier ones are answered, so each
   * pending write's fence and each lane have followed this answer first.
   */
  private recordOutcome(
    operation: InFlightOperation,
    outcomes: Map<InFlightOperation, OperationOutcome>,
    outcome: OperationOutcome
  ): void {
    outcomes.set(operation, outcome);
    this.followOwnWrites(operation.session, outcome);
    this.inFlightOperations.delete(operation);
    if (outcome.kind === 'messages' && operation.kind === 'messages') {
      this.applyMessageOutcomes(operation, outcome.outcomes);
    } else {
      this.applyOutcome(
        operation,
        outcome.kind === 'messages' ? ERROR_OUTCOME : outcome
      );
    }
  }

  /**
   * Every answer that reports a version raises the session's to it. An own
   * write that reports the version it found the session at and the one it
   * left moved the session with nothing landing in between, so each lane
   * known at the first, and each pending write made against it, holds at the
   * second. Outcomes are followed in the order their operations ran, and the
   * messages the per-route fallback sent at once in the order their versions
   * give, since every landed write moves the version forward. An answer that
   * reports no such step moves no lane or pending write.
   */
  private followOwnWrites(
    session: SessionState,
    outcome: OperationOutcome
  ): void {
    const answers =
      outcome.kind === 'messages' ? [...outcome.outcomes.values()] : [outcome];
    for (const answer of answers) {
      if (answer.kind === 'result' && answer.updatedAtMs !== undefined) {
        session.version = Math.max(session.version, answer.updatedAtMs);
      }
    }
    const steps = answers
      .flatMap((answer) =>
        answer.kind === 'result' &&
        answer.previousUpdatedAtMs !== undefined &&
        answer.updatedAtMs !== undefined
          ? [{ from: answer.previousUpdatedAtMs, to: answer.updatedAtMs }]
          : []
      )
      .sort((a, b) => a.from - b.from);
    if (steps.length === 0) return;
    const pending = [...session.lanes.values()];
    for (const operation of this.inFlightOperations) {
      if (operation.kind === 'lane' && operation.session === session) {
        pending.push(operation.entry);
      }
    }
    for (const { from, to } of steps) {
      for (const known of Object.values(session.knownLanes)) {
        if (known.version === from) known.version = to;
      }
      for (const entry of pending) {
        const write = entry.operation;
        if (isFencedLane(write) && write.fence?.updatedAtMs === from) {
          entry.operation = { ...write, fence: { updatedAtMs: to } };
        }
      }
    }
  }

  /**
   * Applies the outcome of each message the per-route fallback sent on its
   * own. Messages that share an outcome are applied together; a rejected
   * message is applied alone, since its rejection is already its own and
   * must not split its neighbours.
   */
  private applyMessageOutcomes(
    operation: Extract<InFlightOperation, { kind: 'messages' }>,
    outcomes: ReadonlyMap<QueuedMessage, RequestOutcome>
  ): void {
    const groups = new Map<
      string,
      { outcome: RequestOutcome; entries: QueuedMessage[] }
    >();
    operation.entries.forEach((entry, index) => {
      const outcome = outcomes.get(entry) ?? ERROR_OUTCOME;
      let key: string = outcome.kind;
      if (outcome.kind === 'result') {
        key = SPLITTABLE_MESSAGE_STATUSES.has(outcome.status)
          ? `rejected:${index}`
          : `result:${outcome.status}:${outcome.statusCode ?? ''}`;
      }
      const group = groups.get(key);
      if (group) {
        group.entries.push(entry);
      } else {
        groups.set(key, { outcome, entries: [entry] });
      }
    });
    for (const { outcome, entries } of groups.values()) {
      this.applyOutcome({ ...operation, entries }, outcome);
    }
  }

  private applyOutcome(
    operation: InFlightOperation,
    outcome: RequestOutcome
  ): void {
    if (operation.kind !== 'messages' && isAnswerLost(outcome)) {
      noteAnswerLost(operation.session.knownLanes, operation.entry.operation);
    }
    if (outcome.kind === 'requeue') {
      // An outage can outlast anything waiting on the write, so callers
      // learn now that it did not land; the write stays queued for retry.
      for (const entry of operationEntries(operation)) settle(entry, false);
      this.requeue(operation);
      return;
    }
    if (outcome.kind === 'unauthorized' || outcome.kind === 'revoked') {
      this.drop(operation);
      return;
    }

    const { status, statusCode } = outcome;
    if (outcome.errorCode === CloudSyncBatchErrorCode.SessionSyncDisabled) {
      operation.session.contentSyncForbidden = true;
      this.enqueuePullRequestLinksOf(operation);
    }
    if (
      operation.kind === 'messages' &&
      (this.splitRejectedMessages(operation, status) ||
        this.resendWithSenderInText(operation, outcome))
    ) {
      return;
    }

    if (isAppliedStatus(status)) {
      if (
        operation.kind === 'create' &&
        status === CloudSyncBatchOperationStatus.Applied
      ) {
        learnWrite(
          operation.session,
          operation.entry.operation,
          outcome.updatedAtMs
        );
      }
      this.applySuccess(operation, outcome.updatedAtMs);
      return;
    }
    if (operation.kind === 'create') {
      this.handleCreateFailure(operation, outcome);
      return;
    }
    const { session } = operation;
    const type = batchOperationOf(operation).type;
    if (
      type === CloudSyncBatchOperationType.RegisterMetadata &&
      status !== CloudSyncBatchOperationStatus.Error
    ) {
      // Registration creates its own record, so a missing session is not
      // healed by a create; and a backend that cannot store it (an older
      // one, or one without the batch route) is not asked again.
      this.drop(operation);
      logWarnOnce(
        `cloud-sync-register-metadata-${status}`,
        'Failed to register session metadata',
        { type, statusCode, reason: status }
      );
      return;
    }
    if (
      type === CloudSyncBatchOperationType.UpdateMessageReactions &&
      status === CloudSyncBatchOperationStatus.Unsupported
    ) {
      // A backend predating reactions has nowhere to keep them, and its batch
      // answer already warned once for the type; each later reaction change
      // would otherwise warn again.
      this.drop(operation);
      return;
    }
    switch (status) {
      case CloudSyncBatchOperationStatus.NotFound:
        this.handleMissingSession(operation, statusCode, outcome.errorCode);
        return;
      case CloudSyncBatchOperationStatus.Forbidden:
        this.drop(operation);
        if (!session.warnedForbidden) {
          session.warnedForbidden = true;
          logWarn('Cloud sync write was forbidden for session', {
            sessionId: session.sessionId,
            type,
            statusCode,
          });
        }
        return;
      case CloudSyncBatchOperationStatus.Superseded:
        if (operation.kind === 'lane') {
          this.handleSuperseded(operation, outcome);
        } else {
          this.dropFailedWrite(operation, outcome);
        }
        return;
      case CloudSyncBatchOperationStatus.Invalid:
      case CloudSyncBatchOperationStatus.TooLarge:
      case CloudSyncBatchOperationStatus.Conflict:
      case CloudSyncBatchOperationStatus.Unsupported:
        this.dropFailedWrite(operation, outcome);
        return;
      default:
        this.retryOperation(operation, outcome);
    }
  }

  /**
   * A handed-off state write (the only kind fenced) refused because the
   * session had moved past the version it was made against; its lane is
   * known to hold what the refusal found from then on. Its process can no
   * longer correct it, so it is sent again only while the lane holds the
   * value its process knew there (the write it lost to was in another lane)
   * or one of its process's writes whose answer was lost (the write it lost
   * to was its own; the write being answered never counts, since this is its
   * answer), and only as an Idle, since a replayed Running could outlive its
   * process. It never counts a status its process's create may have kept
   * (see laneValueAfter), and one whose lane its process had learned
   * nothing of is dropped. Otherwise another writer set the lane since, and
   * the write settles with that value, as does a value queued behind it,
   * which was made before its process learned it. Either way a lane that
   * already holds all the write sets leaves nothing to send. Lane values
   * leave out a status's attention, which only a non-Idle status could
   * carry, and that is never resent. A refusal reports where the session
   * stands rather than a failure, so it spends none of the write's attempts.
   * A write still its process's is resent once, against the version its
   * refusal reported, and that resend is progress, so a final flush sends it
   * whatever else lands; refused again, it is handed on unsent to the next
   * courier against the version that refusal reported.
   */
  private handleSuperseded(
    operation: Extract<InFlightOperation, { kind: 'lane' }>,
    {
      updatedAtMs,
      superseded,
    }: Pick<CloudSyncLaneWriteResponse, 'updatedAtMs' | 'superseded'>
  ): void {
    const { session, entry } = operation;
    const write = entry.operation;
    if (!isFencedLane(write)) {
      this.cycleMadeProgress = true;
      settle(entry, true);
      return;
    }
    const held =
      superseded?.held?.type === write.type ? superseded.held : undefined;
    const { value: known, unanswered } = session.knownLanes[write.type];
    // Ownership is by value alone, so two peer writes count as the exited
    // process's own and are replaced as an unfenced write would replace
    // them: an identical value committed while one of its writes' answers
    // was lost, and a change to the confirmed value that the peer then
    // restored. Prem keeps one version per session and none per lane, so
    // neither can be told apart from the process's own commit.
    const stillOurs =
      held !== undefined &&
      isAmong(held, known ? [known, ...unanswered] : unanswered);
    const holdsWrite = held !== undefined && holdsLaneWrite(held, write);
    const resend =
      stillOurs &&
      !holdsWrite &&
      updatedAtMs !== undefined &&
      !(
        write.type === CloudSyncBatchOperationType.UpdateDroidStatus &&
        write.droidStatus !== DroidExecutionStatus.Idle
      );
    if (held) learnLane(session, held, updatedAtMs);
    if (resend) {
      entry.refusal =
        entry.refusal === undefined
          ? CloudSyncRefusal.Resent
          : CloudSyncRefusal.HandedOn;
      entry.operation = { ...write, fence: { updatedAtMs } };
      if (entry.refusal === CloudSyncRefusal.Resent) {
        this.cycleMadeProgress = true;
      }
      this.requeue(operation);
    } else {
      this.cycleMadeProgress = true;
      settle(entry, true);
      if (!stillOurs && known === undefined) {
        logWarnOnce(
          `cloud-sync-unobserved-handoff-dropped-${write.type}`,
          'Cloud sync dropped a handed-off state write its process made before learning what its lane held',
          { type: write.type }
        );
      }
    }
    logInfo('[CloudSync] State write superseded', {
      sessionId: session.sessionId,
      type: write.type,
      outcome: resend ? entry.refusal : holdsWrite ? 'held' : 'dropped',
    });
    const queued = session.lanes.get(write.type);
    if (held && !stillOurs && queued && isFencedLane(queued.operation)) {
      session.lanes.delete(write.type);
      settle(queued, true);
    }
  }

  /**
   * A rejected append fails as a whole, though one message may have caused
   * it and the server may already hold the ones before it. Appends are
   * idempotent, so the messages are resent in halves until the rejection is
   * pinned to a single message, and only that one is dropped. Each split
   * halves the operation, which bounds the extra requests.
   */
  private splitRejectedMessages(
    operation: Extract<InFlightOperation, { kind: 'messages' }>,
    status: CloudSyncBatchOperationStatus
  ): boolean {
    if (
      operation.entries.length <= 1 ||
      !SPLITTABLE_MESSAGE_STATUSES.has(status)
    ) {
      return false;
    }
    const operationLimit = Math.ceil(operation.entries.length / 2);
    for (const entry of operation.entries) {
      entry.operationLimit = operationLimit;
    }
    this.cycleMadeProgress = true;
    this.requeue(operation);
    return true;
  }

  /**
   * A customer-hosted Prem upgrades on its own schedule, and one older than
   * the `top-level` sender refuses a message carrying it as invalid. Once a
   * split has isolated such a message, it is sent once more with the sender
   * in its text; that form has no sender, so a second refusal drops it.
   */
  private resendWithSenderInText(
    operation: Extract<InFlightOperation, { kind: 'messages' }>,
    { status, statusCode }: ResultOutcome
  ): boolean {
    const [entry] = operation.entries;
    if (
      operation.entries.length !== 1 ||
      !entry ||
      status !== CloudSyncBatchOperationStatus.Invalid ||
      statusCode !== HttpStatusCode.BadRequest
    ) {
      return false;
    }
    const legacy = withTopLevelSenderInText(entry.message);
    if (!legacy) return false;
    // The header block can make an image-first message larger than before.
    const fitted = fitMessageToSyncLimit(legacy);
    entry.message = fitted.message;
    entry.bytes = fitted.bytes;
    this.cycleMadeProgress = true;
    this.requeue(operation);
    return true;
  }

  /**
   * A refused artifacts snapshot still records its pull request links, which
   * are session metadata the organization keeps while its session sync is off.
   */
  private enqueuePullRequestLinksOf(operation: InFlightOperation): void {
    if (
      operation.kind !== 'lane' ||
      operation.entry.operation.type !==
        CloudSyncBatchOperationType.UpdateArtifacts
    ) {
      return;
    }
    const artifacts = toPullRequestLinkArtifacts(
      operation.entry.operation.artifacts
    );
    if (artifacts.length === 0) return;
    void this.enqueueLane({
      sessionId: operation.session.sessionId,
      type: CloudSyncBatchOperationType.UpdatePullRequestLinks,
      artifacts,
    });
  }

  private applySuccess(
    operation: InFlightOperation,
    updatedAtMs: number | undefined
  ): void {
    const { session } = operation;
    this.cycleMadeProgress = true;
    // A registration stores a record of its own, which proves nothing
    // about the session a failed create left missing.
    if (
      batchOperationOf(operation).type !==
      CloudSyncBatchOperationType.RegisterMetadata
    ) {
      this.noteSessionReachable(session);
    }
    switch (operation.kind) {
      case 'create':
        settle(operation.entry, true);
        return;
      case 'messages':
        // Messages land only on a full session, which is never recreated.
        session.recreate = undefined;
        session.isRecreateHosted = undefined;
        for (const entry of operation.entries) settle(entry, true);
        this.reportDroppedMessages(session);
        return;
      case 'lane':
        this.recordSynced(session, operation.entry.operation, updatedAtMs);
        settle(operation.entry, true);
        return;
      default:
        assertNever(operation);
    }
  }

  /**
   * Any landed write proves the session exists: it is acknowledged, and
   * writes the failed-create window retained go out with the next flush.
   */
  private noteSessionReachable(session: SessionState): void {
    session.acknowledged = true;
    session.missingResults = 0;
    if (session.createFailedAtMs === undefined) return;
    session.createFailedAtMs = undefined;
    if (hasQueuedWork(session)) {
      session.dueAtMs = Math.min(session.dueAtMs ?? Infinity, Date.now());
    }
  }

  private drop(operation: InFlightOperation): void {
    this.cycleMadeProgress = true;
    for (const entry of operationEntries(operation)) settle(entry, false);
  }

  /**
   * Drops a write the backend did not take and reports why. Messages the
   * per-route fallback drops together report their first answer's code.
   */
  private dropFailedWrite(
    operation: InFlightOperation,
    { status, statusCode, errorCode }: ResultOutcome,
    attempt?: number
  ): void {
    this.drop(operation);
    logWarn('Cloud sync write failed', {
      sessionId: operation.session.sessionId,
      type: batchOperationOf(operation).type,
      statusCode,
      reason: status,
      code: errorCode,
      ...(attempt !== undefined ? { attempt } : {}),
      count: operationEntries(operation).length,
    });
  }

  private handleCreateFailure(
    operation: Extract<InFlightOperation, { kind: 'create' }>,
    outcome: ResultOutcome
  ): void {
    const { session, entry } = operation;
    const { sessionId } = session;
    const { status, statusCode } = outcome;
    switch (status) {
      case CloudSyncBatchOperationStatus.Conflict:
        session.acknowledged = true;
        this.dropFailedWrite(operation, outcome);
        return;
      case CloudSyncBatchOperationStatus.Invalid:
      case CloudSyncBatchOperationStatus.TooLarge:
      case CloudSyncBatchOperationStatus.Forbidden:
      case CloudSyncBatchOperationStatus.Unsupported:
        // The backend's verdict on a payload does not change, so the payload
        // its schema refused is not kept for a later write to send again.
        // Only the batch route names that refusal. A create queued since
        // was offered after this one, and its payload stays.
        if (
          status === CloudSyncBatchOperationStatus.Invalid &&
          outcome.errorCode === CloudSyncBatchErrorCode.InvalidOperation &&
          !session.create
        ) {
          session.createOperation = undefined;
        }
        this.dropFailedWrite(operation, outcome);
        this.openFailedCreateWindow(session);
        return;
      default:
        break;
    }

    entry.attempts += 1;
    if (entry.attempts < SESSION_CREATE_MAX_ATTEMPTS) {
      logWarn('Cloud sync session create attempt failed', {
        sessionId,
        attempt: entry.attempts,
        maxAttempts: SESSION_CREATE_MAX_ATTEMPTS,
        statusCode,
      });
      this.requeueCreate(session, entry);
      session.notBeforeMs = Math.max(
        session.notBeforeMs ?? 0,
        Date.now() +
          SESSION_CREATE_RETRY_BASE_DELAY_MS * 2 ** (entry.attempts - 1)
      );
      return;
    }

    logException(
      new MetaError('Cloud sync session create failed', { statusCode }),
      'Failed to persist session to cloud after retries',
      { sessionId, maxAttempts: SESSION_CREATE_MAX_ATTEMPTS }
    );
    this.drop(operation);
    this.openFailedCreateWindow(session);
  }

  /**
   * Retains the session's queued writes for failedCreateWindowMs. Their
   * callers learn now that the write did not land; the writes stay queued
   * and go out when the window ends or the session proves reachable.
   */
  private openFailedCreateWindow(session: SessionState): void {
    session.createFailedAtMs = Date.now();
    const retained: QueuedEntry[] = [
      ...session.messages,
      ...session.lanes.values(),
    ];
    for (const entry of retained) {
      settle(entry, false);
      // A later window expiry may recreate the session again.
      entry.healed = false;
    }
  }

  private handleMissingSession(
    operation: Exclude<InFlightOperation, { kind: 'create' }>,
    statusCode: number | undefined,
    errorCode: string | undefined
  ): void {
    const { session } = operation;
    const type = batchOperationOf(operation).type;
    // A create is still on its ladder: wait behind it.
    if (session.create) {
      this.requeue(operation);
      return;
    }
    if (session.handedOff) {
      this.dropHandedOffSession(operation);
      return;
    }
    // Pull request links only update a record, and a backend predating them
    // answers their route the same way, so they never recreate the session
    // or hold its other writes back. Links sent alongside a registration that
    // has not landed yet wait for it.
    if (type === CloudSyncBatchOperationType.UpdatePullRequestLinks) {
      if (session.lanes.has(CloudSyncBatchOperationType.RegisterMetadata)) {
        this.requeue(operation);
        return;
      }
      logInfo(
        'Cloud sync dropped pull request links for a session missing from the cloud',
        { sessionId: session.sessionId, statusCode, code: errorCode }
      );
      this.drop(operation);
      return;
    }
    // Mission metadata only updates a session record, so a record the cloud
    // does not have (deleted, another account's, registered while sync was
    // off) is nothing to recreate or wait for: a later live update or an
    // eligible backfill carries the latest snapshot anyway. The rejected
    // snapshot is dropped, and the window this result opens holds the next
    // one back, so an actively written mission costs one attempt per window
    // instead of one per coalesced write. It stays ahead of the recreate gate
    // below: mission metadata must never promote a sync-off record into a
    // create. A result that arrives while this round's window is already open
    // (a batch carrying a transcript and a snapshot, messages first) has
    // nothing to grow, or one round would double the backoff twice.
    if (type === CloudSyncBatchOperationType.UpdateMissionMetadata) {
      if (!this.isInsideFailedCreateWindow(session)) {
        session.missingResults += 1;
        this.openFailedCreateWindow(session);
      }
      logInfo(
        'Cloud sync dropped mission metadata for a session missing from the cloud',
        {
          sessionId: session.sessionId,
          statusCode,
          code: errorCode,
          // A window a create failure opened has no missing result behind it,
          // and every attempt this lane logs is at least its first.
          attempt: Math.max(session.missingResults, 1),
        }
      );
      this.drop(operation);
      return;
    }
    if (this.isInsideFailedCreateWindow(session)) {
      this.retain(operation);
      return;
    }
    const entries = operationEntries(operation);
    if (entries.some((entry) => entry.healed)) {
      logWarn('Cloud sync retry after self-heal failed', {
        sessionId: session.sessionId,
        type,
        statusCode,
      });
      this.drop(operation);
      return;
    }
    const foundSyncOffRecord =
      errorCode === CloudSyncBatchErrorCode.MetadataOnlySession;
    // Only a content write that found the sync-off record may recreate a
    // session this process did not create: a session deleted on the web is
    // missing too, and recreating it would bring it back.
    if (
      !session.createOperation &&
      session.recreate &&
      foundSyncOffRecord &&
      type !== CloudSyncBatchOperationType.UpdateDroidStatus
    ) {
      session.createOperation = session.recreate();
      session.createConsent = entries.find((entry) => entry.consent)?.consent;
      session.recreate = undefined;
      session.isRecreateHosted = undefined;
    }
    if (
      !session.createOperation ||
      (session.acknowledged && !foundSyncOffRecord)
    ) {
      // Nothing recreates a session the backend has acknowledged, and one
      // this process never created (e.g. resumed) has nothing to recreate it
      // from: an expected absence (deleted on the web, another account's,
      // never synced), not a failure more attempts repair. The write is
      // retained behind a window that doubles with each result, since only a
      // reload or a landed write can end the episode. Each attempt logs
      // once, so retry traffic stays measurable per session.
      session.missingResults += 1;
      logInfo(
        'Cloud sync is retaining writes for a session missing from the cloud',
        {
          sessionId: session.sessionId,
          type,
          attempt: session.missingResults,
        }
      );
      this.retain(operation);
      this.openFailedCreateWindow(session);
      return;
    }
    logWarn('Cloud sync self-healing missing session', {
      sessionId: session.sessionId,
      type,
    });
    this.cycleMadeProgress = true;
    // The create ladder's own failure window starts over at the base length.
    session.missingResults = 0;
    session.create = {
      operation: session.createOperation,
      consent: session.createConsent,
      queuedAtMs: Date.now(),
      waiters: [],
      attempts: 0,
      healed: false,
    };
    for (const entry of entries) entry.healed = true;
    this.requeue(operation);
  }

  /**
   * A handed-off session the backend no longer has may have been deleted by
   * its user, so it is not recreated: its writes, queued and answered, drop.
   */
  private dropHandedOffSession(
    operation: Exclude<InFlightOperation, { kind: 'create' }>
  ): void {
    const { session } = operation;
    const queued: QueuedEntry[] = [
      ...session.messages,
      ...session.lanes.values(),
    ];
    this.handedOffDropped += operationEntries(operation).length + queued.length;
    this.drop(operation);
    for (const entry of queued) settle(entry, false);
    session.messages = [];
    session.messageBytes = 0;
    session.lanes.clear();
  }

  private retryOperation(
    operation: Exclude<InFlightOperation, { kind: 'create' }>,
    outcome: ResultOutcome
  ): void {
    const { session } = operation;
    for (const entry of operationEntries(operation)) entry.attempts += 1;
    let retried = operation;
    if (operation.kind === 'messages') {
      // A message queued behind a requeued append shares its next request
      // but keeps its own budget, so only the messages that ran out drop.
      const exhausted = operation.entries.filter(isRetryExhausted);
      if (exhausted.length > 0) {
        this.dropFailedWrite(
          { ...operation, entries: exhausted },
          outcome,
          highestAttempt(exhausted)
        );
        const remaining = operation.entries.filter(
          (entry) => !isRetryExhausted(entry)
        );
        if (remaining.length === 0) return;
        retried = { ...operation, entries: remaining };
      }
    }
    const attempt = highestAttempt(operationEntries(retried));
    if (attempt >= CLOUD_SYNC_OPERATION_MAX_ATTEMPTS) {
      this.dropFailedWrite(retried, outcome, attempt);
      return;
    }
    session.notBeforeMs = Math.max(
      session.notBeforeMs ?? 0,
      Date.now() + CLOUD_SYNC_OPERATION_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)
    );
    this.requeue(retried);
  }

  /** Requeues an operation whose callers already learned it did not land. */
  private retain(operation: InFlightOperation): void {
    for (const entry of operationEntries(operation)) {
      settle(entry, false);
      entry.healed = false;
    }
    this.requeue(operation);
  }

  private requeue(operation: InFlightOperation): void {
    const { session } = operation;
    session.dueAtMs = Math.min(session.dueAtMs ?? Infinity, Date.now());
    switch (operation.kind) {
      case 'create':
        this.requeueCreate(session, operation.entry);
        return;
      case 'messages':
        // Back in enqueue order, ahead of anything queued while they were
        // in flight, so the transcript keeps its order.
        session.messages = [...operation.entries, ...session.messages].sort(
          (a, b) => a.seq - b.seq
        );
        session.messageBytes += operation.entries.reduce(
          (total, entry) => total + entry.bytes,
          0
        );
        // Requeues that only split a rejected append must not cost the
        // session its oldest valid messages; the bound is for outages.
        if (this.isHeldBackByFailure(session)) this.enforceMessageCap(session);
        return;
      case 'lane': {
        const { entry } = operation;
        const newer = session.lanes.get(entry.operation.type);
        if (!newer) {
          session.lanes.set(entry.operation.type, entry);
          return;
        }
        // A value queued while this one was in flight wins; this one's
        // callers settle with it.
        const merged = mergeQueuedLane(entry, newer);
        newer.operation = merged.operation;
        newer.consent = merged.consent;
        newer.waiters.unshift(...entry.waiters);
        return;
      }
      default:
        assertNever(operation);
    }
  }

  private requeueCreate(session: SessionState, entry: QueuedCreate): void {
    session.dueAtMs = Math.min(session.dueAtMs ?? Infinity, Date.now());
    if (session.create) {
      session.create.waiters.unshift(...entry.waiters);
      return;
    }
    session.create = entry;
  }

  /**
   * Drops the oldest queued messages past the per-session bounds. Replayed
   * messages neither count toward the bounds nor are dropped.
   */
  private enforceMessageCap(session: SessionState): void {
    let count = 0;
    let bytes = 0;
    for (const entry of session.messages) {
      if (entry.capExempt) continue;
      count += 1;
      bytes += entry.bytes;
    }
    const isOverCap = () =>
      count > CLOUD_SYNC_QUEUED_MESSAGES_MAX ||
      (bytes > CLOUD_SYNC_QUEUED_MESSAGE_BYTES_MAX && count > 1);
    if (!isOverCap()) return;
    const kept: QueuedMessage[] = [];
    for (const entry of session.messages) {
      if (entry.capExempt || !isOverCap()) {
        kept.push(entry);
        continue;
      }
      count -= 1;
      bytes -= entry.bytes;
      session.messageBytes -= entry.bytes;
      session.droppedMessages += 1;
      settle(entry, false);
    }
    session.messages = kept;
  }

  /** Reports messages dropped by the queue bound, once per episode. */
  private reportDroppedMessages(session?: SessionState): void {
    const sessions = session ? [session] : this.sessions.values();
    for (const candidate of sessions) {
      if (candidate.droppedMessages === 0) continue;
      logWarn('Cloud sync dropped queued messages beyond the session cap', {
        sessionId: candidate.sessionId,
        count: candidate.droppedMessages,
      });
      candidate.droppedMessages = 0;
    }
  }
}
