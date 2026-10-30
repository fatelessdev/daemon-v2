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
} from '@/runtime/agent/AgentRuntimeScope';
import { getTaskInvocationRootSessionId } from '@/services/task-invocations/taskInvocationStore';

const DROID_WHOLE_PROCESS_SANDBOX_ENV_PREFIX = 'DROID_WHOLE_PROCESS_SANDBOX_';
const TOOL_CHILD_RUNTIME_SETTINGS_ENV_KEYS = new Set<string>([
  EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_PATH,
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
 * Prepares an environment for a terminal, shell, or MCP child by removing
 * supervisor-only sandbox state and Runtime settings markers, then adding
 * bounded CA trust.
 */
export function prepareToolChildProcessEnv(
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const sanitized = Object.fromEntries(
    Object.entries(applyAgentEnvironmentOverrides(env)).filter(
      ([key]) =>
        !isWholeProcessSandboxBridgeEnvKey(key) &&
        !TOOL_CHILD_RUNTIME_SETTINGS_ENV_KEYS.has(
          process.platform === 'win32' ? key.toUpperCase() : key
        )
    )
  );
  return addFactoryChildCaBundleToEnv(sanitized);
}

// A session's Task parent never changes, so its root is stable once resolved.
// Bounded because a daemon hosts sessions for its whole lifetime.
const MAX_CACHED_ROOT_SESSION_IDS = 256;
const rootSessionIds = new Map<string, string>();

function getRootSessionId(agentSessionId: string): string {
  const cached = rootSessionIds.get(agentSessionId);
  if (cached !== undefined) return cached;
  try {
    const rootSessionId = getTaskInvocationRootSessionId(agentSessionId);
    if (rootSessionIds.size >= MAX_CACHED_ROOT_SESSION_IDS) {
      const oldest = rootSessionIds.keys().next().value;
      if (oldest !== undefined) rootSessionIds.delete(oldest);
    }
    rootSessionIds.set(agentSessionId, rootSessionId);
    return rootSessionId;
  } catch {
    // Store errors can contain user content; only the fallback is diagnostic.
    // The fallback is not cached so a later spawn can still find the root.
    logWarn('[Tool] Falling back to own session for desktop CDP identity', {
      reason: 'lineage_unavailable',
    });
    return agentSessionId;
  }
}

export function resetDesktopCdpRootSessionIdsForTests(): void {
  rootSessionIds.clear();
}

/**
 * Attribute shell children only after scoped overrides have supplied the
 * desktop endpoint. MCP children keep the generic preparation above.
 */
export function prepareShellChildProcessEnv(
  env: NodeJS.ProcessEnv,
  agentSessionId = getAgentRuntimeScope()?.sessionId
): NodeJS.ProcessEnv {
  const prepared = prepareToolChildProcessEnv(env);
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
