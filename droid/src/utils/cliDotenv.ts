/**
 * Ambient-environment seeding, distinct from configuration reading
 * (`environment.ts`): this module WRITES process.env (packaged `.env` /
 * `.env.local`, proxy alias normalization) before any configuration module
 * loads, and the command router calls it pre-dispatch without pulling the
 * environment graph onto commands that never need it.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { config as dotenvConfig } from 'dotenv';

import { EnvironmentVariable } from '@factory/environment/constants';

import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';

const PROXY_ENV_PAIRS = [
  ['http_proxy', 'HTTP_PROXY'],
  ['https_proxy', 'HTTPS_PROXY'],
  ['no_proxy', 'NO_PROXY'],
] as const;

let loaded = false;

let launchRequiredOrgPolicy = false;

/**
 * Whether an IPC launch started this process as a worker whose session
 * requires its organization's policy. {@link loadCliDotenv} believes the
 * launch environment only over a Node IPC channel, which a daemon gives each
 * worker it spawns and a shell, a dotenv file the runtime loads or a managed
 * environment cannot give; the runtime settings markers are believed on the
 * same condition. It removes the variable either way, so no file the CLI
 * loads sets it and no child of this process inherits it.
 */
export function launchRequiresOrgPolicy(): boolean {
  return launchRequiredOrgPolicy;
}

// Deliberate ambient-environment writes: proxy libraries (undici, various
// child processes) read these exact keys from process.env, so the aliases
// must be normalized in place before any of them initialize. This is
// third-party source seeding, not ordinary configuration access.
function normalizeProxyEnvironment(): void {
  for (const [lowercaseKey, uppercaseKey] of PROXY_ENV_PAIRS) {
    const lowercaseValue = process.env[lowercaseKey];

    const uppercaseValue = process.env[uppercaseKey];
    const value = lowercaseValue?.trim() || uppercaseValue?.trim() || undefined;

    if (value === undefined) {
      getOwnedProcessHost().setEnv(lowercaseKey, undefined);

      getOwnedProcessHost().setEnv(uppercaseKey, undefined);
      continue;
    }

    getOwnedProcessHost().setEnv(lowercaseKey, value);

    getOwnedProcessHost().setEnv(uppercaseKey, value);
  }
}

/**
 * Loads the CLI's dotenv files and normalizes proxy aliases exactly once.
 *
 * The command router and each self-contained entrypoint all need the same
 * process environment; keeping one owner avoids repeated synchronous file
 * reads when a routed entrypoint imports after the router pre-action.
 */
export function loadCliDotenv(): void {
  if (loaded) return;
  loaded = true;

  const host = getOwnedProcessHost();
  launchRequiredOrgPolicy =
    typeof process.send === 'function' &&
    host.getEnv(EnvironmentVariable.FACTORY_REQUIRE_ORG_POLICY) === '1';
  const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  dotenvConfig({ path: resolve(cliRoot, '.env') });
  dotenvConfig({
    path: resolve(cliRoot, '.env.local'),
    override: true,
  });
  // After the files, so a value one of them set goes too.
  host.setEnv(EnvironmentVariable.FACTORY_REQUIRE_ORG_POLICY, undefined);
  normalizeProxyEnvironment();
}
