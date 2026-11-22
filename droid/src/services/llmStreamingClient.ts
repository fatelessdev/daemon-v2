/**
 * CLI dependency wiring for the droid-core send-message client.
 *
 * Composes the shared CLI `SendMessagePlatform` with the interactive agent
 * tool catalog. Hosts (the React hook, AgentLoop, prompt-tuning candidate
 * generation) pass plain CLI services / refs through `SendMessageHostDeps`.
 *
 * Also exposes `createOneShotSendMessageClient()` for non-React callers
 * (the compaction `Summarizer` and `SessionTitleGenerator`) so they
 * share the exact same `SendMessagePlatform` + service singletons as
 * the streaming hook.
 */

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logException, logWarn } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';

import {
  buildUnifiedToolsReminder,
  resolveEffectiveToolContext,
} from '@/agent/deferredTools';
import {
  execSelectionMayIncludeConnectorTools,
  generateToolsFromRegistry,
} from '@/agent/tools';
import type { CatalogSnapshotCompleteness } from '@/agent/types';
import { LATE_TOOL_CATALOG_SOURCES } from '@/core/constants';
import type {
  LateToolCatalogSource,
  LateToolCatalogToolNames,
} from '@/core/types';
import { getRuntimeAuthConfig } from '@/environment';
import { applyToolExecutionMode, getNestedToolNames } from '@/repl/bridge';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import { extractReferencedToolNames } from '@/services/deferredTools/reconstructLoadedTools';
import { createCliSendMessageClient } from '@/services/llmStreamingPlatform';
import {
  getMcpService,
  getMcpServiceIfCreated,
} from '@/services/mcp/McpService';
import { createOneShotSendMessageClient as createOneShotClient } from '@/services/oneShotSendMessageClient';
import { getSessionService } from '@/services/SessionService';
import type { CreateOneShotSendMessageClientOptions } from '@/services/types';
import { recordAgentTurnConnectorCatalogResolution } from '@/telemetry/agentTurnMetrics';
import {
  isConnectorConnectivityUnknown,
  isUnifiedToolGatewayActive,
} from '@/tools/executors/client/connectors/connector-gateway';
import { prepareConnectorToolsForTurn } from '@/tools/executors/client/connectors/reminder';
import {
  markDeferredToolsLoadedFromNames,
  setDeferredToolsForSearch,
} from '@/tools/executors/client/tool-search-cli';
import { getTUIToolRegistry } from '@/tools/registry';

import type {
  ResolvedTurnTools,
  SendMessageClient,
  SendMessageHostDeps,
  SendMessagePlatform,
} from '@factory/droid-core/llms/client/types';
import type { LLMToolDescriptor } from '@factory/droid-core/tools/types';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * True exactly when {@link prepareDeferredToolsForTurn} takes the unified
 * catalog branch. Needed alongside the returned reminder text because an
 * empty reminder can still mean the catalog has no tools; that case must run
 * the catalog planner so total catalog loss is announced as a removal update.
 */
export function isUnifiedCatalogTurnActive(): boolean {
  return isUnifiedToolGatewayActive();
}

/** Every source vouched for: the paths that never consult MCP or connectors. */
const COMPLETE_CATALOG_SNAPSHOT: CatalogSnapshotCompleteness = {
  mcp: true,
  connectors: true,
};

/** The connector and MCP names among `names`, by the registry's own source for each. */
function toolNamesBySource(
  names: Iterable<string>
): Record<LateToolCatalogSource, Set<string>> {
  const registry = getTUIToolRegistry();
  const bySource: Record<LateToolCatalogSource, Set<string>> = {
    connector: new Set(),
    mcp: new Set(),
  };
  for (const name of names) {
    const source = registry.getToolByLlmId(name)?.source;
    if (source !== undefined && source !== 'native') {
      bySource[source].add(name);
    }
  }
  return bySource;
}

/**
 * The connector and MCP tool names a built catalog offers, classified by the
 * registry's own source for each descriptor; connectors are null while their
 * connectivity is unknown.
 */
function offeredToolNamesOf(
  tools: readonly LLMToolDescriptor[],
  sessionId: string | null | undefined
): LateToolCatalogToolNames {
  const offered = toolNamesBySource(tools.map(({ spec }) => spec.name));
  return {
    connector: isConnectorConnectivityUnknown(sessionId)
      ? null
      : offered.connector,
    mcp: offered.mcp,
  };
}

/**
 * The tool names the current agent's filtered catalog offers, read through
 * the canonical builder under its normal memo rules: the last turn's context
 * stays open after the turn goes idle, so the catalog is rebuilt only when
 * one of its inputs (registry generation, tool selection, model, session
 * state) has changed since that turn built it; tools a settlement brings into
 * the registry (MCP registration, or the connector reconcile the builder runs
 * first) bump that generation. Use to decide whether a catalog that settled
 * after a turn went idle is worth a request: a source's raw listing can name
 * tools that selection (allowlist, connector-over-MCP dedupe, decomposition
 * gating) keeps out, and only this view says what a request would offer.
 */
export async function offeredToolNamesNow(
  sessionId: string
): Promise<LateToolCatalogToolNames> {
  return offeredToolNamesOf(
    await generateToolsFromRegistry({ sessionId }),
    sessionId
  );
}

/**
 * The tool names an inference request shows the model: the names the turn's
 * catalog reminders advertised (`advertised`, a source null while that
 * source's catalog was unknown to them) plus the tools the request's `tools`
 * array exposes, which are the non-deferred tools and the deferred tools
 * already loaded. A tool that joined the registry between the reminder's
 * build and the request is in neither unless it was loaded: the request's
 * full catalog is recorded for ToolSearch, but the model receives neither
 * that deferred schema nor its name, so a settlement that brings the tool
 * is still news. The provider-native deferred catalog
 * (`midConversationToolChanges`) is left out on purpose: whether an attempt
 * sends it is decided per provider, so counting it could hide a tool the
 * model never saw; the cost of leaving it out is at most the turn's one
 * follow-up for a tool the provider already listed. Synchronous: the tool
 * registry is consulted only for each exposed name's source.
 */
export function offeredToolNamesOfRequest(
  advertised: LateToolCatalogToolNames,
  request: Pick<ResolvedTurnTools, 'tools'>
): LateToolCatalogToolNames {
  const exposed = toolNamesBySource(request.tools.map((tool) => tool.name));
  const offered: Record<LateToolCatalogSource, ReadonlySet<string> | null> = {
    connector: null,
    mcp: null,
  };
  for (const source of LATE_TOOL_CATALOG_SOURCES) {
    const names = advertised[source];
    offered[source] =
      names === null ? null : new Set([...names, ...exposed[source]]);
  }
  return offered;
}

/**
 * Per-turn deferred-tools preparation: builds the unified tool catalog once,
 * rebuilds the session's loaded-deferred-tools set from the durable transcript,
 * and returns the deferred-tools reminder for the turn, how complete the
 * catalog snapshot behind it is, and which connector and MCP tools that
 * snapshot offered (connectors null while their connectivity is unknown).
 * The names come from the descriptors just built, classified by the
 * registry's own source for each, not from a later read of a source that may
 * already have moved on.
 *
 * A source is incomplete while its MCP servers are still connecting or while
 * connector connectivity is unknown — states where a tool's absence means
 * "not visible yet", not "gone" — so the catalog planner suppresses that
 * source's removals rather than announce a transient dip as a real removal.
 *
 * Reconstruction runs first because the loaded set is in-memory and
 * process-scoped: on session resume / MCP reload / sessionId drift it starts
 * empty even though history shows tools as already loaded — stranding the model
 * (it can no longer call a tool it "loaded" and grasps for the wrong gateway).
 * Rebuilding from history each turn keeps already-loaded tools exposed and is
 * idempotent (only marks tools not yet loaded). It is guarded internally so a
 * reconstruction failure never drops the reminder.
 */
export async function prepareDeferredToolsForTurn(
  history: readonly FactoryDroidMessage[],
  sessionId?: string | null,
  turnId?: string
): Promise<{
  reminder: string;
  catalogCompleteness: CatalogSnapshotCompleteness;
  offeredToolNames: LateToolCatalogToolNames;
}> {
  void getMcpService()
    .start()
    .catch((error) => {
      logException(error, '[Agent] Failed to start MCP service for turn');
    });

  if (
    sessionId &&
    turnId &&
    !getRuntimeAuthConfig().airgapEnabled &&
    execSelectionMayIncludeConnectorTools()
  ) {
    const resolution = await prepareConnectorToolsForTurn({
      sessionId,
      turnId,
    });
    recordAgentTurnConnectorCatalogResolution({
      sessionId,
      turnId,
      ...resolution,
    });
  }
  const deferredSessionId =
    sessionId ?? getSessionService().getCurrentSessionId();
  const toolExecutionMode = getEffectiveToolExecutionMode();
  const tools = await generateToolsFromRegistry({ sessionId });
  setDeferredToolsForSearch(deferredSessionId, tools);
  const offeredToolNames = offeredToolNamesOf(tools, sessionId);

  try {
    const referencedNames = extractReferencedToolNames(history);
    if (referencedNames.length > 0) {
      markDeferredToolsLoadedFromNames(
        deferredSessionId,
        tools,
        referencedNames
      );
    }
  } catch (error) {
    logException(error, '[Agent] Failed to reconstruct loaded deferred tools');
  }

  // Outside airgap, connector tools are merged into the deferred catalog (with
  // connector priority) by generateToolsFromRegistry, so this one reminder
  // lists local/MCP/connector tools together with loosened, dynamic-aware
  // wording and is the single tools reminder for the turn.
  // Built from the full catalog (not the shrinking hidden set) so the
  // persisted reminder stays byte-stable as tools load, matching the
  // non-unified path's append-only contract.
  if (isUnifiedToolGatewayActive()) {
    // Completeness of the snapshot just built: MCP is incomplete while the
    // service is missing, unsettled, or has servers connecting; connectors
    // are incomplete when the fetch ran blind (failed with no recorded
    // fallback). Tracked apart so a permanently failed MCP start does not
    // also silence connector removals. The late-catalog feed reads a
    // source's names as unknown under the same tests, so the snapshot a
    // boundary compares against is incomplete exactly where this is.
    const mcpService = getMcpServiceIfCreated();
    if (mcpService?.hasStartFailed()) {
      logWarn(
        '[Agent] Catalog snapshot incomplete: MCP start failed and nothing has retried since; MCP tool removals stay unannounced until the next explicit start (e.g. opening /mcp)'
      );
    }
    return {
      reminder: buildUnifiedToolsReminder(tools, toolExecutionMode),
      catalogCompleteness: {
        mcp: mcpService !== null && mcpService.isStartupSettled(),
        connectors: offeredToolNames.connector !== null,
      },
      offeredToolNames,
    };
  }
  return {
    reminder: resolveEffectiveToolContext({
      allTools: tools,
      loaded: getDeferredToolsService().getLoaded(deferredSessionId),
      toolExecutionMode,
    }).deferredToolsReminder,
    catalogCompleteness: COMPLETE_CATALOG_SNAPSHOT,
    offeredToolNames,
  };
}

export function createLLMStreamingCore(
  deps: SendMessageHostDeps,
  options?: {
    /**
     * Whether a scheduled retry surfaces the user-facing "Retrying the model
     * request..." banner. Defaults to `true` for the agent's own requests
     * (main chat via AgentLoop, compaction); background one-shot callers pass
     * `false`.
     */
    emitLlmRetryStatus?: boolean;
    /** Replaces individual platform members for test and judge harnesses. */
    platformOverrides?: Partial<SendMessagePlatform>;
  }
) {
  const resolveTurnTools: NonNullable<
    SendMessagePlatform['resolveTurnTools']
  > = ({ tools, sessionId, nativeToolChanges }) => {
    const deferredSessionId =
      sessionId ?? getSessionService().getCurrentSessionId();
    setDeferredToolsForSearch(deferredSessionId, tools);
    const loaded = getDeferredToolsService().getLoaded(deferredSessionId);
    const {
      tools: toolsWithCacheControl,
      toolSearchMetrics,
      midConversationToolChanges,
    } = resolveEffectiveToolContext({
      allTools: tools,
      loaded,
      toolExecutionMode: getEffectiveToolExecutionMode(),
      // Daemon addition (deviation row 221): Claude-plan models always get the
      // catalog; the flag still decides for every other model.
      midConversationToolChangesEnabled:
        nativeToolChanges === true ||
        getFlag(FactoryFeatureFlags.MidConversationToolChanges),
    });
    const effectiveMidConversationToolChanges = midConversationToolChanges
      ? {
          ...midConversationToolChanges,
          tools: applyToolExecutionMode({
            allDescriptors: tools,
            resolvedTools: midConversationToolChanges.tools,
          }),
        }
      : undefined;
    const effectiveCatalogToolNames = new Set(
      effectiveMidConversationToolChanges?.tools.map((tool) => tool.name)
    );
    const effectiveDeferredToolNames =
      effectiveMidConversationToolChanges?.deferredToolNames.filter((name) =>
        effectiveCatalogToolNames.has(name)
      ) ?? [];
    const nestedToolNames = getNestedToolNames({
      allDescriptors: tools,
      resolvedTools: toolsWithCacheControl,
    });
    return {
      tools: applyToolExecutionMode({
        allDescriptors: tools,
        resolvedTools: toolsWithCacheControl,
      }),
      nestedToolNames,
      toolSearchMetrics,
      // The catalog is offered only when something is left to defer, the
      // same rule resolveEffectiveToolContext applies before the execution
      // mode narrows the surface; a native search over an empty deferred
      // set would only ever return `tools: []`.
      ...(effectiveMidConversationToolChanges &&
      effectiveDeferredToolNames.length > 0
        ? {
            midConversationToolChanges: {
              ...effectiveMidConversationToolChanges,
              deferredToolNames: effectiveDeferredToolNames,
              loadedToolNames:
                effectiveMidConversationToolChanges.loadedToolNames.filter(
                  (name) => effectiveCatalogToolNames.has(name)
                ),
            },
          }
        : {}),
    };
  };

  return createCliSendMessageClient(deps, {
    emitLlmRetryStatus: options?.emitLlmRetryStatus,
    platformOverrides: {
      generateToolsFromRegistry,
      resolveTurnTools,
      sendsMainAgentTurns: true,
      ...options?.platformOverrides,
    },
  });
}

/**
 * Build a one-shot `SendMessageClient` that reuses the CLI service
 * singletons (no React refs). Used by `Summarizer` and
 * `SessionTitleGenerator` to route their single-turn requests through
 * the same engine as the main chat flow — eliminating the need for a
 * separate `requestTextCompletion` codepath.
 *
 * `messageCallType` (optional) is forwarded on the proxy `x-message-call-type`
 * header (defaulting to `user-created` when absent) and drives the proxy's
 * usage metrics and billing audit records. It is attribution only: the turn is
 * still billed at the model's normal rate (its registry token multiplier),
 * never discounted by call type. This lets background callers run
 * through the standard chat proxy while keeping their spend distinct, instead of
 * standing up a dedicated proxy endpoint just to isolate it.
 *
 * `retryStrategy` (optional) defaults to `NonInteractive`: compaction / title
 * generation runs in the background even on interactive sessions, so the wider
 * retry budget keeps a transient provider hiccup from surfacing to the user
 * mid-turn. Callers that block the foreground (e.g. Droid Shield command
 * classification) should pass `Interactive` for the tighter budget.
 *
 * `emitLlmRetryStatus` (optional, defaults to `false`) controls whether a
 * scheduled retry surfaces the user-facing "Retrying the model request..."
 * banner. One-shot callers are background work (title generation, model
 * routing, command classification) and must stay silent; only compaction
 * (`Summarizer`), which is part of the agent turn, opts in.
 */
export function createOneShotSendMessageClient(
  options?: CreateOneShotSendMessageClientOptions
): SendMessageClient {
  return createOneShotClient(options);
}
