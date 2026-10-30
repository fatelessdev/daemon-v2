import { MetaError } from '@factory/logging/errors';

/**
 * Error thrown when a profile is not found on disk.
 *
 * `MetaError` resets the prototype of every instance to `MetaError.prototype`,
 * so each subclass below restores its own prototype for `instanceof` to work.
 */
export class WorktreeProfileNotFoundError extends MetaError {
  constructor(profileId: string) {
    super('Worktree setup profile not found', { externalId: profileId });
    Object.setPrototypeOf(this, WorktreeProfileNotFoundError.prototype);
  }
}

/**
 * Error thrown when a mutation targets a profile committed to the repo.
 * Repository profiles are shared with everyone working in the repo and are
 * edited by editing the file, not through the app.
 */
export class WorktreeProfileReadOnlyError extends MetaError {
  constructor(profileId: string) {
    super(
      'This worktree setup is shared by the repository and can only be changed by editing its file in .factory/worktree-setups.',
      { externalId: profileId }
    );
    Object.setPrototypeOf(this, WorktreeProfileReadOnlyError.prototype);
  }
}

/** Error thrown when profile storage operations fail (I/O, validation, security). */
export class WorktreeProfileStoreError extends MetaError {
  constructor(
    message: string,
    options?: ConstructorParameters<typeof MetaError>[1]
  ) {
    super(message, options);
    Object.setPrototypeOf(this, WorktreeProfileStoreError.prototype);
  }
}

/**
 * Error thrown when a repository-sourced profile is asked to execute in a repo
 * root the user has not trusted. Repository profiles run shell committed to the
 * repo, so execution requires an explicit folder-trust decision first.
 */
export class WorktreeProfileTrustError extends MetaError {
  constructor(repoRoot: string) {
    super(
      'This repository setup can only run after you trust the repository folder.',
      { path: repoRoot }
    );
    Object.setPrototypeOf(this, WorktreeProfileTrustError.prototype);
  }
}

/** Error thrown when profile execution fails or times out. */
export class WorktreeProfileExecutionError extends MetaError {
  constructor(
    message: string,
    options?: ConstructorParameters<typeof MetaError>[1]
  ) {
    super(message, options);
    Object.setPrototypeOf(this, WorktreeProfileExecutionError.prototype);
  }
}
