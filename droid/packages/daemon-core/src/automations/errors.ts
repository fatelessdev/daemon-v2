import {
  AUTOMATION_RUN_RECORDS_FILE,
  MAX_AUTOMATION_MEMORY_FILE_READ_BYTES,
} from '@factory/common/automations';
import { MetaError } from '@factory/logging/errors';

import {
  AUTOMATION_FILE_PATH_REFUSAL_MESSAGES,
  AUTOMATION_MEMORY_FILE_TOO_LARGE_REASON,
  AUTOMATION_RUN_RECORD_ERROR_MESSAGES,
} from './constants';

import type { AutomationRunRecordErrorCode } from './enums';
import type { AutomationFilePathRefusal } from './types';

/**
 * Thrown by the file store for a path an operation may not touch. `access`
 * says why, so a tool can turn it into its own refusal without parsing the
 * message; `path` is the automation-relative path as the caller gave it
 * (`memory/notes.md`, `skills/triage`).
 */
export class AutomationFilePathError extends MetaError {
  /**
   * @param message - Replaces the message `access` selects, for a refusal
   *   that message would misdescribe (an alias of a file's on-disk name)
   */
  constructor(
    readonly path: string,
    readonly access: AutomationFilePathRefusal,
    message?: string
  ) {
    super(
      message ??
        (access === 'read_only'
          ? AUTOMATION_FILE_PATH_REFUSAL_MESSAGES[
              path.toLowerCase().endsWith(AUTOMATION_RUN_RECORDS_FILE)
                ? 'runs_file'
                : 'state_file'
            ]
          : AUTOMATION_FILE_PATH_REFUSAL_MESSAGES[access]),
      { reason: access }
    );
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, AutomationFilePathError.prototype);
    this.name = 'AutomationFilePathError';
  }
}

/**
 * Thrown by the file store, under the edit lock and before anything is
 * written, when the automation directory no longer records the id the
 * operation was addressed by (`expectedAutomationId`): the caller resolved
 * the directory from that id before the lock was taken, and another
 * automation's directory may have replaced it while the lock was waited
 * for. The daemon's file RPCs answer it as the automation not being hosted.
 */
export class AutomationIdentityMismatchError extends MetaError {
  constructor(expectedAutomationId: string) {
    super('The automation directory no longer records the addressed id', {
      reason: 'automation_identity_mismatch',
      automationId: expectedAutomationId,
    });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, AutomationIdentityMismatchError.prototype);
    this.name = 'AutomationIdentityMismatchError';
  }
}

/**
 * Thrown by the file store for a file under `memory/` or `skills/` larger
 * than `MAX_AUTOMATION_MEMORY_FILE_READ_BYTES`, from its size alone: none of
 * it is read, since no edit the engine admits produces such a file and a
 * tool result could not carry it whole anyway. `path` is automation-relative.
 */
export class AutomationFileTooLargeError extends MetaError {
  /**
   * @param message - Replaces the message for a file the default's advice
   *   does not fit (a daemon-owned file nobody can split)
   */
  constructor(
    readonly path: string,
    readonly sizeBytes: number,
    message?: string
  ) {
    super(
      message ??
        `${path} is ${Math.ceil(sizeBytes / (1024 * 1024))} MiB, larger than the ${MAX_AUTOMATION_MEMORY_FILE_READ_BYTES / (1024 * 1024)} MiB an automation file can be read or edited as; split it, or change it on its host directly.`,
      { reason: AUTOMATION_MEMORY_FILE_TOO_LARGE_REASON }
    );
    Object.setPrototypeOf(this, AutomationFileTooLargeError.prototype);
    this.name = 'AutomationFileTooLargeError';
  }
}

/**
 * Thrown by the bounded no-follow read of a daemon-owned file (a
 * `runs.json`) for a file over the bound its reader set, from its size
 * before any of it is read, or from its growth past the bound while it is
 * read. Carries no path: the file lives under the user's automation
 * directory, and its readers log a code, never the name.
 */
export class AutomationFileOverReadBoundError extends MetaError {
  constructor(sizeBytes: number) {
    super('Automation file is over the read bound', {
      reason: AUTOMATION_MEMORY_FILE_TOO_LARGE_REASON,
      size: sizeBytes,
    });
    Object.setPrototypeOf(this, AutomationFileOverReadBoundError.prototype);
    this.name = 'AutomationFileOverReadBoundError';
  }
}

/**
 * Thrown by the file store's read path for a file under `memory/` or
 * `skills/` that is not UTF-8 text (a NUL byte, or an invalid byte
 * sequence). Such a file has no text to return, and an edit of it comes
 * back as a `binary_file` conflict instead of throwing. `path` is
 * automation-relative.
 */
export class AutomationBinaryFileError extends MetaError {
  constructor(readonly path: string) {
    super(
      `${path} is not a text file, so it cannot be read or edited as text.`,
      { reason: 'binary_file' }
    );
    Object.setPrototypeOf(this, AutomationBinaryFileError.prototype);
    this.name = 'AutomationBinaryFileError';
  }
}

/**
 * Thrown by the `memory/runs.json` operations in `./automation-state.ts` for
 * a change that must not be applied. `code` says why, so a tool or an API
 * route can map it to its own refusal without parsing the message.
 */
export class AutomationRunRecordError extends MetaError {
  constructor(readonly code: AutomationRunRecordErrorCode) {
    super(AUTOMATION_RUN_RECORD_ERROR_MESSAGES[code], { reason: code });
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, AutomationRunRecordError.prototype);
    this.name = 'AutomationRunRecordError';
  }
}
