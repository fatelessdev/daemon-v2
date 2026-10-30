/**
 * Client for the org-scoped Software Factory batch store served by the
 * Factory backend at `POST /api/v1/software-factory/store`. The class keeps
 * the method surface of the former local-Postgres store so daemon services
 * and CLI subcommands stay thin, but owns all business logic itself: each
 * domain verb (state machines, compare-and-set updates, FIFO claims, review
 * fan-out, signal dedup, roll-ups) compiles into a batch of generic store
 * operations that the backend executes in one transaction.
 *
 * Store failures surface as `SoftwareFactoryStoreError`. The backend reports
 * batch failures with a machine-readable `[code] operation <index>: ...`
 * detail prefix; compare-and-set style failures (`require_failed`) are mapped
 * back to domain codes (`stale_status`, `review_not_pending`, ...) using the
 * failed operation's context.
 */

import { v5 as uuidv5 } from 'uuid';

import {
  CreateTeamResponseSchema,
  DeleteTeamResponseSchema,
  GetTeamResponseSchema,
  ListTeamMembersResponseSchema,
  ListTeamsResponseSchema,
  ORGANIZATION_TEAMS_ENDPOINT,
  ORGANIZATION_TEAM_MEMBERS_ENDPOINT,
  UpdateTeamMembersResponseSchema,
  UpdateTeamResponseSchema,
} from '@factory/common/api/organization-teams';
import {
  SOFTWARE_FACTORY_CREATION_EVENT_TITLE,
  SOFTWARE_FACTORY_CREATION_REVIEW_MAX_ARTIFACTS,
  SOFTWARE_FACTORY_SIGNAL_ATTACHMENTS_ENDPOINT,
  SOFTWARE_FACTORY_STORE_MAX_ITEMS,
  SoftwareFactoryDraftContextResponseSchema,
  SoftwareFactoryDraftCreateResponseSchema,
  SoftwareFactoryCreationProgressInputSchema,
  SoftwareFactoryCreationReviewSchema,
  SoftwareFactoryCreationScopeSchema,
  SoftwareFactoryCreationStage,
  SoftwareFactoryCreationStep,
  SoftwareFactoryCreationStatus,
  SoftwareFactoryActivitySchema,
  SoftwareFactoryActivityPatchSchema,
  SoftwareFactoryChangeSchema,
  SoftwareFactoryEventSchema,
  SoftwareFactoryGoalSchema,
  SoftwareFactoryMemoryReadSchema,
  SoftwareFactorySignalAttachmentCreateResponseSchema,
  SoftwareFactorySignalAttachmentDeleteResponseSchema,
  SoftwareFactorySignalAttachmentListResponseSchema,
  SoftwareFactorySignalSchema,
  SoftwareFactoryStoreOpErrorCode,
  SoftwareFactoryStoreOpErrorCodeSchema,
  SoftwareFactoryWorkstreamSchema,
  SoftwareFactoryActivityKind,
  SoftwareFactoryActivityStatus,
  SoftwareFactoryChangeCloseReason,
  SoftwareFactoryChangeStatus,
  SoftwareFactoryEventSeverity,
  SoftwareFactoryReviewDecision,
  SoftwareFactoryReviewStatus,
  SoftwareFactorySignalEvidenceKind,
  SoftwareFactorySignalStatus,
  SoftwareFactoryStewardOutcome,
  SoftwareFactoryWorkstreamStage,
  SoftwareFactoryWorkstreamState,
} from '@factory/common/api/software-factory';
import { AutomationListResponseSchema } from '@factory/common/api/v0/automations';
import { MAX_MEMBERS_PAGE_SIZE } from '@factory/common/organization';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isWorkstreamAutomation } from '@factory/utils/automations';
import { canonicalJsonStringify, parseJsonValue } from '@factory/utils/json';

import {
  CREATION_STAGE_TARGETS,
  MERGED_RESULT_PREFIX,
  OPEN_CHANGE_STATUSES,
  STEWARD_GUARD_HISTORY_LIMIT,
  STEWARD_RETRY_BACKOFF_BASE_MS,
  STEWARD_RETRY_MAX_ATTEMPTS,
} from './constants';
import { extractSoftwareFactoryErrorDetail } from './content';
import {
  creationEventIds,
  nextCreationProgress,
  planCreationStage,
  readCreationJournal,
} from './creation';
import { SoftwareFactoryStoreErrorCode } from './enums';
import { retryOnceOnClosedSocket } from './errno';
import {
  SoftwareFactoryStoreBatchError,
  SoftwareFactoryStoreError,
} from './errors';
import { ListOrgMembersResponseSchema } from './schemas';

import type {
  ActivityRow,
  SaveCreationSpecificationInput,
  AddEventInput,
  AddSignalAttachmentInput,
  AddSignalInput,
  AddSignalsBatchResult,
  AttachSignalsInput,
  AttachSignalsResult,
  ChangeRow,
  CreateActivityInput,
  CreateChangeInput,
  CreateGoalInput,
  CreateTeamInput,
  CreateWorkstreamInput,
  EventRow,
  GoalRow,
  ListActivitiesFilter,
  ListEventsFilter,
  ListMemoryReadsFilter,
  ListPage,
  ListSignalsFilter,
  MarkChangeMergedInput,
  MarkChangePrClosedInput,
  MarkChangePrReopenedInput,
  OrgUserRow,
  RecordMemoryReadsInput,
  ResolveReviewInput,
  ResolveReviewResult,
  RetireChangeInput,
  RetireChangeResult,
  ReviseChangeInput,
  ReviseChangeResult,
  SfStoreFetch,
  SignalAttachmentRow,
  SignalRow,
  SoftwareFactoryStoreHandle,
  SplitChangeInput,
  SplitChangeResult,
  StageStats,
  TeamMemberRow,
  TeamRow,
  UpdateActivityInput,
  UpdateChangeInput,
  UpdateGoalInput,
  UpdateTeamInput,
  UpdateTeamMembersInput,
  UpdateSignalInput,
  UpdateWorkstreamInput,
  WorkstreamRow,
  WorkstreamActivityStats,
  WorkstreamOpenWork,
  WorkstreamStats,
} from './types';
import type {
  SoftwareFactoryDraftCreateRequest,
  SoftwareFactoryDraftDriPatch,
  SoftwareFactoryCreationJournal,
  SoftwareFactoryCreationProgress,
  SoftwareFactoryCreationProgressInput,
  SoftwareFactoryCreationReview,
  SoftwareFactoryCreationScope,
  SoftwareFactoryGoalStatus,
  SoftwareFactoryMemoryRead,
  SoftwareFactoryScopeLevel,
  SoftwareFactoryStoreOperation,
  SoftwareFactoryStoreResponse,
  SoftwareFactoryStoreResult,
  SoftwareFactoryStoreWhere,
} from '@factory/common/api/software-factory';
import type { JsonValue } from '@factory/utils/json';
import type { ZodType, ZodTypeDef } from 'zod';

const STORE_ENDPOINT = '/api/v1/software-factory/store';

/**
 * Org-members listing route (WorkOS-backed org membership). It is not part
 * of the organization-teams API, so the constant lives here next to its only
 * consumer instead of `@factory/common/api/organization-teams`.
 */
const ORGANIZATION_MEMBERS_ENDPOINT = '/api/organization/members';

const DEFAULT_LIST_LIMIT = 100;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_WORKSTREAM_TRANSITIONS: Record<
  SoftwareFactoryWorkstreamState,
  SoftwareFactoryWorkstreamState[]
> = {
  [SoftwareFactoryWorkstreamState.Draft]: [
    SoftwareFactoryWorkstreamState.Active,
    SoftwareFactoryWorkstreamState.Archived,
  ],
  [SoftwareFactoryWorkstreamState.Active]: [
    SoftwareFactoryWorkstreamState.Paused,
    SoftwareFactoryWorkstreamState.Archived,
  ],
  [SoftwareFactoryWorkstreamState.Paused]: [
    SoftwareFactoryWorkstreamState.Active,
    SoftwareFactoryWorkstreamState.Archived,
  ],
  [SoftwareFactoryWorkstreamState.Archived]: [
    SoftwareFactoryWorkstreamState.Paused,
  ],
};

const DELETABLE_WORKSTREAM_STATES: SoftwareFactoryWorkstreamState[] = [
  SoftwareFactoryWorkstreamState.Archived,
];

/**
 * Change statuses closed to further evidence. Deliberately NOT the set of
 * lifecycle-terminal statuses the backend counts as finished: `failed` is
 * terminal there but still open to evidence here, because
 * {@link SoftwareFactoryStore.retryChange} clears the failure and queues a
 * fresh activity, and that run reads the change's linked signals. A change that
 * failed while the same problem keeps arriving is the most likely attach of all,
 * so refusing it here would block the case attach exists for.
 */
const CLOSED_TO_EVIDENCE_CHANGE_STATUSES: SoftwareFactoryChangeStatus[] = [
  SoftwareFactoryChangeStatus.Completed,
  SoftwareFactoryChangeStatus.Skipped,
  SoftwareFactoryChangeStatus.Canceled,
  SoftwareFactoryChangeStatus.Declined,
];

const SLUG_MAX_LENGTH = 64;

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/g, '');
}

/**
 * Derived-slug insert attempts before falling back to a random suffix:
 * `base`, `base-2`, `base-3`, then `base-<random>`.
 */
const SLUG_COLLISION_ATTEMPTS = 4;

/** Appends a suffix, trimming the base so the result still fits `slugify`'s cap. */
function withSlugSuffix(base: string, suffix: string): string {
  const room = Math.max(SLUG_MAX_LENGTH - suffix.length - 1, 1);
  return `${base.slice(0, room).replace(/-+$/g, '')}-${suffix}`;
}

/**
 * `workstreams` carries exactly one unique constraint besides its primary key
 * (`uq_workstreams_org_slug`), so a conflict on an insert is always the slug.
 */
function isSlugConflict(error: unknown): boolean {
  return (
    error instanceof SoftwareFactoryStoreBatchError &&
    error.opCode === SoftwareFactoryStoreOpErrorCode.Conflict
  );
}

/**
 * Writes a row under `base`, stepping through the same suffixes on conflict for
 * an insert and for a draft rename: a derived or agreed name is a request for a
 * *name*, not for one exact string, so contention on it disambiguates itself.
 */
async function withSlugCollisionRetry(
  base: string,
  write: (slug: string) => Promise<WorkstreamRow>
): Promise<WorkstreamRow> {
  for (let attempt = 1; attempt < SLUG_COLLISION_ATTEMPTS; attempt += 1) {
    const slug = attempt === 1 ? base : withSlugSuffix(base, String(attempt));
    try {
      return await write(slug);
    } catch (error) {
      if (isSlugConflict(error)) continue;
      throw error;
    }
  }

  // A random suffix cannot realistically collide, so a conflict here is a
  // genuine failure rather than contention and is left to propagate.
  return write(
    withSlugSuffix(base, globalThis.crypto.randomUUID().slice(0, 8))
  );
}

function buildSlug(title: string): string {
  const slug = slugify(title);
  // Uuid-shaped slugs are unreachable: workstreamWhere routes uuid-shaped
  // strings to id lookups, so fall back to a random slug instead.
  return slug !== '' && !UUID_PATTERN.test(slug)
    ? slug
    : `workstream-${globalThis.crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Normalizes a caller-provided slug to the charset `buildSlug` emits, so
 * lookups never miss on case or punctuation variants of the stored slug.
 * Uuid-shaped slugs are rejected: they can never be resolved by slug and
 * could shadow another workstream's id.
 */
function normalizeProvidedSlug(slug: string): string {
  const normalized = slugify(slug);
  if (normalized === '') {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.InvalidSlug,
      'Workstream slug must contain at least one alphanumeric character'
    );
  }
  if (UUID_PATTERN.test(normalized)) {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.InvalidSlug,
      'Workstream slug must not be uuid-shaped'
    );
  }
  return normalized;
}

function workstreamWhere(idOrSlug: string): SoftwareFactoryStoreWhere {
  return UUID_PATTERN.test(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug };
}

/**
 * A sweep running a template that predates close reasons completes a merged
 * change with only the `Merged <url>` result, so that result counts too.
 */
function isMergedChange(change: ChangeRow): boolean {
  if (change.status !== SoftwareFactoryChangeStatus.Completed) return false;
  if (change.closeReason !== undefined) {
    return change.closeReason === SoftwareFactoryChangeCloseReason.Merged;
  }
  return change.result?.startsWith(MERGED_RESULT_PREFIX) === true;
}

/**
 * A change canceled because its pull request closed. A sweep running a
 * template that predates close reasons cancels it without one.
 */
function isPrClosedChange(
  change: Pick<ChangeRow, 'closeReason' | 'status'>
): boolean {
  return (
    change.status === SoftwareFactoryChangeStatus.Canceled &&
    (change.closeReason === undefined ||
      change.closeReason === SoftwareFactoryChangeCloseReason.PrClosed)
  );
}

function isRequireFailed(error: unknown, opIndex: number): boolean {
  return (
    error instanceof SoftwareFactoryStoreBatchError &&
    error.opCode === SoftwareFactoryStoreOpErrorCode.RequireFailed &&
    error.opIndex === opIndex
  );
}

function isConflict(error: unknown, opIndex: number): boolean {
  return (
    error instanceof SoftwareFactoryStoreBatchError &&
    error.opCode === SoftwareFactoryStoreOpErrorCode.Conflict &&
    error.opIndex === opIndex
  );
}

function isReadOperation(operation: SoftwareFactoryStoreOperation): boolean {
  return (
    operation.op === 'list' ||
    operation.op === 'get' ||
    operation.op === 'count'
  );
}

function buildBatchError(
  detail: string | undefined,
  status: number
): SoftwareFactoryStoreBatchError {
  const match = detail?.match(/^\[([a-z_]+)\] operation (\d+): ([\s\S]*)$/);
  const opCode = match
    ? SoftwareFactoryStoreOpErrorCodeSchema.safeParse(match[1])
    : undefined;
  if (match && opCode?.success) {
    return new SoftwareFactoryStoreBatchError(
      match[3] || detail || 'Software Factory store request failed',
      {
        status,
        path: STORE_ENDPOINT,
        opCode: opCode.data,
        opIndex: Number(match[2]),
      }
    );
  }
  return new SoftwareFactoryStoreBatchError(
    detail ?? `Software Factory store request failed (${status})`,
    { status, path: STORE_ENDPOINT }
  );
}

type Row = Record<string, unknown>;

/** An activity as served by the store, before the change join is stitched on. */
type ActivityWireRow = Omit<ActivityRow, 'changeTitle' | 'changeDescription'>;

/**
 * Wire rows are entity-shaped JSON built by the backend registry's `toApi`
 * mappers; this helper is the single point where they take their typed row
 * shapes, validated against the canonical entity schemas from
 * `@factory/common/api/software-factory`.
 */
// Reads only the parsed output, so a schema whose input differs from it (a
// `.catch()` fallback) still yields its output type.
type RowSchema<T> = ZodType<T, ZodTypeDef, unknown>;

function parseRows<T>(schema: RowSchema<T>, rows: Row[]): T[] {
  try {
    return rows.map((row) => schema.parse(row));
  } catch (error) {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.RequestFailed,
      'Software Factory store returned a row that failed schema validation',
      {
        detail:
          error instanceof Error ? error.message.slice(0, 500) : undefined,
      }
    );
  }
}

function requireStoreResult(
  result: SoftwareFactoryStoreResult | undefined
): SoftwareFactoryStoreResult {
  if (result === undefined) {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.RequestFailed,
      'Software Factory store omitted an operation result'
    );
  }
  return result;
}

function rowsOf<T>(
  schema: RowSchema<T>,
  rawResult: SoftwareFactoryStoreResult | undefined
): T[] {
  const result = requireStoreResult(rawResult);
  if (
    result.op === 'list' ||
    result.op === 'create' ||
    result.op === 'update'
  ) {
    return parseRows(schema, result.rows);
  }
  throw new SoftwareFactoryStoreError(
    SoftwareFactoryStoreErrorCode.RequestFailed,
    `Store result for op ${result.op} has no rows`
  );
}

function pageOf<T>(
  schema: RowSchema<T>,
  rawResult: SoftwareFactoryStoreResult | undefined
): ListPage<T> {
  const result = requireStoreResult(rawResult);
  if (result.op !== 'list') {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.RequestFailed,
      `Store result for op ${result.op} is not a list page`
    );
  }
  return {
    rows: parseRows(schema, result.rows),
    ...(result.nextCursor !== undefined && { nextCursor: result.nextCursor }),
  };
}

function requiredRowOf<T>(
  schema: RowSchema<T>,
  result: SoftwareFactoryStoreResult | undefined
): T {
  const [row] = rowsOf(schema, result);
  if (row === undefined) {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.RequestFailed,
      'Software Factory store omitted a required row'
    );
  }
  return row;
}

function rowOf<T>(
  schema: RowSchema<T>,
  rawResult: SoftwareFactoryStoreResult | undefined
): T | undefined {
  const result = requireStoreResult(rawResult);
  if (result.op === 'get') {
    return result.row === null ? undefined : parseRows(schema, [result.row])[0];
  }
  return rowsOf(schema, result)[0];
}

function countOf(rawResult: SoftwareFactoryStoreResult | undefined): number {
  const result = requireStoreResult(rawResult);
  if (result.op === 'update' || result.op === 'delete') {
    return result.count;
  }
  throw new SoftwareFactoryStoreError(
    SoftwareFactoryStoreErrorCode.RequestFailed,
    `Store result for op ${result.op} has no count`
  );
}

function collectStageStats(
  rawResult: SoftwareFactoryStoreResult | undefined
): StageStats {
  const result = requireStoreResult(rawResult);
  if (result.op !== 'count') {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.RequestFailed,
      `Store result for op ${result.op} has no groups`
    );
  }
  const counts: Record<string, number> = {};
  let lastActivityAt: string | undefined;
  for (const group of result.groups) {
    if (group.key === null) continue;
    counts[group.key] = group.count;
    if (group.max !== null && (!lastActivityAt || group.max > lastActivityAt)) {
      lastActivityAt = group.max;
    }
  }
  return { counts, lastActivityAt };
}

function totalOf(rawResult: SoftwareFactoryStoreResult | undefined): number {
  const result = requireStoreResult(rawResult);
  if (result.op !== 'count') {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.RequestFailed,
      `Store result for op ${result.op} has no groups`
    );
  }
  return result.groups.reduce((sum, group) => sum + group.count, 0);
}

interface CountGroupEntry {
  count: number;
  max: string | undefined;
}

/**
 * Indexes a grouped count result by its group key (e.g. `workstreamId`),
 * dropping the ungrouped-total row (`key === null`). Used to fan a single
 * `groupBy` count across many workstreams at once.
 */
function indexCountGroups(
  rawResult: SoftwareFactoryStoreResult | undefined
): Map<string, CountGroupEntry> {
  const result = requireStoreResult(rawResult);
  if (result.op !== 'count') {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.RequestFailed,
      `Store result for op ${result.op} has no groups`
    );
  }
  const groups = new Map<string, CountGroupEntry>();
  for (const group of result.groups) {
    if (group.key === null) continue;
    groups.set(group.key, { count: group.count, max: group.max ?? undefined });
  }
  return groups;
}

/** Returns the lexicographically-latest ISO timestamp, ignoring undefineds. */
function latestIso(...values: (string | undefined)[]): string | undefined {
  let latest: string | undefined;
  for (const value of values) {
    if (value !== undefined && (latest === undefined || value > latest)) {
      latest = value;
    }
  }
  return latest;
}

function stitchActivity(
  row: ActivityWireRow,
  change: { title: string; description: string } | undefined
): ActivityRow {
  return {
    ...row,
    changeTitle: change?.title ?? '',
    changeDescription: change?.description ?? '',
  };
}

/** Every row of a paged list, loading pages until one comes back short. */
export async function listAllPages<T>(
  pageSize: number,
  loadPage: (offset: number) => Promise<T[]>
): Promise<T[]> {
  const rows: T[] = [];
  while (true) {
    const page = await loadPage(rows.length);
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

function storeError(
  code: SoftwareFactoryStoreErrorCode,
  message: string
): SoftwareFactoryStoreError {
  return new SoftwareFactoryStoreError(code, message);
}

/**
 * Every row from `cursor` on, following `nextCursor` until a page has none.
 * A server that predates cursors never returns one, so this reads its single
 * page. A server that hands back the cursor it was sent would never advance,
 * so that fails instead of looping.
 */
export async function readAllPages<T>(
  loadPage: (after: string | undefined) => Promise<ListPage<T>>,
  cursor?: string
): Promise<T[]> {
  const rows: T[] = [];
  let next = cursor;
  do {
    const page = await loadPage(next);
    if (page.nextCursor !== undefined && page.nextCursor === next) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.RequestFailed,
        'Store list returned the cursor it was sent and cannot advance'
      );
    }
    rows.push(...page.rows);
    next = page.nextCursor;
  } while (next !== undefined);
  return rows;
}

interface ReviewActivityConfig {
  approvalDetail: string;
  approvalFollowUpKind: SoftwareFactoryActivityKind;
  eventSubject: string;
  reviewRequestDetail: string;
  revisionFollowUpKind: SoftwareFactoryActivityKind;
}

function getReviewActivityConfig(
  kind: SoftwareFactoryActivityKind
): ReviewActivityConfig {
  switch (kind) {
    case SoftwareFactoryActivityKind.ChangeReview:
      return {
        approvalDetail: 'Investigation queued for a worker.',
        approvalFollowUpKind: SoftwareFactoryActivityKind.Investigation,
        eventSubject: 'Change',
        reviewRequestDetail:
          'Review the proposed change in the inbox before investigation begins.',
        revisionFollowUpKind: SoftwareFactoryActivityKind.ChangeReview,
      };
    case SoftwareFactoryActivityKind.Investigation:
      return {
        approvalDetail: 'Implementation queued for a worker.',
        approvalFollowUpKind: SoftwareFactoryActivityKind.Implementation,
        eventSubject: 'Investigation',
        reviewRequestDetail:
          'Review the investigation in the inbox to approve, decline, or send it back with a comment.',
        revisionFollowUpKind: SoftwareFactoryActivityKind.Investigation,
      };
    default:
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        `Activity kind ${kind} does not support review resolution`
      );
  }
}

function getInitialActivityKind(
  workstream: Pick<WorkstreamRow, 'requireChangeApproval'>
): SoftwareFactoryActivityKind {
  return workstream.requireChangeApproval
    ? SoftwareFactoryActivityKind.ChangeReview
    : SoftwareFactoryActivityKind.Investigation;
}

function buildFollowUpActivity(
  activity: Pick<ActivityRow, 'changeId' | 'id' | 'workstreamId'>,
  kind: SoftwareFactoryActivityKind
): Row {
  return {
    changeId: activity.changeId,
    workstreamId: activity.workstreamId,
    kind,
    parentActivityId: activity.id,
  };
}

/** Change statuses a person can reopen: the ones discarding a change leaves. */
const REOPENABLE_CHANGE_STATUSES: SoftwareFactoryChangeStatus[] = [
  SoftwareFactoryChangeStatus.Skipped,
  SoftwareFactoryChangeStatus.Declined,
];

/**
 * Duplicates and split changes stay closed because other changes carry their
 * work; merged and closed pull requests have no discard to undo.
 */
const REOPENABLE_CLOSE_REASONS: SoftwareFactoryChangeCloseReason[] = [
  SoftwareFactoryChangeCloseReason.Declined,
  SoftwareFactoryChangeCloseReason.Retired,
  SoftwareFactoryChangeCloseReason.WorkerCanceled,
];

/** Whether {@link SoftwareFactoryStore.reopenChange} accepts this change. */
export function isReopenableChange(
  change: Pick<ChangeRow, 'closeReason' | 'status'>
): boolean {
  return (
    REOPENABLE_CHANGE_STATUSES.includes(change.status) &&
    (change.closeReason === undefined ||
      REOPENABLE_CLOSE_REASONS.includes(change.closeReason))
  );
}

/** Whether {@link SoftwareFactoryStore.markChangePrReopened} accepts this change. */
export function isPrReopenableChange(
  change: Pick<ChangeRow, 'closeReason' | 'status'>
): boolean {
  return (
    change.status === SoftwareFactoryChangeStatus.Implemented ||
    isPrClosedChange(change)
  );
}

/**
 * Two sweeps describing the same pull-request state must produce the same
 * stored fingerprint, or the unchanged-PR guard never fires. JSON input is
 * re-serialized with sorted keys; anything else is compared as trimmed text.
 */
function canonicalizeFingerprint(fingerprint: string): string {
  const trimmed = fingerprint.trim();
  let parsed: JsonValue;
  try {
    parsed = parseJsonValue(trimmed);
  } catch (error) {
    if (error instanceof SyntaxError) return trimmed;
    throw error;
  }
  return canonicalJsonStringify(parsed) ?? trimmed;
}

function isTerminalActivityStatus(
  status: SoftwareFactoryActivityStatus
): boolean {
  return (
    status === SoftwareFactoryActivityStatus.Completed ||
    status === SoftwareFactoryActivityStatus.Failed ||
    status === SoftwareFactoryActivityStatus.Canceled
  );
}

/**
 * Workers act on this message directly. The pool can mark an activity failed
 * while its worker is still running (its session looked dead), and a failed
 * activity stays updatable, so finished work must be re-applied rather than
 * dropped; a settled activity was already reported by someone else.
 */
function staleActivityMessage(
  actual: SoftwareFactoryActivityStatus,
  expected: SoftwareFactoryActivityStatus | undefined
): string {
  const mismatch = `Activity status ${actual} did not match expected status ${String(expected)}`;
  switch (actual) {
    case SoftwareFactoryActivityStatus.Failed:
      return `${mismatch}: the pool gave up on this session while it worked, so repeat the update with --expected-status failed`;
    case SoftwareFactoryActivityStatus.Completed:
    case SoftwareFactoryActivityStatus.Canceled:
      return `${mismatch}: the activity is already settled, so stop without updating it again`;
    default:
      return mismatch;
  }
}

type StewardHistoryEntry = Pick<
  ActivityRow,
  'completedAt' | 'fingerprint' | 'outcome' | 'status' | 'updatedAt'
>;

/**
 * A pass that only reran a check, or failed outright, left the PR as it found
 * it; running it again against the same fingerprint is a retry.
 */
function isStewardRetry(activity: StewardHistoryEntry): boolean {
  return (
    activity.status === SoftwareFactoryActivityStatus.Failed ||
    (activity.status === SoftwareFactoryActivityStatus.Completed &&
      activity.outcome === SoftwareFactoryStewardOutcome.Rerun)
  );
}

/**
 * Counts retries at the head of a newest-first steward history that all saw
 * `fingerprint`. The count stops at the first pass that saw a different PR
 * state or did something other than retry, so a fix or a human push resets it.
 */
function countConsecutiveStewardRetries(
  history: StewardHistoryEntry[],
  fingerprint: string
): number {
  let retries = 0;
  for (const entry of history) {
    if (entry.fingerprint !== fingerprint || !isStewardRetry(entry)) break;
    retries++;
  }
  return retries;
}

/**
 * Decides whether another steward pass on a change can accomplish anything.
 * `history` is the change's steward activities, newest first. Without a
 * fingerprint only the live-pass rule applies, which keeps a sweep generated
 * before fingerprints existed working. The live-pass rule here is advisory:
 * the database's `uq_activities_live_steward` index is what makes it hold
 * under concurrent sweeps.
 */
function evaluateStewardGuard(
  history: StewardHistoryEntry[],
  fingerprint: string | undefined,
  now: number
): SoftwareFactoryStoreError | undefined {
  const live = history.find(
    (entry) =>
      entry.status === SoftwareFactoryActivityStatus.Pending ||
      entry.status === SoftwareFactoryActivityStatus.InProgress
  );
  if (live) {
    return storeError(
      SoftwareFactoryStoreErrorCode.StewardAlreadyLive,
      `A steward pass is already ${live.status} on this change`
    );
  }
  if (fingerprint === undefined) return undefined;
  const latest = history[0];
  if (latest === undefined || latest.fingerprint !== fingerprint) {
    return undefined;
  }
  if (
    latest.status === SoftwareFactoryActivityStatus.Completed &&
    (latest.outcome === SoftwareFactoryStewardOutcome.NoActionHumanGate ||
      latest.outcome === SoftwareFactoryStewardOutcome.NoActionBlocked)
  ) {
    return storeError(
      SoftwareFactoryStoreErrorCode.StewardPrUnchanged,
      `The pull request has not changed since the last steward pass found nothing to do (${latest.outcome})`
    );
  }
  if (!isStewardRetry(latest)) return undefined;
  const retries = countConsecutiveStewardRetries(history, fingerprint);
  if (retries >= STEWARD_RETRY_MAX_ATTEMPTS) {
    return storeError(
      SoftwareFactoryStoreErrorCode.StewardRetriesExhausted,
      `${retries} steward retries have run against this pull-request state; a human has to look`
    );
  }
  const backoffMs = STEWARD_RETRY_BACKOFF_BASE_MS * 2 ** (retries - 1);
  const lastFinishedAt = Date.parse(latest.completedAt ?? latest.updatedAt);
  const retryAt = lastFinishedAt + backoffMs;
  if (Number.isFinite(retryAt) && now < retryAt) {
    return new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.StewardBackoff,
      `Steward retry ${retries} of ${STEWARD_RETRY_MAX_ATTEMPTS} ran against this pull-request state; the next retry is allowed at ${new Date(retryAt).toISOString()}`,
      { retryAt: new Date(retryAt).toISOString() }
    );
  }
  return undefined;
}

/**
 * Refuses a write that queues work for a workstream nothing will claim: both
 * execution engines (the local worker pool and the hosted activity
 * coordinator) only claim activities for an `active` workstream, so a review
 * resolution or retry recorded on any other state reports success and then
 * stalls until someone resumes it. Declining is refused too: work on an
 * inactive workstream is read-only rather than selectively actionable, and a
 * decline recorded here is a decision nobody acted on.
 */
function requireActiveWorkstream(workstream: WorkstreamRow): void {
  if (workstream.state === SoftwareFactoryWorkstreamState.Active) return;
  throw storeError(
    SoftwareFactoryStoreErrorCode.WorkstreamNotActive,
    `Workstream is ${workstream.state}; review actions are unavailable`
  );
}

interface AttachEventCopy {
  detail: string;
  severity: SoftwareFactoryEventSeverity;
}

/**
 * Inbox copy for evidence attached to a change still open to it. Each arm names
 * a move the change's current status actually offers: a `pending` change
 * re-reads its linked signals when a worker next claims it and needs nobody; a
 * `failed` one has no review to send back, only a retry; anything else was
 * specified, reviewed, or implemented before this evidence existed, so the human
 * decides whether the change still describes the whole problem. The store
 * writes this before the backend decides how to respond to adds evidence, so
 * that arm describes the possible responses conditionally and stays info; each
 * response that happens records its own event.
 */
function getAttachEventCopy(
  status: SoftwareFactoryChangeStatus,
  evidenceKind: SoftwareFactorySignalEvidenceKind
): AttachEventCopy {
  if (status === SoftwareFactoryChangeStatus.Pending) {
    return {
      detail:
        'The next worker run on this change reads the new evidence with the rest of its linked signals. No action is needed unless the change itself now describes the wrong problem.',
      severity: SoftwareFactoryEventSeverity.Info,
    };
  }
  if (status === SoftwareFactoryChangeStatus.Failed) {
    return {
      detail:
        'This change failed, and new evidence has since arrived. Retrying it queues a fresh run that reads the new evidence with the rest of its linked signals; if the evidence changes what the work should be, revise or split the change instead.',
      severity: SoftwareFactoryEventSeverity.Warning,
    };
  }
  if (evidenceKind === SoftwareFactorySignalEvidenceKind.Repeat) {
    return {
      detail:
        'Triage marked this evidence as a repeat of what the change already has, so nothing was started. It counts toward the change, and later workers on it can read it.',
      severity: SoftwareFactoryEventSeverity.Info,
    };
  }
  return {
    detail:
      'Triage marked this evidence as adding information the change did not have. Software Factory acts on it when it can: a running worker is sent it, a specification awaiting review is sent back for revision (once between human reviews), and an open pull request gets a revision pass, each recorded as its own event. If none of these applies, nothing starts now, and later runs on this change read it with its other signals. Open the change if the evidence changes what the work should be.',
    severity: SoftwareFactoryEventSeverity.Info,
  };
}

/**
 * How much unread history a single change may accumulate before automation may
 * rewrite it again. Only revising is capped, because it is the one triage verb
 * that leaves the change open and can therefore be applied to the same change
 * over and over. Retiring and splitting close it, and `requireOpenChange`
 * already refuses a second attempt, so capping those would only take away the
 * automated way out of a change that has piled up — leaving a hard delete as
 * the only exit, which is the outcome the triage verbs exist to avoid.
 *
 * The cap clears itself: reading the change's events in the inbox restores the
 * headroom, so a human looking at the pile is what lets automation continue.
 */
const MAX_UNREAD_CHANGE_INTERVENTIONS = 5;

/**
 * `SoftwareFactoryEventCreateSchema` caps `detail` at 50000, and a superseded
 * description may be that long on its own, so quoting one verbatim can push a
 * whole batch into `bad_request`. The budget is per quoted field rather than for
 * the assembled string: a detail here quotes at most three of them around fixed
 * copy, so the worst case stays an order of magnitude inside the cap. The caller
 * gets the untruncated text back in the result for an exact diff.
 *
 * A worker's `result`/`error` needs the same budget for a harsher reason: the
 * activity columns cap them at 100000, twice what an event `detail` accepts, and
 * the event that narrates the outcome always shares a batch with the activity
 * update that settles it — and, in every branch but a failed steward pass, with
 * a change update too. An overlong result would fail the whole batch, so the
 * worker could never record its own outcome: the activity would stay running and
 * the change (where one is being moved) would stay `in_progress` forever. The
 * narration is budgeted so both rows keep the full text.
 */
const EVENT_DETAIL_QUOTE_BUDGET = 4000;

function quoteForEventDetail(value: string): string {
  const collapsed = value.trim();
  if (collapsed.length <= EVENT_DETAIL_QUOTE_BUDGET) return collapsed;
  return `${collapsed.slice(0, EVENT_DETAIL_QUOTE_BUDGET)}… (truncated)`;
}

/**
 * `SoftwareFactoryEventCreateSchema` caps a `title` at 500, the same length a
 * change title may use in full, so prefixing one with what happened overflows
 * the cap and rejects the whole batch. Truncating instead of refusing is what
 * keeps a maximally-titled change attachable, revisable, retirable and
 * splittable; the untruncated title stays on the change itself.
 */
const EVENT_TITLE_BUDGET = 500;

export function eventTitle(prefix: string, changeTitle: string): string {
  const title = `${prefix}${changeTitle}`;
  if (title.length <= EVENT_TITLE_BUDGET) return title;
  // Dropping a trailing lone high surrogate keeps the cut from landing inside a
  // character; the ellipsis is one UTF-16 unit, so the result is never over.
  const kept = title
    .slice(0, EVENT_TITLE_BUDGET - 1)
    .replace(/[\uD800-\uDBFF]$/, '');
  return `${kept}…`;
}

/**
 * Every triage verb records why it acted. An empty reason produces a trail entry
 * that says a change was rewritten and nothing about why, which is the one thing
 * the trail exists for, so it is refused here rather than at each caller: the
 * CLI, the daemon and any later API route then cannot each decide differently.
 */
function requireReason(reason: string, action: string): string {
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    throw storeError(
      SoftwareFactoryStoreErrorCode.InvalidStateTransition,
      `A reason is required when ${action} a change`
    );
  }
  return trimmed;
}

const TEAM_NOT_FOUND_FALLBACK = 'Team not found';
const TEAM_CYCLE_FALLBACK = 'Cannot set parent team: this would create a cycle';

/**
 * Maps a non-2xx Software Factory REST response to a typed store error.
 * Dedicated resources override the default team-oriented 404/409 codes, so
 * the fallback message (used only when the response carries no `detail`)
 * must key off the code rather than always narrating a team conflict.
 */
function restError(
  detail: string | undefined,
  status: number,
  notFoundCode = SoftwareFactoryStoreErrorCode.TeamNotFound,
  conflictCode = SoftwareFactoryStoreErrorCode.TeamCycleDetected
): SoftwareFactoryStoreError {
  if (status === 404) {
    return storeError(
      notFoundCode,
      detail ??
        (notFoundCode === SoftwareFactoryStoreErrorCode.TeamNotFound
          ? TEAM_NOT_FOUND_FALLBACK
          : 'Software Factory resource not found')
    );
  }
  if (status === 409) {
    return storeError(
      conflictCode,
      detail ??
        (conflictCode === SoftwareFactoryStoreErrorCode.TeamCycleDetected
          ? TEAM_CYCLE_FALLBACK
          : 'Software Factory request conflicted')
    );
  }
  return new SoftwareFactoryStoreError(
    SoftwareFactoryStoreErrorCode.RequestFailed,
    detail ?? `Software Factory request failed (${status})`
  );
}

function isStoreErrorCode(
  error: unknown,
  code: SoftwareFactoryStoreErrorCode
): boolean {
  return error instanceof SoftwareFactoryStoreError && error.code === code;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Bounds one claim call; stranded activities left over go on later polls. */
const MAX_ORPHANED_CLAIM_SKIPS = 20;

/** Copies `keys` from `input` into `data`, skipping undefined values. */
function pick<T extends object>(input: T, keys: (keyof T)[]): Row {
  const data: Row = {};
  for (const key of keys) {
    const value = input[key];
    if (value !== undefined) {
      data[String(key)] = value;
    }
  }
  return data;
}

/**
 * The writes that hand a change back to a person at the step its `anchor`
 * activity reached: a reviewable result waits for review again, a failed run
 * is failed again, queued work stays queued, and a pull request returns to
 * `implemented` for the steward. With no result to anchor on, the change's
 * own text waits for approval as a proposal, the same shape the
 * proposed-change gate creates.
 *
 * The change update is always the last operation and is a compare-and-set
 * from `fromStatuses`; restoring a review is guarded on the anchor still
 * being completed. Both `require` a row, so a racing writer fails the batch.
 */
function buildHandBackOperations({
  anchor,
  change,
  fromStatuses,
}: {
  anchor: ActivityWireRow | undefined;
  change: ChangeRow;
  fromStatuses: SoftwareFactoryChangeStatus[];
}): SoftwareFactoryStoreOperation[] {
  const updateChange = (data: Row): SoftwareFactoryStoreOperation => ({
    op: 'update',
    entity: 'changes',
    where: { id: change.id, status: { in: fromStatuses } },
    data: { ...data, closeReason: null, closedBy: null },
    require: true,
  });
  const awaitReview = updateChange({
    status: SoftwareFactoryChangeStatus.InReview,
    error: null,
    completedAt: null,
  });

  if (
    anchor?.status === SoftwareFactoryActivityStatus.Completed &&
    (anchor.kind === SoftwareFactoryActivityKind.ChangeReview ||
      anchor.kind === SoftwareFactoryActivityKind.Investigation)
  ) {
    if (anchor.reviewStatus === SoftwareFactoryReviewStatus.Awaiting) {
      return [awaitReview];
    }
    return [
      {
        op: 'update',
        entity: 'activities',
        where: {
          id: anchor.id,
          status: SoftwareFactoryActivityStatus.Completed,
        },
        data: {
          reviewStatus: SoftwareFactoryReviewStatus.Awaiting,
          reviewComment: null,
          reviewedAt: null,
          reviewerId: null,
        },
        require: true,
      },
      awaitReview,
    ];
  }
  if (anchor?.status === SoftwareFactoryActivityStatus.Pending) {
    return [
      updateChange({
        status: SoftwareFactoryChangeStatus.Pending,
        error: null,
        completedAt: null,
      }),
    ];
  }
  if (anchor?.status === SoftwareFactoryActivityStatus.Failed) {
    return [
      updateChange({
        status: SoftwareFactoryChangeStatus.Failed,
        error: anchor.error ?? null,
      }),
    ];
  }
  if (
    anchor?.kind === SoftwareFactoryActivityKind.Implementation ||
    anchor?.kind === SoftwareFactoryActivityKind.Steward
  ) {
    return [
      updateChange({
        status: SoftwareFactoryChangeStatus.Implemented,
        error: null,
        completedAt: null,
      }),
    ];
  }
  return [
    {
      op: 'create',
      entity: 'activities',
      data: [
        {
          changeId: change.id,
          workstreamId: change.workstreamId,
          kind: SoftwareFactoryActivityKind.ChangeReview,
          status: SoftwareFactoryActivityStatus.Completed,
          reviewStatus: SoftwareFactoryReviewStatus.Awaiting,
          result: change.description,
          completedAt: nowIso(),
        },
      ],
    },
    awaitReview,
  ];
}

/**
 * The hand-back batches guard every row they rewrite with `require`, so any
 * require failure means another writer moved the change or activity first.
 */
function isAnyRequireFailed(error: unknown): boolean {
  return (
    error instanceof SoftwareFactoryStoreBatchError &&
    error.opCode === SoftwareFactoryStoreOpErrorCode.RequireFailed
  );
}

/**
 * The list route hides webhook- and chain-triggered automations from clients
 * that do not opt in (older clients would crash on the unknown trigger type).
 * Workstream cleanup must see every linked automation, whatever started it,
 * so it always opts in.
 */
const AUTOMATION_LIST_COMPAT_QUERY =
  'includeWebhookTriggers=true&includeAutomationTriggers=true';

/** Stages whose checkpoint carries the previous stage's output for the chat. */
const CREATION_REVIEW_STAGES = [
  SoftwareFactoryCreationStage.Triage,
  SoftwareFactoryCreationStage.Worker,
  SoftwareFactoryCreationStage.Review,
] as const;

/** Whether a checkpoint is the one a `creation-stage` triage/worker/review report wrote. */
export function isCreationReviewCheckpoint(
  progress: Pick<SoftwareFactoryCreationProgress, 'step' | 'status'>
): boolean {
  return CREATION_REVIEW_STAGES.some((stage) => {
    const target = CREATION_STAGE_TARGETS[stage];
    return target.step === progress.step && target.status === progress.status;
  });
}

/**
 * The journal scope a workstream's creation session writes to. Event IDs derive
 * from it, so every journal writer must build the scope here.
 */
function creationScopeOf(
  workstream: WorkstreamRow
): SoftwareFactoryCreationScope | undefined {
  if (!workstream.creationSessionId) return undefined;
  return SoftwareFactoryCreationScopeSchema.parse({
    workstreamId: workstream.id,
    requestId: workstream.id,
    sessionId: workstream.creationSessionId,
  });
}

export class SoftwareFactoryStore {
  private readonly fetchFn: SfStoreFetch;

  constructor(fetchFn: SfStoreFetch) {
    this.fetchFn = fetchFn;
  }

  private async batch(
    operations: SoftwareFactoryStoreOperation[],
    signal?: AbortSignal
  ): Promise<SoftwareFactoryStoreResult[]> {
    const body = JSON.stringify({ operations });
    const send = (connection: { keepalive?: false }) =>
      this.fetchFn(STORE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        ...(signal && { signal }),
        ...connection,
      });
    // A write can commit even when its response is lost, so only a batch of
    // reads is safe to send twice.
    const response = operations.every(isReadOperation)
      ? await retryOnceOnClosedSocket(send)
      : await send({});
    if (!response.ok) {
      throw buildBatchError(
        await extractSoftwareFactoryErrorDetail(response),
        response.status
      );
    }
    const data: SoftwareFactoryStoreResponse = await response.json();
    return data.results;
  }

  /**
   * Calls a non-batch Software Factory REST endpoint and validates its JSON
   * response against `schema`. On a non-2xx response, throws a
   * `SoftwareFactoryStoreError` carrying the mapped domain code.
   */
  private async request<T>(
    endpoint: string,
    init: { method: string; body?: unknown },
    schema: ZodType<T>,
    notFoundCode?: SoftwareFactoryStoreErrorCode,
    conflictCode?: SoftwareFactoryStoreErrorCode
  ): Promise<T> {
    const response = await this.fetchFn(endpoint, {
      method: init.method,
      headers: { 'Content-Type': 'application/json' },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    });
    if (!response.ok) {
      throw restError(
        await extractSoftwareFactoryErrorDetail(response),
        response.status,
        notFoundCode,
        conflictCode
      );
    }
    return schema.parse(await response.json());
  }

  // ── Workstreams ──────────────────────────────────────────────────────────

  async createDraft(input: SoftwareFactoryDraftCreateRequest) {
    return await this.request(
      '/api/v1/software-factory/drafts',
      { method: 'POST', body: input },
      SoftwareFactoryDraftCreateResponseSchema,
      SoftwareFactoryStoreErrorCode.WorkstreamNotFound,
      SoftwareFactoryStoreErrorCode.CreationScopeMismatch
    );
  }

  async getDraftContext(workstreamId: string) {
    try {
      const result = await this.request(
        `/api/v1/software-factory/drafts/${encodeURIComponent(workstreamId)}`,
        { method: 'GET' },
        SoftwareFactoryDraftContextResponseSchema,
        SoftwareFactoryStoreErrorCode.WorkstreamNotFound
      );
      return result.context;
    } catch (error) {
      // Older backends have no draft-context endpoint. A context-less read is
      // still useful for legacy workstreams; auth and transport failures aren't.
      if (
        isStoreErrorCode(
          error,
          SoftwareFactoryStoreErrorCode.WorkstreamNotFound
        )
      ) {
        return null;
      }
      throw error;
    }
  }

  async updateDraftDri(
    workstreamId: string,
    patch: SoftwareFactoryDraftDriPatch
  ) {
    return await this.request(
      `/api/v1/software-factory/drafts/${encodeURIComponent(workstreamId)}`,
      { method: 'PATCH', body: patch },
      SoftwareFactoryDraftContextResponseSchema,
      SoftwareFactoryStoreErrorCode.WorkstreamNotFound,
      SoftwareFactoryStoreErrorCode.StaleStatus
    );
  }

  /**
   * Titles are prose, and the web composer derives one from the first six words
   * of the goal, so two workstreams started from the same prompt produce
   * byte-identical slugs. `uq_workstreams_org_slug` rejects the second, which
   * reaches the user as an opaque constraint violation, so a *derived* slug
   * disambiguates itself. A caller-supplied slug is never rewritten: asking for
   * a specific slug that is already taken is a real error.
   */
  async createWorkstream(input: CreateWorkstreamInput): Promise<WorkstreamRow> {
    if (input.slug !== undefined) {
      return this.insertWorkstream(input, normalizeProvidedSlug(input.slug));
    }

    return withSlugCollisionRetry(buildSlug(input.title), (slug) =>
      this.insertWorkstream(input, slug)
    );
  }

  private async insertWorkstream(
    input: CreateWorkstreamInput,
    slug: string
  ): Promise<WorkstreamRow> {
    const [result] = await this.batch([
      {
        op: 'create',
        entity: 'workstreams',
        data: [
          {
            slug,
            ...pick(input, [
              'id',
              'title',
              'goal',
              'icon',
              'userId',
              'owningTeamId',
              'missionId',
              'createdByOperatorUserId',
              'creationSessionId',
              'machineId',
              'executionTemplateId',
              'connectors',
              'repos',
              'workerConcurrency',
              'stewardConcurrency',
              'taskLimit',
              'specLimit',
              'prLimit',
              'requireChangeApproval',
              'requireApproval',
              'autoMerge',
              'reviewers',
              'skillsTemplateVersion',
            ]),
          },
        ],
      },
    ]);
    return requiredRowOf(SoftwareFactoryWorkstreamSchema, result);
  }

  async getWorkstream(idOrSlug: string): Promise<WorkstreamRow | undefined> {
    const [result] = await this.batch([
      { op: 'get', entity: 'workstreams', where: workstreamWhere(idOrSlug) },
    ]);
    return rowOf(SoftwareFactoryWorkstreamSchema, result);
  }

  /** Resolves an id-or-slug to the workstream row or throws `workstream_not_found`. */
  private async requireWorkstream(idOrSlug: string): Promise<WorkstreamRow> {
    const workstream = await this.getWorkstream(idOrSlug);
    if (!workstream) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.WorkstreamNotFound,
        'Workstream not found'
      );
    }
    return workstream;
  }

  async listWorkstreams(filter?: {
    state?: SoftwareFactoryWorkstreamState;
    /** Only return workstreams owned by this user. */
    userId?: string;
    limit?: number;
    offset?: number;
    /** Also return soft-deleted rows (host-side artifact GC). */
    includeDeleted?: boolean;
  }): Promise<WorkstreamRow[]> {
    const where: SoftwareFactoryStoreWhere = {
      ...(filter?.state !== undefined && { state: filter.state }),
      ...(filter?.userId !== undefined && { userId: filter.userId }),
    };
    const [result] = await this.batch([
      {
        op: 'list',
        entity: 'workstreams',
        ...(Object.keys(where).length > 0 && { where }),
        ...(filter?.includeDeleted !== undefined && {
          includeDeleted: filter.includeDeleted,
        }),
        orderBy: { column: 'createdAt', direction: 'desc' },
        ...(filter?.limit !== undefined && { limit: filter.limit }),
        ...(filter?.offset !== undefined && { offset: filter.offset }),
      },
    ]);
    return rowsOf(SoftwareFactoryWorkstreamSchema, result);
  }

  /**
   * Reads durable creation UI state independently of the ordinary event feed.
   * The bounded identity filter cannot be displaced by unrelated run events.
   */
  async getCreationProgress(
    input: SoftwareFactoryCreationScope
  ): Promise<SoftwareFactoryCreationProgress | undefined> {
    return (await this.getCreationJournal(input)).progress;
  }

  async getCreationJournal(
    input: SoftwareFactoryCreationScope
  ): Promise<SoftwareFactoryCreationJournal> {
    const scope = SoftwareFactoryCreationScopeSchema.parse(input);
    await this.requireCreationWorkstream(scope);
    return await this.readCreationJournal(scope);
  }

  /**
   * Hydrates a checkpoint's exact IDs, never a workstream-wide list, for
   * display. Artifacts that are missing or belong to another workstream are
   * left out rather than failing the review.
   */
  async getCreationReview(progress: SoftwareFactoryCreationProgress) {
    if (!isCreationReviewCheckpoint(progress)) return undefined;
    const artifactIds = [
      ...new Map(
        progress.artifacts.map((artifact) => [
          `${artifact.kind}:${artifact.id}`,
          artifact,
        ])
      ).values(),
    ];
    const idsOf = (kind: 'signal' | 'change' | 'activity') =>
      artifactIds
        .filter((artifact) => artifact.kind === kind)
        .map(({ id }) => id);
    const signalIds = idsOf('signal');
    const changeIds = idsOf('change');
    const activityIds = idsOf('activity');
    const listOf = (
      entity: 'signals' | 'changes' | 'activities',
      ids: string[]
    ): SoftwareFactoryStoreOperation => ({
      op: 'list',
      entity,
      where: { workstreamId: progress.workstreamId, id: { in: ids } },
      limit: ids.length,
    });
    const operations = [
      ...(signalIds.length > 0 ? [listOf('signals', signalIds)] : []),
      ...(changeIds.length > 0 ? [listOf('changes', changeIds)] : []),
      ...(activityIds.length > 0 ? [listOf('activities', activityIds)] : []),
    ];
    const results = operations.length > 0 ? await this.batch(operations) : [];
    let resultIndex = 0;
    const nextResult = (ids: string[]) =>
      ids.length > 0 ? results[resultIndex++] : undefined;
    const signalResult = nextResult(signalIds);
    const changeResult = nextResult(changeIds);
    const activityResult = nextResult(activityIds);
    const belongs = (item: { workstreamId: string }) =>
      item.workstreamId === progress.workstreamId;
    const signals = new Map(
      (signalResult ? rowsOf(SoftwareFactorySignalSchema, signalResult) : [])
        .filter(belongs)
        .map((item) => [item.id, item])
    );
    const changes = new Map(
      (changeResult ? rowsOf(SoftwareFactoryChangeSchema, changeResult) : [])
        .filter(belongs)
        .map((item) => [item.id, item])
    );
    const activities = new Map(
      (activityResult
        ? rowsOf(SoftwareFactoryActivitySchema, activityResult)
        : []
      )
        .filter(belongs)
        .map((item) => [item.id, item])
    );
    const artifacts = artifactIds.flatMap(
      ({ kind, id }): SoftwareFactoryCreationReview['artifacts'] => {
        if (kind === 'signal') {
          const item = signals.get(id);
          return item?.displayNumber !== undefined
            ? [{ kind, item: { ...item, displayNumber: item.displayNumber } }]
            : [];
        }
        if (kind === 'change') {
          const item = changes.get(id);
          return item?.displayNumber !== undefined
            ? [{ kind, item: { ...item, displayNumber: item.displayNumber } }]
            : [];
        }
        if (kind === 'activity') {
          const item = activities.get(id);
          return item ? [{ kind, item }] : [];
        }
        return [];
      }
    );
    return SoftwareFactoryCreationReviewSchema.parse({
      progress,
      artifacts: artifacts.slice(
        0,
        SOFTWARE_FACTORY_CREATION_REVIEW_MAX_ARTIFACTS
      ),
    });
  }

  private async requireCreationWorkstream(
    scope: SoftwareFactoryCreationScope
  ): Promise<WorkstreamRow> {
    const workstream = await this.requireWorkstream(scope.workstreamId);
    if (workstream.creationSessionId !== scope.sessionId) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.CreationScopeMismatch,
        'This workstream belongs to a different creation session'
      );
    }
    return workstream;
  }

  private async readCreationJournal(
    scope: SoftwareFactoryCreationScope
  ): Promise<SoftwareFactoryCreationJournal> {
    const ids = creationEventIds(scope);
    const [result] = await this.batch([
      {
        op: 'list',
        entity: 'events',
        where: { workstreamId: scope.workstreamId, id: { in: ids } },
        limit: ids.length,
      },
    ]);
    return readCreationJournal(
      scope,
      rowsOf(SoftwareFactoryEventSchema, result)
    );
  }

  /**
   * Compare-and-appends one immutable checkpoint. It never activates a
   * workstream, resolves a review, or dispatches a run.
   */
  async reportCreationProgress(
    rawInput: SoftwareFactoryCreationProgressInput
  ): Promise<SoftwareFactoryCreationProgress> {
    const input = SoftwareFactoryCreationProgressInputSchema.parse(rawInput);
    // Progress is display-only, so the reporter's creation session is not
    // checked against the workstream's; only the workstream state is.
    const workstream = await this.requireWorkstream(input.workstreamId);
    const isActivationCompletion =
      input.step === SoftwareFactoryCreationStep.Activation &&
      input.status === SoftwareFactoryCreationStatus.Complete &&
      input.outcome === undefined &&
      (workstream.state === SoftwareFactoryWorkstreamState.Active ||
        workstream.state === SoftwareFactoryWorkstreamState.Paused);
    if (
      workstream.state !== SoftwareFactoryWorkstreamState.Draft &&
      !isActivationCompletion
    ) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        'Only a draft workstream can report setup progress; an active or paused workstream can only complete activation'
      );
    }
    const { progress: previous } = await this.readCreationJournal(input);
    const next = nextCreationProgress(previous, input);
    if (next === previous) return next;

    try {
      await this.batch([
        {
          op: 'update',
          entity: 'workstreams',
          where: { id: workstream.id, state: workstream.state },
          // Fence the observed state without invoking activation policy.
          // Rewriting the current value leaves the creation session unchanged.
          data: { creationSessionId: workstream.creationSessionId ?? null },
          require: true,
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              id: creationEventIds(input)[next.revision - 1],
              workstreamId: workstream.id,
              severity: SoftwareFactoryEventSeverity.Info,
              stage: SoftwareFactoryWorkstreamStage.System,
              title: SOFTWARE_FACTORY_CREATION_EVENT_TITLE,
              detail: JSON.stringify(next),
            },
          ],
        },
      ]);
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleCreationProgress,
          'The workstream’s state changed. Refresh before continuing.'
        );
      }
      if (
        error instanceof SoftwareFactoryStoreBatchError &&
        error.opCode === SoftwareFactoryStoreOpErrorCode.Conflict &&
        error.opIndex === 1
      ) {
        const { progress: current } = await this.readCreationJournal(input);
        if (
          current &&
          canonicalJsonStringify(current) === canonicalJsonStringify(next)
        ) {
          return current;
        }
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleCreationProgress,
          'Creation progress has changed. Read it again before continuing.'
        );
      }
      throw error;
    }
    return next;
  }

  /**
   * Moves this draft's creation journal to a coarse stage. The scope comes from
   * the workstream row, so the creation skill only names the stage.
   */
  async reportCreationStage(
    idOrSlug: string,
    stage: SoftwareFactoryCreationStage,
    options: {
      failed?: string;
      specification?: string;
      specificationActivityId?: string;
    } = {}
  ): Promise<SoftwareFactoryCreationProgress | undefined> {
    const workstream = await this.requireWorkstream(idOrSlug);
    const scope = creationScopeOf(workstream);
    if (!scope) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.CreationScopeMismatch,
        'This workstream has no creation session to report progress for'
      );
    }
    let { progress } = await this.readCreationJournal(scope);
    // Each stage shows what the previous test-run step produced: intake's
    // signals at triage, triage's changes at worker, and the changes with the
    // specification at review. The newest rows stand in for "this test run"
    // because a draft's test run is normally its only producer.
    const artifactEntity = options.failed
      ? undefined
      : stage === SoftwareFactoryCreationStage.Triage
        ? 'signals'
        : stage === SoftwareFactoryCreationStage.Worker ||
            stage === SoftwareFactoryCreationStage.Review
          ? 'changes'
          : undefined;
    let artifacts: SoftwareFactoryCreationProgress['artifacts'] = [];
    if (artifactEntity) {
      const [rows] = await this.batch([
        {
          op: 'list',
          entity: artifactEntity,
          where: { workstreamId: workstream.id },
          orderBy: { column: 'createdAt', direction: 'desc' },
          limit: SOFTWARE_FACTORY_CREATION_REVIEW_MAX_ARTIFACTS,
        },
      ]);
      artifacts =
        artifactEntity === 'signals'
          ? rowsOf(SoftwareFactorySignalSchema, rows).map(({ id }) => ({
              kind: 'signal' as const,
              id,
            }))
          : rowsOf(SoftwareFactoryChangeSchema, rows).map(({ id }) => ({
              kind: 'change' as const,
              id,
            }));
    }
    if (
      stage === SoftwareFactoryCreationStage.Review &&
      !options.failed &&
      options.specificationActivityId
    ) {
      artifacts = [
        { kind: 'activity' as const, id: options.specificationActivityId },
        ...artifacts,
      ].slice(0, SOFTWARE_FACTORY_CREATION_REVIEW_MAX_ARTIFACTS);
    }
    const checkpoints = planCreationStage({
      previous: progress,
      stage,
      ...(options.failed !== undefined ? { failed: options.failed } : {}),
      setupNodes:
        workstream.repos.length > 0
          ? ['intake', 'triage', 'worker', 'steward']
          : ['intake', 'triage', 'worker'],
      artifacts,
      ...(stage === SoftwareFactoryCreationStage.Review &&
      !options.failed &&
      options.specification
        ? { specification: options.specification }
        : {}),
    });
    for (const checkpoint of checkpoints) {
      progress = await this.reportCreationProgress({
        ...scope,
        ...checkpoint,
        expectedRevision: progress?.revision ?? 0,
      });
    }
    return progress;
  }

  /** Saves inline creation evidence without resolving reviews or queuing work. */
  async saveCreationSpecification(
    input: SaveCreationSpecificationInput
  ): Promise<ActivityRow> {
    if (!input.result.trim()) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidCreationProgress,
        'The creation specification must not be blank'
      );
    }
    const data = SoftwareFactoryActivityPatchSchema.parse({
      status: SoftwareFactoryActivityStatus.Completed,
      sessionId: input.creationSessionId,
      result: input.result,
      completedAt: nowIso(),
    });
    const workstream = await this.requireWorkstream(input.workstreamIdOrSlug);
    if (
      workstream.state !== SoftwareFactoryWorkstreamState.Draft ||
      workstream.creationSessionId !== input.creationSessionId
    ) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.CreationScopeMismatch,
        'Saving a creation specification requires this draft’s creation session'
      );
    }
    const change = await this.requireChange(input.changeId);
    if (change.workstreamId !== workstream.id) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.ChangeNotFound,
        'Change not found in this workstream'
      );
    }
    if (CLOSED_TO_EVIDENCE_CHANGE_STATUSES.includes(change.status)) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        'Cannot save a creation specification on a closed change'
      );
    }
    const id = uuidv5(
      `creation-specification:${input.creationSessionId}:${change.id}`,
      workstream.id
    );
    const identity = {
      id,
      workstreamId: workstream.id,
      changeId: change.id,
      kind: SoftwareFactoryActivityKind.Investigation,
      status: SoftwareFactoryActivityStatus.Completed,
      reviewStatus: null,
      parentActivityId: null,
      workerId: null,
    };
    const isCreationOwned = (activity: ActivityRow) =>
      activity.id === id &&
      activity.workstreamId === workstream.id &&
      activity.changeId === change.id &&
      activity.kind === identity.kind &&
      activity.status === identity.status &&
      activity.sessionId === input.creationSessionId &&
      activity.reviewStatus === undefined &&
      activity.parentActivityId === undefined &&
      activity.workerId === undefined &&
      activity.claimedAt === undefined;
    const readSaved = async () => {
      const [result] = await this.batch([
        { op: 'get', entity: 'activities', where: { id } },
      ]);
      const row = rowOf(SoftwareFactoryActivitySchema, result);
      return row ? stitchActivity(row, change) : undefined;
    };
    const existing = await readSaved();
    if (existing && !isCreationOwned(existing)) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.CreationScopeMismatch,
        'The investigation is not owned by this creation test'
      );
    }
    if (existing?.result === input.result) return existing;
    const operations: SoftwareFactoryStoreOperation[] = [
      {
        op: 'update',
        entity: 'workstreams',
        where: {
          id: workstream.id,
          state: SoftwareFactoryWorkstreamState.Draft,
          creationSessionId: input.creationSessionId,
        },
        data: { state: SoftwareFactoryWorkstreamState.Draft },
        require: true,
      },
      {
        op: 'update',
        entity: 'changes',
        where: {
          id: change.id,
          workstreamId: workstream.id,
          status: { notIn: CLOSED_TO_EVIDENCE_CHANGE_STATUSES },
        },
        data: {},
        require: true,
      },
    ];
    if (!existing) {
      operations.push({
        op: 'create',
        entity: 'activities',
        data: [
          {
            id,
            workstreamId: workstream.id,
            changeId: change.id,
            kind: SoftwareFactoryActivityKind.Investigation,
          },
        ],
      });
    }
    operations.push({
      op: 'update',
      entity: 'activities',
      // Activities have no `version` token (unlike `changes`), and `updatedAt`
      // cannot stand in for one: the API rounds it to milliseconds and the
      // backend filter compares the raw ISO string against a Date column. So a
      // revision re-asserts the creation-owned shape instead: a row that gained
      // a review, a parent, or a worker since the read above no longer matches.
      // The session and claim fields are not filterable; only this creation
      // session writes this id.
      where: existing
        ? identity
        : { ...identity, status: SoftwareFactoryActivityStatus.Pending },
      data,
      require: true,
    });
    try {
      const results = await this.batch(operations);
      return stitchActivity(
        requiredRowOf(
          SoftwareFactoryActivitySchema,
          results[results.length - 1]
        ),
        change
      );
    } catch (error) {
      if (isRequireFailed(error, 0) || isRequireFailed(error, 1)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          'The draft or change state changed before the specification was saved'
        );
      }
      if (
        isRequireFailed(error, operations.length - 1) ||
        isConflict(error, 2)
      ) {
        const current = await readSaved();
        if (
          current &&
          isCreationOwned(current) &&
          current.result === input.result
        )
          return current;
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          'The creation specification changed. Read it again before revising it.'
        );
      }
      throw error;
    }
  }

  /**
   * Ends an activated workstream's creation journal with the terminal
   * `activation` / `complete` checkpoint, whichever path activated it: the
   * creation chat, the workstream page, or a saved draft activated later.
   * A journal that already ends there is left alone, and a workstream with no
   * creation session has no journal to finish.
   */
  async recordCreationActivation(idOrSlug: string): Promise<void> {
    const workstream = await this.requireWorkstream(idOrSlug);
    const scope = creationScopeOf(workstream);
    if (!scope) return;
    // One retry absorbs a stage report or state change that lands between the
    // read and the append; a second conflict means the journal is still moving.
    for (let attempt = 1; ; attempt++) {
      const { progress } = await this.readCreationJournal(scope);
      if (
        progress?.step === SoftwareFactoryCreationStep.Activation &&
        progress.status === SoftwareFactoryCreationStatus.Complete &&
        progress.outcome === undefined
      ) {
        return;
      }
      try {
        await this.reportCreationProgress({
          ...scope,
          expectedRevision: progress?.revision ?? 0,
          step: SoftwareFactoryCreationStep.Activation,
          status: SoftwareFactoryCreationStatus.Complete,
          message: 'Workstream activated',
          artifacts: [],
        });
        return;
      } catch (error) {
        if (
          attempt === 1 &&
          isStoreErrorCode(
            error,
            SoftwareFactoryStoreErrorCode.StaleCreationProgress
          )
        ) {
          logWarn('[sf] Retrying creation activation after a stale journal', {
            workstreamId: workstream.id,
            reason: SoftwareFactoryStoreErrorCode.StaleCreationProgress,
          });
          continue;
        }
        throw error;
      }
    }
  }

  async updateWorkstream(
    idOrSlug: string,
    input: UpdateWorkstreamInput
  ): Promise<WorkstreamRow> {
    const workstream = await this.requireWorkstream(idOrSlug);
    const isStateTransition =
      input.state !== undefined && input.state !== workstream.state;

    if (isStateTransition && input.state !== undefined) {
      const allowed = VALID_WORKSTREAM_TRANSITIONS[workstream.state] ?? [];
      if (!allowed.includes(input.state)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.InvalidStateTransition,
          `Invalid workstream state transition from ${workstream.state} to ${input.state}`
        );
      }
    }

    // The slug is the workstream's folder name and route segment. Creation
    // scaffolds the directory only after the interview, so while the row is a
    // draft a rename touches nothing on disk; later it would orphan the files
    // and every path baked into the workstream's generated skills.
    const requestedSlug =
      input.slug === undefined ? undefined : normalizeProvidedSlug(input.slug);
    const nextSlug =
      requestedSlug === workstream.slug ? undefined : requestedSlug;
    if (
      nextSlug !== undefined &&
      workstream.state !== SoftwareFactoryWorkstreamState.Draft
    ) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidSlug,
        'A workstream slug can only be changed while the workstream is a draft'
      );
    }

    const data = pick(input, [
      'state',
      'owningTeamId',
      'missionId',
      'title',
      'goal',
      'icon',
      'creationSessionId',
      'machineId',
      'connectors',
      'repos',
      'workerConcurrency',
      'stewardConcurrency',
      'dashboardPort',
      'taskLimit',
      'specLimit',
      'prLimit',
      'dashboardUrl',
      'dashboardHtml',
      'requireChangeApproval',
      'requireApproval',
      'autoMerge',
      'reviewers',
      'skillsTemplateVersion',
      'skillsRegenerationPinned',
    ]);
    if (Object.keys(data).length === 0 && nextSlug === undefined) {
      return workstream;
    }

    // Linked remote automations are paused and resumed by the backend store
    // route after a state change commits, so the client never touches them.
    try {
      return nextSlug === undefined
        ? await this.writeWorkstreamUpdate(workstream.id, data)
        : await withSlugCollisionRetry(nextSlug, (slug) =>
            this.writeWorkstreamUpdate(workstream.id, { ...data, slug })
          );
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.WorkstreamNotFound,
          'Workstream not found'
        );
      }
      throw error;
    }
  }

  private async writeWorkstreamUpdate(
    id: string,
    data: Row
  ): Promise<WorkstreamRow> {
    const [result] = await this.batch([
      {
        op: 'update',
        entity: 'workstreams',
        where: { id },
        data,
        require: true,
      },
    ]);
    return requiredRowOf(SoftwareFactoryWorkstreamSchema, result);
  }

  /**
   * Soft-deletes a workstream and everything under it (signals, changes,
   * activities, events). Only allowed for archived workstreams so an active
   * worker pool never loses its rows mid-flight.
   */
  async deleteWorkstream(idOrSlug: string): Promise<WorkstreamRow> {
    const workstream = await this.requireWorkstream(idOrSlug);
    if (!DELETABLE_WORKSTREAM_STATES.includes(workstream.state)) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        'Only archived workstreams can be deleted'
      );
    }
    const scope: SoftwareFactoryStoreWhere = { workstreamId: workstream.id };
    await this.batch([
      { op: 'delete', entity: 'events', where: scope },
      { op: 'delete', entity: 'activities', where: scope },
      { op: 'delete', entity: 'signals', where: scope },
      { op: 'delete', entity: 'changes', where: scope },
      { op: 'delete', entity: 'workstreams', where: { id: workstream.id } },
    ]);
    return workstream;
  }

  // ── Signals ──────────────────────────────────────────────────────────────

  /**
   * Idempotent batch intake; duplicate fingerprints are skipped.
   *
   * The skipped fingerprints come back alongside the count because a drop is
   * otherwise silent, and a fingerprint that collides with a signal already
   * linked to an open change is exactly the evidence
   * {@link attachSignalsToChange} exists for.
   */
  async addSignalsBatch(
    workstreamIdOrSlug: string,
    signals: AddSignalInput[]
  ): Promise<AddSignalsBatchResult> {
    if (signals.length === 0) {
      return { inserted: [], skippedDuplicates: 0, duplicateFingerprints: [] };
    }
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const [result] = await this.batch([
      {
        op: 'create',
        entity: 'signals',
        data: signals.map((signal) => ({
          workstreamId: workstream.id,
          ...pick(signal, [
            'source',
            'externalId',
            'fingerprint',
            'title',
            'summary',
            'payload',
          ]),
        })),
        onConflict: 'skip',
      },
    ]);
    const inserted = rowsOf(SoftwareFactorySignalSchema, result);
    const insertedFingerprints = new Set(
      inserted.map((signal) => signal.fingerprint)
    );
    return {
      inserted,
      skippedDuplicates: signals.length - inserted.length,
      // Fingerprints the store already held. This can be shorter than
      // `skippedDuplicates`: a fingerprint repeated inside one request inserts
      // once and still counts as skipped, but it was not pre-existing, so it is
      // not listed. Read the count as rows dropped and the list as collisions
      // worth chasing. Compared trimmed because the backend stores the trimmed
      // fingerprint (`SoftwareFactorySignalCreateSchema`): a padded request
      // fingerprint comes back trimmed on its inserted row, and comparing it
      // raw would report a row that just inserted as a pre-existing collision.
      duplicateFingerprints: [
        ...new Set(
          signals
            .map((signal) => signal.fingerprint.trim())
            .filter((fingerprint) => !insertedFingerprints.has(fingerprint))
        ),
      ],
    };
  }

  async listSignals(
    workstreamIdOrSlug: string,
    filter?: { status?: SoftwareFactorySignalStatus; limit?: number }
  ): Promise<SignalRow[]> {
    return (await this.listSignalsPage(workstreamIdOrSlug, filter)).rows;
  }

  /** One page of a workstream's signals, newest first. */
  async listSignalsPage(
    workstreamIdOrSlug: string,
    filter: ListSignalsFilter = {}
  ): Promise<ListPage<SignalRow>> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    return this.listSignalsWhere(
      {
        workstreamId: workstream.id,
        ...(filter.changeId !== undefined && { changeId: filter.changeId }),
      },
      filter
    );
  }

  /** Signals across every workstream in the org, newest first. */
  async listAllSignals(filter?: {
    status?: SoftwareFactorySignalStatus;
    limit?: number;
  }): Promise<SignalRow[]> {
    return (await this.listSignalsWhere({}, filter)).rows;
  }

  /**
   * Signals triaged into a specific change, newest first. Fetched by
   * `changeId` so a change's signals are never dropped by the org-wide /
   * per-workstream list cap: a signal linked to a change stays associated
   * indefinitely, but the bulk `listSignals` / `listAllSignals` windows keep
   * only the newest `DEFAULT_LIST_LIMIT` rows, so an older linked signal would
   * otherwise fall out and make the change look signal-less.
   *
   * Pass `workstreamIdOrSlug` to scope the lookup: without it a change id from
   * a sibling workstream still resolves (the query is only org-scoped), so a
   * caller that thinks in workstreams would silently read another one's
   * signals.
   */
  async listSignalsForChange(
    changeId: string,
    filter?: {
      status?: SoftwareFactorySignalStatus;
      evidenceKind?: SoftwareFactorySignalEvidenceKind;
      limit?: number;
      workstreamIdOrSlug?: string;
    }
  ): Promise<SignalRow[]> {
    const workstream =
      filter?.workstreamIdOrSlug !== undefined
        ? await this.requireWorkstream(filter.workstreamIdOrSlug)
        : undefined;
    const page = await this.listSignalsWhere(
      {
        changeId,
        ...(workstream !== undefined ? { workstreamId: workstream.id } : {}),
      },
      filter
    );
    return page.rows;
  }

  private async listSignalsWhere(
    where: SoftwareFactoryStoreWhere,
    filter?: {
      status?: SoftwareFactorySignalStatus;
      evidenceKind?: SoftwareFactorySignalEvidenceKind;
      limit?: number;
      cursor?: string;
    }
  ): Promise<ListPage<SignalRow>> {
    const [result] = await this.batch([
      {
        op: 'list',
        entity: 'signals',
        where: {
          ...where,
          ...(filter?.status !== undefined && { status: filter.status }),
          ...(filter?.evidenceKind !== undefined && {
            evidenceKind: filter.evidenceKind,
          }),
        },
        orderBy: { column: 'createdAt', direction: 'desc' },
        limit: filter?.limit ?? DEFAULT_LIST_LIMIT,
        ...(filter?.cursor !== undefined && { cursor: filter.cursor }),
      },
    ]);
    return pageOf(SoftwareFactorySignalSchema, result);
  }

  async updateSignalsBatch(
    workstreamIdOrSlug: string,
    updates: UpdateSignalInput[]
  ): Promise<{ updated: number; missing: string[] }> {
    if (updates.length === 0) {
      return { updated: 0, missing: [] };
    }
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const results = await this.batch(
      updates.map((update): SoftwareFactoryStoreOperation => ({
        op: 'update',
        entity: 'signals',
        where: { id: update.id, workstreamId: workstream.id },
        // `changeId` is omitted rather than nulled when the caller did not
        // supply one: a status-only patch must not unlink the signal from the
        // change it is already evidence for.
        data: {
          status: update.status,
          ...(update.changeId !== undefined && { changeId: update.changeId }),
        },
      }))
    );
    let updated = 0;
    const missing: string[] = [];
    updates.forEach((update, index) => {
      if (countOf(results[index]) === 1) {
        updated += 1;
      } else {
        missing.push(update.id);
      }
    });
    return { updated, missing };
  }

  /**
   * Links signals as evidence to a change that already exists, and records
   * the attach in the same batch so the link and its inbox entry cannot
   * diverge.
   *
   * Use this instead of marking a signal `duplicate` whenever the work it
   * duplicates is still open: a duplicate is discarded, while attached
   * evidence reaches the next worker run through the change's linked signals
   * and reaches the reviewer through the inbox. With `evidenceKind: adds` the
   * backend also acts on it (a running worker is sent it, a specification
   * awaiting review is sent back, an open pull request gets a revision pass);
   * a repeat, the default, is only recorded. A change closed to evidence is
   * refused (`invalid_state_transition`) — evidence that postdates it belongs
   * to a new change — and one that closes between that check and the write is
   * refused as `stale_status`, so the attach cannot strand triaged evidence on
   * a closed row. A change in another workstream is refused as
   * `change_not_found`, and a request where no id resolves is refused as
   * `signal_not_found` so the transaction rolls back rather than announcing an
   * attach of nothing.
   *
   * A signal already linked to a *different* change is moved onto this one, and
   * the change it leaves gets no event. That is intentional for re-triage, but
   * it means the caller, not the store, decides whether moving evidence is what
   * it meant: check `missing` and the signals' current `changeId` first.
   */
  async attachSignalsToChange(
    workstreamIdOrSlug: string,
    input: AttachSignalsInput
  ): Promise<AttachSignalsResult> {
    if (input.signalIds.length === 0) {
      return { attached: 0, missing: [] };
    }
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const change = await this.requireChange(input.changeId);
    if (change.workstreamId !== workstream.id) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.ChangeNotFound,
        'Change not found in this workstream'
      );
    }
    if (CLOSED_TO_EVIDENCE_CHANGE_STATUSES.includes(change.status)) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        `Change is ${change.status}; file a new change instead of attaching evidence to a closed one`
      );
    }

    const evidenceKind =
      input.evidenceKind ?? SoftwareFactorySignalEvidenceKind.Repeat;
    const eventCopy = getAttachEventCopy(change.status, evidenceKind);
    try {
      const [, linked] = await this.batch([
        {
          op: 'update',
          entity: 'changes',
          where: {
            id: change.id,
            workstreamId: workstream.id,
            // The status was read before this write. Without re-asserting it,
            // an attach races a worker completing or a human declining the
            // change, and strands triaged evidence on a closed row under an
            // inbox event written for the status the change no longer has.
            // Same guard as revise and retire.
            status: { notIn: CLOSED_TO_EVIDENCE_CHANGE_STATUSES },
          },
          // Deliberately empty: the change itself does not change, but the
          // write locks the row so the status filter is re-evaluated at
          // commit time, and the backend stamps `updatedAt` — which is right,
          // because the change's evidence grew.
          data: {},
          require: true,
        },
        {
          op: 'update',
          entity: 'signals',
          where: { workstreamId: workstream.id, id: { in: input.signalIds } },
          data: {
            changeId: change.id,
            status: SoftwareFactorySignalStatus.Triaged,
            // A repeat is sent as no field: the backend clears the kind on any
            // link that does not set it, and a backend from before the field
            // existed rejects unknown fields.
            ...(evidenceKind === SoftwareFactorySignalEvidenceKind.Adds
              ? { evidenceKind }
              : {}),
          },
          // Without this the batch still commits the event when nothing
          // matched, warning the reviewer about evidence never attached.
          require: true,
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: workstream.id,
              changeId: change.id,
              severity: eventCopy.severity,
              stage: SoftwareFactoryWorkstreamStage.Triage,
              title: eventTitle('New evidence attached: ', change.title),
              detail: eventCopy.detail,
            },
          ],
        },
      ]);
      // A partial match is reported rather than thrown: the caller asked for a
      // set, and which ids fell out is the actionable part.
      const attachedRows = rowsOf(SoftwareFactorySignalSchema, linked);
      const attachedIds = new Set(attachedRows.map((row) => row.id));
      return {
        attached: attachedRows.length,
        missing: input.signalIds.filter((id) => !attachedIds.has(id)),
      };
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        // The pre-batch read already resolved the change as open, so the only
        // thing this guard can catch is a concurrent close or delete.
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          'Change was closed before the evidence could be attached; file a new change instead'
        );
      }
      if (isRequireFailed(error, 1)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.SignalNotFound,
          'No signals matched in this workstream'
        );
      }
      throw error;
    }
  }

  async getSignal(signalId: string): Promise<SignalRow | undefined> {
    const [result] = await this.batch([
      { op: 'get', entity: 'signals', where: { id: signalId } },
    ]);
    return rowOf(SoftwareFactorySignalSchema, result);
  }

  private async requireSignal(signalId: string): Promise<SignalRow> {
    const signal = await this.getSignal(signalId);
    if (!signal) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.SignalNotFound,
        'Signal not found'
      );
    }
    return signal;
  }

  /** Soft-deletes one signal. Does not cascade to a linked change. */
  async deleteSignal(signalId: string): Promise<SignalRow> {
    const signal = await this.requireSignal(signalId);
    await this.batch([
      { op: 'delete', entity: 'signals', where: { id: signalId } },
    ]);
    return signal;
  }

  // ── Signal attachments ─────────────────────────────────────────────────

  private signalAttachmentsEndpoint(signalId: string): string {
    return `/api/v1/software-factory/signals/${encodeURIComponent(signalId)}/attachments`;
  }

  private signalAttachmentEndpoint(attachmentId: string): string {
    return `${SOFTWARE_FACTORY_SIGNAL_ATTACHMENTS_ENDPOINT}/${encodeURIComponent(attachmentId)}`;
  }

  async addSignalAttachment(
    signalId: string,
    input: AddSignalAttachmentInput
  ): Promise<SignalAttachmentRow> {
    const { attachment } = await this.request(
      this.signalAttachmentsEndpoint(signalId),
      { method: 'POST', body: input },
      SoftwareFactorySignalAttachmentCreateResponseSchema,
      SoftwareFactoryStoreErrorCode.SignalNotFound
    );
    return attachment;
  }

  async listSignalAttachments(
    signalId: string
  ): Promise<SignalAttachmentRow[]> {
    const { attachments } = await this.request(
      this.signalAttachmentsEndpoint(signalId),
      { method: 'GET' },
      SoftwareFactorySignalAttachmentListResponseSchema,
      SoftwareFactoryStoreErrorCode.SignalNotFound
    );
    return attachments;
  }

  async downloadSignalAttachment(attachmentId: string): Promise<Uint8Array> {
    const response = await this.fetchFn(
      this.signalAttachmentEndpoint(attachmentId),
      { method: 'GET' }
    );
    if (!response.ok) {
      throw restError(
        await extractSoftwareFactoryErrorDetail(response),
        response.status,
        SoftwareFactoryStoreErrorCode.SignalAttachmentNotFound
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async deleteSignalAttachment(
    attachmentId: string
  ): Promise<SignalAttachmentRow> {
    const { attachment } = await this.request(
      this.signalAttachmentEndpoint(attachmentId),
      { method: 'DELETE' },
      SoftwareFactorySignalAttachmentDeleteResponseSchema,
      SoftwareFactoryStoreErrorCode.SignalAttachmentNotFound
    );
    return attachment;
  }

  // ── Changes ──────────────────────────────────────────────────────────────

  /**
   * Creates changes plus their first lifecycle activity. Workstreams with the
   * proposed-change gate start with a completed `change_review` awaiting a
   * human decision. All others start with a claimable `investigation` so every
   * change gets a retained specification; the specification gate controls
   * whether that result pauses for review before implementation. Referenced
   * signals are marked triaged and linked to their change. The whole fan-out
   * executes atomically in one batch.
   */
  async createChangesBatch(
    workstreamIdOrSlug: string,
    changes: CreateChangeInput[],
    options: {
      /**
       * An open change this batch replaces and the caller retires right
       * after (a split). It is still counted as open when the cap is
       * checked, so it is subtracted: redistributing work does not add to it.
       */
      replacesChange?: ChangeRow;
    } = {}
  ): Promise<ChangeRow[]> {
    if (changes.length === 0) {
      return [];
    }
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    if (workstream.taskLimit !== undefined) {
      // The count and the insert are separate requests, so two triage runs
      // can both see room, and so can two concurrent splits of the same
      // change: both see the original as open, both subtract it, and both
      // insert, overshooting by a batch. The cap is a backpressure signal,
      // not a hard invariant, and a small overshoot clears as changes close.
      const replaced =
        options.replacesChange !== undefined &&
        OPEN_CHANGE_STATUSES.some(
          (status) => status === options.replacesChange?.status
        )
          ? 1
          : 0;
      const open = (await this.getOpenWork(workstream.id)).changes - replaced;
      if (open + changes.length > workstream.taskLimit) {
        const room = Math.max(workstream.taskLimit - open, 0);
        throw storeError(
          SoftwareFactoryStoreErrorCode.TaskLimitReached,
          `${open} of ${workstream.taskLimit} changes are open; ${room} more can be created until an open change merges or closes`
        );
      }
    }

    const withIds = changes.map((change) => ({
      change,
      activityId: globalThis.crypto.randomUUID(),
      changeId: change.id ?? globalThis.crypto.randomUUID(),
    }));
    const completedAt = nowIso();
    const operations: SoftwareFactoryStoreOperation[] = [
      {
        op: 'create',
        entity: 'changes',
        data: withIds.map(({ change, changeId }) => ({
          id: changeId,
          workstreamId: workstream.id,
          title: change.title,
          description: change.description,
          ...(change.sessionId !== undefined
            ? { sessionId: change.sessionId }
            : {}),
          ...(workstream.requireChangeApproval
            ? { status: SoftwareFactoryChangeStatus.InReview }
            : {}),
        })),
      },
      {
        op: 'create',
        entity: 'activities',
        data: withIds.map(({ activityId, change, changeId }) => ({
          id: activityId,
          changeId,
          workstreamId: workstream.id,
          kind: getInitialActivityKind(workstream),
          ...(workstream.requireChangeApproval
            ? {
                status: SoftwareFactoryActivityStatus.Completed,
                reviewStatus: SoftwareFactoryReviewStatus.Awaiting,
                result: change.description,
                completedAt,
              }
            : {}),
        })),
      },
    ];
    if (workstream.requireChangeApproval) {
      operations.push({
        op: 'create',
        entity: 'events',
        data: withIds.map(({ change }) => ({
          workstreamId: workstream.id,
          severity: 'info',
          stage: 'triage',
          title: eventTitle('Change ready for review: ', change.title),
          detail:
            'Review the proposed change in the inbox before an investigation and specification are generated.',
        })),
      });
    }
    for (const { change, changeId } of withIds) {
      if (change.signalIds && change.signalIds.length > 0) {
        operations.push({
          op: 'update',
          entity: 'signals',
          where: {
            workstreamId: workstream.id,
            id: { in: change.signalIds },
          },
          data: { changeId, status: 'triaged' },
        });
      }
    }

    const [created] = await this.batch(operations);
    return rowsOf(SoftwareFactoryChangeSchema, created);
  }

  async getChange(changeId: string): Promise<ChangeRow | undefined> {
    const [result] = await this.batch([
      { op: 'get', entity: 'changes', where: { id: changeId } },
    ]);
    return rowOf(SoftwareFactoryChangeSchema, result);
  }

  private async requireChange(changeId: string): Promise<ChangeRow> {
    const change = await this.getChange(changeId);
    if (!change) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.ChangeNotFound,
        'Change not found'
      );
    }
    return change;
  }

  async listChanges(
    workstreamIdOrSlug: string,
    filter?: {
      status?: SoftwareFactoryChangeStatus;
      limit?: number;
      offset?: number;
    }
  ): Promise<ChangeRow[]> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    return this.listChangesWhere({ workstreamId: workstream.id }, filter);
  }

  /** Changes across every workstream in the org, newest first. */
  async listAllChanges(filter?: {
    status?: SoftwareFactoryChangeStatus;
    limit?: number;
    offset?: number;
  }): Promise<ChangeRow[]> {
    return this.listChangesWhere({}, filter);
  }

  /**
   * Every change in a workstream and every activity behind them, paged until a
   * short page. Both lists share one workstream lookup so a large workstream
   * does not re-resolve it for every page of every list.
   */
  async listWorkstreamTasks(
    workstreamIdOrSlug: string,
    options: { pageSize: number }
  ): Promise<{ activities: ActivityRow[]; changes: ChangeRow[] }> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const { pageSize } = options;
    const [changes, activities] = await Promise.all([
      listAllPages(pageSize, (offset) =>
        this.listChangesWhere(
          { workstreamId: workstream.id },
          { limit: pageSize, offset }
        )
      ),
      listAllPages(
        pageSize,
        async (offset) =>
          (
            await this.listActivitiesWhere(
              { workstreamId: workstream.id },
              { limit: pageSize, offset }
            )
          ).rows
      ),
    ]);
    return { activities, changes };
  }

  private async listChangesWhere(
    where: SoftwareFactoryStoreWhere,
    filter?: {
      status?: SoftwareFactoryChangeStatus;
      limit?: number;
      offset?: number;
    }
  ): Promise<ChangeRow[]> {
    const [result] = await this.batch([
      {
        op: 'list',
        entity: 'changes',
        where: {
          ...where,
          ...(filter?.status !== undefined && { status: filter.status }),
        },
        orderBy: { column: 'createdAt', direction: 'desc' },
        limit: filter?.limit ?? DEFAULT_LIST_LIMIT,
        ...(filter?.offset !== undefined && { offset: filter.offset }),
      },
    ]);
    return rowsOf(SoftwareFactoryChangeSchema, result);
  }

  /**
   * Compare-and-set update. When `expectedStatus` is provided the update only
   * applies if the row is still in that status; callers must treat a
   * `stale_status` error as "someone else got here first".
   */
  async updateChange(
    changeId: string,
    input: UpdateChangeInput
  ): Promise<ChangeRow> {
    const data = pick(input, [
      'status',
      'result',
      'error',
      'sessionId',
      'retryCount',
      'closeReason',
    ]);
    if (input.closeReason !== undefined) {
      data.closedBy = input.closedBy ?? null;
    }
    if (
      input.status === 'completed' ||
      input.status === 'failed' ||
      input.status === 'skipped'
    ) {
      data.completedAt = nowIso();
    }
    if (Object.keys(data).length === 0) {
      return this.requireChange(changeId);
    }

    try {
      const [result] = await this.batch([
        {
          op: 'update',
          entity: 'changes',
          where: {
            id: changeId,
            ...(input.expectedStatus !== undefined && {
              status: input.expectedStatus,
            }),
          },
          data,
          require: true,
        },
      ]);
      return requiredRowOf(SoftwareFactoryChangeSchema, result);
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        const existing = await this.requireChange(changeId);
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          `Change status ${existing.status} did not match expected status ${String(input.expectedStatus)}`
        );
      }
      throw error;
    }
  }

  /**
   * Records a pull request someone merged from the app: compare-and-set from
   * `implemented` to `completed` with the same `Merged <url>` result the
   * steward sweep writes, so the change closes now rather than on the next
   * sweep. Queued steward passes are canceled because there is no PR left to
   * steward; a running one finishes, and its completion does not move the
   * change. The merge gets an event on the change's trail because nothing
   * else records who merged it.
   *
   * Idempotent: a change already completed as merged (by this method or by a
   * sweep that saw the merge first) is returned as is. Any other status is
   * `stale_status`.
   */
  async markChangeMerged(input: MarkChangeMergedInput): Promise<ChangeRow> {
    return this.closeChangeForPullRequest({
      changeId: input.changeId,
      closedBy: input.mergedBy,
      data: {
        status: SoftwareFactoryChangeStatus.Completed,
        result: `${MERGED_RESULT_PREFIX}${input.pullRequestUrl}`,
        closeReason: SoftwareFactoryChangeCloseReason.Merged,
      },
      eventTitlePrefix: 'Pull request merged: ',
      isClosed: isMergedChange,
      pullRequestUrl: input.pullRequestUrl,
    });
  }

  /**
   * Records a pull request someone closed unmerged from the app, the same way
   * {@link SoftwareFactoryStore.markChangeMerged} records a merge: `canceled`
   * with `pr_closed`, which is what the steward sweep writes when it finds
   * the PR closed. The change keeps its result, so the task still links to
   * the closed PR.
   */
  async markChangePrClosed(input: MarkChangePrClosedInput): Promise<ChangeRow> {
    return this.closeChangeForPullRequest({
      changeId: input.changeId,
      closedBy: input.closedBy,
      data: {
        status: SoftwareFactoryChangeStatus.Canceled,
        closeReason: SoftwareFactoryChangeCloseReason.PrClosed,
      },
      eventTitlePrefix: 'Pull request closed: ',
      isClosed: isPrClosedChange,
      pullRequestUrl: input.pullRequestUrl,
    });
  }

  /**
   * Records a closed pull request someone reopened from the app: the change
   * goes back to `implemented`, where the steward sweep picks the pull
   * request up again, and the reopen gets an event on the change's trail.
   *
   * Idempotent: a change still `implemented` is returned as is, which covers
   * a pull request that closed and reopened before any sweep recorded the
   * close. A change closed for any other reason is
   * `invalid_state_transition`.
   */
  async markChangePrReopened(
    input: MarkChangePrReopenedInput
  ): Promise<ChangeRow> {
    const change = await this.requireChange(input.changeId);
    if (change.status === SoftwareFactoryChangeStatus.Implemented) {
      return change;
    }
    if (!isPrClosedChange(change)) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        `Change is ${change.closeReason ?? change.status}; only a change whose pull request closed can be reopened`
      );
    }
    try {
      const [updated] = await this.batch([
        {
          op: 'update',
          entity: 'changes',
          where: {
            id: change.id,
            status: SoftwareFactoryChangeStatus.Canceled,
            // `closeReason` is not filterable, so `version` pins the row to
            // the close checked above. Absent only against a backend
            // predating the column, which leaves the status guard alone.
            ...(change.version !== undefined && { version: change.version }),
          },
          data: {
            status: SoftwareFactoryChangeStatus.Implemented,
            closeReason: null,
            closedBy: null,
            completedAt: null,
            error: null,
          },
          require: true,
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: change.workstreamId,
              changeId: change.id,
              severity: SoftwareFactoryEventSeverity.Info,
              stage: SoftwareFactoryWorkstreamStage.Worker,
              title: eventTitle('Pull request reopened: ', change.title),
              detail: quoteForEventDetail(input.pullRequestUrl),
            },
          ],
        },
      ]);
      return requiredRowOf(SoftwareFactoryChangeSchema, updated);
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        const existing = await this.requireChange(change.id);
        if (existing.status === SoftwareFactoryChangeStatus.Implemented) {
          return existing;
        }
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          'Change moved on before its pull request could be reopened; refresh and try again'
        );
      }
      throw error;
    }
  }

  private async closeChangeForPullRequest({
    changeId,
    closedBy,
    data,
    eventTitlePrefix,
    isClosed,
    pullRequestUrl,
  }: {
    changeId: string;
    closedBy: string;
    data: Row;
    eventTitlePrefix: string;
    isClosed: (change: ChangeRow) => boolean;
    pullRequestUrl: string;
  }): Promise<ChangeRow> {
    const change = await this.requireChange(changeId);
    if (isClosed(change)) return change;
    const completedAt = nowIso();
    try {
      const [updated] = await this.batch([
        {
          op: 'update',
          entity: 'changes',
          where: {
            id: change.id,
            status: SoftwareFactoryChangeStatus.Implemented,
          },
          data: { ...data, error: null, completedAt, closedBy },
          require: true,
        },
        {
          op: 'update',
          entity: 'activities',
          where: {
            changeId: change.id,
            kind: SoftwareFactoryActivityKind.Steward,
            status: SoftwareFactoryActivityStatus.Pending,
          },
          data: {
            status: SoftwareFactoryActivityStatus.Canceled,
            completedAt,
          },
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: change.workstreamId,
              changeId: change.id,
              severity: SoftwareFactoryEventSeverity.Info,
              stage: SoftwareFactoryWorkstreamStage.Worker,
              title: eventTitle(eventTitlePrefix, change.title),
              detail: quoteForEventDetail(pullRequestUrl),
            },
          ],
        },
      ]);
      return requiredRowOf(SoftwareFactoryChangeSchema, updated);
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        const existing = await this.requireChange(change.id);
        if (isClosed(existing)) return existing;
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          `Change status ${existing.status} did not match expected status ${SoftwareFactoryChangeStatus.Implemented}`
        );
      }
      throw error;
    }
  }

  /**
   * Re-queues a failed change for its worker pool. Atomically creates a new
   * activity and CAS the change from `failed` to `pending`, clearing the
   * recorded `error` and `completedAt` so downstream surfaces don't render
   * stale failure state. The new activity repeats the latest failed activity
   * kind and reuses that activity's reviewed parent input. If no prior activity
   * exists, it follows the same initial-kind rule as `createChangesBatch`.
   * Throws `workstream_not_active` when the workstream is not `active`, since
   * no worker would claim the queued activity.
   */
  async retryChange(changeId: string): Promise<ChangeRow> {
    const change = await this.requireChange(changeId);
    const workstream = await this.requireWorkstream(change.workstreamId);
    requireActiveWorkstream(workstream);

    const [latestResult] = await this.batch([
      {
        op: 'list',
        entity: 'activities',
        where: { changeId },
        orderBy: { column: 'createdAt', direction: 'desc' },
        limit: 1,
      },
    ]);
    const latestActivity = rowsOf(
      SoftwareFactoryActivitySchema,
      latestResult
    )[0];
    const initialKind =
      latestActivity?.kind ?? getInitialActivityKind(workstream);
    // A retry repeats the failed run against the same reviewed input. Pointing
    // at the failed run itself would make an implementation error look like
    // its specification and would lose proposal/spec review feedback.
    const parentActivityId = latestActivity?.parentActivityId;

    try {
      const results = await this.batch([
        {
          op: 'create',
          entity: 'activities',
          data: [
            {
              changeId,
              workstreamId: change.workstreamId,
              kind: initialKind,
              ...(parentActivityId !== undefined ? { parentActivityId } : {}),
            },
          ],
        },
        {
          op: 'update',
          entity: 'changes',
          where: { id: changeId, status: 'failed' },
          data: { status: 'pending', error: null, completedAt: null },
          require: true,
        },
      ]);
      return requiredRowOf(SoftwareFactoryChangeSchema, results[1]);
    } catch (error) {
      if (isRequireFailed(error, 1)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          `Change status ${change.status} did not match expected status failed`
        );
      }
      throw error;
    }
  }

  /**
   * Takes a change's queued run off the agent queue before an agent claims it
   * and hands the change back to a person. A run that a review queued (an
   * approval, or feedback sent back) returns the change to that review,
   * awaiting again; a run queued without a review turns the change's text
   * into a proposal awaiting approval; a queued steward pass leaves the pull
   * request where it was. A run an agent already claimed is not stopped and
   * surfaces as `stale_status`.
   */
  async dequeueChange(changeId: string): Promise<ChangeRow> {
    const change = await this.requireChange(changeId);
    if (
      change.status !== SoftwareFactoryChangeStatus.Pending &&
      change.status !== SoftwareFactoryChangeStatus.Implemented
    ) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        `Change is ${change.status}; only queued work can leave the agent queue`
      );
    }
    const [queuedResult] = await this.batch([
      {
        op: 'list',
        entity: 'activities',
        where: { changeId, status: SoftwareFactoryActivityStatus.Pending },
        orderBy: { column: 'createdAt', direction: 'desc' },
        limit: 1,
      },
    ]);
    const queued = rowsOf(SoftwareFactoryActivitySchema, queuedResult)[0];
    if (!queued) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        'Nothing is queued for this change'
      );
    }

    let handBack: SoftwareFactoryStoreOperation[];
    if (queued.kind === SoftwareFactoryActivityKind.Steward) {
      handBack = [
        {
          op: 'update',
          entity: 'changes',
          where: {
            id: change.id,
            status: {
              in: [
                SoftwareFactoryChangeStatus.Pending,
                SoftwareFactoryChangeStatus.Implemented,
              ],
            },
          },
          data: {
            status: SoftwareFactoryChangeStatus.Implemented,
            error: null,
            completedAt: null,
          },
          require: true,
        },
      ];
    } else {
      let parent: ActivityWireRow | undefined;
      if (queued.parentActivityId !== undefined) {
        const [parentResult] = await this.batch([
          {
            op: 'get',
            entity: 'activities',
            where: { id: queued.parentActivityId },
          },
        ]);
        parent = rowOf(SoftwareFactoryActivitySchema, parentResult);
      }
      handBack = buildHandBackOperations({
        anchor: parent,
        change,
        fromStatuses: [SoftwareFactoryChangeStatus.Pending],
      });
    }

    try {
      const results = await this.batch([
        {
          op: 'update',
          entity: 'activities',
          where: {
            id: queued.id,
            status: SoftwareFactoryActivityStatus.Pending,
          },
          data: {
            status: SoftwareFactoryActivityStatus.Canceled,
            completedAt: nowIso(),
          },
          require: true,
        },
        ...handBack,
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: change.workstreamId,
              changeId: change.id,
              severity: SoftwareFactoryEventSeverity.Info,
              stage: SoftwareFactoryWorkstreamStage.Worker,
              title: eventTitle('Removed from agent queue: ', change.title),
            },
          ],
        },
      ]);
      return requiredRowOf(
        SoftwareFactoryChangeSchema,
        results[handBack.length]
      );
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          'An agent picked up the queued run before it could be removed'
        );
      }
      if (isAnyRequireFailed(error)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          'Change moved on before its queued run could be removed; refresh and try again'
        );
      }
      throw error;
    }
  }

  /**
   * Reopens a change that was discarded, retired, or given up on by its
   * worker, handing it back at the step it had reached: a declined review is
   * awaiting again, a failed run is failed again, a pull request is back with
   * the steward. Evidence the close returned to triage that still points at
   * this change is linked to it again.
   *
   * A worker still finishing a run is refused, because its completion would
   * move the change on again right after the reopen.
   */
  async reopenChange(changeId: string): Promise<ChangeRow> {
    const change = await this.requireChange(changeId);
    if (!isReopenableChange(change)) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        `Change is ${change.closeReason ?? change.status}; only a discarded change can be reopened`
      );
    }
    const [latestResult] = await this.batch([
      {
        op: 'list',
        entity: 'activities',
        where: {
          changeId,
          status: { notIn: [SoftwareFactoryActivityStatus.Canceled] },
        },
        orderBy: { column: 'createdAt', direction: 'desc' },
        limit: 1,
      },
    ]);
    const anchor = rowsOf(SoftwareFactoryActivitySchema, latestResult)[0];
    if (anchor?.status === SoftwareFactoryActivityStatus.InProgress) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        'An agent is still finishing a run on this change; reopen it after that run ends'
      );
    }

    const handBack = buildHandBackOperations({
      anchor,
      change,
      fromStatuses: [change.status],
    });
    try {
      const results = await this.batch([
        ...handBack,
        {
          op: 'update',
          entity: 'signals',
          where: {
            workstreamId: change.workstreamId,
            changeId: change.id,
            status: SoftwareFactorySignalStatus.New,
          },
          data: { status: SoftwareFactorySignalStatus.Triaged },
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: change.workstreamId,
              changeId: change.id,
              severity: SoftwareFactoryEventSeverity.Info,
              stage: SoftwareFactoryWorkstreamStage.Triage,
              title: eventTitle('Change reopened: ', change.title),
            },
          ],
        },
      ]);
      return requiredRowOf(
        SoftwareFactoryChangeSchema,
        results[handBack.length - 1]
      );
    } catch (error) {
      if (isAnyRequireFailed(error)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          'Change moved on before it could be reopened; refresh and try again'
        );
      }
      throw error;
    }
  }

  /** Atomic FIFO claim of the oldest pending change, if any. */
  async claimChange(
    workstreamIdOrSlug: string,
    workerId: string
  ): Promise<ChangeRow | undefined> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const [result] = await this.batch([
      {
        op: 'update',
        entity: 'changes',
        where: { workstreamId: workstream.id, status: 'pending' },
        data: {
          status: 'in_progress',
          workerId,
          claimedAt: nowIso(),
          sessionId: null,
          error: null,
        },
        first: { column: 'createdAt', direction: 'asc' },
      },
    ]);
    return rowOf(SoftwareFactoryChangeSchema, result);
  }

  /**
   * Resolves the change a triage verb names, refusing one that belongs to
   * another workstream or is already closed. Shared by revise, retire and split
   * so all three refuse the same set for the same reason.
   */
  private async requireOpenChange(
    workstreamId: string,
    changeId: string,
    action: string
  ): Promise<ChangeRow> {
    const change = await this.requireChange(changeId);
    if (change.workstreamId !== workstreamId) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.ChangeNotFound,
        'Change not found in this workstream'
      );
    }
    if (CLOSED_TO_EVIDENCE_CHANGE_STATUSES.includes(change.status)) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        `Change is ${change.status}; ${action} a closed change is not possible`
      );
    }
    return change;
  }

  /**
   * Refuses another rewrite of a change whose trail is already piled up unread.
   * Called only by {@link SoftwareFactoryStore.reviseChangeSpecification}; see
   * {@link MAX_UNREAD_CHANGE_INTERVENTIONS} for why the closing verbs are not
   * capped.
   */
  private async requireInterventionHeadroom(
    workstreamId: string,
    change: ChangeRow
  ): Promise<void> {
    const [outstanding] = await this.batch([
      {
        op: 'count',
        entity: 'events',
        where: { workstreamId, changeId: change.id, read: false },
      },
    ]);
    if (totalOf(outstanding) < MAX_UNREAD_CHANGE_INTERVENTIONS) return;
    throw storeError(
      SoftwareFactoryStoreErrorCode.InvalidStateTransition,
      `Change already has ${MAX_UNREAD_CHANGE_INTERVENTIONS} unread updates; a human needs to read them before automation changes it again`
    );
  }

  /**
   * Rewrites a change's specification because evidence arrived that the existing
   * text does not describe, and records what it replaced in the same batch.
   *
   * This is the update half of triage acting on new evidence: attaching a signal
   * says "this belongs to that work", revising says "and the work is not what we
   * wrote down". The change row is mutable, but nothing is lost — the superseded
   * title and description go into the change's trail, which is what makes the
   * revision reviewable after the fact.
   *
   * A revision matching the current text is refused rather than recorded, so the
   * trail never fills with no-op entries. The comparison is on trimmed text, and
   * the trimmed text is what gets written: otherwise re-sending a title with
   * added whitespace would record a revision the reader cannot see.
   *
   * The write is a compare-and-set on the row as it was read, not just on its
   * status: two automation runs revising the same change concurrently cannot
   * both land (which would also let them race past the unread-updates cap),
   * the loser gets `stale_status` and has to re-read before deciding again.
   *
   * Signals named here are linked exactly as
   * {@link SoftwareFactoryStore.attachSignalsToChange} links them, including
   * moving one off another change, and with the same `require`: a request where
   * no id resolves rolls the whole revision back rather than announcing a
   * rewrite motivated by evidence it never attached.
   */
  async reviseChangeSpecification(
    workstreamIdOrSlug: string,
    input: ReviseChangeInput
  ): Promise<ReviseChangeResult> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const change = await this.requireOpenChange(
      workstream.id,
      input.changeId,
      'revising'
    );
    const reason = requireReason(input.reason, 'revising');
    // `SoftwareFactoryChangePatchSchema` trims a title before storing it, so an
    // untrimmed comparison would call `--title "  <same>  "` a change, write the
    // identical text back, and leave a revision in the trail with nothing to see.
    const title = input.title?.trim() ?? change.title;
    const description = input.description ?? change.description;
    if (title.length === 0) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        'A revision cannot blank out the title'
      );
    }
    if (title === change.title && description === change.description) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        'Revision matches the current specification'
      );
    }
    await this.requireInterventionHeadroom(workstream.id, change);

    const signalIds = input.signalIds ?? [];
    const detail = [
      quoteForEventDetail(reason),
      '',
      `Superseded title: ${quoteForEventDetail(change.title)}`,
      '',
      'Superseded description:',
      quoteForEventDetail(change.description),
    ].join('\n');

    const operations: SoftwareFactoryStoreOperation[] = [
      {
        op: 'update',
        entity: 'changes',
        where: {
          id: change.id,
          workstreamId: workstream.id,
          // The status was read before this write. Without re-asserting it, a
          // revision races a worker completing or a human declining the change
          // and rewrites a specification nobody will act on again.
          status: { notIn: CLOSED_TO_EVIDENCE_CHANGE_STATUSES },
          // `version` is bumped by every change write, so re-asserting it
          // makes this a compare-and-set on the row as it was read: two racing
          // revisions cannot both land, and the intervention headroom checked
          // above cannot be bypassed by writers that never saw each other. The
          // observed text itself cannot be the token because a description
          // exceeds the store's `where`-value size cap, and `updatedAt` cannot
          // because the API rounds it to milliseconds two writers can share.
          // Absent only against a backend predating the column, which leaves
          // the status guard doing what it always did.
          ...(change.version !== undefined ? { version: change.version } : {}),
        },
        data: { title, description },
        require: true,
      },
    ];
    if (signalIds.length > 0) {
      operations.push({
        op: 'update',
        entity: 'signals',
        where: { workstreamId: workstream.id, id: { in: signalIds } },
        data: {
          changeId: change.id,
          status: SoftwareFactorySignalStatus.Triaged,
        },
        // Without this the revision commits alone and its trail entry claims
        // evidence that never arrived.
        require: true,
      });
    }
    operations.push({
      op: 'create',
      entity: 'events',
      data: [
        {
          workstreamId: workstream.id,
          changeId: change.id,
          severity: SoftwareFactoryEventSeverity.Warning,
          stage: SoftwareFactoryWorkstreamStage.Triage,
          title: eventTitle('Specification revised: ', title),
          detail,
        },
      ],
    });

    try {
      const results = await this.batch(operations);
      const attachedRows =
        signalIds.length > 0
          ? rowsOf(SoftwareFactorySignalSchema, results[1])
          : [];
      const attachedIds = new Set(attachedRows.map((row) => row.id));
      return {
        change: requiredRowOf(SoftwareFactoryChangeSchema, results[0]),
        superseded: {
          title: change.title,
          description: change.description,
        },
        attached: attachedRows.length,
        // A partial match is reported rather than thrown, matching
        // `attachSignalsToChange`: the caller asked for a set, and which ids
        // fell out is the actionable part.
        missing: signalIds.filter((id) => !attachedIds.has(id)),
      };
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          'Change was closed, deleted, or written by someone else before the revision could land; re-read it before deciding again'
        );
      }
      if (isRequireFailed(error, 1)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.SignalNotFound,
          'No signals matched in this workstream'
        );
      }
      throw error;
    }
  }

  /**
   * Closes a change as no longer worth doing and hands its evidence back to
   * triage.
   *
   * Prefer this over {@link SoftwareFactoryStore.deleteChange} whenever the
   * reason is a decision rather than a mistake. Deleting strands every signal
   * that justified the change: the delete is soft, so the evidence keeps its
   * `changeId` and `status: 'triaged'` while pointing at a row no reader
   * returns — triage never looks at it again, and nothing records why the work
   * existed. Retiring instead marks the change `skipped` — the status a worker
   * canceling its own run already uses — records the reason against the change,
   * and returns its triaged signals to `new`.
   *
   * The reopened signals keep their `changeId`. A `new` signal pointing at a
   * `skipped` change is how the next triage run can tell this evidence was
   * already tried, which is the difference between reconsidering it and filing
   * the identical change a second time.
   *
   * Evidence someone already discarded stays discarded: a `duplicate` or
   * `ignored` signal hanging off this change is left alone, because retiring the
   * change is not a reason to put it back in front of triage.
   *
   * The change's live work is settled in the same batch: `pending` activities
   * are canceled so no worker claims work for a change already decided against,
   * and an `awaiting` review is resolved `declined` (with the retire reason as
   * the review comment) so the change leaves the inbox review queue. A worker
   * already `in_progress` is not stopped — its run finishes and is recorded on
   * the activity — but its roll-ups skip `skipped`, so a late completion or
   * failure cannot move the change off its retirement.
   */
  async retireChange(
    workstreamIdOrSlug: string,
    input: RetireChangeInput
  ): Promise<RetireChangeResult> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const change = await this.requireOpenChange(
      workstream.id,
      input.changeId,
      'retiring'
    );

    const results = await this.retireInBatch(workstream.id, change, {
      reason: quoteForEventDetail(requireReason(input.reason, 'retiring')),
      eventTitle: eventTitle('Change retired: ', change.title),
      closeReason:
        input.closeReason ?? SoftwareFactoryChangeCloseReason.Retired,
      closedBy: input.closedBy,
    });
    return {
      change: requiredRowOf(SoftwareFactoryChangeSchema, results[0]),
      reopenedSignals: countOf(results[1]),
    };
  }

  /**
   * The retire write itself: close the change, return its evidence to triage,
   * cancel its queued activities, resolve its open review, record why. Split
   * reuses it so a split and a retirement leave the same shape of trail
   * behind, and passes its own lineage events as `alsoWrite` so they commit or
   * fail with the retire rather than after it.
   *
   * `alsoWrite` operations run last, so the caller's `results[0]` and
   * `results[1]` stay the closed change and the reopened-signal count.
   *
   * `copy.reason` is written verbatim: the caller has already trimmed it and put
   * it through {@link quoteForEventDetail}, because split appends its part list
   * to the reason and budgeting the two separately keeps a long reason from
   * truncating away the list.
   */
  private async retireInBatch(
    workstreamId: string,
    change: ChangeRow,
    copy: {
      reason: string;
      eventTitle: string;
      closeReason: SoftwareFactoryChangeCloseReason;
      closedBy: string | undefined;
    },
    alsoWrite: SoftwareFactoryStoreOperation[] = []
  ): Promise<SoftwareFactoryStoreResult[]> {
    try {
      return await this.batch([
        {
          op: 'update',
          entity: 'changes',
          where: {
            id: change.id,
            workstreamId,
            status: { notIn: CLOSED_TO_EVIDENCE_CHANGE_STATUSES },
          },
          data: {
            status: SoftwareFactoryChangeStatus.Skipped,
            error: null,
            completedAt: nowIso(),
            closeReason: copy.closeReason,
            closedBy: copy.closedBy ?? null,
          },
          require: true,
        },
        {
          op: 'update',
          entity: 'signals',
          where: {
            workstreamId,
            changeId: change.id,
            status: SoftwareFactorySignalStatus.Triaged,
          },
          data: { status: SoftwareFactorySignalStatus.New },
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId,
              changeId: change.id,
              severity: SoftwareFactoryEventSeverity.Warning,
              stage: SoftwareFactoryWorkstreamStage.Triage,
              title: copy.eventTitle,
              detail: `${copy.reason}\n\nIts evidence returned to triage and still points at this change, so a later run can see the work was already tried.`,
            },
          ],
        },
        // A retired change takes its queued work with it: `claimActivity`
        // filters on activity status alone, so a `pending` activity left
        // behind would be claimed and worked as if the retirement never
        // happened. An `in_progress` activity is deliberately not touched —
        // the worker is not stopped, only prevented from re-opening the
        // change (its roll-ups skip `skipped`).
        {
          op: 'update',
          entity: 'activities',
          where: {
            workstreamId,
            changeId: change.id,
            status: SoftwareFactoryActivityStatus.Pending,
          },
          data: {
            status: SoftwareFactoryActivityStatus.Canceled,
            completedAt: nowIso(),
          },
        },
        // And its open review: an awaiting review would keep the change in
        // the inbox review queue, and resolving it there after the retire
        // would queue a follow-up activity for work nobody intends to do.
        {
          op: 'update',
          entity: 'activities',
          where: {
            workstreamId,
            changeId: change.id,
            reviewStatus: SoftwareFactoryReviewStatus.Awaiting,
          },
          data: {
            reviewStatus: SoftwareFactoryReviewStatus.Declined,
            reviewComment: copy.reason,
            reviewedAt: nowIso(),
          },
        },
        ...alsoWrite,
      ]);
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        // Another writer closed it between the read and this write.
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          'Change was closed by something else before it could be retired'
        );
      }
      throw error;
    }
  }

  /**
   * Refuses a split whose parts name evidence the change being split does not
   * own.
   *
   * A split redistributes one change's evidence; it is not a way to move
   * someone else's. The part `signalIds` reach `createChangesBatch`, which
   * relinks whatever ids it is given, so an unrelated signal would be silently
   * taken off the change it currently justifies — and that change would get no
   * event saying so. Counting rather than listing keeps the check exact for a
   * change with more linked signals than a list page returns.
   *
   * Two narrower refusals for the same reason. A signal claimed by two parts is
   * refused because `createChangesBatch` writes the parts in order and the last
   * one silently wins: a split is a partition, so the caller has to say which
   * part owns the evidence. And only `triaged` evidence counts as the change's
   * own: a signal marked `duplicate` or `ignored` still carries the `changeId`
   * it was discarded under, and relinking it would set it back to `triaged` —
   * un-discarding evidence a human put down, which retiring the same change
   * deliberately does not do.
   */
  private async requireSplitRedistributesOwnEvidence(
    workstreamId: string,
    input: SplitChangeInput
  ): Promise<void> {
    const claimed = input.parts.flatMap((part) => part.signalIds ?? []);
    const requested = [...new Set(claimed)];
    if (requested.length === 0) return;
    if (requested.length !== claimed.length) {
      const seen = new Set<string>();
      const twice = new Set<string>();
      for (const id of claimed) {
        if (seen.has(id)) twice.add(id);
        seen.add(id);
      }
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        `A split gives each signal to exactly one part; ${twice.size} of ${requested.length} signal ids are claimed by more than one part`
      );
    }
    const [owned] = await this.batch([
      {
        op: 'count',
        entity: 'signals',
        where: {
          workstreamId,
          changeId: input.changeId,
          status: SoftwareFactorySignalStatus.Triaged,
          id: { in: requested },
        },
      },
    ]);
    const ownedCount = totalOf(owned);
    if (ownedCount === requested.length) return;
    throw storeError(
      SoftwareFactoryStoreErrorCode.SignalNotFound,
      `A split may only redistribute the change's own live evidence; ${
        requested.length - ownedCount
      } of ${requested.length} signal ids are not triaged onto this change`
    );
  }

  /**
   * Breaks one change into several because its evidence describes more than one
   * problem, then retires the original.
   *
   * Lineage lives in the trail rather than in a column: the original gets an
   * event naming its parts and each part gets an event naming the original.
   * There is no `parentChangeId`, so a reader reconstructs a split from events,
   * which is enough to answer "where did this come from" without a schema whose
   * only consumer would be this one verb.
   *
   * Two writes, in this order. The parts are created first because an event
   * cannot reference a change that does not exist yet, and they get their own
   * batch because they go through {@link SoftwareFactoryStore.createChangesBatch}
   * rather than a second change lifecycle written here. The retire then carries
   * every lineage event with it, so the trail cannot end up describing a split
   * that did not close its original.
   *
   * If the retire fails, the parts exist beside a still-open original whose
   * evidence has moved onto them: noisy and visible in both changes, and fixed
   * by retiring the original by hand. Retiring first would instead hand the
   * evidence back to triage and then fail to create the parts, which reads as if
   * nothing had been split at all.
   *
   * That half-done state is named in whatever error the retire throws, with the
   * ids of the parts that did commit — including a transport rejection, which is
   * the one case where the client cannot even tell whether the retire landed. A
   * caller told only `stale_status` would reasonably retry the split and create
   * the same parts a second time; the recovery is to retire the original, not to
   * split it again. The create gets the same treatment: its part ids are
   * generated before the request, so when its response is lost the error names
   * the ids that may exist rather than leaving a retry to file every part twice.
   *
   * Two things are deliberately not done here. The part count is not capped: a
   * store batch takes at most 500 operations and `createChangesBatch` spends one
   * per part, so an absurd fan-out is refused whole by the transport before
   * anything is written — and a merely large split is what the caller asked for,
   * with every part visible and retirable. And the workstream is resolved twice,
   * once here and once inside `createChangesBatch`, which is the price of the
   * parts going through the one change-creation path rather than a copy of it.
   */
  async splitChange(
    workstreamIdOrSlug: string,
    input: SplitChangeInput
  ): Promise<SplitChangeResult> {
    if (input.parts.length < 2) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.InvalidStateTransition,
        'A split needs at least two parts; revise the change instead'
      );
    }
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const change = await this.requireOpenChange(
      workstream.id,
      input.changeId,
      'splitting'
    );
    const reason = requireReason(input.reason, 'splitting');
    await this.requireSplitRedistributesOwnEvidence(workstream.id, input);

    // Reuses the change-creation path so the parts get the workstream's own
    // approval gate and first activity rather than a second lifecycle written
    // here. The part ids are generated before the request rather than left to
    // `createChangesBatch`, so a create whose outcome is unknown can still
    // name the rows it may have committed.
    const parts = input.parts.map((part) => ({
      id: globalThis.crypto.randomUUID(),
      title: part.title,
      description: part.description,
      ...(part.signalIds !== undefined && { signalIds: part.signalIds }),
    }));
    let created: ChangeRow[];
    try {
      created = await this.createChangesBatch(workstream.id, parts, {
        replacesChange: change,
      });
    } catch (error) {
      // A store error is the transport relaying that the batch rolled back,
      // so nothing was written and the split can simply be retried. Anything
      // else — a rejected fetch, a malformed body — is a response that never
      // arrived, and the caller cannot tell whether the parts committed:
      // retrying the split on top of a committed create files every part
      // twice, so the error must name the ids to check for first.
      if (error instanceof SoftwareFactoryStoreError) throw error;
      const recovery = `The split's ${parts.length} part(s) may or may not have been created (${parts
        .map((part) => part.id)
        .join(
          ', '
        )}); look those changes up before retrying — if they exist, retire the original by hand instead of splitting it again`;
      if (error instanceof Error) {
        error.message = `${error.message}. ${recovery}`;
        throw error;
      }
      throw storeError(
        SoftwareFactoryStoreErrorCode.RequestFailed,
        `${String(error)}. ${recovery}`
      );
    }

    const partList = quoteForEventDetail(
      created.map((part) => `- ${part.title}`).join('\n')
    );
    let results: SoftwareFactoryStoreResult[];
    try {
      results = await this.retireInBatch(
        workstream.id,
        change,
        {
          reason: `${quoteForEventDetail(reason)}\n\nSplit into:\n${partList}`,
          eventTitle: eventTitle('Change split: ', change.title),
          closeReason: SoftwareFactoryChangeCloseReason.Split,
          closedBy: input.closedBy,
        },
        [
          {
            op: 'create',
            entity: 'events',
            data: created.map((part) => ({
              workstreamId: workstream.id,
              changeId: part.id,
              severity: SoftwareFactoryEventSeverity.Info,
              stage: SoftwareFactoryWorkstreamStage.Triage,
              title: eventTitle('Split out of: ', change.title),
              detail: `${quoteForEventDetail(reason)}\n\nThis change carries part of the evidence originally filed as "${quoteForEventDetail(change.title)}", which was retired by the split.`,
            })),
          },
        ]
      );
    } catch (error) {
      const recovery = `The split's ${created.length} part(s) were already created and carry its evidence (${created
        .map((part) => part.id)
        .join(
          ', '
        )}); retire the original by hand instead of splitting it again`;
      // Annotated in place rather than re-wrapped: `SoftwareFactoryStoreError`
      // is only one of the shapes that reach here — `batch` converts a non-2xx
      // response, but a rejected `fetch` or a malformed body escapes as a raw
      // `TypeError`/`SyntaxError`, and those are precisely the failures where
      // the client cannot tell whether the retire committed, so they need the
      // part ids most. Rethrowing the same object also keeps
      // `SoftwareFactoryStoreBatchError`'s `opCode`, `opIndex`, and metadata,
      // which building a fresh `storeError` would drop.
      if (error instanceof Error) {
        error.message = `${error.message}. ${recovery}`;
        throw error;
      }
      throw storeError(
        SoftwareFactoryStoreErrorCode.RequestFailed,
        `${String(error)}. ${recovery}`
      );
    }

    return {
      retired: requiredRowOf(SoftwareFactoryChangeSchema, results[0]),
      created,
      reopenedSignals: countOf(results[1]),
    };
  }

  /**
   * Soft-deletes one change and cancels its pending activities, which
   * `claimActivity` would otherwise hand to a worker for a change no reader
   * returns. An `in_progress` activity is left to finish, as with a retire.
   * Its signals are not touched: they keep `changeId` and
   * `status: 'triaged'` while pointing at a row no reader returns, so the
   * evidence is invisible to triage rather than back in front of it. Reach for
   * {@link SoftwareFactoryStore.retireChange} unless the change should never
   * have existed.
   */
  async deleteChange(changeId: string): Promise<ChangeRow> {
    const change = await this.requireChange(changeId);
    await this.batch([
      {
        op: 'update',
        entity: 'activities',
        where: {
          workstreamId: change.workstreamId,
          changeId,
          status: SoftwareFactoryActivityStatus.Pending,
        },
        data: {
          status: SoftwareFactoryActivityStatus.Canceled,
          completedAt: nowIso(),
        },
      },
      { op: 'delete', entity: 'changes', where: { id: changeId } },
    ]);
    return change;
  }

  // ── Activities ───────────────────────────────────────────────────────────

  async createActivity(input: CreateActivityInput): Promise<ActivityRow> {
    if (
      input.intent !== undefined &&
      input.kind !== SoftwareFactoryActivityKind.Steward
    ) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.IntentNotApplicable,
        `Intent applies to steward activities only; this activity is ${input.kind}`
      );
    }
    const change = await this.requireChange(input.changeId);
    const fingerprint =
      input.fingerprint !== undefined
        ? canonicalizeFingerprint(input.fingerprint)
        : undefined;
    if (input.kind === SoftwareFactoryActivityKind.Steward) {
      // The sweep re-evaluates every open PR on a fixed cadence and cannot
      // remember what the last pass concluded; the guard is that memory.
      const history = await this.listActivities({
        changeId: change.id,
        kind: SoftwareFactoryActivityKind.Steward,
        limit: STEWARD_GUARD_HISTORY_LIMIT,
      });
      const refusal = evaluateStewardGuard(history, fingerprint, Date.now());
      if (refusal) throw refusal;
    }
    const operation: SoftwareFactoryStoreOperation = {
      op: 'create',
      entity: 'activities',
      data: [
        {
          ...(input.id !== undefined && { id: input.id }),
          changeId: change.id,
          workstreamId: change.workstreamId,
          kind: input.kind,
          ...(input.parentActivityId !== undefined && {
            parentActivityId: input.parentActivityId,
          }),
          ...(fingerprint !== undefined && { fingerprint }),
          ...(input.intent !== undefined && { intent: input.intent }),
        },
      ],
    };
    let result: SoftwareFactoryStoreResult | undefined;
    try {
      [result] = await this.batch([operation]);
    } catch (error) {
      // The history read above and this insert are separate requests, so two
      // sweeps can both see no live pass. `uq_activities_live_steward` is the
      // authoritative check. The only other unique key is a caller-supplied
      // id, which names a pass already queued; either way the pass exists.
      if (
        input.kind === SoftwareFactoryActivityKind.Steward &&
        isConflict(error, 0)
      ) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.StewardAlreadyLive,
          'A steward pass is already pending or in progress on this change'
        );
      }
      throw error;
    }
    return stitchActivity(
      requiredRowOf(SoftwareFactoryActivitySchema, result),
      change
    );
  }

  async getActivity(activityId: string): Promise<ActivityRow | undefined> {
    const found = await this.getActivityWithChange(activityId);
    return found?.activity;
  }

  private async getActivityWithChange(
    activityId: string
  ): Promise<
    { activity: ActivityRow; change: ChangeRow | undefined } | undefined
  > {
    const [result] = await this.batch([
      { op: 'get', entity: 'activities', where: { id: activityId } },
    ]);
    const row = rowOf(SoftwareFactoryActivitySchema, result);
    if (!row) return undefined;
    const change = await this.getChange(row.changeId);
    return { activity: stitchActivity(row, change), change };
  }

  private async requireActivityWithChange(
    activityId: string
  ): Promise<{ activity: ActivityRow; change: ChangeRow | undefined }> {
    const found = await this.getActivityWithChange(activityId);
    if (!found) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.ActivityNotFound,
        'Activity not found'
      );
    }
    return found;
  }

  async listActivities(
    filter: ListActivitiesFilter = {}
  ): Promise<ActivityRow[]> {
    return (await this.listActivitiesPage(filter)).rows;
  }

  /** One page of activities, newest first. */
  async listActivitiesPage(
    filter: ListActivitiesFilter = {}
  ): Promise<ListPage<ActivityRow>> {
    const where: SoftwareFactoryStoreWhere = {};
    if (filter.workstreamIdOrSlug !== undefined) {
      const workstream = await this.requireWorkstream(
        filter.workstreamIdOrSlug
      );
      where.workstreamId = workstream.id;
    }
    if (filter.changeId !== undefined) where.changeId = filter.changeId;
    if (filter.status !== undefined) where.status = filter.status;
    if (filter.kind !== undefined) where.kind = filter.kind;
    if (filter.awaitingReviewOnly)
      where.reviewStatus = SoftwareFactoryReviewStatus.Awaiting;
    return this.listActivitiesWhere(where, filter);
  }

  private async listActivitiesWhere(
    where: SoftwareFactoryStoreWhere,
    filter: { limit?: number; offset?: number; cursor?: string }
  ): Promise<ListPage<ActivityRow>> {
    const [result] = await this.batch([
      {
        op: 'list',
        entity: 'activities',
        where,
        orderBy: { column: 'createdAt', direction: 'desc' },
        limit: filter.limit ?? DEFAULT_LIST_LIMIT,
        ...(filter.offset !== undefined ? { offset: filter.offset } : {}),
        ...(filter.cursor !== undefined && { cursor: filter.cursor }),
      },
    ]);
    const page = pageOf(SoftwareFactoryActivitySchema, result);
    return { ...page, rows: await this.stitchActivities(page.rows) };
  }

  /** Joins parent change titles/descriptions onto raw activity rows. */
  private async stitchActivities(
    rows: ActivityWireRow[]
  ): Promise<ActivityRow[]> {
    if (rows.length === 0) return [];
    const changeIds = [...new Set(rows.map((row) => row.changeId))];
    const [result] = await this.batch([
      {
        op: 'list',
        entity: 'changes',
        where: { id: { in: changeIds } },
        limit: Math.min(changeIds.length, SOFTWARE_FACTORY_STORE_MAX_ITEMS),
      },
    ]);
    const changes = new Map(
      rowsOf(SoftwareFactoryChangeSchema, result).map((change) => [
        change.id,
        change,
      ])
    );
    return rows.map((row) => stitchActivity(row, changes.get(row.changeId)));
  }

  /**
   * Atomically claim the oldest pending activity for a worker (FIFO with
   * FOR UPDATE SKIP LOCKED) and roll the parent change to `in_progress`.
   *
   * A `failed` change is claimable again: worker-liveness recovery fails a
   * change whose work may still land, so a fresh claim clears the recorded
   * failure instead of leaving the change terminal forever.
   *
   * An activity whose change was deleted is canceled instead of returned, and
   * the next one is claimed. Older clients deleted changes without canceling
   * their pending work.
   *
   * `excludeChangeIds` skips activities whose change is already busy, for
   * callers that run a change's activities one at a time in a shared worker
   * session.
   */
  async claimActivity(
    workstreamIdOrSlug: string,
    workerId: string,
    options?: {
      kinds?: SoftwareFactoryActivityKind[];
      excludeChangeIds?: string[];
    }
  ): Promise<ActivityRow | undefined> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    for (let skipped = 0; skipped <= MAX_ORPHANED_CLAIM_SKIPS; skipped++) {
      const claimed = await this.claimNextActivity(
        workstream.id,
        workerId,
        options
      );
      if (claimed !== 'orphaned') return claimed;
    }
    return undefined;
  }

  private async claimNextActivity(
    workstreamId: string,
    workerId: string,
    options?: {
      kinds?: SoftwareFactoryActivityKind[];
      excludeChangeIds?: string[];
    }
  ): Promise<ActivityRow | undefined | 'orphaned'> {
    const [claimed] = await this.batch([
      {
        op: 'update',
        entity: 'activities',
        where: {
          workstreamId,
          status: 'pending',
          ...(options?.kinds !== undefined && {
            kind: { in: options.kinds },
          }),
          ...(options?.excludeChangeIds !== undefined &&
            options.excludeChangeIds.length > 0 && {
              changeId: { notIn: options.excludeChangeIds },
            }),
        },
        data: {
          status: 'in_progress',
          workerId,
          claimedAt: nowIso(),
          sessionId: null,
          error: null,
        },
        first: { column: 'createdAt', direction: 'asc' },
      },
    ]);
    const row = rowOf(SoftwareFactoryActivitySchema, claimed);
    if (!row) return undefined;

    const { changeId } = row;
    const [, changeResult] = await this.batch([
      {
        op: 'update',
        entity: 'changes',
        where: {
          id: changeId,
          status: { in: ['pending', 'in_review', 'failed'] },
        },
        data: { status: 'in_progress', error: null, completedAt: null },
      },
      { op: 'get', entity: 'changes', where: { id: changeId } },
    ]);
    const change = rowOf(SoftwareFactoryChangeSchema, changeResult);
    if (change) return stitchActivity(row, change);
    await this.batch([
      {
        op: 'update',
        entity: 'activities',
        where: {
          id: row.id,
          status: SoftwareFactoryActivityStatus.InProgress,
          workerId,
        },
        data: {
          status: SoftwareFactoryActivityStatus.Canceled,
          completedAt: nowIso(),
        },
      },
    ]);
    return 'orphaned';
  }

  /** Steward passes on the activity's change that finished before it, newest first. */
  private async listPriorStewardPasses(
    activity: Pick<ActivityRow, 'changeId' | 'id'>
  ): Promise<ActivityRow[]> {
    const history = await this.listActivities({
      changeId: activity.changeId,
      kind: SoftwareFactoryActivityKind.Steward,
      limit: STEWARD_GUARD_HISTORY_LIMIT,
    });
    return history.filter((entry) => entry.id !== activity.id);
  }

  /**
   * One warning when the pass being recorded is the retry that exhausts the
   * budget for its pull-request state. The guard refuses further passes on
   * that state, so without this nothing tells a human why stewarding stopped.
   *
   * Only the pass's first terminal transition can emit it: liveness recovery
   * may fail a pass whose worker later completes it from `failed`, and both
   * updates count the same four retries.
   */
  private async buildStewardRetriesExhaustedEvent(
    activity: ActivityRow,
    detail: string | undefined
  ): Promise<SoftwareFactoryStoreOperation[]> {
    if (
      activity.fingerprint === undefined ||
      isTerminalActivityStatus(activity.status)
    ) {
      return [];
    }
    const prior = await this.listPriorStewardPasses(activity);
    const retries =
      1 + countConsecutiveStewardRetries(prior, activity.fingerprint);
    if (retries !== STEWARD_RETRY_MAX_ATTEMPTS) return [];
    const summary = `${retries} steward passes retried this pull-request state without success. No further pass runs until the pull request changes; it needs a human.`;
    return [
      {
        op: 'create',
        entity: 'events',
        data: [
          {
            workstreamId: activity.workstreamId,
            severity: 'warning',
            stage: 'worker',
            title: `Steward retries exhausted: ${activity.changeTitle}`,
            detail: detail !== undefined ? `${detail}\n\n${summary}` : summary,
          },
        ],
      },
    ];
  }

  /**
   * One notice the first time a steward pass finds the PR waiting only on a
   * human. Later passes reaching the same conclusion stay silent, so the
   * notice cannot repeat on every sweep the way a memory-based rule did.
   */
  private async buildStewardReadyToMergeEvent(
    activity: ActivityRow,
    changeResult: string | undefined
  ): Promise<SoftwareFactoryStoreOperation[]> {
    const prior = await this.listPriorStewardPasses(activity);
    if (prior[0]?.outcome === SoftwareFactoryStewardOutcome.NoActionHumanGate) {
      return [];
    }
    const pullRequestUrl = changeResult?.match(/https?:\/\/\S+/)?.[0];
    const base =
      'The pull request passed every check a steward can drive and is only waiting on a human to review and merge it.';
    return [
      {
        op: 'create',
        entity: 'events',
        data: [
          {
            workstreamId: activity.workstreamId,
            severity: 'info',
            stage: 'worker',
            title: `${activity.changeTitle} is ready to merge`,
            detail:
              pullRequestUrl !== undefined
                ? `${base} Review and merge ${pullRequestUrl}`
                : base,
          },
        ],
      },
    ];
  }

  /**
   * Compare-and-set update (via `expectedStatus`), plus change roll-ups:
   * `requestReview` moves the change to `in_review` and records an inbox
   * event; a completed `implementation` completes the change; a `failed`
   * activity fails the change (with an error event). All effects execute in
   * one atomic batch.
   *
   * The roll-ups accept a `failed` change as a source status and clear its
   * recorded failure: a change failed by worker-liveness recovery must be
   * able to leave `failed` when the work it was waiting on lands late.
   */
  async updateActivity(
    activityId: string,
    input: UpdateActivityInput
  ): Promise<ActivityRow> {
    const { activity, change } =
      await this.requireActivityWithChange(activityId);
    if (
      input.outcome !== undefined &&
      activity.kind !== SoftwareFactoryActivityKind.Steward
    ) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.OutcomeNotApplicable,
        `Outcome applies to steward activities only; this activity is ${activity.kind}`
      );
    }
    const requiresLifecycleCas =
      input.requestReview === true ||
      (input.status !== undefined && isTerminalActivityStatus(input.status));
    // An explicit `expectedStatus` narrows the lifecycle CAS but never widens
    // it to a settled source: re-finishing a completed investigation would
    // otherwise queue a second implementation. `failed` stays a valid source
    // so a worker the pool gave up on can still settle its run.
    if (
      requiresLifecycleCas &&
      (input.expectedStatus === SoftwareFactoryActivityStatus.Completed ||
        input.expectedStatus === SoftwareFactoryActivityStatus.Canceled)
    ) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.StaleStatus,
        `Activity status ${input.expectedStatus} is settled; a settled activity cannot be finished again`
      );
    }
    // The workstream's specification gate alone decides whether an
    // investigation waits for review, so an agent cannot add a gate the
    // autonomy level turned off, nor skip one it turned on.
    const requestReview =
      activity.kind === SoftwareFactoryActivityKind.Investigation &&
      (input.requestReview === true ||
        input.status === SoftwareFactoryActivityStatus.Completed)
        ? (await this.requireWorkstream(activity.workstreamId)).requireApproval
        : input.requestReview === true;

    const data = pick(input, [
      'status',
      'result',
      'error',
      'sessionId',
      'workerId',
      'retryCount',
      'outcome',
    ]);
    if (
      input.status === 'completed' ||
      input.status === 'failed' ||
      input.status === 'canceled'
    ) {
      data.completedAt = nowIso();
    }
    if (requestReview) {
      data.reviewStatus = SoftwareFactoryReviewStatus.Awaiting;
    }
    if (Object.keys(data).length === 0) {
      return activity;
    }

    const changeScope = { id: activity.changeId };
    const operations: SoftwareFactoryStoreOperation[] = [
      {
        op: 'update',
        entity: 'activities',
        where: {
          id: activityId,
          ...(input.expectedStatus !== undefined
            ? { status: input.expectedStatus }
            : requiresLifecycleCas
              ? { status: { in: ['in_progress', 'failed'] } }
              : {}),
          ...(input.expectedWorkerId !== undefined && {
            workerId: input.expectedWorkerId,
          }),
        },
        data,
        require: true,
      },
    ];

    if (requestReview) {
      const reviewConfig = getReviewActivityConfig(activity.kind);
      operations.push(
        {
          op: 'update',
          entity: 'changes',
          where: {
            ...changeScope,
            status: { in: ['pending', 'in_progress', 'failed'] },
          },
          data: {
            status: 'in_review',
            error: null,
            completedAt: null,
            ...(activity.kind === SoftwareFactoryActivityKind.ChangeReview &&
              input.result !== undefined && {
                description: input.result,
              }),
          },
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: activity.workstreamId,
              severity: 'info',
              stage: 'worker',
              title: eventTitle(
                `${reviewConfig.eventSubject} ready for review: `,
                activity.changeTitle
              ),
              detail: reviewConfig.reviewRequestDetail,
            },
          ],
        }
      );
    } else if (
      input.status === SoftwareFactoryActivityStatus.Completed &&
      activity.kind === SoftwareFactoryActivityKind.Investigation
    ) {
      const reviewConfig = getReviewActivityConfig(activity.kind);
      operations.push(
        {
          op: 'create',
          entity: 'activities',
          data: [
            buildFollowUpActivity(activity, reviewConfig.approvalFollowUpKind),
          ],
        },
        {
          op: 'update',
          entity: 'changes',
          where: {
            ...changeScope,
            status: { in: ['pending', 'in_progress', 'failed'] },
          },
          data: { status: 'pending', error: null, completedAt: null },
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: activity.workstreamId,
              severity: 'info',
              stage: 'worker',
              title: eventTitle(
                'Investigation completed: ',
                activity.changeTitle
              ),
              detail:
                'The specification review gate is disabled, so implementation was queued.',
            },
          ],
        }
      );
    } else if (
      activity.kind === SoftwareFactoryActivityKind.ChangeReview &&
      input.result !== undefined
    ) {
      operations.push({
        op: 'update',
        entity: 'changes',
        where: changeScope,
        data: { description: input.result },
      });
    } else if (
      input.status === 'completed' &&
      activity.kind === 'implementation' &&
      input.requestSteward
    ) {
      // The implementation opened a PR that is not yet merged. Route the
      // change to `implemented` (not `completed`); the steward sweep owns the
      // remaining lifecycle transitions once the PR is green and merged.
      // A worker that was already in flight must not reopen a change after
      // it was retired or its PR merged.
      const result =
        input.result !== undefined ? input.result : activity.result;
      operations.push(
        {
          op: 'update',
          entity: 'changes',
          where: {
            ...changeScope,
            status: { notIn: ['canceled', 'declined', 'completed', 'skipped'] },
          },
          data: {
            status: 'implemented',
            result: result ?? null,
            error: null,
            completedAt: null,
            closeReason: null,
            closedBy: null,
          },
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: activity.workstreamId,
              severity: 'info',
              stage: 'worker',
              title: eventTitle(
                'PR opened, awaiting steward: ',
                activity.changeTitle
              ),
              detail:
                'The pull request is open for follow-up. The steward sweep follows the workstream’s configured approval and auto-merge settings.',
            },
          ],
        }
      );
    } else if (
      input.status === 'completed' &&
      activity.kind === 'implementation'
    ) {
      const result =
        input.result !== undefined ? input.result : activity.result;
      operations.push(
        {
          op: 'update',
          entity: 'changes',
          where: {
            ...changeScope,
            status: { notIn: ['canceled', 'declined', 'skipped'] },
          },
          data: {
            status: 'completed',
            result: result ?? null,
            error: null,
            completedAt: nowIso(),
          },
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: activity.workstreamId,
              severity: 'info',
              stage: 'worker',
              title: eventTitle(
                'Implementation completed: ',
                activity.changeTitle
              ),
              ...(result !== undefined && {
                detail: quoteForEventDetail(result),
              }),
            },
          ],
        }
      );
    } else if (input.status === 'failed' && activity.kind !== 'steward') {
      const error = input.error !== undefined ? input.error : activity.error;
      operations.push(
        {
          op: 'update',
          entity: 'changes',
          where: {
            ...changeScope,
            status: { notIn: ['canceled', 'declined', 'completed', 'skipped'] },
          },
          data: {
            status: 'failed',
            error: error ?? null,
            completedAt: nowIso(),
          },
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: activity.workstreamId,
              severity: 'error',
              stage: 'worker',
              title: eventTitle('Activity failed: ', activity.changeTitle),
              ...(error !== undefined && {
                detail: quoteForEventDetail(error),
              }),
            },
          ],
        }
      );
    } else if (input.status === 'failed') {
      // A steward fix pass that fails does not fail the change: the PR is
      // still open, so the change stays `implemented` for the next steward
      // sweep to retry. Record the failure for visibility only.
      const error = input.error !== undefined ? input.error : activity.error;
      operations.push(
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: activity.workstreamId,
              severity: 'warning',
              stage: 'worker',
              title: eventTitle('Steward pass failed: ', activity.changeTitle),
              ...(error !== undefined && {
                detail: quoteForEventDetail(error),
              }),
            },
          ],
        },
        ...(await this.buildStewardRetriesExhaustedEvent(activity, error))
      );
    } else if (
      input.status === 'completed' &&
      activity.kind === SoftwareFactoryActivityKind.Steward
    ) {
      const result =
        input.result !== undefined ? input.result : activity.result;
      if (input.outcome === SoftwareFactoryStewardOutcome.Rerun) {
        operations.push(
          ...(await this.buildStewardRetriesExhaustedEvent(activity, result))
        );
      } else if (
        input.outcome === SoftwareFactoryStewardOutcome.NoActionHumanGate
      ) {
        operations.push(
          ...(await this.buildStewardReadyToMergeEvent(
            activity,
            change?.result
          ))
        );
      }
    } else if (input.status === 'canceled') {
      // A worker canceling its own run (duplicate/noise) closes the change
      // as skipped; administratively canceled activities on settled changes
      // are left alone. `failed` is accepted so a worker the pool gave up on
      // can still close out its change instead of leaving it stuck failed.
      operations.push(
        {
          op: 'update',
          entity: 'changes',
          where: { ...changeScope, status: { in: ['in_progress', 'failed'] } },
          data: {
            status: 'skipped',
            error: null,
            completedAt: nowIso(),
            closeReason: SoftwareFactoryChangeCloseReason.WorkerCanceled,
            closedBy: null,
          },
        },
        // Closing a change left no trace, which made a worker discarding its
        // own work indistinguishable from work that was never picked up. The
        // event is unconditional while the update above is not, so it may
        // describe a change that was already settled; the copy says what the
        // worker decided rather than asserting the change moved.
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: activity.workstreamId,
              changeId: activity.changeId,
              severity: SoftwareFactoryEventSeverity.Warning,
              stage: SoftwareFactoryWorkstreamStage.Worker,
              title: eventTitle(
                'Worker canceled its run: ',
                activity.changeTitle
              ),
              detail:
                input.result !== undefined && input.result !== ''
                  ? quoteForEventDetail(input.result)
                  : 'The worker judged this change not worth doing, which closes it as skipped. Its evidence stays linked to it.',
            },
          ],
        }
      );
    }

    operations.push({
      op: 'get',
      entity: 'activities',
      where: { id: activityId },
    });

    try {
      const results = await this.batch(operations);
      const updated = rowOf(
        SoftwareFactoryActivitySchema,
        results[results.length - 1]
      );
      if (!updated) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.ActivityNotFound,
          'Activity not found'
        );
      }
      return stitchActivity(updated, {
        title: activity.changeTitle,
        description: activity.changeDescription,
      });
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        const existing = await this.getActivity(activityId);
        if (!existing) {
          throw storeError(
            SoftwareFactoryStoreErrorCode.ActivityNotFound,
            'Activity not found'
          );
        }
        throw storeError(
          SoftwareFactoryStoreErrorCode.StaleStatus,
          staleActivityMessage(existing.status, input.expectedStatus)
        );
      }
      throw error;
    }
  }

  /**
   * Resolves an awaiting review. A `change_review` approval queues the first
   * investigation, while an investigation approval queues implementation.
   * Comments queue a follow-up of the reviewed kind so the proposal or
   * specification can be revised. Declining closes the change. All effects
   * run in one atomic batch; resolving a non-awaiting activity throws
   * `review_not_pending`. A change failed by worker-liveness recovery is still
   * resolvable: the roll-ups accept `failed` and clear the failure.
   * Inactive workstreams reject ordinary reviews. An explicit creation-session
   * review may resolve the two draft gates, leaving follow-ups pending for
   * manually initiated tests without enabling the worker pool.
   */
  async resolveActivityReview(
    activityId: string,
    input: ResolveReviewInput
  ): Promise<ResolveReviewResult> {
    const { activity } = await this.requireActivityWithChange(activityId);
    const reviewConfig = getReviewActivityConfig(activity.kind);
    const workstream = await this.requireWorkstream(activity.workstreamId);
    const isCreationReview = input.creationSessionId !== undefined;
    if (isCreationReview) {
      if (
        workstream.state !== SoftwareFactoryWorkstreamState.Draft ||
        !input.creationSessionId ||
        workstream.creationSessionId !== input.creationSessionId
      ) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.WorkstreamNotActive,
          'Creation reviews require this draft workstream’s creation session'
        );
      }
    } else {
      requireActiveWorkstream(workstream);
    }

    const reviewStatus =
      input.decision === SoftwareFactoryReviewDecision.Approved
        ? SoftwareFactoryReviewStatus.Approved
        : input.decision === SoftwareFactoryReviewDecision.Declined
          ? SoftwareFactoryReviewStatus.Declined
          : SoftwareFactoryReviewStatus.Commented;

    const operations: SoftwareFactoryStoreOperation[] = [
      {
        op: 'update',
        entity: 'activities',
        where: {
          id: activityId,
          reviewStatus: SoftwareFactoryReviewStatus.Awaiting,
        },
        data: {
          reviewStatus,
          reviewComment: input.comment ?? null,
          reviewedAt: nowIso(),
          ...(input.reviewerId !== undefined
            ? { reviewerId: input.reviewerId }
            : {}),
        },
        require: true,
      },
    ];

    if (input.creationSessionId !== undefined) {
      operations.push({
        op: 'update',
        entity: 'workstreams',
        where: {
          id: workstream.id,
          state: SoftwareFactoryWorkstreamState.Draft,
          creationSessionId: input.creationSessionId,
        },
        data: { state: SoftwareFactoryWorkstreamState.Draft },
        require: true,
      });
    }

    let followUpIndex: number | undefined;
    if (
      input.decision === SoftwareFactoryReviewDecision.Approved ||
      input.decision === SoftwareFactoryReviewDecision.Commented
    ) {
      const followUpKind =
        input.decision === SoftwareFactoryReviewDecision.Approved
          ? reviewConfig.approvalFollowUpKind
          : reviewConfig.revisionFollowUpKind;
      followUpIndex = operations.length;
      operations.push(
        {
          op: 'create',
          entity: 'activities',
          data: [buildFollowUpActivity(activity, followUpKind)],
        },
        {
          op: 'update',
          entity: 'changes',
          where: {
            id: activity.changeId,
            status: { in: ['in_review', 'failed'] },
          },
          data: { status: 'pending', error: null, completedAt: null },
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: activity.workstreamId,
              severity: 'info',
              stage: 'worker',
              title: eventTitle(
                `${reviewConfig.eventSubject} ${
                  input.decision === SoftwareFactoryReviewDecision.Approved
                    ? 'approved'
                    : 'feedback'
                }: `,
                activity.changeTitle
              ),
              ...(input.decision === SoftwareFactoryReviewDecision.Approved
                ? {
                    detail: reviewConfig.approvalDetail,
                  }
                : input.comment !== undefined && { detail: input.comment }),
            },
          ],
        }
      );
    } else {
      operations.push(
        {
          op: 'update',
          entity: 'changes',
          where: {
            id: activity.changeId,
            status: { in: ['in_review', 'failed'] },
          },
          data: {
            status: 'declined',
            error: null,
            completedAt: nowIso(),
            closeReason: SoftwareFactoryChangeCloseReason.Declined,
            closedBy: input.reviewerId ?? null,
          },
        },
        {
          op: 'create',
          entity: 'events',
          data: [
            {
              workstreamId: activity.workstreamId,
              severity: 'info',
              stage: 'worker',
              title: eventTitle(
                `${reviewConfig.eventSubject} declined: `,
                activity.changeTitle
              ),
              ...(input.comment !== undefined && { detail: input.comment }),
            },
          ],
        }
      );
    }

    const finalGetIndex = operations.length;
    operations.push({
      op: 'get',
      entity: 'activities',
      where: { id: activityId },
    });

    try {
      const results = await this.batch(operations);
      const changeInfo = {
        title: activity.changeTitle,
        description: activity.changeDescription,
      };
      const resolvedRow = rowOf(
        SoftwareFactoryActivitySchema,
        results[finalGetIndex]
      );
      if (!resolvedRow) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.ActivityNotFound,
          'Activity not found'
        );
      }
      return {
        activity: stitchActivity(resolvedRow, changeInfo),
        followUpActivity:
          followUpIndex !== undefined
            ? stitchActivity(
                requiredRowOf(
                  SoftwareFactoryActivitySchema,
                  results[followUpIndex]
                ),
                changeInfo
              )
            : undefined,
      };
    } catch (error) {
      if (isCreationReview && isRequireFailed(error, 1)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.WorkstreamNotActive,
          'The workstream’s creation session or state changed. Refresh before reviewing.'
        );
      }
      if (isRequireFailed(error, 0)) {
        const existing = await this.getActivity(activityId);
        if (!existing) {
          throw storeError(
            SoftwareFactoryStoreErrorCode.ActivityNotFound,
            'Activity not found'
          );
        }
        throw storeError(
          SoftwareFactoryStoreErrorCode.ReviewNotPending,
          'Activity is not awaiting review'
        );
      }
      throw error;
    }
  }

  /** Soft-deletes one activity. Does not cascade to follow-up activities. */
  async deleteActivity(activityId: string): Promise<ActivityRow> {
    const { activity } = await this.requireActivityWithChange(activityId);
    await this.batch([
      { op: 'delete', entity: 'activities', where: { id: activityId } },
    ]);
    return activity;
  }

  // ── Events ───────────────────────────────────────────────────────────────

  async addEvent(
    workstreamIdOrSlug: string,
    input: AddEventInput
  ): Promise<EventRow> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const [result] = await this.batch([
      {
        op: 'create',
        entity: 'events',
        data: [
          {
            workstreamId: workstream.id,
            ...pick(input, [
              'severity',
              'stage',
              'title',
              'detail',
              'changeId',
            ]),
          },
        ],
      },
    ]);
    return requiredRowOf(SoftwareFactoryEventSchema, result);
  }

  /**
   * Adds an event under a caller-chosen id. A second add with the same id
   * writes nothing, so concurrent writers of a once-only event cannot
   * duplicate it. Answers whether this call wrote the event.
   */
  async addEventOnce(
    workstreamIdOrSlug: string,
    id: string,
    input: AddEventInput
  ): Promise<boolean> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const [result] = await this.batch([
      {
        op: 'create',
        entity: 'events',
        onConflict: 'skip',
        data: [
          {
            id,
            workstreamId: workstream.id,
            ...pick(input, [
              'severity',
              'stage',
              'title',
              'detail',
              'changeId',
            ]),
          },
        ],
      },
    ]);
    return rowsOf(SoftwareFactoryEventSchema, result).length > 0;
  }

  async listEvents(
    workstreamIdOrSlug: string,
    filter?: ListEventsFilter
  ): Promise<EventRow[]> {
    return (await this.listEventsPage(workstreamIdOrSlug, filter)).rows;
  }

  /** One page of a workstream's events, newest first. */
  async listEventsPage(
    workstreamIdOrSlug: string,
    filter?: ListEventsFilter
  ): Promise<ListPage<EventRow>> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    return this.listEventsWhere({ workstreamId: workstream.id }, filter);
  }

  /**
   * The trail of what has happened to one change: evidence attached to it, its
   * specification revised, it being retired or split, a worker discarding its own
   * run, someone merging its pull request from the app. Ordered newest first
   * like the inbox feed.
   *
   * Only events that are the sole record of a decision carry a change id.
   * Lifecycle transitions — review requested, approved, declined, implementation
   * completed or failed — are deliberately left unattributed even though the
   * change is known when they are written: each already has an activity row, and
   * attributing them as well would make every change's history report the same
   * step twice.
   *
   * Events recorded before events carried a change id are not reachable here
   * either, so an empty trail means "nothing attributed", not "nothing happened".
   */
  async listEventsForChange(
    changeId: string,
    filter?: { limit?: number }
  ): Promise<EventRow[]> {
    return (await this.listEventsWhere({ changeId }, filter)).rows;
  }

  /** Events across every workstream in the org (the global inbox feed). */
  async listAllEvents(filter?: ListEventsFilter): Promise<EventRow[]> {
    return (await this.listEventsWhere({}, filter)).rows;
  }

  private async listEventsWhere(
    where: SoftwareFactoryStoreWhere,
    filter?: ListEventsFilter
  ): Promise<ListPage<EventRow>> {
    const [result] = await this.batch([
      {
        op: 'list',
        entity: 'events',
        where: {
          ...where,
          ...(filter?.unreadOnly && { read: false }),
          ...(filter?.severity && { severity: filter.severity }),
        },
        orderBy: { column: 'createdAt', direction: 'desc' },
        limit: filter?.limit ?? DEFAULT_LIST_LIMIT,
        ...(filter?.offset !== undefined ? { offset: filter.offset } : {}),
        ...(filter?.cursor !== undefined && { cursor: filter.cursor }),
      },
    ]);
    return pageOf(SoftwareFactoryEventSchema, result);
  }

  // ── Memory reads ─────────────────────────────────────────────────────────

  /**
   * Counts one read of each note: the server adds a repeat of the same
   * (workstream, stage, note, kind) to that row's `count`. Takes the
   * workstream id because the caller just resolved the workstream to read
   * its memory file. One request, so the reads land or fail together; one
   * create per `SOFTWARE_FACTORY_STORE_MAX_ITEMS` notes because that is the
   * most a create takes. `signal` bounds the request for a caller that has
   * already produced its output and only records the usage.
   */
  async recordMemoryReads(
    workstreamId: string,
    input: RecordMemoryReadsInput,
    signal?: AbortSignal
  ): Promise<void> {
    if (input.noteIds.length === 0) return;
    const operations: SoftwareFactoryStoreOperation[] = [];
    for (
      let start = 0;
      start < input.noteIds.length;
      start += SOFTWARE_FACTORY_STORE_MAX_ITEMS
    ) {
      operations.push({
        op: 'create',
        entity: 'memory_reads',
        data: input.noteIds
          .slice(start, start + SOFTWARE_FACTORY_STORE_MAX_ITEMS)
          .map((noteId) => ({
            workstreamId,
            stage: input.stage,
            kind: input.kind,
            noteId,
          })),
      });
    }
    await this.batch(operations, signal);
  }

  /** One page of a workstream's memory read counts, newest first read first. */
  async listMemoryReads(
    workstreamIdOrSlug: string,
    filter?: ListMemoryReadsFilter
  ): Promise<ListPage<SoftwareFactoryMemoryRead>> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const [result] = await this.batch([
      {
        op: 'list',
        entity: 'memory_reads',
        where: {
          workstreamId: workstream.id,
          ...(filter?.stage !== undefined && { stage: filter.stage }),
        },
        orderBy: { column: 'createdAt', direction: 'desc' },
        limit: filter?.limit ?? DEFAULT_LIST_LIMIT,
        ...(filter?.cursor !== undefined && { cursor: filter.cursor }),
      },
    ]);
    return pageOf(SoftwareFactoryMemoryReadSchema, result);
  }

  /** Marks the given events (or all unread when omitted) read; returns the count. */
  async markEventsRead(
    workstreamIdOrSlug: string,
    eventIds?: string[]
  ): Promise<number> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    if (eventIds && eventIds.length === 0) return 0;
    const [result] = await this.batch([
      {
        op: 'update',
        entity: 'events',
        where: {
          workstreamId: workstream.id,
          read: false,
          ...(eventIds !== undefined && { id: { in: eventIds } }),
        },
        data: { read: true },
      },
    ]);
    return countOf(result);
  }

  /** Marks the given events unread; returns the count. */
  async markEventsUnread(
    workstreamIdOrSlug: string,
    eventIds: string[]
  ): Promise<number> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    if (eventIds.length === 0) return 0;
    const [result] = await this.batch([
      {
        op: 'update',
        entity: 'events',
        where: {
          workstreamId: workstream.id,
          read: true,
          id: { in: eventIds },
        },
        data: { read: false },
      },
    ]);
    return countOf(result);
  }

  async getEvent(eventId: string): Promise<EventRow | undefined> {
    const [result] = await this.batch([
      { op: 'get', entity: 'events', where: { id: eventId } },
    ]);
    return rowOf(SoftwareFactoryEventSchema, result);
  }

  private async requireEvent(eventId: string): Promise<EventRow> {
    const event = await this.getEvent(eventId);
    if (!event) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.EventNotFound,
        'Event not found'
      );
    }
    return event;
  }

  /** Soft-deletes one event. */
  async deleteEvent(eventId: string): Promise<EventRow> {
    const event = await this.requireEvent(eventId);
    await this.batch([
      { op: 'delete', entity: 'events', where: { id: eventId } },
    ]);
    return event;
  }

  // ── Teams ──────────────────────────────────────────────────────────────
  //
  // Teams and membership live in Firestore behind dedicated REST routes (no
  // longer the batch store). The method surface is unchanged so daemon
  // services, CLI subcommands, and the web org chart stay thin; the acyclic
  // parent guard and reparent-on-delete now run server-side.

  /** Single-team endpoint (`GET`/`PATCH`/`DELETE`), team id appended + encoded. */
  private teamByIdEndpoint(id: string): string {
    return `${ORGANIZATION_TEAMS_ENDPOINT}/${encodeURIComponent(id)}`;
  }

  async createTeam(input: CreateTeamInput): Promise<TeamRow> {
    const { team } = await this.request(
      ORGANIZATION_TEAMS_ENDPOINT,
      {
        method: 'POST',
        body: pick(input, [
          'name',
          'parentTeamId',
          'leadId',
          'emoji',
          'color',
          'icon',
        ]),
      },
      CreateTeamResponseSchema
    );
    return team;
  }

  async getTeam(id: string): Promise<TeamRow | undefined> {
    try {
      const { team } = await this.request(
        this.teamByIdEndpoint(id),
        { method: 'GET' },
        GetTeamResponseSchema
      );
      return team;
    } catch (error) {
      if (isStoreErrorCode(error, SoftwareFactoryStoreErrorCode.TeamNotFound)) {
        return undefined;
      }
      throw error;
    }
  }

  async listTeams(filter?: { parentTeamId?: string }): Promise<TeamRow[]> {
    const query =
      filter?.parentTeamId !== undefined
        ? `?parentTeamId=${encodeURIComponent(filter.parentTeamId)}`
        : '';
    const { teams } = await this.request(
      `${ORGANIZATION_TEAMS_ENDPOINT}${query}`,
      { method: 'GET' },
      ListTeamsResponseSchema
    );
    return teams;
  }

  async updateTeam(id: string, input: UpdateTeamInput): Promise<TeamRow> {
    const data = pick(input, [
      'name',
      'parentTeamId',
      'leadId',
      'emoji',
      'color',
      'icon',
      'dashboardUrl',
    ]);
    // The update route rejects an empty patch; preserve the prior no-op
    // semantics by returning the current row unchanged.
    if (Object.keys(data).length === 0) return this.requireTeam(id);
    const { team } = await this.request(
      this.teamByIdEndpoint(id),
      { method: 'PATCH', body: data },
      UpdateTeamResponseSchema
    );
    return team;
  }

  /**
   * Deletes a team. The route re-parents direct sub-teams onto the deleted
   * team's own parent and clears membership + service-account link indexes.
   */
  async deleteTeam(id: string): Promise<TeamRow> {
    const { team } = await this.request(
      this.teamByIdEndpoint(id),
      { method: 'DELETE' },
      DeleteTeamResponseSchema
    );
    return team;
  }

  private async requireTeam(id: string): Promise<TeamRow> {
    const team = await this.getTeam(id);
    if (!team) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.TeamNotFound,
        'Team not found'
      );
    }
    return team;
  }

  // ── Members ────────────────────────────────────────────────────────────
  //
  // Org users already live in Firestore `userProfiles`, so there is no member
  // mirror to seed; membership references org user ids directly.

  /**
   * Lists the org's user directory so team staffing can resolve names and
   * emails to the org user ids that membership rows reference. Requests the
   * backend's full page cap in one call; `search` narrows server-side.
   */
  async listOrgUsers(filter?: { search?: string }): Promise<OrgUserRow[]> {
    const searchQuery = filter?.search
      ? `&search=${encodeURIComponent(filter.search)}`
      : '';
    const { members } = await this.request(
      `${ORGANIZATION_MEMBERS_ENDPOINT}?limit=${MAX_MEMBERS_PAGE_SIZE}${searchQuery}`,
      { method: 'GET' },
      ListOrgMembersResponseSchema
    );
    return members;
  }

  async listTeamMembers(filter?: {
    teamId?: string;
  }): Promise<TeamMemberRow[]> {
    const query =
      filter?.teamId !== undefined
        ? `?teamId=${encodeURIComponent(filter.teamId)}`
        : '';
    const { teamMembers } = await this.request(
      `${ORGANIZATION_TEAM_MEMBERS_ENDPOINT}${query}`,
      { method: 'GET' },
      ListTeamMembersResponseSchema
    );
    return teamMembers;
  }

  /**
   * Applies a membership diff to one team: added users are joined (idempotent
   * role upsert), removed users lose their membership. Returns the team's
   * membership after the change.
   */
  async updateTeamMembers(
    teamId: string,
    input: UpdateTeamMembersInput
  ): Promise<TeamMemberRow[]> {
    const { teamMembers } = await this.request(
      ORGANIZATION_TEAM_MEMBERS_ENDPOINT,
      {
        method: 'PUT',
        body: {
          teamId,
          add: input.add.map((member) => pick(member, ['userId', 'role'])),
          remove: input.remove,
        },
      },
      UpdateTeamMembersResponseSchema
    );
    return teamMembers;
  }

  // ── Goals ──────────────────────────────────────────────────────────────

  async createGoal(input: CreateGoalInput): Promise<GoalRow> {
    const [result] = await this.batch([
      {
        op: 'create',
        entity: 'goals',
        data: [
          pick(input, [
            'name',
            'scopeLevel',
            'scopeId',
            'description',
            'status',
            'customHtml',
          ]),
        ],
      },
    ]);
    return requiredRowOf(SoftwareFactoryGoalSchema, result);
  }

  async getGoal(id: string): Promise<GoalRow | undefined> {
    const [result] = await this.batch([
      { op: 'get', entity: 'goals', where: { id } },
    ]);
    return rowOf(SoftwareFactoryGoalSchema, result);
  }

  async listGoals(filter?: {
    scopeLevel?: SoftwareFactoryScopeLevel;
    scopeId?: string;
    status?: SoftwareFactoryGoalStatus;
  }): Promise<GoalRow[]> {
    const where: SoftwareFactoryStoreWhere = {
      ...(filter?.scopeLevel !== undefined && {
        scopeLevel: filter.scopeLevel,
      }),
      ...(filter?.scopeId !== undefined && { scopeId: filter.scopeId }),
      ...(filter?.status !== undefined && { status: filter.status }),
    };
    const [result] = await this.batch([
      {
        op: 'list',
        entity: 'goals',
        ...(Object.keys(where).length > 0 && { where }),
        orderBy: { column: 'createdAt', direction: 'desc' },
      },
    ]);
    return rowsOf(SoftwareFactoryGoalSchema, result);
  }

  async updateGoal(id: string, input: UpdateGoalInput): Promise<GoalRow> {
    const data = pick(input, [
      'name',
      'scopeLevel',
      'scopeId',
      'description',
      'status',
      'customHtml',
    ]);
    if (Object.keys(data).length === 0) return this.requireGoal(id);
    try {
      const [result] = await this.batch([
        { op: 'update', entity: 'goals', where: { id }, data, require: true },
      ]);
      return requiredRowOf(SoftwareFactoryGoalSchema, result);
    } catch (error) {
      if (isRequireFailed(error, 0)) {
        throw storeError(
          SoftwareFactoryStoreErrorCode.GoalNotFound,
          'Goal not found'
        );
      }
      throw error;
    }
  }

  async deleteGoal(id: string): Promise<GoalRow> {
    const goal = await this.requireGoal(id);
    await this.batch([{ op: 'delete', entity: 'goals', where: { id } }]);
    return goal;
  }

  private async requireGoal(id: string): Promise<GoalRow> {
    const goal = await this.getGoal(id);
    if (!goal) {
      throw storeError(
        SoftwareFactoryStoreErrorCode.GoalNotFound,
        'Goal not found'
      );
    }
    return goal;
  }

  /**
   * Requests an org-wide lifecycle snapshot. The backend turns these grouped
   * counts and oldest-row timestamps into gauges after the batch commits;
   * callers discard the returned rows and telemetry records no user content.
   */
  async recordTelemetrySnapshot(): Promise<void> {
    const operations: SoftwareFactoryStoreOperation[] = [
      { op: 'count', entity: 'workstreams', groupBy: 'state' },
      { op: 'count', entity: 'signals', groupBy: 'status' },
      { op: 'count', entity: 'changes', groupBy: 'status' },
      { op: 'count', entity: 'activities', groupBy: 'status' },
      {
        op: 'count',
        entity: 'activities',
        where: { reviewStatus: SoftwareFactoryReviewStatus.Awaiting },
      },
      {
        op: 'list',
        entity: 'signals',
        where: { status: SoftwareFactorySignalStatus.New },
        orderBy: { column: 'createdAt', direction: 'asc' },
        limit: 1,
      },
      {
        op: 'list',
        entity: 'changes',
        where: { status: SoftwareFactoryChangeStatus.Pending },
        orderBy: { column: 'createdAt', direction: 'asc' },
        limit: 1,
      },
      {
        op: 'list',
        entity: 'activities',
        where: { status: SoftwareFactoryActivityStatus.Pending },
        orderBy: { column: 'createdAt', direction: 'asc' },
        limit: 1,
      },
      {
        op: 'list',
        entity: 'activities',
        where: { reviewStatus: SoftwareFactoryReviewStatus.Awaiting },
        orderBy: { column: 'updatedAt', direction: 'asc' },
        limit: 1,
      },
    ];
    await this.batch(operations);
  }

  // ── Stats ────────────────────────────────────────────────────────────────

  /**
   * The work a workstream holds open against its caps. Read by the worker
   * pools before claiming and by the configuration UI, so both agree on what
   * "open" means (see `OPEN_CHANGE_STATUSES`).
   */
  async getOpenWork(workstreamIdOrSlug: string): Promise<WorkstreamOpenWork> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const [changes, awaitingSpecs, runningActivities] = await this.batch([
      {
        op: 'count',
        entity: 'changes',
        where: { workstreamId: workstream.id },
        groupBy: 'status',
      },
      {
        op: 'count',
        entity: 'activities',
        where: {
          workstreamId: workstream.id,
          kind: SoftwareFactoryActivityKind.Investigation,
          reviewStatus: SoftwareFactoryReviewStatus.Awaiting,
        },
      },
      {
        op: 'count',
        entity: 'activities',
        where: {
          workstreamId: workstream.id,
          status: SoftwareFactoryActivityStatus.InProgress,
        },
        groupBy: 'kind',
      },
    ]);
    const counts = collectStageStats(changes).counts;
    const running = collectStageStats(runningActivities).counts;
    // A running investigation only joins the review queue when the gate is
    // on; without it the result goes straight to implementation.
    const runningSpecs =
      workstream.requireApproval === true
        ? (running[SoftwareFactoryActivityKind.Investigation] ?? 0)
        : 0;
    const awaitingSpecCount = totalOf(awaitingSpecs);
    // `in_review` covers both a change awaiting approval and a change whose
    // specification awaits approval; the latter already holds a `specs` slot.
    const specHeldChanges = Math.min(
      counts[SoftwareFactoryChangeStatus.InReview] ?? 0,
      awaitingSpecCount
    );
    return {
      changes:
        OPEN_CHANGE_STATUSES.reduce(
          (sum, status) => sum + (counts[status] ?? 0),
          0
        ) - specHeldChanges,
      specs: awaitingSpecCount + runningSpecs,
      pullRequests:
        (counts[SoftwareFactoryChangeStatus.Implemented] ?? 0) +
        (running[SoftwareFactoryActivityKind.Implementation] ?? 0),
    };
  }

  async getStats(
    workstreamIdOrSlug: string,
    options?: { includeRunningActivities?: boolean }
  ): Promise<WorkstreamStats> {
    const workstream = await this.requireWorkstream(workstreamIdOrSlug);
    const scope: SoftwareFactoryStoreWhere = { workstreamId: workstream.id };
    const [
      signals,
      changes,
      activities,
      pendingActivitiesByKind,
      awaitingReviews,
      unreadEvents,
      runningActivitiesByKind,
    ] = await this.batch([
      {
        op: 'count',
        entity: 'signals',
        where: scope,
        groupBy: 'status',
        max: 'updatedAt',
      },
      {
        op: 'count',
        entity: 'changes',
        where: scope,
        groupBy: 'status',
        max: 'updatedAt',
      },
      {
        op: 'count',
        entity: 'activities',
        where: scope,
        groupBy: 'status',
        max: 'updatedAt',
      },
      {
        op: 'count',
        entity: 'activities',
        where: {
          ...scope,
          status: SoftwareFactoryActivityStatus.Pending,
        },
        groupBy: 'kind',
      },
      {
        op: 'count',
        entity: 'activities',
        where: {
          ...scope,
          reviewStatus: SoftwareFactoryReviewStatus.Awaiting,
        },
      },
      {
        op: 'count',
        entity: 'events',
        where: { ...scope, read: false },
      },
      ...(options?.includeRunningActivities
        ? [
            {
              op: 'count' as const,
              entity: 'activities' as const,
              where: {
                ...scope,
                status: SoftwareFactoryActivityStatus.InProgress,
              },
              groupBy: 'kind',
            },
          ]
        : []),
    ]);
    return {
      workstreamId: workstream.id,
      slug: workstream.slug,
      state: workstream.state,
      signals: collectStageStats(signals),
      changes: collectStageStats(changes),
      activities: collectStageStats(activities),
      pendingActivitiesByKind: collectStageStats(pendingActivitiesByKind)
        .counts,
      ...(runningActivitiesByKind
        ? {
            runningActivitiesByKind: collectStageStats(runningActivitiesByKind)
              .counts,
          }
        : {}),
      awaitingReviews: totalOf(awaitingReviews),
      unreadEvents: totalOf(unreadEvents),
    };
  }

  /**
   * Org-wide per-workstream aggregates for the Workstreams table. One batched
   * request of `workstreamId`-grouped count ops keeps totals accurate past the
   * row-list cap: all-time signals and changes created, the awaiting-review
   * backlog, and the most recent signal/change/activity update per workstream
   * for sorting by recent activity.
   */
  async listWorkstreamStats(): Promise<WorkstreamActivityStats[]> {
    const [signals, changes, awaitingReviews, activities] = await this.batch([
      {
        op: 'count',
        entity: 'signals',
        groupBy: 'workstreamId',
        max: 'updatedAt',
      },
      {
        op: 'count',
        entity: 'changes',
        groupBy: 'workstreamId',
        max: 'updatedAt',
      },
      {
        op: 'count',
        entity: 'activities',
        where: { reviewStatus: SoftwareFactoryReviewStatus.Awaiting },
        groupBy: 'workstreamId',
      },
      {
        op: 'count',
        entity: 'activities',
        groupBy: 'workstreamId',
        max: 'updatedAt',
      },
    ]);
    const signalGroups = indexCountGroups(signals);
    const changeGroups = indexCountGroups(changes);
    const reviewGroups = indexCountGroups(awaitingReviews);
    const activityGroups = indexCountGroups(activities);
    const workstreamIds = new Set<string>([
      ...signalGroups.keys(),
      ...changeGroups.keys(),
      ...reviewGroups.keys(),
      ...activityGroups.keys(),
    ]);
    return [...workstreamIds].map((workstreamId) => ({
      workstreamId,
      signalsCreated: signalGroups.get(workstreamId)?.count ?? 0,
      changesCreated: changeGroups.get(workstreamId)?.count ?? 0,
      needsReview: reviewGroups.get(workstreamId)?.count ?? 0,
      lastActivityAt: latestIso(
        signalGroups.get(workstreamId)?.max,
        changeGroups.get(workstreamId)?.max,
        activityGroups.get(workstreamId)?.max
      ),
    }));
  }

  /**
   * Result texts of the implementation and steward activities in the given
   * workstreams, the passes that open and tend pull requests. The store
   * cannot search inside `result`, so clients derive per-workstream PR counts
   * from the links in these texts. Pages through every match.
   */
  async listPullRequestActivityResults(
    workstreamIds: readonly string[]
  ): Promise<Array<{ workstreamId: string; result: string }>> {
    const results: Array<{ workstreamId: string; result: string }> = [];
    for (
      let start = 0;
      start < workstreamIds.length;
      start += SOFTWARE_FACTORY_STORE_MAX_ITEMS
    ) {
      const workstreamIdChunk = workstreamIds.slice(
        start,
        start + SOFTWARE_FACTORY_STORE_MAX_ITEMS
      );
      for (let offset = 0; ; offset += SOFTWARE_FACTORY_STORE_MAX_ITEMS) {
        const [page] = await this.batch([
          {
            op: 'list',
            entity: 'activities',
            where: {
              workstreamId: { in: workstreamIdChunk },
              kind: {
                in: [
                  SoftwareFactoryActivityKind.Implementation,
                  SoftwareFactoryActivityKind.Steward,
                ],
              },
            },
            orderBy: { column: 'createdAt', direction: 'asc' },
            limit: SOFTWARE_FACTORY_STORE_MAX_ITEMS,
            offset,
          },
        ]);
        const rows = rowsOf(SoftwareFactoryActivitySchema, page);
        for (const row of rows) {
          if (row.result) {
            results.push({
              workstreamId: row.workstreamId,
              result: row.result,
            });
          }
        }
        if (rows.length < SOFTWARE_FACTORY_STORE_MAX_ITEMS) break;
      }
    }
    return results;
  }
}

/**
 * Wraps a transport in a store handle. `close()` is a no-op kept so call
 * sites treat the handle uniformly with other closable resources.
 */
export function createStoreHandle(
  fetchFn: SfStoreFetch
): SoftwareFactoryStoreHandle {
  return {
    store: new SoftwareFactoryStore(fetchFn),
    close: () => Promise.resolve(),
  };
}

/**
 * Soft-deletes every remote automation linked to the workstream by its
 * durable workstream id or legacy lifecycle tag. This mirrors a manual
 * remote-automation delete: the doc is soft-deleted and its backend schedule
 * loop self-terminates on its next wake. Returns the number of automations
 * the backend accepted for deletion.
 */
export async function removeLinkedRemoteAutomations(options: {
  fetchFn: SfStoreFetch;
  workstreamId: string;
}): Promise<number> {
  const { fetchFn, workstreamId } = options;
  const response = await fetchFn(
    `/api/v0/automations?${AUTOMATION_LIST_COMPAT_QUERY}`,
    { method: 'GET' }
  );
  if (!response.ok) {
    throw new MetaError('Failed to list remote automations for cleanup', {
      reason: 'sf_remote_automation_list_failed',
      statusCode: response.status,
      data: { workstreamId },
    });
  }
  const { automations } = AutomationListResponseSchema.parse(
    await response.json()
  );
  const linked = automations.filter((automation) =>
    isWorkstreamAutomation(automation, workstreamId)
  );

  let deleted = 0;
  for (const automation of linked) {
    const deleteResponse = await fetchFn(
      `/api/v0/automations/${encodeURIComponent(automation.id)}`,
      { method: 'DELETE' }
    );
    if (deleteResponse.ok) {
      deleted += 1;
    } else {
      logWarn('[sf] Failed to delete linked remote automation', {
        workstreamId,
        automationId: automation.id,
        statusCode: deleteResponse.status,
      });
    }
  }
  return deleted;
}
