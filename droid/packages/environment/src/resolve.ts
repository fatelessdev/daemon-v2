// Node.js-only resolution helpers. Uses process.cwd() and process.platform
// which are NOT available in Edge Runtime. For Edge-safe helpers, use
// resolve-universal.ts instead.

import { EnvironmentVariable } from './constants';
import { RuntimeSettingsOrigin } from './enums';
import { EnvironmentError } from './errors';

import type { TrustedRuntimeSettingsSource } from './types';

/**
 * Default shell by platform when no environment variable is set.
 */
const DEFAULT_SHELL_BY_PLATFORM: Record<string, string> = {
  darwin: '/bin/zsh',
  linux: '/bin/bash',
  win32: 'cmd.exe',
};

/**
 * Resolve the shell executable based on platform.
 *
 * Priority:
 * 1. TERMINAL_SHELL (Factory override for custom shells)
 * 2. SHELL (Unix standard)
 * 3. COMSPEC (Windows standard)
 * 4. Platform default (/bin/zsh on macOS, /bin/bash on Linux, cmd.exe on Windows)
 * 5. /bin/sh as final fallback
 */
export function resolveShell(): string {
  const result =
    process.env[EnvironmentVariable.TERMINAL_SHELL] ??
    process.env[EnvironmentVariable.SHELL] ??
    process.env[EnvironmentVariable.COMSPEC] ??
    DEFAULT_SHELL_BY_PLATFORM[process.platform];

  if (!result) {
    throw new EnvironmentError('Failed to resolve shell executable');
  }
  return result;
}

/**
 * Resolve the home directory based on platform.
 *
 * Priority:
 * 1. FACTORY_HOME_OVERRIDE (desktop-injected Unicode-clean home / test isolation)
 * 2. HOME (Unix standard)
 * 3. USERPROFILE (Windows standard)
 * 4. process.cwd() as fallback
 *
 * FACTORY_HOME_OVERRIDE takes precedence because HOME/USERPROFILE can be
 * mojibake-corrupted on Windows accounts whose username contains characters
 * outside the active ANSI codepage (see CLI-799 / APP-996); the desktop
 * exports the clean Electron-resolved home via the override when spawning
 * the daemon.
 *
 * FIXME: This fallback to process.cwd() is not ideal since it's obscured in the naming of homedir, but this was the
 * original behavior as of commit 9ed802. We should improve this in the future.
 */
export function resolveHomeDir(): string {
  return (
    process.env[EnvironmentVariable.FACTORY_HOME_OVERRIDE] ??
    process.env[EnvironmentVariable.HOME] ??
    process.env[EnvironmentVariable.USERPROFILE] ??
    process.cwd()
  );
}

const SHA256_HEX_PATTERN = /^[\da-f]{64}$/;

/**
 * Resolve the daemon-minted Runtime settings authority this process was
 * spawned with, or `undefined` when the overlay is untrusted.
 *
 * Both markers must be present and the process must have a Node IPC channel:
 * the daemon inserts them after child environment sanitization, so ordinary
 * environment inheritance cannot mint authority. As with other local
 * credential files, processes already executing as the same OS user remain
 * inside the trusted client boundary and can inspect or control one another.
 *
 * The one owner of this predicate: the settings loader enforces it and CLI
 * startup telemetry reports it, and the two must never disagree.
 */
export function resolveTrustedRuntimeSettingsSource():
  | TrustedRuntimeSettingsSource
  | undefined {
  if (typeof process.send !== 'function') {
    return undefined;
  }
  const sha256 =
    process.env[EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_SHA256];
  if (!SHA256_HEX_PATTERN.test(sha256 ?? '')) {
    return undefined;
  }
  const source =
    process.env[EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_SOURCE];
  if (
    source === RuntimeSettingsOrigin.Generated ||
    source === RuntimeSettingsOrigin.Inherited
  ) {
    return source;
  }
  return undefined;
}
