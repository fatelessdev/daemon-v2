import { MetaError } from '@factory/logging/errors';

import type { DisposedAgentRuntimeScope } from '@/runtime/agent/types';

/**
 * Raised by work that outlives its agent. It names its scope so a process
 * handler can attribute it even when the runtime drops the async context.
 */
export class AgentRuntimeScopeDisposedError extends MetaError {
  constructor(readonly scope: DisposedAgentRuntimeScope) {
    super('Agent runtime scope is disposed');
    // MetaError's constructor forces its own prototype; reset it so the
    // uncaught-error handler's `instanceof` check can recover the scope.
    Object.setPrototypeOf(this, AgentRuntimeScopeDisposedError.prototype);
    this.name = 'AgentRuntimeScopeDisposedError';
  }
}
