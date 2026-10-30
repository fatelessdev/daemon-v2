/**
 * Owns the global OtelTracing client lifecycle for the CLI process.
 * Replacing the client tears down the previous one (resource attributes
 * are immutable on a tracer provider).
 */

import { SESSION_TAG_MISSION_WORKER } from '@factory/common/session';
import { ServiceName } from '@factory/common/shared';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { logException, logInfo } from '@factory/logging';
import {
  type Attributes,
  ClientUiSurface,
  getStartupTraceRecorder,
  OtelTracing,
  SessionKind,
  SpanAttribute,
  SpanName,
} from '@factory/logging/tracing';
import { getMissionSessionRoleFromTags } from '@factory/utils/session';

import {
  getCliTelemetryEnvironmentSnapshot,
  getRuntimeAuthConfig,
} from '@/environment';
import { initFactoryAgentTelemetry } from '@/telemetry/agent/AgentTelemetry';
import {
  getFactoryTelemetryConsent,
  whenFactoryTelemetryConsentKnown,
} from '@/telemetry/consent';
import { FactoryTelemetryConsent } from '@/telemetry/enums';
import {
  endCliExecTrace,
  getCliExecTraceContext,
  startCliExecTrace,
} from '@/telemetry/system/CliExecTrace';
import { CliOtelTracingClient } from '@/telemetry/system/CliOtelTracingClient';
import { getCliRuntimeMetricLabels } from '@/utils/startupLatency';
import {
  classifyStartupProcess,
  getStartupRunId,
} from '@/utils/startupProcess';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

enum CliSubcommand {
  Acp = 'acp',
  Daemon = 'daemon',
  Exec = 'exec',
  Update = 'update',
}

interface InitCliTracingParams {
  clientSurface?: ClientUiSurface;
  extraAttributes?: Attributes;
  /** Process-specific attributes stamped on the cli.startup root span. */
  rootAttributes?: Partial<
    Record<
      SpanAttribute.FACTORY_MACHINE_TYPE | SpanAttribute.FACTORY_COMPUTER_ID,
      string
    >
  >;
  /** Override service.name. Defaults to ServiceName.CLI; daemon passes ServiceName.Daemon. */
  serviceNameOverride?: ServiceName;
}

let currentClient: CliOtelTracingClient | null = null;

function isCiProcess(): boolean {
  try {
    return getCliTelemetryEnvironmentSnapshot().isCi === true;
  } catch {
    // The snapshot is unset in some test contexts.
    return false;
  }
}

function getArgValue(flagNames: string[]): string | undefined {
  const argv = process.argv.slice(2);

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];

    for (const flagName of flagNames) {
      if (arg === flagName) {
        return argv[index + 1];
      }

      if (arg.startsWith(`${flagName}=`)) {
        return arg.slice(flagName.length + 1);
      }
    }
  }

  return undefined;
}

function isAcpExecProcess(): boolean {
  const outputFormat = getArgValue(['--output-format', '-o']);
  return outputFormat === 'acp' || outputFormat === 'acp-daemon';
}

/**
 * Returns true when the current process is a headless droid worker spawned by
 * the daemon or TUI (via `droid exec --input-format stream-jsonrpc`) or a
 * subagent child (via `droid exec ... --calling-session-id`). These processes
 * are internal infrastructure, not user-facing client surfaces.
 */
/**
 * Classify the current top-level CLI invocation into a client interaction surface.
 * Returns undefined for daemon mode, `droid update`, and headless droid workers
 * because they are not user-facing client surfaces.
 */
export function classifyCliClientSurface(): ClientUiSurface | undefined {
  const processContext = classifyStartupProcess();
  const subcommand = Object.values(CliSubcommand).find(
    (value) => value === processContext.subcommand
  );

  switch (subcommand) {
    case CliSubcommand.Daemon:
    case CliSubcommand.Update:
      return undefined;
    case CliSubcommand.Exec:
      // Daemon-spawned children and subagents are internal workers, not clients.
      if (processContext.isDroidWorkerProcess) return undefined;
      if (isAcpExecProcess()) return ClientUiSurface.CliAcp;
      return ClientUiSurface.CliExec;
    case CliSubcommand.Acp:
      return ClientUiSurface.CliAcp;
    default:
      return ClientUiSurface.CliTui;
  }
}

/**
 * Classify the session kind for the current CLI process based on argv.
 * Returns the kind for child sessions (subagent, mission_worker) where
 * the spawning context determines the kind. Returns undefined for
 * top-level sessions where kind is derived from origin instead.
 *
 * Mission workers are detected by the `--tag mission-worker` argv pair
 * (set by MissionRunner when spawning workers via exec).
 */
interface SessionKindContext {
  callingSessionId?: string;
  decompSessionType?: DecompSessionType;
  tags?: SessionTag[];
}

export function classifySessionKind(
  context: SessionKindContext = {}
): SessionKind | undefined {
  const tags = context.tags ?? [];
  const isMissionWorker =
    context.decompSessionType === DecompSessionType.Worker ||
    getMissionSessionRoleFromTags(tags) === DecompSessionType.Worker ||
    tags.some((tag) => tag.name === SESSION_TAG_MISSION_WORKER);
  if (isMissionWorker) return SessionKind.MissionWorker;

  const isSubagent =
    typeof context.callingSessionId === 'string' &&
    context.callingSessionId.length > 0;
  if (isSubagent) return SessionKind.Subagent;

  const argv = process.argv;
  if (argv.includes(SESSION_TAG_MISSION_WORKER))
    return SessionKind.MissionWorker;
  if (argv.includes('--calling-session-id')) return SessionKind.Subagent;
  return undefined;
}

/** Top-level CLI invocation mode stamped on the startup root span. */
function resolveCliMode(
  clientSurface: ClientUiSurface | undefined,
  serviceNameOverride: ServiceName | undefined
): string {
  if (serviceNameOverride === ServiceName.Daemon) return 'daemon';
  if (classifyStartupProcess().subcommand === CliSubcommand.Update) {
    return 'update';
  }
  switch (clientSurface) {
    case ClientUiSurface.CliExec:
      return 'exec';
    case ClientUiSurface.CliAcp:
      return 'acp';
    case ClientUiSurface.CliTui:
      return 'tui';
    default:
      // Headless droid workers and other non-client processes.
      return 'worker';
  }
}

function disableFactoryTracing(): void {
  endCliExecTrace(0);
  initFactoryAgentTelemetry(null);
  getStartupTraceRecorder().discard();
}

// The latest request wins, so a deferred init replays the surface the
// process asked for last (the daemon command re-initializes as the daemon).
let deferredInit: InitCliTracingParams | null = null;

function deferCliTracingInit(
  params: InitCliTracingParams,
  init: (request: InitCliTracingParams) => Promise<void>
): void {
  const alreadyWaiting = deferredInit !== null;
  deferredInit = params;
  if (alreadyWaiting) return;
  whenFactoryTelemetryConsentKnown(() => {
    const replay = deferredInit;
    deferredInit = null;
    if (!replay) return;
    init(replay).catch((error: unknown) => {
      logException(error, '[initCliTracing] Deferred initialization failed');
    });
  });
}

/**
 * Install (or replace) the global CLI OTel client. No-op if
 * `OTEL_SDK_DISABLED=true`. Also drains the pre-init startup recorder into
 * the new client (first init wins), or discards its buffer when tracing is
 * disabled so metric/profiler projections keep working without span output.
 * Deferred while telemetry consent is unknown.
 */
export async function initCliTracing({
  clientSurface = classifyCliClientSurface(),
  extraAttributes = {},
  rootAttributes = {},
  serviceNameOverride,
}: InitCliTracingParams): Promise<void> {
  const recorder = getStartupTraceRecorder();
  if (process.env.OTEL_SDK_DISABLED === 'true') {
    disableFactoryTracing();
    return;
  }
  let factoryTracingDisabled = false;
  try {
    const config = getRuntimeAuthConfig();
    factoryTracingDisabled =
      config.airgapEnabled === true ||
      config.deployment?.kind === 'customer-prem';
  } catch {
    // Auth config may not be initialized in some test contexts.
  }
  if (factoryTracingDisabled) {
    logInfo('[initCliTracing] Deployment disables Factory tracing');
    disableFactoryTracing();
    return;
  }
  const consent = getFactoryTelemetryConsent();
  if (consent === FactoryTelemetryConsent.Unknown) {
    // The startup recorder keeps buffering until the deferred init drains or
    // discards it.
    deferCliTracingInit(
      { clientSurface, extraAttributes, rootAttributes, serviceNameOverride },
      initCliTracing
    );
    return;
  }
  if (consent === FactoryTelemetryConsent.Denied) {
    logInfo('[initCliTracing] Telemetry settings disable Factory tracing');
    disableFactoryTracing();
    return;
  }

  if (currentClient) {
    endCliExecTrace(0);
    try {
      await currentClient.shutdown();
    } catch (error) {
      logException(error, '[initCliTracing] Failed to shut down prior client');
    }
    currentClient = null;
  }

  const client = new CliOtelTracingClient({
    enabled: true,
    serviceName: serviceNameOverride ?? ServiceName.CLI,
    extraResourceAttributes: {
      ...(clientSurface && {
        [SpanAttribute.FACTORY_CLIENT_SURFACE]: clientSurface,
      }),
      ...extraAttributes,
      ...(isCiProcess() && { [SpanAttribute.FACTORY_CI]: true }),
      [SpanAttribute.FACTORY_PROCESS_INSTANCE_ID]: getStartupRunId(),
      [SpanAttribute.PROCESS_PID]: process.pid,
    },
  });
  OtelTracing.initialize(client);
  currentClient = client;

  const runtimeLabels = getCliRuntimeMetricLabels();
  const processAttributes = {
    ...rootAttributes,
    [SpanAttribute.FACTORY_CLI_MODE]: resolveCliMode(
      clientSurface,
      serviceNameOverride
    ),
    ...(runtimeLabels.binaryKind !== undefined
      ? { [SpanAttribute.FACTORY_CLI_BINARY_KIND]: runtimeLabels.binaryKind }
      : {}),
    [SpanAttribute.FACTORY_PROCESS_INSTANCE_ID]: getStartupRunId(),
  };
  const execParentContext =
    clientSurface === ClientUiSurface.CliExec
      ? startCliExecTrace(
          client,
          recorder.getProcessStartUnixMs(),
          processAttributes
        )
      : undefined;
  initFactoryAgentTelemetry({
    getAgentTracer: () => client.getAgentTracer(),
    getAgentTraceParentContext: getCliExecTraceContext,
  });
  recorder.drainInto(client, {
    rootName: SpanName.CLI_STARTUP,
    rootAttributes: processAttributes,
    ...(execParentContext ? { parentContext: execParentContext } : {}),
  });
}
