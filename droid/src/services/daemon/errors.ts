import { MetaError } from '@factory/logging/errors';

import type { ErrorMetadata } from '@factory/common/errors';
import type { ErrorNotification } from '@factory/droid-sdk-core/protocol/droid';

/**
 * Terminal outcome of a foreground child turn that ended without a result
 * the parent can use. The Task executor relays it to the model as the
 * tool's error result, not as a failure of its own machinery.
 */
export class SubagentTurnFailedError extends MetaError {
  constructor(message: string, metadata?: ErrorMetadata) {
    super(message, metadata);
    Object.setPrototypeOf(this, SubagentTurnFailedError.prototype);
    this.name = 'SubagentTurnFailedError';
  }
}

/**
 * Raised where a child would be created on a model its Task refused. The
 * Task executor relays the refusal to the model and the user as its result.
 */
export class TaskModelRefusalError extends MetaError {
  constructor(readonly refusal: { llmError: string; userError: string }) {
    super(refusal.llmError);
    Object.setPrototypeOf(this, TaskModelRefusalError.prototype);
    this.name = 'TaskModelRefusalError';
  }
}

/**
 * The session's in-process turn host let go of the session (its process is
 * exiting or it hosts another session) before a completion it held settled.
 * The completion is still owed; the next attempt goes to the daemon.
 */
export class SessionTurnHostReleasedError extends MetaError {
  constructor() {
    super(
      'Session turn host unregistered before background completion settled'
    );
    Object.setPrototypeOf(this, SessionTurnHostReleasedError.prototype);
    this.name = 'SessionTurnHostReleasedError';
  }
}

/** Typed watchdog outcome so callers can map inactivity without parsing text. */
export class ChildSessionInactivityError extends MetaError {
  readonly sessionId: string;

  readonly timeoutMs: number;

  readonly sessionReaped: boolean;

  /** The daemon reaped the child while it waited on a permission prompt. */
  readonly awaitingApproval: boolean;

  readonly precedingError: ErrorNotification | undefined;

  constructor(params: {
    sessionId: string;
    timeoutMs: number;
    sessionReaped: boolean;
    awaitingApproval: boolean;
    precedingError?: ErrorNotification;
  }) {
    const diagnosticSuffix = params.precedingError?.errorType
      ? ` after ${params.precedingError.errorType}`
      : '';
    // The Task relays this message to the parent model, which otherwise reads
    // an unanswered approval as a stalled child and retries into the same gate.
    const message = params.awaitingApproval
      ? 'Subagent session was cleaned up after waiting on a permission approval that nobody answered; running the same Task again will ask for the same approval'
      : `Child session timed out due to inactivity${diagnosticSuffix}`;
    super(message, {
      sessionId: params.sessionId,
      timeout: params.timeoutMs,
      reason: params.awaitingApproval
        ? 'child_session_reaped_awaiting_approval'
        : params.sessionReaped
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
    this.awaitingApproval = params.awaitingApproval;
    this.precedingError = params.precedingError;
  }
}
