import { ContextErrorResponseSchema } from '@factory/droid-sdk-core/protocol/context';

import { ProtocolError } from './exec-core/errors.js';

import type { ContextErrorResponse } from '@factory/droid-sdk-core/protocol/context';

/**
 * Non-2xx response from the context API. `code` and the version/sequence
 * fields let callers resolve conflicts, e.g. resume an append from
 * `currentSequence` after `sequence_gap`.
 */
export class ContextApiError extends ProtocolError {
  readonly status: number;

  readonly code?: string;

  readonly requestId?: string;

  readonly expectedVersion?: string;

  readonly currentVersion?: string;

  readonly currentSequence?: string;

  constructor(status: number, body: unknown) {
    const parsed = ContextErrorResponseSchema.safeParse(body);
    const error: Partial<ContextErrorResponse> = parsed.success
      ? parsed.data
      : {};
    super(error.detail ?? `Factory context API error (status ${status})`, {
      code: status,
    });
    this.name = 'ContextApiError';
    this.status = status;
    this.code = error.code;
    this.requestId = error.requestId;
    this.expectedVersion = error.expectedVersion;
    this.currentVersion = error.currentVersion;
    this.currentSequence = error.currentSequence;
    Object.setPrototypeOf(this, ContextApiError.prototype);
  }
}
