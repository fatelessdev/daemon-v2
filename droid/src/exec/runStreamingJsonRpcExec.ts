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
import { exitWithCode } from '@/utils/exitWithCode';

/**
 * Host one JSON-RPC agent session on a caller-provided wire.
 *
 * Process and embedded hosts share this entry point. Process-wide bootstrap
 * remains the caller's responsibility; per-session startup that must happen
 * inside the session's runtime scope (MCP servers for its cwd) lives here so
 * neither host can skip it.
 */
export async function hostJsonRpcSession({
  wire,
  oneShot,
  runtimeScope,
  onReady,
}: HostJsonRpcSessionOptions): Promise<void> {
  const run = async () => {
    const runner = new JsonRpcStreamingExecRunner(oneShot, { wire });
    // run() attaches the wire handlers synchronously and must come first: the
    // in-memory wire does not buffer lines that arrive with no listener.
    const running = runner.run();
    onReady?.();
    startJsonRpcHostMcpInitialization();
    await running;
  };
  if (!runtimeScope) {
    await run();
    return;
  }
  await runWithAgentRuntimeScope(runtimeScope, async () => {
    // A process host's exec entrypoint seeds this from its inherited env; an
    // embedded agent starts with a fresh scoped config and must do the same.
    const inheritedAppendSystemPrompt = getInheritedAppendSystemPrompt();
    if (inheritedAppendSystemPrompt) {
      getExecRuntimeConfig().setAppendSystemPrompt(inheritedAppendSystemPrompt);
    }
    await run();
  });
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
