import { MetaError } from '@factory/logging/errors';

import type { ErrorNotification } from '@factory/droid-sdk-core/protocol/droid';

/** Typed watchdog outcome so callers can map inactivity without parsing text. */
export class ChildSessionInactivityError extends MetaError {
  readonly sessionId: string;

  readonly timeoutMs: number;

  readonly sessionReaped: boolean;

  readonly precedingError: ErrorNotification | undefined;

  constructor(params: {
    sessionId: string;
    timeoutMs: number;
    sessionReaped: boolean;
    precedingError?: ErrorNotification;
  }) {
    const diagnosticSuffix = params.precedingError?.errorType
      ? ` after ${params.precedingError.errorType}`
      : '';
    super(`Child session timed out due to inactivity${diagnosticSuffix}`, {
      sessionId: params.sessionId,
      timeout: params.timeoutMs,
      reason: params.sessionReaped
        ? 'child_session_reaped_before_timeout'
        : 'child_session_inactivity_timeout',
      ...(params.precedingError?.errorType
        ? { precedingErrorType: params.precedingError.errorType }
        : {}),
    });
    Object.setPrototypeOf(this, ChildSessionInactivityError.prototype);
    this.name = 'ChildSessionInactivityError';
    this.sessionId = params.sessionId;
    this.timeoutMs = params.timeoutMs;
    this.sessionReaped = params.sessionReaped;
    this.precedingError = params.precedingError;
  }
}
