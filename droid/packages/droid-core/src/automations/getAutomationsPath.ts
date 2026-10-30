import * as path from 'path';

import { AUTOMATIONS_DIR_NAME } from '@factory/common/automations';

/**
 * Get the automations directory path for a given base path.
 *
 * @param basePath - The base path (e.g., project root or home directory)
 * @returns The full path to the automations directory
 */
export function getAutomationsPath(
  basePath: string,
  factoryDirName: string = '.factory'
): string {
  return path.join(basePath, factoryDirName, AUTOMATIONS_DIR_NAME);
}
