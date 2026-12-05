import { LogMetadata } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import { ModelRefusalReason, RipgrepFailure } from '@/utils/enums';
import type { FusionSelectionErrorParams } from '@/utils/types';

/**
 * Error thrown when the VSCode CLI is not available
 *
 * This can happen when:
 * - VSCode is not installed
 * - The 'code' command is not in PATH
 * - VSCode is installed but CLI tools are not set up
 */
export class VSCodeCliNotAvailableError extends Error {
  constructor(message?: string) {
    const defaultMessage = 'VSCode CLI is not available';
    super(message || defaultMessage);
    this.name = 'VSCodeCliNotAvailableError';
    Object.setPrototypeOf(this, VSCodeCliNotAvailableError.prototype);
  }
}

/**
 * Custom error class for ripgrep execution failures
 */
export class RipgrepError extends MetaError {
  /** What went wrong; callers decide their logging and error type from it. */
  public readonly kind: RipgrepFailure;

  public readonly exitCode: number | null;

  public readonly stderr: string;

  /**
   * The runner's own description of the outcome, without stderr. The only
   * text of this error that is safe for telemetry: stderr can echo the
   * arguments searched for.
   */
  public readonly outcome: string;

  /** Concise text for the user-facing error, when the message is too long for it. */
  public readonly userMessage: string | undefined;

  constructor(
    message: string,
    {
      kind,
      exitCode,
      stderr,
      cause,
      userMessage,
    }: {
      kind: RipgrepFailure;
      exitCode: number | null;
      stderr: string;
      cause?: unknown;
      userMessage?: string;
    }
  ) {
    const errorDetails = [];
    if (exitCode !== null) {
      errorDetails.push(`exit code: ${exitCode}`);
    }
    if (stderr) {
      errorDetails.push(`stderr: ${stderr}`);
    }

    const fullMessage =
      errorDetails.length > 0
        ? `${message} (${errorDetails.join(', ')})`
        : message;

    super(fullMessage, {
      cause,
      exitCode: exitCode as number,
      errorMessage: stderr,
    });
    this.name = 'RipgrepError';
    Object.setPrototypeOf(this, RipgrepError.prototype);
    this.kind = kind;
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.outcome = message;
    this.userMessage = userMessage;
  }
}

export class WindowsPowerShellNotFoundError extends Error {
  constructor() {
    super(
      'Unable to execute command because no Windows PowerShell executable is available in PATH. Tried: pwsh.exe, powershell.exe. Install PowerShell (pwsh) or add powershell.exe to PATH.'
    );
    this.name = 'WindowsPowerShellNotFoundError';
  }
}

/**
 * A Fusion request the session cannot honor. The message is shown to the
 * user as is, so it states what Fusion needs and what it got.
 */
export class FusionSelectionError extends MetaError {
  constructor(params: FusionSelectionErrorParams) {
    super(
      params.kind === 'ineligible'
        ? `Cannot use Fusion: expected an eligible session, but ${params.reason}`
        : `Fusion requires ${params.field} ${params.expected}, but the request sets ${params.actual}.`
    );
    this.name = 'FusionSelectionError';
    Object.setPrototypeOf(this, FusionSelectionError.prototype);
  }
}

/**
 * The active organization or account changed before a request bound to
 * another went out.
 */
export class OrganizationSwitchedError extends MetaError {
  constructor() {
    super('The active organization changed before the request was sent');
    this.name = 'OrganizationSwitchedError';
    Object.setPrototypeOf(this, OrganizationSwitchedError.prototype);
  }
}

/**
 * The caller's input names something that does not exist or cannot be used
 * that way; the caller can fix the input and retry. Droid commands report it
 * as `invalid_input` rather than as an unexpected failure.
 */
export class InvalidInputError extends MetaError {
  constructor(message: string, options?: LogMetadata) {
    super(message, options);
    this.name = 'InvalidInputError';
    Object.setPrototypeOf(this, InvalidInputError.prototype);
  }
}

export class SessionNotFoundError extends MetaError {
  constructor(options: LogMetadata & { sessionId: string }) {
    const message = 'Session not found';
    super(message, options);
    this.name = 'SessionNotFoundError';
    Object.setPrototypeOf(this, SessionNotFoundError.prototype);
  }
}

/**
 * The transcript already holds a message's id with a different body or
 * parent, so it refused to store the message again.
 */
export class SessionMessageConflictError extends MetaError {
  constructor() {
    super('Conflicting session message');
    this.name = 'SessionMessageConflictError';
    Object.setPrototypeOf(this, SessionMessageConflictError.prototype);
  }
}

/**
 * A session to continue that runs on another machine, which holds its
 * transcript. The message says so to the user.
 */
export class SessionOnAnotherMachineError extends MetaError {
  constructor(message: string, options: LogMetadata & { sessionId: string }) {
    super(message, options);
    this.name = 'SessionOnAnotherMachineError';
    Object.setPrototypeOf(this, SessionOnAnotherMachineError.prototype);
  }
}

/**
 * A settings file startup could not read. Startup stops instead of skipping
 * it, because the file may be what turns the sandbox on.
 */
export class UnreadableSettingsFileError extends MetaError {
  readonly settingsPath: string;

  constructor(
    settingsPath: string,
    options: { cause: unknown } | { reason: string }
  ) {
    const reason =
      'reason' in options
        ? options.reason
        : UnreadableSettingsFileError.describe(options.cause);
    super(`Cannot read settings file (${reason})`, {
      path: settingsPath,
      reason,
      cause: 'cause' in options ? options.cause : undefined,
    });
    this.settingsPath = settingsPath;
    this.name = 'UnreadableSettingsFileError';
    Object.setPrototypeOf(this, UnreadableSettingsFileError.prototype);
  }

  private static describe(cause: unknown): string {
    const code = getErrorCode(cause);
    if (code === 'ENOENT') return 'not found';
    if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
    return code ?? 'read failed';
  }
}

/**
 * An explicit model requested at session start was unknown or disallowed by
 * organization policy. Expected caller input error: telemetry does not mark it
 * as an internal fault, and the generic message keeps raw model IDs out of
 * telemetry and logs.
 */
export class ModelRefusedError extends MetaError {
  public readonly reason: ModelRefusalReason;

  public readonly userMessage: string;

  constructor(reason: ModelRefusalReason, userMessage: string) {
    super('Model refused');
    this.name = 'ModelRefusedError';
    this.reason = reason;
    this.userMessage = userMessage;
    Object.setPrototypeOf(this, ModelRefusedError.prototype);
  }
}
