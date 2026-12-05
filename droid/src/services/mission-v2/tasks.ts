import {
  MissionV2SessionKind,
  TASK_FIELDS_LIMITS,
  TASK_FILE,
  TASK_KEY_PATTERN,
  TASK_STATUS_HISTORY_MAX_ENTRIES,
  TASKS_DIRECTORY,
  WorkstreamTaskDocumentLinkSchema,
  WorkstreamTaskExperimentLinkSchema,
  WorkstreamTaskPrLinkSchema,
  WorkstreamTaskSchema,
  WorkstreamTaskSessionLinkSchema,
  WorkstreamTaskStatus,
  WorkstreamTaskUrlLinkSchema,
} from '@factory/common/session';
import { TaskIdSchema } from '@factory/droid-core/tools/definitions';
import { CONTEXT_BODY_MAX_BYTES } from '@factory/droid-sdk-core/protocol/context';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { readMissionAgentRoster } from '@factory/runtime/mission';
import { isRecord } from '@factory/utils/json';
import { matchMissionSessionIds } from '@factory/utils/mission';
import { getMissionV2SessionKind } from '@factory/utils/session';

import {
  isSpawnAgentTaskRequired,
  isWorkstreamTasksEnabled,
} from '@/services/mission/missionV2Access';
import { SpawnAgentTaskIdMode } from '@/services/mission-v2/enums';
import { MissionToolInputError } from '@/services/mission-v2/errors';
import {
  canWorkstreamHoldTasks,
  listLiveDocuments,
  listLiveDocumentsWithOmissions,
  requireMissionSpaceId,
} from '@/services/mission-v2/space';
import type { TaskHandOff } from '@/services/mission-v2/types';
import { hasErrorCode, isNotFound } from '@/services/space-sync/api';
import { writeSharedDocument } from '@/services/space-sync/edits';
import { SharedDocWriteError } from '@/services/space-sync/errors';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import type { SpaceSyncApi } from '@/services/space-sync/types';

import type { WorkstreamTask } from '@factory/common/session';
import type {
  CreateTaskInput,
  TaskResult,
  UpdateTaskInput,
} from '@factory/droid-core/tools/definitions';
import type {
  ContextDocument,
  ContextDocumentMetadata,
} from '@factory/droid-sdk-core/protocol/context';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/** Other participants' writes a task change is re-applied onto before giving up. */
const MAX_TASK_WRITE_ATTEMPTS = 5;

/** Space-relative path of a task's record. */
export function getTaskFilePath(taskId: string): string {
  return `${TASKS_DIRECTORY}/${taskId}/${TASK_FILE}`;
}

/**
 * What SpawnAgent asks of `taskId` in the orchestrator `sessionId`'s
 * workstream. The executor, the catalog and the orchestrator's task reminder
 * all read this, so they agree on when a task is required.
 */
export function getSpawnAgentTaskIdMode(
  sessionId: string,
  tags: readonly SessionTag[] | undefined
): SpawnAgentTaskIdMode {
  if (!isWorkstreamTasksEnabled()) return SpawnAgentTaskIdMode.Off;
  // A top-level session's taskId stays optional: its field tells the model to
  // omit it when no task covers the work.
  return isSpawnAgentTaskRequired() &&
    getMissionV2SessionKind(tags) !== MissionV2SessionKind.TopLevel &&
    canWorkstreamHoldTasks(sessionId, tags)
    ? SpawnAgentTaskIdMode.Required
    : SpawnAgentTaskIdMode.Optional;
}

export function requireWorkstreamTasks(): void {
  if (!isWorkstreamTasksEnabled()) {
    throw new MetaError('Tasks are not enabled for this workstream.', {
      reason: 'workstream_tasks_disabled',
    });
  }
}

function serializeTask(task: WorkstreamTask): string {
  return `${JSON.stringify(task, null, 2)}\n`;
}

/**
 * The task with as much of its status history as the shared folder's size
 * limit for one file leaves room for. The oldest entries go first and the
 * field goes with the last, so the history never refuses a write the task
 * fits without it. The last entry gives up its `stage` before it goes, which
 * reads as not recorded, so a change of status is kept whenever it would fit
 * without stages.
 */
function fitStatusHistory(task: WorkstreamTask): WorkstreamTask {
  const fits = (candidate: WorkstreamTask) =>
    Buffer.byteLength(serializeTask(candidate), 'utf8') <=
    CONTEXT_BODY_MAX_BYTES;
  if (task.status_history === undefined || fits(task)) return task;
  const { status_history: history, ...rest } = task;
  if (!Array.isArray(history)) return rest;
  const withHistory = (entries: unknown[]): WorkstreamTask => ({
    ...task,
    status_history: entries,
  });
  for (let start = 1; start < history.length; start++) {
    const candidate = withHistory(history.slice(start));
    if (fits(candidate)) return candidate;
  }
  const last: unknown = history.at(-1);
  if (isRecord(last) && 'stage' in last) {
    const { stage: _stage, ...entry } = last;
    const candidate = withHistory([entry]);
    if (fits(candidate)) return candidate;
  }
  return rest;
}

function parseTask(taskId: string, body: string): WorkstreamTask {
  const path = getTaskFilePath(taskId);
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    throw new MetaError(
      `${path} is not valid JSON, so the task can't be read. Fix the file in the Shared File Space, or delete the task and create it again.`,
      { reason: 'task_invalid', cause: error }
    );
  }
  const parsed = WorkstreamTaskSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'task'}: ${issue.message}`)
      .join('; ');
    throw new MetaError(
      `${path} does not match the task format (${issues}). Fix the file in the Shared File Space, or delete the task and create it again.`,
      { reason: 'task_invalid' }
    );
  }
  // A copied folder keeps the original's id, and changing it would make the
  // task answer to an id that names another folder.
  if (parsed.data.id !== taskId) {
    throw new MetaError(
      `${path} carries the id "${parsed.data.id}", not "${taskId}". Set its id to its folder name in the Shared File Space.`,
      { reason: 'task_id_mismatch' }
    );
  }
  return parsed.data;
}

async function readTaskDocument(
  api: SpaceSyncApi,
  taskId: string
): Promise<ContextDocument> {
  let document: ContextDocument | undefined;
  try {
    document = await api.getDocumentByPath(getTaskFilePath(taskId));
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  if (!document || document.retiredAt) {
    throw new MetaError(`No task ${taskId} in this workstream.`, {
      reason: 'task_not_found',
    });
  }
  return document;
}

function unique<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const itemKey = key(item);
    if (seen.has(itemKey)) return false;
    seen.add(itemKey);
    return true;
  });
}

/**
 * What makes two links the same link: their session id, pull request URL,
 * document path, URL or experiment path, whatever their labels. A link of a
 * kind this version doesn't know matches only an identical one.
 */
function linkKey(link: Readonly<Record<string, unknown>>): string {
  const nested = (value: unknown, field: string): unknown =>
    typeof value === 'object' && value !== null
      ? Reflect.get(value, field)
      : undefined;
  const identities: [string, unknown][] = [
    ['session_id', link.session_id],
    ['pr_url', link.pr_url],
    ['document', nested(link.document, 'path')],
    ['url', nested(link.url, 'url')],
    ['experiment', nested(link.experiment, 'path')],
  ];
  for (const [kind, identity] of identities) {
    if (typeof identity === 'string') return JSON.stringify([kind, identity]);
  }
  return JSON.stringify(link);
}

/**
 * The task as the task tools return it: without its status history, which
 * grows with every change of status or stage and is kept for the app to read.
 */
export function withoutStatusHistory(task: WorkstreamTask): TaskResult['task'] {
  const { status_history: _history, ...rest } = task;
  return rest;
}

function fieldsBytes(fields: Readonly<Record<string, unknown>>): number {
  return Buffer.byteLength(JSON.stringify(fields), 'utf8');
}

/**
 * Refuses fields past the size budget, which keeps them from crowding the
 * status history out of a task's file. Fields typed by hand past it can still
 * shrink.
 */
function assertFieldsFit(
  fields: Readonly<Record<string, unknown>>,
  bytesBefore: number
): void {
  const bytes = fieldsBytes(fields);
  if (bytes <= TASK_FIELDS_LIMITS.bytes || bytes <= bytesBefore) return;
  throw new MetaError(
    `A task's fields hold at most ${TASK_FIELDS_LIMITS.bytes} bytes as JSON (${TASK_FIELDS_LIMITS.bytes / 1024} KiB), and this change would leave ${bytes}. Shorten or remove some values.`,
    { reason: 'task_fields_too_large' }
  );
}

/**
 * The status history entry for a change that leaves the task as `next`.
 * `stage` is the stage after the change, or `null` when the change removed
 * it. It is left out when there is none to record, which readers take as
 * not recorded: CLIs from before stages, and a stage typed by hand that the
 * tools would refuse, which every later entry would otherwise repeat.
 */
function statusHistoryEntry(
  previous: WorkstreamTask | undefined,
  next: WorkstreamTask,
  at: string
): Record<string, unknown> {
  const stage =
    typeof next.stage === 'string' && TASK_KEY_PATTERN.test(next.stage)
      ? next.stage
      : previous?.stage !== undefined && next.stage === undefined
        ? null
        : undefined;
  return {
    ...(previous ? { from: previous.status } : {}),
    to: next.status,
    at,
    ...(stage === undefined ? {} : { stage }),
  };
}

/** A new task record from CreateTask's input. */
export function buildWorkstreamTask({
  id,
  input,
  now,
  createdBySessionId,
}: {
  id: string;
  input: CreateTaskInput;
  now: string;
  createdBySessionId: string;
}): WorkstreamTask {
  if (input.fields) assertFieldsFit(input.fields, 0);
  const task: WorkstreamTask = {
    id,
    title: input.title,
    ...(input.notes ? { notes: input.notes } : {}),
    status: input.status ?? WorkstreamTaskStatus.Todo,
    created_at: now,
    updated_at: now,
    created_by_session_id: createdBySessionId,
    links: unique(input.links ?? [], linkKey),
    ...(input.stage ? { stage: input.stage } : {}),
    ...(input.fields && Object.keys(input.fields).length > 0
      ? { fields: input.fields }
      : {}),
  };
  return {
    ...task,
    status_history: [statusHistoryEntry(undefined, task, now)],
  };
}

/**
 * Whether UpdateTask's input asks for any change at all. An empty list or an
 * empty `fields` asks for none.
 */
export function hasTaskChanges(input: UpdateTaskInput): boolean {
  const { taskId: _taskId, ...changes } = input;
  return Object.values(changes).some(
    (value) =>
      value !== undefined &&
      (Array.isArray(value)
        ? value.length > 0
        : !isRecord(value) || Object.keys(value).length > 0)
  );
}

function withStage(
  task: WorkstreamTask,
  stage: string | null | undefined
): WorkstreamTask {
  if (stage === undefined) return task;
  if (stage !== null) return { ...task, stage };
  const { stage: _removed, ...rest } = task;
  return rest;
}

/**
 * Keys keep their places, so a merge that changes nothing serializes as the
 * task did and writes nothing. Names made only of digits still come first,
 * as JavaScript orders an object's integer keys; serializing stays the same
 * either way. Fields typed by hand that are not an object are replaced.
 */
function withFields(
  task: WorkstreamTask,
  changes: Readonly<Record<string, unknown>> | undefined
): WorkstreamTask {
  if (changes === undefined || Object.keys(changes).length === 0) return task;
  const before = isRecord(task.fields) ? Object.entries(task.fields) : [];
  const merged = new Map(before);
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) merged.delete(name);
    else merged.set(name, value);
  }
  // A task given more names by hand keeps them; only adding past the limit
  // is refused.
  if (merged.size > TASK_FIELDS_LIMITS.keys && merged.size > before.length) {
    throw new MetaError(
      `A task holds at most ${TASK_FIELDS_LIMITS.keys} fields, and this change would leave ${merged.size}. Remove some by setting them to null.`,
      { reason: 'task_fields_limit' }
    );
  }
  if (merged.size > 0) {
    const fields = Object.fromEntries(merged);
    assertFieldsFit(
      fields,
      isRecord(task.fields) ? fieldsBytes(task.fields) : 0
    );
    return { ...task, fields };
  }
  const { fields: _removed, ...rest } = task;
  return rest;
}

/** The task with `notes` in place of its notes, and none when `notes` is empty. */
function withNotes(task: WorkstreamTask, notes: string): WorkstreamTask {
  if (notes) return { ...task, notes };
  const { notes: _cleared, ...rest } = task;
  return rest;
}

/**
 * The task with UpdateTask's changes applied. Removals apply before
 * additions, and an addition already on the task keeps the existing entry.
 * Fields merge by name. A stage leaves the status as it is.
 */
export function applyTaskUpdate(
  task: WorkstreamTask,
  input: UpdateTaskInput
): WorkstreamTask {
  const removedLinks = new Set((input.removeLinks ?? []).map(linkKey));
  const changed = withFields(withStage(task, input.stage), input.fields);
  return {
    ...(input.notes === undefined ? changed : withNotes(changed, input.notes)),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    links: unique(
      [
        ...task.links.filter((link) => !removedLinks.has(linkKey(link))),
        ...(input.addLinks ?? []),
      ],
      linkKey
    ),
  };
}

/**
 * The task id when `path` is a task record (`tasks/<id>/task.json`),
 * otherwise undefined.
 */
function getTaskIdFromFilePath(path: string): string | undefined {
  const segments = path.replace(/^\/+/, '').split('/');
  return segments.length === 3 &&
    segments[0] === TASKS_DIRECTORY &&
    segments[2] === TASK_FILE &&
    segments[1]
    ? segments[1]
    : undefined;
}

/** Task ids `CreateTask` assigns: `TASK-` and the task's number in the workstream. */
const NUMBERED_TASK_ID = /^TASK-([1-9][0-9]*)$/;

/**
 * Creates tried, for one that races another: the listing already counts
 * every number in use, so a taken number means someone used it since.
 */
const MAX_TASK_NUMBER_ATTEMPTS = 5;

/**
 * The number `path` holds a claim on: anything at or under
 * `tasks/TASK-<n>`, matched ignoring case as the server compares paths, so a
 * new task never lands in a folder that already has files or is blocked by
 * one. Numbers past what can be counted up exactly are ignored.
 */
function readTaskNumberClaim(path: string): number | undefined {
  const [directory, folder] = path.replace(/^\/+/, '').split('/');
  if (directory?.toLowerCase() !== TASKS_DIRECTORY.toLowerCase()) {
    return undefined;
  }
  const digits = /^task-([1-9][0-9]*)$/i.exec(folder ?? '')?.[1];
  const number = Number(digits);
  return Number.isSafeInteger(number + MAX_TASK_NUMBER_ATTEMPTS)
    ? number
    : undefined;
}

/**
 * Every task number the space has claimed, deleted tasks' included, so a new
 * task starts past them rather than trying each taken folder. Entries the
 * listing could not read still count by their paths.
 */
async function listClaimedTaskNumbers(api: SpaceSyncApi): Promise<number[]> {
  const numbers: number[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.listDocuments(cursor, {
      includeDeleted: true,
      pathPrefix: `${TASKS_DIRECTORY}/`,
    });
    for (const path of [
      ...page.items.map((document) => document.path),
      ...(page.omittedPaths ?? []),
    ]) {
      const number = readTaskNumberClaim(path);
      if (number !== undefined) numbers.push(number);
    }
    cursor = page.nextCursor;
  } while (cursor);
  return numbers;
}

/**
 * Publishes a new task's `tasks/<id>/task.json` under the workstream's next
 * id, `TASK-<number>`, which `build` turns into the record. Numbers count up
 * from 1 and are never reused: deleted tasks keep theirs, and a create that
 * loses a race to the same folder takes the next number. Nothing new is
 * written once `signal` aborts.
 */
export async function createWorkstreamTask(
  spaceId: string,
  build: (id: string) => WorkstreamTask,
  signal?: AbortSignal
): Promise<WorkstreamTask> {
  const context = await getSpaceSyncService().openSpaceDocuments(spaceId);
  let number = Math.max(0, ...(await listClaimedTaskNumbers(context.api))) + 1;
  for (let attempt = 1; ; attempt++, number++) {
    if (signal?.aborted) throw new ToolAbortError();
    const task = fitStatusHistory(build(`TASK-${number}`));
    let created: boolean;
    try {
      // An identical record already there, as from a parallel create in the
      // same millisecond, comes back as unchanged rather than created.
      ({ created } = await writeSharedDocument(context, {
        path: getTaskFilePath(task.id),
        body: serializeTask(task),
      }));
    } catch (error) {
      const taken =
        (error instanceof SharedDocWriteError &&
          error.details.reason === 'path_exists') ||
        hasErrorCode(error, 'path_conflict');
      if (!taken || attempt >= MAX_TASK_NUMBER_ATTEMPTS) throw error;
      continue;
    }
    if (created) return task;
    if (attempt >= MAX_TASK_NUMBER_ATTEMPTS) {
      throw new MetaError(
        'Other tasks kept taking the next task number. Try again.',
        { reason: 'task_number_conflict' }
      );
    }
  }
}
export async function readWorkstreamTask(
  spaceId: string,
  taskId: string
): Promise<WorkstreamTask> {
  const { api } = await getSpaceSyncService().openSpaceDocuments(spaceId);
  return parseTask(taskId, (await readTaskDocument(api, taskId)).body);
}

/** At most this many task files are read at once while listing. */
const TASK_LIST_READ_CONCURRENCY = 8;

/**
 * Every task in the space, oldest first, optionally only those in
 * `statuses`. A file that cannot be read as a task is reported with its
 * reason instead of failing the listing.
 */
export async function listWorkstreamTasks(
  spaceId: string,
  statuses?: readonly WorkstreamTaskStatus[]
): Promise<{
  tasks: WorkstreamTask[];
  unreadable: { path: string; reason: string }[];
}> {
  const { api } = await getSpaceSyncService().openSpaceDocuments(spaceId);
  const records = (await listLiveDocuments(api)).flatMap((document) => {
    const taskId = getTaskIdFromFilePath(document.path);
    return taskId ? [{ taskId, document }] : [];
  });
  const tasks: WorkstreamTask[] = [];
  const unreadable: { path: string; reason: string }[] = [];
  for (let i = 0; i < records.length; i += TASK_LIST_READ_CONCURRENCY) {
    const batch = records.slice(i, i + TASK_LIST_READ_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async ({ taskId, document }) => {
        try {
          const { body } = await api.getDocument(document.id);
          return { task: parseTask(taskId, body) };
        } catch (error) {
          // Retired between the listing and the read: no longer a task.
          if (isNotFound(error)) return {};
          if (!(error instanceof MetaError)) throw error;
          return { unreadable: { path: document.path, reason: error.message } };
        }
      })
    );
    for (const result of results) {
      if (result.task) tasks.push(result.task);
      if (result.unreadable) unreadable.push(result.unreadable);
    }
  }
  const wanted = statuses ? new Set<string>(statuses) : undefined;
  return {
    tasks: tasks
      .filter((task) => !wanted || wanted.has(task.status))
      .sort((a, b) => a.created_at.localeCompare(b.created_at)),
    unreadable,
  };
}

/**
 * Applies `change` to the latest stored task and publishes the result only
 * over the version it read, re-reading after another participant's write so
 * concurrent updates never overwrite each other. A change of status or stage
 * is added to the task's status history, which gives way when the record
 * would not fit in one shared file.
 */
export async function updateWorkstreamTask(
  spaceId: string,
  taskId: string,
  change: (task: WorkstreamTask) => WorkstreamTask
): Promise<WorkstreamTask> {
  const { api } = await getSpaceSyncService().openSpaceDocuments(spaceId);
  for (let attempt = 0; attempt < MAX_TASK_WRITE_ATTEMPTS; attempt++) {
    const document = await readTaskDocument(api, taskId);
    const current = parseTask(taskId, document.body);
    const next = change(current);
    // updated_at is set after the comparison, so an update that changes
    // nothing still writes nothing. The parsed record is compared rather than
    // the stored text, whose key order can differ (a legacy record gets
    // updated_at appended last). Each attempt reads the clock again, so a
    // retry over a newer write never sets an older time than that write's.
    if (serializeTask(next) === serializeTask(current)) return next;
    const now = new Date().toISOString();
    // Recorded against the status this attempt read, so a retry over another
    // participant's status change records the move from theirs.
    // A value a person typed that is not a list is left as it is.
    const history = next.status_history ?? [];
    const moved =
      next.status !== current.status || next.stage !== current.stage;
    const written = fitStatusHistory({
      ...next,
      updated_at: now,
      ...(!moved || !Array.isArray(history)
        ? {}
        : {
            status_history: [
              ...history,
              statusHistoryEntry(current, next, now),
            ].slice(-TASK_STATUS_HISTORY_MAX_ENTRIES),
          }),
    });
    try {
      await api.updateDocument(
        document.id,
        document.version,
        serializeTask(written)
      );
      return written;
    } catch (error) {
      if (!hasErrorCode(error, 'revision_conflict')) throw error;
    }
  }
  throw new MetaError(
    `Task ${taskId} kept changing while this update was applied. Read it again and retry.`,
    { reason: 'task_update_conflict' }
  );
}

/** Retires one document, following newer versions; false when it is already gone. */
async function retireLatest(
  api: SpaceSyncApi,
  document: Pick<ContextDocument, 'id' | 'version'>
): Promise<boolean> {
  let version = document.version;
  for (let attempt = 0; attempt < MAX_TASK_WRITE_ATTEMPTS; attempt++) {
    try {
      await api.retireDocument(document.id, version);
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      if (!hasErrorCode(error, 'revision_conflict')) throw error;
    }
    try {
      version = (await api.getDocument(document.id)).version;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }
  throw new MetaError(
    'A task file kept changing while the task was deleted. Try again.',
    { reason: 'task_delete_conflict' }
  );
}

/**
 * The live documents in the task's folder. Refuses when the listing left out
 * an entry that could be in it, since deleting the rest would leave that one
 * behind.
 */
async function listTaskFolder(
  api: SpaceSyncApi,
  taskId: string
): Promise<ContextDocumentMetadata[]> {
  const folder = `${TASKS_DIRECTORY}/${taskId}/`;
  const listing = await listLiveDocumentsWithOmissions(api);
  const omitted = listing.omittedPaths.filter((path) =>
    path.startsWith(folder)
  );
  if (omitted.length > 0 || listing.unnamedOmissions > 0) {
    throw new MetaError(
      `This version of Droid can't read ${omitted.length > 0 ? omitted.join(', ') : 'every file in the Shared File Space'}, so task ${taskId} was not deleted. Update Droid and try again.`,
      { reason: 'task_folder_unreadable' }
    );
  }
  return listing.documents.filter((document) =>
    document.path.startsWith(folder)
  );
}

/**
 * Retires every document in the task's folder, returning their paths. The
 * record goes last, so a failure part way leaves a task ReadTask still finds.
 * The folder is listed again afterwards, and a file added meanwhile is
 * retired too; a delete that stopped after the record still finishes, since
 * it works from the folder rather than the record.
 */
export async function deleteWorkstreamTask(
  spaceId: string,
  taskId: string
): Promise<string[]> {
  const { api } = await getSpaceSyncService().openSpaceDocuments(spaceId);
  const recordPath = getTaskFilePath(taskId);
  let documents = await listTaskFolder(api, taskId);
  if (documents.length === 0) {
    throw new MetaError(`No task ${taskId} in this workstream.`, {
      reason: 'task_not_found',
    });
  }
  const deletedPaths: string[] = [];
  for (let attempt = 0; attempt < MAX_TASK_WRITE_ATTEMPTS; attempt++) {
    const ordered = [
      ...documents.filter((document) => document.path !== recordPath),
      ...documents.filter((document) => document.path === recordPath),
    ];
    for (const document of ordered) {
      if (await retireLatest(api, document)) deletedPaths.push(document.path);
    }
    documents = await listTaskFolder(api, taskId);
    if (documents.length === 0) return deletedPaths;
  }
  throw new MetaError(
    `Files kept appearing in ${TASKS_DIRECTORY}/${taskId}/ while the task was deleted. Try again.`,
    { reason: 'task_delete_conflict' }
  );
}

/** Notes past this many characters are cut from the block; the task keeps them all. */
const NOTES_LIMIT = 2_000;

function labeled(label: string | undefined, target: string): string {
  return label ? `${label} (${target})` : target;
}

/** One link as the agent reads it, or undefined for a kind this version doesn't know. */
function formatLink(
  link: WorkstreamTask['links'][number],
  agentTitles: ReadonlyMap<string, string>,
  recipientSessionId: string | undefined
): string | undefined {
  const session = WorkstreamTaskSessionLinkSchema.safeParse(link);

  if (session.success) {
    const sessionId = session.data.session_id;
    const agent = `agent ${agentTitles.get(sessionId) || sessionId}`;

    return sessionId === recipientSessionId ? `${agent} (this session)` : agent;
  }

  const pr = WorkstreamTaskPrLinkSchema.safeParse(link);

  if (pr.success) return pr.data.pr_url;

  const document = WorkstreamTaskDocumentLinkSchema.safeParse(link);

  if (document.success) {
    return labeled(document.data.document.label, document.data.document.path);
  }

  const url = WorkstreamTaskUrlLinkSchema.safeParse(link);

  if (url.success) return labeled(url.data.url.label, url.data.url.url);

  const experiment = WorkstreamTaskExperimentLinkSchema.safeParse(link);

  if (experiment.success) {
    return `experiment ${labeled(experiment.data.experiment.label, experiment.data.experiment.path)}`;
  }

  return undefined;
}

/** Counts code points, so a cut never splits a surrogate pair. */
function truncateNotes(notes: string): string {
  const characters = Array.from(notes);

  if (characters.length <= NOTES_LIMIT) return notes;

  return `${characters.slice(0, NOTES_LIMIT).join('')} … (truncated)`;
}

/**
 * The plain-text block that opens a message handing `task` to an agent,
 * ending in a blank line so the message can follow it directly. It is stored
 * as message text, so every client and CLI version shows it as written.
 * `agentTitles` names linked agents by session id; the link to
 * `recipientSessionId` is marked as the reader's own.
 */
export function formatTaskBlock(
  task: WorkstreamTask,
  {
    agentTitles,
    recipientSessionId,
  }: {
    agentTitles: ReadonlyMap<string, string>;
    recipientSessionId?: string;
  }
): string {
  const lines = [`Task ${task.id}: ${task.title}`, `Status: ${task.status}`];

  if (task.notes?.trim()) lines.push(`Notes: ${truncateNotes(task.notes)}`);

  const links = task.links.flatMap(
    (link) => formatLink(link, agentTitles, recipientSessionId) ?? []
  );

  if (links.length > 0) lines.push(`Links: ${links.join(', ')}`);

  return `${lines.join('\n')}\n\n`;
}

function isTaskNotFound(error: unknown): boolean {
  return (
    error instanceof MetaError && error.metadata?.reason === 'task_not_found'
  );
}

/**
 * Ids of the space's tasks that `requested` may name, from paths alone,
 * matched like a session id. Refuses when the listing left out a matching
 * task record or an entry without a path, since either could be the task.
 * Numbered ids are one character from their neighbors, so they only ever
 * match exactly, which the caller already tried.
 */
async function matchTaskIds(
  spaceId: string,
  requested: string
): Promise<string[]> {
  if (NUMBERED_TASK_ID.test(requested)) return [];
  const { api } = await getSpaceSyncService().openSpaceDocuments(spaceId);
  const listing = await listLiveDocumentsWithOmissions(api);
  // Only ids the task tools accept, so a hand-off never names a task that
  // ReadTask, UpdateTask and DeleteTask then refuse.
  const taskIds = (paths: readonly string[]) =>
    paths.flatMap((path) => {
      const id = getTaskIdFromFilePath(path);
      return id !== undefined &&
        !NUMBERED_TASK_ID.test(id) &&
        TaskIdSchema.safeParse(id).data === id
        ? [id]
        : [];
    });
  const omitted = taskIds(listing.omittedPaths);
  const matches = matchMissionSessionIds(requested, [
    ...taskIds(listing.documents.map((document) => document.path)),
    ...omitted,
  ]);
  if (
    listing.unnamedOmissions > 0 ||
    matches.some((id) => omitted.includes(id))
  ) {
    throw new MetaError(
      `This version of Droid can't read every task in the Shared File Space, so it can't tell which task ${requested} names. Pass the full task id, or update Droid and try again.`,
      { reason: 'task_listing_incomplete' }
    );
  }
  return matches;
}

/**
 * The task a SpawnAgent or SendMessage `taskId` names, read before anything
 * reaches an agent so a bad id never does. Refused while workstream tasks are
 * off, when the tools advertise no `taskId`. Older tasks have UUIDs, which
 * models often shorten or slightly mistype, so when no task has the exact id,
 * the one task it names as a session id would be named is used; the returned
 * task carries its full id.
 */
export async function readTaskForHandOff(
  missionId: string,
  taskId: string
): Promise<TaskHandOff> {
  if (!isWorkstreamTasksEnabled())
    throw MissionToolInputError.taskIdUnavailable(missionId);
  const spaceId = await requireMissionSpaceId(missionId);
  try {
    return { spaceId, task: await readWorkstreamTask(spaceId, taskId) };
  } catch (error) {
    if (!isTaskNotFound(error)) throw error;
    const [match, ...others] = await matchTaskIds(spaceId, taskId);
    if (match !== undefined && others.length === 0) {
      try {
        return { spaceId, task: await readWorkstreamTask(spaceId, match) };
      } catch (matchError) {
        // Deleted since the listing: the value names no task after all.
        if (!isTaskNotFound(matchError)) throw matchError;
      }
    }
    // Worded for the model to recover while SpawnAgent requires a task, for
    // SpawnAgent and SendMessage alike; unchanged while the gate is off.
    if (isSpawnAgentTaskRequired()) {
      throw MissionToolInputError.taskNotFound(missionId, taskId, error);
    }
    throw new MetaError(`Task ${taskId} not found.`, {
      reason: 'task_not_found',
      cause: error,
    });
  }
}

/**
 * `text` opened by the task's block, naming linked agents by their titles in
 * the mission's roster.
 */
export function prependTaskBlock(
  { task }: TaskHandOff,
  {
    missionId,
    recipientSessionId,
  }: { missionId: string; recipientSessionId?: string },
  text: string
): string {
  const agentTitles = new Map(
    Array.from(readMissionAgentRoster(missionId), ([sessionId, record]) => [
      sessionId,
      record.title,
    ])
  );
  return `${formatTaskBlock(task, { agentTitles, recipientSessionId })}${text}`;
}

/**
 * Records that `sessionId` has the task, and moves it from `todo` to
 * `in_progress`. Any other status stays, so handing back a task that is in
 * review or done doesn't reopen it. The agent already has the task by now,
 * so a failure is returned as a note for the tool result rather than thrown,
 * which would invite a second hand-off.
 */
export async function linkTaskHandOff(
  { spaceId, task }: TaskHandOff,
  sessionId: string
): Promise<string | undefined> {
  try {
    await updateWorkstreamTask(spaceId, task.id, (current) =>
      applyTaskUpdate(current, {
        taskId: task.id,
        addLinks: [{ session_id: sessionId }],
        status:
          current.status === WorkstreamTaskStatus.Todo
            ? WorkstreamTaskStatus.InProgress
            : undefined,
      })
    );
    return undefined;
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error))
      .trim()
      .replace(/\.$/, '');
    return `Linking task ${task.id} to agent ${sessionId} failed: ${reason}.`;
  }
}
