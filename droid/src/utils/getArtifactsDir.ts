import * as path from 'path';

import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

/**
 * Gets the absolute path to the artifacts directory
 */
export function getArtifactsDir(): string {
  return path.join(getFactoryHome(), getFactoryDirName(), 'artifacts');
}
