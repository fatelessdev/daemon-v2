import * as fs from 'node:fs';
import * as path from 'node:path';

import { logWarn } from '@factory/logging';

import {
  loadJsonFileWithBackup,
  saveJsonFileAtomic,
} from '../../../../json-store/src';
import {
  API_KEY_IDENTITY_SEED_DIRNAME,
  API_KEY_IDENTITY_SEED_FILE,
} from '../../credentials/constants';
import { resolveCredentialsBaseDir } from '../../credentials/presence';
import { pickWhoamiIdentity } from '../active-organization';
import { hashCredential } from '../common/utils';
import { getCustomerPremOrigin } from '../prem/config';
import { ApiKeyIdentitySeedSchema } from './schema';

import type { WhoamiIdentity } from '../../storage/common/types';
import type { RuntimeAuthConfig } from '../common/types';
import type { ApiKeyIdentitySeed } from './schema';

/**
 * The deployment whose routing a seed may hold. A seed holds what a Factory
 * whoami answer routes by; a customer deployment routes to its own origin and
 * verifies its key before anything reads it, so it neither publishes nor
 * persists one.
 */
type SeedConfig = Pick<RuntimeAuthConfig, 'apiBaseUrl' | 'deployment'>;

function seedDir(): string {
  return path.join(
    resolveCredentialsBaseDir({}),
    API_KEY_IDENTITY_SEED_DIRNAME
  );
}

function seedPaths(): [string, string] {
  const primary = path.join(seedDir(), API_KEY_IDENTITY_SEED_FILE);
  return [primary, `${primary}.bak`];
}

export function readApiKeyIdentitySeed(
  apiKey: string,
  config: SeedConfig
): WhoamiIdentity | null {
  if (getCustomerPremOrigin(config)) return null;
  const [primary, backup] = seedPaths();
  try {
    // The loader hands back the stored object once the predicate passes; the
    // schema's output (host normalization, `.catch` defaults) is re-derived
    // so a seed is published exactly as a live answer would be.
    const stored = loadJsonFileWithBackup<unknown>(
      primary,
      backup,
      (value): value is unknown =>
        ApiKeyIdentitySeedSchema.safeParse(value).success,
      () => null
    );
    const seed =
      stored === null ? null : ApiKeyIdentitySeedSchema.parse(stored);
    return seed?.apiBaseUrl === config.apiBaseUrl &&
      seed.credentialId === hashCredential(apiKey)
      ? seed.routing
      : null;
  } catch (error) {
    logWarn('[auth] Failed to read API key identity seed', { cause: error });
    return null;
  }
}

/**
 * Persists the routing facts a live answer resolved for `apiKey`, picked so
 * that nothing of whose key it is reaches the disk.
 */
export function writeApiKeyIdentitySeed(
  apiKey: string,
  config: SeedConfig,
  routing: WhoamiIdentity
): void {
  if (getCustomerPremOrigin(config)) return;
  const [primary, backup] = seedPaths();
  try {
    saveJsonFileAtomic(
      primary,
      backup,
      {
        version: 2,
        apiBaseUrl: config.apiBaseUrl,
        credentialId: hashCredential(apiKey),
        routing: pickWhoamiIdentity(routing),
      } satisfies ApiKeyIdentitySeed,
      { throwOnError: true }
    );
  } catch (error) {
    logWarn('[auth] Failed to persist API key identity seed', { cause: error });
  }
}

export function clearApiKeyIdentitySeed(): void {
  try {
    fs.rmSync(seedDir(), { recursive: true, force: true });
  } catch (error) {
    logWarn('[auth] Failed to clear API key identity seed', { cause: error });
  }
}
