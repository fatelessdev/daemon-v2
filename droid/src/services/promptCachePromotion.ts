import { SESSION_TAG_MISSION_WORKER } from '@factory/common/session';
import { RetryStrategy } from '@factory/droid-core/llms/client/enums';
import { sendPromptCachePromotion } from '@factory/droid-core/llms/client/sendMessage';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { logWarn } from '@factory/logging';
import {
  hasAutomationSessionTag,
  hasSubagentSessionTag,
} from '@factory/utils/session';

import { getEnv } from '@/environment';
import { getTuiModelConfig } from '@/models/config';
import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getFreshChatPrefixSnapshot } from '@/services/local-signals/chatPrefixCacheContext';
import type { ChatPrefixSnapshot } from '@/services/local-signals/types';
import { isOneHourAnthropicCachingEnabled } from '@/services/SettingsService';

const PROMPT_CACHE_PROMOTION_DELAY_MS = 4 * 60 * 1000 + 30 * 1000;
const ATTEMPTED_CAPTURE_RETENTION_MS = 60 * 60 * 1000;

interface ScheduledPromotion {
  capturedAt: number;
  timer: ReturnType<typeof setTimeout>;
  abortController?: AbortController;
}

interface AttemptedCapture {
  capturedAt: number;
  attemptedAt: number;
}

const scheduledBySession = new Map<string, ScheduledPromotion>();
const attemptedCaptureBySession = new Map<string, AttemptedCapture>();

function isStreamJsonRpc(): boolean {
  return getDroidRuntimeService().isJsonRpcMode();
}

function getPromotionDelayMs(): number {
  return (
    getEnv().extras.e2ePromptCachePromotionDelayMs ??
    PROMPT_CACHE_PROMOTION_DELAY_MS
  );
}

function isPromotionEligible(
  snapshot: ChatPrefixSnapshot,
  subagentRunning: boolean
): boolean {
  if (!isOneHourAnthropicCachingEnabled()) {
    return false;
  }
  if (
    !isStreamJsonRpc() &&
    !(subagentRunning && getDroidRuntimeService().isAgentProcess())
  ) {
    return false;
  }
  if (
    hasSubagentSessionTag(snapshot.sessionTags) ||
    snapshot.decompSessionType === DecompSessionType.Worker ||
    snapshot.sessionTags?.some(
      (tag) => tag.name === SESSION_TAG_MISSION_WORKER
    ) ||
    hasAutomationSessionTag(snapshot.sessionTags) ||
    snapshot.sessionOrigin === SessionOrigin.Automation
  ) {
    return false;
  }
  if (
    getTuiModelConfig(snapshot.modelId).modelProvider !==
    ModelProvider.ANTHROPIC
  ) {
    return false;
  }
  return snapshot.preparedHistory.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((block) => block.cache_control !== undefined)
  );
}

async function promote(
  sessionId: string,
  snapshot: ChatPrefixSnapshot,
  scheduled: ScheduledPromotion
): Promise<void> {
  if (scheduledBySession.get(sessionId) !== scheduled) {
    return;
  }

  const abortController = new AbortController();
  scheduled.abortController = abortController;
  try {
    if (!isOneHourAnthropicCachingEnabled()) {
      return;
    }
    // Load the heavy LLM wiring only when the timer fires. Importing it from
    // the scheduler's module graph creates a cycle through the Task executor.
    const { createOneShotSendMessageClient } =
      await import('@/services/llmStreamingClient');
    const client = createOneShotSendMessageClient({
      retryStrategy: RetryStrategy.NoRetry,
      tools: snapshot.tools,
      providerRouting: snapshot.providerRouting,
      promptCacheSessionId: snapshot.promptCacheSessionId,
    });
    attemptedCaptureBySession.set(sessionId, {
      capturedAt: snapshot.capturedAt,
      attemptedAt: Date.now(),
    });
    await sendPromptCachePromotion(client, {
      sessionId,
      modelId: snapshot.modelId,
      isSpecMode: snapshot.isSpecMode,
      systemMessage: snapshot.systemMessage,
      preparedHistory: snapshot.preparedHistory,
      abortSignal: abortController.signal,
    });
  } catch (error) {
    if (!abortController.signal.aborted) {
      logWarn('[Prompt-Caching] Failed to promote cached prefix', {
        sessionId,
        modelId: snapshot.modelId,
        cause: error,
      });
    }
  } finally {
    if (scheduledBySession.get(sessionId) === scheduled) {
      scheduledBySession.delete(sessionId);
    }
  }
}

/** Cancel a pending or in-flight promotion when agent activity resumes. */
export function cancelPromptCachePromotion(sessionId: string): void {
  const scheduled = scheduledBySession.get(sessionId);
  if (!scheduled) {
    return;
  }
  clearTimeout(scheduled.timer);
  scheduled.abortController?.abort();
  scheduledBySession.delete(sessionId);
}

/**
 * Drop every pending promotion in this process.
 *
 * Called when the model or reasoning effort changes: the scheduled write would
 * warm a prefix for settings the session has left, so nothing would ever read
 * it back. Hosted agents cancel only their own session; process shutdown
 * outside a runtime scope can still clear all entries.
 */
export function cancelAllPromptCachePromotions(): void {
  const scope = getAgentRuntimeScope();
  if (scope) {
    if (scope.sessionId) cancelPromptCachePromotion(scope.sessionId);
    return;
  }
  // Map iteration tolerates deleting the current entry.
  for (const sessionId of scheduledBySession.keys()) {
    cancelPromptCachePromotion(sessionId);
  }
}

/**
 * Start the four-minute-thirty-second idle window for the latest prepared
 * request prefix.
 * Repeated idle signals for the same prefix share one timer.
 * A running subagent opts agent processes into promotion even when the parent
 * is otherwise noninteractive, because the wait can outlive the five-minute
 * cache entry used by the parent request.
 */
export function schedulePromptCachePromotion(
  sessionId: string,
  { subagentRunning = false }: { subagentRunning?: boolean } = {}
): void {
  for (const [attemptedSessionId, attempted] of attemptedCaptureBySession) {
    if (Date.now() - attempted.attemptedAt > ATTEMPTED_CAPTURE_RETENTION_MS) {
      attemptedCaptureBySession.delete(attemptedSessionId);
    }
  }
  const snapshot = getFreshChatPrefixSnapshot(
    sessionId,
    Number.MAX_SAFE_INTEGER
  );
  if (
    !snapshot ||
    !isPromotionEligible(snapshot, subagentRunning) ||
    attemptedCaptureBySession.get(sessionId)?.capturedAt === snapshot.capturedAt
  ) {
    return;
  }

  const existing = scheduledBySession.get(sessionId);
  if (existing?.capturedAt === snapshot.capturedAt) {
    return;
  }
  cancelPromptCachePromotion(sessionId);

  const scheduled: ScheduledPromotion = {
    capturedAt: snapshot.capturedAt,
    timer: setTimeout(() => {
      void promote(sessionId, snapshot, scheduled);
    }, getPromotionDelayMs()),
  };
  scheduled.timer.unref?.();
  scheduledBySession.set(sessionId, scheduled);
}

/** Release all promotion state when a session closes. */
export function clearPromptCachePromotion(sessionId: string): void {
  cancelPromptCachePromotion(sessionId);
  attemptedCaptureBySession.delete(sessionId);
}
