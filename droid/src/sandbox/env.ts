import {
  EnvironmentVariable,
  RUNTIME_SETTINGS_AUTHORITY_ENV_KEYS,
} from '@factory/environment/constants';
import { logWarn } from '@factory/logging';
import { addFactoryChildCaBundleToEnv } from '@factory/runtime/cli';
import { getDesktopCdpSessionEnv } from '@factory/utils/agent-browser';

import {
  applyAgentEnvironmentOverrides,
  getAgentRuntimeScope,
  withoutAgentSessionExports,
} from '@/runtime/agent/AgentRuntimeScope';
import { getTaskInvocationRootSessionId } from '@/services/task-invocations/taskInvocationStore';

const DROID_WHOLE_PROCESS_SANDBOX_ENV_PREFIX = 'DROID_WHOLE_PROCESS_SANDBOX_';
/** Runtime-settings markers removed from prepared command environments, in upper case. */
export const TOOL_CHILD_RUNTIME_SETTINGS_ENV_KEYS: ReadonlySet<string> =
  new Set([
    EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_PATH,
    EnvironmentVariable.FACTORY_LAUNCH_TELEMETRY_OFF,
    ...RUNTIME_SETTINGS_AUTHORITY_ENV_KEYS,
  ]);

function isWholeProcessSandboxBridgeEnvKey(key: string): boolean {
  return key.startsWith(DROID_WHOLE_PROCESS_SANDBOX_ENV_PREFIX);
}

export function stripWholeProcessSandboxBridgeEnv<
  T extends Record<string, string | undefined>,
>(env: T): T {
  const sanitized = { ...env };
  for (const key of Object.keys(sanitized)) {
    if (isWholeProcessSandboxBridgeEnvKey(key)) {
      delete sanitized[key];
    }
  }
  return sanitized;
}

/**
 * A child's environment from the agent's: the command's own `overrides` go
 * over it, then supervisor-only sandbox state and Runtime settings markers
 * are removed and bounded CA trust is added.
 */
function prepareChildProcessEnv(
  agentEnv: NodeJS.ProcessEnv,
  overrides: ReadonlyArray<{ name: string; value: string }>
): NodeJS.ProcessEnv {
  const merged = { ...agentEnv };
  for (const { name, value } of overrides) merged[name] = value;
  const sanitized = Object.fromEntries(
    Object.entries(merged).filter(
      ([key]) =>
        !isWholeProcessSandboxBridgeEnvKey(key) &&
        !TOOL_CHILD_RUNTIME_SETTINGS_ENV_KEYS.has(
          process.platform === 'win32' ? key.toUpperCase() : key
        )
    )
  );
  return addFactoryChildCaBundleToEnv(sanitized);
}

/**
 * Prepares an environment for a hook, an MCP server, or any other child
 * that sources no session part: the agent scope's variables, a SessionStart
 * hook's exports among them, go over the inherited ones.
 */
export function prepareToolChildProcessEnv(
  env: NodeJS.ProcessEnv,
  overrides: ReadonlyArray<{ name: string; value: string }> = []
): NodeJS.ProcessEnv {
  return prepareChildProcessEnv(applyAgentEnvironmentOverrides(env), overrides);
}

function getRootSessionId(agentSessionId: string): string {
  try {
    return getTaskInvocationRootSessionId(agentSessionId);
  } catch {
    // Store errors can contain user content; only the fallback is diagnostic.
    logWarn('[Tool] Falling back to own session for desktop CDP identity', {
      reason: 'lineage_unavailable',
    });
    return agentSessionId;
  }
}

/**
 * Prepares an environment for a command's shell: the generic preparation
 * above, but without session exports, the agent's or the ones `env` holds
 * for the process owner hosting it, which the shell gets from the parts it
 * sources ahead of the command. Attribute shell children only after scoped
 * overrides have supplied the desktop endpoint. MCP children keep the
 * generic preparation. The command's `overrides` (an automation run's
 * context and droid) go over the scope's variables, as in the generic
 * preparation.
 */
export function prepareShellChildProcessEnv(
  env: NodeJS.ProcessEnv,
  agentSessionId = getAgentRuntimeScope()?.sessionId,
  overrides: ReadonlyArray<{ name: string; value: string }> = []
): NodeJS.ProcessEnv {
  const prepared = prepareChildProcessEnv(
    withoutAgentSessionExports(env),
    overrides
  );
  // Older desktops reject identity parameters on the CDP URL.
  if (prepared.FACTORY_DESKTOP_CDP_IDENTITY !== '1') return prepared;
  if (!agentSessionId) {
    logWarn('[Tool] Skipped desktop CDP shell identity without a session', {
      reason: 'missing_session',
    });
    return prepared;
  }
  const identityEnv = getDesktopCdpSessionEnv({
    cdpPort: prepared.FACTORY_DESKTOP_CDP_PORT,
    cdpUrl: prepared.AGENT_BROWSER_CDP,
    identity: { sessionId: getRootSessionId(agentSessionId), agentSessionId },
  });
  if (!identityEnv) {
    logWarn('[Tool] Skipped desktop CDP shell identity', {
      reason: 'invalid_desktop_cdp_configuration',
    });
    return prepared;
  }
  return { ...prepared, ...identityEnv };
}

/**
 * Environment of a Unix tool shell that starts with WORKLOAD_CGROUP_JOIN
 * (`@/utils/constants`): `BASH_ENV` moves aside so the startup file it names
 * cannot run before the join, which restores it for the command shell.
 */
export function toolShellEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { BASH_ENV: bashEnv, ...rest } = env;
  return bashEnv === undefined
    ? rest
    : { ...rest, [EnvironmentVariable.FACTORY_DEFERRED_BASH_ENV]: bashEnv };
}
