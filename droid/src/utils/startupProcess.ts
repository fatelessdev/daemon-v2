import { randomUUID } from 'node:crypto';

import { context as otelContext } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';

import {
  daemonTerminalMarker,
  EnvironmentVariable,
} from '@factory/environment';
import { Metric } from '@factory/logging/metrics/enums';

import type { StartupProcessContext } from '@/utils/types';

const startupRunId = randomUUID();
let startupContextManagerInitialized = false;

/**
 * Installs the CLI process's OTel async context before startup work begins.
 * The tracer provider reuses this global manager when it initializes later.
 */
export function initializeCliOtelContextManager(): void {
  if (startupContextManagerInitialized) return;
  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  if (!otelContext.setGlobalContextManager(contextManager)) {
    contextManager.disable();
  }
  startupContextManagerInitialized = true;
}

/** Returns the correlation ID shared by startup telemetry from this process. */
export function getStartupRunId(): string {
  return startupRunId;
}

/** Returns whether a CLI metric belongs to the process startup lifecycle. */
export function isStartupMetricName(metric: string): boolean {
  return (
    metric.startsWith('cli_startup_') ||
    metric === Metric.CLI_TUI_FIRST_VISIBLE_LATENCY ||
    metric === Metric.CLI_TUI_RENDER_CALL_LATENCY ||
    metric === Metric.CLI_JSONRPC_CHILD_READY_LATENCY
  );
}

function getArgValue(argv: string[], flagNames: string[]): string | undefined {
  for (let index = 2; index < argv.length; index += 1) {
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

let resolvedSubcommand: string | undefined;

/**
 * Records the command Commander actually dispatched. The argv heuristic
 * below cannot tell a separate-token option value (`--cwd daemon`) from a
 * subcommand, so post-dispatch classification (telemetry mode, client
 * surface) must use this instead.
 */
export function setResolvedSubcommand(name: string): void {
  resolvedSubcommand = name;
}

export function resetResolvedSubcommandForTests(): void {
  resolvedSubcommand = undefined;
}

let launchArgv: readonly string[] = process.argv;

/**
 * Records the command line this process launches its replacements with:
 * the one dispatch parsed (`help <command>` as `<command> --help`), with
 * every path typed against the launch directory made absolute once dispatch
 * has entered `--cwd`. The sealed sandbox child and
 * an update restart are both spawned from the entered directory, where the
 * typed values would resolve a second time.
 */
export function setLaunchArgv(argv: readonly string[]): void {
  launchArgv = argv;
}

export function getLaunchArgv(): readonly string[] {
  return launchArgv;
}

function getSubcommand(argv: string[]): string | undefined {
  // The override only applies to the real process argv: callers that pass a
  // synthetic argv (tests, child-process classification) want the heuristic.
  if (resolvedSubcommand !== undefined && argv === process.argv) {
    return resolvedSubcommand;
  }
  return argv.slice(2).find((arg) => !arg.startsWith('-'));
}

function sanitizeRunType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  const slug = normalized
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || undefined;
}

export function classifyStartupProcess(
  argv: string[] = process.argv,
  isInteractiveTty: boolean = process.stdout.isTTY === true,
  env: NodeJS.ProcessEnv = process.env
): StartupProcessContext {
  const subcommand = getSubcommand(argv);
  const inputFormat = getArgValue(argv, ['--input-format']);
  const outputFormat = getArgValue(argv, ['--output-format', '-o']);
  const callingSessionIdPresent = argv.includes('--calling-session-id');
  // Keyed on the input format alone: a parent feeding requests over stdin is
  // what makes a process an internal worker. One-shot exec also emits
  // stream-jsonrpc on stdout but takes its prompt from argv, so it is a
  // user-facing exec run and must keep the CliExec surface and its
  // non-interactive telemetry mode.
  const isStreamJsonRpcWorker = inputFormat === 'stream-jsonrpc';
  const isDroidExec = subcommand === 'exec';
  const droidExecRunType = isDroidExec
    ? sanitizeRunType(env[EnvironmentVariable.DROID_EXEC_RUN_TYPE])
    : undefined;
  const isDroidWorkerProcess = isStreamJsonRpcWorker || callingSessionIdPresent;

  return {
    subcommand,
    isDroidExec,
    inputFormat,
    outputFormat,
    droidExecRunType,
    isStreamJsonRpcWorker,
    callingSessionIdPresent,
    isInteractiveTty,
    isDroidWorkerProcess,
    isDaemonTerminal:
      env[EnvironmentVariable.FACTORY_DAEMON_TERMINAL] ===
      daemonTerminalMarker(env),
  };
}

/**
 * Whether this process is the primary daemon host for the machine's shared
 * per-user stores (e.g. ~/.factory/crons): the interactive TUI or the
 * standalone daemon. `droid exec` and stream-jsonrpc worker processes share
 * those stores but must never run store-wide normalization passes over state
 * owned by other sessions (CLI-1197).
 */
export function isPrimaryDaemonHostProcess(
  context: StartupProcessContext = classifyStartupProcess()
): boolean {
  return !context.isDroidWorkerProcess && !context.isDroidExec;
}
