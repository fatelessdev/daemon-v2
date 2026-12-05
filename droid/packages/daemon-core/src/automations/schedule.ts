/**
 * Schedule validation and next-run computation for the local poller.
 *
 * Supports named cadences (daily, weekly, monthly, at 9:00 AM UTC) and cron
 * expressions. Occurrences come from the shared evaluator in
 * `@factory/utils/automations`, so a local automation fires on exactly the
 * slots the backend scheduler and missed-run watchdog expect.
 */

import {
  AutomationScheduleCadence,
  isValidCronExpression,
  type AutomationSchedule,
} from '@factory/common/automations';
import {
  computeNextRunMs,
  isScheduleOccurrence,
} from '@factory/utils/automations';

import type { ScheduleValidationResult } from './types';

const NAMED_CADENCES = new Set<string>(
  Object.values(AutomationScheduleCadence)
);

/**
 * Validate a schedule value.
 */
export function validateSchedule(schedule: string): ScheduleValidationResult {
  if (!schedule || schedule.trim() === '') {
    return {
      isValid: false,
      error: 'Schedule cannot be empty',
    };
  }

  const trimmed = schedule.trim();
  if (NAMED_CADENCES.has(trimmed) || isValidCronExpression(trimmed)) {
    return { isValid: true };
  }

  return {
    isValid: false,
    error: `Invalid schedule: "${schedule}". Expected one of: daily, weekly, monthly, or a valid cron expression.`,
  };
}

/**
 * Whether `now` falls in the minute of a scheduled occurrence. Used by the
 * poller to decide whether an automation should fire now.
 */
export function scheduleMatchesNow(
  schedule: AutomationSchedule,
  now: Date = new Date()
): boolean {
  return (
    validateSchedule(schedule.cadence).isValid &&
    isScheduleOccurrence(schedule.cadence, now.getTime())
  );
}

/**
 * The first scheduled occurrence strictly after `fromDate`, or null when the
 * schedule is invalid.
 */
export function computeNextRun(
  schedule: AutomationSchedule,
  fromDate: Date = new Date()
): Date | null {
  if (!validateSchedule(schedule.cadence).isValid) {
    return null;
  }
  const delayMs = computeNextRunMs(schedule.cadence, fromDate);
  return delayMs > 0 ? new Date(fromDate.getTime() + delayMs) : null;
}
