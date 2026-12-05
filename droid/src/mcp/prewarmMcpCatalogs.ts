import { isDeepStrictEqual } from 'node:util';
import path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logInfo, logWarn } from '@factory/logging';
import { McpOAuthCredentialStore } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFlag } from '@factory/runtime/feature-flags';
import { McpSettingsManager, SettingsManager } from '@factory/runtime/settings';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever } from '@factory/utils/errors';
import { withTimeout } from '@factory/utils/function';

import { initializeHttpClient } from '@/mcp/clients/http';
import { McpRemoteTransport } from '@/mcp/clients/http/enums';
import { MCP_SERVER_CONNECT_TIMEOUT_MS } from '@/mcp/constants';
import {
  McpCatalogPrewarmServerOutcome,
  McpCatalogPrewarmServerSkipReason,
  McpCatalogPrewarmSkipReason,
  McpCatalogWriteResult,
} from '@/mcp/enums';
import {
  digestMcpCatalog,
  isMcpCatalogFresh,
  isPersistableMcpFreshness,
  McpCatalogStore,
  mcpCatalogKey,
  mcpProtocolEraKey,
  resolveMcpCatalogScope,
} from '@/mcp/McpCatalogStore';
import { getMcpListToolsTimeoutMs } from '@/mcp/McpHub';
import { requestMcpToolList } from '@/mcp/McpToolList';
import { McpProtocolEraStore } from '@/mcp/protocolEra';
import { resolveMcpSecretReferences } from '@/mcp/resolveMcpSecretReferences';
import type {
  McpCatalogPrewarmCounts,
  McpCatalogPrewarmReport,
  McpCatalogPrewarmServerReport,
  McpCatalogScope,
} from '@/mcp/types';
import { createMcpLogger, getMcpClientInfo } from '@/mcp/utils';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { computeMcpServerIdentity } from '@/services/mcp/mcpServerIdentity';
import { getSandboxService } from '@/services/SandboxService';

import type { McpServerConfig } from '@factory/common/settings';

type RemoteMcpServerConfig = Extract<McpServerConfig, { type: 'http' | 'sse' }>;

/** Servers connected at once; each holds one socket and one MCP session. */
const PREWARM_CONCURRENCY = 3;

/**
 * The enabled, policy-approved servers, and the ones among them a session of
 * this daemon could not start right now, with the per-server reason.
 */
type Admission =
  | { skipped: McpCatalogPrewarmSkipReason }
  | {
      servers: Record<string, McpServerConfig>;
      withheld: Record<string, McpCatalogPrewarmServerSkipReason>;
    };

/**
 * What must hold right now for this daemon to contact a remote server on
 * nobody's behalf, read from the owners a session's own MCP start reads: the
 * sandbox rule, authoritative org policy, the enabled-and-allowed server set,
 * and folder trust for the servers the daemon's own workspace configured.
 * Trust guards workspace-sourced configuration only: user- and org-level
 * servers are warmed wherever the daemon runs, exactly as a session in any
 * directory may start them. The synchronous gates are evaluated after the
 * last await, so a change while settings were read is enforced, not raced.
 */
async function currentAdmission(): Promise<Admission> {
  const settingsManager = SettingsManager.getInstance();
  await settingsManager.waitForOrgSettingsHydration();
  const mcpSettings = McpSettingsManager.getInstance();
  const [servers, attribution] = await Promise.all([
    mcpSettings.getEnabledMcpServers(),
    mcpSettings.getMcpServerAttribution(),
  ]);
  if (getSandboxService().isEnabled()) {
    return { skipped: McpCatalogPrewarmSkipReason.Sandboxed };
  }
  if (!settingsManager.isOrgPolicyAuthoritative()) {
    return { skipped: McpCatalogPrewarmSkipReason.OrgPolicyNotAuthoritative };
  }
  const workspaceUntrusted = getFolderTrustService().needsTrustDecision();
  const withheld: Record<string, McpCatalogPrewarmServerSkipReason> = {};
  for (const serverName of Object.keys(servers)) {
    const source = attribution[serverName]?.source;
    if (
      workspaceUntrusted &&
      (source === SettingsLevel.Project || source === SettingsLevel.Folder)
    ) {
      withheld[serverName] = McpCatalogPrewarmServerSkipReason.FolderUntrusted;
    }
  }
  return { servers, withheld };
}

/**
 * OAuth state for a remote server that outlives any one process: options the
 * user configured, or a credential an earlier flow stored. Either leaves the
 * server to a session, because every OAuth path (client registration, token
 * refresh, interactive login) runs in the process that owns the connection
 * and the daemon's prewarm owns none of them.
 */
async function hasPersistedOAuthState(
  storage: McpOAuthCredentialStore,
  serverName: string,
  config: RemoteMcpServerConfig
): Promise<boolean> {
  if (typeof config.oauth === 'object') {
    return true;
  }
  const stored = await storage.readServerCredential(serverName, config.url);
  return stored !== undefined;
}

interface Prewarm {
  scope: McpCatalogScope;
  cwd: string;
  store: McpCatalogStore;
  oauthStorage: McpOAuthCredentialStore;
  protocolEras: McpProtocolEraStore;
  /**
   * Whether a connect of `config` may negotiate the 2026-07-28 revision.
   * The flag is read at most once per run, and never for SSE, which cannot
   * carry that revision.
   */
  eraNegotiation: (config: RemoteMcpServerConfig) => boolean;
  signal: AbortSignal | undefined;
}

/**
 * One connect, one `tools/list`, one store write, then the session is
 * terminated and the connection closed: the catalog and the warm socket are
 * all this leaves behind. No OAuth driver is attached, so a server that
 * answers 401 fails here and is left to the session that can authenticate.
 * Reports a skip when another session persisted first or the fetched catalog
 * cannot be persisted.
 */
async function warmServer({
  prewarm: { store, cwd, protocolEras, eraNegotiation },
  key,
  serverName,
  config,
  headers,
}: {
  prewarm: Prewarm;
  key: string;
  serverName: string;
  config: RemoteMcpServerConfig;
  headers: Record<string, string> | undefined;
}): Promise<number | McpCatalogPrewarmServerSkipReason> {
  const logger = createMcpLogger('McpCatalogPrewarm', { name: serverName });
  const { client, transport } = await initializeHttpClient({
    serverArgs: {
      name: serverName,
      url: config.url,
      serverIdentity: computeMcpServerIdentity(config),
      headers,
      connectTimeoutMs: config.connectTimeout,
    },
    transportKind:
      config.type === 'sse'
        ? McpRemoteTransport.Sse
        : McpRemoteTransport.StreamableHttp,
    logger,
    clientInfo: getMcpClientInfo(),
    protocolEra: {
      store: protocolEras,
      key: mcpProtocolEraKey({ serverName, config, cwd }),
    },
    eraNegotiation: eraNegotiation(config),
  });
  try {
    const { tools, freshness } = await requestMcpToolList(client, {
      serverName,
      timeoutMs: getMcpListToolsTimeoutMs(),
    });
    // A session may have persisted a newer list while this connected. An
    // ineligible modern listing still reaches write, which removes the file.
    const existing = await store.read(key);
    if (
      existing &&
      (!freshness ||
        (isPersistableMcpFreshness(freshness) &&
          isMcpCatalogFresh(freshness) &&
          existing.freshness !== undefined &&
          existing.freshness.receivedAt > freshness.receivedAt))
    ) {
      return McpCatalogPrewarmServerSkipReason.AlreadyPersisted;
    }
    const persisted = store.write(key, {
      serverName,
      digest: digestMcpCatalog(tools),
      tools,
      freshness,
    });
    return persisted === McpCatalogWriteResult.Persisted
      ? tools.length
      : McpCatalogPrewarmServerSkipReason.NotPersisted;
  } finally {
    // A stateful server would otherwise hold this session until its idle
    // expiry; the session a worker opens next is its own. The SDK sends
    // the DELETE with no timeout, so it gets the connect bound, and close
    // below aborts one still in flight: the transport's abort controller
    // is that request's signal.
    if ('terminateSession' in transport) {
      await withTimeout(
        transport.terminateSession(),
        Math.min(
          config.connectTimeout ?? MCP_SERVER_CONNECT_TIMEOUT_MS,
          MCP_SERVER_CONNECT_TIMEOUT_MS
        )
      ).catch((error: unknown) => {
        logger.warn('Failed to terminate the prewarm MCP session', {
          cause: error,
        });
      });
    }
    await client.close().catch((error: unknown) => {
      logger.warn('Failed to close the prewarm MCP connection', {
        cause: error,
      });
    });
  }
}

async function prewarmServer({
  prewarm,
  serverName,
  config,
  withheld,
}: {
  prewarm: Prewarm;
  serverName: string;
  config: McpServerConfig;
  withheld: McpCatalogPrewarmServerSkipReason | undefined;
}): Promise<McpCatalogPrewarmServerReport> {
  const skipped = (
    reason: McpCatalogPrewarmServerSkipReason
  ): McpCatalogPrewarmServerReport => ({
    serverName,
    outcome: McpCatalogPrewarmServerOutcome.Skipped,
    reason,
  });

  if (withheld !== undefined) {
    return skipped(withheld);
  }
  if (config.type !== 'http' && config.type !== 'sse') {
    return skipped(McpCatalogPrewarmServerSkipReason.Stdio);
  }
  let headers: Record<string, string> | undefined;
  try {
    headers = resolveMcpSecretReferences({
      serverName,
      values: config.headers,
      plugin: config.plugin,
    });
  } catch {
    return skipped(McpCatalogPrewarmServerSkipReason.SecretUnresolved);
  }
  if (await hasPersistedOAuthState(prewarm.oauthStorage, serverName, config)) {
    return skipped(McpCatalogPrewarmServerSkipReason.OAuth);
  }
  const key = mcpCatalogKey({
    scope: prewarm.scope,
    serverName,
    config,
    cwd: prewarm.cwd,
  });
  if ((await prewarm.store.read(key)) !== undefined) {
    return skipped(McpCatalogPrewarmServerSkipReason.AlreadyPersisted);
  }
  if (prewarm.signal?.aborted) {
    return skipped(McpCatalogPrewarmServerSkipReason.Deadline);
  }
  // The reads above are the first awaits since admission was evaluated;
  // nothing is contacted on the strength of a stale verdict. Config equality
  // is the hub's own change test, so an edit the hub would restart a server
  // for is an edit that withdraws this contact.
  const admission = await currentAdmission();
  if (prewarm.signal?.aborted) {
    return skipped(McpCatalogPrewarmServerSkipReason.Deadline);
  }
  if (
    'skipped' in admission ||
    admission.withheld[serverName] !== undefined ||
    !isDeepStrictEqual(admission.servers[serverName], config)
  ) {
    return skipped(McpCatalogPrewarmServerSkipReason.NoLongerAdmitted);
  }

  try {
    const toolCount = await warmServer({
      prewarm,
      key,
      serverName,
      config,
      headers,
    });
    if (typeof toolCount !== 'number') {
      return skipped(toolCount);
    }
    return {
      serverName,
      outcome: McpCatalogPrewarmServerOutcome.Warmed,
      toolCount,
    };
  } catch (error) {
    return {
      serverName,
      outcome: McpCatalogPrewarmServerOutcome.Failed,
      error,
    };
  }
}

/** One record per verdict, so a start that warmed nothing says why. */
function logReport(report: McpCatalogPrewarmReport): void {
  if ('skipped' in report) {
    logInfo('[McpCatalogPrewarm] Skipped', { reason: report.skipped });
    return;
  }
  const warmed: string[] = [];
  const failed: string[] = [];
  for (const server of report.servers) {
    switch (server.outcome) {
      case McpCatalogPrewarmServerOutcome.Warmed:
        warmed.push(server.serverName);
        break;
      case McpCatalogPrewarmServerOutcome.Skipped:
        logInfo('[McpCatalogPrewarm] Left server to the first session', {
          name: server.serverName,
          reason: server.reason,
        });
        break;
      case McpCatalogPrewarmServerOutcome.Failed:
        failed.push(server.serverName);
        logWarn('[McpCatalogPrewarm] Failed to warm server', {
          name: server.serverName,
          cause: server.error,
        });
        break;
      default:
        assertNever(server);
    }
  }
  logInfo('[McpCatalogPrewarm] Complete', {
    userId: report.scope.userId,
    orgId: report.scope.orgId,
    count: report.servers.length,
    mcpServersStarted: warmed,
    mcpServersErrored: failed,
  });
}

async function runPrewarm(
  signal: AbortSignal | undefined,
  counts: McpCatalogPrewarmCounts
): Promise<McpCatalogPrewarmReport> {
  const scope = await resolveMcpCatalogScope();
  if (!scope) {
    return { skipped: McpCatalogPrewarmSkipReason.Unauthenticated };
  }
  const admission = await currentAdmission();
  if ('skipped' in admission) {
    return admission;
  }

  const storageDir = path.join(getFactoryHome(), getFactoryDirName());
  let modernNegotiation: boolean | undefined;
  const prewarm: Prewarm = {
    scope,
    cwd: getAgentWorkingDirectory(),
    store: new McpCatalogStore(storageDir),
    oauthStorage: new McpOAuthCredentialStore(storageDir),
    protocolEras: new McpProtocolEraStore(storageDir),
    eraNegotiation: (config) => {
      if (config.type === 'sse') {
        return false;
      }
      modernNegotiation ??= getFlag(FactoryFeatureFlags.Mcp20260728);
      return modernNegotiation;
    },
    signal,
  };
  const queue = Object.entries(admission.servers).map(
    ([serverName, config], index) => ({ index, serverName, config })
  );
  // Placed by position rather than appended, so the report lists servers in
  // configuration order however their concurrent connects interleave.
  const reports: McpCatalogPrewarmServerReport[] = [];
  const settle = (
    index: number,
    server: McpCatalogPrewarmServerReport
  ): void => {
    reports[index] = server;
    if (server.outcome === McpCatalogPrewarmServerOutcome.Warmed) {
      counts.admitted += 1;
      counts.warmed += 1;
    } else if (server.outcome === McpCatalogPrewarmServerOutcome.Failed) {
      counts.admitted += 1;
      counts.failed += 1;
    }
  };
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { index, serverName, config } = next;
      settle(
        index,
        await prewarmServer({
          prewarm,
          serverName,
          config,
          withheld: admission.withheld[serverName],
        })
      );
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PREWARM_CONCURRENCY, queue.length) }, worker)
  );
  return { scope, servers: reports };
}

/**
 * Connects once to each remote MCP server the daemon's principal is admitted
 * to use, persists its tool catalog under the key the principal's sessions
 * read, and disconnects, so the first session finds a catalog to seed from
 * and a warm socket to its origin. Fills store misses only; a persisted
 * catalog is the sessions' to refresh. Every contact ends in one recorded
 * verdict and never throws past this function; the promise rejects only
 * when an owner read itself fails (settings, trust, credential storage).
 * `signal` is the caller's deadline: servers not yet contacted when it
 * aborts are skipped, and a connect already in flight is bounded by the
 * server's own connect and list timeouts. `counts` is tallied in place as
 * each server settles, so a caller that stops waiting at its deadline still
 * holds the counts gathered by then; a server still in flight at that point
 * is in neither count, and its verdict reaches only the log.
 */
export async function prewarmMcpCatalogs({
  signal,
  counts = { admitted: 0, warmed: 0, failed: 0 },
}: {
  signal?: AbortSignal;
  counts?: McpCatalogPrewarmCounts;
} = {}): Promise<McpCatalogPrewarmReport> {
  const report = await runPrewarm(signal, counts);
  logReport(report);
  return report;
}
