import { DaemonCustomModelsConflictReason } from '@factory/droid-sdk-core/protocol/daemon';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';

import type {
  PreloadToolIdsRefusal,
  SessionInventoryFailure,
  SharedSessionViewerRefusal,
} from './enums';
import type {
  DaemonCheckoutGitBranchConflictData,
  DaemonInitializeSessionToolListConflictData,
  DaemonSessionTransferProgressNotificationParams,
  DaemonSessionTransferRefusalReason,
  DaemonSharedFolderRefusalReason,
  DaemonTranscriptMediaRefusalReason,
} from '@factory/droid-sdk-core/protocol/daemon';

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
 * A retry's load was not sent: the lifetime of the initialize it joined has
 * ended, or no connected worker serves the session. Thrown only where the
 * load decides whether to go out, before it sends the worker anything. A
 * retry with no answer of its attempt to give reaches its caller with it, as
 * a conflict.
 */
export class SessionLoadNotDispatchedError extends MetaError {
  constructor(sessionId: string) {
    super('The session stopped before this initialize could join it', {
      sessionId,
    });
    Object.setPrototypeOf(this, SessionLoadNotDispatchedError.prototype);
    this.name = 'SessionLoadNotDispatchedError';
  }
}

/**
 * An initialize that would join a running session whose tools go beyond a
 * list it named. A join cannot narrow the session another client opened, so
 * it is refused before the worker hears of it. `refusal` is the refused
 * request's answer. Its ids, and the message that names them, are a
 * customer's own strings: telemetry records `telemetryMessage` in place of
 * the message, and the logged metadata holds only the session and the list.
 */
export class JoinToolListRefusedError extends MetaError {
  constructor(
    message: string,
    sessionId: string,
    readonly refusal: DaemonInitializeSessionToolListConflictData & {
      option: NonNullable<
        DaemonInitializeSessionToolListConflictData['option']
      >;
    }
  ) {
    super(message, { sessionId, reason: refusal.option });
    Object.setPrototypeOf(this, JoinToolListRefusedError.prototype);
    this.name = 'JoinToolListRefusedError';
  }

  /** What telemetry records in place of `message` (`getOmittedMessage`). */
  get telemetryMessage(): string {
    return `Join refused for its ${this.refusal.option} (tool ids omitted)`;
  }
}

/** A session list page size the daemon does not serve. */
export class InvalidSessionListLimitError extends MetaError {
  constructor(limit: number, maxLimit: number) {
    super(
      `Invalid limit: ${limit}; a page lists a whole number of sessions from 1 to ${maxLimit}`,
      { limit }
    );
    Object.setPrototypeOf(this, InvalidSessionListLimitError.prototype);
    this.name = 'InvalidSessionListLimitError';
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
 * A request a shared session's viewer may make, refused for what serving it
 * would take here. It reaches the client as an invalid request carrying only
 * the refusal's sentence, from whichever method it is thrown.
 */
export class SharedSessionViewerRefusalError extends MetaError {
  constructor(refusal: SharedSessionViewerRefusal, sessionId: string) {
    super(refusal, { sessionId });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, SharedSessionViewerRefusalError.prototype);
    this.name = 'SharedSessionViewerRefusalError';
  }
}

/**
 * A member's settings update that its connection's authority, checked again
 * when the update runs, no longer allows.
 */
export class SharedSessionSettingsRefusedError extends MetaError {
  constructor(sessionId: string) {
    super('These settings are not available on a shared session connection', {
      sessionId,
    });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, SharedSessionSettingsRefusedError.prototype);
    this.name = 'SharedSessionSettingsRefusedError';
  }
}

/**
 * A refusal of a request on a workstream's local shared folder. Its
 * `metadata.code` is the JSON-RPC error code and `metadata.reason` reaches the
 * client as `data.reason`, from whichever method it is thrown.
 */
export class SharedFolderRefusalError extends MetaError {
  readonly reason: DaemonSharedFolderRefusalReason;

  constructor(
    message: string,
    params: {
      code: JsonRpcErrorCode;
      reason: DaemonSharedFolderRefusalReason;
      sessionId: string;
    }
  ) {
    super(message, params);
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, SharedFolderRefusalError.prototype);
    this.name = 'SharedFolderRefusalError';
    this.reason = params.reason;
  }
}

/**
 * A refused `get_transcript_media` read. Its `metadata.code` is the
 * JSON-RPC error code and `metadata.reason` reaches the client as
 * `data.reason`. The message never names the path, which is user content.
 */
export class TranscriptMediaRefusalError extends MetaError {
  constructor(
    message: string,
    params: {
      code: JsonRpcErrorCode;
      reason: DaemonTranscriptMediaRefusalReason;
      sessionId: string;
    }
  ) {
    super(message, params);
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, TranscriptMediaRefusalError.prototype);
    this.name = 'TranscriptMediaRefusalError';
  }
}

/**
 * A session open refused on a runtime settings file that cannot be read or
 * parsed (`INVALID_PARAMS`). Its `metadata.code` is the JSON-RPC error code.
 */
export class RuntimeSettingsRefusalError extends MetaError {
  constructor(
    message: string,
    params: {
      code: JsonRpcErrorCode.INVALID_PARAMS;
      cause?: unknown;
    }
  ) {
    super(message, params);
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, RuntimeSettingsRefusalError.prototype);
    this.name = 'RuntimeSettingsRefusalError';
  }
}

/**
 * An initialize refused because the start it would join cannot load the tools
 * it names in `preloadToolIds` (`INVALID_PARAMS`). The message is one of fixed
 * sentences: the tool names are the customer's content.
 */
export class PreloadToolIdsRefusalError extends MetaError {
  constructor(refusal: PreloadToolIdsRefusal, sessionId: string) {
    super(refusal, { code: JsonRpcErrorCode.INVALID_PARAMS, sessionId });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, PreloadToolIdsRefusalError.prototype);
    this.name = 'PreloadToolIdsRefusalError';
  }
}

/**
 * A session transfer request refused on its contents, carrying the JSON-RPC
 * code and refusal reason the client acts on, whichever method it fails.
 */
export class SessionTransferRefusalError extends MetaError {
  readonly code: JsonRpcErrorCode;

  readonly reason: DaemonSessionTransferRefusalReason;

  constructor(
    message: string,
    params: {
      code: JsonRpcErrorCode;
      reason: DaemonSessionTransferRefusalReason;
      sessionId: string | undefined;
    }
  ) {
    super(message, { reason: params.reason, sessionId: params.sessionId });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, SessionTransferRefusalError.prototype);
    this.name = 'SessionTransferRefusalError';
    this.code = params.code;
    this.reason = params.reason;
  }
}

/**
 * A request the daemon receiving a session copy did not serve: it predates
 * the method (`unsupported`), or refused it, with `refusalReason` when the
 * refusal named one. Thrown by a {@link SharedSessionPeer}. Its message is
 * one of two fixed sentences; what the peer answered is `cause`.
 */
export class SessionTransferPeerError extends MetaError {
  readonly unsupported: boolean;

  readonly refusalReason: DaemonSessionTransferRefusalReason | undefined;

  constructor(params: {
    unsupported?: boolean;
    refusalReason?: DaemonSessionTransferRefusalReason;
    cause?: unknown;
  }) {
    super(
      params.unsupported
        ? 'The peer lacks the method'
        : 'The request to the peer failed',
      {
        ...(params.refusalReason && { reason: params.refusalReason }),
        ...(params.cause !== undefined && { cause: params.cause }),
      }
    );
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, SessionTransferPeerError.prototype);
    this.name = 'SessionTransferPeerError';
    this.unsupported = params.unsupported ?? false;
    this.refusalReason = params.refusalReason;
  }
}

/**
 * A session copy this daemon was sending that ended at `failure`, which
 * its progress reports.
 */
export class SessionTransferFailure extends MetaError {
  readonly failure: NonNullable<
    DaemonSessionTransferProgressNotificationParams['failure']
  >;

  constructor(
    failure: NonNullable<
      DaemonSessionTransferProgressNotificationParams['failure']
    >,
    options: { cause?: unknown } = {}
  ) {
    super(`Session copy failed: ${failure.reason}`, {
      reason: failure.reason,
      ...(options.cause !== undefined && { cause: options.cause }),
    });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, SessionTransferFailure.prototype);
    this.name = 'SessionTransferFailure';
    this.failure = failure;
  }
}

/**
 * Carries a droid's answer to a request it could not complete, its JSON-RPC
 * code and message, so classifyHandlerError can forward them verbatim without
 * changing the error mapping of handlers that do not opt in. The droid owns
 * and reports any fault behind the answer (DroidClient reports a reply it
 * could not read), so throw this only for an answer the droid gave, never for
 * the daemon failing to reach it.
 *
 * `droidMessage` and `data` answer the client and stay out of `metadata`,
 * which a log call given the error copies into its record: the message can be
 * the droid's local diagnostic, which the daemon does not log.
 */
export class ForwardedDroidRpcError extends MetaError {
  readonly code: JsonRpcErrorCode;

  readonly droidMessage: string;

  readonly data: unknown;

  constructor(
    message: string,
    params: {
      code: JsonRpcErrorCode;
      droidMessage: string;
      sessionId: string;
      data?: unknown;
    }
  ) {
    super(message, {
      code: params.code,
      sessionId: params.sessionId,
    });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, ForwardedDroidRpcError.prototype);
    this.name = 'ForwardedDroidRpcError';
    this.code = params.code;
    this.droidMessage = params.droidMessage;
    this.data = params.data;
  }
}

/** A turn was submitted to a session whose close has begun. */
export class SessionClosingError extends MetaError {
  constructor(sessionId: string) {
    super('The session is closing', { sessionId });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, SessionClosingError.prototype);
    this.name = 'SessionClosingError';
  }
}

/**
 * The deletion inventory could not account for every session file, so nothing
 * may be deleted on what it did read.
 */
export class SessionInventoryError extends MetaError {
  constructor(
    readonly reason: SessionInventoryFailure,
    options: { cause?: unknown } = {}
  ) {
    super('Session inventory could not be completed', {
      reason,
      ...(options.cause !== undefined && { cause: options.cause }),
    });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, SessionInventoryError.prototype);
    this.name = 'SessionInventoryError';
  }
}
