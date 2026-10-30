import { existsSync } from 'node:fs';
import * as path from 'node:path';

import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';

import {
  KEYRING_CREDENTIALS_FILE,
  PLAINTEXT_CREDENTIALS_FILE,
  SECURITY_CLI_CREDENTIALS_FILE,
} from './constants';
import { getFactoryHome } from '../../../cli/src/home';

import type { CredentialsStorageConfig } from '../storage/common/types';

export function resolveCredentialsBaseDir(
  config: Pick<CredentialsStorageConfig, 'baseDir'>
): string {
  return config.baseDir ?? path.join(getFactoryHome(), getFactoryDirName());
}

/**
 * Checks whether persisted WorkOS credential ciphertext is present locally.
 *
 * Use for synchronous startup eligibility checks that must avoid keyring
 * access, credential reads, decryption, validation, and refresh work.
 */
export function hasPersistedCredentialsSync(
  config: Pick<CredentialsStorageConfig, 'baseDir'> = {}
): boolean {
  const baseDir = resolveCredentialsBaseDir(config);
  return [
    KEYRING_CREDENTIALS_FILE,
    SECURITY_CLI_CREDENTIALS_FILE,
    PLAINTEXT_CREDENTIALS_FILE,
  ].some((fileName) => existsSync(path.join(baseDir, fileName)));
}
