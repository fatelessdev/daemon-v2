import fs from 'fs';

import { BackendRoute } from '@factory/common/api/backend';
import {
  LOCAL_SIGNALS_CLASSIFICATION_CALL_TYPE,
  LOCAL_SIGNALS_MESSAGE_MAX_CHARS,
  LocalSignalsCoverageResponseSchema,
} from '@factory/common/api/v0/local-signals';
import {
  convertMessageEventToFactoryDroidMessage,
  SessionListingMessageEventSchema,
} from '@factory/common/session';
import {
  sendCompletion,
  sendCompletionOverPrefix,
} from '@factory/droid-core/llms/client/sendMessage';
import { extractHttpStatus } from '@factory/droid-core/llms/errors';
import {
  ApiProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import { logInfo, logWarn, Metrics, type LogMetadata } from '@factory/logging';
import { FetchError, MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import {
  getLLMConfig,
  parseBuiltInModelID,
  resolveModelId as resolveBuiltInModelId,
} from '@factory/utils/llm';
import { computeWindowMetrics } from '@factory/utils/messages';
import {
  isSessionCloudSyncExcluded,
  parseSessionJsonlLine,
} from '@factory/utils/session';
import {
  clampClassifierTranscript,
  getRubricTranscriptPolicy,
  serializeClassifierWindow,
} from '@factory/utils/signals';

import { BackendClient } from '@/api/BackendClient';
import { parsePairedClassificationOutput } from '@/services/local-signals/buildClassification';
import { getFreshChatPrefixSnapshot } from '@/services/local-signals/chatPrefixCacheContext';
import {
  CHAT_PREFIX_SNAPSHOT_MAX_AGE_MS,
  DEFAULT_VARIANT,
  LOCAL_SIGNALS_TRIGGER_DEFINITIONS,
  PAIRED_COMPACTION_VARIANT,
} from '@/services/local-signals/constants';
import {
  type ClassifierSkipReason,
  LocalSignalsTriggerWindow,
} from '@/services/local-signals/enums';
import {
  isLocalSignalsClassificationEnabled,
  isLocalSignalsRubricEnabled,
  isLocalSignalsRubricTargeted,
  isLocalSignalsTriggerSupported,
  resolveClassifierModel,
  resolveClassifierRubricVariant,
  resolveRubricMultipleArtifacts,
  resolveRubricToolPayloads,
  withIssueTrackerContext,
} from '@/services/local-signals/model';
import {
  buildPairedCompactionReuseInstruction,
  buildRubricReuseInstruction,
  buildRubricSystemPrompt,
  resolveRubricSet,
} from '@/services/local-signals/rubric';
import type {
  ChatPrefixSnapshot,
  ClassifierModelResolution,
  LocalSignalsRubric,
  LocalSignalsRubricSet,
} from '@/services/local-signals/types';
import {
  readClassifiedWatermark,
  writeClassifiedWatermark,
} from '@/services/local-signals/watermarkStore';
import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';
import { getSessionService } from '@/services/SessionService';
import { SESSION_END_LISTENER_TIMEOUT_MS } from '@/utils/constants';
import type { ResolveModelResult } from '@/utils/modelResolution/types';

import type {
  PersistLocalSignalsRequest,
  LocalSignalsClassificationUnion,
  LocalSignalsTriggerReason,
  LocalSignalsWindowMetrics,
} from '@factory/common/api/v0/local-signals';
import type { SendCompletionResult } from '@factory/droid-core/llms/client/types';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { LocalSignalsRubricPassOptions } from '@factory/utils/signals';

/** Classification path label for per-rubric spend/latency metrics. */
type ClassifyPath = 'reuse' | 'oneshot';

interface ClassifyParams {
  sessionId: string;
  messages: FactoryDroidMessage[];
  triggerReason: LocalSignalsTriggerReason;
}

interface ClassifyExecutionParams extends ClassifyParams {
  /** Carries a `skipReason` instead of a model when none is available. */
  getClassifierModel: () => Promise<ClassifierModelResolution>;
}

/**
 * Abort fire-and-forget classify/persist calls so they can't hang forever.
 * Covers classify + persist combined; sized well above observed classify
 * latency (~15s on mid-size sessions) so large contexts still finish, while
 * staying under the proxy route's 120s maxDuration.
 */
const LOCAL_SIGNALS_REQUEST_TIMEOUT_MS = 90_000;

/**
 * Bound on the server coverage read that runs before a session's first pass;
 * past it the pass falls back to the local watermark alone.
 */
const LOCAL_SIGNALS_COVERAGE_TIMEOUT_MS = 10_000;

/**
 * A session's server coverage is re-read when its previous pass in this
 * process is older than this. The engine only classifies a session once it
 * has been quiet for its recency guard, so a session that keeps passing
 * cannot have gained server coverage behind this process's back; one that
 * resumes after a long idle (a terminal left open overnight) can, and reading
 * once per process would re-classify what the engine covered meanwhile.
 */
const LOCAL_SIGNALS_COVERAGE_REFRESH_MS = 60 * 60 * 1000;

/**
 * Answer-token budget for the classifier turn. The engine adds reasoning
 * headroom on top (one-shot completions minimize reasoning effort), so this
 * only bounds the JSON result, which is comfortably under 2k tokens.
 */
const LOCAL_SIGNALS_CLASSIFY_MAX_OUTPUT_TOKENS = 2048;
const LOCAL_SIGNALS_PAIRED_MAX_OUTPUT_TOKENS = 4096;
const LOCAL_SIGNALS_REASONING_HEADROOM_TOKENS = 8192;

/**
 * Local-signals telemetry is Factory-internal instrumentation about a
 * background process, not about the user's own activity, so none of it may
 * land in the customer-readable local log file - remote telemetry only.
 */
const LOCAL_SIGNALS_METRIC_OPTIONS = { skipDiskLogging: true } as const;

type LocalSignalsMessageRange = PersistLocalSignalsRequest['messageRange'];

interface PreparedRubricPass {
  sessionId: string;
  rubric: LocalSignalsRubric;
  set: LocalSignalsRubricSet;
  /**
   * Resolved once per pass so the prompt and the parse of its answer agree
   * even if the org config changes while the request is in flight.
   */
  options: LocalSignalsRubricPassOptions;
  triggerReason: LocalSignalsTriggerReason;
  serialized: string;
  serializedTruncated: boolean;
  messageRange: LocalSignalsMessageRange;
  windowMetrics: LocalSignalsWindowMetrics;
  startedAt: number;
  hasConcreteMessageIds: boolean;
  getClassifierModel: ClassifyExecutionParams['getClassifierModel'];
  reuseSnapshot?: ChatPrefixSnapshot;
  watermark?: {
    /** Sidecar entry: the rubric id, or a trigger-scoped id (see prepare). */
    id: string;
    key: string;
    previous: string | undefined;
    reserved: string;
  };
}

/**
 * Returns only the messages added since the last classified message, so each
 * pass scores a fresh, non-overlapping window (e.g. classify 1-5, then 6-10)
 * rather than re-classifying the whole conversation every trigger. An empty
 * result means nothing new has happened since the previous pass. Falls back to
 * the full window when the watermark is absent or no longer present (e.g. the
 * history was compacted/replaced), so a range is never silently dropped.
 */
function sliceUnclassifiedTail(
  messages: FactoryDroidMessage[],
  watermarkId: string | undefined
): FactoryDroidMessage[] {
  if (!watermarkId) return messages;
  const idx = messages.findIndex((message) => message.id === watermarkId);
  if (idx === -1) return messages;
  return messages.slice(idx + 1);
}

/**
 * The furthest message in `messages` past `watermarkId` whose id ends a slice
 * the server already holds a result for, or undefined when none does. A
 * watermark absent from `messages` counts as before the start, so coverage
 * still applies after the local history was compacted or replaced.
 */
function furthestCoveredMessageId(
  messages: FactoryDroidMessage[],
  watermarkId: string | undefined,
  coveredEndIds: ReadonlySet<string> | undefined
): string | undefined {
  if (!coveredEndIds || coveredEndIds.size === 0) return undefined;
  const watermarkIndex =
    watermarkId === undefined
      ? -1
      : messages.findIndex((message) => message.id === watermarkId);
  for (let index = messages.length - 1; index > watermarkIndex; index--) {
    const id = messages[index]?.id;
    if (id !== undefined && coveredEndIds.has(id)) return id;
  }
  return undefined;
}

/** In-memory watermark key: distinct incremental rubrics dedup independently. */
function watermarkKey(sessionId: string, rubricId: string): string {
  return `${sessionId}::${rubricId}`;
}

/**
 * Clamp the classifier answer-token budget to a BYOK custom model's advertised
 * ceiling so it runs regardless of which model the pass targets. Shared by the
 * reuse and one-shot arms so their ceiling logic cannot drift; the droid-core
 * engine still applies its own caps, this only narrows.
 */
function clampClassifyMaxOutputTokens(
  customModel: { maxOutputTokens?: number } | null | undefined
): number {
  const ceiling = customModel?.maxOutputTokens;
  return ceiling
    ? Math.min(LOCAL_SIGNALS_CLASSIFY_MAX_OUTPUT_TOKENS, ceiling)
    : LOCAL_SIGNALS_CLASSIFY_MAX_OUTPUT_TOKENS;
}

function supportsPairedOutput(resolved: ResolveModelResult): boolean {
  if (!resolved.exists) return false;
  if (resolved.customModel) {
    const ceiling = resolved.customModel.maxOutputTokens;
    return (
      ceiling !== undefined &&
      ceiling >=
        LOCAL_SIGNALS_PAIRED_MAX_OUTPUT_TOKENS +
          LOCAL_SIGNALS_REASONING_HEADROOM_TOKENS
    );
  }
  const builtInModelId = resolveBuiltInModelId(resolved.modelId);
  if (!builtInModelId) return false;
  const config = getLLMConfig({ modelId: builtInModelId });
  const effort = Object.values(ReasoningEffort).find((candidate) =>
    config.reasoningEffort.supported.includes(candidate)
  );
  if (!effort) return false;
  const reasoningHeadroom =
    effort === ReasoningEffort.Off || effort === ReasoningEffort.None
      ? 0
      : LOCAL_SIGNALS_REASONING_HEADROOM_TOKENS;
  return (
    config.contextLimits(effort).maxOutputTokens >=
    LOCAL_SIGNALS_PAIRED_MAX_OUTPUT_TOKENS + reasoningHeadroom
  );
}

function getMatchingReuseSnapshot(
  snapshot: ChatPrefixSnapshot | undefined,
  classifierModel: ResolveModelResult
): ChatPrefixSnapshot | undefined {
  return snapshot?.modelId === classifierModel.modelId ? snapshot : undefined;
}

/**
 * Sentinel shown for legend entries that are not real conversation events
 * (injected reminders, the compaction summary). The model is told never to
 * cite these, keeping `relatedEventIds` restricted to session ids.
 */
const NON_CITABLE_LEGEND_MARKER = '(injected context - not citable)';

function buildMessageIdLegend(
  messages: ReadonlyArray<{ id: string; role: string }>,
  citableMessageIds: ReadonlySet<string>
): string {
  const lines = messages
    .map((message, index) => {
      const label = citableMessageIds.has(message.id)
        ? message.id
        : NON_CITABLE_LEGEND_MARKER;
      return `[${index + 1}] ${message.role} — ${label}`;
    })
    .join('\n');
  return `## Message id reference

The transcript above is NOT prefixed with inline [id=...] markers. It has ${messages.length} messages; counting from the top, the Nth message maps to the entry at position [N] below. Entries marked "${NON_CITABLE_LEGEND_MARKER}" are injected context, not conversation events - never cite those. Populate relatedEventIds using only the real ids listed below, and never invent ids:
${lines}`;
}

/**
 * The trailing instruction for a reuse pass. For rubrics that cite per-message
 * ids (friction), append an ordinal→id legend: the reused prefix carries the
 * real messages (no inline `[id=...]` markers), so the model maps the Nth
 * message above to the Nth entry here. The legend enumerates every prefix
 * message (so ordinals line up with what the model sees) but exposes a citable
 * id only for real conversation events - the same id universe the one-shot path
 * serializes - so `relatedEventIds` are consistent across triggers. Intent-style
 * rubrics need no legend.
 */
function buildReuseInstruction(
  rubric: LocalSignalsRubric,
  snapshot: ChatPrefixSnapshot,
  options: LocalSignalsRubricPassOptions
): string {
  let base = buildRubricReuseInstruction(rubric, options);
  if (getRubricTranscriptPolicy(rubric.rubricId).issueTrackerContext) {
    base = withIssueTrackerContext(base);
  }
  if (!rubric.serializeWithMessageIds) return base;
  return `${base}\n\n${buildMessageIdLegend(snapshot.preparedHistory, snapshot.citableMessageIds)}`;
}

function buildPairedReuseInstruction({
  friction,
  expertise,
  snapshot,
}: {
  friction: LocalSignalsRubric;
  expertise: LocalSignalsRubric;
  snapshot: ChatPrefixSnapshot;
}): string {
  return `${buildPairedCompactionReuseInstruction({
    friction,
    expertise,
  })}\n\n${buildMessageIdLegend(snapshot.preparedHistory, snapshot.citableMessageIds)}`;
}

function snapshotMatchesRange(
  snapshot: ChatPrefixSnapshot,
  range: LocalSignalsMessageRange
): boolean {
  const citableMessages = snapshot.preparedHistory.filter((message) =>
    snapshot.citableMessageIds.has(message.id)
  );
  return (
    citableMessages.length === range.messageCount &&
    citableMessages[0]?.id === range.startMessageId &&
    citableMessages[citableMessages.length - 1]?.id === range.endMessageId
  );
}

/**
 * Client-side LocalSignals. On certain triggers it serializes the current
 * context window and runs a one-shot classification per applicable rubric
 * through the standard LLM proxy (same engine as chat, billed as
 * `local-signals-classification` via the `x-message-call-type` header), then
 * persists each rubric's structured result under its own doc. Fully isolated
 * from the chat thread: the classifier turn is a `sendCompletion` one-shot, so
 * it is never persisted to the session store, rendered, or fed into compaction.
 * Own AbortController per pass, fire-and-forget.
 */
export class LocalSignalsService {
  private logPass(
    prepared: Pick<
      PreparedRubricPass,
      'sessionId' | 'rubric' | 'triggerReason' | 'startedAt'
    >,
    stage: 'eligibility' | 'classify' | 'parse' | 'persist',
    outcome:
      | 'eligible'
      | 'covered'
      | 'success'
      | 'failed'
      | 'skipped'
      | 'fallback'
      | 'timeout',
    metadata: LogMetadata = {}
  ): void {
    logInfo(
      '[LocalSignals] pass',
      {
        type: 'local-signals',
        source: 'live',
        sessionId: prepared.sessionId,
        rubricId: prepared.rubric.rubricId,
        reason: prepared.triggerReason,
        stage,
        outcome,
        durationMs: Date.now() - prepared.startedAt,
        ...metadata,
      },
      LOCAL_SIGNALS_METRIC_OPTIONS
    );
  }

  /**
   * Per (session, rubric) id of the last message that rubric has classified.
   * Incremental rubrics slice the tail added since this watermark; whole-window
   * rubrics (e.g. friction) compare against it to skip a window they already
   * classified (so friction never re-runs on the same compaction). Keyed by
   * rubric so distinct rubrics don't starve each other's dedup.
   */
  private readonly lastClassifiedMessageId = new Map<string, string>();

  /**
   * De-dupes the one-time watermark hydration per (session, rubric) per
   * process: the in-memory `lastClassifiedMessageId` is empty after a resume,
   * so we seed it once from the local sidecar file before the first incremental
   * pass.
   */
  private readonly watermarkHydration = new Map<string, Promise<void>>();

  /**
   * Per session, the end message ids the server already holds a result for,
   * per rubric: live passes from any machine, Signals Async, and the fork
   * parent. Read once per session per process, and again after the session
   * sat idle for {@link LOCAL_SIGNALS_COVERAGE_REFRESH_MS}; it moves the
   * watermark past slices this process has no local record of, so a resumed,
   * forked, or async-classified session is not classified again. A failed
   * read yields no coverage and leaves the local watermark in charge.
   */
  private readonly serverCoverage = new Map<
    string,
    {
      coverage: Promise<ReadonlyMap<string, ReadonlySet<string>>>;
      lastPassAt: number;
    }
  >();

  /** Fire-and-forget entry point. Never throws into the caller. */
  public trigger(params: ClassifyParams): void {
    void this.run(params);
  }

  /** Awaitable {@link trigger}: settles once every pass has. Never rejects. */
  public async run(params: ClassifyParams): Promise<void> {
    try {
      await this.classifyAndPersist(params);
    } catch (error) {
      logWarn(
        '[LocalSignals] trigger failed',
        {
          type: 'local-signals',
          source: 'live',
          stage: 'classify',
          outcome: 'failed',
          sessionId: params.sessionId,
          reason: params.triggerReason,
          statusCode: extractHttpStatus(error) ?? 0,
        },
        LOCAL_SIGNALS_METRIC_OPTIONS
      );
    }
  }

  /** Whether this trigger would run any rubric right now. */
  public runsOnTrigger(triggerReason: LocalSignalsTriggerReason): boolean {
    return (
      isLocalSignalsClassificationEnabled() &&
      this.resolveTriggeredRubrics(triggerReason).rubrics.length > 0
    );
  }

  /**
   * Each secondary rubric has its own rollout gate, the org config can replace
   * each rubric's triggers, and a newer trigger also needs backend support.
   * Filter before preparing passes so a disabled signal cannot incur inference
   * or persistence work, including through paired compaction.
   */
  private resolveTriggeredRubrics(triggerReason: LocalSignalsTriggerReason): {
    set: LocalSignalsRubricSet;
    rubrics: LocalSignalsRubric[];
  } {
    const set = resolveRubricSet(resolveClassifierRubricVariant());
    if (!isLocalSignalsTriggerSupported(triggerReason)) {
      return { set, rubrics: [] };
    }
    const rubrics = set.rubrics.filter(
      (rubric) =>
        isLocalSignalsRubricEnabled(rubric.rubricId) &&
        isLocalSignalsRubricTargeted({ rubric, triggerReason })
    );
    return { set, rubrics };
  }

  /**
   * Seeds {@link lastClassifiedMessageId} for a (session, rubric) from the local
   * sidecar watermark file, once per key per process. Best-effort: a
   * missing/failed read leaves the map untouched (reclassify-once fallback), and
   * it never clobbers a fresher watermark a pass set while the read was in
   * flight.
   */
  private hydrateWatermark(sessionId: string, rubricId: string): Promise<void> {
    const key = watermarkKey(sessionId, rubricId);
    let inflight = this.watermarkHydration.get(key);
    if (!inflight) {
      inflight = (async (): Promise<void> => {
        const watermark = await readClassifiedWatermark(sessionId, rubricId);
        if (watermark && !this.lastClassifiedMessageId.has(key)) {
          this.lastClassifiedMessageId.set(key, watermark);
        }
      })();
      this.watermarkHydration.set(key, inflight);
    }
    return inflight;
  }

  private getServerCoverage(
    sessionId: string
  ): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
    const now = Date.now();
    const entry = this.serverCoverage.get(sessionId);
    if (entry && now - entry.lastPassAt <= LOCAL_SIGNALS_COVERAGE_REFRESH_MS) {
      entry.lastPassAt = now;
      return entry.coverage;
    }
    // The service is a process-wide singleton that outlives every session it
    // sees. An entry past the refresh window would be re-read on its next
    // pass anyway, so drop it here (off the hot path: only on a miss) rather
    // than hold every abandoned session's covered-id sets until exit.
    for (const [staleSessionId, stale] of this.serverCoverage) {
      if (now - stale.lastPassAt > LOCAL_SIGNALS_COVERAGE_REFRESH_MS) {
        this.serverCoverage.delete(staleSessionId);
      }
    }
    const coverage = this.fetchServerCoverage(sessionId);
    this.serverCoverage.set(sessionId, { coverage, lastPassAt: now });
    return coverage;
  }

  private async fetchServerCoverage(
    sessionId: string
  ): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
    // The deadline wraps the whole read, not just the HTTP call: the request
    // first resolves the Prem host and refreshes auth, neither of which honors
    // the fetch signal, and a pass must not hang on them either.
    const controller = new AbortController();
    try {
      return await withTimeout(
        (async () => {
          const response = await new BackendClient().request({
            route: BackendRoute.GetLocalSignals,
            params: { sessionId },
            init: { signal: controller.signal },
          });
          const { coveredEndMessageIds } =
            LocalSignalsCoverageResponseSchema.parse(await response.json());
          return new Map(
            Object.entries(coveredEndMessageIds).map(([rubricId, ids]) => [
              rubricId,
              new Set(ids),
            ])
          );
        })(),
        LOCAL_SIGNALS_COVERAGE_TIMEOUT_MS
      );
    } catch (error) {
      controller.abort();
      logInfo('[LocalSignals] coverage request failed', {
        type: 'local-signals',
        sessionId,
        statusCode: error instanceof FetchError ? error.response.status : 0,
      });
      return new Map();
    }
  }

  private async classifyAndPersist({
    sessionId,
    messages,
    triggerReason,
  }: ClassifyParams): Promise<void> {
    if (messages.length === 0) return;

    // A hidden fork copies the main transcript and adds the user's private
    // side exchange, so neither the classifier nor the Local Signals route may
    // see it; the same holds for a local-only session.
    const sessionService = getSessionService();
    if (
      sessionService.getCurrentSessionId() === sessionId &&
      isSessionCloudSyncExcluded(sessionService.getCurrentSessionTags())
    ) {
      return;
    }

    // Gate the billed proxy call on the server-computed Advanced Analytics
    // entitlement, surfaced via the Local Signals classifier config, so it
    // never fires for non-enabled orgs.
    if (!isLocalSignalsClassificationEnabled()) return;

    // Resolve the rubric set from the configured variant (surfaced via the
    // Local Signals classifier config). Unknown/empty falls back to the
    // default set. Run every rubric whose triggers include this reason as its
    // own isolated pass (own LLM call + own rubric-keyed persisted doc),
    // concurrently. Each rubric is a distinct signal type, so friction never
    // depends on the intent classification.
    const { set, rubrics } = this.resolveTriggeredRubrics(triggerReason);
    // Resolve lazily inside the guarded pass lifecycle, once for all rubrics
    // and fallbacks in this trigger. Deduplicated triggers need no resolution.
    let classifierModel: Promise<ClassifierModelResolution> | undefined;
    const params: ClassifyExecutionParams = {
      sessionId,
      messages,
      triggerReason,
      getClassifierModel: () => {
        classifierModel ??= resolveClassifierModel().then((resolution) => {
          this.recordClassifierFallback(triggerReason, resolution);
          return resolution;
        });
        return classifierModel;
      },
    };
    const friction = rubrics.find((rubric) => rubric.rubricId === 'friction');
    const expertise = rubrics.find((rubric) => rubric.rubricId === 'expertise');
    if (
      set.variant === PAIRED_COMPACTION_VARIANT &&
      LOCAL_SIGNALS_TRIGGER_DEFINITIONS[triggerReason].reuseChatCache &&
      friction &&
      expertise
    ) {
      const remaining = rubrics.filter(
        (rubric) => rubric !== friction && rubric !== expertise
      );
      await Promise.all([
        ...remaining.map((rubric) => this.runRubricPass(rubric, set, params)),
        this.runPairedCompactionPasses(friction, expertise, set, params),
      ]);
      return;
    }
    await Promise.all(
      rubrics.map((rubric) => this.runRubricPass(rubric, set, params))
    );
  }

  private async runRubricPass(
    rubric: LocalSignalsRubric,
    set: LocalSignalsRubricSet,
    params: ClassifyExecutionParams
  ): Promise<void> {
    const prepared = await this.prepareRubricPass(rubric, set, params);
    if (!prepared) return;
    await this.executePreparedRubricPass(prepared);
  }

  private async prepareRubricPass(
    rubric: LocalSignalsRubric,
    set: LocalSignalsRubricSet,
    {
      sessionId,
      messages,
      triggerReason,
      getClassifierModel,
    }: ClassifyExecutionParams,
    reuseSnapshot = this.resolveReuseSnapshot({ sessionId, triggerReason })
  ): Promise<PreparedRubricPass | undefined> {
    // Two dedup modes, keyed per (session, rubric):
    //   - Incremental rubrics on a `tail` trigger (todo_completion) classify
    //     only the tail added since their last classified message; an empty
    //     tail means nothing new and is skipped.
    //   - Non-incremental (whole-window) rubrics, e.g. friction, classify the
    //     whole window they are handed but skip when its end message id matches
    //     the one they last classified, so the same trigger snapshot (e.g. one
    //     compaction) is never classified - or billed - twice.
    // An incremental rubric on a `snapshot` trigger (intent on compaction)
    // does neither by default: the overlap between the tail and snapshot
    // windows is expected and cheap to allow. A trigger that declares
    // `skipUnchanged` (session_end) gives every rubric whole-window dedup
    // under a trigger-scoped watermark, so the pass and the rubric's other
    // triggers never move or match each other's watermark (a compaction
    // window ending at the same message must not suppress the whole-session
    // pass). Slicing/dedup also snapshots the range before the first await:
    // `messages` is the live conversation array and may grow while the
    // request is in flight.
    const trigger = LOCAL_SIGNALS_TRIGGER_DEFINITIONS[triggerReason];
    const usesIncrementalWindow =
      rubric.incremental && trigger.window === LocalSignalsTriggerWindow.TAIL;
    const usesWholeWindowDedup =
      !usesIncrementalWindow && (!rubric.incremental || trigger.skipUnchanged);
    const ownsWatermark = usesIncrementalWindow || usesWholeWindowDedup;
    const watermarkId =
      usesWholeWindowDedup && trigger.skipUnchanged
        ? `${triggerReason}:${rubric.rubricId}`
        : rubric.rubricId;
    const key = watermarkKey(sessionId, watermarkId);

    // On a resumed process the in-memory watermark is empty, so seed it once
    // from the local sidecar file, then move it past any slice the server
    // already holds (another machine, Signals Async, or the fork parent)
    // before slicing/dedup - otherwise that history looks unclassified and we
    // would reclassify (and re-bill) it.
    let serverCoveredEndIds: ReadonlySet<string> | undefined;
    if (ownsWatermark) {
      await this.hydrateWatermark(sessionId, watermarkId);
      // Server coverage is per rubric, so a trigger-scoped watermark (a
      // whole-session pass) must not be matched by another trigger's slice.
      if (watermarkId === rubric.rubricId) {
        serverCoveredEndIds = (await this.getServerCoverage(sessionId)).get(
          rubric.rubricId
        );
      }
    }

    // Everything from the read here to the reservation `set` below is
    // synchronous, so two triggers that raced into this pass can't interleave:
    // the first fully reserves its watermark before the second reads it, so the
    // second observes an empty incremental tail (or an already-classified end)
    // and skips instead of reclassifying the same window.
    const localWatermark = ownsWatermark
      ? this.lastClassifiedMessageId.get(key)
      : undefined;
    const previousWatermark =
      furthestCoveredMessageId(messages, localWatermark, serverCoveredEndIds) ??
      localWatermark;
    const window = usesIncrementalWindow
      ? sliceUnclassifiedTail(messages, previousWatermark)
      : messages;
    const startedAt = Date.now();
    const context = { sessionId, rubric, triggerReason, startedAt };
    if (window.length === 0) {
      this.logPass(context, 'eligibility', 'covered');
      return;
    }

    // The end message id keys idempotent persistence; when it is missing, fall
    // back to a per-pass value instead of '' so distinct ranges cannot collide
    // on the same Firestore doc id (and a missing id never dedups by mistake).
    const newWatermark = window[window.length - 1]?.id ?? `no-id-${startedAt}`;

    // Whole-window dedup: this exact end was already classified for this rubric
    // (e.g. friction re-fired on the same compaction, or an unchanged session
    // ended again), so skip it.
    if (usesWholeWindowDedup && previousWatermark === newWatermark) {
      this.logPass(context, 'eligibility', 'covered');
      return;
    }
    this.logPass(context, 'eligibility', 'eligible');

    // Reserve the watermark up-front so an overlapping in-flight trigger can't
    // reclassify the same window. Rolled back below if this pass fails.
    if (ownsWatermark) {
      this.lastClassifiedMessageId.set(key, newWatermark);
    }

    // Keep the transcript within the request contract's per-turn bound so an
    // oversized session is classified instead of rejected with a 400. The
    // clamp is the one signals-async applies, so both paths judge the same
    // bytes; `truncated` marks the persisted result as judged on an elided
    // transcript.
    const { text: serialized, truncated: serializedTruncated } =
      clampClassifierTranscript(
        serializeClassifierWindow(window, {
          toolPayloads: resolveRubricToolPayloads(rubric),
          includeMessageIds: rubric.serializeWithMessageIds,
        }),
        LOCAL_SIGNALS_MESSAGE_MAX_CHARS
      );

    const messageRange: LocalSignalsMessageRange = {
      startMessageId: window[0]?.id ?? null,
      endMessageId: newWatermark,
      messageCount: window.length,
    };

    // Deterministic counts over the exact window this pass classifies (the
    // sliced tail for incremental rubrics, the whole window otherwise), so the
    // metrics row always describes the same range as the classification.
    const windowMetrics = computeWindowMetrics(window);

    return {
      sessionId,
      rubric,
      set,
      options: { multipleArtifacts: resolveRubricMultipleArtifacts(rubric) },
      triggerReason,
      serialized,
      serializedTruncated,
      messageRange,
      windowMetrics,
      startedAt,
      hasConcreteMessageIds:
        window[0]?.id !== undefined &&
        window[window.length - 1]?.id !== undefined,
      getClassifierModel,
      reuseSnapshot,
      ...(ownsWatermark
        ? {
            watermark: {
              id: watermarkId,
              key,
              previous: previousWatermark,
              reserved: newWatermark,
            },
          }
        : {}),
    };
  }

  private async executePreparedRubricPass(
    prepared: PreparedRubricPass
  ): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      LOCAL_SIGNALS_REQUEST_TIMEOUT_MS
    );
    this.recordClassifyAttempt(prepared);
    let persisted = false;
    try {
      persisted = await this.classifyAndPersistRubric({
        prepared,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
      await this.finishPreparedRubricPass(prepared, persisted);
    }
  }

  private recordClassifyAttempt(prepared: PreparedRubricPass): void {
    Metrics.addToCounter(
      Metric.LOCAL_SIGNALS_CLASSIFY_COUNT,
      1,
      {
        reason: prepared.triggerReason,
        rubricId: prepared.rubric.rubricId,
      },
      LOCAL_SIGNALS_METRIC_OPTIONS
    );
  }

  /**
   * Accounts for an attempt that ran no request because no configured or
   * fallback classifier is available, so attempts always reconcile against
   * success + failure + skipped. Distinguishes "config has no model" from
   * "config names a model this user cannot use" in content-free diagnostics.
   */
  private recordClassifySkipped(
    prepared: PreparedRubricPass,
    skipReason: ClassifierSkipReason
  ): void {
    this.logPass(prepared, 'classify', 'skipped', {
      failureReason: skipReason,
    });
    Metrics.addToCounter(
      Metric.LOCAL_SIGNALS_CLASSIFY_SKIPPED_COUNT,
      1,
      {
        reason: prepared.triggerReason,
        rubricId: prepared.rubric.rubricId,
        skippedReason: skipReason,
      },
      LOCAL_SIGNALS_METRIC_OPTIONS
    );
  }

  /**
   * Counts a trigger whose classifier came from the compiled-in fallback list,
   * so the fallback and its spend stay visible next to the configured path.
   * The `model` label is bounded: it only ever names a fallback list entry.
   */
  private recordClassifierFallback(
    triggerReason: LocalSignalsTriggerReason,
    resolution: ClassifierModelResolution
  ): void {
    if (!resolution.fallbackReason) return;
    Metrics.addToCounter(
      Metric.LOCAL_SIGNALS_CLASSIFY_FALLBACK_COUNT,
      1,
      {
        reason: triggerReason,
        skippedReason: resolution.fallbackReason,
        model: resolution.model.modelId,
      },
      LOCAL_SIGNALS_METRIC_OPTIONS
    );
  }

  private async finishPreparedRubricPass(
    prepared: PreparedRubricPass,
    persisted: boolean
  ): Promise<void> {
    const watermark = prepared.watermark;
    if (!watermark) return;

    if (
      !persisted &&
      this.lastClassifiedMessageId.get(watermark.key) === watermark.reserved
    ) {
      if (watermark.previous === undefined) {
        this.lastClassifiedMessageId.delete(watermark.key);
      } else {
        this.lastClassifiedMessageId.set(watermark.key, watermark.previous);
      }
      return;
    }

    if (
      persisted &&
      this.lastClassifiedMessageId.get(watermark.key) === watermark.reserved
    ) {
      await writeClassifiedWatermark(
        prepared.sessionId,
        watermark.id,
        watermark.reserved
      );
    }
  }

  private async runPairedCompactionPasses(
    friction: LocalSignalsRubric,
    expertise: LocalSignalsRubric,
    set: LocalSignalsRubricSet,
    params: ClassifyExecutionParams
  ): Promise<void> {
    const reuseSnapshot = this.resolveReuseSnapshot(params);
    if (!reuseSnapshot) {
      await Promise.all([
        this.runRubricPass(friction, set, params),
        this.runRubricPass(expertise, set, params),
      ]);
      return;
    }
    const [frictionPass, expertisePass] = await Promise.all([
      this.prepareRubricPass(friction, set, params, reuseSnapshot),
      this.prepareRubricPass(expertise, set, params, reuseSnapshot),
    ]);
    const prepared = [frictionPass, expertisePass].filter(
      (pass): pass is PreparedRubricPass => pass !== undefined
    );
    if (prepared.length !== 2) {
      await Promise.all(
        prepared.map((pass) =>
          this.executePreparedRubricPass({
            ...pass,
            reuseSnapshot:
              pass.hasConcreteMessageIds &&
              snapshotMatchesRange(reuseSnapshot, pass.messageRange)
                ? reuseSnapshot
                : undefined,
          })
        )
      );
      return;
    }

    const [preparedFriction, preparedExpertise] = prepared;
    const isSameWindow =
      preparedFriction.hasConcreteMessageIds &&
      preparedExpertise.hasConcreteMessageIds &&
      preparedFriction.messageRange.startMessageId ===
        preparedExpertise.messageRange.startMessageId &&
      preparedFriction.messageRange.endMessageId ===
        preparedExpertise.messageRange.endMessageId &&
      preparedFriction.messageRange.messageCount ===
        preparedExpertise.messageRange.messageCount &&
      reuseSnapshot !== undefined &&
      snapshotMatchesRange(reuseSnapshot, preparedFriction.messageRange);
    if (!isSameWindow) {
      await Promise.all(
        prepared.map((pass) =>
          this.executePreparedRubricPass({ ...pass, reuseSnapshot: undefined })
        )
      );
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      LOCAL_SIGNALS_REQUEST_TIMEOUT_MS
    );
    for (const pass of prepared) this.recordClassifyAttempt(pass);
    let persisted: [boolean, boolean] = [false, false];
    try {
      persisted = await this.classifyAndPersistPairedCompaction({
        friction: preparedFriction,
        expertise: preparedExpertise,
        snapshot: reuseSnapshot,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
      await Promise.all([
        this.finishPreparedRubricPass(preparedFriction, persisted[0]),
        this.finishPreparedRubricPass(preparedExpertise, persisted[1]),
      ]);
    }
  }

  /**
   * Whether this pass may reuse the chat turn's warm prompt-cache prefix, and if
   * so the fresh snapshot to reuse. Org enablement is already enforced by the
   * LocalSignals gate at the top of `trigger`, so reuse inherits it.
   *
   * This captures a candidate; execution also requires its model to match the
   * trigger's resolved classifier. Triggers that do not declare
   * `reuseChatCache` (e.g. todo completion's incremental tail) never get one.
   */
  private resolveReuseSnapshot({
    sessionId,
    triggerReason,
  }: {
    sessionId: string;
    triggerReason: LocalSignalsTriggerReason;
  }): ChatPrefixSnapshot | undefined {
    if (!LOCAL_SIGNALS_TRIGGER_DEFINITIONS[triggerReason].reuseChatCache) {
      return undefined;
    }

    const snapshot = getFreshChatPrefixSnapshot(
      sessionId,
      CHAT_PREFIX_SNAPSHOT_MAX_AGE_MS
    );
    if (!snapshot) {
      return undefined;
    }
    return snapshot;
  }

  private supportsPairedClassifier(
    classifierModel: ResolveModelResult
  ): boolean {
    try {
      return supportsPairedOutput(classifierModel);
    } catch {
      return false;
    }
  }

  private async classifyAndPersistPairedCompaction({
    friction,
    expertise,
    snapshot,
    signal,
  }: {
    friction: PreparedRubricPass;
    expertise: PreparedRubricPass;
    snapshot: ChatPrefixSnapshot;
    signal: AbortSignal;
  }): Promise<[boolean, boolean]> {
    let classifications:
      | [LocalSignalsClassificationUnion, LocalSignalsClassificationUnion]
      | undefined;
    let pairedRequestInFlight = false;
    try {
      const resolution = await friction.getClassifierModel();
      if (signal.aborted) {
        for (const pass of [friction, expertise])
          this.logPass(pass, 'classify', 'timeout');
        return [false, false];
      }
      // No available classifier: skip both passes. The unpersisted result
      // rolls back both watermark reservations so the window is retried once
      // a classifier is available.
      if (!resolution.model) {
        this.recordClassifySkipped(friction, resolution.skipReason);
        this.recordClassifySkipped(expertise, resolution.skipReason);
        return [false, false];
      }
      const classifierModel = resolution.model;
      if (
        !getMatchingReuseSnapshot(snapshot, classifierModel) ||
        !this.supportsPairedClassifier(classifierModel)
      ) {
        return await Promise.all([
          this.classifyAndPersistRubric({ prepared: friction, signal }),
          this.classifyAndPersistRubric({ prepared: expertise, signal }),
        ]);
      }
      pairedRequestInFlight = true;
      const completion = await this.classifyPairOverReusedPrefix({
        friction: friction.rubric,
        expertise: expertise.rubric,
        snapshot,
        sessionId: friction.sessionId,
        signal,
      });
      pairedRequestInFlight = false;
      const pairedOutput = parsePairedClassificationOutput(completion.content);
      if (!pairedOutput) {
        for (const pass of [friction, expertise])
          this.logPass(pass, 'parse', 'fallback');
        throw new MetaError('Invalid paired classification output');
      }

      const variant = friction.set.variant;
      classifications = [
        friction.rubric.buildClassification({
          sessionId: friction.sessionId,
          text: pairedOutput.frictionText,
          model: snapshot.modelId,
          variant,
          triggerReason: friction.triggerReason,
          options: friction.options,
        }),
        expertise.rubric.buildClassification({
          sessionId: expertise.sessionId,
          text: pairedOutput.expertiseText,
          model: snapshot.modelId,
          variant,
          triggerReason: expertise.triggerReason,
          options: expertise.options,
        }),
      ];
    } catch (error) {
      if (signal.aborted) {
        for (const pass of [friction, expertise])
          this.logPass(pass, 'classify', 'timeout');
        return [false, false];
      }
      if (pairedRequestInFlight) {
        for (const pass of [friction, expertise])
          this.logPass(pass, 'classify', 'fallback', {
            path: 'reuse',
            statusCode: extractHttpStatus(error) ?? 0,
          });
      }
      return await Promise.all([
        this.classifyAndPersistRubric({
          prepared: { ...friction, reuseSnapshot: undefined },
          signal,
        }),
        this.classifyAndPersistRubric({
          prepared: { ...expertise, reuseSnapshot: undefined },
          signal,
        }),
      ]);
    }

    return await Promise.all([
      this.persistClassification({
        prepared: friction,
        classification: classifications[0],
        path: 'reuse',
        signal,
      }),
      this.persistClassification({
        prepared: expertise,
        classification: classifications[1],
        path: 'reuse',
        signal,
      }),
    ]);
  }

  private async classifyAndPersistRubric({
    prepared,
    signal,
  }: {
    prepared: PreparedRubricPass;
    signal: AbortSignal;
  }): Promise<boolean> {
    const { sessionId, rubric, set, options, triggerReason, serialized } =
      prepared;
    // The default (control) arm carries no variant; other arms stamp their key.
    const variant = set.variant === DEFAULT_VARIANT ? null : set.variant;

    let classification: LocalSignalsClassificationUnion;
    let path: ClassifyPath = 'oneshot';
    let stage: 'classify' | 'parse' = 'classify';
    try {
      const resolution = await prepared.getClassifierModel();
      if (signal.aborted) {
        throw new MetaError('Local Signals request aborted');
      }
      // No available classifier: skip rather than falling back to the chat
      // model. Not a failure: the skip metric and diagnostic retain the reason.
      // The unpersisted result rolls back the watermark reservation
      // so the window is retried once a classifier is available.
      if (!resolution.model) {
        this.recordClassifySkipped(prepared, resolution.skipReason);
        return false;
      }
      const classifierModel = resolution.model;
      const reuseSnapshot = getMatchingReuseSnapshot(
        prepared.reuseSnapshot,
        classifierModel
      );
      // Route the classification through the standard proxy via the same
      // one-shot engine title generation / compaction use. The result is never
      // appended to the conversation, so the rubric prompt and output stay out
      // of the chat, timeline, and TUI.
      let result:
        | { completion: SendCompletionResult; modelId: string }
        | undefined;
      if (reuseSnapshot) {
        // Reuse the warm chat prefix (cache READ). On ANY reuse-path error fall
        // through to the serialized one-shot within this same pass, so a shaping
        // or provider hiccup never drops the classification.
        path = 'reuse';
        try {
          const completion = await this.classifyOverReusedPrefix({
            rubric,
            options,
            snapshot: reuseSnapshot,
            classifierModel,
            sessionId,
            signal,
          });
          result = { completion, modelId: reuseSnapshot.modelId };
        } catch (reuseError) {
          // If the pass timed out (the shared controller aborted the reuse
          // turn), do NOT fall through to the one-shot: its abort listener would
          // attach to an already-aborted signal and never fire, so it would run
          // a second full-price turn past the deadline only for the persist to
          // then fail on the aborted signal. Rethrow so the outer catch records
          // the failure and the window is retried on the next trigger.
          if (signal.aborted) throw reuseError;
          this.logPass(prepared, 'classify', 'fallback', {
            path: 'reuse',
            statusCode: extractHttpStatus(reuseError) ?? 0,
          });
        }
      }

      if (!result) {
        path = 'oneshot';
        result = await this.classifyWithOneShot({
          rubric,
          options,
          serialized,
          sessionId,
          signal,
          classifierModel,
          reasoningEffort: resolution.reasoningEffort,
        });
      }

      stage = 'parse';
      classification = rubric.buildClassification({
        sessionId,
        text: result.completion.content,
        model: result.modelId,
        variant,
        triggerReason,
        options,
      });
    } catch (error) {
      Metrics.addToCounter(
        Metric.LOCAL_SIGNALS_CLASSIFY_FAILURE_COUNT,
        1,
        { reason: triggerReason, rubricId: rubric.rubricId },
        LOCAL_SIGNALS_METRIC_OPTIONS
      );
      this.logPass(prepared, stage, signal.aborted ? 'timeout' : 'failed', {
        path,
        statusCode: extractHttpStatus(error) ?? 0,
      });
      return false;
    }

    return await this.persistClassification({
      prepared,
      classification,
      path,
      signal,
    });
  }

  private async persistClassification({
    prepared,
    classification,
    path,
    signal,
  }: {
    prepared: PreparedRubricPass;
    classification: LocalSignalsClassificationUnion;
    path: ClassifyPath;
    signal: AbortSignal;
  }): Promise<boolean> {
    const metricLabels = {
      reason: prepared.triggerReason,
      rubricId: prepared.rubric.rubricId,
      path,
    };
    Metrics.addToCounter(
      Metric.LOCAL_SIGNALS_CLASSIFY_SUCCESS_COUNT,
      1,
      metricLabels,
      LOCAL_SIGNALS_METRIC_OPTIONS
    );
    Metrics.recordHistogram(
      Metric.LOCAL_SIGNALS_CLASSIFY_LATENCY_MS,
      Date.now() - prepared.startedAt,
      metricLabels,
      LOCAL_SIGNALS_METRIC_OPTIONS
    );

    // Stamp `truncated` only when the one-shot path actually classified the
    // clamped serialization: the reuse path feeds the model the full warm
    // prefix, so a clamp in the (unused) one-shot fallback text is irrelevant.
    const persistedRange: LocalSignalsMessageRange =
      path === 'oneshot' && prepared.serializedTruncated
        ? { ...prepared.messageRange, truncated: true }
        : prepared.messageRange;

    const persistBody: PersistLocalSignalsRequest = {
      triggerReason: prepared.triggerReason,
      messageRange: persistedRange,
      classifiedAt: new Date().toISOString(),
      classification,
      windowMetrics: prepared.windowMetrics,
      ...(process.env.CLI_VERSION
        ? { droidVersion: process.env.CLI_VERSION }
        : {}),
    };

    const persistStartedAt = Date.now();
    try {
      await new BackendClient().request({
        route: BackendRoute.LocalSignals,
        params: { sessionId: prepared.sessionId },
        init: {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(persistBody),
          signal,
        },
      });
    } catch (error) {
      this.logPass(prepared, 'persist', signal.aborted ? 'timeout' : 'failed', {
        path,
        statusCode: extractHttpStatus(error) ?? 0,
        durationMs: Date.now() - persistStartedAt,
      });
      return false;
    }

    // Content-free: log only the rubric + trigger, never classification fields
    // (they are derived from the user's conversation).
    this.logPass(prepared, 'persist', 'success', {
      path,
      truncated: persistedRange.truncated === true,
      durationMs: Date.now() - persistStartedAt,
    });
    return true;
  }

  /**
   * Reuse path: run the rubric over the chat turn's warm cache prefix. An
   * isolated one-shot client (localSignals billing call type) is seeded with the
   * snapshot's exact tools so the request prefix (system + tools + history) is
   * byte-identical to what warmed the cache and is served as a cheap READ; the
   * rubric is appended as a single trailing uncached instruction. Runs on the
   * snapshot's model only after it matches the resolved classifier.
   */
  private async classifyOverReusedPrefix({
    rubric,
    options,
    snapshot,
    classifierModel,
    sessionId,
    signal,
  }: {
    rubric: LocalSignalsRubric;
    options: LocalSignalsRubricPassOptions;
    snapshot: ChatPrefixSnapshot;
    classifierModel: ResolveModelResult;
    sessionId: string;
    signal: AbortSignal;
  }): Promise<SendCompletionResult> {
    return await this.sendOverReusedPrefix({
      snapshot,
      instruction: buildReuseInstruction(rubric, snapshot, options),
      maxTokensOverride: clampClassifyMaxOutputTokens(
        classifierModel.customModel
      ),
      sessionId,
      signal,
    });
  }

  private async classifyPairOverReusedPrefix({
    friction,
    expertise,
    snapshot,
    sessionId,
    signal,
  }: {
    friction: LocalSignalsRubric;
    expertise: LocalSignalsRubric;
    snapshot: ChatPrefixSnapshot;
    sessionId: string;
    signal: AbortSignal;
  }): Promise<SendCompletionResult> {
    return await this.sendOverReusedPrefix({
      snapshot,
      instruction: buildPairedReuseInstruction({
        friction,
        expertise,
        snapshot,
      }),
      maxTokensOverride: LOCAL_SIGNALS_PAIRED_MAX_OUTPUT_TOKENS,
      sessionId,
      signal,
    });
  }

  private async sendOverReusedPrefix({
    snapshot,
    instruction,
    maxTokensOverride,
    sessionId,
    signal,
  }: {
    snapshot: ChatPrefixSnapshot;
    instruction: string;
    maxTokensOverride: number;
    sessionId: string;
    signal: AbortSignal;
  }): Promise<SendCompletionResult> {
    const client = createOneShotSendMessageClient({
      messageCallType: LOCAL_SIGNALS_CLASSIFICATION_CALL_TYPE,
      tools: snapshot.tools,
      providerRouting: snapshot.providerRouting,
      promptCacheSessionId: snapshot.promptCacheSessionId,
    });
    const onAbort = (): void => client.abortStreaming();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal.aborted) {
        onAbort();
        throw new Error('Local Signals request aborted');
      }
      return await sendCompletionOverPrefix(client, {
        modelId: snapshot.modelId,
        isSpecMode: snapshot.isSpecMode,
        // Explicit effort wins over the one-shot reasoning floor, keeping the
        // request identity aligned with the warming chat turn. A configured
        // classifier effort is deliberately not applied here: changing it
        // would break the warm prefix this path exists to reuse.
        reasoningEffort: snapshot.reasoningEffort,
        systemMessage: snapshot.systemMessage,
        preparedHistory: snapshot.preparedHistory,
        instruction,
        maxTokensOverride,
        sessionId,
      });
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Fallback path: today's serialized one-shot. Isolated tool-free client on the
   * trigger's resolved classifier model and effort, with the rubric in the
   * system prompt and the serialized transcript as user content.
   */
  private async classifyWithOneShot({
    rubric,
    options,
    serialized,
    sessionId,
    signal,
    classifierModel,
    reasoningEffort,
  }: {
    rubric: LocalSignalsRubric;
    options: LocalSignalsRubricPassOptions;
    serialized: string;
    sessionId: string;
    signal: AbortSignal;
    classifierModel: ResolveModelResult;
    reasoningEffort: ReasoningEffort | undefined;
  }): Promise<{ completion: SendCompletionResult; modelId: string }> {
    const client = createOneShotSendMessageClient({
      messageCallType: LOCAL_SIGNALS_CLASSIFICATION_CALL_TYPE,
    });
    const onAbort = (): void => client.abortStreaming();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal.aborted) {
        onAbort();
        throw new Error('Local Signals request aborted');
      }
      const { modelId, customModel } = classifierModel;
      const maxTokensOverride = clampClassifyMaxOutputTokens(customModel);
      // Route repeated rubric prefixes to the same OpenAI cache with a
      // per-version key; it carries no write premium. Only models whose
      // registry config already opts into extended retention get the key,
      // because direct OpenAI pairs any explicit key with 24h retention.
      // Anthropic gets no system breakpoint: its shared 1h TTL charges cache
      // writes that sparse classifier traffic may never read back. BYOK
      // models get no key.
      const builtInModelId = parseBuiltInModelID(modelId);
      const extendedCache = builtInModelId
        ? Boolean(
            getLLMConfig({ modelId: builtInModelId }).apiRequest?.({
              effort: reasoningEffort ?? ReasoningEffort.None,
              sessionId,
              apiProvider: ApiProvider.OPENAI,
            }).openai?.prompt_cache_retention
          )
        : false;
      const completion = await sendCompletion(client, {
        modelId,
        systemPrompt: buildRubricSystemPrompt(rubric, options),
        userContent: getRubricTranscriptPolicy(rubric.rubricId)
          .issueTrackerContext
          ? withIssueTrackerContext(serialized)
          : serialized,
        maxTokensOverride,
        sessionId,
        reasoningEffort,
        promptCacheKey: extendedCache
          ? `local-signals-${rubric.rubricId}-${rubric.version}`
          : undefined,
      });
      return { completion, modelId };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

let instance: LocalSignalsService | null = null;

export function getLocalSignalsService(): LocalSignalsService {
  if (!instance) {
    instance = new LocalSignalsService();
  }
  return instance;
}

/**
 * Reads the conversation from a persisted transcript. Skips rows that fail
 * validation, and hook receipts: the empty sideband records
 * `appendHookExecution` writes (e.g. after SessionEnd hooks), which would
 * otherwise become the window's end message and defeat the unchanged-session
 * skip.
 */
async function readSessionEndConversation(
  transcriptPath: string
): Promise<FactoryDroidMessage[]> {
  const content = await fs.promises.readFile(transcriptPath, 'utf-8');
  let invalidRowCount = 0;
  const messages = content.split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    const { event } = parseSessionJsonlLine(line);
    if (event?.type !== 'message') return [];
    const row = SessionListingMessageEventSchema.safeParse(event);
    if (!row.success) {
      invalidRowCount += 1;
      return [];
    }
    if (row.data.message.hookEventName !== undefined) return [];
    return [convertMessageEventToFactoryDroidMessage(event)];
  });
  if (invalidRowCount > 0) {
    logWarn('[LocalSignals] skipped invalid session_end transcript rows', {
      count: invalidRowCount,
    });
  }
  return messages;
}

/**
 * Session-end listener: runs the `session_end` pass over the persisted
 * transcript and waits up to {@link SESSION_END_LISTENER_TIMEOUT_MS} for it,
 * so the result is written before the process exits or the agent scope is
 * disposed. A pass still running at the bound continues in the background and
 * is lost if the process exits first; the wait metrics count how often.
 */
export async function dispatchLocalSignalsSessionEnd({
  sessionId,
  transcriptPath,
}: {
  sessionId: string;
  transcriptPath: string;
}): Promise<void> {
  const service = getLocalSignalsService();
  if (!service.runsOnTrigger('session_end')) return;
  // Decided before the transcript read: by then /new may have made another
  // session current, and the classifier guard only sees the current one.
  if (
    getSessionService().isSessionCloudSyncExcludedAt(sessionId, transcriptPath)
  ) {
    return;
  }
  const startedAt = Date.now();
  const pass = (async () => {
    const messages = await readSessionEndConversation(transcriptPath);
    await service.run({ sessionId, messages, triggerReason: 'session_end' });
  })().catch((error: unknown) => {
    logWarn('[LocalSignals] session_end dispatch failed', {
      sessionId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
  });
  let outcome: 'completed' | 'timed_out' = 'completed';
  try {
    await withTimeout(pass, SESSION_END_LISTENER_TIMEOUT_MS);
  } catch (error) {
    if (!isTimeoutError(error)) throw error;
    outcome = 'timed_out';
  }
  Metrics.addToCounter(
    Metric.LOCAL_SIGNALS_SESSION_END_WAIT_COUNT,
    1,
    { outcome },
    LOCAL_SIGNALS_METRIC_OPTIONS
  );
  Metrics.recordHistogram(
    Metric.LOCAL_SIGNALS_SESSION_END_WAIT_MS,
    Date.now() - startedAt,
    { outcome },
    LOCAL_SIGNALS_METRIC_OPTIONS
  );
}
