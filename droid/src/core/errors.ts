import { MetaError } from '@factory/logging/errors';
import { findErrorCause } from '@factory/utils/errors';

import { DiskAdmissionRefusedError } from '@/runtime/agent/errors';

/**
 * A submitted message its turn refused: it was never sent to the model and
 * never taken, so the turn's host hands it back to whoever sent it.
 * `message` is the localized notice the user sees (error modules do not
 * import i18n, so callers resolve it). `messageId` is the refused
 * submission's id, and `requestId` its request id, when it carried one.
 * `resendable` says whether a later submission under the same id may still
 * run; when it may, nothing records the refusal as that id's outcome.
 */
export abstract class SubmittedMessageRefusedError extends MetaError {
  readonly messageId: string;

  readonly requestId: string | undefined;

  readonly resendable: boolean;

  protected constructor(
    message: string,
    options: {
      cause?: unknown;
      messageId: string;
      requestId: string | undefined;
      resendable: boolean;
    }
  ) {
    super(message, { cause: options.cause });
    this.messageId = options.messageId;
    this.requestId = options.requestId;
    this.resendable = options.resendable;
  }
}

/**
 * The transcript could not store the message. Storage can recover, so a
 * resend under the same id runs as a fresh submission.
 *
 * What the transcript rejected with is `refusal`, as it is. No outcome is
 * classified from it, and telemetry reads only its error code or class: a
 * storage error that reads like a timeout or a rejected login is neither.
 * The one refusal the turn's ending is named after is a full disk, so the
 * `DiskAdmissionRefusedError` the refusal is, or was caused by, is this
 * error's `cause`, and no other refusal is.
 */
export class SubmittedMessageNotSavedError extends SubmittedMessageRefusedError {
  readonly refusal: unknown;

  constructor(
    message: string,
    options: {
      refusal: unknown;
      messageId: string;
      requestId: string | undefined;
    }
  ) {
    super(message, {
      cause: findErrorCause(
        options.refusal,
        (cause) => cause instanceof DiskAdmissionRefusedError
      ),
      messageId: options.messageId,
      requestId: options.requestId,
      resendable: true,
    });
    this.name = 'SubmittedMessageNotSavedError';
    Object.setPrototypeOf(this, SubmittedMessageNotSavedError.prototype);
    this.refusal = options.refusal;
  }
}

/**
 * A record the turn cannot go on without (its reply, its tool results, a
 * reminder its tool batch wrote for the model, an early exit's final message)
 * did not reach the transcript. The turn ends on it, and nothing in the same
 * run answers after it: the model would read history the transcript does not
 * hold, or answer without what the batch told it.
 *
 * The message is the same for every refusal, and the error has no `cause`:
 * an error is classified by the words in its message and by its cause chain,
 * and a storage refusal that reads like a Stop, a timeout or a rejected login
 * is none of them. What the transcript rejected with is `refusal`, as it is.
 * No outcome is classified from it, and telemetry reads only its error code
 * or class; code that shows or logs the failed save reads it.
 */
export class TurnRecordNotSavedError extends MetaError {
  constructor(readonly refusal: unknown) {
    super('The transcript did not save a record this turn needs');
    this.name = 'TurnRecordNotSavedError';
    Object.setPrototypeOf(this, TurnRecordNotSavedError.prototype);
  }

  /**
   * The text shown for the failed save: the refusal's message when the
   * refusal is an error that has one, otherwise this error's.
   */
  get shownMessage(): string {
    return (
      (this.refusal instanceof Error && this.refusal.message) || this.message
    );
  }
}

/**
 * The message alone exceeds the window of the model its turn dispatches to.
 * The same message is refused again, so the refusal is its id's outcome,
 * unless the id is one the sender reuses for a different message.
 */
export class SubmittedMessageTooLargeError extends SubmittedMessageRefusedError {
  constructor(
    message: string,
    options: {
      messageId: string;
      requestId: string | undefined;
      resendable: boolean;
    }
  ) {
    super(message, options);
    this.name = 'SubmittedMessageTooLargeError';
    Object.setPrototypeOf(this, SubmittedMessageTooLargeError.prototype);
  }
}
