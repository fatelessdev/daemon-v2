import { homedir } from 'node:os';
import { join } from 'node:path';

export function isErrnoException(
  error: unknown
): error is NodeJS.ErrnoException {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
  );
}

// Verbatim copy of packages/runtime/shell/src/path-expansion.ts expandTilde; keep in sync.
export function expandTilde(filepath: string): string {
  if (!filepath) {
    return filepath;
  }
  if (filepath === '~') {
    return homedir();
  }
  if (filepath.startsWith('~/') || filepath.startsWith('~\\')) {
    return join(homedir(), filepath.slice(2));
  }
  return filepath;
}
