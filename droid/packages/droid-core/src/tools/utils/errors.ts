import { LogMetadata } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

/**
 * Thrown when content cannot be encoded back to a file's native legacy
 * charset without loss (e.g. writing emoji into an ISO-8859-2 file). The
 * write is aborted so legacy files are never silently corrupted with '?'
 * substitutions.
 */
export class UnencodableContentError extends MetaError {
  readonly charsetName: string;

  readonly unencodableCharacters: string[];

  constructor(params: {
    charsetName: string;
    unencodableCharacters: string[];
  }) {
    const preview = params.unencodableCharacters
      .map((char) => `'${char}'`)
      .join(', ');
    super(
      `Content contains characters that cannot be represented in the file's native encoding (${params.charsetName}): ${preview}`
    );
    this.name = 'UnencodableContentError';
    this.charsetName = params.charsetName;
    this.unencodableCharacters = params.unencodableCharacters;
    Object.setPrototypeOf(this, UnencodableContentError.prototype);
  }
}

/**
 * Custom error class for patch parsing and application errors
 */
export class PatchApplicationError extends MetaError {
  constructor(message: string, options?: LogMetadata) {
    super(message, options);
    this.name = 'PatchApplicationError';
    Object.setPrototypeOf(this, PatchApplicationError.prototype);
  }
}

/**
 * Thrown when strict patch decomposition encounters a column-zero line that
 * looks structural but is not valid patch syntax.
 */
export class PatchDecompositionError extends PatchApplicationError {
  readonly offendingLine: string;

  constructor(offendingLine: string) {
    super(`Malformed patch structural line: "${offendingLine}"`);
    this.name = 'PatchDecompositionError';
    this.offendingLine = offendingLine;
    Object.setPrototypeOf(this, PatchDecompositionError.prototype);
  }
}
