import {
  BackendRoute,
  UpdateSessionMissionSyncMode,
} from '@factory/common/api/backend';
import {
  CLOUD_SYNC_BATCH_MAX_MESSAGES,
  CLOUD_SYNC_BATCH_MAX_MESSAGES_PER_OPERATION,
  CLOUD_SYNC_BATCH_MAX_OPERATIONS,
  CloudSyncBatchErrorCode,
  CloudSyncBatchOperationSchema,
  CloudSyncBatchOperationStatus,
  CloudSyncBatchOperationType,
  CloudSyncBatchResponseSchema,
} from '@factory/common/api/prem';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logException, logInfo, logWarn, logWarnOnce } from '@factory/logging';
import { FetchError, HttpStatusCode, MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  findSessionFilePath,
  readValidatedSessionOrganizationId,
} from '@factory/runtime/session-paths';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever, getErrorKind } from '@factory/utils/errors';
import { promisePool } from '@factory/utils/promise';

import {
  BackendClient,
  compareRequestIdentity,
  readRequestIdentity,
} from '@/api/BackendClient';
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
import { CloudSyncOperation } from '@/services/enums';
import type { CloudSyncRequest } from '@/services/exitCourier/types';
import { OrganizationSwitchedError } from '@/utils/errors';

import type {
  CloudSyncBatchOperation,
  CloudSyncBatchOperationResult,
  CloudSyncSessionMetadata,
  CloudSyncV2Message,
} from '@factory/common/api/prem';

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
}

interface QueuedMessage extends QueuedEntry {
  message: CloudSyncV2Message;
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
  /** Latest create payload, kept to recreate a session the backend lost. */
  createOperation?: CloudSyncCreateOperation;
  /** Consent the latest create was queued with; a recreate carries it too. */
  createConsent?: CloudSyncConsent;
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
   * the session's writes are retained, not sent; see
   * SESSION_CREATE_FAILED_RETRY_MS.
   */
  createFailedAtMs?: number;
  droppedMessages: number;
  warnedForbidden: boolean;
  /** Holds writes an exiting process handed off; see EnqueueOptions. */
  handedOff: boolean;
  /** The backend refused the session's content because its org disables session sync. */
  contentSyncForbidden: boolean;
  lastSyncedTitle?: string;
  lastSyncedSettings?: string;
  lastSyncedMissionMetadata?: string;
  lastSyncedArtifacts?: string;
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
      body: CloudSyncBatchOperation;
    };

/** An unacknowledged write in the form an exit spool holds. */
interface PendingWrite {
  request: CloudSyncRequest;
  /** Enqueue order, for a message. */
  seq?: number;
  /** Its session's organization once read. */
  organization?: { id: string | null | undefined };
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
    }
  /** The whole request failed transiently; the operation is sent again. */
  | { kind: 'requeue'; statusCode?: number }
  /** The whole request was rejected for its credentials. */
  | { kind: 'unauthorized' }
  /**
   * Consent was revoked, or the session's organization is not the one signed
   * in, before the write was sent; it is dropped unsent.
   */
  | { kind: 'revoked' };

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

/**
 * State lanes are sent after create and messages, in this order. A metadata
 * registration goes first so a sync-off session exists before its status.
 */
const LANE_ORDER: readonly CloudSyncLaneType[] = [
  CloudSyncBatchOperationType.RegisterMetadata,
  CloudSyncBatchOperationType.UpdateSettings,
  CloudSyncBatchOperationType.UpdateTitle,
  CloudSyncBatchOperationType.UpdateDroidStatus,
  CloudSyncBatchOperationType.UpdateArtifacts,
  CloudSyncBatchOperationType.UpdateMissionMetadata,
];

/** Metadata registration exists only as a batch operation. */
const LANE_ROUTES: Record<
  Exclude<CloudSyncLaneType, CloudSyncBatchOperationType.RegisterMetadata>,
  BackendRoute
> = {
  [CloudSyncBatchOperationType.UpdateSettings]: BackendRoute.UpdateSettings,
  [CloudSyncBatchOperationType.UpdateTitle]: BackendRoute.UpdateTitle,
  [CloudSyncBatchOperationType.UpdateDroidStatus]:
    BackendRoute.UpdateDroidStatus,
  [CloudSyncBatchOperationType.UpdateArtifacts]: BackendRoute.UpdateArtifacts,
  [CloudSyncBatchOperationType.UpdateMissionMetadata]:
    BackendRoute.UpdateMissionMetadata,
};

/** How a lane's write is named in an exit spool. */
const LANE_OPERATIONS: Record<
  Exclude<CloudSyncLaneType, CloudSyncBatchOperationType.RegisterMetadata>,
  CloudSyncOperation
> = {
  [CloudSyncBatchOperationType.UpdateSettings]: CloudSyncOperation.Settings,
  [CloudSyncBatchOperationType.UpdateTitle]: CloudSyncOperation.Title,
  [CloudSyncBatchOperationType.UpdateDroidStatus]:
    CloudSyncOperation.DroidStatus,
  [CloudSyncBatchOperationType.UpdateArtifacts]: CloudSyncOperation.Artifacts,
  [CloudSyncBatchOperationType.UpdateMissionMetadata]:
    CloudSyncOperation.MissionMetadata,
};

const EXPEDITED_LANES = new Set<CloudSyncLaneType>([
  CloudSyncBatchOperationType.UpdateDroidStatus,
  // Callers coalesce mission snapshots themselves and wait on the upload.
  CloudSyncBatchOperationType.UpdateMissionMetadata,
]);

/** JSON framing of an appendMessages operation around its messages. */
const MESSAGE_OPERATION_OVERHEAD_BYTES = 256;

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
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

/** A failure of the request itself (no response, timeout, 408, 429, 5xx). */
function isTransientRequestFailure(statusCode: number | undefined): boolean {
  return (
    statusCode === undefined ||
    statusCode === HttpStatusCode.RequestTimeout ||
    statusCode === HttpStatusCode.RateLimitExceeded ||
    statusCode >= 500
  );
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
 * exception: a registration without one clears the stored title.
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
  if (next.title === undefined) delete merged.title;
  return merged;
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
    next.type === CloudSyncBatchOperationType.UpdateTitle &&
    previous.isManuallySet === true &&
    next.isManuallySet !== true
  ) {
    // The manual flag is sticky on the backend once sent.
    return { ...next, isManuallySet: true };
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

/** Request body of the single-operation route a lane write replaces. */
function legacyLanePayload(
  operation: Exclude<
    CloudSyncLaneOperation,
    { type: CloudSyncBatchOperationType.RegisterMetadata }
  >
): Record<string, unknown> {
  switch (operation.type) {
    case CloudSyncBatchOperationType.UpdateSettings:
      return { sessionSettings: operation.sessionSettings };
    case CloudSyncBatchOperationType.UpdateTitle:
      return {
        title: operation.title,
        ...(operation.isManuallySet === true ? { isManuallySet: true } : {}),
      };
    case CloudSyncBatchOperationType.UpdateDroidStatus:
      return {
        droidStatus: operation.droidStatus,
        droidProcessId: operation.droidProcessId,
        ...(operation.attention !== undefined
          ? { attention: operation.attention }
          : {}),
      };
    case CloudSyncBatchOperationType.UpdateArtifacts:
      return { artifacts: operation.artifacts };
    case CloudSyncBatchOperationType.UpdateMissionMetadata:
      return {
        mission: operation.mission,
        ...(operation.syncMode ? { syncMode: operation.syncMode } : {}),
      };
    default:
      return assertNever(operation);
  }
}

function laneTypeOf(
  operation: CloudSyncOperation
): CloudSyncLaneType | undefined {
  for (const type of LANE_ORDER) {
    if (
      type !== CloudSyncBatchOperationType.RegisterMetadata &&
      LANE_OPERATIONS[type] === operation
    ) {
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
  // Validated, then sent and re-spooled with the fields this build does not
  // know, which a newer writer's spool may carry and the schemas strip.
  // Parsed fields win. One case per variant: a spread over the whole union
  // would lose its discriminant.
  switch (operation.type) {
    case CloudSyncBatchOperationType.Create:
      return withoutOperationId({
        ...operation,
        session: { ...payload, ...operation.session },
      });
    case CloudSyncBatchOperationType.AppendMessages: {
      const raw = 'message' in payload ? payload.message : undefined;
      return withoutOperationId({
        ...operation,
        messages: operation.messages.map((message) =>
          typeof raw === 'object' && raw !== null
            ? { ...raw, ...message }
            : message
        ),
      });
    }
    case CloudSyncBatchOperationType.UpdateSettings:
      return withoutOperationId({ ...payload, ...operation });
    case CloudSyncBatchOperationType.UpdateTitle:
      return withoutOperationId({ ...payload, ...operation });
    case CloudSyncBatchOperationType.UpdateDroidStatus:
      return withoutOperationId({ ...payload, ...operation });
    case CloudSyncBatchOperationType.UpdateArtifacts:
      return withoutOperationId({ ...payload, ...operation });
    case CloudSyncBatchOperationType.UpdateMissionMetadata:
      return withoutOperationId({ ...payload, ...operation });
    case CloudSyncBatchOperationType.RegisterMetadata:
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
    warnedForbidden: false,
    handedOff: false,
    contentSyncForbidden: false,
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

  private queuedMessageCount = 0;

  private queuedMessageBytes = 0;

  private queuedEntryCount = 0;

  /** A create carrying `consent` is dropped instead of sent once it is revoked. */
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
      this.queuedEntryCount += 1;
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
   */
  recreateIfMissing(
    sessionId: string,
    resolve: () => CloudSyncCreateOperation,
    isHosted?: () => boolean
  ): void {
    const session = this.touchSession(sessionId);
    session.recreate = resolve;
    session.isRecreateHosted = isHosted;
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
    consent: CloudSyncConsent | undefined
  ): void {
    const resolve = session.heldCreate;
    if (!resolve) return;
    session.heldCreate = undefined;
    session.isHeldCreateHosted = undefined;
    void this.enqueueCreate(resolve(), { consent });
  }

  /**
   * Queues a transcript message. A `replay` (a fork copying its source's
   * transcript) is exempt from the queue bound: it is finite, and dropping
   * its oldest messages would silently truncate the copy. A message carrying
   * `consent` is dropped instead of sent once it is revoked.
   */
  enqueueMessage(
    sessionId: string,
    message: CloudSyncV2Message,
    options: EnqueueOptions & { replay?: boolean } = {}
  ): Promise<boolean> {
    const session = this.touchSession(sessionId, options);
    this.releaseHeldCreate(session, options.consent);
    const bytes = byteLength(JSON.stringify(message));
    const capExempt = options.replay === true;
    const result = new Promise<boolean>((resolve) => {
      const retained = this.isRetainingWrites(session);
      session.messages.push({
        message,
        bytes,
        seq: this.nextMessageSeq++,
        capExempt,
        consent: options.consent,
        queuedAtMs: options.queuedAtMs ?? Date.now(),
        waiters: retained ? [] : [resolve],
        attempts: 0,
        healed: false,
      });
      if (retained) resolve(false);
    });
    session.messageBytes += bytes;
    this.queuedMessageCount += 1;
    this.queuedMessageBytes += bytes;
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
   */
  enqueueLane(
    operation: CloudSyncLaneOperation,
    options: EnqueueOptions = {}
  ): Promise<boolean> {
    const existing = this.sessions.get(operation.sessionId);
    if (existing && this.isRedundantLaneWrite(existing, operation)) {
      return Promise.resolve(true);
    }
    const session = this.touchSession(operation.sessionId, options);
    const queuedAtMs = options.queuedAtMs ?? Date.now();
    // Registration and droid status are the writes allowed while content
    // sync is off, so neither means sync was turned on.
    if (
      operation.type !== CloudSyncBatchOperationType.RegisterMetadata &&
      operation.type !== CloudSyncBatchOperationType.UpdateDroidStatus
    ) {
      this.releaseHeldCreate(session, options.consent);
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
        this.queuedEntryCount += 1;
      }
      if (retained) resolve(false);
    });
    const expedite =
      EXPEDITED_LANES.has(operation.type) ||
      (operation.type === CloudSyncBatchOperationType.UpdateTitle &&
        operation.isManuallySet === true);
    this.markDue(
      session,
      expedite ? CLOUD_SYNC_EXPEDITED_FLUSH_DELAY_MS : CLOUD_SYNC_FLUSH_DELAY_MS
    );
    return result;
  }

  /**
   * Sends everything queued now, ignoring the coalescing delay, retry
   * backoff, and failed-create windows, and waits up to `timeoutMs`.
   */
  async flush(timeoutMs: number = CLOUD_SYNC_FLUSH_TIMEOUT_MS): Promise<void> {
    const count = this.pendingOperationCount();
    if (count === 0) {
      return;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutId = setTimeout(() => resolve('timeout'), timeoutMs);
      timeoutId.unref?.();
    });
    const result = await Promise.race([
      this.drain(Date.now() + timeoutMs).then(() => 'completed' as const),
      timeoutPromise,
    ]);
    clearTimeout(timeoutId);

    if (result === 'timeout') {
      logWarn('Timed out waiting for cloud sync flush', {
        count,
        timeout: timeoutMs,
        ...this.pendingWorkCounts(),
      });
    }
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
   * Writes of sessions whose organization could not be read are left out.
   */
  snapshotByOrganization(): Map<string | null | undefined, CloudSyncRequest[]> {
    const groups = new Map<string | null | undefined, CloudSyncRequest[]>();
    for (const { request, organization } of this.orderedPendingWrites()) {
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
   * requests go out as now, so sessions first seen here bind to it.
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
    return { remaining: [...unconfirmed, ...this.snapshot()], dropped };
  }

  /** Unacknowledged writes as spool requests, in flight first. */
  private pendingWrites(): PendingWrite[] {
    const writes: PendingWrite[] = [];
    const add = (
      session: SessionState,
      entry: Pick<QueuedEntry, 'consent' | 'queuedAtMs'>,
      operation: CloudSyncOperation,
      route: BackendRoute,
      body: unknown,
      seq?: number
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
        },
        seq,
        organization: session.resolvedOrganization,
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
        entry.seq
      );
    const inFlightLanes = new Map<string, QueuedLaneValue>();
    const addLane = (session: SessionState, entry: QueuedLane) => {
      const key = `${session.sessionId}:${entry.operation.type}`;
      const inFlight = inFlightLanes.get(key);
      // A queued value folds in an unanswered one, as a requeue would.
      const value = inFlight ? mergeQueuedLane(inFlight, entry) : entry;
      inFlightLanes.set(key, value);
      const { operation, consent } = value;
      // A registration has no single-operation route a spool could hold; the
      // session's next activity refresh registers it again.
      if (operation.type === CloudSyncBatchOperationType.RegisterMetadata) {
        return;
      }
      add(
        session,
        { consent, queuedAtMs: entry.queuedAtMs },
        LANE_OPERATIONS[operation.type],
        LANE_ROUTES[operation.type],
        legacyLanePayload(operation)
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

  /** Content-free counts of the writes a deadline left unsent. */
  private pendingWorkCounts(): {
    pendingCount: number;
    pendingMessages: number;
    pendingSessions: number;
  } {
    let pendingMessages = 0;
    let pendingSessions = 0;
    const inFlightSessions = this.inFlightSessions();
    for (const session of this.sessions.values()) {
      if (!hasQueuedWork(session) && !inFlightSessions.has(session)) continue;
      pendingSessions += 1;
      pendingMessages += session.messages.length;
    }
    return {
      pendingCount: this.pendingOperationCount(),
      pendingMessages,
      pendingSessions,
    };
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
        // recreate it; "cannot self-heal" warns if one arrives before a reload.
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
        // Manual renames always go out: the backend must learn the sticky
        // flag even for a title it already has.
        return (
          operation.isManuallySet !== true &&
          session.lastSyncedTitle === operation.title
        );
      case CloudSyncBatchOperationType.UpdateSettings:
        return session.lastSyncedSettings === JSON.stringify(operation);
      case CloudSyncBatchOperationType.UpdateArtifacts:
        return session.lastSyncedArtifacts === JSON.stringify(operation);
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

  private recordSynced(
    session: SessionState,
    operation: CloudSyncLaneOperation
  ): void {
    switch (operation.type) {
      case CloudSyncBatchOperationType.UpdateTitle:
        session.lastSyncedTitle = operation.title;
        break;
      case CloudSyncBatchOperationType.UpdateSettings:
        session.lastSyncedSettings = JSON.stringify(operation);
        break;
      case CloudSyncBatchOperationType.UpdateArtifacts:
        session.lastSyncedArtifacts = JSON.stringify(operation);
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
      nowMs - session.createFailedAtMs < SESSION_CREATE_FAILED_RETRY_MS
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
        (session.createFailedAtMs ?? 0) + SESSION_CREATE_FAILED_RETRY_MS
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

  private isOverBatchBudget(): boolean {
    const messageOperations = Math.ceil(
      this.queuedMessageCount / CLOUD_SYNC_BATCH_MAX_MESSAGES_PER_OPERATION
    );
    return (
      this.queuedMessageBytes >= CLOUD_SYNC_BATCH_BYTE_BUDGET ||
      this.queuedMessageCount >= CLOUD_SYNC_BATCH_MAX_MESSAGES ||
      this.queuedEntryCount + messageOperations >=
        CLOUD_SYNC_BATCH_MAX_OPERATIONS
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
          // Nothing landed or was dropped: another pass would only repeat
          // the same failing request.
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
        this.recountQueued();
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

  private recountQueued(): void {
    this.queuedMessageCount = 0;
    this.queuedMessageBytes = 0;
    this.queuedEntryCount = 0;
    for (const session of this.sessions.values()) {
      this.queuedMessageCount += session.messages.length;
      this.queuedMessageBytes += session.messageBytes;
      this.queuedEntryCount += (session.create ? 1 : 0) + session.lanes.size;
    }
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
    this.recountQueued();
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
      if (!entry) continue;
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
      const body: CloudSyncBatchOperation = {
        ...entry.operation,
        opId: String(batch.operations.length),
      };
      const bytes = byteLength(JSON.stringify(body));
      if (!this.fitsBatch(batch, bytes)) {
        batch.full = true;
        return;
      }
      session.lanes.delete(type);
      this.addToBatch(batch, { kind: 'lane', session, entry, body }, bytes);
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
    if (this.isBatchTransportEnabled()) {
      await this.sendBatch(
        operations.filter(
          (operation) => !this.isOperationTypeUnsupported(operation.body.type)
        ),
        outcomes
      );
      for (const [operation, outcome] of outcomes) {
        if (
          outcome.kind === 'result' &&
          outcome.status === CloudSyncBatchOperationStatus.Unsupported
        ) {
          this.unsupportedTypesUntilMs.set(
            operation.body.type,
            Date.now() + CLOUD_SYNC_BATCH_UNSUPPORTED_TTL_MS
          );
          logWarnOnce(
            `cloud-sync-batch-unsupported-${operation.body.type}`,
            'Cloud sync batch does not support an operation type; using its single-operation route',
            { type: operation.body.type }
          );
          outcomes.delete(operation);
        }
      }
    }

    const legacyOperations = operations.filter(
      (operation) => !outcomes.has(operation)
    );
    if (legacyOperations.length > 0) {
      const requestFailed = [...outcomes.values()].some(
        (outcome) => outcome.kind === 'requeue'
      );
      if (requestFailed) {
        for (const operation of legacyOperations) {
          outcomes.set(operation, { kind: 'requeue' });
        }
      } else {
        await this.sendLegacy(legacyOperations, outcomes);
      }
    }

    this.applyOutcomes(operations, outcomes);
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
      outcomes.set(operation, refusal);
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
            operations: operations.map((operation) => operation.body),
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
    for (const operation of operations) {
      // The response schema skips unreadable results, so a response can
      // hold fewer results than operations. A missing result is an error to
      // retry, never a write that landed.
      const result = results.get(operation.body.opId);
      outcomes.set(operation, {
        kind: 'result',
        status: result?.status ?? CloudSyncBatchOperationStatus.Error,
        statusCode: result?.httpStatus,
        errorCode: result?.errorCode,
      });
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
        outcomes.set(operation, REVOKED_OUTCOME);
        return false;
      }
      if (!operation.entries.some(isConsentRevoked)) return true;
      const kept = operation.entries.filter(
        (entry) => !isConsentRevoked(entry)
      );
      if (kept.length === 0) {
        outcomes.set(operation, REVOKED_OUTCOME);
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
        this.setOutcomes(operations, outcomes, { kind: 'requeue' });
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
      outcomes.set(operation, outcome);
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
    let requestFailed = false;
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
          outcomes.set(operation, outcome);
          const requests =
            outcome.kind === 'messages'
              ? [...outcome.outcomes.values()]
              : [outcome];
          for (const request of requests) {
            if (request.kind === 'requeue') {
              sessionRequeued = true;
              if (!requestFailed) failedStatusCode = request.statusCode;
              requestFailed = true;
            } else if (request.kind !== 'revoked') {
              requestSucceeded = true;
            }
          }
        }
      }),
      CLOUD_SYNC_LEGACY_REQUEST_CONCURRENCY
    );
    if (requestFailed) {
      const attempt = this.backOffRequests();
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
        // lost committed it, or another writer created it.
        return outcome.kind === 'result' &&
          outcome.status === CloudSyncBatchOperationStatus.Conflict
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
        const laneOperation = operation.entry.operation;
        if (
          laneOperation.type === CloudSyncBatchOperationType.RegisterMetadata
        ) {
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
    body: unknown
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
      await this.client.request({
        route,
        params: { sessionId: session.sessionId },
        init: {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(CLOUD_SYNC_REQUEST_TIMEOUT_MS),
        },
        identity,
      });
      return { kind: 'result', status: CloudSyncBatchOperationStatus.Applied };
    } catch (error) {
      if (error instanceof OrganizationSwitchedError) return REVOKED_OUTCOME;
      const statusCode = getStatusCode(error);
      // As on the batch route, a failed request keeps its write queued
      // through the outage instead of spending per-operation attempts.
      if (isTransientRequestFailure(statusCode)) {
        return { kind: 'requeue', statusCode };
      }
      return {
        kind: 'result',
        status: statusForHttpStatus(statusCode),
        statusCode,
        errorCode: getLegacyErrorCode(error),
      };
    }
  }

  private applyOutcomes(
    operations: InFlightOperation[],
    outcomes: Map<InFlightOperation, OperationOutcome>
  ): void {
    const requeuedMessages = new Map<SessionState, QueuedMessage[]>();
    for (const operation of operations) {
      this.inFlightOperations.delete(operation);
      const outcome = outcomes.get(operation) ?? ERROR_OUTCOME;
      if (outcome.kind === 'messages' && operation.kind === 'messages') {
        this.applyMessageOutcomes(
          operation,
          outcome.outcomes,
          requeuedMessages
        );
      } else {
        this.applyOutcome(
          operation,
          outcome.kind === 'messages' ? ERROR_OUTCOME : outcome,
          requeuedMessages
        );
      }
    }
    // Requeued messages go ahead of anything queued while they were in
    // flight, in enqueue order, so the transcript keeps its order.
    for (const [session, messages] of requeuedMessages) {
      messages.sort((a, b) => a.seq - b.seq);
      session.messages.unshift(...messages);
      session.messageBytes += messages.reduce(
        (total, entry) => total + entry.bytes,
        0
      );
      // Requeues that only split a rejected append must not cost the
      // session its oldest valid messages; the bound is for outages.
      if (this.isHeldBackByFailure(session)) this.enforceMessageCap(session);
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
    outcomes: ReadonlyMap<QueuedMessage, RequestOutcome>,
    requeuedMessages: Map<SessionState, QueuedMessage[]>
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
      this.applyOutcome({ ...operation, entries }, outcome, requeuedMessages);
    }
  }

  private applyOutcome(
    operation: InFlightOperation,
    outcome: RequestOutcome,
    requeuedMessages: Map<SessionState, QueuedMessage[]>
  ): void {
    if (outcome.kind === 'requeue') {
      // An outage can outlast anything waiting on the write, so callers
      // learn now that it did not land; the write stays queued for retry.
      for (const entry of operationEntries(operation)) settle(entry, false);
      this.requeue(operation, requeuedMessages);
      return;
    }
    if (outcome.kind === 'unauthorized' || outcome.kind === 'revoked') {
      this.drop(operation);
      return;
    }

    const { status, statusCode } = outcome;
    if (outcome.errorCode === CloudSyncBatchErrorCode.SessionSyncDisabled) {
      operation.session.contentSyncForbidden = true;
    }
    if (
      operation.kind === 'messages' &&
      this.splitRejectedMessages(operation, status, requeuedMessages)
    ) {
      return;
    }

    if (isAppliedStatus(status)) {
      this.applySuccess(operation);
      return;
    }
    if (operation.kind === 'create') {
      this.handleCreateFailure(operation, status, statusCode);
      return;
    }
    const { session } = operation;
    const type = operation.body.type;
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
    switch (status) {
      case CloudSyncBatchOperationStatus.NotFound:
        this.handleMissingSession(
          operation,
          statusCode,
          outcome.errorCode,
          requeuedMessages
        );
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
      case CloudSyncBatchOperationStatus.Invalid:
      case CloudSyncBatchOperationStatus.TooLarge:
      case CloudSyncBatchOperationStatus.Conflict:
      case CloudSyncBatchOperationStatus.Unsupported:
        this.dropFailedWrite(operation, status, statusCode);
        return;
      default:
        this.retryOperation(operation, status, statusCode, requeuedMessages);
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
    status: CloudSyncBatchOperationStatus,
    requeuedMessages: Map<SessionState, QueuedMessage[]>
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
    this.requeue(operation, requeuedMessages);
    return true;
  }

  private applySuccess(operation: InFlightOperation): void {
    const { session } = operation;
    this.cycleMadeProgress = true;
    // A registration stores a record of its own, which proves nothing
    // about the session a failed create left missing.
    if (operation.body.type !== CloudSyncBatchOperationType.RegisterMetadata) {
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
        this.recordSynced(session, operation.entry.operation);
        settle(operation.entry, true);
        return;
      default:
        assertNever(operation);
    }
  }

  /**
   * Any landed write proves the session exists: writes the failed-create
   * window retained go out with the next flush.
   */
  private noteSessionReachable(session: SessionState): void {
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

  /** Drops a write the backend did not take and reports why. */
  private dropFailedWrite(
    operation: InFlightOperation,
    status: CloudSyncBatchOperationStatus,
    statusCode: number | undefined,
    attempt?: number
  ): void {
    this.drop(operation);
    logWarn('Cloud sync write failed', {
      sessionId: operation.session.sessionId,
      type: operation.body.type,
      statusCode,
      reason: status,
      ...(attempt !== undefined ? { attempt } : {}),
      count: operationEntries(operation).length,
    });
  }

  private handleCreateFailure(
    operation: Extract<InFlightOperation, { kind: 'create' }>,
    status: CloudSyncBatchOperationStatus,
    statusCode: number | undefined
  ): void {
    const { session, entry } = operation;
    const { sessionId } = session;
    switch (status) {
      case CloudSyncBatchOperationStatus.Conflict:
        this.dropFailedWrite(operation, status, statusCode);
        return;
      case CloudSyncBatchOperationStatus.Invalid:
      case CloudSyncBatchOperationStatus.TooLarge:
      case CloudSyncBatchOperationStatus.Forbidden:
      case CloudSyncBatchOperationStatus.Unsupported:
        this.dropFailedWrite(operation, status, statusCode);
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
   * Retains the session's queued writes for SESSION_CREATE_FAILED_RETRY_MS.
   * Their callers learn now that the write did not land; the writes stay
   * queued and go out when the window ends or the session proves reachable.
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
    errorCode: string | undefined,
    requeuedMessages: Map<SessionState, QueuedMessage[]>
  ): void {
    const { session } = operation;
    const type = operation.body.type;
    // A create is still on its ladder: wait behind it.
    if (session.create) {
      this.requeue(operation, requeuedMessages);
      return;
    }
    if (session.handedOff) {
      this.dropHandedOffSession(operation, requeuedMessages);
      return;
    }
    if (this.isInsideFailedCreateWindow(session)) {
      this.retain(operation, requeuedMessages);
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
    // Only a content write that found the sync-off record may recreate a
    // session this process did not create: a session deleted on the web is
    // missing too, and recreating it would bring it back.
    if (
      !session.createOperation &&
      session.recreate &&
      errorCode === CloudSyncBatchErrorCode.MetadataOnlySession &&
      type !== CloudSyncBatchOperationType.UpdateDroidStatus
    ) {
      session.createOperation = session.recreate();
      session.createConsent = entries.find((entry) => entry.consent)?.consent;
      session.recreate = undefined;
      session.isRecreateHosted = undefined;
    }
    if (!session.createOperation) {
      // A session this process never created (e.g. resumed) has nothing to
      // recreate it from, and that will not change within the window: open
      // it so this warning fires once per window, not once per write.
      logWarn('Cloud sync cannot self-heal missing session', {
        sessionId: session.sessionId,
        type,
      });
      this.retain(operation, requeuedMessages);
      this.openFailedCreateWindow(session);
      return;
    }
    logWarn('Cloud sync self-healing missing session', {
      sessionId: session.sessionId,
      type,
    });
    this.cycleMadeProgress = true;
    session.create = {
      operation: session.createOperation,
      consent: session.createConsent,
      queuedAtMs: Date.now(),
      waiters: [],
      attempts: 0,
      healed: false,
    };
    for (const entry of entries) entry.healed = true;
    this.requeue(operation, requeuedMessages);
  }

  /**
   * A handed-off session the backend no longer has may have been deleted by
   * its user, so it is not recreated: its writes, queued and answered, drop.
   */
  private dropHandedOffSession(
    operation: Exclude<InFlightOperation, { kind: 'create' }>,
    requeuedMessages: Map<SessionState, QueuedMessage[]>
  ): void {
    const { session } = operation;
    const queued: QueuedEntry[] = [
      ...(requeuedMessages.get(session) ?? []),
      ...session.messages,
      ...session.lanes.values(),
    ];
    requeuedMessages.delete(session);
    this.handedOffDropped += operationEntries(operation).length + queued.length;
    this.drop(operation);
    for (const entry of queued) settle(entry, false);
    session.messages = [];
    session.messageBytes = 0;
    session.lanes.clear();
  }

  private retryOperation(
    operation: Exclude<InFlightOperation, { kind: 'create' }>,
    status: CloudSyncBatchOperationStatus,
    statusCode: number | undefined,
    requeuedMessages: Map<SessionState, QueuedMessage[]>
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
          status,
          statusCode,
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
      this.dropFailedWrite(retried, status, statusCode, attempt);
      return;
    }
    session.notBeforeMs = Math.max(
      session.notBeforeMs ?? 0,
      Date.now() + CLOUD_SYNC_OPERATION_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)
    );
    this.requeue(retried, requeuedMessages);
  }

  /** Requeues an operation whose callers already learned it did not land. */
  private retain(
    operation: InFlightOperation,
    requeuedMessages: Map<SessionState, QueuedMessage[]>
  ): void {
    for (const entry of operationEntries(operation)) {
      settle(entry, false);
      entry.healed = false;
    }
    this.requeue(operation, requeuedMessages);
  }

  private requeue(
    operation: InFlightOperation,
    requeuedMessages: Map<SessionState, QueuedMessage[]>
  ): void {
    const { session } = operation;
    session.dueAtMs = Math.min(session.dueAtMs ?? Infinity, Date.now());
    switch (operation.kind) {
      case 'create':
        this.requeueCreate(session, operation.entry);
        return;
      case 'messages': {
        const messages = requeuedMessages.get(session) ?? [];
        messages.push(...operation.entries);
        requeuedMessages.set(session, messages);
        return;
      }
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
      this.queuedMessageCount -= 1;
      this.queuedMessageBytes -= entry.bytes;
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
