/**
 * File permission utilities for securing the update staging directory.
 */

import * as fs from 'fs';
import { promisify } from 'util';

import { logException } from '@factory/logging';

// Create chmodAsync only if fs.chmod exists (might not exist in test mocks)
const chmodAsync = fs.chmod ? promisify(fs.chmod) : async () => {};

// Permission constants
const SECURE_DIRECTORY_MODE = 0o700; // rwx------ (owner read/write/execute only)

/**
 * Sets secure permissions on a directory (700 - owner read/write/execute only).
 */
export async function setSecureDirectoryPermissions(
  path: string
): Promise<void> {
  try {
    await chmodAsync(path, SECURE_DIRECTORY_MODE);
  } catch (error) {
    logException(
      error,
      '[Security] Failed to set directory permissions (updater)',
      {
        path,
      }
    );
    // Don't throw - we don't want to break functionality due to permission issues
  }
}
