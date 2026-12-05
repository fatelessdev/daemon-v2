/**
 * Startup-safe, synchronous reads for the telemetry consent decision: where
 * org settings come from, and the `telemetry` blocks a process can read
 * before any settings load. A leaf (no hierarchy, resolver, or manager
 * imports) because the CLI telemetry client consults it from every process,
 * including ones that never initialize settings.
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  ManagedSettingsSchema,
  type TelemetrySettings,
} from '@factory/common/settings';
import { EnvironmentVariable } from '@factory/environment';
import { logWarnOnce } from '@factory/logging';
import { getFactoryApiConfig } from '@factory/utils/api';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors';
import { isRecord } from '@factory/utils/json';

import { getFactoryHome } from '../../../cli/src';
import {
  getProcessEnvironmentVariable,
  getRuntimeSettingsPathFromEnv,
} from '../../../environment/src';
import { readRegularFileBytesSync } from '../../../json-store/src';
import { getSystemManagedSettingsPath } from '../../../managed-settings/src';
import { SETTINGS_FILE_NAME, SETTINGS_LOCAL_FILE_NAME } from '../constants';
import { parseJsoncText, parseManagedSettingsBytes } from '../jsonc';
import { loadCachedOrgTelemetrySettings } from '../orgSettingsDiskCache';
import { UserTelemetryEnabledSchema } from '../schemas';

/**
 * Where the org level is sourced from. 'system-managed', 'local-path',
 * 'e2e', and 'airgap' are local-authoritative; 'api' and 'custom-url' are
 * remote and bounded-raced at startup.
 */
type OrgSettingsSource =
  | 'system-managed'
  | 'local-path'
  | 'custom-url'
  | 'e2e'
  | 'airgap'
  | 'api'
  | 'unconfigured';

/**
 * Single precedence decision for where org settings come from. The caller
 * checks the system-managed file, failing closed: only a confirmed-absent
 * file counts as missing.
 */
export function resolveOrgSettingsSource(
  systemManagedFilePresent: boolean
): OrgSettingsSource {
  if (systemManagedFilePresent) return 'system-managed';
  if (
    getProcessEnvironmentVariable(
      EnvironmentVariable.FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH
    )
  ) {
    return 'local-path';
  }
  if (getProcessEnvironmentVariable('FACTORY_ORG_MANAGED_SETTINGS_URL')) {
    return 'custom-url';
  }
  if (getProcessEnvironmentVariable('E2E_MOCK_LLM') === 'true') {
    return 'e2e';
  }
  const apiConfig = getFactoryApiConfig();
  if (apiConfig?.airgapEnabled?.()) {
    return 'airgap';
  }
  return apiConfig?.baseUrl ? 'api' : 'unconfigured';
}

interface StartupTelemetrySettings {
  /**
   * The org `telemetry` block (`{}` when the org sets none), or `null` when
   * the org policy cannot be read yet: a remote source without a cached
   * snapshot, or a local org file that is missing or broken.
   */
  org: TelemetrySettings | null;
  /**
   * `org` came from the cached org snapshot, which is read without an
   * identity check and may belong to another principal.
   */
  orgFromSnapshot: boolean;
  /**
   * `telemetry.enabled` from the user's `settings.json` /
   * `settings.local.json`, or `false` when the launch settings overlay
   * (`FACTORY_RUNTIME_SETTINGS_PATH`, from `--settings`, a parent CLI or the
   * daemon) or the settings a launch above was handed
   * (`FACTORY_LAUNCH_TELEMETRY_OFF`) opt out.
   */
  userEnabled: boolean | undefined;
}

type ParseSettingsBytes = (bytes: Buffer) => { value: unknown; error?: string };

/** User files load as UTF-8; only managed files are decoded by their BOM. */
const parseUserSettingsBytes: ParseSettingsBytes = (bytes) =>
  parseJsoncText(bytes.toString('utf-8'));

/** The file's bytes, or why there are none: it is missing, or cannot be read. */
function readSettingsBytes(
  filePath: string
): Buffer | 'missing' | 'unreadable' {
  try {
    return readRegularFileBytesSync(filePath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT') return 'missing';
    // Code only: the path can name a user's home directory.
    logWarnOnce(
      `startup-telemetry-read-${code ?? 'unknown'}`,
      '[startupTelemetry] Failed to read a telemetry settings file',
      { code }
    );
    return 'unreadable';
  }
}

/**
 * The parsed object, or `null` for a missing, unreadable, or malformed file;
 * callers decide what an absent file means for their level. `parseBytes`
 * must decode the file as the settings load does, so consent and the load
 * agree on it.
 */
function readJsoncObject(
  filePath: string,
  parseBytes: ParseSettingsBytes
): Record<string, unknown> | null {
  const bytes = readSettingsBytes(filePath);
  if (typeof bytes === 'string') return null;
  const { value, error } = parseBytes(bytes);
  if (!error && isRecord(value)) return value;
  // No content or path: either can carry user data. The reason is only a
  // position and an error code.
  logWarnOnce(
    `startup-telemetry-parse:${error ?? 'not-an-object'}`,
    '[startupTelemetry] Ignoring a telemetry settings file that is not a JSON object',
    { reason: error }
  );
  return null;
}
function readOrgFileTelemetry(filePath: string): TelemetrySettings | null {
  const raw = readJsoncObject(filePath, parseManagedSettingsBytes);
  if (!raw) return null;
  const validated = ManagedSettingsSchema.safeParse(raw);
  if (validated.success) return validated.data.telemetry ?? {};
  logWarnOnce(
    'startup-telemetry-org-schema',
    '[startupTelemetry] Ignoring an org settings file that fails validation',
    { errorCount: validated.error.issues.length }
  );
  return null;
}

function isSystemManagedFilePresent(systemPath: string | null): boolean {
  if (!systemPath) return false;
  try {
    // lstat: a link whose target is missing is still a provisioned entry.
    return fs.lstatSync(systemPath, { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    // Present but not inspectable: fail closed, as the settings resolver does.
    logWarnOnce(
      'startup-telemetry-system-managed-stat',
      '[startupTelemetry] Could not inspect the system-managed settings file',
      { code: getErrorCode(error) }
    );
    return true;
  }
}

function readStartupOrgTelemetry(
  source: OrgSettingsSource,
  hasCredential: boolean
): TelemetrySettings | null {
  switch (source) {
    case 'system-managed': {
      const systemPath = getSystemManagedSettingsPath();
      return systemPath ? readOrgFileTelemetry(systemPath) : null;
    }
    case 'local-path': {
      const localPath = getProcessEnvironmentVariable(
        EnvironmentVariable.FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH
      );
      return localPath ? readOrgFileTelemetry(localPath) : null;
    }
    case 'e2e':
    case 'airgap':
      return {};
    case 'api':
      // Without a credential there is no principal, so no org policy applies.
      return hasCredential ? loadCachedOrgTelemetrySettings() : {};
    case 'custom-url':
    case 'unconfigured':
      return null;
    default: {
      const exhaustive: never = source;
      return exhaustive;
    }
  }
}

function telemetryEnabledIn(
  settings: Record<string, unknown> | null
): boolean | undefined {
  const telemetry = UserTelemetryEnabledSchema.safeParse(settings?.telemetry);
  return telemetry.success ? telemetry.data.enabled : undefined;
}

function readTelemetryEnabled(filePath: string): boolean | undefined {
  return telemetryEnabledIn(readJsoncObject(filePath, parseUserSettingsBytes));
}

function hasLaunchTelemetryOffEnv(): boolean {
  return (
    getProcessEnvironmentVariable(
      EnvironmentVariable.FACTORY_LAUNCH_TELEMETRY_OFF
    ) === '1'
  );
}

const LAUNCH_PARSE_WARNING =
  '[startupTelemetry] Treating a launch settings file that could not be parsed as an opt-out';

/**
 * Whether the settings this launch was handed turn telemetry off: an
 * inherited opt-out marker from a launch above, or the document in this
 * process's slot. A slot file that exists but cannot be read or parsed as an
 * object counts as off: it may hold an opt-out, so the handoff fails closed.
 * Unlike `readUserTelemetryEnabled`, this catches parser throws (e.g. stack
 * overflow on deeply nested JSONC) so a child handoff never blocks spawning
 * a child with its own settings, while startup consent still lets parser
 * errors propagate as `unknown`.
 */
export function launchSettingsOff(): boolean {
  if (hasLaunchTelemetryOffEnv()) return true;
  const slot = getRuntimeSettingsPathFromEnv();
  if (!slot) return false;
  const bytes = readSettingsBytes(slot);
  if (bytes === 'missing') return false;
  if (bytes === 'unreadable') return true;
  // No content or path in the warnings: either can carry user data.
  try {
    const { value, error } = parseUserSettingsBytes(bytes);
    if (!error && isRecord(value)) return telemetryEnabledIn(value) === false;
    logWarnOnce('startup-telemetry-launch-parse', LAUNCH_PARSE_WARNING, {
      reason: error,
    });
  } catch (error) {
    logWarnOnce('startup-telemetry-launch-parse', LAUNCH_PARSE_WARNING, {
      reason: error instanceof Error ? error.name : typeof error,
    });
  }
  return true;
}

function readUserTelemetryEnabled(): boolean | undefined {
  const userDir = path.join(getFactoryHome(), getFactoryDirName());
  let enabled: boolean | undefined;
  // settings.local.json overrides settings.json, as in the resolver.
  for (const fileName of [SETTINGS_FILE_NAME, SETTINGS_LOCAL_FILE_NAME]) {
    enabled = readTelemetryEnabled(path.join(userDir, fileName)) ?? enabled;
  }
  const overlayPath = getRuntimeSettingsPathFromEnv();
  // The settings a launch is handed can only opt out, so reading them without
  // the daemon's sha256 authorization cannot release anything the user files
  // withhold.
  if (overlayPath && readTelemetryEnabled(overlayPath) === false) return false;
  return hasLaunchTelemetryOffEnv() ? false : enabled;
}

/** Where this process's org settings come from, checking the system-managed file. */
export function resolveStartupOrgSettingsSource(): OrgSettingsSource {
  return resolveOrgSettingsSource(
    isSystemManagedFilePresent(getSystemManagedSettingsPath())
  );
}

/**
 * The org and user `telemetry` settings as far as they can be read without
 * loading settings. `hasCredential` tells an API-sourced org with no cached
 * snapshot apart from a logged-out process, which has no org policy.
 */
export function readStartupTelemetrySettings({
  hasCredential,
}: {
  hasCredential: boolean;
}): StartupTelemetrySettings {
  const source = resolveStartupOrgSettingsSource();
  const org = readStartupOrgTelemetry(source, hasCredential);
  return {
    org,
    orgFromSnapshot: source === 'api' && hasCredential && org !== null,
    userEnabled: readUserTelemetryEnabled(),
  };
}
