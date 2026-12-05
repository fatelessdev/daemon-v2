import { AutomationRunStatus } from '@factory/common/api/v0/automations';
import {
  SHARED_SESSION_DELIVERY_DISABLED_DETAIL,
  type AutomationRunFailureReason,
  type ValidAutomationDescriptor,
} from '@factory/common/automations';
import { SessionNotFoundError } from '@factory/droid-sdk';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { buildSharedSessionRunPrompt } from '@factory/utils/automations';

import { readSessionLimitRefusal } from '../droid/droid-registry';
import {
  describeRunRecordFailure,
  readAutomationState,
  readRunOutcomeRecords,
} from './automation-state';
import { readAutomationRunPrompt } from './resolveAutomationRunContext';
import { markRunCompleted, markRunStarted } from './run-state';

import type { AutomationSyncService } from './automation-sync-service';
import type { AutomationRunOutcomeRecord } from './schemas';
import type { SharedSessionRun } from './types';
import type { DroidClient } from '@factory/droid-sdk';
import type { AutomationRunTriggerSource } from '@factory/utils/automations';

interface SharedSessionDeliveryDeps {
  recordRun: AutomationSyncService['recordSharedSessionRun'];
  /**
   * Airgap has no backend to confirm a target, so the session HEARTBEAT.md
   * names is the confirmed one.
   */
  isAirgapped: () => boolean;
}

type AddUserMessageResponse = Awaited<
  ReturnType<DroidClient['addUserMessage']>
>;

const UNCONFIRMED_TARGET_SESSION_DETAIL =
  "Not delivered: Factory has not confirmed this automation's target session yet. The session in HEARTBEAT.md is confirmed on the next sync once the automation's cloud record names it; until then runs are skipped.";

function assertDelivered(response: AddUserMessageResponse): void {
  if (response.error) {
    throw new MetaError('Failed to add user message', {
      code: response.error.code,
      message: response.error.message,
    });
  }
}

/**
 * A target session the backend has not confirmed for this automation (a
 * HEARTBEAT.md edit the cloud record has not accepted, or no sync has
 * answered yet), or one it reports delivery as turned off for, is never
 * written into. The run is kept out of the backend's history and
 * auto-pause streak, since the cloud record may not name this session at
 * all and a rollout state is not the automation's fault, but stays visible
 * in local run history with the reason and settles the local run state like
 * any other run.
 */
function recordSkippedRun({
  recordRun,
  automation,
  targetSessionId,
  runId,
  triggerSource,
  errorMessage,
  failureReason,
}: {
  recordRun: SharedSessionDeliveryDeps['recordRun'];
  automation: ValidAutomationDescriptor;
  targetSessionId: string;
  runId: string;
  triggerSource: AutomationRunTriggerSource;
  errorMessage: string;
  failureReason?: AutomationRunFailureReason;
}): void {
  const now = Date.now();
  void recordRun({
    automationPath: automation.path,
    automationUuid: automation.config.id,
    report: {
      runId,
      sessionId: targetSessionId,
      status: 'failed',
      ...(failureReason ? { reason: failureReason } : {}),
      triggerSource,
      startedAt: now,
      completedAt: now,
    },
    skippedDetail: errorMessage,
  });
}

/**
 * Whether a settled run was skipped before delivery. A skip is recorded with
 * its detail and no failure reason other than delivery being turned off. A
 * delivery that was attempted and failed always has its own failure reason,
 * and gains an `errorMessage` too when its unsent report is dropped.
 */
function isSkippedRunRecord(
  record: AutomationRunOutcomeRecord
): record is AutomationRunOutcomeRecord & { errorMessage: string } {
  return (
    record.status === 'failure' &&
    record.errorMessage !== undefined &&
    (record.failureReason === undefined ||
      record.failureReason === 'shared_session_delivery_disabled')
  );
}

/** What a manual run that was skipped is refused with, first time or retried. */
function skippedManualRunError(
  run: SharedSessionRun,
  errorMessage: string,
  failureReason?: string
): MetaError {
  return new MetaError(errorMessage, {
    automationId: run.automation.id,
    runId: run.runId,
    sessionId: run.targetSessionId,
    reason: 'shared_session_run_skipped',
    ...(failureReason && { failureReason }),
  });
}

/**
 * Delivers runs of shared-session automations (those with `targetSessionId`)
 * into their target session as user messages, instead of starting a session
 * of their own, and owns everything a delivery decides: whether the backend
 * confirmed the target, and the run's local record and backend report.
 * Loading the session and connecting its worker stay with the session owner,
 * behind {@link SharedSessionRun.openTargetSession}.
 *
 * A run is delivered once its worker acknowledges the message; the turn it
 * starts is the session's own. A failed send is reported and not retried,
 * and a worker that exits mid-turn leaves the message unanswered; the next
 * scheduled run is the retry.
 */
export class SharedSessionDelivery {
  /**
   * Deliveries in flight, by run id, so a repeated delivery of the same run
   * joins the first instead of sending its message twice.
   */
  private readonly inFlight = new Map<string, Promise<{ sessionId: string }>>();

  private readonly deps: SharedSessionDeliveryDeps;

  constructor(deps: SharedSessionDeliveryDeps) {
    this.deps = deps;
  }

  /**
   * Deliver one run. The run's outcome is the delivery itself; it is
   * recorded locally and reported to the backend, and a failed delivery is
   * reported rather than thrown, so the poller does not record a second,
   * pre-session failure for the same run. A skipped manual run is the one
   * that throws, after it is recorded: its caller is waiting for a start.
   *
   * Keyed by `runId`: a delivery of a run already in flight joins it, and one
   * of a run already settled is a no-op, so a retried dispatch never sends
   * the message twice. A retried manual run that was skipped gets the
   * refusal it was recorded with, not a start it never had.
   */
  async deliver(run: SharedSessionRun): Promise<{ sessionId: string }> {
    const { automation, targetSessionId, runId } = run;
    const inFlight = this.inFlight.get(runId);
    if (inFlight) {
      return await inFlight;
    }
    const settled = readRunOutcomeRecords(automation.path).find(
      (record) => record.runId === runId
    );
    if (settled) {
      if (run.triggerSource === 'manual' && isSkippedRunRecord(settled)) {
        throw skippedManualRunError(
          run,
          settled.errorMessage,
          settled.failureReason
        );
      }
      logInfo('[Automation] Shared-session run already settled', {
        automationId: automation.id,
        runId,
      });
      return { sessionId: targetSessionId };
    }
    const delivery = this.perform(run);
    this.inFlight.set(runId, delivery);
    try {
      return await delivery;
    } finally {
      this.inFlight.delete(runId);
    }
  }

  private async perform(run: SharedSessionRun): Promise<{ sessionId: string }> {
    const { automation, targetSessionId, basePath, triggerSource, runId } = run;
    const automationId = automation.id;
    const verdict = this.deps.isAirgapped()
      ? { targetSessionId, status: 'confirmed' as const }
      : readAutomationState(automation.path)?.targetSession;
    if (verdict?.targetSessionId !== targetSessionId) {
      return this.skip(run, UNCONFIRMED_TARGET_SESSION_DETAIL);
    }
    if (verdict.status === 'disabled') {
      return this.skip(
        run,
        SHARED_SESSION_DELIVERY_DISABLED_DETAIL,
        'shared_session_delivery_disabled'
      );
    }
    const text = buildSharedSessionRunPrompt({
      automationName: automation.config.name,
      triggerSource,
      runId,
      automationBody: await readAutomationRunPrompt(automation),
    });

    const startedAt = Date.now();
    try {
      markRunStarted(basePath, {
        automationId,
        runId,
        startedAt: new Date(startedAt).toISOString(),
        triggerSource,
      });
    } catch (error) {
      logWarn('[Automation] Failed to mark shared-session run started', {
        automationId,
        ...describeRunRecordFailure(error),
      });
    }

    const failureReason =
      verdict.status === 'unavailable'
        ? 'target_session_unavailable'
        : await this.send({
            automationId,
            targetSessionId,
            // The worker hands a refused prompt without this source back to
            // its clients as the user's draft.
            message: {
              messageId: runId,
              text,
              userMessageSource: SessionOrigin.Automation,
            },
            openTargetSession: run.openTargetSession,
          });

    markRunCompleted(basePath, automationId, runId, {
      status: failureReason
        ? AutomationRunStatus.Failure
        : AutomationRunStatus.Success,
    });
    void this.deps.recordRun({
      automationPath: automation.path,
      automationUuid: automation.config.id,
      report: {
        runId,
        sessionId: targetSessionId,
        status: failureReason ? 'failed' : 'delivered',
        ...(failureReason ? { reason: failureReason } : {}),
        ...(failureReason === 'target_session_unavailable' && {
          targetSessionGone: true,
        }),
        triggerSource,
        startedAt,
        completedAt: Date.now(),
      },
    });
    logInfo('[Automation] Shared-session run settled', {
      automationId,
      runId,
      sessionId: targetSessionId,
      source: triggerSource,
      reason: failureReason ?? 'delivered',
    });
    return { sessionId: targetSessionId };
  }

  /**
   * Settle a run that was not delivered. A scheduled run's slot is spent
   * and the run is in local history; a manual run's caller is also told it
   * did not start, rather than handed the target as though it had.
   */
  private skip(
    run: SharedSessionRun,
    errorMessage: string,
    failureReason?: AutomationRunFailureReason
  ): { sessionId: string } {
    recordSkippedRun({
      recordRun: this.deps.recordRun,
      automation: run.automation,
      targetSessionId: run.targetSessionId,
      runId: run.runId,
      triggerSource: run.triggerSource,
      errorMessage,
      ...(failureReason && { failureReason }),
    });
    // The dispatch boundary logs the refusal it answers with; a warning here
    // would report the same failure twice.
    if (run.triggerSource === 'manual') {
      throw skippedManualRunError(run, errorMessage, failureReason);
    }
    logWarn('[Automation] Shared-session run skipped; not delivered', {
      automationId: run.automation.id,
      runId: run.runId,
      sessionId: run.targetSessionId,
      source: run.triggerSource,
      ...(failureReason ? { reason: failureReason } : {}),
    });
    return { sessionId: run.targetSessionId };
  }

  /** Resolves to the failure reason, or undefined once the message is sent. */
  private async send({
    automationId,
    targetSessionId,
    message,
    openTargetSession,
  }: {
    automationId: string;
    targetSessionId: string;
    message: Parameters<DroidClient['addUserMessage']>[0];
    openTargetSession: SharedSessionRun['openTargetSession'];
  }): Promise<AutomationRunFailureReason | undefined> {
    let client: DroidClient;
    try {
      client = await openTargetSession();
    } catch (error) {
      logWarn('[Automation] Could not load the target session', {
        automationId,
        sessionId: targetSessionId,
        cause: error,
      });
      // Only a session this daemon cannot find is unavailable, which the
      // backend pauses the automation on. A load this daemon refused at its
      // session limit is its own class. Any other load failure (a timeout, a
      // worker that died starting) is one the next run may well get past.
      if (error instanceof SessionNotFoundError) {
        return 'target_session_unavailable';
      }
      if (readSessionLimitRefusal(error)) {
        return 'daemon_session_limit';
      }
      return 'target_session_delivery_failed';
    }

    try {
      assertDelivered(await client.addUserMessage(message));
    } catch (error) {
      logWarn('[Automation] Could not deliver the run to the target session', {
        automationId,
        sessionId: targetSessionId,
        cause: error,
      });
      return 'target_session_delivery_failed';
    }
    return undefined;
  }
}
