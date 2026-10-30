import * as path from 'path';

import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

/**
 * Gets the absolute path to the missions directory
 */
export function getMissionsDir(): string {
  return path.join(getFactoryHome(), getFactoryDirName(), 'missions');
}
