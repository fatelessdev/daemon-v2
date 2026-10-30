import fs from 'fs';
import path from 'path';

import { SandboxMode } from '@factory/droid-sdk-core/protocol/settings/enums';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli/home';
import {
  LEGACY_ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
  ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
} from '@factory/runtime/settings/constants';
import { discoverSettingsPathsSync } from '@factory/runtime/settings/paths';
import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';
import { mergeSandboxSettings } from '@factory/utils/settings/sandbox';

import {
  getRuntimeSettingsPathFromEnv,
  setRuntimeSettingsPathOverride,
} from '@/environment';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { UnreadableSettingsFileError } from '@/utils/errors';
import { extractRuntimeSettingsPathArg } from '@/utils/runtimeSettingsArgs';
import { resolveRuntimeSettingsPath } from '@/utils/runtimeSettingsBootstrap';
import { readStartupSettingsFile } from '@/utils/startupSettingsFiles';
import { deferStartupWarning } from '@/utils/startupTrace';

import type { SandboxSettings } from '@factory/common/settings';

const SETTINGS_FILE_NAMES = [
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
] as const;

/** Whether a resolved policy requires whole-process startup and attestation. */
export function isWholeProcessSandboxRequested(
  settings: SandboxSettings | undefined | null
): settings is SandboxSettings {
  return (
    settings?.enabled === true && settings.mode === SandboxMode.WholeProcess
  );
}

interface BootstrapSettingsOptions {
  /**
   * The command line as launched, without the node and script tokens.
   * Dispatch anchors its path options against the launch directory before
   * the process enters `--cwd`; `process.argv` never sees those rewrites, so
   * the caller hands the anchored argv in as a value.
   */
  argv: string[];
  cwd?: string;
  factoryHome?: string;
  runtimeSettingsPathInput?: string;
  persistRuntimeSettingsPathToEnvironment?: boolean;
}

function isSettingsRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The sandbox value the seal reads from a parsed settings file, before schema
 * validation. Exported so the supervisor can hold a sealed child's settings
 * commit to exactly this projection: whatever the child changes elsewhere in
 * the file, the value the next seal reads must stay what it is on disk.
 */
export function extractSandboxCandidate(
  parsed: Record<string, unknown>
): unknown {
  if (parsed.sandbox !== undefined) return parsed.sandbox;
  return isSettingsRecord(parsed.general) ? parsed.general.sandbox : undefined;
}

/**
 * Validates a present sandbox value with the canonical schema, imported
 * lazily so the (overwhelmingly common) no-sandbox-settings pre-action never
 * loads the full settings schema module. A present value that fails the
 * schema fails closed: the user configured a sandbox this scan cannot
 * interpret, and booting unguarded instead would silently drop a security
 * control.
 */
async function parseSandboxSettingsObject(
  parsed: Record<string, unknown>,
  settingsPath: string
): Promise<SandboxSettings | undefined> {
  const candidate = extractSandboxCandidate(parsed);
  if (candidate === undefined) return undefined;

  const { SandboxSettingsSchema } = await import('@factory/common/settings');
  const result = SandboxSettingsSchema.safeParse(candidate);
  if (!result.success) {
    throw new MetaError('Invalid sandbox settings', {
      path: settingsPath,
      cause: result.error,
    });
  }
  return result.data;
}

async function loadSandboxSettingsFile(
  settingsPath: string,
  { required }: { required: boolean }
): Promise<SandboxSettings | undefined> {
  const result = await readStartupSettingsFile(settingsPath);
  switch (result.status) {
    case 'missing':
      if (!required) {
        return undefined;
      }
      throw new UnreadableSettingsFileError(settingsPath, {
        reason: 'not found',
      });
    case 'invalid':
      // Startup telemetry never carries settings paths (they encode the
      // user's home and repo layout); the scope is enough to triage.
      deferStartupWarning((warn) =>
        warn('[whole-process-sandbox] Ignoring malformed settings file', {
          source: required ? 'runtime' : 'folder',
        })
      );
      return undefined;
    case 'error':
      throw new UnreadableSettingsFileError(settingsPath, {
        cause: result.error,
      });
    case 'loaded':
      return parseSandboxSettingsObject(result.value, settingsPath);
    default: {
      const exhaustiveCheck: never = result;
      return exhaustiveCheck;
    }
  }
}

async function loadSandboxSettingsFolder(
  folderPath: string
): Promise<SandboxSettings | undefined> {
  const fileSettings = await Promise.all(
    SETTINGS_FILE_NAMES.map((fileName) =>
      loadSandboxSettingsFile(path.join(folderPath, fileName), {
        required: false,
      })
    )
  );
  let sandboxSettings: SandboxSettings | undefined;

  for (const settings of fileSettings) {
    if (settings !== undefined) {
      sandboxSettings = settings;
    }
  }

  return sandboxSettings;
}

/**
 * Resolve the sandbox settings that are safe to inspect before command
 * entrypoints load. This intentionally uses only local settings files and the
 * explicit runtime settings overlay; remote org/dynamic settings cannot be
 * fetched before the whole-process sandbox is active. The local folders are
 * exactly the ones the settings resolver loads, so the sealed policy matches
 * the merged policy SandboxService validates.
 */
export async function loadWholeProcessSandboxBootstrapSettings(
  options: BootstrapSettingsOptions
): Promise<SandboxSettings | undefined> {
  const cwd = options.cwd ?? getAgentWorkingDirectory();
  const factoryHome = options.factoryHome ?? getFactoryHome();
  const runtimeSettingsPathInput =
    options.runtimeSettingsPathInput ??
    extractRuntimeSettingsPathArg(options.argv).runtimeSettingsPathArg ??
    getRuntimeSettingsPathFromEnv() ??
    undefined;

  const { userPath, projectPath, folderPaths } = discoverSettingsPathsSync(
    cwd,
    factoryHome
  );
  const folderSettings = await Promise.all(
    [userPath, ...folderPaths, ...(projectPath ? [projectPath] : [])].map(
      loadSandboxSettingsFolder
    )
  );
  let sandboxSettings: SandboxSettings | undefined;

  for (const settings of folderSettings) {
    sandboxSettings = mergeSandboxSettings(settings, sandboxSettings);
  }

  if (runtimeSettingsPathInput?.trim()) {
    const resolvedRuntimeSettingsPath = await resolveRuntimeSettingsPath(
      runtimeSettingsPathInput
    );
    if (options.persistRuntimeSettingsPathToEnvironment !== false) {
      setRuntimeSettingsPathOverride(resolvedRuntimeSettingsPath);
    }

    const runtimeSandboxSettings = await loadSandboxSettingsFile(
      resolvedRuntimeSettingsPath,
      { required: true }
    );
    sandboxSettings = mergeSandboxSettings(
      runtimeSandboxSettings,
      sandboxSettings
    );
  }

  // Org managed settings are the highest sandbox hierarchy level; after auth
  // the full resolver enforces them from this same disk cache. Folding the
  // cached org sandbox into the seal keeps the bootstrap policy hash equal
  // to the merged policy SandboxService validates, so an org-driven policy
  // cannot strand a sealed process behind a permanent "restart required"
  // mismatch: any staleness converges after one restart because the
  // identity-checked refresh rewrites the cache during the mismatched run.
  // The snapshot is trustworthy here because it sits on the sandbox
  // deny-write floor (see getTrustedConfigFactoryPaths). The cache leaf and
  // its schema load only when a snapshot exists, keeping the common no-org
  // bootstrap free of them.
  const factoryDir = path.join(factoryHome, getFactoryDirName());
  if (
    [
      ...ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
      ...LEGACY_ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
    ].some((segments) => fs.existsSync(path.join(factoryDir, ...segments)))
  ) {
    const { loadCachedOrgSandboxPolicy } =
      await import('@factory/runtime/settings/org-settings-disk-cache');
    sandboxSettings = mergeSandboxSettings(
      loadCachedOrgSandboxPolicy(factoryHome),
      sandboxSettings
    );
  }

  return sandboxSettings;
}

/**
 * SRT owns process-global policy and proxy resources, including per-command
 * mode. Embedded agents cannot initialize it independently of their siblings.
 * Unresolved org authority also requires the fail-closed subprocess path.
 */
export async function requiresSubprocessForSandbox(
  options: BootstrapSettingsOptions
): Promise<boolean> {
  const bootstrapSettings =
    await loadWholeProcessSandboxBootstrapSettings(options);
  if (bootstrapSettings?.enabled) {
    return true;
  }

  // Loaded here rather than at module scope: the pre-dispatch sandbox scan
  // imports this module on every command, and the settings manager graph
  // is only needed by this post-authentication check.
  const { getAgentSettingsManager } =
    await import('@/runtime/agent/AgentRuntimeSettings');
  const settingsManager = getAgentSettingsManager();
  await settingsManager.waitForOrgSettingsHydration();
  const resolvedSettings = await settingsManager.getResolvedSettings();
  if (!settingsManager.isOrgPolicyAuthoritative()) {
    return true;
  }
  const effectiveSandbox = resolvedSettings.general?.sandbox;
  return effectiveSandbox?.enabled === true;
}
