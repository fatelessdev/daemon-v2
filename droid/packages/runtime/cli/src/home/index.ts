import { homedir } from 'node:os';
import { join } from 'node:path';

import { getFactoryDirName } from '@factory/utils/environment';

import { getFactoryHomeOverride } from '../environment';

import type { FactoryHomeOperationalSubpath } from './types';

export { FACTORY_HOME_OPERATIONAL_SUBPATHS } from './constants';
export type { FactoryHomeOperationalSubpath } from './types';

/**
 * Returns the Factory home directory with the configured test/runtime
 * override applied.
 *
 * Use for local Factory paths that must honor `FACTORY_HOME_OVERRIDE`.
 */
export function getFactoryHome(): string {
  return getFactoryHomeOverride() || homedir();
}

/** Absolute path under one of the always-writable operational roots. */
export function getFactoryHomeOperationalPath(
  subpath: FactoryHomeOperationalSubpath,
  ...segments: string[]
): string {
  return join(getFactoryHome(), getFactoryDirName(), subpath, ...segments);
}
