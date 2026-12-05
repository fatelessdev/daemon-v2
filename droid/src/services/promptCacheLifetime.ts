import fs from 'fs';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { LLMMessageCallType } from '@factory/common/llm';
import { SESSION_TAG_MISSION_WORKER } from '@factory/common/session';
import { ONE_HOUR_CACHE_CONTROL } from '@factory/droid-core/llms/client/constants';
import { RetryStrategy } from '@factory/droid-core/llms/client/enums';
import {
  sendPromptCachePromotion,
  sendPromptCacheRefresh,
} from '@factory/droid-core/llms/client/sendMessage';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import {
  ApiProvider,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { AnthropicConversationCacheMode } from '@factory/droid-sdk-core/protocol/shared';
import { logInfo, logWarn } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import { getLLMConfig, getRequestPromptCacheTtl } from '@factory/utils/llm';
import {
  hasAutomationSessionTag,
  hasTaskSubagentSessionTag,
  isMissionV2AgentSession,
  isMissionV2OrchestratorSession,
} from '@factory/utils/session';

import { getEnv } from '@/environment';
import { getTuiModelConfig } from '@/models/config';
import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getFreshChatPrefixSnapshot } from '@/services/local-signals/chatPrefixCacheContext';
import type { ChatPrefixSnapshot } from '@/services/local-signals/types';
import { SideChatPrefixFieldsSchema } from '@/services/schemas';
import { getEffectiveAnthropicConversationCacheMode } from '@/services/SettingsService';

import type { CacheLabel } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { LogMetadata } from '@factory/logging';
import type { PromptCacheTtl } from '@factory/utils/llm';

/** Refresh just inside the TTL so the read lands before the entry expires. */
const KEEP_WARM_REFRESH_DELAY_MS = 4 * 60 * 1000 + 30 * 1000;
const KEEP_WARM_MIN_CONTEXT_TOKENS = 50_000;
/** About twenty minutes of waiting at one refresh per refresh delay. */
const KEEP_WARM_MAX_REFRESHES = 4;
/** How long one side question counts as the user still being in a side chat. */
const KEEP_WARM_SIDE_CHAT_ACTIVE_MS = 10 * 60 * 1000;

interface SideChatDemand {
  lastAt: number;
  /**
   * Transcripts of the forks behind the side chats, which their client
   * deletes when the user closes the side chat. Unset once a fork arrives
   * whose files go away after each answer instead (the TUI's), because then a
   * missing file does not mean the side chat closed.
   */
  files?: string[];
}

/** What keeps the idle prefix worth refreshing; at least one is set. */
interface KeepWarmDemand {
  sideChat?: SideChatDemand;
  subagentsRunning?: () => boolean;
}

interface KeepWarm {
  refreshCount: number;
  demand: KeepWarmDemand;
}

/**
 * The one timed request an idle prefix has scheduled or in flight: the
 * promotion that moves a five-minute prefix to one hour, or a keep-warm
 * refresh that restarts its TTL.
 */
type IdleAction = { kind: 'promote' | 'refresh' } & (
  | { state: 'scheduled'; timer: ReturnType<typeof setTimeout> }
  | { state: 'running'; abortController: AbortController }
);

interface IdlePrefix {
  /**
   * Main's last prefix, held here so the LocalSignals store can evict at its
   * own window. The record is dropped once the provider has dropped it.
   */
  snapshot: ChatPrefixSnapshot;
  /** When the provider last read the prefix: its capture, then each refresh. */
  lastReadAt: number;
  /** How long the provider keeps the prefix after each read. */
  ttl: PromptCacheTtl;
  releaseTimer?: ReturnType<typeof setTimeout>;
  /**
   * Set while a side chat or Task wait wants the prefix refreshed. With no
   * action scheduled, keep-warm waits for a demand while the provider may
   * still hold the prefix.
   */
  keepWarm?: KeepWarm;
  action?: IdleAction;
  /** A prefix gets one promotion attempt; once it fails, keep-warm owns it. */
  promotionFailed?: boolean;
}

const idlePrefixes = new Map<string, IdlePrefix>();

function getKeepWarmRefreshDelayMs(): number {
  return (
    getEnv().extras.e2ePromptCacheRefreshDelayMs ?? KEEP_WARM_REFRESH_DELAY_MS
  );
}

/**
 * The session facts that choose a request's conversation TTL. Every key is
 * required, though its value may be undefined, because an omitted tag, origin,
 * or decomposition type would silently admit an unattended session.
 */
interface ConversationCacheSession {
  sessionTags: ChatPrefixSnapshot['sessionTags'];
  sessionOrigin: ChatPrefixSnapshot['sessionOrigin'];
  decompSessionType: ChatPrefixSnapshot['decompSessionType'];
  modelId: string;
}

/**
 * A session a user can leave idle between turns: a stream-jsonrpc host
 * session, not a local or remote Task child, mission worker, or automation,
 * which run to completion unattended.
 */
function waitsOnUser(session: ConversationCacheSession): boolean {
  return (
    getDroidRuntimeService().isJsonRpcMode() &&
    !hasTaskSubagentSessionTag(session.sessionTags) &&
    session.decompSessionType !== DecompSessionType.Worker &&
    !session.sessionTags?.some(
      (tag) => tag.name === SESSION_TAG_MISSION_WORKER
    ) &&
    !hasAutomationSessionTag(session.sessionTags) &&
    session.sessionOrigin !== SessionOrigin.Automation
  );
}

/**
 * Whether a request's conversation breakpoints use Anthropic's one-hour TTL
 * instead of five minutes. The TTL must be chosen by the request that writes
 * the entry: a later replay that reads a live five-minute entry only restarts
 * its five minutes, even with one-hour breakpoints, and a replay with any other
 * thinking configuration writes a parallel entry the next turn cannot read.
 *
 * Workstreams orchestrators often sit idle while their agents work, and
 * Workstreams agents while long commands run; each role follows its own gate.
 * Other sessions a user can leave idle follow the Anthropic conversation cache
 * setting when it is one hour. A one-hour write costs less than re-writing the
 * whole prefix after an idle gap. With five minutes and one-hour keepalives,
 * turns write five minutes and {@link holdIdlePromptCachePrefix} moves an idle
 * prefix to one hour. Custom (BYOK) Anthropic models qualify too. An
 * unresolved model does not, because its config describes the default model
 * rather than the one being sent.
 */
export function usesOneHourConversationCache(
  session: ConversationCacheSession
): boolean {
  const wantsOneHour =
    (getFlag(FactoryFeatureFlags.OrchestratorOneHourCache) &&
      isMissionV2OrchestratorSession(session.sessionTags)) ||
    (getFlag(FactoryFeatureFlags.WorkstreamAgentOneHourCache) &&
      isMissionV2AgentSession(session.sessionTags)) ||
    (getEffectiveAnthropicConversationCacheMode() ===
      AnthropicConversationCacheMode.OneHour &&
      waitsOnUser(session));
  if (!wantsOneHour) {
    return false;
  }
  const config = getTuiModelConfig(session.modelId);
  return (
    config.modelProvider === ModelProvider.ANTHROPIC &&
    !config.isUnknownFallback
  );
}

/**
 * The conversation breakpoints decide when the prefix main reads next
 * expires; the system block before them is always one hour. The provider lock
 * is the route that served the prefix (AgentLoop records it after each send),
 * and a custom model's own endpoint has none. Routing affinity plays no part:
 * a side chat reads this session's prefix, not another session's.
 */
function providerCacheTtl(
  snapshot: ChatPrefixSnapshot,
  blocks: readonly CacheLabel[] = snapshot.preparedHistory.flatMap((message) =>
    Array.isArray(message.content) ? message.content : []
  )
): PromptCacheTtl | undefined {
  return getRequestPromptCacheTtl(
    snapshot.providerRouting.apiProviderLock,
    getTuiModelConfig(snapshot.modelId).modelProvider,
    blocks
  );
}

function hasExpired(idle: IdlePrefix, at: number = Date.now()): boolean {
  return at - idle.lastReadAt >= idle.ttl.ms;
}

async function createKeepWarmClient(snapshot: ChatPrefixSnapshot) {
  // Load the heavy LLM wiring only when a timer fires. Importing it from the
  // scheduler's module graph creates a cycle through the Task executor.
  const { createOneShotSendMessageClient } =
    await import('@/services/llmStreamingClient');
  return createOneShotSendMessageClient({
    retryStrategy: RetryStrategy.NoRetry,
    tools: snapshot.tools,
    providerRouting: snapshot.providerRouting,
    promptCacheSessionId: snapshot.promptCacheSessionId,
    messageCallType: LLMMessageCallType.SideChatKeepWarm,
  });
}

/** Stops the prefix's scheduled or in-flight action. */
function cancelAction(idle: IdlePrefix): void {
  const { action } = idle;
  if (action?.state === 'scheduled') clearTimeout(action.timer);
  if (action?.state === 'running') action.abortController.abort();
  idle.action = undefined;
}

/** Ends keep-warm along with any refresh it has scheduled or in flight. */
function endKeepWarm(idle: IdlePrefix): void {
  if (idle.action?.kind === 'refresh') cancelAction(idle);
  idle.keepWarm = undefined;
}

function isCurrentIdle(sessionId: string, idle: IdlePrefix): boolean {
  return idlePrefixes.get(sessionId) === idle;
}

/** Stops the prefix's work and forgets it. */
function releaseIdle(sessionId: string, idle: IdlePrefix): void {
  cancelAction(idle);
  idle.keepWarm = undefined;
  clearTimeout(idle.releaseTimer);
  idle.releaseTimer = undefined;
  if (isCurrentIdle(sessionId, idle)) idlePrefixes.delete(sessionId);
}

/**
 * Release the prefix when the provider drops it. An in-flight action reads
 * the cache and reschedules this when it settles.
 */
function scheduleRelease(sessionId: string, idle: IdlePrefix): void {
  clearTimeout(idle.releaseTimer);
  idle.releaseTimer = setTimeout(
    () => {
      if (idle.action?.state !== 'running') releaseIdle(sessionId, idle);
    },
    Math.max(0, idle.lastReadAt + idle.ttl.ms - Date.now())
  );
  idle.releaseTimer.unref?.();
}

/**
 * Stop side-chat keep-warm and forget main's idle prefix when agent activity
 * resumes or the session closes.
 */
export function releaseIdlePromptCachePrefix(sessionId: string): void {
  const idle = idlePrefixes.get(sessionId);
  if (idle) releaseIdle(sessionId, idle);
}

/**
 * Forget every idle prefix in this process.
 *
 * Called when the model or reasoning effort changes: a refresh would warm a
 * prefix for settings the session has left, so nothing would ever read it
 * back. Hosted agents release only their own session; process shutdown
 * outside a runtime scope can still clear all entries.
 */
export function releaseAllIdlePromptCachePrefixes(): void {
  const scope = getAgentRuntimeScope();
  if (scope) {
    if (scope.sessionId) releaseIdlePromptCachePrefix(scope.sessionId);
    return;
  }
  for (const sessionId of [...idlePrefixes.keys()]) {
    releaseIdlePromptCachePrefix(sessionId);
  }
}

/**
 * Main's idle prefix while the provider may still hold it, so a /btw fork can
 * start from the bytes main last sent even after the LocalSignals store
 * evicted them.
 */
export function getHeldPromptCacheSnapshot(
  sessionId: string
): ChatPrefixSnapshot | undefined {
  return idlePrefixes.get(sessionId)?.snapshot;
}

/**
 * When the provider drops the prefix the session's next request would read:
 * one TTL after its last read, a keep-warm refresh included. Undefined when
 * no prefix is recorded or its route documents no cache lifetime.
 */
export function getPromptCacheExpiresAt(sessionId: string): number | undefined {
  const idle = idlePrefixes.get(sessionId);
  if (idle) return idle.lastReadAt + idle.ttl.ms;
  const snapshot = getFreshChatPrefixSnapshot(
    sessionId,
    Number.MAX_SAFE_INTEGER
  );
  const ttl = snapshot && providerCacheTtl(snapshot);
  return snapshot && ttl ? snapshot.capturedAt + ttl.ms : undefined;
}

/**
 * Hold the latest prepared request prefix until the provider drops it. A route
 * with no documented cache lifetime gets no hold. Repeated idle signals for
 * the same prefix keep one record.
 */
function holdLatestPrefix(sessionId: string): IdlePrefix | undefined {
  const snapshot = getFreshChatPrefixSnapshot(
    sessionId,
    Number.MAX_SAFE_INTEGER
  );
  const held = idlePrefixes.get(sessionId);
  if (!snapshot || held?.snapshot.capturedAt === snapshot.capturedAt) {
    return held;
  }
  if (held) releaseIdle(sessionId, held);
  const ttl = providerCacheTtl(snapshot);
  if (!ttl) return undefined;
  const idle: IdlePrefix = {
    snapshot,
    lastReadAt: snapshot.capturedAt,
    ttl,
  };
  idlePrefixes.set(sessionId, idle);
  scheduleRelease(sessionId, idle);
  return idle;
}

function logKeepWarm(
  metadata: Pick<
    LogMetadata,
    | 'sessionId'
    | 'newSessionId'
    | 'isEnabled'
    | 'modelId'
    | 'state'
    | 'reason'
    | 'source'
    | 'count'
    | 'durationMs'
    | 'cacheReadInputTokens'
    | 'cachedTokensWritten'
    | 'inputTokens'
    | 'outputTokens'
  >
): void {
  logInfo('[Prompt-Caching] Keep-warm', {
    ...metadata,
    name: 'prompt_cache_keep_warm',
    type: 'llm_prompt_cache',
  });
}

function keepWarmModelSkipReason(
  snapshot: ChatPrefixSnapshot
): string | undefined {
  const config = getTuiModelConfig(snapshot.modelId);
  if (config.modelProvider !== ModelProvider.ANTHROPIC) {
    return 'not_anthropic';
  }
  if (config.isCustom || config.modelId === undefined) {
    return 'custom_model';
  }
  // Vertex shares a cache entry only between requests with the same
  // max_tokens, so a one-token refresh writes a new entry the turn cannot read.
  if (
    snapshot.providerRouting.apiProviderLock === ApiProvider.VERTEX_ANTHROPIC
  ) {
    return 'vertex_max_tokens';
  }
  // Anthropic requires max_tokens above a fixed thinking budget, so a refresh
  // could generate up to that budget instead of one token.
  const thinking = getLLMConfig({ modelId: config.modelId }).thinking?.(
    snapshot.reasoningEffort
  )?.thinking;
  return thinking?.type === 'enabled' ? 'budget_thinking' : undefined;
}

function keepWarmSkipReason(idle: IdlePrefix | undefined): string | undefined {
  // Main is mid-turn, or the provider already dropped its idle prefix.
  if (!idle) return 'no_idle_prefix';
  if (hasExpired(idle)) return 'expired';
  // The prefix already outlives an idle gap, so replaying it gains nothing.
  if (idle.ttl.ttl === ONE_HOUR_CACHE_CONTROL.ttl) return 'one_hour_ttl';
  return keepWarmModelSkipReason(idle.snapshot);
}

function promotedCacheTtl(
  snapshot: ChatPrefixSnapshot
): PromptCacheTtl | undefined {
  return providerCacheTtl(snapshot, [
    { cache_control: ONE_HOUR_CACHE_CONTROL },
  ]);
}

/**
 * Why an idle prefix gets no one-hour promotion, if it doesn't. Beyond the
 * keep-warm rules, the promotion needs the turn's reply to end its entry on,
 * a next turn that repeats the prefix, a session a user can leave idle, and a
 * route that keeps one-hour entries.
 */
function promotionSkipReason(idle: IdlePrefix): string | undefined {
  const { snapshot } = idle;
  if (idle.promotionFailed) return 'promotion_failed';
  if (idle.action?.kind === 'promote') return 'promotion_pending';
  // Keep-warm started before the setting asked for a promotion, and a
  // promotion never preempts its refreshes.
  if (idle.keepWarm) return 'keep_warm';
  if (!snapshot.reply) return 'no_reply';
  // The structured-output instruction is in this turn's system message only,
  // so the next turn's request shares none of the promoted entry.
  if (SideChatPrefixFieldsSchema.safeParse(snapshot).data?.hasOutputFormat) {
    return 'output_format';
  }
  if (
    !waitsOnUser({
      sessionTags: snapshot.sessionTags,
      sessionOrigin: snapshot.sessionOrigin,
      decompSessionType: snapshot.decompSessionType,
      modelId: snapshot.modelId,
    })
  ) {
    return 'unattended';
  }
  const skipReason = keepWarmSkipReason(idle);
  if (skipReason !== undefined) return skipReason;
  return promotedCacheTtl(snapshot)?.ttl === ONE_HOUR_CACHE_CONTROL.ttl
    ? undefined
    : 'no_one_hour_route';
}

/**
 * Schedules the prefix's action one refresh delay after the provider last
 * read it, just inside its TTL, unless another action is already scheduled or
 * in flight. `run` is the action's runner, passed in because the runners
 * schedule their own follow-ups and `no-use-before-define` rejects a direct
 * call in either order.
 */
function scheduleAction(
  idle: IdlePrefix,
  kind: IdleAction['kind'],
  run: () => Promise<void>
): void {
  if (idle.action) return;
  const timer = setTimeout(
    () => {
      void run();
    },
    Math.max(0, idle.lastReadAt + getKeepWarmRefreshDelayMs() - Date.now())
  );
  timer.unref?.();
  idle.action = { kind, state: 'scheduled', timer };
}

/** Takes the fired action off the current prefix, if it is still scheduled. */
function claimScheduledAction(
  sessionId: string,
  idle: IdlePrefix,
  kind: IdleAction['kind']
): boolean {
  if (
    !isCurrentIdle(sessionId, idle) ||
    idle.action?.state !== 'scheduled' ||
    idle.action.kind !== kind
  ) {
    return false;
  }
  idle.action = undefined;
  return true;
}

type KeepWarmClient = Awaited<ReturnType<typeof createKeepWarmClient>>;
type ReplayResult = Awaited<ReturnType<typeof sendPromptCacheRefresh>>;
type ReplayOutcome = 'completed' | 'incomplete' | 'failed' | 'cancelled';

/**
 * Sends one replay of the held prefix as its running action. Both actions
 * share the client, the abort a new turn sends, the skip for a prefix the
 * provider already dropped, and the release timer once the replay settles;
 * they differ only in `send`. `onCompleted` records a completed replay
 * before the release is rescheduled.
 */
async function replayPrefix(
  sessionId: string,
  idle: IdlePrefix,
  kind: IdleAction['kind'],
  logContext: { source: string; count?: number },
  send: (
    client: KeepWarmClient,
    abortSignal: AbortSignal
  ) => Promise<ReplayResult>,
  onCompleted: (startedAt: number, usage: ReplayResult['usage']) => void
): Promise<ReplayOutcome> {
  const { snapshot } = idle;
  const action: IdleAction = {
    kind,
    state: 'running',
    abortController: new AbortController(),
  };
  const { signal } = action.abortController;
  idle.action = action;
  try {
    const client = await createKeepWarmClient(snapshot);
    if (signal.aborted) return 'cancelled';
    const startedAt = Date.now();
    // A timer can fire late, for example after the machine sleeps, when the
    // provider has dropped the prefix and a replay would re-write all of it.
    if (hasExpired(idle, startedAt)) {
      logKeepWarm({
        sessionId,
        modelId: snapshot.modelId,
        state: 'skipped',
        reason: 'expired',
        ...logContext,
      });
      releaseIdle(sessionId, idle);
      return 'cancelled';
    }
    const { completed, usage } = await send(client, signal);
    if (idle.action !== action || signal.aborted) return 'cancelled';
    if (!completed) return 'incomplete';
    onCompleted(startedAt, usage);
    return 'completed';
  } catch (error) {
    if (signal.aborted) return 'cancelled';
    logWarn(
      kind === 'promote'
        ? '[Prompt-Caching] Failed to promote cached prefix'
        : '[Prompt-Caching] Failed to refresh cached prefix',
      { sessionId, modelId: snapshot.modelId, cause: error }
    );
    return 'failed';
  } finally {
    if (idle.action === action) idle.action = undefined;
    if (isCurrentIdle(sessionId, idle)) scheduleRelease(sessionId, idle);
  }
}

/**
 * Closing a side chat deletes its forks' files, and no message about it
 * reaches this process, so a side chat counts as closed once none of its
 * forks' transcripts is left on disk. `files` is undefined when a fork's
 * file can't be watched, and empty once every watched fork closed.
 */
function allSideChatsClosed(sideChat: SideChatDemand): boolean {
  if (sideChat.files === undefined) return false;
  sideChat.files = sideChat.files.filter((file) => fs.existsSync(file));
  return sideChat.files.length === 0;
}

/** Why the side chats no longer wait on main, if they don't. */
function sideChatEndReason(sideChat: SideChatDemand): string | undefined {
  if (Date.now() - sideChat.lastAt > KEEP_WARM_SIDE_CHAT_ACTIVE_MS) {
    return 'side_chat_inactive';
  }
  return allSideChatsClosed(sideChat) ? 'side_chat_closed' : undefined;
}

/**
 * The demands still waiting on the session, as `source` names them
 * (`side_chat`, `subagents`, or both), or why none is any more.
 */
function liveKeepWarmDemand({
  sideChat,
  subagentsRunning,
}: KeepWarmDemand): { source: string } | { pauseReason: string } {
  const sideChatEnd = sideChat && sideChatEndReason(sideChat);
  const live = [
    ...(sideChat && !sideChatEnd ? ['side_chat'] : []),
    ...(subagentsRunning?.() ? ['subagents'] : []),
  ];
  return live.length > 0
    ? { source: live.join('+') }
    : { pauseReason: sideChatEnd ?? 'subagents_finished' };
}

async function refreshKeepWarm(
  sessionId: string,
  idle: IdlePrefix
): Promise<void> {
  const { keepWarm, snapshot } = idle;
  if (!claimScheduledAction(sessionId, idle, 'refresh') || !keepWarm) return;
  if (!getFlag(FactoryFeatureFlags.PromptCacheKeepWarm)) {
    idle.keepWarm = undefined;
    logKeepWarm({
      sessionId,
      modelId: snapshot.modelId,
      state: 'skipped',
      reason: 'disabled',
      count: keepWarm.refreshCount,
    });
    return;
  }
  const demand = liveKeepWarmDemand(keepWarm.demand);
  if ('pauseReason' in demand) {
    logKeepWarm({
      sessionId,
      modelId: snapshot.modelId,
      state: 'skipped',
      reason: demand.pauseReason,
      count: keepWarm.refreshCount,
    });
    return;
  }
  const { source } = demand;
  const outcome = await replayPrefix(
    sessionId,
    idle,
    'refresh',
    { source, count: keepWarm.refreshCount },
    (client, abortSignal) =>
      sendPromptCacheRefresh(client, {
        sessionId,
        modelId: snapshot.modelId,
        isSpecMode: snapshot.isSpecMode,
        reasoningEffort: snapshot.reasoningEffort,
        systemMessage: snapshot.systemMessage,
        preparedHistory: snapshot.preparedHistory,
        abortSignal,
      }),
    (startedAt, usage) => {
      keepWarm.refreshCount += 1;
      idle.lastReadAt = startedAt;
      logKeepWarm({
        sessionId,
        modelId: snapshot.modelId,
        state: 'refreshed',
        source,
        count: keepWarm.refreshCount,
        cacheReadInputTokens: usage.cacheReadInputTokens,
        cachedTokensWritten: usage.cacheCreationInputTokens,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      });
    }
  );
  if (outcome !== 'completed' || idle.keepWarm !== keepWarm) return;
  if (keepWarm.refreshCount < KEEP_WARM_MAX_REFRESHES) {
    scheduleAction(idle, 'refresh', () => refreshKeepWarm(sessionId, idle));
  } else {
    // The capped prefix is not refreshed again, so a later question
    // starts over and finds none.
    releaseIdle(sessionId, idle);
  }
}

/**
 * Schedules the next refresh of waiting keep-warm while the provider still
 * holds the prefix and no other action is scheduled or in flight.
 */
function resumeKeepWarm(sessionId: string, idle: IdlePrefix): void {
  if (idle.keepWarm && isCurrentIdle(sessionId, idle) && !hasExpired(idle)) {
    scheduleAction(idle, 'refresh', () => refreshKeepWarm(sessionId, idle));
  }
}

function keepsOneHourAlive(): boolean {
  return (
    getEffectiveAnthropicConversationCacheMode() ===
    AnthropicConversationCacheMode.FiveMinutesWithOneHourKeepalive
  );
}

/**
 * Sends the scheduled promotion. Keep-warm demands admitted meanwhile wait on
 * it: a promotion ends keep-warm, and a failed one hands the prefix to
 * keep-warm while the provider still holds the five-minute entry.
 */
async function promote(sessionId: string, idle: IdlePrefix): Promise<void> {
  if (!claimScheduledAction(sessionId, idle, 'promote')) return;
  const { snapshot } = idle;
  const { reply } = snapshot;
  const ttl = promotedCacheTtl(snapshot);
  let outcome: ReplayOutcome = 'failed';
  if (!keepsOneHourAlive()) {
    // The setting, or the flag behind it, changed since the turn ended.
    logKeepWarm({
      sessionId,
      modelId: snapshot.modelId,
      state: 'skipped',
      reason: 'disabled',
      source: 'promotion',
    });
  } else if (reply && ttl) {
    outcome = await replayPrefix(
      sessionId,
      idle,
      'promote',
      { source: 'promotion' },
      (client, abortSignal) =>
        sendPromptCachePromotion(client, {
          sessionId,
          modelId: snapshot.modelId,
          isSpecMode: snapshot.isSpecMode,
          reasoningEffort: snapshot.reasoningEffort,
          systemMessage: snapshot.systemMessage,
          preparedHistory: snapshot.preparedHistory,
          reply,
          abortSignal,
        }),
      (startedAt, usage) => {
        idle.lastReadAt = startedAt;
        idle.ttl = ttl;
        idle.keepWarm = undefined;
        logKeepWarm({
          sessionId,
          modelId: snapshot.modelId,
          state: 'promoted',
          source: 'promotion',
          cacheReadInputTokens: usage.cacheReadInputTokens,
          cachedTokensWritten: usage.cacheCreationInputTokens,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
        });
      }
    );
  }
  if (outcome === 'completed') return;
  if (outcome === 'incomplete') {
    logKeepWarm({
      sessionId,
      modelId: snapshot.modelId,
      state: 'skipped',
      reason: 'reply_not_cacheable',
      source: 'promotion',
    });
  }
  idle.promotionFailed = true;
  if (outcome !== 'cancelled') resumeKeepWarm(sessionId, idle);
}

/**
 * With five-minute turns and one-hour keepalives, schedule the promotion of a
 * newly idle prefix one refresh delay after the provider last read it, just
 * inside its five minutes. A turn that resumes first cancels it.
 */
function schedulePromotion(sessionId: string, idle: IdlePrefix): void {
  if (!keepsOneHourAlive()) return;
  const skipReason = promotionSkipReason(idle);
  // A repeated hold keeps the first attempt, and unattended sessions are
  // never promoted, so none of these is worth a line per hold.
  if (
    skipReason === 'promotion_pending' ||
    skipReason === 'promotion_failed' ||
    skipReason === 'unattended'
  ) {
    return;
  }
  logKeepWarm({
    sessionId,
    modelId: idle.snapshot.modelId,
    state: skipReason === undefined ? 'promotion_scheduled' : 'skipped',
    ...(skipReason !== undefined && { reason: skipReason }),
    source: 'promotion',
  });
  if (skipReason !== undefined) return;
  scheduleAction(idle, 'promote', () => promote(sessionId, idle));
}
/** Adds a side chat to those already waiting, keeping their forks' files. */
function joinSideChats(
  waiting: SideChatDemand | undefined,
  next: SideChatDemand
): SideChatDemand {
  return {
    lastAt: next.lastAt,
    files: waiting
      ? waiting.files && next.files && [...waiting.files, ...next.files]
      : next.files,
  };
}

/**
 * Admits one demand on the idle prefix: starts keep-warm for it or adds it to
 * running keep-warm, then schedules the next refresh. Starting keep-warm must
 * pass the prefix's rules before the entry point's `entrySkipReason`; running
 * keep-warm already passed them, and its refresh owns the expiry, since a
 * refresh in flight past the old expiry renews it. Returns why the demand was
 * not admitted, if it wasn't.
 */
function admitKeepWarmDemand(
  sessionId: string,
  idle: IdlePrefix | undefined,
  demand: KeepWarmDemand,
  entrySkipReason?: string
): string | undefined {
  const skipReason =
    (idle?.keepWarm ? undefined : keepWarmSkipReason(idle)) ?? entrySkipReason;
  if (skipReason !== undefined || !idle) return skipReason;
  if (idle.keepWarm) {
    const waiting = idle.keepWarm.demand;
    if (demand.sideChat) {
      waiting.sideChat = joinSideChats(waiting.sideChat, demand.sideChat);
    }
    if (demand.subagentsRunning) {
      waiting.subagentsRunning = demand.subagentsRunning;
    }
  } else {
    idle.keepWarm = { refreshCount: 0, demand };
  }
  resumeKeepWarm(sessionId, idle);
  return undefined;
}

/**
 * Keep an idle session's Anthropic cache entry warm while the user asks /btw
 * side questions. A side question forks the main session through the process
 * that owns it, so a fork is the signal the user is still in a side chat. A
 * question the TUI asks while the previous answer streams reuses that fork, so
 * this process does not see it. Refreshes replay the exact last prefix one
 * refresh delay after the previous read, stop after
 * {@link KEEP_WARM_MAX_REFRESHES} per prefix, once the side chat goes quiet or
 * once the user closes it, resume when a side question arrives while the
 * provider still holds the prefix, and end when the session starts a new turn.
 */
export function notePromptCacheSideChatActivity(
  sessionId: string,
  {
    contextTokens,
    forkSessionId,
    sideChatFile,
  }: {
    contextTokens: number;
    forkSessionId: string;
    /** The fork's transcript, when it stays on disk until its side chat closes. */
    sideChatFile?: string;
  }
): void {
  const idle = idlePrefixes.get(sessionId);
  const enabled = getFlag(FactoryFeatureFlags.PromptCacheKeepWarm);
  if (!enabled && idle?.keepWarm) endKeepWarm(idle);
  const count = idle?.keepWarm?.refreshCount;
  // The user may never return to main from a side chat, so only a large
  // prefix is worth refreshing on the chance.
  const smallContext =
    contextTokens < KEEP_WARM_MIN_CONTEXT_TOKENS ? 'small_context' : undefined;
  const skipReason = enabled
    ? admitKeepWarmDemand(
        sessionId,
        idle,
        {
          sideChat: {
            lastAt: Date.now(),
            ...(sideChatFile !== undefined && { files: [sideChatFile] }),
          },
        },
        smallContext
      )
    : (keepWarmSkipReason(idle) ?? smallContext);
  // One line per side question in both arms of the flag, so the cache hit
  // rate of main's next request can be compared between them.
  logKeepWarm({
    sessionId,
    newSessionId: forkSessionId,
    isEnabled: enabled,
    state: 'side_question',
    reason: skipReason ?? 'eligible',
    ...(idle && {
      modelId: idle.snapshot.modelId,
      durationMs: Date.now() - idle.lastReadAt,
    }),
    ...(count !== undefined && { count }),
  });
}

/**
 * Hold the session's latest prepared prefix while it waits on the user or its
 * Task children, until the provider drops it.
 *
 * Pass `subagentsRunning` when the wait is on Task children: they can
 * outlast the five-minute entry written by the request that launched them, and
 * the parent reads the prefix again once they finish, so the prefix is kept
 * warm at any size. Refreshes otherwise follow side-chat keep-warm: the same
 * model rules, delay, and cap, continuing while `subagentsRunning` holds or a
 * side chat stays active.
 *
 * With five-minute turns and one-hour keepalives, the prefix is instead
 * promoted to one hour once, one refresh delay after its last read, extended
 * by the turn's reply; keep-warm then has nothing left to refresh. Keep-warm
 * waits on the promotion and takes over if it fails.
 */
export function holdIdlePromptCachePrefix(
  sessionId: string,
  { subagentsRunning }: { subagentsRunning?: () => boolean } = {}
): void {
  const idle = holdLatestPrefix(sessionId);
  if (idle) schedulePromotion(sessionId, idle);
  if (
    !subagentsRunning?.() ||
    !getFlag(FactoryFeatureFlags.PromptCacheKeepWarm)
  ) {
    return;
  }
  const skipReason = admitKeepWarmDemand(sessionId, idle, {
    subagentsRunning,
  });
  logKeepWarm({
    sessionId,
    state: 'subagent_wait',
    reason: skipReason ?? 'eligible',
    ...(idle && { modelId: idle.snapshot.modelId }),
  });
}
