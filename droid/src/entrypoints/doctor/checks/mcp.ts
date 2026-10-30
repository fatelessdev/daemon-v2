import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';

import { MetaError } from '@factory/logging/errors';
import {
  DiagnosticStatus,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';

import {
  DoctorCategory,
  McpProbeSkipReason,
  McpServerSkipReason,
} from '@/entrypoints/doctor/enums';
import {
  failAfter,
  monotonicMillis,
  toMillis,
} from '@/entrypoints/doctor/probe';
import { McpProbe } from '@/entrypoints/doctor/services';
import type { McpServerEntry } from '@/entrypoints/doctor/types';
import { mcpCommandBasename, redactMcpUrlForTelemetry } from '@/mcp/utils';

const MCP_CHECK_ID = 'mcp.servers';
const MCP_CHECK_LABEL = 'MCP servers';
/** Servers connected at once; each stdio server is a child process. */
const MCP_PROBE_CONCURRENCY = 4;

type McpPhase = 'connect' | 'tools/list' | 'disconnect';

const LARGER_TIMEOUT_REMEDIATION =
  'A stdio server that downloads its package on first start can take longer; re-run with a larger --timeout. Otherwise compare with the connectivity results.';

const SERVER_SKIP_DETAIL: Record<McpServerSkipReason, string> = {
  [McpServerSkipReason.BlockedByPolicy]:
    'skipped: blocked by the organization MCP policy',
  [McpServerSkipReason.FolderUntrusted]:
    'skipped: configured by this folder, which is not trusted. Start droid here and trust the folder to test it.',
};

const PROBE_SKIP_DETAIL: Record<McpProbeSkipReason, string> = {
  [McpProbeSkipReason.OrgPolicyUnavailable]:
    'skipped: the organization MCP policy could not be loaded, so doctor does not start servers it may not allow (see the authentication results)',
};

/**
 * The transport and a target that is safe to print: a URL origin without
 * userinfo, path, query or fragment, or an executable without path or arguments.
 */
function describeServer({ config }: McpServerEntry): {
  transport: string;
  target: string;
} {
  if (config.type === 'http' || config.type === 'sse') {
    return {
      transport: config.type,
      target:
        redactMcpUrlForTelemetry(config.url, { includePath: false }) ??
        '(invalid URL)',
    };
  }
  return { transport: 'stdio', target: mcpCommandBasename(config.command) };
}

function serverBase(server: McpServerEntry) {
  const { transport, target } = describeServer(server);
  return {
    id: `mcp.server.${server.name}`,
    category: DoctorCategory.Mcp,
    label: `MCP server ${server.name} (${transport} ${target}${server.disabled ? ', disabled' : ''})`,
    data: {
      server: server.name,
      transport,
      target,
      ...(server.source ? { source: server.source } : {}),
      ...(server.disabled ? { disabled: true } : {}),
    },
  };
}

function connectFailure(
  server: McpServerEntry,
  reason: string
): DiagnosticResult {
  const base = serverBase(server);
  switch (reason) {
    case 'auth_required':
      return {
        ...base,
        status: DiagnosticStatus.Warn,
        detail: 'requires authentication (no usable stored sign-in)',
        remediation:
          'Sign in to this server with /mcp in a droid session. Doctor does not run MCP sign-in flows.',
      };
    case 'missing_env_var':
      return {
        ...base,
        status: DiagnosticStatus.Fail,
        detail:
          'a credential in the configuration references an unset environment variable',
        remediation:
          'Set the environment variable that the server configuration references, or update the configuration with /mcp.',
      };
    case 'invalid_url':
      return {
        ...base,
        status: DiagnosticStatus.Fail,
        detail: 'the configured URL is not valid',
        remediation: 'Correct the server URL with /mcp.',
      };
    // A stdio connect gets its own deadline inside the check's timeout, so
    // it expires before the check does.
    case 'connect_timeout':
      return {
        ...base,
        status: DiagnosticStatus.Fail,
        detail: `could not connect (${reason})`,
        remediation: LARGER_TIMEOUT_REMEDIATION,
      };
    default:
      return {
        ...base,
        status: DiagnosticStatus.Fail,
        detail: `could not connect (${reason})`,
        remediation:
          'Compare with the connectivity and proxy results for a remote server, or run the configured command yourself for a stdio server. The MCP logs in the droid log file have the full error.',
      };
  }
}

/**
 * Connects to one server, lists its tools once, and disconnects. Nothing in
 * the report comes from the server except the number of tools.
 */
const probeServer = Effect.fnUntraced(function* (
  server: McpServerEntry,
  timeoutMs: number
) {
  const mcp = yield* McpProbe;
  const started = yield* monotonicMillis;
  const elapsedMs = Effect.map(monotonicMillis, (now) =>
    Math.round(now - started)
  );
  let phase: McpPhase = 'connect';
  let connectMs = 0;
  let toolsListMs: number | undefined;
  let toolCount: number | undefined;

  const probe = Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* mcp.connect(server, timeoutMs).pipe(
        Effect.ensuring(
          Effect.map(elapsedMs, (ms) => {
            connectMs = ms;
          })
        )
      );
      phase = 'tools/list';
      toolCount = yield* connection.toolCount.pipe(
        Effect.ensuring(
          Effect.map(elapsedMs, (ms) => {
            toolsListMs = ms - connectMs;
          })
        )
      );
      if (connection.disconnect) yield* connection.disconnect;
      return {
        ...serverBase(server),
        status: DiagnosticStatus.Pass,
        detail: `connected in ${connectMs}ms, tools/list returned ${toolCount} tools in ${toolsListMs}ms${describeServer(server).transport === 'stdio' ? '; cleanup covers observed processes only' : ''}`,
      } satisfies DiagnosticResult;
    })
  );

  const [elapsed, result] = yield* Effect.timed(
    probe.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => {
          // Keep successful protocol phases unchanged. A cleanup deadline must
          // render as a failed server, not two successful protocol subrows.
          if (toolCount !== undefined) phase = 'disconnect';
          return Effect.succeed<DiagnosticResult>({
            ...serverBase(server),
            status: DiagnosticStatus.Fail,
            detail:
              toolCount !== undefined
                ? `disconnect did not finish within ${timeoutMs}ms`
                : phase === 'connect'
                  ? `did not connect within ${timeoutMs}ms`
                  : `tools/list did not answer within ${Math.max(0, timeoutMs - connectMs)}ms`,
            remediation:
              toolCount !== undefined
                ? 'The server initialized and listed its tools, but disconnect exceeded the timeout. Check the MCP logs in the droid log file.'
                : LARGER_TIMEOUT_REMEDIATION,
          });
        },
      }),
      Effect.catchTags({
        McpDisconnectError: () => {
          phase = 'disconnect';
          return Effect.succeed<DiagnosticResult>({
            ...serverBase(server),
            status: DiagnosticStatus.Fail,
            detail:
              'the server listed its tools, but process-family cleanup could not be confirmed',
            remediation:
              'Check for surviving server processes and share this report with Factory support.',
          });
        },
        McpConnectError: ({ reason, cleanupUnconfirmed }) => {
          const failure = connectFailure(server, reason);
          return Effect.succeed(
            cleanupUnconfirmed
              ? {
                  ...failure,
                  status: DiagnosticStatus.Fail,
                  detail: `${failure.detail}. Cleanup could not be confirmed for observed processes.`,
                  remediation: `${failure.remediation ?? ''} Check for surviving server processes.`,
                  data: { ...failure.data, cleanupUnconfirmed: true },
                }
              : failure
          );
        },
        McpToolsListError: ({ rejection }) =>
          Effect.succeed<DiagnosticResult>({
            ...serverBase(server),
            status: DiagnosticStatus.Fail,
            ...(rejection
              ? {
                  detail: `connected in ${connectMs}ms, but the server returned an invalid tools/list result`,
                  remediation:
                    'The server answered, but its tool list does not follow the MCP schema, so none of its tools can be used. Report it to the server maintainer.',
                }
              : {
                  detail: `connected in ${connectMs}ms, but tools/list failed`,
                  remediation:
                    'The server accepted the connection but could not list its tools. The MCP logs in the droid log file have the full error.',
                }),
          }),
      })
    )
  );
  return {
    ...result,
    durationMs: toMillis(elapsed),
    data: {
      ...result.data,
      phase,
      connectMs,
      ...(toolsListMs !== undefined ? { toolsListMs } : {}),
      ...(toolCount !== undefined ? { toolCount } : {}),
    },
  };
});

function skipResult(detail: string): DiagnosticResult {
  return {
    id: MCP_CHECK_ID,
    category: DoctorCategory.Mcp,
    label: MCP_CHECK_LABEL,
    status: DiagnosticStatus.Skip,
    detail,
  };
}

/**
 * Connects to each configured MCP server, including the ones disabled in
 * settings, and lists its tools once. No tool is called and no sign-in
 * starts. A stored OAuth credential is used and, when expired, refreshed as
 * a session would. Each server is disconnected, and a stdio server's process
 * family reaped before the check ends. Inconclusive cleanup fails a successful
 * tools/list probe; descendants that escape observation remain a limitation.
 */
export const runMcpChecks = Effect.fn('runMcpChecks')(function* (
  ctx: DiagnosticContext
) {
  const mcp = yield* McpProbe;
  const admission = yield* mcp.admission.pipe(
    failAfter(ctx.timeoutMs, 'MCP configuration'),
    Effect.catchTags({
      ProbeTimeout: () =>
        Effect.succeed({
          kind: 'unavailable' as const,
          result: skipResult(
            `skipped: the MCP configuration and organization policy did not load within ${ctx.timeoutMs}ms`
          ),
        }),
      McpConfigReadError: () =>
        Effect.succeed({
          kind: 'unavailable' as const,
          result: {
            ...skipResult('could not read the MCP configuration'),
            status: DiagnosticStatus.Fail,
            remediation:
              'Run /diagnostics in a droid session, or droid doctor --config, to find the settings error.',
          },
        }),
    })
  );

  switch (admission.kind) {
    case 'unavailable':
      return [admission.result];
    case 'not-admitted':
      return [skipResult(PROBE_SKIP_DETAIL[admission.reason])];
    case 'admitted': {
      if (admission.servers.length === 0 && admission.withheld.length === 0) {
        return [skipResult('skipped: no MCP servers are configured')];
      }
      const withheld = admission.withheld.map((server): DiagnosticResult => ({
        ...serverBase(server),
        status: DiagnosticStatus.Skip,
        detail: SERVER_SKIP_DETAIL[server.reason],
      }));
      const probed = yield* Effect.forEach(
        admission.servers,
        (server) => probeServer(server, ctx.timeoutMs),
        { concurrency: MCP_PROBE_CONCURRENCY }
      );
      return [...probed, ...withheld];
    }
    default: {
      const exhaustive: never = admission;
      throw new MetaError('unhandled MCP admission', { value: exhaustive });
    }
  }
});
