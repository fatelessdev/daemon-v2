import { ClientUiSurface } from '@factory/logging/tracing';

import { CliSubcommand } from '@/telemetry/system/enums';
import { classifyStartupProcess } from '@/utils/startupProcess';

import type { ClientCapabilities } from '@factory/droid-sdk-core/protocol/droid';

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
 * Classify the current top-level CLI invocation into a client interaction surface.
 * Returns undefined for daemon mode, `droid update`, and headless droid workers
 * (daemon-spawned `droid exec --input-format stream-jsonrpc` children and
 * `--calling-session-id` subagents) because they are not user-facing client
 * surfaces.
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
 * What this process's own daemon clients declare on the sessions they open:
 * the TUI keeps a non-blocking (async) AskUser set on screen and answers it
 * later. Worker, `droid exec`, ACP and daemon processes reuse the same
 * client code and declare nothing.
 */
export function getCliClientCapabilities(): ClientCapabilities | undefined {
  return classifyCliClientSurface() === ClientUiSurface.CliTui
    ? { nonBlockingAskUser: true }
    : undefined;
}
