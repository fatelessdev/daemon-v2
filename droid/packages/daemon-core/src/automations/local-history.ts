import { AutomationRunStatus } from '@factory/common/api/v0/automations';
import { AutomationRunType } from '@factory/common/automations';
import { SESSION_TAG_AUTOMATION } from '@factory/common/session';
import { discoverAllAutomations } from '@factory/droid-core/automations';
import { isAutomationRunFailureReason } from '@factory/utils/automations';

import {
  getEffectiveRunOutcome,
  readRunOutcomeRecords,
} from './automation-state';

import type { SessionIndexEntry } from '../server/handlers/types';
import type { AutomationRunOutcomeRecord } from './schemas';
import type {
  EffectiveRunOutcome,
  GetPersistedLocalAutomationHistoryOptions,
} from './types';
import type { AutomationRunRecord } from '@factory/common/automations';

/**
 * How recently a session must have been touched for a missing outcome to mean
 * "still running" rather than "predates outcome recording". Absence is only
 * evidence about a run the writers could plausibly have reached. Run history
 * reads a missing recent record as In progress (which also locks the manual
 * Run action).
 */
const UNOBSERVED_RUN_IN_FLIGHT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * An outcome record is written when a run settles, so its absence means the
 * run has not been observed yet, not that it succeeded. A record can also
 * exist with no `status`: a model fallback is stamped at spawn time, before
 * any outcome exists, so presence alone proves nothing either.
 *
 * Absence only carries that signal where the outcome writers could have
 * produced a record. Setup sessions are never recorded (only runs are), and
 * sessions older than the in-flight window (UNOBSERVED_RUN_IN_FLIGHT_WINDOW_MS)
 * predate outcome recording. Both keep the legacy settled-implies-success
 * default rather than reading as permanently running, which for a setup
 * session would also lock the manual Run action for as long as the client
 * treats the row as in flight.
 */
function deriveLocalRunStatus({
  outcome,
  type,
  startedAtMs,
  nowMs,
}: {
  outcome: EffectiveRunOutcome | undefined;
  type: AutomationRunType;
  startedAtMs: number;
  nowMs: number;
}): AutomationRunStatus {
  if (outcome?.status === 'failure') {
    return AutomationRunStatus.Failure;
  }
  if (outcome?.status === 'success') {
    return AutomationRunStatus.Success;
  }
  return type === AutomationRunType.Run &&
    nowMs - startedAtMs < UNOBSERVED_RUN_IN_FLIGHT_WINDOW_MS
    ? AutomationRunStatus.InProgress
    : AutomationRunStatus.Success;
}

/**
 * The row fields a user's outcome change adds: what the run was recorded
 * as and who changed it. The row's own status fields already carry the
 * changed outcome.
 */
function outcomeOverrideFields(
  record: Pick<AutomationRunOutcomeRecord, 'status'>,
  outcome: EffectiveRunOutcome
): Pick<AutomationRunRecord, 'outcomeOverride'> {
  if (outcome.override === undefined) return {};
  return {
    outcomeOverride: {
      originalStatus: record.status === 'failure' ? 'failure' : 'success',
      changedBy: outcome.override.changedBy,
      ...(outcome.override.note ? { note: outcome.override.note } : {}),
    },
  };
}

/**
 * A shared-session run (an automation with `targetSessionId`) is delivered
 * into a session that is not tagged with the automation, so it has no session
 * to derive a row from; its run record is the whole row. Its delivery state
 * is its outcome, so a user's outcome change moves it too; `outcomeOverride`
 * keeps the recorded one.
 */
function toSharedSessionRun(
  record: AutomationRunOutcomeRecord & { runId: string },
  automationId: string
): AutomationRunRecord {
  const outcome = getEffectiveRunOutcome(record);
  const failed = outcome.status === 'failure';
  return {
    runId: record.runId,
    sessionId: record.sessionId,
    automationId,
    type: AutomationRunType.Run,
    status: failed ? AutomationRunStatus.Failure : AutomationRunStatus.Success,
    startedAt:
      record.startedAt ?? record.completedAt ?? new Date(0).toISOString(),
    ...(record.completedAt ? { completedAt: record.completedAt } : {}),
    ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
    ...(outcome.failureReason &&
    isAutomationRunFailureReason(outcome.failureReason)
      ? { failureReason: outcome.failureReason }
      : {}),
    delivery: failed
      ? {
          status: 'failed',
          ...(outcome.failureReason ? { reason: outcome.failureReason } : {}),
        }
      : { status: 'delivered' },
    ...outcomeOverrideFields(record, outcome),
  };
}

export async function getPersistedLocalAutomationHistory({
  automationId,
  basePath,
  limit = 50,
  offset = 0,
}: GetPersistedLocalAutomationHistoryOptions): Promise<{
  runs: AutomationRunRecord[];
  totalCount: number;
}> {
  const { sessionIndexCache } =
    await import('../server/handlers/session-index-cache');
  const discovery = await discoverAllAutomations(basePath);
  const automation = discovery.automations.find(
    (entry) => entry.id === automationId || entry.config?.id === automationId
  );
  // Prefer the automation's stable UUID over the directory slug. The slug is
  // derived purely from the name (buildAutomationSlug) and is reused when an
  // automation is deleted and a new one is created with the same name, so slug
  // matching makes the new automation inherit the deleted one's sessions. When a
  // UUID is available we match it exclusively; we only fall back to slug
  // matching for legacy automations/sessions that were never tagged with one.
  const automationUuid = automation?.config?.id;
  const slugIds = new Set([automationId]);
  if (automation) slugIds.add(automation.id);

  const matched = (await sessionIndexCache.getAll())
    .map((session) => {
      const automationTag = session.tags?.find((tag) => {
        if (tag.name !== SESSION_TAG_AUTOMATION) return false;
        if (automationUuid) {
          return String(tag.metadata?.automationUuid ?? '') === automationUuid;
        }
        return slugIds.has(String(tag.metadata?.automationId ?? ''));
      });
      if (!automationTag) return undefined;
      const type: AutomationRunType =
        automationTag.metadata?.type === AutomationRunType.Create
          ? AutomationRunType.Create
          : AutomationRunType.Run;
      return { session, type };
    })
    .filter(
      (
        entry
      ): entry is { session: SessionIndexEntry; type: AutomationRunType } =>
        entry !== undefined
    )
    .sort((left, right) => right.session.mtime - left.session.mtime);

  // Terminal outcomes recorded by the daemon's run-outcome writers
  // (memory/runs.json), keyed by session. See `deriveLocalRunStatus` for what
  // a missing record means. Shared-session run records are keyed by run id
  // and must not stand in for the outcome of the session they were delivered
  // into, which can itself be an earlier run session of this automation.
  const records = automation ? readRunOutcomeRecords(automation.path) : [];
  const outcomeBySessionId = new Map<string, AutomationRunOutcomeRecord>(
    records.flatMap((record) =>
      record.runId === undefined ? [[record.sessionId, record] as const] : []
    )
  );
  const sharedSessionRuns = records.flatMap((record) =>
    record.runId === undefined
      ? []
      : [toSharedSessionRun({ ...record, runId: record.runId }, automationId)]
  );

  const nowMs = Date.now();

  const sessionRuns = matched.map(({ session, type }): AutomationRunRecord => {
    const record = outcomeBySessionId.get(session.sessionId);
    const outcome = record ? getEffectiveRunOutcome(record) : undefined;
    return {
      runId: session.sessionId,
      sessionId: session.sessionId,
      automationId,
      type,
      status: deriveLocalRunStatus({
        outcome,
        type,
        startedAtMs: session.mtime,
        nowMs,
      }),
      startedAt: new Date(session.mtime).toISOString(),
      ...(record?.completedAt ? { completedAt: record.completedAt } : {}),
      ...(outcome?.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
      // The effective reason, so a user's change to a failure names its own
      // class; checked like a shared-session row's because the file is
      // read tolerantly.
      ...(outcome?.failureReason &&
      isAutomationRunFailureReason(outcome.failureReason)
        ? { failureReason: outcome.failureReason }
        : {}),
      // Recorded at spawn time when the configured model did not resolve on
      // this machine, and independent of how the run ended.
      ...(record?.modelFallback ? { modelFallback: record.modelFallback } : {}),
      ...(record && outcome ? outcomeOverrideFields(record, outcome) : {}),
    };
  });

  // Both lists are newest first; the merge keeps that order across them.
  const runs = [...sessionRuns, ...sharedSessionRuns].sort(
    (left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt)
  );

  return {
    runs: runs.slice(offset, offset + limit),
    totalCount: runs.length,
  };
}
