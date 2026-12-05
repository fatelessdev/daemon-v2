import { MetaError } from '@factory/logging/errors';

/**
 * A downloaded artifact, or the binary staged from it, does not match the
 * digest the release published for it. Staging deletes the corrupt part, so
 * the next attempt downloads it again instead of resuming it.
 */
export class UpdateVerificationError extends MetaError {
  constructor(
    message: string,
    metadata?: ConstructorParameters<typeof MetaError>[1]
  ) {
    super(message, metadata);
    this.name = 'UpdateVerificationError';
    Object.setPrototypeOf(this, UpdateVerificationError.prototype);
  }
}

/**
 * Another updater reclaimed the update lock while this one held it, which
 * happens when this process was suspended for longer than the lock's
 * staleness window. That updater owns the install now, so this one stops
 * before it touches the executable.
 */
export class UpdateLockLostError extends MetaError {
  constructor(metadata?: ConstructorParameters<typeof MetaError>[1]) {
    super('Another updater reclaimed the update lock', metadata);
    this.name = 'UpdateLockLostError';
    Object.setPrototypeOf(this, UpdateLockLostError.prototype);
  }
}

/**
 * The download-plan API answered 503 with a code saying it has no release to
 * serve yet, such as a customer Prem whose binary mirror is unconfigured or
 * has no published release. Storage and release-integrity 503s are not this.
 */
export class ReleaseUnavailableError extends MetaError {
  constructor(metadata?: ConstructorParameters<typeof MetaError>[1]) {
    super('No release is available from the download plan API', metadata);
    this.name = 'ReleaseUnavailableError';
    Object.setPrototypeOf(this, ReleaseUnavailableError.prototype);
  }
}

/**
 * Free memory dropped below what decoding a downloaded artifact takes. Its
 * part is kept, and the update falls back to an artifact that needs less.
 */
export class InsufficientMemoryError extends MetaError {
  constructor(metadata?: ConstructorParameters<typeof MetaError>[1]) {
    super(
      'Too little free memory left to decode the downloaded update artifact',
      metadata
    );
    this.name = 'InsufficientMemoryError';
    Object.setPrototypeOf(this, InsufficientMemoryError.prototype);
  }
}

/**
 * The connection carrying an artifact failed before the artifact ended. Its
 * part file is kept, so the next attempt resumes the same artifact.
 */
export class DownloadInterruptedError extends MetaError {
  constructor(
    message: string,
    metadata?: ConstructorParameters<typeof MetaError>[1]
  ) {
    super(message, metadata);
    this.name = 'DownloadInterruptedError';
    Object.setPrototypeOf(this, DownloadInterruptedError.prototype);
  }
}
