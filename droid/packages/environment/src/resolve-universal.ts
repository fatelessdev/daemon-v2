// Edge Runtime compatible -- no process.cwd(), process.platform, fs, path, etc.
// Only process.env reads and pure string logic.

import {
  EnvironmentVariable,
  SYSTEMD_INHERITED_ENV_VARS,
  TEST_DEFAULTS,
} from './constants';

import type { ResolveEnvOptions } from './types';

/**
 * Check if running in a test environment (Vitest, etc.)
 */
export function isTestEnvironment(): boolean {
  return (
    process.env.NODE_ENV === 'test' || process.env.VITEST_WORKER_ID != null
  );
}

/**
 * Get test default value for a given environment variable name.
 */
function getTestDefault(name: string): string | undefined {
  switch (name) {
    case 'FACTORY_API_BASE_URL':
      return TEST_DEFAULTS.apiBaseUrl;
    case 'FACTORY_API_BASE_URL_EU':
      return TEST_DEFAULTS.apiBaseUrlEu;
    case 'FACTORY_APP_BASE_URL':
      return TEST_DEFAULTS.appBaseUrl;
    case 'FACTORY_DOWNLOADS_BUCKET':
      return TEST_DEFAULTS.downloadsBucket;
    case 'FACTORY_DOWNLOADS_PREFIX':
      return TEST_DEFAULTS.downloadsPathPrefix;
    default:
      return undefined;
  }
}

/**
 * Resolve an environment value from multiple sources in priority order:
 *   1. `process.env[overrideName]`    (if provided)
 *   2. `process.env[name]`
 *   3. `define`                       (bundler-baked)
 *   4. `TEST_DEFAULTS[name]`          (only in test runs)
 *   5. `''`                           (during Next.js phase-production-build)
 *   6. `fallback`                     (if provided)
 *   7. `undefined`                    (lets downstream zod schemas emit a
 *                                      domain-appropriate "Required" error)
 *
 * Callers distinguish required vs optional via `fallback`:
 *  - Omit `fallback` for required values -- zod will throw on `undefined`.
 *  - Provide `fallback: ''` (or any string) for optional values with a default.
 */
export function resolveEnv(options: ResolveEnvOptions): string | undefined {
  const { name, define, overrideName, fallback } = options;

  const value =
    (overrideName && process.env[overrideName]) ?? process.env[name] ?? define;
  if (value) return value;

  if (isTestEnvironment()) {
    const testDefault = getTestDefault(name);
    if (testDefault !== undefined) return testDefault;
  }

  if (process.env.NEXT_PHASE === 'phase-production-build') return '';

  return fallback;
}

/**
 * Parse an unknown value as a string.
 * Returns undefined for anything that is not a string.
 */
export function toString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function resolveEnvAsPositiveInt(
  options: ResolveEnvOptions
): number | undefined {
  const value = resolveEnv(options);
  if (value === undefined || value === '') return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
}

/**
 * What a daemon terminal pane's `FACTORY_DAEMON_TERMINAL` holds: the
 * multiplexer session the pane started in, else `1`. A process still matches
 * it only in that pane's terminal, because a tmux or screen session started
 * or reattached there is a terminal of its own, which closing the pane does
 * not hang up.
 */
export function daemonTerminalMarker(
  env: Readonly<Record<string, string | undefined>>
): string {
  const sessions = [
    env[EnvironmentVariable.TMUX],
    env[EnvironmentVariable.STY],
  ];
  return sessions.filter(Boolean).join(' ') || '1';
}

let capturedSystemdEnv: Partial<Record<string, string>> | undefined;

/**
 * Capture the systemd-injected variables (NOTIFY_SOCKET, WATCHDOG_*, LISTEN_*,
 * INVOCATION_ID) into a private module holder, then delete them from
 * `process.env`. Call once at daemon startup, before spawning any child.
 *
 * This is the `sd_notify(unset_environment=1)` idiom: the daemon keeps the
 * captured values for its own main-process sd_notify sender (read via
 * `getSystemdEnv`), while every child it later spawns inherits a `process.env`
 * that already has these vars removed. That closes the whole class of "a child
 * signals the host systemd on the daemon's behalf" via one boot-time step
 * instead of scrubbing the env at every spawn site. Idempotent.
 */
export function captureAndStripSystemdEnv(): void {
  if (capturedSystemdEnv) return;
  const captured: Partial<Record<string, string>> = {};
  for (const name of SYSTEMD_INHERITED_ENV_VARS) {
    const value = process.env[name];
    if (value !== undefined) captured[name] = value;
    delete process.env[name];
  }
  capturedSystemdEnv = captured;
}

/**
 * Read a systemd-injected variable. After `captureAndStripSystemdEnv` has run
 * it returns the captured value (the var is no longer in `process.env`);
 * before that it falls back to the live `process.env`, so callers behave
 * correctly regardless of ordering and off-systemd (returns `undefined`).
 */
export function getSystemdEnv(
  name: (typeof SYSTEMD_INHERITED_ENV_VARS)[number]
): string | undefined {
  if (capturedSystemdEnv) return capturedSystemdEnv[name];
  return process.env[name];
}
