import { MetaError } from '@factory/logging/errors';

import type { ErrorMetadata } from '@factory/common/errors';

/** A nested `droid exec` call failed or returned no usable result. */
export class ModelCallError extends MetaError {
  constructor(message: string, metadata?: ErrorMetadata) {
    super(message, metadata);
    this.name = 'ModelCallError';
    Object.setPrototypeOf(this, ModelCallError.prototype);
  }
}

/**
 * `droid exec` refused the requested model: the organization's policy blocks
 * it, no model by that name is available to the caller, or Factory rejects it
 * because the organization has no plan.
 */
export class ModelUnavailableError extends ModelCallError {
  constructor(metadata?: ErrorMetadata) {
    super('droid exec refused the model', metadata);
    this.name = 'ModelUnavailableError';
    Object.setPrototypeOf(this, ModelUnavailableError.prototype);
  }
}

/** A model answer held no JSON object. */
export class AnswerParseError extends MetaError {
  constructor(message: string, metadata?: ErrorMetadata) {
    super(message, metadata);
    this.name = 'AnswerParseError';
    Object.setPrototypeOf(this, AnswerParseError.prototype);
  }
}
