// IMPORTANT: THIS IS A LOW LEVEL CLASS. DO NOT CALL METRICS OR LOG HERE OR IT WILL RECURSIVELY CALL ITSELF FOREVER

import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

import {
  ClientType,
  DroidMode,
  DroidSubMode,
  FactoryTelemetryConsent,
} from '@factory/common/shared';
import {
  setLogToConsole,
  getSentryAdapter,
  getRequestStore,
  isSentryEnabled,
  type LogMetadata,
  type LogOptions,
  type TelemetryEvent,
} from '@factory/logging';
import { LogLevel } from '@factory/logging/enums';
import { MetaError } from '@factory/logging/errors';
import {
  getTelemetryIngestUrl,
  NodeTelemetryClient,
} from '@factory/logging/node';
import { SpanAttribute } from '@factory/logging/tracing';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';

import {
  getCliTelemetryEnvironmentSnapshot,
  isCustomerPremSelected,
  getCliVersion,
  getFactoryHomeOverride,
  getLogFileOverride,
  isTestRuntimeProcess,
} from '@/environment';
import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getFactoryTelemetryConsent } from '@/telemetry/consent';
import { ClientMode } from '@/utils/enums';
import {
  classifyStartupProcess,
  getStartupRunId,
  isStartupMetricName,
} from '@/utils/startupProcess';
import { getTerminalInfo, getTerminalSession } from '@/utils/terminalInfo';
import type { StartupProcessContext } from '@/utils/types';

import type { ToolOutputDisplay, TuiDisplay } from '@factory/common/cli';
import type { MissionV2SessionTagMetadata } from '@factory/common/session';

type MissionV2TelemetryIdentity = Pick<
  MissionV2SessionTagMetadata,
  'kind' | 'missionId'
>;

interface CliTelemetryClientConfig {
  deploymentEnv: string;
  logFilePath: string;
}

// Pluggable accessor for the current Factory tier. Wired from the CLI
// entry point (apps/cli/src/index.ts) so this module does not statically
// import `@factory/runtime/settings` — that would pull `chokidar` and
// path-scurry into every transitive consumer's module graph and break
// Vitest ESM mocks of `fs/promises` in tests that don't expect those
// transitive deps.
let factoryTierProvider: (() => string | null) | null = null;

export function setFactoryTierProvider(
  provider: (() => string | null) | null
): void {
  factoryTierProvider = provider;
}

// Pluggable accessor for the active mission id. Wired from the CLI entry
// points so this module does not statically import SessionService. Returns
// null outside mission-role (orchestrator/worker) sessions; in that case we
// OMIT the `missionId` tag entirely.
let missionIdProvider: (() => string | null) | null = null;

export function setMissionIdProvider(
  provider: (() => string | null) | null
): void {
  missionIdProvider = provider;
}

/** Mission v1 id of the session in the current runtime scope. */
export function getAmbientMissionId(): string | undefined {
  const scope = getAgentRuntimeScope();
  const provider = scope
    ? scope.telemetryContext.missionIdProvider
    : missionIdProvider;
  try {
    return provider?.() ?? undefined;
  } catch {
    return undefined;
  }
}

// Pluggable accessor for the Missions 2.0 identity of the current session,
// wired like missionIdProvider. Returns undefined outside a Missions 2.0
// session; the missionV2 tags are then omitted.
let missionV2IdentityProvider:
  | (() => MissionV2TelemetryIdentity | undefined)
  | null = null;

export function setMissionV2IdentityProvider(
  provider: (() => MissionV2TelemetryIdentity | undefined) | null
): void {
  missionV2IdentityProvider = provider;
}

/**
 * The Missions 2.0 identity of the session the current async context belongs
 * to: an in-process agent's own provider, otherwise the host's. Runs on every
 * telemetry event and span start, so it never throws.
 */
export function getAmbientMissionV2Identity():
  | MissionV2TelemetryIdentity
  | undefined {
  const runtimeScope = getAgentRuntimeScope();
  const provider = runtimeScope
    ? runtimeScope.telemetryContext.missionV2IdentityProvider
    : missionV2IdentityProvider;
  try {
    return provider?.();
  } catch {
    // Session service not available yet; this class must never log.
    return undefined;
  }
}

// Pluggable accessor for the local host identity resolved at startup. Wired
// from the CLI entry points so this module does not statically import the
// host-identity runtime. Returns the stable per-install `hostId` and, when
// the host is org-registered as a BYOM computer, its `computerId`. Values are
// omitted from tags entirely when unavailable (never emit placeholder ids).
type HostIdentityTags = { hostId?: string | null; computerId?: string | null };

let hostIdentityProvider: (() => HostIdentityTags | null) | null = null;

export function setHostIdentityProvider(
  provider: (() => HostIdentityTags | null) | null
): void {
  hostIdentityProvider = provider;
}

// The TUI's chat display and tool output display, on every event so crashes
// and errors split by them. Unset outside the TUI, and the display also where
// the fullscreen gate is off.
let tuiDisplay: TuiDisplay | undefined;
let toolOutputDisplay: ToolOutputDisplay | undefined;

export function setTuiDisplayTag(display: TuiDisplay): void {
  tuiDisplay = display;
  if (isSentryEnabled()) getSentryAdapter()?.setTag('tuiDisplay', display);
}

export function setToolOutputDisplayTag(mode: ToolOutputDisplay): void {
  toolOutputDisplay = mode;
  if (isSentryEnabled()) {
    getSentryAdapter()?.setTag('toolOutputDisplay', mode);
  }
}

// Tags copied onto aggregated product metric datapoints, which otherwise
// carry only each emission's own labels. Restricted to bounded enums so they
// add at most a small constant factor to per-process series cardinality; join
// keys (sessionId, modelId, ...) stay on the per-event leg. missionV2Id is the
// exception: analytics attributes model calls to workstreams with it, and it
// only splits series by the workstreams one process serves per interval.
const PRODUCT_METRIC_CONTEXT_TAG_KEYS = [
  'clientMode',
  'droidMode',
  'inScreen',
  'inTmux',
  'isByok',
  'isDroidExec',
  'isSsh',
  'isWsl',
  'missionV2Id',
  'missionV2Role',
  'outerTerminal',
  'platform',
  'terminal',
  'toolOutputDisplay',
  'tuiDisplay',
] as const;

const DAEMON_TERMINAL_TAG = 'factory-daemon-terminal';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// ONLY USE console.log() to log messages in this class
export class CliTelemetryClient extends NodeTelemetryClient {
  // Module-level singleton instance (shadows base class instance)
  // eslint-disable-next-line no-use-before-define
  protected static override instance: CliTelemetryClient | null = null;

  // Current sessionId provided by SessionService
  private currentSessionId: string | null = null;

  private currentLogGroupId: string | null = null;

  private clientMode: ClientMode | undefined = undefined;

  private droidMode: DroidMode | null = null;

  private droidSubMode: DroidSubMode | string | null = null;

  private requestId: string | null = null;

  // Current modelId for the active agent session (shared across all instances)
  private currentModelId: string | null = null;

  private currentCompactionReason: string | null = null;

  private currentMachineId: string | null = null;

  private currentMachineType: string | null = null;

  // Persistent random ID for correlating startup logs emitted before org/session tags exist.
  private readonly droidInstallationId: string;

  private readonly startupProcessContext: StartupProcessContext;

  private readonly deploymentEnv: string;

  constructor(config: CliTelemetryClientConfig) {
    const logFilePath = config.logFilePath;
    const environment = getCliTelemetryEnvironmentSnapshot();

    super({
      isCi: environment.isCi,
      isEvaluationTrial: environment.isEvaluationTrial,
      clientPlatform: 'cli',
      clientPath: 'cli',
      maxEventsPerFlush: 1000,
      logFilePath,
      logRotationMaxBytesPerFragment:
        environment.logRotationMaxBytesPerFragment,
      logRotationMaxDays: environment.logRotationMaxDays,
      logRotationMaxTotalBytes: environment.logRotationMaxTotalBytes,
      logRotationOnError: (error) => {
        void CliTelemetryClient.instance?.addMetric_INTERNAL_USE_ONLY(
          'cli.log_rotation.error',
          1,
          { operation: error.syscall, errorCode: error.code }
        );
      },
      isWebTelemetryDisabled: () =>
        environment.airgapEnabled ||
        isCustomerPremSelected() ||
        getFactoryTelemetryConsent() === FactoryTelemetryConsent.Denied,
      isWebTelemetryDeferred: () =>
        getFactoryTelemetryConsent() === FactoryTelemetryConsent.Unknown,
      getWebIngestUrl: getTelemetryIngestUrl,
    });

    this.deploymentEnv = config.deploymentEnv;
    this.droidInstallationId = CliTelemetryClient.resolveDroidInstallationId();
    this.startupProcessContext = classifyStartupProcess();
  }

  public override addLog_INTERNAL_USE_ONLY(
    level: LogLevel,
    message: string,
    metadata: LogMetadata = {},
    options: LogOptions = {}
  ): Promise<void> {
    const correlatedMetadata =
      typeof metadata.metric === 'string' &&
      isStartupMetricName(metadata.metric)
        ? { ...metadata, startupRunId: getStartupRunId() }
        : metadata;
    return super.addLog_INTERNAL_USE_ONLY(
      level,
      message,
      correlatedMetadata,
      options
    );
  }

  /**
   * Get CLI-specific tags
   * Overrides NodeTelemetryClient.getAdditionalTags()
   */
  protected getAdditionalTags(): Record<string, string> {
    const tags: Record<string, string> = {};

    // Client type & platform & version tags
    tags.clientType = ClientType.CLI;
    tags.platform = process.platform;
    tags.environment = this.deploymentEnv;
    const version = getCliVersion();
    if (version) tags.version = version;

    const osName = this.getOsName();
    if (osName) tags.os = osName;

    // A daemon pane passes on whichever terminal the daemon's own shell ran
    // in, so its emulator tags would name the wrong terminal.
    const termInfo = this.startupProcessContext.isDaemonTerminal
      ? { name: DAEMON_TERMINAL_TAG, version: undefined }
      : getTerminalInfo();
    if (termInfo.name) tags.terminal = termInfo.name;
    if (termInfo.version) tags.terminalVersion = termInfo.version;
    if (!this.startupProcessContext.isDaemonTerminal) {
      const session = getTerminalSession();
      tags.inTmux = String(session.inTmux);
      tags.inScreen = String(session.inScreen);
      tags.isSsh = String(session.isSsh);
      tags.isWsl = String(session.isWsl);
      if (session.outerTerminal) tags.outerTerminal = session.outerTerminal;
    }
    if (tuiDisplay) tags.tuiDisplay = tuiDisplay;
    if (toolOutputDisplay) tags.toolOutputDisplay = toolOutputDisplay;

    // The client mode is the process's front end, so agents hosted in it
    // report it too.
    if (this.clientMode) tags.clientMode = this.clientMode;
    const runtimeScope = getAgentRuntimeScope();
    const scopedTelemetry = runtimeScope?.telemetryContext;
    try {
      const scopedRuntime = runtimeScope ? getDroidRuntimeService() : undefined;
      const droidMode = runtimeScope
        ? scopedRuntime?.getDroidMode()
        : this.droidMode;
      const droidSubMode = runtimeScope
        ? scopedRuntime?.getDroidSubMode()
        : this.droidSubMode;
      if (droidMode) tags.droidMode = droidMode;
      if (droidSubMode) tags.droidSubMode = droidSubMode;
    } catch {
      // Detached telemetry can outlive its agent. Omit unavailable mode tags,
      // never fall back to host attribution or recursively log the failure.
    }

    // Session and context tags
    const sessionId = runtimeScope
      ? runtimeScope.sessionId
      : this.currentSessionId;
    if (sessionId) tags.sessionId = sessionId;
    const logGroupId = runtimeScope
      ? scopedTelemetry?.logGroupId
      : this.currentLogGroupId;
    const requestId = runtimeScope
      ? scopedTelemetry?.requestId
      : this.requestId;
    if (logGroupId) tags.logGroupId = logGroupId;
    if (requestId) tags.requestId = requestId;
    if (this.startupProcessContext.subcommand) {
      tags.subcommand = this.startupProcessContext.subcommand;
    }
    tags.isDroidExec = String(this.startupProcessContext.isDroidExec);
    if (this.startupProcessContext.inputFormat) {
      tags.inputFormat = this.startupProcessContext.inputFormat;
    }
    if (this.startupProcessContext.outputFormat) {
      tags.outputFormat = this.startupProcessContext.outputFormat;
    }
    if (this.startupProcessContext.droidExecRunType) {
      tags.droidExecRunType = this.startupProcessContext.droidExecRunType;
    }
    tags.isStreamJsonRpcWorker = String(
      this.startupProcessContext.isStreamJsonRpcWorker
    );
    tags.callingSessionIdPresent = String(
      this.startupProcessContext.callingSessionIdPresent
    );
    tags.isInteractiveTty = String(this.startupProcessContext.isInteractiveTty);

    // Model and compaction context tags (static, shared across instances)
    const modelId = runtimeScope
      ? scopedTelemetry?.modelId
      : this.currentModelId;
    if (modelId) {
      tags.modelId = modelId;
      tags.isByok = modelId.startsWith('custom:') ? 'true' : 'false';
    }

    // Machine context tags
    const machineId = runtimeScope
      ? scopedTelemetry?.machineId
      : this.currentMachineId;
    const machineType = runtimeScope
      ? scopedTelemetry?.machineType
      : this.currentMachineType;
    if (machineId) tags.machineId = machineId;
    if (machineType) tags.machineType = machineType;
    if (this.droidInstallationId) {
      tags.droidInstallationId = this.droidInstallationId;
    }
    const compactionReason = runtimeScope
      ? scopedTelemetry?.compactionReason
      : this.currentCompactionReason;
    if (compactionReason) {
      tags.compactionReason = compactionReason;
    }

    // Ambient `factoryTier` tag sourced via the pluggable provider. Returns
    // null until the entry point has wired it up and managed-settings have
    // been fetched; in that case we OMIT the key entirely (per validation
    // contract — never emit placeholder strings like 'null'/'undefined'/
    // 'unknown' which would bloat tag cardinality). Wrapped in try/catch
    // because the provider may throw if SettingsManager is not initialized
    // yet (we must not throw out of getAdditionalTags since it runs on every
    // telemetry event).
    if (factoryTierProvider) {
      try {
        const tier = factoryTierProvider();
        if (tier) {
          tags.factoryTier = tier;
        }
      } catch {
        // Settings not available yet — omit factoryTier rather than risking
        // recursive logging (this class must never call logging utilities).
      }
    }

    // Ambient `missionId` tag sourced via the pluggable provider so every
    // telemetry event emitted inside a mission-role session carries it,
    // rather than relying on each call site to pass it explicitly. Returns
    // null outside mission sessions; in that case we OMIT the key entirely.
    // Wrapped in try/catch for the same reasons as factoryTier above.
    const missionId = getAmbientMissionId();
    if (missionId) tags.missionId = missionId;

    // Missions 2.0 tags: the orchestrator's session id joins every session of
    // one mission, and the role splits orchestrator from agent work.
    const missionV2 = getAmbientMissionV2Identity();
    if (missionV2) {
      tags.missionV2Id = missionV2.missionId;
      tags.missionV2Role = missionV2.kind;
    }

    // Ambient host identity tags sourced via the pluggable provider so every
    // CLI log/metric is attributable to the host (and org-registered computer)
    // it ran on. `computerId` is present only for registered BYOM hosts; both
    // keys are OMITTED when unavailable rather than emitting placeholder ids.
    // Wrapped in try/catch for the same reasons as factoryTier/missionId above.
    if (hostIdentityProvider) {
      try {
        const identity = hostIdentityProvider();
        if (identity?.hostId) {
          tags.hostId = identity.hostId;
        }
        if (identity?.computerId) {
          tags.computerId = identity.computerId;
        }
      } catch {
        // Host identity not resolved yet — omit rather than risking recursive
        // logging (this class must never call logging utilities).
      }
    }

    const requestStore = getRequestStore();
    if (requestStore?.clientType) {
      tags.clientType = requestStore.clientType;
    }
    if (requestStore?.sdkLanguage) {
      tags.sdkLanguage = requestStore.sdkLanguage;
    }
    if (requestStore?.sdkVersion) {
      tags.sdkVersion = requestStore.sdkVersion;
    }

    return tags;
  }

  /**
   * The bounded subset of the per-event tags for aggregated product metrics,
   * resolved from the same state (including the active agent runtime scope)
   * so both cohorts carry identical values and JSON types in BigQuery.
   */
  public getProductMetricContextAttributes(): Record<string, string> {
    const tags = this.getAdditionalTags();
    const context: Record<string, string> = {};
    for (const key of PRODUCT_METRIC_CONTEXT_TAG_KEYS) {
      const value = tags[key];
      if (value !== undefined) context[key] = value;
    }
    // Stamped by NodeTelemetryClient.addEvent rather than getAdditionalTags.
    if (this.config.isCi) context.ci = 'true';
    if (this.config.isEvaluationTrial) context.evaluation = 'true';
    return context;
  }

  public setClientMode(clientMode: ClientMode): void {
    this.clientMode = clientMode;
    if (isSentryEnabled()) {
      const adapter = getSentryAdapter();
      adapter?.setTag('clientMode', clientMode);
    }
  }

  public setDroidMode(
    mode: DroidMode,
    subMode?: DroidSubMode | string | null
  ): void {
    this.droidMode = mode;
    this.droidSubMode = subMode ?? null;
    if (isSentryEnabled()) {
      const adapter = getSentryAdapter();
      adapter?.setTag('droidMode', mode);
      if (subMode) {
        adapter?.setTag('droidSubMode', subMode);
      }
    }
  }

  /**
   * Allows other modules (e.g. SessionService) to update the active sessionId
   * so that subsequent telemetry events include it in their tags.
   */
  public setSessionId(sessionId: string | null): void {
    const runtimeScope = getAgentRuntimeScope();
    if (runtimeScope) {
      runtimeScope.setSessionId(sessionId);
      return;
    }
    this.currentSessionId = sessionId;
    if (isSentryEnabled() && sessionId) {
      const adapter = getSentryAdapter();
      adapter?.setTag('sessionId', sessionId);
    }
  }

  /**
   * Allows setting a log group ID for filtering logs across multiple sessions
   * (e.g., for benchmark runs).
   */
  public setLogGroupId(logGroupId: string | null): void {
    const runtimeScope = getAgentRuntimeScope();
    if (runtimeScope) {
      runtimeScope.telemetryContext.logGroupId = logGroupId ?? undefined;
      return;
    }
    this.currentLogGroupId = logGroupId;
    if (isSentryEnabled() && logGroupId) {
      const adapter = getSentryAdapter();
      adapter?.setTag('logGroupId', logGroupId);
    }
  }

  public setRequestId(requestId: string | null): void {
    const runtimeScope = getAgentRuntimeScope();
    if (runtimeScope) {
      runtimeScope.telemetryContext.requestId = requestId ?? undefined;
      return;
    }
    this.requestId = requestId;
    if (isSentryEnabled() && requestId) {
      const adapter = getSentryAdapter();
      adapter?.setTag('droidRequestId', requestId);
    }
  }

  /**
   * Sets the current model ID for tracking in all telemetry events.
   * This is static state shared across all CLI telemetry instances.
   */
  public setModelId(modelId: string | null): void {
    const runtimeScope = getAgentRuntimeScope();
    if (runtimeScope) {
      runtimeScope.telemetryContext.modelId = modelId ?? undefined;
      return;
    }
    this.currentModelId = modelId;
    if (isSentryEnabled()) {
      const adapter = getSentryAdapter();
      if (modelId) {
        adapter?.setTag('modelId', modelId);
        // Also tag whether it's a BYOK model
        adapter?.setTag(
          'isByok',
          modelId.startsWith('custom:') ? 'true' : 'false'
        );
      } else {
        // Best-effort: Sentry does not support un-setting tags explicitly; use sentinel values
        adapter?.setTag('modelId', 'none');
        adapter?.setTag('isByok', 'none');
      }
    }
  }

  public setMachineContext(machineId: string, machineType: string): void {
    const runtimeScope = getAgentRuntimeScope();
    if (runtimeScope) {
      runtimeScope.telemetryContext.machineId = machineId;
      runtimeScope.telemetryContext.machineType = machineType;
      return;
    }
    this.currentMachineId = machineId;
    this.currentMachineType = machineType;
    if (isSentryEnabled()) {
      const adapter = getSentryAdapter();
      adapter?.setTag('machineId', machineId);
      adapter?.setTag('machineType', machineType);
    }
  }

  /**
   * Set a compaction reason context so all subsequent telemetry events are tagged while active.
   * Call clearCompactionReason() in a finally block to avoid leaking context across operations.
   */
  public setCompactionReason(reason: string | null): void {
    const runtimeScope = getAgentRuntimeScope();
    if (runtimeScope) {
      runtimeScope.telemetryContext.compactionReason = reason ?? undefined;
      return;
    }
    this.currentCompactionReason = reason;
    if (isSentryEnabled() && reason) {
      const adapter = getSentryAdapter();
      adapter?.setTag('compactionReason', reason);
    }
  }

  /**
   * Clear the compaction reason context.
   */
  public clearCompactionReason(): void {
    const runtimeScope = getAgentRuntimeScope();
    if (runtimeScope) {
      runtimeScope.telemetryContext.compactionReason = undefined;
      return;
    }
    this.currentCompactionReason = null;
    if (isSentryEnabled()) {
      const adapter = getSentryAdapter();
      // Best-effort: Sentry does not support un-setting tags explicitly; setting to 'none'.
      adapter?.setTag('compactionReason', 'none');
    }
  }

  /*
   * Get the singleton instance
   */
  public static getInstance(): CliTelemetryClient {
    if (!CliTelemetryClient.instance) {
      throw new MetaError(
        'CLI telemetry client not initialized. Call CliTelemetryClient.initializeSync() first.'
      );
    }
    return CliTelemetryClient.instance;
  }

  /**
   * Installs the process's log sink and returns the process's telemetry
   * client. A repeat call returns the existing client.
   */
  public static initializeSync(): CliTelemetryClient {
    if (CliTelemetryClient.instance) {
      return CliTelemetryClient.instance; // Already initialized
    }

    // Allow overriding the log file path via env var
    const envLogFile = getLogFileOverride();
    // Every disk flush creates the log folder itself, so a folder that cannot
    // be made costs the file, never the sink.
    const logFilePath = envLogFile
      ? path.resolve(envLogFile)
      : getFactoryHomeOperationalPath('logs', 'droid-log-single.log');

    // Create telemetry client instance (constructor is already synchronous)
    CliTelemetryClient.instance = new CliTelemetryClient({
      deploymentEnv: getCliTelemetryEnvironmentSnapshot().deploymentEnv,
      logFilePath,
    });

    // Route logs through the telemetry client's sink
    setLogToConsole(CliTelemetryClient.instance.getLogFunction());
    return CliTelemetryClient.instance;
  }

  private static isValidDroidInstallationId(
    value: string | undefined
  ): value is string {
    return typeof value === 'string' && UUID_RE.test(value.trim());
  }

  private static getDroidInstallationIdPath(): string {
    return getFactoryHomeOperationalPath('telemetry', 'droid-installation-id');
  }

  private static shouldPersistDroidInstallationId(): boolean {
    return !isTestRuntimeProcess() || getFactoryHomeOverride() !== undefined;
  }

  private static resolveDroidInstallationId(): string {
    if (!CliTelemetryClient.shouldPersistDroidInstallationId()) {
      return randomUUID();
    }

    const filePath = CliTelemetryClient.getDroidInstallationIdPath();
    try {
      const fileId = fs.readFileSync(filePath, 'utf8').trim();
      if (CliTelemetryClient.isValidDroidInstallationId(fileId)) {
        return fileId;
      }
    } catch {
      // Missing or unreadable ID falls through to generation.
    }

    const id = randomUUID();
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, `${id}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
    } catch {
      try {
        const fileId = fs.readFileSync(filePath, 'utf8').trim();
        if (CliTelemetryClient.isValidDroidInstallationId(fileId)) {
          return fileId;
        }
      } catch {
        // Best effort: telemetry still gets a process-local ID.
      }
    }
    return id;
  }

  protected override async addEvent(
    event: TelemetryEvent,
    skipWebTelemetry: boolean = false,
    skipDiskLogging: boolean = false
  ): Promise<void> {
    Object.assign(event.attributes, {
      [SpanAttribute.FACTORY_PROCESS_INSTANCE_ID]: getStartupRunId(),
      [SpanAttribute.PROCESS_PID]: process.pid,
    });
    await super.addEvent(event, skipWebTelemetry, skipDiskLogging);
  }
}
