import { DaemonCustomModelsConflictReason } from '@factory/droid-sdk-core/protocol/daemon';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';

import type { DaemonCheckoutGitBranchConflictData } from '@factory/droid-sdk-core/protocol/daemon';

export class CustomModelsConflictError extends MetaError {
  readonly reason = DaemonCustomModelsConflictReason.StaleRevision;

  constructor(message: string) {
    super(message, { reason: DaemonCustomModelsConflictReason.StaleRevision });
    Object.setPrototypeOf(this, CustomModelsConflictError.prototype);
    this.name = 'CustomModelsConflictError';
  }
}

export class ManagedWorktreeBranchConflictError extends MetaError {
  constructor(readonly conflictData: DaemonCheckoutGitBranchConflictData) {
    super('This branch is already occupied by an existing worktree.');
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, ManagedWorktreeBranchConflictError.prototype);
    this.name = 'ManagedWorktreeBranchConflictError';
  }
}

/**
 * Refusal from the automation dispatcher: the automation already has a run
 * that is live or still initializing its session. Not a failure of the
 * automation, so callers treat it as a skip (the poller records nothing and
 * the remote run RPC answers `already_running`) rather than a dispatch error.
 */
export class AutomationRunInProgressError extends MetaError {
  constructor(automationId: string, sessionId: string) {
    super('Automation already has a run in progress', {
      automationId,
      sessionId,
    });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, AutomationRunInProgressError.prototype);
    this.name = 'AutomationRunInProgressError';
  }
}

/**
 * A shared-session member tried to initialize its reserved session id after a
 * session with that id already exists on this machine.
 */
export class SharedSessionAlreadyExistsError extends MetaError {
  constructor(sessionId: string) {
    super('A session with this id already exists', { sessionId });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, SharedSessionAlreadyExistsError.prototype);
    this.name = 'SharedSessionAlreadyExistsError';
  }
}

/**
 * Carries a droid client's original JSON-RPC error code and message so
 * classifyHandlerError can forward them verbatim, without changing the
 * error mapping of handlers that do not opt in by throwing this class.
 */
export class ForwardedDroidRpcError extends MetaError {
  readonly code: JsonRpcErrorCode;

  readonly droidMessage: string;

  constructor(
    message: string,
    params: { code: JsonRpcErrorCode; droidMessage: string; sessionId: string }
  ) {
    super(message, {
      code: params.code,
      message: params.droidMessage,
      sessionId: params.sessionId,
    });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, ForwardedDroidRpcError.prototype);
    this.name = 'ForwardedDroidRpcError';
    this.code = params.code;
    this.droidMessage = params.droidMessage;
  }
}
