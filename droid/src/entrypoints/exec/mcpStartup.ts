import {
  ExecInputFormat as InputFormat,
  ExecOutputFormat as OutputFormat,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException } from '@factory/logging';
import { StartupPhase } from '@factory/logging/tracing/startup';

import { ExecCommandOptions } from '@/commands/types';
import { requiresOrgPolicy } from '@/environment';
import { getMcpService } from '@/services/mcp/McpService';
import { getSettingsService } from '@/services/SettingsService';
import {
  runBlockingStartupPhase,
  startBackgroundStartupTask,
} from '@/utils/startupLatency';

/** The flags that decide whether exec joins or detaches its MCP start. */
type ExecMcpStartupOptions = Pick<
  ExecCommandOptions,
  | 'listTools'
  | 'inputFormat'
  | 'outputFormat'
  | 'enabledTools'
  | 'additionalTools'
  | 'disabledTools'
  | 'restrictTools'
  | 'onlyTools'
  | 'addTools'
  | 'removeTools'
>;

interface ExecMcpStartupDependencies {
  waitForUserCloudMcpServers: () => Promise<unknown>;
  startMcp: () => Promise<void>;
  waitForSettle: () => Promise<boolean>;
  startBackgroundTask: typeof startBackgroundStartupTask;
  runBlockingPhase: typeof runBlockingStartupPhase;
  blockOnStartupLoad: boolean;
}

/**
 * Starts MCP for one hosted JSON-RPC session, inside its runtime scope.
 *
 * The process host also runs {@link startExecMcpInitialization} at exec
 * bootstrap; the embedded daemon host has no such bootstrap, so this is the
 * start point both hosts share. `McpService.start()` is idempotent, so the
 * process host's second call joins the in-flight start instead of duplicating
 * it. Always detached: the runner is already listening on its wire when this
 * runs, so awaiting here would gate nothing. The `blockOnStartupLoad` per-turn
 * gate in the runner is what holds a turn for a settled catalog.
 */
export function startJsonRpcHostMcpInitialization(
  startMcp: () => Promise<void> = () => getMcpService().start()
): void {
  void startMcp().catch((error) => {
    logException(error, '[JsonRpc] Detached MCP startup failed');
  });
}

function hasExplicitToolCatalogOverrides(
  options: ExecMcpStartupOptions
): boolean {
  return [
    options.enabledTools,
    options.additionalTools,
    options.disabledTools,
    options.restrictTools,
    options.onlyTools,
    options.addTools,
    options.removeTools,
  ].some((toolIds) => (toolIds?.length ?? 0) > 0);
}

/**
 * Whether exec gives this invocation to the JSON-RPC host, paired or
 * one-shot: both write the JSON-RPC stream, and validation refuses JSON-RPC
 * input with any other output. `--list-tools` prints the catalog and returns
 * before the host.
 */
function hostsJsonRpcSession(options: ExecMcpStartupOptions): boolean {
  return (
    options.listTools !== true &&
    options.outputFormat === OutputFormat.StreamJsonrpc
  );
}

/**
 * Starts MCP for exec without joining default one-shot startup.
 *
 * Complete-catalog operations and explicit blocking policy keep the joined
 * path; all other one-shot modes use the startup observability kernel's
 * detached task, which measures only the start. A JSON-RPC host whose launch
 * requires its organization's policy starts none here: its shared start
 * ({@link startJsonRpcHostMcpInitialization}) runs once it is admitted. No
 * other mode has an admission to wait for, so each starts as it does without
 * the requirement.
 */
export async function startExecMcpInitialization(
  options: ExecMcpStartupOptions,
  dependencies: ExecMcpStartupDependencies = {
    waitForUserCloudMcpServers: () =>
      getSettingsService().waitForUserCloudMcpServers(),
    startMcp: () => getMcpService().start(),
    waitForSettle: () => getMcpService().waitForStartupSettled(),
    startBackgroundTask: startBackgroundStartupTask,
    runBlockingPhase: runBlockingStartupPhase,
    blockOnStartupLoad: getSettingsService().getBlockOnStartupLoad(),
  }
): Promise<void> {
  if (hostsJsonRpcSession(options) && requiresOrgPolicy()) return;
  const shouldJoin =
    options.listTools === true ||
    options.inputFormat === InputFormat.StreamJson ||
    dependencies.blockOnStartupLoad ||
    hasExplicitToolCatalogOverrides(options);

  if (!shouldJoin) {
    dependencies.startBackgroundTask(
      StartupPhase.McpInit,
      dependencies.startMcp
    );
    return;
  }

  await dependencies.runBlockingPhase(StartupPhase.McpInit, async () => {
    // The complete catalog includes the user servers (cloud), and joined
    // callers read it before any turn joins their first list.
    await dependencies.waitForUserCloudMcpServers();
    await dependencies.startMcp();
    // Joined callers read the tool registry synchronously once this phase
    // ends (resolveToolSelection for --list-tools and the catalog-override
    // flags), and settle-triggered tools refreshes land in the background, so
    // the join is not complete until the registry is.
    await dependencies.waitForSettle();
  });
}
