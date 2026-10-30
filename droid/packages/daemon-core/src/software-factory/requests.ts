/**
 * Daemon-side handlers for the Software Factory protocol methods. Each call
 * opens a short-lived handle onto the org-scoped backend workstream store
 * through the injected factory (HTTP-backed in production, a fake in tests).
 */

import {
  SoftwareFactoryChangeStatus,
  SoftwareFactoryReviewDecision,
  SoftwareFactorySignalStatus,
  SoftwareFactoryWorkstreamState,
} from '@factory/common/api/software-factory';
import { SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION } from '@factory/common/software-factory';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  collectWorkstreamContent,
  ensureWorkstreamDirOwnership,
  finishPendingContentInstall,
  getRemoteWorkstreamContent,
  hydrateWorkstreamContent,
  installPublishedContent,
  publishRemoteWorkstreamContent,
  readWorkstreamContentMarker,
  readWorkstreamDirMarker,
  removeLinkedRemoteAutomations,
  writeWorkstreamContentGeneration,
  writeWorkstreamDirMarker,
} from '@factory/software-factory-db';

import { removeWorkstreamLocalArtifacts } from './cleanup';
import { getWorkstreamDir } from './paths';

import type {
  SfDeleteWorkstreamOptions,
  SfRequestsStoreLike,
  SfStoreHandleFactory,
} from './types';
import type {
  DaemonSfCreateWorkstreamRequestParams,
  DaemonSfCreateWorkstreamResult,
  DaemonSfDeleteWorkstreamRequestParams,
  DaemonSfDeleteWorkstreamResult,
  DaemonSfGetWorkstreamRequestParams,
  DaemonSfGetWorkstreamResult,
  DaemonSfListActivitiesRequestParams,
  DaemonSfListActivitiesResult,
  DaemonSfListChangesRequestParams,
  DaemonSfListChangesResult,
  DaemonSfListEventsRequestParams,
  DaemonSfListEventsResult,
  DaemonSfListSignalsRequestParams,
  DaemonSfListSignalsResult,
  DaemonSfListWorkstreamsRequestParams,
  DaemonSfListWorkstreamsResult,
  DaemonSfMarkEventsReadRequestParams,
  DaemonSfMarkEventsReadResult,
  DaemonSfMarkEventsUnreadRequestParams,
  DaemonSfMarkEventsUnreadResult,
  DaemonSfHydrateWorkstreamContentRequestParams,
  DaemonSfHydrateWorkstreamContentResult,
  DaemonSfPublishWorkstreamContentRequestParams,
  DaemonSfPublishWorkstreamContentResult,
  DaemonSfResolveActivityReviewRequestParams,
  DaemonSfResolveActivityReviewResult,
  DaemonSfUpdateWorkstreamRequestParams,
  DaemonSfUpdateWorkstreamResult,
  SfActivityEntry,
  SfChangeEntry,
  SfEventEntry,
  SfSignalEntry,
  SfWorkstreamEntry,
} from '@factory/droid-sdk-core/protocol/daemon';
import type {
  ActivityRow,
  ChangeRow,
  EventRow,
  SignalRow,
  SfStoreFetch,
  WorkstreamRow,
} from '@factory/software-factory-db';

const workstreamStateByValue = {
  active: SoftwareFactoryWorkstreamState.Active,
  archived: SoftwareFactoryWorkstreamState.Archived,
  // Retained for wire compatibility with older clients.
  canceled: SoftwareFactoryWorkstreamState.Archived,
  draft: SoftwareFactoryWorkstreamState.Draft,
  paused: SoftwareFactoryWorkstreamState.Paused,
};
const signalStatusByValue = {
  duplicate: SoftwareFactorySignalStatus.Duplicate,
  ignored: SoftwareFactorySignalStatus.Ignored,
  new: SoftwareFactorySignalStatus.New,
  triaged: SoftwareFactorySignalStatus.Triaged,
};
const changeStatusByValue = {
  canceled: SoftwareFactoryChangeStatus.Canceled,
  completed: SoftwareFactoryChangeStatus.Completed,
  declined: SoftwareFactoryChangeStatus.Declined,
  failed: SoftwareFactoryChangeStatus.Failed,
  implemented: SoftwareFactoryChangeStatus.Implemented,
  in_progress: SoftwareFactoryChangeStatus.InProgress,
  in_review: SoftwareFactoryChangeStatus.InReview,
  pending: SoftwareFactoryChangeStatus.Pending,
  skipped: SoftwareFactoryChangeStatus.Skipped,
};
const reviewDecisionByValue = {
  approved: SoftwareFactoryReviewDecision.Approved,
  commented: SoftwareFactoryReviewDecision.Commented,
  declined: SoftwareFactoryReviewDecision.Declined,
};

async function withStore<T>(
  storeHandleFactory: SfStoreHandleFactory,
  fn: (store: SfRequestsStoreLike) => Promise<T>
): Promise<T> {
  const handle = storeHandleFactory();
  try {
    return await fn(handle.store);
  } finally {
    await handle.close();
  }
}

function toWorkstreamEntry(row: WorkstreamRow): SfWorkstreamEntry {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    goal: row.goal,
    icon: row.icon,
    state: row.state,
    pausedReason: row.pausedReason,
    userId: row.userId,
    createdByOperatorUserId: row.createdByOperatorUserId,
    owningTeamId: row.owningTeamId,
    missionId: row.missionId,
    creationSessionId: row.creationSessionId,
    machineId: row.machineId,
    executionTemplateId: row.executionTemplateId,
    connectors: row.connectors,
    repos: row.repos,
    workerConcurrency: row.workerConcurrency,
    stewardConcurrency: row.stewardConcurrency,
    dashboardPort: row.dashboardPort,
    taskLimit: row.taskLimit,
    specLimit: row.specLimit,
    prLimit: row.prLimit,
    dashboardUrl: row.dashboardUrl,
    dashboardHtml: row.dashboardHtml,
    requireChangeApproval: row.requireChangeApproval,
    requireApproval: row.requireApproval,
    autoMerge: row.autoMerge,
    reviewers: row.reviewers,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toSignalEntry(row: SignalRow): SfSignalEntry {
  return {
    id: row.id,
    workstreamId: row.workstreamId,
    source: row.source,
    externalId: row.externalId,
    fingerprint: row.fingerprint,
    title: row.title,
    summary: row.summary,
    status: row.status,
    changeId: row.changeId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toChangeEntry(row: ChangeRow): SfChangeEntry {
  return {
    id: row.id,
    workstreamId: row.workstreamId,
    title: row.title,
    description: row.description,
    status: row.status,
    result: row.result,
    error: row.error,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toActivityEntry(row: ActivityRow): SfActivityEntry {
  return {
    id: row.id,
    changeId: row.changeId,
    workstreamId: row.workstreamId,
    kind: row.kind,
    status: row.status,
    reviewStatus: row.reviewStatus,
    reviewComment: row.reviewComment,
    reviewedAt: row.reviewedAt,
    reviewerId: row.reviewerId,
    result: row.result,
    error: row.error,
    sessionId: row.sessionId,
    parentActivityId: row.parentActivityId,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    changeTitle: row.changeTitle,
    changeDescription: row.changeDescription,
  };
}

function toEventEntry(row: EventRow): SfEventEntry {
  return {
    id: row.id,
    workstreamId: row.workstreamId,
    severity: row.severity,
    stage: row.stage,
    title: row.title,
    detail: row.detail,
    read: row.read,
    createdAt: row.createdAt,
    occurrenceCount: row.occurrenceCount,
    firstSeenAt: row.firstSeenAt,
  };
}

export async function handleSfListWorkstreams(
  params: DaemonSfListWorkstreamsRequestParams,
  storeHandleFactory: SfStoreHandleFactory
): Promise<DaemonSfListWorkstreamsResult> {
  return withStore(storeHandleFactory, async (store) => {
    const workstreams = await store.listWorkstreams(
      params.state ? { state: workstreamStateByValue[params.state] } : undefined
    );
    return { workstreams: workstreams.map(toWorkstreamEntry) };
  });
}

export async function handleSfGetWorkstream(
  params: DaemonSfGetWorkstreamRequestParams,
  storeHandleFactory: SfStoreHandleFactory
): Promise<DaemonSfGetWorkstreamResult> {
  return withStore(storeHandleFactory, async (store) => {
    const workstream = await store.getWorkstream(params.idOrSlug);
    return {
      workstream: workstream ? toWorkstreamEntry(workstream) : undefined,
    };
  });
}

/**
 * Identity that owns a newly created workstream, derived from the authenticated
 * daemon connection rather than client-supplied params so it cannot be spoofed.
 * Under an act-as delegation the principal is the service account and
 * `operatorUserId` is the human who minted the grant.
 */
interface SfWorkstreamCreator {
  userId: string;
  operatorUserId?: string;
}

export async function handleSfCreateWorkstream(
  params: DaemonSfCreateWorkstreamRequestParams,
  storeHandleFactory: SfStoreHandleFactory,
  /**
   * This daemon's machine id, stamped as the workstream's execution host so
   * the row is always owned by the daemon that created it.
   */
  machineId: string,
  /**
   * Owning principal from the authenticated connection. Ownership gates worker
   * dispatch (`SfWorkerPool.ownsWorkstream`), so it must come from the verified
   * connection identity, never from `params.userId`.
   */
  creator: SfWorkstreamCreator
): Promise<DaemonSfCreateWorkstreamResult> {
  return withStore(storeHandleFactory, async (store) => {
    if (params.userId !== undefined && params.userId !== creator.userId) {
      // A client-supplied owner that disagrees with the connection principal is
      // ignored (identifiers only — never user-generated content).
      logWarn(
        '[sf] Ignoring client-supplied workstream userId; owning by connection principal',
        { requesterId: params.userId, userId: creator.userId }
      );
    }
    const workstream = await store.createWorkstream({
      title: params.title,
      goal: params.goal,
      slug: params.slug,
      userId: creator.userId,
      // `params.accessMode` is deliberately dropped: workstreams are visible to
      // the whole org, so the mode has no effect. The owning team is still
      // forwarded — the backend validates the link and issues the owner grant.
      owningTeamId: params.owningTeamId,
      missionId: params.missionId,
      // Under act-as, `userId` is the service account, so the human who
      // started the workstream is only recoverable from this field.
      createdByOperatorUserId: creator.operatorUserId,
      creationSessionId: params.creationSessionId,
      machineId,
      executionTemplateId: params.executionTemplateId,
      connectors: params.connectors,
      repos: params.repos,
      workerConcurrency: params.workerConcurrency,
      stewardConcurrency: params.stewardConcurrency,
      taskLimit: params.taskLimit,
      specLimit: params.specLimit,
      prLimit: params.prLimit,
      requireChangeApproval: params.requireChangeApproval,
      requireApproval: params.requireApproval,
      autoMerge: params.autoMerge,
      reviewers: params.reviewers,
    });
    if (creator.operatorUserId !== undefined) {
      // Audit trail for act-as creation: operator (human) acting as principal
      // (service account). Identifiers only.
      logInfo('[sf] Workstream created under act-as delegation', {
        workstreamId: workstream.id,
        userId: creator.userId,
        operatorUserId: creator.operatorUserId,
        actAs: true,
      });
    }
    return { workstream: toWorkstreamEntry(workstream) };
  });
}

export async function handleSfUpdateWorkstream(
  params: DaemonSfUpdateWorkstreamRequestParams,
  storeHandleFactory: SfStoreHandleFactory
): Promise<DaemonSfUpdateWorkstreamResult> {
  return withStore(storeHandleFactory, async (store) => {
    // params.userId is intentionally ignored: ownership is immutable after
    // creation (the protocol field survives only because removing protocol
    // fields is forbidden).
    const workstream = await store.updateWorkstream(params.idOrSlug, {
      state: params.state ? workstreamStateByValue[params.state] : undefined,
      title: params.title,
      owningTeamId: params.owningTeamId,
      missionId: params.missionId,
      goal: params.goal,
      icon: params.icon,
      creationSessionId: params.creationSessionId,
      connectors: params.connectors,
      repos: params.repos,
      workerConcurrency: params.workerConcurrency,
      stewardConcurrency: params.stewardConcurrency,
      dashboardPort: params.dashboardPort,
      taskLimit: params.taskLimit,
      specLimit: params.specLimit,
      prLimit: params.prLimit,
      dashboardUrl: params.dashboardUrl,
      dashboardHtml: params.dashboardHtml,
      requireChangeApproval: params.requireChangeApproval,
      requireApproval: params.requireApproval,
      autoMerge: params.autoMerge,
      reviewers: params.reviewers,
    });
    return { workstream: toWorkstreamEntry(workstream) };
  });
}

/**
 * Full deletion of a workstream: the backend store row (FK cascades wipe
 * signals, changes, activities, and events), every local automation linked to
 * the workstream (by working directory or a HEARTBEAT.md path reference), and
 * the workstream directory. When the workstream is
 * hosted on another machine, local cleanup is a no-op there and the host's
 * worker-pool GC removes its artifacts once it sees the deleted row.
 * Unlike the web/desktop record-plane path, this daemon path cleans artifacts
 * on its own host immediately. Linked remote (backend-scheduled) automations
 * are soft-deleted through the v0 automations API when a fetch is provided.
 */
export async function handleSfDeleteWorkstream(
  params: DaemonSfDeleteWorkstreamRequestParams,
  options: SfDeleteWorkstreamOptions
): Promise<DaemonSfDeleteWorkstreamResult> {
  const homeDir = options.homeDir ?? getFactoryHome();

  const workstream = await withStore(options.storeHandleFactory, (store) =>
    store.deleteWorkstream(params.idOrSlug)
  );

  const { automationsDeleted, workstreamDirDeleted } =
    await removeWorkstreamLocalArtifacts({
      homeDir,
      slug: workstream.slug,
      workstreamId: workstream.id,
      discoverAutomations: options.discoverAutomations,
    });

  let remoteAutomationsDeleted = 0;
  if (options.remoteAutomationsFetch) {
    try {
      remoteAutomationsDeleted = await removeLinkedRemoteAutomations({
        fetchFn: options.remoteAutomationsFetch,
        workstreamId: workstream.id,
      });
    } catch (error) {
      // The workstream row is already gone; leave the linked automations to
      // manual cleanup rather than failing the whole deletion.
      logWarn('[sf] Remote automation cleanup failed during deletion', {
        workstreamId: workstream.id,
        cause: error,
      });
    }
  }

  logInfo('[sf] Workstream deleted', {
    workstreamId: workstream.id,
    count: automationsDeleted,
    value: remoteAutomationsDeleted,
    state: workstreamDirDeleted
      ? 'workstream_dir_deleted'
      : 'workstream_dir_missing',
  });
  return {
    workstream: toWorkstreamEntry(workstream),
    automationsDeleted,
    workstreamDirDeleted,
    remoteAutomationsDeleted,
  };
}

export async function handleSfListSignals(
  params: DaemonSfListSignalsRequestParams,
  storeHandleFactory: SfStoreHandleFactory
): Promise<DaemonSfListSignalsResult> {
  return withStore(storeHandleFactory, async (store) => {
    const filter = {
      status: params.status ? signalStatusByValue[params.status] : undefined,
      limit: params.limit,
    };
    const signals = params.workstreamIdOrSlug
      ? await store.listSignals(params.workstreamIdOrSlug, filter)
      : await store.listAllSignals(filter);
    return { signals: signals.map(toSignalEntry) };
  });
}

export async function handleSfListChanges(
  params: DaemonSfListChangesRequestParams,
  storeHandleFactory: SfStoreHandleFactory
): Promise<DaemonSfListChangesResult> {
  return withStore(storeHandleFactory, async (store) => {
    const filter = {
      status: params.status ? changeStatusByValue[params.status] : undefined,
      limit: params.limit,
    };
    const changes = params.workstreamIdOrSlug
      ? await store.listChanges(params.workstreamIdOrSlug, filter)
      : await store.listAllChanges(filter);
    return { changes: changes.map(toChangeEntry) };
  });
}

export async function handleSfListActivities(
  params: DaemonSfListActivitiesRequestParams,
  storeHandleFactory: SfStoreHandleFactory
): Promise<DaemonSfListActivitiesResult> {
  return withStore(storeHandleFactory, async (store) => {
    const activities = await store.listActivities({
      workstreamIdOrSlug: params.workstreamIdOrSlug,
      changeId: params.changeId,
      awaitingReviewOnly: params.awaitingReviewOnly,
      limit: params.limit,
    });
    return { activities: activities.map(toActivityEntry) };
  });
}

export async function handleSfResolveActivityReview(
  params: DaemonSfResolveActivityReviewRequestParams,
  storeHandleFactory: SfStoreHandleFactory
): Promise<DaemonSfResolveActivityReviewResult> {
  return withStore(storeHandleFactory, async (store) => {
    const result = await store.resolveActivityReview(params.activityId, {
      decision: reviewDecisionByValue[params.decision],
      comment: params.comment,
    });
    return {
      activity: toActivityEntry(result.activity),
      followUpActivity: result.followUpActivity
        ? toActivityEntry(result.followUpActivity)
        : undefined,
    };
  });
}

export async function handleSfListEvents(
  params: DaemonSfListEventsRequestParams,
  storeHandleFactory: SfStoreHandleFactory
): Promise<DaemonSfListEventsResult> {
  return withStore(storeHandleFactory, async (store) => {
    const filter = { unreadOnly: params.unreadOnly, limit: params.limit };
    const events = params.workstreamIdOrSlug
      ? await store.listEvents(params.workstreamIdOrSlug, filter)
      : await store.listAllEvents(filter);
    return { events: events.map(toEventEntry) };
  });
}

export async function handleSfMarkEventsRead(
  params: DaemonSfMarkEventsReadRequestParams,
  storeHandleFactory: SfStoreHandleFactory
): Promise<DaemonSfMarkEventsReadResult> {
  return withStore(storeHandleFactory, async (store) => {
    const marked = await store.markEventsRead(
      params.workstreamIdOrSlug,
      params.eventIds
    );
    return { marked };
  });
}

export async function handleSfMarkEventsUnread(
  params: DaemonSfMarkEventsUnreadRequestParams,
  storeHandleFactory: SfStoreHandleFactory
): Promise<DaemonSfMarkEventsUnreadResult> {
  return withStore(storeHandleFactory, async (store) => {
    const marked = await store.markEventsUnread(
      params.workstreamIdOrSlug,
      params.eventIds
    );
    return { marked };
  });
}

async function getPortableWorkstream(
  workstreamId: string,
  storeHandleFactory: SfStoreHandleFactory
): Promise<WorkstreamRow> {
  return withStore(storeHandleFactory, async (store) => {
    const workstream = await store.getWorkstream(workstreamId);
    if (!workstream) {
      throw new MetaError('Software Factory workstream not found');
    }
    if (!workstream.executionTemplateId) {
      throw new MetaError('Software Factory workstream is not portable');
    }
    return workstream;
  });
}

export async function handleSfPublishWorkstreamContent(
  params: DaemonSfPublishWorkstreamContentRequestParams,
  {
    storeHandleFactory,
    remoteFetch,
    machineId,
    homeDir = getFactoryHome(),
  }: {
    storeHandleFactory: SfStoreHandleFactory;
    remoteFetch: SfStoreFetch;
    machineId: string;
    homeDir?: string;
  }
): Promise<DaemonSfPublishWorkstreamContentResult> {
  const workstream = await getPortableWorkstream(
    params.workstreamId,
    storeHandleFactory
  );
  const workstreamDir = getWorkstreamDir(homeDir, workstream.slug);
  if (readWorkstreamDirMarker(workstreamDir)?.workstreamId !== workstream.id) {
    throw new MetaError(
      'Portable state publishing requires an owned workstream directory'
    );
  }
  await finishPendingContentInstall(workstreamDir);
  const files = await collectWorkstreamContent(workstreamDir);
  const marker = await readWorkstreamContentMarker(workstreamDir);
  const published = await publishRemoteWorkstreamContent(remoteFetch, {
    workstreamId: workstream.id,
    expectedGeneration: params.expectedGeneration,
    computerId: machineId,
    files,
    baseFiles: marker.baseFiles,
    baseSnapshotToken: marker.snapshotToken,
  });
  await installPublishedContent({ workstreamDir, collected: files, published });
  const { files: _files, snapshotToken: _snapshotToken, ...result } = published;
  return { ...result, workstreamDir };
}

export async function handleSfHydrateWorkstreamContent(
  params: DaemonSfHydrateWorkstreamContentRequestParams,
  {
    storeHandleFactory,
    remoteFetch,
    homeDir = getFactoryHome(),
  }: {
    storeHandleFactory: SfStoreHandleFactory;
    remoteFetch: SfStoreFetch;
    homeDir?: string;
  }
): Promise<DaemonSfHydrateWorkstreamContentResult> {
  const workstream = await getPortableWorkstream(
    params.workstreamId,
    storeHandleFactory
  );
  const workstreamDir = getWorkstreamDir(homeDir, workstream.slug);
  const ownership = ensureWorkstreamDirOwnership(workstreamDir, {
    workstreamId: workstream.id,
    slug: workstream.slug,
  });
  if (ownership === 'mismatch') {
    throw new MetaError(
      'Workstream directory belongs to a different workstream'
    );
  }
  if (ownership === 'adopted') {
    logWarn(
      '[sf] Adopted unmarked workstream directory during portable-state hydration',
      { workstreamId: workstream.id }
    );
  }
  const content = await getRemoteWorkstreamContent(remoteFetch, workstream.id);
  await hydrateWorkstreamContent({
    workstreamDir,
    files: content.files,
  });
  writeWorkstreamDirMarker(workstreamDir, {
    workstreamId: workstream.id,
    slug: workstream.slug,
  });
  await writeWorkstreamContentGeneration(
    workstreamDir,
    content.generation,
    content.files,
    content.snapshotToken
  );
  return {
    generation: content.generation,
    fileCount: content.files.length,
    totalBytes: content.files.reduce(
      (total, file) => total + file.sizeBytes,
      0
    ),
    workstreamDir,
    builtinSkillsTemplateVersion: SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION,
  };
}
