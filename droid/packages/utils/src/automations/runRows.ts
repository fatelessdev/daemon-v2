/**
 * How one run-history row reads, shared by every surface that shows run
 * history (the web app's Activity view and the CLI's ReadAutomation), so they
 * cannot tell the same user different things about the same run.
 */
import { AutomationRunStatus } from '@factory/common/api/v0/automations';
import { AutomationRunType } from '@factory/common/automations';
import { DroidExecutionStatus } from '@factory/common/session';

import { SHARED_SESSION_STATUS_BY_DELIVERY } from './constants';

import type { AutomationRunListResponse } from '@factory/common/api/v0/automations';
import type { AutomationRunRecord } from '@factory/common/automations';

/** Status of a row from the backend's run history. */
export function resolveBackendRunStatus(
  run: Pick<AutomationRunListResponse['runs'][number], 'outcome' | 'status'>
): AutomationRunStatus {
  // An explicit failure outcome (from the org's run records) is the daemon's
  // terminal verdict: a failed run's session may never settle out of
  // `running`, so the outcome outranks both the live status and the legacy
  // settled-implies-success default.
  if (run.outcome === 'failure') {
    return AutomationRunStatus.Failure;
  }
  // An explicit success is a user's change of the outcome, and a verdict
  // all the same: the failed run's session it corrects may still read as
  // running.
  if (run.outcome === 'success') {
    return AutomationRunStatus.Success;
  }
  if (
    run.status === DroidExecutionStatus.Running ||
    run.status === DroidExecutionStatus.Pending
  ) {
    return AutomationRunStatus.InProgress;
  }
  return AutomationRunStatus.Success;
}

/** Status of a row from the daemon's run records, which carry it as a string. */
export function normalizeDaemonRunStatus(status: string): AutomationRunStatus {
  switch (status) {
    case AutomationRunStatus.InProgress:
      return AutomationRunStatus.InProgress;
    case AutomationRunStatus.Success:
      return AutomationRunStatus.Success;
    case AutomationRunStatus.Cancelled:
      return AutomationRunStatus.Cancelled;
    case AutomationRunStatus.Failure:
    default:
      return AutomationRunStatus.Failure;
  }
}

/** The one outcome of a row, once its status is normalized. */
export function resolveRunRowStatus(
  row: Pick<AutomationRunRecord, 'delivery'> & { status: AutomationRunStatus }
): AutomationRunStatus {
  const deliveryStatus = row.delivery?.status;
  return deliveryStatus
    ? SHARED_SESSION_STATUS_BY_DELIVERY[deliveryStatus]
    : row.status;
}

/** A setup (creation) session: listed in run history, but not a run. */
export function isSetupRunRow(row: Pick<AutomationRunRecord, 'type'>): boolean {
  return row.type === AutomationRunType.Create;
}
