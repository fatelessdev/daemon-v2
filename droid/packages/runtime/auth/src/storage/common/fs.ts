/**
 * Shared file system utilities for secure storage.
 */

import fsSync from 'fs';
import * as fs from 'fs/promises';

import { getErrorCode } from '@factory/utils/errors';

// Node swallows EEXIST for an existing directory under `recursive: true`, but
// the Bun-compiled Windows binary has been observed surfacing it for existing
// `.factory` subdirectories (AUT-2308), so it cannot be treated as fatal here.
// A file occupying the path still fails on the caller's first write.

/**
 * Ensure a directory exists with secure permissions (0700).
 */
export async function ensureDirectoryExists(dirPath: string): Promise<void> {
  try {
    await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') {
      return;
    }
    throw error;
  }
}

export function ensureDirectoryExistsSync(dirPath: string): void {
  try {
    fsSync.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') {
      return;
    }
    throw error;
  }
}
