/**
 * Resolves owner-facing copy for automation reason codes as they arrive over
 * the wire. Most wire shapes carry reasons as open strings (lifecycle events,
 * delivery logs) so an older client can read a newer backend, which is why
 * every lookup here falls back to a humanized label instead of ever showing a
 * raw snake_case code. The copy itself lives in `@factory/common/automations`.
 */
import {
  AutomationEventType,
  AutomationTriggerType,
} from '@factory/common/api/v0/automations';
import {
  AUTOMATION_DEGRADED_TRANSITION_COPY,
  AUTOMATION_DELIVERY_REASON_COPY,
  AUTOMATION_LIFECYCLE_EVENT_COPY,
  AUTOMATION_MISSED_RUN_OUTAGE_COPY,
  AUTOMATION_RUN_FAILURE_COPY,
  AUTOMATION_SLACK_DELIVERY_STATUS_COPY,
  AUTOMATION_WEBHOOK_DELIVERY_STATUS_COPY,
} from '@factory/common/automations';

import {
  isAutomationDeliveryReason,
  isAutomationRunFailureReason,
} from './metrics';

import type { AutomationReasonDisplay } from './types';
import type { AutomationReasonCopy } from '@factory/common/automations';

/** Lifecycle copy indexed by the reason code as it arrives (an open string). */
const lifecycleEventCopyByCode: Partial<Record<string, AutomationReasonCopy>> =
  AUTOMATION_LIFECYCLE_EVENT_COPY;

/** Each delivery source's status copy, indexed by the status as it arrives. */
const deliveryStatusCopyBySource: Record<
  AutomationTriggerType.Webhook | AutomationTriggerType.Slack,
  Partial<Record<string, AutomationReasonCopy>>
> = {
  [AutomationTriggerType.Webhook]: AUTOMATION_WEBHOOK_DELIVERY_STATUS_COPY,
  [AutomationTriggerType.Slack]: AUTOMATION_SLACK_DELIVERY_STATUS_COPY,
};

/** Outage copy indexed by the outage state as it arrives (an open string). */
const missedRunOutageCopyByState: Partial<
  Record<string, AutomationReasonCopy>
> = AUTOMATION_MISSED_RUN_OUTAGE_COPY;

/**
 * Sentence-case label for a reason code that has no copy yet:
 * `computer_target_missing` reads "Computer target missing".
 */
function humanizeAutomationReasonCode(code: string): string {
  const words = code.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!words) {
    return code;
  }
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** Copy for a run failure reason, or its humanized code when it is unknown. */
export function resolveAutomationRunFailureCopy(
  reason: string
): AutomationReasonDisplay {
  if (isAutomationRunFailureReason(reason)) {
    const { label, description } = AUTOMATION_RUN_FAILURE_COPY[reason];
    return { label, description };
  }
  return {
    label: humanizeAutomationReasonCode(reason),
    description: undefined,
  };
}

/**
 * Copy for a lifecycle event (auto-pause, Active -> Degraded). The reason is
 * the more specific of the two codes, so it wins; a `degraded` event with no
 * reason reads as the reason-agnostic Degraded copy.
 */
export function resolveAutomationLifecycleEventCopy({
  eventType,
  reason,
}: {
  eventType: string;
  reason: string | undefined;
}): AutomationReasonDisplay {
  if (reason) {
    const copy = lifecycleEventCopyByCode[reason];
    return copy
      ? { label: copy.label, description: copy.description }
      : { label: humanizeAutomationReasonCode(reason), description: undefined };
  }
  if (eventType === AutomationEventType.Degraded) {
    return {
      label: AUTOMATION_DEGRADED_TRANSITION_COPY.label,
      description: AUTOMATION_DEGRADED_TRANSITION_COPY.description,
    };
  }
  return {
    label: humanizeAutomationReasonCode(eventType),
    description: undefined,
  };
}

/**
 * Copy for a webhook or Slack delivery's `failureReason`, which is either a
 * delivery-specific reason or the run failure reason of a dispatch that
 * failed. A code in both tables reads as the delivery copy.
 */
export function resolveAutomationDeliveryReasonCopy(
  reason: string
): AutomationReasonDisplay {
  if (isAutomationDeliveryReason(reason)) {
    const { label, description } = AUTOMATION_DELIVERY_REASON_COPY[reason];
    return { label, description };
  }
  return resolveAutomationRunFailureCopy(reason);
}

/**
 * Copy for a webhook or Slack delivery's status, which is the whole outcome
 * when the delivery carries no `failureReason`.
 */
export function resolveAutomationDeliveryStatusCopy({
  source,
  status,
}: {
  source: AutomationTriggerType.Webhook | AutomationTriggerType.Slack;
  status: string;
}): AutomationReasonDisplay {
  const copy = deliveryStatusCopyBySource[source][status];
  return copy
    ? { label: copy.label, description: copy.description }
    : { label: humanizeAutomationReasonCode(status), description: undefined };
}

/**
 * Copy for one missed-run outage: its state's label, and a description that
 * names the missed window before the state's explanation. `formatTime`
 * renders each bound of the window, so the email and the in-app table each
 * keep their own timestamp style.
 */
export function formatMissedRunOutageCopy({
  firstMissedSlot,
  missedSlotCount,
  recoveredAt,
  closedReason,
  formatTime,
}: {
  firstMissedSlot: number;
  missedSlotCount: number | undefined;
  /** Epoch ms the outage closed; undefined while it is still open. */
  recoveredAt: number | undefined;
  closedReason: string | undefined;
  formatTime: (epochMs: number) => string;
}): AutomationReasonCopy {
  const count = Math.max(1, missedSlotCount ?? 1);
  const runs = `${count} scheduled run${count === 1 ? '' : 's'}`;
  const start = formatTime(firstMissedSlot);
  const window =
    recoveredAt === undefined
      ? `since ${start}`
      : `between ${start} and ${formatTime(recoveredAt)}`;
  const summary = `Missed ${runs} ${window}.`;
  // Closing always records `closedReason`, but the wire field is optional; a
  // closed outage without one reads as the usual close, a recovery.
  const state =
    closedReason ?? (recoveredAt === undefined ? 'open' : 'recovered');
  const copy = missedRunOutageCopyByState[state];
  if (!copy) {
    // A close reason newer than this build: name it, but claim nothing about
    // what happens next.
    return {
      label: `Missed runs (${humanizeAutomationReasonCode(state).toLowerCase()})`,
      description: summary,
    };
  }
  return {
    label: copy.label,
    description: `${summary} ${copy.description}`,
  };
}
