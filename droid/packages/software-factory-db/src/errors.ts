import { MetaError } from '@factory/logging/errors';

import { SoftwareFactoryStoreErrorCode } from './enums';

import type { SoftwareFactoryStoreOpErrorCode } from '@factory/common/api/software-factory';

export class SoftwareFactoryStoreError extends MetaError {
  readonly code: SoftwareFactoryStoreErrorCode;

  constructor(
    code: SoftwareFactoryStoreErrorCode,
    message: string,
    metadata?: Record<string, string | undefined>
  ) {
    super(message, { reason: code, ...metadata });
    // MetaError pins the prototype to its own in the constructor; restore the
    // subclass prototype so `instanceof SoftwareFactoryStoreError` works.
    Object.setPrototypeOf(this, SoftwareFactoryStoreError.prototype);
    this.name = 'SoftwareFactoryStoreError';
    this.code = code;
  }
}

/**
 * Batch store failure with the backend's machine-readable operation error
 * context attached, so domain verbs can map `require_failed` on a specific
 * operation back to the domain error it encodes (stale CAS, missing row,
 * review not pending). Surfaces as a plain `request_failed` store error when
 * a verb has no more specific mapping.
 */
export class SoftwareFactoryStoreBatchError extends SoftwareFactoryStoreError {
  readonly opCode: SoftwareFactoryStoreOpErrorCode | undefined;

  readonly opIndex: number | undefined;

  constructor(
    message: string,
    options: {
      status: number;
      path: string;
      opCode?: SoftwareFactoryStoreOpErrorCode;
      opIndex?: number;
    }
  ) {
    super(SoftwareFactoryStoreErrorCode.RequestFailed, message, {
      status: String(options.status),
      path: options.path,
    });
    Object.setPrototypeOf(this, SoftwareFactoryStoreBatchError.prototype);
    this.name = 'SoftwareFactoryStoreBatchError';
    this.opCode = options.opCode;
    this.opIndex = options.opIndex;
  }
}

/**
 * Portable state over one of its size limits. Unlike a transient failure, the
 * same files fail again until something shrinks them. `largestPaths` names
 * the files to shrink, largest first. It is an own property rather than
 * metadata: workstream paths are customer content, and `logWarn` copies a
 * cause's metadata into the log record while the error serializer drops
 * other properties.
 */
export class PortableWorkstreamStateTooLargeError extends MetaError {
  readonly largestPaths: string[];

  constructor(
    message: string,
    largestPaths: string[],
    metadata?: { statusCode: number }
  ) {
    super(message, metadata);
    Object.setPrototypeOf(this, PortableWorkstreamStateTooLargeError.prototype);
    this.name = 'PortableWorkstreamStateTooLargeError';
    this.largestPaths = largestPaths;
  }
}
