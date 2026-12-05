import { RetryStrategy } from '@factory/droid-core/llms/client/enums';
import { createLlmClients } from '@factory/droid-core/llms/client/llmClients';
import {
  ContextMapBlockKind,
  type ContextMap,
  type ContextMapBlock,
  type GetContextBreakdownResult,
} from '@factory/droid-sdk-core/protocol/droid';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logWarnOnce } from '@factory/logging';
import { approxTokensFromChars } from '@factory/utils/llm';

import {
  loadLastSummaryMetas,
  toLastSummaryMeta,
} from '@/hooks/compaction/summaryMeta';
import type { LastSummaryMeta } from '@/hooks/compaction/types';
import { previewSessionOutputStylePrompt } from '@/hooks/outputStyles';
import { getTuiModelConfig } from '@/models/config';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import {
  blockTokens,
  categoriesFromMap,
  mapTokens,
  measureConversation,
  systemPromptBlocks,
  toBlock,
} from '@/services/contextMap';
import {
  ConversationStateManager,
  getConversationStateManager,
} from '@/services/ConversationStateManager';
import { getDroidLoaderSingleton } from '@/services/droids/CustomDroidRegistry';
import { createLLMStreamingCore } from '@/services/llmStreamingClient';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getAllSkills } from '@/skills/builtin';
import {
  measureDroidDescriptionChars,
  measureSkillEntryChars,
  measureToolContext,
} from '@/utils/contextMeasurement';
import {
  computeContextUsageRatio,
  computeLastCallCompactionTokens,
} from '@/utils/contextUsage';
import { previewSessionPersonalInstructions } from '@/utils/systemInfo';
import type { CompactionPair, MeasuredPart } from '@/utils/types';

import type { CustomDroid, Skill } from '@factory/common/settings';
import type { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';

const asItems = (parts: readonly MeasuredPart[]) =>
  parts.map(({ name, chars }) => ({ label: name, chars }));

// Kept per compaction and tool mode: the transcript is fixed per compaction,
// and its model-visible projection follows the effective tool mode, which a
// model switch or a Script-worker fallback changes.
let compactionPair:
  | {
      summaryId: string;
      toolExecutionMode: ToolExecutionMode;
      pair: Promise<CompactionPair>;
    }
  | undefined;

/**
 * The requests compaction `latest` replaced and produced, from the
 * transcript, as the model sees them under `toolExecutionMode`.
 */
function loadCompactionPair(
  latest: LastSummaryMeta,
  toolExecutionMode: ToolExecutionMode
): Promise<CompactionPair> {
  if (
    compactionPair?.summaryId === latest.id &&
    compactionPair.toolExecutionMode === toolExecutionMode
  )
    return compactionPair.pair;
  const slot = {
    summaryId: latest.id,
    toolExecutionMode,
    pair: getSessionService()
      .loadTranscriptAtCompaction(latest)
      .then(({ messages, previous: event }): CompactionPair => {
        const previous = event && toLastSummaryMeta(event);
        return {
          replaced: ConversationStateManager.resumedRequestSource(
            messages,
            previous,
            toolExecutionMode
          ),
          produced: ConversationStateManager.resumedRequestSource(
            messages,
            latest,
            toolExecutionMode
          ),
        };
      }),
  };
  compactionPair = slot;
  // A read that failed is not the window; the next refresh reads again.
  slot.pair.catch(() => {
    if (compactionPair === slot) compactionPair = undefined;
  });
  return slot.pair;
}

/**
 * The next request's system message block texts, built by the engine the
 * agent loop sends through: a side chat's pinned prefix as it stands,
 * otherwise the prompt for the session's model and tools under
 * `systemPromptOverride`. The output style and personal instructions are
 * previewed, so measuring never freezes them before the first request.
 */
async function readSystemPromptBlocks(
  systemPromptOverride: string | undefined
): Promise<string[]> {
  const engine = createLLMStreamingCore({
    llmClientsRef: { current: createLlmClients() },
    abortControllerRef: { current: null },
    getSystemPromptOverride: () => systemPromptOverride,
    getOutputStylePrompt: previewSessionOutputStylePrompt,
    getPersonalInstructions: previewSessionPersonalInstructions,
    session: getSessionService(),
    settings: getSettingsService(),
    getRetryStrategy: () => RetryStrategy.NoRetry,
  });
  try {
    const blocks = await engine.createSystemMessage(
      getSessionService().getCurrentSessionId()
    );
    return blocks.map((block) => block.text);
  } catch (error) {
    logWarnOnce(
      'contextBreakdown:systemPrompt',
      '[contextBreakdown] Failed to build the system prompt; measuring none',
      { cause: error }
    );
    return [];
  }
}

/**
 * Measures every part of the window the next call would send, as map blocks:
 * the system prompt under the runner's `systemPromptOverride` and the tool
 * specs, both as the request builds them, custom agents, and the
 * conversation relative to the latest compaction, which is read and anchored
 * as the agent loop reads it before each turn, so the map attaches the
 * summary the next request will, where the request resolves it.
 *
 * A system prompt, tool, or agent listing that fails to load measures as
 * empty and warns once per process: the open `/context` pane re-measures
 * every refresh, so a lasting failure would otherwise log on every tick. The
 * compaction is different: a summary or a before view that cannot be read is
 * not an absent one, so its failure is the map's, and the pane reports it.
 */
export async function measureContextMap(
  systemPromptOverride: string | undefined
): Promise<{ map: ContextMap; droids: CustomDroid[] }> {
  const [systemPrompt, toolContext, droids, { latest }] = await Promise.all([
    readSystemPromptBlocks(systemPromptOverride),
    measureToolContext(),
    getDroidLoaderSingleton()
      .loadAllDroids()
      .catch((error: unknown): CustomDroid[] => {
        logWarnOnce(
          'contextBreakdown:droids',
          '[contextBreakdown] Failed to load custom droids; measuring none',
          { cause: error }
        );
        return [];
      }),
    loadLastSummaryMetas(getSessionService()),
  ]);
  // Read once: the mode can change during the transcript read, and the
  // comparison must project under the one the current window used.
  const toolExecutionMode = getEffectiveToolExecutionMode();
  const next = getConversationStateManager().requestSource(
    latest,
    toolExecutionMode
  );
  const conversation = measureConversation({
    history: next.history,
    latest: next.summary,
    compaction: latest && (await loadCompactionPair(latest, toolExecutionMode)),
  });

  const blocks = [
    ...systemPromptBlocks(systemPrompt),
    toBlock({
      id: ContextMapBlockKind.Tools,
      label: 'Tools',
      kind: ContextMapBlockKind.Tools,
      items: asItems(toolContext.tools),
    }),
    ...toolContext.mcpServers.map((server) =>
      toBlock({
        id: `${ContextMapBlockKind.Mcp}:${server.name}`,
        label: server.name,
        kind: ContextMapBlockKind.Mcp,
        items: asItems(server.tools),
      })
    ),
    ...conversation.blocks,
  ].filter((block): block is ContextMapBlock => block !== undefined);

  return {
    map: {
      blocks,
      ...(conversation.compaction
        ? { compaction: conversation.compaction }
        : {}),
    },
    droids,
  };
}

/**
 * Builds the canonical latest-call compaction count plus the estimated
 * context map rendered by `/context`; the category totals are derived from
 * the map. Returns structured data for serialization over the daemon protocol.
 *
 * Operates against the active session controlled by SessionService; the daemon
 * routes per-session calls by selecting the matching DroidClient before this
 * function is invoked, so no sessionId argument is needed here. The runner
 * passes the system prompt override it gives the agent loop, which no session
 * service holds.
 */
export async function buildContextBreakdown(
  systemPromptOverride: string | undefined
): Promise<GetContextBreakdownResult> {
  const sessionService = getSessionService();
  const modelSetting = sessionService.getModel();
  const modelConfig = getTuiModelConfig(modelSetting);
  const modelId = modelConfig.id ?? modelSetting;
  const modelDisplayName = modelConfig.displayName ?? modelSetting;

  // A custom model's config id is its upstream name, which neither finds the
  // model's declared window nor stays out of the built-in registry. The
  // session's own id is the key every other context meter uses.
  const contextBudget = getSettingsService().getCompactionTokenLimitForModel(
    modelConfig.isCustom ? modelSetting : modelId
  );
  const lastCallCompactionTokens = computeLastCallCompactionTokens(
    sessionService.getLastCallTokenUsage()
  );
  const contextUsageRatio = computeContextUsageRatio(
    sessionService.getLastCallContextTokens(),
    contextBudget
  );

  const [{ map, droids }, skills] = await Promise.all([
    measureContextMap(systemPromptOverride),
    getAllSkills({ validOnly: true })
      .then((all) => all.filter((s) => s.location !== SkillLocation.Builtin))
      .catch((error: unknown): Skill[] => {
        logWarnOnce(
          'contextBreakdown:skills',
          '[contextBreakdown] Failed to load skills; measuring none',
          { cause: error }
        );
        return [];
      }),
  ]);

  const usedTokens = mapTokens(map.blocks);

  return {
    modelId,
    modelDisplayName,
    contextBudget,
    ...(lastCallCompactionTokens > 0 ? { lastCallCompactionTokens } : {}),
    ...(contextUsageRatio !== undefined && { contextUsageRatio }),
    usedTokens,
    freeTokens: Math.max(0, contextBudget - usedTokens),
    categories: categoriesFromMap(map.blocks),
    skills: skills.map((skill) => ({
      name: skill.metadata.name,
      location: skill.location,
      tokens: approxTokensFromChars(measureSkillEntryChars(skill)),
    })),
    mcpServers: map.blocks
      .filter((block) => block.kind === ContextMapBlockKind.Mcp)
      .map((block) => ({
        name: block.label,
        toolCount: block.items.length,
        tokens: blockTokens(block),
      })),
    droids: droids.map((droid) => ({
      name: droid.metadata.name,
      location: droid.location,
      tokens: approxTokensFromChars(measureDroidDescriptionChars(droid)),
    })),
    map,
  };
}
