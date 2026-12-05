import { logException, logWarn } from '@factory/logging';
import { fetchFeatureFlags } from '@factory/runtime/feature-flags';

import { startJsonRpcHostMcpInitialization } from '@/entrypoints/exec/mcpStartup';
import { getInheritedAppendSystemPrompt } from '@/environment';
import { JsonRpcStreamingExecRunner } from '@/exec/streamingJsonRpcExecRunner';
import type {
  HostJsonRpcSessionOptions,
  OneShotJsonRpcExecParams,
} from '@/exec/types';
import { StdioWire } from '@/exec/wire/StdioWire';
import { runWithAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import {
  configureDaemonAgentHostFactory,
  resolveDaemonAgentHostFactory,
} from '@/services/daemon/daemonAgentExecutionConfig';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { prewarmConnectorToolsCache } from '@/tools/executors/client/connectors/reminder';
import { exitWithCode } from '@/utils/exitWithCode';

/**
 * Host one JSON-RPC agent session on a caller-provided wire.
 *
 * Process and embedded hosts share this entry point. Process-wide bootstrap
 * remains the caller's responsibility; per-session startup that must happen
 * inside the session's runtime scope (MCP servers for its cwd, the connector
 * catalog for its session) lives here so neither host can skip it.
 */
export async function hostJsonRpcSession({
  wire,
  oneShot,
  runtimeScope,
  onReady,
}: HostJsonRpcSessionOptions): Promise<void> {
  const run = async () => {
    const runner = new JsonRpcStreamingExecRunner(oneShot, { wire });
    // A process host's exec entrypoint seeds this from its inherited env; an
    // embedded agent starts with a fresh scoped config and must do the same,
    // from the launch environment, which a runtime built ahead of its session
    // only receives when the daemon binds the session that claims it.
    const seedInheritedAppendSystemPrompt = () => {
      const inheritedAppendSystemPrompt = getInheritedAppendSystemPrompt();
      if (inheritedAppendSystemPrompt) {
        getExecRuntimeConfig().setAppendSystemPrompt(
          inheritedAppendSystemPrompt
        );
      }
    };
    // Before run(): a runtime that is not awaiting a connection seeds now, and
    // the runner must read the prompt from its first message on.
    runtimeScope?.whenDaemonConnectionBound(seedInheritedAppendSystemPrompt);
    // run() attaches the wire handlers synchronously and must come first: the
    // in-memory wire does not buffer lines that arrive with no listener.
    const running = runner.run();
    onReady?.();
    const startSessionServices = () => {
      startJsonRpcHostMcpInitialization();
      // The process host warms the catalog at exec bootstrap; the embedded
      // host has no bootstrap, and waiting for the session request would
      // serialize discovery behind session creation. Start only for an agent
      // the daemon admitted (daemonConnection carries the session the request
      // is attributed to) and only while the scope still accepts work: onReady
      // may have begun disposing it. The catalog owner is process-wide, so a
      // request already issued keeps running and is shared; this guards new
      // launches.
      if (runtimeScope?.isActive && runtimeScope.daemonConnection) {
        void prewarmConnectorToolsCache().catch((error) => {
          logWarn(
            '[Daemon] JSON-RPC failed to prewarm hosted session connector tools',
            { cause: error }
          );
        });
      }
    };
    // MCP routing and the connector catalog are attributed to the hosted
    // session; a runtime built ahead of its session idles on the wire until
    // the daemon binds the session that claims it.
    if (runtimeScope) {
      runtimeScope.whenDaemonConnectionBound(() => {
        runner.orgPolicyAdmission.whenAdmitted(startSessionServices);
      });
    } else {
      runner.orgPolicyAdmission.whenAdmitted(startSessionServices);
    }
    await running;
  };
  if (!runtimeScope) {
    await run();
    return;
  }
  await runWithAgentRuntimeScope(runtimeScope, run);
}

/**
 * Entry point for JSON-RPC streaming exec mode.
 *
 * Pass `oneShot` to run a single argv-supplied prompt and exit when its turn
 * reaches a terminal reason (`--output-format stream-jsonrpc` without
 * `--input-format stream-jsonrpc`). Omit it for the bidirectional mode that
 * reads JSON-RPC requests from stdin until the peer disconnects.
 */

export async function runStreamingJsonRpcExec(
  oneShot?: OneShotJsonRpcExecParams
): Promise<void> {
  try {
    configureDaemonAgentHostFactory(
      fetchFeatureFlags()
        .catch((error) => {
          logWarn('[Daemon] JSON-RPC failed to eagerly fetch feature flags', {
            cause: error,
          });
        })
        .then(() => resolveDaemonAgentHostFactory())
    );
    await hostJsonRpcSession({
      wire: new StdioWire(),
      oneShot,
    });
  } catch (error) {
    logException(error, '[Daemon] JSON-RPC fatal error in streaming exec');
    await exitWithCode(1);
  }
}
