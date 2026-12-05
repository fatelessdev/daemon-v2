import { FACTORY_ROUTER_MODEL_ID } from '@factory/droid-sdk-core/protocol/llm';
import {
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn, Metric, Metrics } from '@factory/logging';
import {
  getModelConfig,
  isCustomModelID,
  isFastModel,
  isRouterModel,
  parseBuiltInModelID,
} from '@factory/utils/llm';

import {
  FactoryRouterUnavailableError,
  RoutingReason,
  buildClassifierSignalsFromHistory,
  buildFallbackDecision,
  withBaseModelFallbacks,
} from '../../model-router';
import { QUALITY_THRESHOLD } from '../../model-router/constants';
import { ModelTransitionSource } from './enums';
import { countImagesInMessage } from './image-limits';

import type {
  ClassifierSignals,
  CandidateModel,
  ConversationMessage,
  ModelOption,
  ModelRouter,
} from '../../model-router';
import type { ModelTransitionDetail, ModelTransitionSlot } from './enums';
import type { ModelRoutingDeps, ResolvedFactoryRouterModel } from './types';
import type { EffectiveFactoryRouterModel } from '@factory/common/session/settings';
import type {
  ConcreteModelID,
  RouterID,
} from '@factory/droid-sdk-core/protocol/llm';
import type {
  ContentBlock,
  FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';

function toConversationRole(role: MessageRole): 'user' | 'assistant' | 'tool' {
  if (role === MessageRole.Assistant) return 'assistant';
  if (role === MessageRole.Tool) return 'tool';
  return 'user';
}

function toConversationContentBlock(
  block: ContentBlock
): ConversationMessage['content'][number] {
  const text = 'text' in block ? block.text : undefined;
  const name = 'name' in block ? block.name : undefined;
  const isError =
    block.type === 'tool_result' && 'isError' in block
      ? block.isError
      : undefined;
  return { type: block.type, text, name, isError };
}

function toConversationMessages(
  history: readonly FactoryDroidMessage[],
  routing: ModelRoutingDeps
): ConversationMessage[] {
  return history.map((m) => ({
    id: m.id,
    role: toConversationRole(m.role),
    visibility: m.visibility,
    // A hook's context keeps its place in the history without its text, so
    // that no signal reads what the hook wrote as the person's message or as
    // system info. Its other blocks reach the acting model like any row's.
    content: Array.isArray(m.content)
      ? (routing.isHookContext(m)
          ? m.content.filter(
              (block) => block.type !== MessageContentBlockType.Text
            )
          : m.content
        ).map(toConversationContentBlock)
      : [],
  }));
}

function countAssistantTurns(history: readonly FactoryDroidMessage[]): number {
  let count = 0;
  for (const m of history) {
    if (m.role === MessageRole.Assistant) count += 1;
  }
  return count;
}

function toResolvedOption(
  effective: ResolvedFactoryRouterModel
): ResolvedFactoryRouterModel {
  return {
    modelId: effective.modelId,
    reasoningEffort: effective.reasoningEffort,
  };
}

function toEffectiveModelOption(
  option: ModelOption
): NonNullable<EffectiveFactoryRouterModel['fallbacks']>[number] {
  return {
    modelId: option.modelId,
    reasoningEffort: option.reasoningEffort,
  };
}

const CUSTOM_MODEL_TELEMETRY_ID = 'custom';

// Router ids (`auto`/`auto-fast`) are bounded selections, not user content;
// manual switches into or out of Auto keep them verbatim.
function toTelemetryModelId(modelId: string): string {
  if (isRouterModel(modelId)) return modelId;
  return parseBuiltInModelID(modelId) ?? CUSTOM_MODEL_TELEMETRY_ID;
}

/**
 * Canonical privacy-safe event for one concrete model transition, emitted by
 * the call site that knows why the model changed. Stateless by design:
 * whether the target actually served traffic is already answered by
 * server-side LLM request telemetry (joined on sessionId + time), and
 * user-defined model ids are replaced with a stable sentinel so no user
 * content enters this event. Router cache invalidations are not re-emitted
 * here; their existing invalidation logs pair with the next `Routed` event.
 */
export function logModelTransition({
  sessionId,
  source,
  detail,
  previousModelId,
  targetModelId,
  slot,
}: {
  sessionId: string | undefined;
  source: ModelTransitionSource;
  /** Bounded sub-cause when `source` is shared by several call paths. */
  detail?: ModelTransitionDetail;
  previousModelId: string | undefined;
  targetModelId: string;
  slot?: ModelTransitionSlot;
}): void {
  if (
    sessionId === undefined ||
    previousModelId === undefined ||
    previousModelId === targetModelId
  ) {
    return;
  }
  logInfo('[Model-Router] Model transition', {
    sessionId,
    source,
    reason: detail,
    previousModelId: toTelemetryModelId(previousModelId),
    modelId: toTelemetryModelId(targetModelId),
    slot,
  });
}

async function classifyAndCache(
  routing: ModelRoutingDeps,
  router: ModelRouter,
  signals: ClassifierSignals,
  reasonOverride?: RoutingReason
): Promise<ResolvedFactoryRouterModel | undefined> {
  const decision = await router.route(signals);
  const primary = decision.options[0];
  if (!primary) return undefined;

  const reason = reasonOverride ?? decision.reason;
  routing.setEffectiveFactoryRouterModel({
    modelId: primary.modelId,
    reasoningEffort: primary.reasoningEffort,
    reason,
    fallbacks: decision.options.slice(1).map(toEffectiveModelOption),
  });

  const hasOrgGuidance = decision.classifierResult.hasCustomGuidance === true;
  // Unset means a pre-fast caller routing the base router; label it as such
  // so auto vs auto-fast decisions stay separable during rollout.
  const routerModelId = signals.routerModelId ?? FACTORY_ROUTER_MODEL_ID;
  Metrics.addToCounter(Metric.ROUTING_DECISION_COUNT, 1, {
    classification: decision.classifierResult.source,
    surface: signals.surface,
    hasOrgGuidance: String(hasOrgGuidance),
    routerModelId,
    // The aggregated product stream strips `classification`; `source` mirrors
    // it through an allowlisted key so the warehouse keeps fallback-share.
    source: decision.classifierResult.source,
    modelId: toTelemetryModelId(primary.modelId),
  });
  Metrics.recordHistogram(
    Metric.ROUTING_CLASSIFIER_LATENCY,
    decision.classifierResult.latencyMs,
    {
      classification: decision.classifierResult.source,
      surface: signals.surface,
      hasOrgGuidance: String(hasOrgGuidance),
      routerModelId,
    }
  );

  logInfo('[Model-Router] Routed', {
    sessionId: decision.sessionId,
    modelId: toTelemetryModelId(primary.modelId),
    // The admin-facing reason as cached, so this log can be checked against
    // the analytics card that reads the same value.
    reason,
    source: decision.classifierResult.source,
    durationMs: decision.classifierResult.latencyMs,
    surface: signals.surface,
    count: signals.turnCount,
    hasImages: signals.hasImages,
    hasFailedToolCalls: signals.hasFailedToolCalls ?? false,
    hasOrgGuidance: String(hasOrgGuidance),
    routerModelId,
    // Route-decision dimensions contain only built-in model ids (custom
    // candidates collapse to a sentinel) and numeric scores, bounded by the
    // configured router pool. They share one generic
    // array as `<scope>=<comma-joined>` entries (the providerRouting*
    // encoding) instead of dedicated LogMetadata fields. Derived views
    // (selected score, threshold margin, why-this-pick, decision ordinals)
    // are computed at query time from these facts rather than logged.
    allowedValues: [
      `eligible=${decision.eligibleCandidateIds.map(toTelemetryModelId).join(',')}`,
      `scores=${decision.classifierResult.scores
        .map(({ modelId, score }) => `${toTelemetryModelId(modelId)}:${score}`)
        .join(',')}`,
      `fallbacks=${decision.options
        .slice(1)
        .map(({ modelId }) => toTelemetryModelId(modelId))
        .join(',')}`,
    ],
    threshold: QUALITY_THRESHOLD,
  });

  return {
    modelId: primary.modelId,
    reasoningEffort: primary.reasoningEffort,
  };
}

/**
 * Walk the effective pool in preference order, using the same candidate
 * metadata as classification. Auto Fast tries each fast variant before its
 * base model. Vision upgrades and outer recovery share capability and policy
 * filtering.
 */
function resolveRouterFallback({
  routing,
  routerModelId,
  requiresVision,
}: {
  routing: ModelRoutingDeps;
  routerModelId: RouterID | undefined;
  requiresVision: boolean;
}): {
  candidate: CandidateModel | undefined;
  candidates: readonly CandidateModel[];
  tierCandidates: readonly CandidateModel[];
} {
  const pool = routing.getCandidates(routerModelId);
  // The pool is already tier-resolved by the host (each slot serves its
  // fast-tier model for `auto-fast`), so the fast safety net only needs
  // base degradation pairs: a policy-blocked or failed fast variant falls
  // through to its base model before recovery moves to the next slot.
  const tierCandidates =
    routerModelId !== undefined && isFastModel(routerModelId)
      ? withBaseModelFallbacks(pool)
      : pool;
  const candidates = tierCandidates.filter(
    (candidate) => !requiresVision || candidate.supportsImages
  );
  return {
    candidates,
    candidate: candidates.find(({ modelId }) =>
      routing.isModelAllowed(modelId)
    ),
    tierCandidates,
  };
}

/**
 * Whether a cached pick cannot read images. The pick's candidate carries the
 * answer; a built-in pick outside the current pool (a rollout change since it
 * was cached) falls back to the registry, and a custom pick outside the pool
 * no longer exists as a candidate, so it is treated as image-blind.
 */
function isImageBlind({
  routing,
  routerModelId,
  modelId,
}: {
  routing: ModelRoutingDeps;
  routerModelId: RouterID | undefined;
  modelId: ConcreteModelID;
}): boolean {
  const candidate = routing
    .getCandidates(routerModelId)
    .find((poolCandidate) => poolCandidate.modelId === modelId);
  if (candidate !== undefined) return !candidate.supportsImages;
  if (isCustomModelID(modelId)) return true;
  return getModelConfig(modelId).noImageSupport === true;
}

/**
 * Persists the fallback so SessionService.getModel reads the same model and
 * reasoning effort the router would have produced — turns "router failed,
 * falling back" into a one-time event instead of a per-turn warn.
 *
 * Only when policy allows no candidate does this throw
 * FactoryRouterUnavailableError. An image turn that no allowed candidate can
 * read falls back to the first allowed one, as buildFallbackDecision does.
 */
function buildRouterFallback(args: {
  routing: ModelRoutingDeps;
  reason: string;
  routerModelId?: RouterID;
  requiresVision: boolean;
}): ResolvedFactoryRouterModel {
  const { routing, reason, routerModelId, requiresVision } = args;
  let { candidate, candidates } = resolveRouterFallback({
    routing,
    routerModelId,
    requiresVision,
  });
  if (candidate === undefined && requiresVision) {
    ({ candidate, candidates } = resolveRouterFallback({
      routing,
      routerModelId,
      requiresVision: false,
    }));
  }
  if (candidate === undefined) {
    throw new FactoryRouterUnavailableError(
      'No Auto Model fallback candidate is available for this message',
      {
        reason,
        hasImages: requiresVision,
        fallbackModelId:
          candidates[0] === undefined
            ? undefined
            : toTelemetryModelId(candidates[0].modelId),
        state: candidates
          .map(({ modelId }) => toTelemetryModelId(modelId))
          .join(' -> '),
      }
    );
  }
  const fallback = toResolvedOption(candidate);
  if (routing.getEffectiveFactoryRouterModel() === undefined) {
    routing.setEffectiveFactoryRouterModel({
      ...fallback,
      reason: RoutingReason.Default,
      // `candidates` already honors vision; keep the allowed ones after the
      // pick so a failure of the safety net can still rotate.
      fallbacks: buildFallbackDecision({
        rationale: reason,
        candidates: candidates.filter(({ modelId }) =>
          routing.isModelAllowed(modelId)
        ),
      })
        .options.slice(1)
        .map(toEffectiveModelOption),
    });
  }
  return fallback;
}

/**
 *   image present on a non-vision pick → vision-capable fallback or re-route
 *   cached pick still allowed         → return cached
 *   cached pick now blocked           → invalidate + re-route
 *   no cache yet                      → classify, cache, return
 *   classifier hard-fails             → throw FactoryRouterUnavailableError
 *   classifier transient error        → policy-checked model fallback
 */
export async function resolveFactoryRouterModelForMessage({
  routing,
  conversationHistory,
  sessionId,
  routerModelId,
  conversationSummary,
  summarySuffixStart = 0,
}: {
  routing: ModelRoutingDeps;
  conversationHistory: readonly FactoryDroidMessage[];
  sessionId: string;
  /** Configured router id (`auto` / `auto-fast`); fallbacks honor its fast choice. */
  routerModelId?: RouterID;
  /**
   * Compaction boundary (see `ClassifierSignalsInput`): the classifier reads
   * the summary the model reads, and only images the model can still see (at
   * or after `summarySuffixStart`) count as image input.
   */
  conversationSummary?: string;
  summarySuffixStart?: number;
}): Promise<ResolvedFactoryRouterModel> {
  let suffixHasImages: boolean | undefined;
  const hasImages = (): boolean => {
    if (suffixHasImages !== undefined) return suffixHasImages;
    suffixHasImages = false;
    for (const [index, message] of conversationHistory.entries()) {
      if (index < summarySuffixStart) continue;
      if (countImagesInMessage(message) > 0) {
        suffixHasImages = true;
        break;
      }
    }
    return suffixHasImages;
  };
  // Cache hit. Revalidate against current policy first — orgs can flip model
  // access mid-session, and a stale cached pick must not outlive the policy
  // that allowed it. The isModelAllowed check also gates the getModelConfig
  // lookup below, so a persisted-but-unknown id (e.g. a model removed by a
  // rollout) is cleared and re-routed instead of throwing.
  const cached = routing.getEffectiveFactoryRouterModel();
  let reroutedByPolicy = false;
  if (cached !== undefined) {
    if (!routing.isModelAllowed(cached.modelId)) {
      logInfo(
        '[Model-Router] Cached Router pick no longer allowed; re-routing',
        {
          sessionId,
          previousModelId: toTelemetryModelId(cached.modelId),
        }
      );
      reroutedByPolicy = true;
    } else {
      const requiresVisionUpgrade =
        isImageBlind({ routing, routerModelId, modelId: cached.modelId }) &&
        hasImages();
      if (!requiresVisionUpgrade) return toResolvedOption(cached);

      // Prefer the deterministic vision fallback. If rollout or policy blocks
      // every eligible tier, re-run the image-aware classifier instead of
      // dropping image input. While the pick is still in a pool where no
      // allowed candidate reads images, a re-route can only land on another
      // image-blind pick, so keep it instead of reclassifying every request;
      // a pick the pool no longer holds re-routes, so an emptied pool can
      // report Auto Model unavailable.
      const { candidate, candidates, tierCandidates } = resolveRouterFallback({
        routing,
        routerModelId,
        requiresVision: true,
      });
      if (
        candidate === undefined &&
        tierCandidates.some(({ modelId }) => modelId === cached.modelId)
      ) {
        return toResolvedOption(cached);
      }
      if (candidate !== undefined) {
        const upgraded = toResolvedOption(candidate);
        routing.setEffectiveFactoryRouterModel({
          ...upgraded,
          reason: RoutingReason.VisionRequired,
        });
        logModelTransition({
          sessionId,
          source: ModelTransitionSource.Vision,
          previousModelId: cached.modelId,
          targetModelId: upgraded.modelId,
        });
        return upgraded;
      }

      logInfo(
        '[Model-Router] Vision fallback unavailable for image input; re-routing',
        {
          sessionId,
          previousModelId: toTelemetryModelId(cached.modelId),
          allowedValues: candidates.map(({ modelId }) =>
            toTelemetryModelId(modelId)
          ),
        }
      );
    }
    routing.clearEffectiveFactoryRouterModel();
  }

  const built = buildClassifierSignalsFromHistory({
    conversationHistory: toConversationMessages(conversationHistory, routing),
    surface: routing.getSurface(),
    isSubAgent: routing.isSubAgentSession(),
    turnNumber: countAssistantTurns(conversationHistory),
    sessionId,
    routerModelId,
    conversationSummary,
    summarySuffixStart,
  });
  // The converted messages drop tool-result content, but an image a tool
  // returned reaches the model too; read images the way cached upgrades do.
  const signals: ClassifierSignals = { ...built, hasImages: hasImages() };

  const buildClassifierFallback = (): ResolvedFactoryRouterModel =>
    buildRouterFallback({
      routing,
      reason:
        'Auto Model classifier failed and no candidate produced a decision',
      routerModelId,
      requiresVision: hasImages(),
    });

  try {
    // The classifier explains a new pick on its own terms, but after a policy
    // re-route the admin asked why the session moved: policy did that,
    // whatever it landed on.
    const routed = await classifyAndCache(
      routing,
      routing.getRouter(),
      signals,
      reroutedByPolicy ? RoutingReason.OrgPolicy : undefined
    );
    if (routed) return routed;
    return buildClassifierFallback();
  } catch (error) {
    // Hard failures (no allowed candidate) bubble up so the engine
    // can surface a user-facing error instead of silently routing
    // around the policy.
    if (error instanceof FactoryRouterUnavailableError) {
      throw error;
    }
    const fallback = buildClassifierFallback();
    logWarn('[Model-Router] Classifier failed; using configured safety net', {
      cause: error,
    });
    return fallback;
  }
}
