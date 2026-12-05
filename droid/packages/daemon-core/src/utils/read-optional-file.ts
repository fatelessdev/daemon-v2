import { readFile } from 'fs/promises';

import { isErrnoException } from '@factory/utils/errors';

/** A UTF-8 file's text, or null when it does not exist; any other failure throws. */
export async function readOptionalFile(
  filePath: string
): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}
