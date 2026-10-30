import { MetaError } from '@factory/logging/errors';

/** Every candidate and configured safety-net fallback are blocked by policy. */
export class FactoryRouterUnavailableError extends MetaError {
  constructor(message: string, metadata?: Record<string, unknown>) {
    super(message, metadata);
    this.name = 'FactoryRouterUnavailableError';
    Object.setPrototypeOf(this, FactoryRouterUnavailableError.prototype);
  }
}
