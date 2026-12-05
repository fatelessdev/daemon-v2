import { BackendRoute } from '@factory/common/api/backend';
import {
  LOCAL_SIGNALS_CLASSIFICATION_CALL_TYPE,
  LOCAL_SIGNALS_MESSAGE_MAX_CHARS,
  LocalSignalsCoverageResponseSchema,
} from '@factory/common/api/v0/local-signals';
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
import { withTimeout } from '@factory/utils/function';
import { getLLMConfig, parseBuiltInModelID } from '@factory/utils/llm';
import { computeWindowMetrics } from '@factory/utils/messages';
import { isSessionCloudSyncExcluded } from '@factory/utils/session';
import {
  clampClassifierTranscript,
  filterSignalsRubricsForSession,
  getRubricTranscriptPolicy,
  serializeClassifierWindow,
} from '@factory/utils/signals';

import { BackendClient } from '@/api/BackendClient';
import { getFreshChatPrefixSnapshot } from '@/services/local-signals/chatPrefixCacheContext';
import { CHAT_PREFIX_SNAPSHOT_MAX_AGE_MS } from '@/services/local-signals/constants';
import {
  WindowMode,
  type ClassifierSkipReason,
} from '@/services/local-signals/enums';
import {
  isLocalSignalsClassificationEnabled,
  isLocalSignalsRubricEnabled,
  isLocalSignalsRubricTargeted,
  resolveClassifierModel,
  resolveRubricMultipleArtifacts,
  resolveRubricToolPayloads,
  withIssueTrackerContext,
} from '@/services/local-signals/model';
import {
  buildRubricReuseInstruction,
  buildRubricSystemPrompt,
  getLocalSignalsRubrics,
} from '@/services/local-signals/rubric';
import type {
  ChatPrefixSnapshot,
  ClassifierModelResolution,
  LocalSignalsRubric,
} from '@/services/local-signals/types';
import {
  readClassifiedWatermark,
  writeClassifiedWatermark,
} from '@/services/local-signals/watermarkStore';
import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';
import { getSessionService } from '@/services/SessionService';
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
  /** The warm chat prefix a compaction pass may reuse, captured at trigger time. */
  reuseSnapshot?: ChatPrefixSnapshot;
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
  getClassifierModel: ClassifyExecutionParams['getClassifierModel'];
  reuseSnapshot?: ChatPrefixSnapshot;
}

/** A watermarked pass reads and commits its rubric's watermark. */
interface PassPlan {
  rubric: LocalSignalsRubric;
  mode: WindowMode;
}

/**
 * Incremental rubrics classify only the tail since their watermark.
 * Whole-window rubrics (friction) classify the trigger's window but skip an
 * end they already classified, so one compaction is never classified, or
 * billed, twice. An incremental rubric on compaction (intent) keeps no
 * watermark: its overlap with the earlier tails is expected and cheap.
 */
function planWindow(
  rubric: LocalSignalsRubric,
  triggerReason: LocalSignalsTriggerReason
): WindowMode {
  if (!rubric.incremental) return WindowMode.WholeWindow;
  return triggerReason === 'compaction'
    ? WindowMode.Unwatermarked
    : WindowMode.Tail;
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
  { rubric, options }: PreparedRubricPass,
  snapshot: ChatPrefixSnapshot
): string {
  let base = buildRubricReuseInstruction(rubric, options);
  if (getRubricTranscriptPolicy(rubric.rubricId).issueTrackerContext) {
    base = withIssueTrackerContext(base);
  }
  if (!rubric.serializeWithMessageIds) return base;
  return `${base}\n\n${buildMessageIdLegend(snapshot.preparedHistory, snapshot.citableMessageIds)}`;
}

/**
 * Client-side LocalSignals. On certain triggers it serializes the current
 * context window and runs a one-shot classification per applicable rubric
 * through the standard LLM proxy (same engine as chat, billed as
 * `local-signals-classification` via the `x-message-call-type` header), then
 * persists each rubric's structured result under its own doc. Fully isolated
 * from the chat thread: the classifier turn is a `sendCompletion` one-shot, so
 * it is never persisted to the session store, rendered, or fed into compaction.
 *
 * A pass reads its watermark, picks its window, classifies and persists it,
 * and only then commits the window's end as the new watermark, in memory and
 * in the local sidecar. Passes that share a watermark run one at a time, so a
 * failed pass leaves nothing to undo. Own AbortController per pass,
 * fire-and-forget.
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
   * Per (session, watermark id), the last message classified: read from the
   * local sidecar on the key's first pass in this process (null when it holds
   * none), then set by each persisted pass.
   */
  private readonly watermarks = new Map<string, string | null>();

  /** Per (session, watermark id), the last queued pass. */
  private readonly passQueues = new Map<string, Promise<void>>();

  /**
   * Per session, the end message ids the server already holds a result for,
   * per rubric: live passes from any machine, Signals Async, and the fork
   * parent. Read once per session per process, and again after a failed read
   * or after the session sat idle for {@link LOCAL_SIGNALS_COVERAGE_REFRESH_MS};
   * it moves the watermark past slices this process has no local record of,
   * so a resumed, forked, or async-classified session is not classified again.
   */
  private readonly serverCoverage = new Map<
    string,
    {
      coverage: Promise<ReadonlyMap<string, ReadonlySet<string>>>;
      lastPassAt: number;
    }
  >();

  /**
   * Sessions whose persist returned 404 or 410: the server holds no session
   * doc to attach results to, so this process stops classifying them rather
   * than paying for a classifier round on every trigger. A session that was
   * only lagging replication is backfilled by signals-async.
   */
  private readonly stoppedSessionIds = new Set<string>();

  /** Fire-and-forget entry point. Never throws into the caller. */
  public trigger(params: ClassifyParams): void {
    void this.classifyAndPersist(params).catch((error: unknown) => {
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
    });
  }

  /**
   * The last message this (session, rubric) has classified: the local
   * watermark, moved past any later end the server already holds (another
   * machine, Signals Async, or the fork parent) so that history is not
   * classified, and billed, again.
   */
  private async readWatermark(
    sessionId: string,
    rubricId: string,
    messages: FactoryDroidMessage[]
  ): Promise<string | undefined> {
    const key = watermarkKey(sessionId, rubricId);
    if (!this.watermarks.has(key)) {
      this.watermarks.set(
        key,
        await readClassifiedWatermark(sessionId, rubricId)
      );
    }
    const local = this.watermarks.get(key) ?? undefined;
    const covered = (await this.getServerCoverage(sessionId)).get(rubricId);
    return furthestCoveredMessageId(messages, local, covered) ?? local;
  }

  private async getServerCoverage(
    sessionId: string
  ): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
    const now = Date.now();
    let entry = this.serverCoverage.get(sessionId);
    if (!entry || now - entry.lastPassAt > LOCAL_SIGNALS_COVERAGE_REFRESH_MS) {
      // The service is a process-wide singleton that outlives every session it
      // sees. An entry past the refresh window would be re-read on its next
      // pass anyway, so drop it here (off the hot path: only on a miss) rather
      // than hold every abandoned session's covered-id sets until exit.
      for (const [staleSessionId, stale] of this.serverCoverage) {
        if (now - stale.lastPassAt > LOCAL_SIGNALS_COVERAGE_REFRESH_MS) {
          this.serverCoverage.delete(staleSessionId);
        }
      }
      entry = {
        coverage: this.fetchServerCoverage(sessionId),
        lastPassAt: now,
      };
      this.serverCoverage.set(sessionId, entry);
    }
    entry.lastPassAt = now;
    try {
      return await entry.coverage;
    } catch {
      // A failed read is not coverage: this pass relies on the local watermark
      // and the next pass reads again.
      if (this.serverCoverage.get(sessionId) === entry) {
        this.serverCoverage.delete(sessionId);
      }
      return new Map();
    }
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
      throw error;
    }
  }

  private async classifyAndPersist({
    sessionId,
    messages,
    triggerReason,
  }: ClassifyParams): Promise<void> {
    if (messages.length === 0 || this.stoppedSessionIds.has(sessionId)) return;

    // A hidden fork copies the main transcript and adds the user's private
    // side exchange, so neither the classifier nor the Local Signals route may
    // see it; the same holds for a local-only session.
    const sessionService = getSessionService();
    const isCurrentSession = sessionService.getCurrentSessionId() === sessionId;
    if (
      isCurrentSession &&
      isSessionCloudSyncExcluded(sessionService.getCurrentSessionTags())
    ) {
      return;
    }

    // Gate the billed proxy call on the server-computed Advanced Analytics
    // entitlement, surfaced via the Local Signals classifier config, so it
    // never fires for non-enabled orgs.
    if (!isLocalSignalsClassificationEnabled()) return;

    // Run every rubric whose triggers include this reason as its own isolated
    // pass (own LLM call + own rubric-keyed persisted doc), concurrently. Each
    // secondary rubric has its own rollout gate and the org config can replace
    // each rubric's triggers, so filter before preparing passes: a disabled
    // signal must not incur inference or persistence work.
    const passes = filterSignalsRubricsForSession(
      getLocalSignalsRubrics(),
      Boolean(sessionService.getCallingSessionId(sessionId))
    ).flatMap((rubric): PassPlan[] =>
      isLocalSignalsRubricEnabled(rubric.rubricId) &&
      isLocalSignalsRubricTargeted({ rubric, triggerReason })
        ? [{ rubric, mode: planWindow(rubric, triggerReason) }]
        : []
    );
    // Resolve lazily inside the guarded pass lifecycle, once for all rubrics
    // and fallbacks in this trigger. Deduplicated triggers need no resolution.
    let classifierModel: Promise<ClassifierModelResolution> | undefined;
    const params: ClassifyExecutionParams = {
      sessionId,
      // A pass may wait behind an earlier one, so it judges the window as it
      // stood at the trigger.
      messages: [...messages],
      triggerReason,
      // Only compaction fires while the chat prefix still describes the window
      // being classified, so only it may reuse the warm prompt-cache prefix.
      // Execution also requires its model to match the resolved classifier.
      reuseSnapshot:
        triggerReason === 'compaction'
          ? getFreshChatPrefixSnapshot(
              sessionId,
              CHAT_PREFIX_SNAPSHOT_MAX_AGE_MS
            )
          : undefined,
      getClassifierModel: () => {
        classifierModel ??= resolveClassifierModel().then((resolution) => {
          this.recordClassifierFallback(triggerReason, resolution);
          return resolution;
        });
        return classifierModel;
      },
    };
    await Promise.all(passes.map((plan) => this.runRubricPass(plan, params)));
  }

  private async runRubricPass(
    plan: PassPlan,
    params: ClassifyExecutionParams
  ): Promise<void> {
    const run = (): Promise<void> => this.runPass(plan, params);
    if (plan.mode === WindowMode.Unwatermarked) return run();
    const key = watermarkKey(params.sessionId, plan.rubric.rubricId);
    const queued = (this.passQueues.get(key) ?? Promise.resolve()).then(
      run,
      run
    );
    this.passQueues.set(key, queued);
    try {
      await queued;
    } finally {
      if (this.passQueues.get(key) === queued) this.passQueues.delete(key);
    }
  }

  private async runPass(
    { rubric, mode }: PassPlan,
    {
      sessionId,
      messages,
      triggerReason,
      getClassifierModel,
      reuseSnapshot,
    }: ClassifyExecutionParams
  ): Promise<void> {
    if (this.stoppedSessionIds.has(sessionId)) return;
    const watermarked = mode !== WindowMode.Unwatermarked;
    const previousWatermark = watermarked
      ? await this.readWatermark(sessionId, rubric.rubricId, messages)
      : undefined;
    const window =
      mode === WindowMode.Tail
        ? sliceUnclassifiedTail(messages, previousWatermark)
        : messages;
    const startedAt = Date.now();
    const context = { sessionId, rubric, triggerReason, startedAt };
    if (window.length === 0) {
      this.logPass(context, 'eligibility', 'covered');
      return;
    }
    const endMessageId = window[window.length - 1].id;
    if (mode === WindowMode.WholeWindow && previousWatermark === endMessageId) {
      this.logPass(context, 'eligibility', 'covered');
      return;
    }
    this.logPass(context, 'eligibility', 'eligible');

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
    const prepared: PreparedRubricPass = {
      sessionId,
      rubric,
      options: { multipleArtifacts: resolveRubricMultipleArtifacts(rubric) },
      triggerReason,
      serialized,
      serializedTruncated,
      messageRange: {
        startMessageId: window[0].id,
        endMessageId,
        messageCount: window.length,
      },
      // Deterministic counts over the exact window this pass classifies, so
      // the metrics row always describes the same range as the classification.
      windowMetrics: computeWindowMetrics(window),
      startedAt,
      getClassifierModel,
      reuseSnapshot,
    };

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      LOCAL_SIGNALS_REQUEST_TIMEOUT_MS
    );
    Metrics.addToCounter(
      Metric.LOCAL_SIGNALS_CLASSIFY_COUNT,
      1,
      { reason: triggerReason, rubricId: rubric.rubricId },
      LOCAL_SIGNALS_METRIC_OPTIONS
    );
    let persisted: boolean;
    try {
      persisted = await this.classifyAndPersistRubric({
        prepared,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
    if (!persisted || !watermarked) return;
    this.watermarks.set(watermarkKey(sessionId, rubric.rubricId), endMessageId);
    await writeClassifiedWatermark(sessionId, rubric.rubricId, endMessageId);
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

  private async classifyAndPersistRubric({
    prepared,
    signal,
  }: {
    prepared: PreparedRubricPass;
    signal: AbortSignal;
  }): Promise<boolean> {
    const { sessionId, rubric, options, triggerReason } = prepared;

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
      // The watermark moves only on a persist, so the window is retried once a
      // classifier is available.
      if (!resolution.model) {
        this.recordClassifySkipped(prepared, resolution.skipReason);
        return false;
      }
      const classifierModel = resolution.model;
      const reuseSnapshot =
        prepared.reuseSnapshot?.modelId === classifierModel.modelId
          ? prepared.reuseSnapshot
          : undefined;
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
            prepared,
            snapshot: reuseSnapshot,
            classifierModel,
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
          prepared,
          signal,
          classifierModel,
          reasoningEffort: resolution.reasoningEffort,
        });
      }

      stage = 'parse';
      classification = rubric.buildClassification({
        rubricId: rubric.rubricId,
        rubricVersion: rubric.version,
        sessionId,
        text: result.completion.content,
        model: result.modelId,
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

    this.recordClassified(prepared, path);
    return this.persistClassification({
      prepared,
      classification,
      path,
      signal,
    });
  }

  /** Counts a pass the classifier answered. */
  private recordClassified(
    prepared: PreparedRubricPass,
    path: ClassifyPath
  ): void {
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
      const statusCode = extractHttpStatus(error) ?? 0;
      if (statusCode === 404 || statusCode === 410) {
        this.stoppedSessionIds.add(prepared.sessionId);
      }
      this.logPass(prepared, 'persist', signal.aborted ? 'timeout' : 'failed', {
        path,
        statusCode,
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
    prepared,
    snapshot,
    classifierModel,
    signal,
  }: {
    prepared: PreparedRubricPass;
    snapshot: ChatPrefixSnapshot;
    classifierModel: ResolveModelResult;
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
        instruction: buildReuseInstruction(prepared, snapshot),
        maxTokensOverride: clampClassifyMaxOutputTokens(
          classifierModel.customModel
        ),
        sessionId: prepared.sessionId,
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
    prepared: { sessionId, rubric, options, serialized },
    signal,
    classifierModel,
    reasoningEffort,
  }: {
    prepared: PreparedRubricPass;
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
      const transcript = getRubricTranscriptPolicy(rubric.rubricId)
        .issueTrackerContext
        ? withIssueTrackerContext(serialized)
        : serialized;
      const completion = await sendCompletion(client, {
        modelId,
        systemPrompt: buildRubricSystemPrompt(rubric, options),
        userContent: transcript,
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
