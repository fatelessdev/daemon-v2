import path from 'node:path';

import { z } from 'zod';

import { ComputerScmCredentialMode } from '@factory/common/api/v0/computers';
import {
  canMachineScheduleCrons,
  MachineType,
  parseMachineType,
  resolveMachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  EnvironmentVariable,
  createEnvLoader,
  createEnvironment,
  parseDeploymentEnv,
  parseFactoryEnv,
  parsePositiveIntEnv,
  resolveEnv,
  resolveHomeDir,
  resolveShell,
} from '@factory/environment';
import {
  setCmekResolver,
  setEnterpriseResolver,
  setLoggerConfig,
  setRegionResolver,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  AuthDeploymentSelectionStore,
  buildWorkosConfig,
  canonicalizePremOrigin,
  ExpectedPremDeploymentError,
  getCachedIsEnterprise,
  getCachedRegion,
  setWorkosConfig,
} from '@factory/runtime/auth';
import { parseExtraCaCertsValue } from '@factory/runtime/cli';
import {
  setFeatureFlagConfig,
  buildFeatureFlagConfig,
} from '@factory/runtime/feature-flags/config';
import { setFactorydCgroupRuntimeConfig } from '@factory/runtime/shell';
import { buildAwsConfig, setAwsConfig } from '@factory/utils/aws/config';

import {
  assertAirgapSupported,
  createRuntimeAuthConfig,
  isEnvFlagEnabled,
  resolveAirgapEnabled,
  resolveCliEnvironment,
} from '@/environmentResolution';
import { MCP_BLOCKING_LOAD_TIMEOUT_MS } from '@/mcp/constants';
import {
  getAgentEnvironmentVariable,
  getAgentRuntimeScope,
  setAgentEnvironmentVariables,
} from '@/runtime/agent/AgentRuntimeScope';
import { peekAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { launchRequiresOrgPolicy } from '@/utils/cliDotenv';
import { readLiteralPath, readTrimmedHomePath } from '@/utils/commanderParsers';

import type { AuthDeployment, RuntimeAuthConfig } from '@factory/runtime/auth';

const VALID_SCM_CREDENTIAL_MODES = new Set<string>(
  Object.values(ComputerScmCredentialMode)
);

function parseScmCredentialMode(
  value: string | undefined
): ComputerScmCredentialMode | undefined {
  if (value && VALID_SCM_CREDENTIAL_MODES.has(value)) {
    return value as ComputerScmCredentialMode;
  }
  return undefined;
}

function isTestRuntime(source: NodeJS.ProcessEnv): boolean {
  return source.NODE_ENV === 'test' || source.VITEST_WORKER_ID != null;
}

const cliSourceSchema = z
  .object({
    isCi: z.boolean(),
    isEvaluationTrial: z.boolean(),
    factoryEnv: z.string().optional(),
    deploymentEnv: z.string().optional(),
    apiBaseUrl: z.string(),
    apiBaseUrlEu: z.string(),
    appBaseUrl: z.string(),
    downloadsBucket: z.string(),
    downloadsPathPrefix: z.string(),
    featureFlagsSnapshotPath: z.string().optional(),
    featureFlagsOverrides: z.string().optional(),
    telemetryIngestBaseUrl: z.string().optional(),
    publicDownloadsBaseUrl: z.string().optional(),
    autoUpdateEnabled: z.boolean(),
    shell: z.string(),
    homeDir: z.string(),
    remoteMachineId: z.string().optional(),
    disableDynamicConfig: z.boolean(),
    disableIncrementalRendering: z.boolean(),
    disableInlineImages: z.boolean(),
    disableMouse: z.boolean(),
    tuiDebug: z.boolean(),
    e2eMockLlm: z.boolean(),
    e2ePromptCacheRefreshDelayMs: z.number().int().positive().optional(),
    preserveBackgroundProcesses: z.boolean(),
    machineType: z.nativeEnum(MachineType).optional(),
    scmCredentialMode: z.nativeEnum(ComputerScmCredentialMode).optional(),
    scmCredentialPremOrigin: z.string().optional(),
    expectedPremOrigin: z.string().optional(),
    runtimeAuth: z.object({
      workosBaseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      testingBypassTokenPassword: z.string().optional(),
      disableKeyring: z.boolean(),
      airgapEnabled: z.boolean(),
      attentionPublishingDisabled: z.boolean(),
      attentionTestHarness: z.boolean(),
    }),
    logRotationMaxBytesPerFragment: z.number().int().nonnegative().optional(),
    logRotationMaxDays: z.number().int().nonnegative().optional(),
    logRotationMaxTotalBytes: z.number().int().nonnegative().optional(),
  })
  .transform((source) => ({
    ...createEnvironment({
      env: parseFactoryEnv(source.factoryEnv),
      deploymentEnv: parseDeploymentEnv(source.deploymentEnv),
      apiBaseUrl: source.apiBaseUrl,
      appBaseUrl: source.appBaseUrl,
      downloadsBucket: source.downloadsBucket,
      downloadsPathPrefix: source.downloadsPathPrefix,
      featureFlagsSnapshotPath: source.featureFlagsSnapshotPath,
      featureFlagsOverrides: source.featureFlagsOverrides,
      telemetryIngestBaseUrl: source.telemetryIngestBaseUrl,
      publicDownloadsBaseUrl: source.publicDownloadsBaseUrl,
    }),
    apiBaseUrlEu: source.apiBaseUrlEu,
    extras: {
      isCi: source.isCi,
      isEvaluationTrial: source.isEvaluationTrial,
      autoUpdateEnabled: source.autoUpdateEnabled,
      shell: source.shell,
      homeDir: source.homeDir,
      remoteMachineId: source.remoteMachineId,
      disableDynamicConfig: source.disableDynamicConfig,
      disableIncrementalRendering: source.disableIncrementalRendering,
      disableInlineImages: source.disableInlineImages,
      disableMouse: source.disableMouse,
      tuiDebug: source.tuiDebug,
      e2eMockLlm: source.e2eMockLlm,
      e2ePromptCacheRefreshDelayMs: source.e2ePromptCacheRefreshDelayMs,
      preserveBackgroundProcesses: source.preserveBackgroundProcesses,
      machineType: source.machineType,
      scmCredentialMode: source.scmCredentialMode,
      scmCredentialPremOrigin: source.scmCredentialPremOrigin,
      expectedPremOrigin: source.expectedPremOrigin,
      runtimeAuthConfig: createRuntimeAuthConfig({
        apiBaseUrl: source.apiBaseUrl,
        apiBaseUrlEu: source.apiBaseUrlEu,
        runtimeAuth: source.runtimeAuth,
      }),
      logRotationMaxBytesPerFragment: source.logRotationMaxBytesPerFragment,
      logRotationMaxDays: source.logRotationMaxDays,
      logRotationMaxTotalBytes: source.logRotationMaxTotalBytes,
    },
  }));

type CliEnvironment = z.infer<typeof cliSourceSchema>;

function preprocessCliSource(source: NodeJS.ProcessEnv) {
  // Again after the process entry's check, for a flag a dotenv file or
  // managed provisioning supplied since.
  assertAirgapSupported(source);
  const resolved = resolveCliEnvironment({ source });
  return {
    ...resolved,
    shell: resolveShell(),
    homeDir: resolveHomeDir(),
    remoteMachineId: resolveEnv({
      name: EnvironmentVariable.REMOTE_MACHINE_ID,
    }),
    disableDynamicConfig:
      resolveEnv({
        name: EnvironmentVariable.FACTORY_DISABLE_DYNAMIC_CONFIG,
      }) === 'true',
    disableIncrementalRendering:
      resolveEnv({
        name: EnvironmentVariable.FACTORY_DISABLE_INCREMENTAL_RENDERING,
      }) === 'true',
    disableInlineImages:
      resolveEnv({
        name: EnvironmentVariable.FACTORY_DISABLE_INLINE_IMAGES,
      }) === 'true',
    disableMouse: isEnvFlagEnabled(
      resolveEnv({ name: EnvironmentVariable.FACTORY_DISABLE_MOUSE })
    ),
    e2eMockLlm: source.E2E_MOCK_LLM === 'true',
    e2ePromptCacheRefreshDelayMs:
      source.E2E_MOCK_LLM === 'true'
        ? parsePositiveIntEnv(source.FACTORY_E2E_PROMPT_CACHE_REFRESH_DELAY_MS)
        : undefined,
    preserveBackgroundProcesses:
      resolveEnv({
        name: EnvironmentVariable.FACTORY_PRESERVE_BACKGROUND_PROCESSES,
      }) === 'true',
    machineType: parseMachineType(
      resolveEnv({ name: EnvironmentVariable.FACTORY_MACHINE_TYPE })
    ),
    scmCredentialMode: parseScmCredentialMode(
      resolveEnv({ name: EnvironmentVariable.FACTORY_SCM_CREDENTIAL_MODE })
    ),
    scmCredentialPremOrigin:
      resolveEnv({
        name: EnvironmentVariable.FACTORY_SCM_CREDENTIAL_PREM_ORIGIN,
      }) || undefined,
    expectedPremOrigin:
      resolveEnv({
        name: EnvironmentVariable.FACTORY_EXPECTED_PREM_ORIGIN,
      }) || undefined,
    logRotationMaxBytesPerFragment: parsePositiveIntEnv(
      source[EnvironmentVariable.FACTORY_LOG_MAX_BYTES]
    ),
    logRotationMaxDays: parsePositiveIntEnv(
      source[EnvironmentVariable.FACTORY_LOG_MAX_DAYS]
    ),
    logRotationMaxTotalBytes: parsePositiveIntEnv(
      source[EnvironmentVariable.FACTORY_LOG_MAX_TOTAL_BYTES]
    ),
  };
}

const { getEnv: getLoadedEnv } = createEnvLoader({
  schema: cliSourceSchema,
  getSource: () => process.env,
  preprocess: preprocessCliSource,
});

let initialized = false;
let runtimeAuthConfig: Readonly<RuntimeAuthConfig> | undefined;

export function getEnv(): Readonly<CliEnvironment> {
  return getLoadedEnv();
}

/** The machine type `droid daemon` runs as in this environment. */
export function getDaemonMachineType(
  extras: Pick<
    CliEnvironment['extras'],
    'machineType' | 'remoteMachineId'
  > = getEnv().extras
): MachineType {
  return resolveMachineType(extras);
}

/**
 * Whether this daemon installs its own Git credentials once it is running,
 * instead of receiving them from the backend before it starts.
 */
export function daemonInstallsScmCredentials(
  extras: Pick<
    CliEnvironment['extras'],
    'machineType' | 'remoteMachineId' | 'scmCredentialMode'
  > = getEnv().extras
): boolean {
  return (
    getDaemonMachineType(extras) === MachineType.Computer &&
    extras.scmCredentialMode === ComputerScmCredentialMode.DaemonManaged
  );
}

/**
 * Whether sessions here may schedule loops (`/loop` and the loop commands).
 * Loop crons fire from this machine's daemon; a Computer's wake alarm resumes
 * it for each run, but a workspace sandbox (`MachineType.Ephemeral`) has no
 * Computer record, so nothing wakes it once it pauses.
 */
export function canScheduleLoops(
  extras: Parameters<typeof getDaemonMachineType>[0] = getEnv().extras
): boolean {
  return canMachineScheduleCrons(getDaemonMachineType(extras));
}

/**
 * A missing selection reads as Factory, so a computer provisioned for a
 * customer Prem would otherwise send its API key to Factory if the file is
 * lost or replaced.
 */
function assertExpectedPremDeployment(
  deployment: AuthDeployment,
  expectedPremOrigin: string | undefined
): void {
  if (expectedPremOrigin === undefined) return;
  if (
    deployment.kind === 'customer-prem' &&
    deployment.origin === canonicalizePremOrigin(expectedPremOrigin)
  ) {
    return;
  }
  throw new ExpectedPremDeploymentError(expectedPremOrigin, deployment);
}

/** Resolve deployment once per process; preference changes take effect after restart. */
export function getRuntimeAuthConfig(): Readonly<RuntimeAuthConfig> {
  if (runtimeAuthConfig) return runtimeAuthConfig;

  const { extras } = getEnv();
  const defaults = extras.runtimeAuthConfig;
  const { deployment } = new AuthDeploymentSelectionStore().load();
  assertExpectedPremDeployment(deployment, extras.expectedPremOrigin);
  runtimeAuthConfig = Object.freeze(
    deployment.kind === 'customer-prem'
      ? {
          deployment: Object.freeze(deployment),
          apiBaseUrl: deployment.origin,
          apiKey: defaults.apiKey,
          disableKeyring: defaults.disableKeyring,
          airgapEnabled: defaults.airgapEnabled,
          attentionPublishingDisabled: defaults.attentionPublishingDisabled,
          attentionTestHarness: defaults.attentionTestHarness,
        }
      : defaults
  );
  return runtimeAuthConfig;
}

/** Logging/registration gate that must not trigger lazy environment loading. */
export function isCustomerPremSelected(): boolean {
  return runtimeAuthConfig?.deployment?.kind === 'customer-prem';
}

/**
 * Whether Airgap Mode is on. Airgap-aware call sites check this before
 * building a Factory-bound request instead of letting the airgap fetch gate
 * reject it. Fails closed: if the env schema parse throws, the answer comes
 * from the raw resolver (baked --airgap define, then the env var where the
 * build honors it), so a malformed environment can never un-airgap the
 * process, and an airgap request the load refused never throws here.
 */
export function isAirgapEnabled(): boolean {
  try {
    return getRuntimeAuthConfig().airgapEnabled === true;
  } catch {
    return resolveAirgapEnabled(process.env);
  }
}

// ---------------------------------------------------------------------------
// Loader-independent projections
//
// Typed owners for single ambient variables that must work outside the schema
// loader's lifecycle: on bootstrap paths that run before
// initializeEnvironment(), or on fatal-error paths after a failed parse. No
// other module reads process.env for these.
// ---------------------------------------------------------------------------

/**
 * CLI version stamped at build time — the bundlers rewrite this exact
 * `process.env.CLI_VERSION` expression with a constant; dev runs inherit the
 * variable from the dev scripts. Undefined only in unstamped environments
 * (unit tests, direct source runs).
 */
export function getCliVersion(): string | undefined {
  return process.env.CLI_VERSION;
}

export function getDaemonCgroupIsolationOverride(): string | undefined {
  return process.env.FACTORY_DAEMON_CGROUP_ISOLATION;
}

export function getDaemonCgroupReserveOverride(): string | undefined {
  return process.env.FACTORY_DAEMON_CGROUP_RESERVE_BYTES;
}

/**
 * Whether fatal-error paths should print stack traces (DEBUG=1). Consumed by
 * entrypoint catch blocks that must still work when the environment parse
 * itself was the failure.
 */
export function isDebugStackOutputEnabled(): boolean {
  return process.env[EnvironmentVariable.DEBUG] === '1';
}

/**
 * Deployment override pinning the auto-update blocking decision: `true`
 * forces a blocking install (whether the process then restarts is the
 * entrypoint's call), `false` skips the boot-path check, `undefined` leaves
 * the decision to the update classifier.
 */
export function resolveForcedBlockingUpdateOverride(): boolean | undefined {
  const value = process.env[EnvironmentVariable.DROID_FORCE_BLOCKING_UPDATE];
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

/**
 * Operator opt-in to message content on agent-trace spans
 * (OTEL_LOG_MESSAGE_CONTENT). Read on every span-content write, so it stays
 * loader-independent rather than riding the cached schema parse.
 */
export function isOtelMessageContentOptedIn(): boolean {
  return isEnvFlagEnabled(
    process.env[EnvironmentVariable.OTEL_LOG_MESSAGE_CONTENT]
  );
}

/**
 * On-disk destination override for the CLI telemetry log (FACTORY_LOG_FILE).
 * Read at telemetry-sink construction, which precedes the env parse.
 */
export function getLogFileOverride(): string | undefined {
  return process.env[EnvironmentVariable.FACTORY_LOG_FILE];
}

/**
 * How long a blockOnStartupLoad session may hold a turn, or exec startup, for the
 * tool catalog (FACTORY_MCP_BLOCKING_LOAD_TIMEOUT_MS, else the default bound).
 */
export function getMcpBlockingLoadTimeoutMs(): number {
  const raw = getAgentEnvironmentVariable(
    'FACTORY_MCP_BLOCKING_LOAD_TIMEOUT_MS'
  );
  const parsed = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : MCP_BLOCKING_LOAD_TIMEOUT_MS;
}

/** True when this process runs under a unit-test runner. */
export function isTestRuntimeProcess(): boolean {
  return isTestRuntime(process.env);
}

/**
 * The isolated home root set by test/e2e harnesses (FACTORY_HOME_OVERRIDE),
 * when present. Path resolution belongs to `@factory/runtime/cli` home
 * helpers; this only answers whether a harness isolated the home.
 */
export function getFactoryHomeOverride(): string | undefined {
  return process.env[EnvironmentVariable.FACTORY_HOME_OVERRIDE] || undefined;
}

function parseAccountId(value: string | undefined): number | undefined {
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
}

/**
 * The account `sudo` runs this process for, from SUDO_UID and SUDO_GID.
 * Undefined outside sudo, and under sudo from root itself, where there is no
 * other account. Read from the environment on each call; the ownership
 * handback calls it once, when it registers, before the environment parse.
 */
export function getSudoUser(): { uid: number; gid: number } | undefined {
  const uid = parseAccountId(process.env[EnvironmentVariable.SUDO_UID]);
  const gid = parseAccountId(process.env[EnvironmentVariable.SUDO_GID]);
  if (uid === undefined || uid === 0 || gid === undefined) return undefined;
  return { uid, gid };
}

// ---------------------------------------------------------------------------
// Process-contract variables (parent CLI ↔ child process)
//
// The ambient variable is the contract: this process's later loads and every
// spawned child observe it. Reads and writes both live here so no other
// module touches process.env for them.
// ---------------------------------------------------------------------------

/**
 * The launch paths the `value` of the contract variable `name` names, as
 * its reader reads them; none when it names no file. The runtime settings
 * overlay is read like `--settings` (`getRuntimeSettingsPathFromEnv`). The
 * extra-CA variables hold either inline PEM, which names no file, or a
 * `path.delimiter` list of files with empty entries dropped. Every other
 * variable names one file read literally.
 */
function readLaunchPaths(name: string, value: string): string[] {
  if (
    name === EnvironmentVariable.FACTORY_EXTRA_CA_CERTS ||
    name === EnvironmentVariable.NODE_EXTRA_CA_CERTS
  ) {
    const extra = parseExtraCaCertsValue(value);
    return 'paths' in extra ? extra.paths : [];
  }
  const read =
    name === EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_PATH
      ? readTrimmedHomePath
      : readLiteralPath;
  const launchPath = read(value);
  return launchPath === undefined ? [] : [launchPath];
}

/**
 * Path-valued contract variables a parent types against the directory it
 * launches this process from: the Factory home, the runtime settings
 * overlay, the telemetry log file, the profiler output directory, the
 * feature-flags snapshot, the local org policy file, and the extra CA
 * certificate files.
 */
const LAUNCH_RELATIVE_PATH_VARIABLES = [
  EnvironmentVariable.FACTORY_HOME_OVERRIDE,
  EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_PATH,
  EnvironmentVariable.FACTORY_LOG_FILE,
  EnvironmentVariable.FACTORY_PROFILE_DIR,
  EnvironmentVariable.FACTORY_FEATURE_FLAGS_SNAPSHOT_PATH,
  EnvironmentVariable.FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH,
  EnvironmentVariable.FACTORY_EXTRA_CA_CERTS,
  EnvironmentVariable.NODE_EXTRA_CA_CERTS,
] as const;

/**
 * `entry` of the contract variable `name`, as the launch directory reads
 * it. The settings load opens the local org policy file by its path as
 * typed, so a path with no root gets the directory in front and nothing
 * else changes: a `..` after a symlink still leaves the directory the link
 * points into. A path whose parsed root is not empty stays as typed, which
 * on Windows leaves `C:policy.json` relative to that drive's current
 * directory and `\policy.json` relative to the current drive. Every other
 * variable's path is resolved, which also normalizes it.
 */
function anchorLaunchPath(name: string, entry: string): string {
  if (name !== EnvironmentVariable.FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH) {
    return path.resolve(entry);
  }
  if (path.parse(entry).root !== '') return entry;
  const launchDir = getOwnedProcessHost().cwd();
  return `${launchDir}${launchDir.endsWith(path.sep) ? '' : path.sep}${entry}`;
}

/**
 * Makes every launch-relative path variable absolute at the launch
 * directory, in place, each as its reader reads it. The process entrypoint
 * calls it before the first configuration read, which caches the home
 * directory, and before dispatch enters `--cwd`, so that parse, the reads
 * below and every child see the files the parent meant, not the ones at the
 * same relative path under the run's directory.
 */
export function anchorLaunchRelativeEnvPaths(): void {
  for (const name of LAUNCH_RELATIVE_PATH_VARIABLES) {
    const paths = readLaunchPaths(name, process.env[name] ?? '');
    if (paths.length === 0) continue;
    // A list is written back with the separator its reader splits on; a
    // single path joins to itself. An absolute path that contains that
    // separator would read back as two files, so such an entry stays as
    // typed.
    const anchored = paths.map((entry) => {
      const resolved = anchorLaunchPath(name, entry);
      return readLaunchPaths(name, resolved).length === 1 ? resolved : entry;
    });
    getOwnedProcessHost().setEnv(name, anchored.join(path.delimiter));
  }
}

/**
 * Runtime settings overlay path (FACTORY_RUNTIME_SETTINGS_PATH) inherited
 * from a parent CLI or seeded by an entrypoint's `--settings` resolution.
 */
export function getRuntimeSettingsPathFromEnv(): string | null {
  const value =
    process.env[EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_PATH]?.trim();
  return value || null;
}

/**
 * Seed the resolved runtime settings overlay path, or clear it with
 * `undefined` when resolution failed so children never inherit a path this
 * process refused to load.
 */
export function setRuntimeSettingsPathOverride(
  settingsPath: string | undefined
): void {
  if (settingsPath === undefined) {
    getOwnedProcessHost().setEnv(
      EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_PATH,
      undefined
    );
    return;
  }
  getOwnedProcessHost().setEnv(
    EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_PATH,
    settingsPath
  );
}

/**
 * Whether the daemon launched this worker for a session that requires its
 * organization's policy confirmed and applied before any of its work starts.
 * An embedded worker's scope holds the launch's option; a subprocess worker
 * took it from its launch environment as the process started.
 */
export function requiresOrgPolicy(): boolean {
  return getAgentRuntimeScope()?.requireOrgPolicy ?? launchRequiresOrgPolicy();
}

/**
 * Whether a daemon spawned or embedded this worker. Only a daemon marks the
 * workers it starts; anything else invoked exec itself, including SDK
 * releases that predate the marker and name only FACTORY_UPSTREAM_CLIENT_TYPE.
 */
export function isDaemonWorker(): boolean {
  return (
    getAgentEnvironmentVariable(
      EnvironmentVariable.FACTORY_EXEC_ORIGINAL_INVOCATION
    ) === '0'
  );
}

let directlyInvokedExec = false;

/**
 * Marks this process as a `droid exec` its caller invoked directly. The exec
 * entry sets it once, for every run but one that serves an editor over ACP.
 */
export function markDirectlyInvokedExec(): void {
  directlyInvokedExec = true;
}

/**
 * Whether this process is a `droid exec` its caller invoked directly, so each
 * session it starts asks once more for org policy a failed startup request
 * left degraded. A daemon worker reads false, one embedded in a marked
 * process included: its scope carries the daemon's mark.
 */
export function isDirectlyInvokedExec(): boolean {
  return directlyInvokedExec && !isDaemonWorker();
}

/** Append-system-prompt text inherited from a parent CLI. */
export function getInheritedAppendSystemPrompt(): string | undefined {
  return getAgentEnvironmentVariable(
    EnvironmentVariable.FACTORY_APPEND_SYSTEM_PROMPT
  );
}

/**
 * Seed the append-system-prompt contract so spawned child CLIs (subagents,
 * workers) inherit the same appended prompt.
 */
export function setAppendSystemPromptForChildren(text: string): void {
  const reason = setAgentEnvironmentVariables(
    new Map([[EnvironmentVariable.FACTORY_APPEND_SYSTEM_PROMPT, text]])
  ).get(EnvironmentVariable.FACTORY_APPEND_SYSTEM_PROMPT);
  if (reason) {
    throw new MetaError(
      'Cannot pass the appended system prompt to child processes',
      { reason, length: text.length }
    );
  }
}

/**
 * Settings-write policy. Two orthogonal axes decide whether
 * ~/.factory/settings.json may be written:
 *
 * - External prohibition: FACTORY_DISABLE_SETTINGS_PERSISTENCE inherited from
 *   outside this process (user shell, or a parent CLI spawning this one with
 *   the flag). Captured once, before any self-imposed suppression can mask
 *   it, and applies to every write including explicit user-intent writes.
 * - Automatic-write suppression: this process suppresses system-initiated
 *   writes (`droid exec` entrypoint for its lifetime, renderlessExecRunner
 *   per run) so run configuration never mutates the user's settings. The env
 *   var is still set while suppression is active so spawned CLIs inherit the
 *   contract, but this process never re-reads it after capture.
 *
 * Both reads are ignored in test runtimes so unit tests can persist.
 */
let inheritedSettingsWritesProhibited: boolean | null = null;
let automaticSettingsWritesSuppressionDepth = 0;

function inheritedSettingsWritesProhibition(): boolean {
  inheritedSettingsWritesProhibited ??= isEnvFlagEnabled(
    process.env.FACTORY_DISABLE_SETTINGS_PERSISTENCE
  );
  return inheritedSettingsWritesProhibited;
}

/**
 * Prohibition on ALL persistent settings writes, imposed from outside the
 * process. Explicit user-intent writes (e.g. persisting an Allow-always
 * sandbox grant mid-turn — including TUI paired-mode turns, where grants
 * must persist) honor only this axis, never the transient automatic-write
 * suppression.
 */
export function areSettingsWritesProhibited(): boolean {
  return inheritedSettingsWritesProhibition() && !isTestRuntime(process.env);
}

/**
 * Whether system-initiated settings writes are currently disabled: inherited
 * prohibition or active suppression. Every automatic user-settings write
 * path must honor it.
 */
export function areAutomaticSettingsWritesDisabled(): boolean {
  return (
    (inheritedSettingsWritesProhibition() ||
      automaticSettingsWritesSuppressionDepth > 0) &&
    !isTestRuntime(process.env)
  );
}

/**
 * Suppress automatic settings writes, returning an idempotent restore
 * function. The inherited prohibition is captured here, before the env var
 * is overwritten, so callers have no ordering requirement among themselves.
 * Suppressions nest: automatic writes stay disabled until every caller has
 * restored (the `droid exec` entrypoint never restores its own).
 */
export function suppressAutomaticSettingsWrites(): () => void {
  // Force the capture before the write below masks the external truth.
  inheritedSettingsWritesProhibition();
  const previousEnvValue = process.env.FACTORY_DISABLE_SETTINGS_PERSISTENCE;
  getOwnedProcessHost().setEnv('FACTORY_DISABLE_SETTINGS_PERSISTENCE', 'true');
  automaticSettingsWritesSuppressionDepth += 1;
  let restored = false;
  return () => {
    if (restored) {
      return;
    }
    restored = true;
    automaticSettingsWritesSuppressionDepth -= 1;
    if (previousEnvValue === undefined) {
      getOwnedProcessHost().setEnv(
        'FACTORY_DISABLE_SETTINGS_PERSISTENCE',
        undefined
      );
    } else {
      getOwnedProcessHost().setEnv(
        'FACTORY_DISABLE_SETTINGS_PERSISTENCE',
        previousEnvValue
      );
    }
  };
}

/**
 * The environment values the telemetry client reads. Seeded by
 * `initializeEnvironment` (tests seed it directly) and read through a plain
 * snapshot rather than `getEnv()` because `cliTelemetryClient` is a low-level
 * module that must never trigger a lazy environment load from a logging path.
 */
interface CliTelemetryEnvironmentSnapshot {
  isCi?: boolean;
  isEvaluationTrial?: boolean;
  deploymentEnv: string;
  airgapEnabled: boolean;
  logRotationMaxBytesPerFragment?: number;
  logRotationMaxDays?: number;
  logRotationMaxTotalBytes?: number;
}

let cliTelemetryEnvironmentSnapshot:
  | CliTelemetryEnvironmentSnapshot
  | undefined;

export function setCliTelemetryEnvironmentSnapshot(
  snapshot: CliTelemetryEnvironmentSnapshot
): void {
  cliTelemetryEnvironmentSnapshot = snapshot;
}

export function getCliTelemetryEnvironmentSnapshot(): CliTelemetryEnvironmentSnapshot {
  if (!cliTelemetryEnvironmentSnapshot) {
    throw new MetaError(
      'CLI telemetry environment is unavailable before environment initialization'
    );
  }
  return cliTelemetryEnvironmentSnapshot;
}

/**
 * Initialize CLI environment values.
 * Must be called once at application startup before the first environment read.
 */
export function initializeEnvironment(): void {
  if (!isTestRuntime(process.env) && initialized) {
    return;
  }
  // A pinned computer stops here, before any request or credential read.
  if (getEnv().extras.expectedPremOrigin !== undefined) {
    getRuntimeAuthConfig();
  }

  initialized = true;
  setFactorydCgroupRuntimeConfig({
    status: process.env.FACTORY_DAEMON_CGROUP_STATUS,
    reason: process.env.FACTORY_DAEMON_CGROUP_REASON,
  });
  const env = getEnv();
  setCliTelemetryEnvironmentSnapshot({
    isCi: env.extras.isCi,
    isEvaluationTrial: env.extras.isEvaluationTrial,
    deploymentEnv: env.deploymentEnv,
    airgapEnabled: env.extras.runtimeAuthConfig.airgapEnabled === true,
    logRotationMaxBytesPerFragment: env.extras.logRotationMaxBytesPerFragment,
    logRotationMaxDays: env.extras.logRotationMaxDays,
    logRotationMaxTotalBytes: env.extras.logRotationMaxTotalBytes,
  });

  setLoggerConfig({
    deploymentEnv: env.deploymentEnv,
    backendApiHost: env.apiBaseUrl,
    githubSha: process.env.GITHUB_SHA,
  });
  // CLI/daemon serves one org for its lifetime, so pin once instead of
  // wrapping every async boundary; gates EU-only, enterprise-only, and
  // CMEK-only content redaction. CMEK stays unknown (no redaction) until a
  // settings manager has loaded it; the resolver peeks, running inside logs.
  setRegionResolver(() => getCachedRegion());
  setEnterpriseResolver(() => getCachedIsEnterprise());
  setCmekResolver(() => peekAgentSettingsManager()?.isOrgCmekEnabled());
  setWorkosConfig(buildWorkosConfig({ factoryEnv: env.env }));
  setAwsConfig(
    buildAwsConfig({
      accessKey: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      droidExecuteQueueUrl: process.env.AWS_DROID_EXECUTE_QUEUE_URL,
      orgEventsQueueUrl: process.env.AWS_ORG_EVENTS_QUEUE_URL,
      isDev: !env.isProductionTier,
    })
  );
  setFeatureFlagConfig(
    buildFeatureFlagConfig({
      featureFlagsSnapshotPath: env.featureFlagsSnapshotPath,
      featureFlagsOverrides: env.featureFlagsOverrides,
    })
  );
}
