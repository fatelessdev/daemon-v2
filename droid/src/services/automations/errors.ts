import { MetaError } from '@factory/logging/errors';

import type { AutomationMemoryTargetRefusal } from '@/services/automations/enums';

/**
 * Thrown by the automation memory service when the named automation exists
 * but its memory cannot be reached from here. The tool reports it by its
 * class as a refusal (a normal result the caller relays) rather than a
 * failure; `reason` names which refusal in the log metadata.
 */
export class AutomationMemoryTargetError extends MetaError {
  constructor(refusal: AutomationMemoryTargetRefusal, message: string) {
    super(message, { reason: refusal });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, AutomationMemoryTargetError.prototype);
    this.name = 'AutomationMemoryTargetError';
  }
}

/**
 * Thrown by the automation file service for a `cloud` target when the
 * backend answered with a status whose text it writes for the caller (see
 * CALLER_FACING_BACKEND_STATUSES there): the automation or file is missing,
 * the refusal is explained, or the hosting computer is offline, could not
 * apply the change, or runs a droid too old for the section's RPCs.
 * `message` is that text. A listing of both sections reports one about the
 * skills alone under the memory files instead of failing whole.
 */
export class AutomationMemoryBackendRefusalError extends MetaError {
  constructor(message: string, status: number) {
    super(message, { reason: `automation_memory_backend_${status}` });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, AutomationMemoryBackendRefusalError.prototype);
    this.name = 'AutomationMemoryBackendRefusalError';
  }
}

/**
 * Thrown by `changeRunOutcome` when the backend did not confirm the change
 * (after the retries of a transient failure), before anything local changed.
 * `message` is the backend's own refusal or the status line. `outcome` is
 * `refused` when the backend answered, so nothing landed anywhere, and
 * `unknown` when no answer came back: the request may have committed and
 * lost its reply, so the caller reads the run back rather than assuming
 * nothing changed.
 */
export class AutomationRunOutcomeBackendError extends MetaError {
  constructor(
    message: string,
    cause: unknown,
    readonly outcome: 'refused' | 'unknown'
  ) {
    super(message, {
      reason: `automation_run_outcome_backend_${outcome}`,
      cause,
    });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, AutomationRunOutcomeBackendError.prototype);
    this.name = 'AutomationRunOutcomeBackendError';
  }
}
