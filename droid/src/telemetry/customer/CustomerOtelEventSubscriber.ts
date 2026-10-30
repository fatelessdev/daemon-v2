/**
 * Forwards per-turn token usage from the agent event bus to the four
 * `droid.token.*` customer counters. Everything else the agent does is
 * reported by the agent trace (`@/telemetry/agent/AgentTelemetry`), which owns
 * the span-level token surface.
 *
 * Under the default `legacy` customer telemetry format, this subscriber also
 * replays the agent's message/tool events into the legacy event spans via
 * `CustomerEvents`, which the client routes to the organization's own sink
 * only, in place of the agent trace there. FAC-21282 tracks retiring that
 * surface once the default format flips to `genai`.
 */

import { randomUUID } from 'node:crypto';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  MessageContentBlockType,
  type FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';

import {
  AgentEvent,
  subscribeToAgentEventsAcrossScopes,
} from '@/events/AgentEventBus';
import { MAX_TRACKED_SESSION_ENTRIES } from '@/telemetry/agent/constants';
import { CustomerEvents } from '@/telemetry/customer/CustomerEvents';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { MetricName } from '@/telemetry/customer/enums';

/**
 * Joins every text block, system reminders included — the agent trace strips
 * them (`extractUserMessageText`), but the retired emitter did not, and the
 * legacy span bytes are frozen to the retired behavior.
 */
function extractTextContent(message: FactoryDroidMessage): string {
  if (!Array.isArray(message.content)) return '';
  return message.content
    .flatMap((block) =>
      block.type === MessageContentBlockType.Text ? [block.text] : []
    )
    .join('\n');
}

function extractToolUseBlocks(message: FactoryDroidMessage) {
  if (!Array.isArray(message.content)) return [];
  return message.content.flatMap((block) =>
    block.type === MessageContentBlockType.ToolUse ? [block] : []
  );
}

let unsubscribe: (() => void) | null = null;

/**
 * Current turn id per session, for the legacy event spans only. Set by the
 * first user message of a turn, kept across any queued messages drained
 * mid-turn, and read by every downstream event so all spans in a turn share
 * one prompt.id. Cleared on turn completion; transports that never emit
 * AgentTurnCompleted (the interactive TUI) rely on the same cap that bounds
 * the agent-side session maps.
 */
const promptIdBySession = new Map<string, string>();

/**
 * Replays agent events into the legacy event spans. Deleting this factory and
 * its spread below removes the whole legacy surface from the subscriber
 * (FAC-21282).
 */
function buildLegacyEventHandlers() {
  return {
    [AgentEvent.UserMessage]: (payload: {
      message: FactoryDroidMessage;
      sessionId: string;
    }) => {
      // Maintain prompt.id for the whole turn regardless of the content
      // gate so any enabled downstream span shares one id. AgentLoop
      // drains queued user messages after tool use and re-emits them
      // within the same turn; reuse the session's existing id so a
      // drained message doesn't rotate prompt.id mid-turn and split
      // correlation across the turn's spans.
      const existingPromptId = promptIdBySession.get(payload.sessionId);
      const promptId = existingPromptId ?? randomUUID();
      if (!existingPromptId) {
        promptIdBySession.set(payload.sessionId, promptId);
        if (promptIdBySession.size > MAX_TRACKED_SESSION_ENTRIES) {
          // Map iterates in insertion order, so the first key is the
          // session that least recently started a turn.
          const oldest = promptIdBySession.keys().next();
          if (!oldest.done) promptIdBySession.delete(oldest.value);
        }
      }
      const text = extractTextContent(payload.message);
      if (text) {
        CustomerEvents.emitUserMessage(text, payload.sessionId, promptId);
      }
    },

    [AgentEvent.AssistantMessage]: (payload: {
      message: FactoryDroidMessage;
      sessionId: string;
    }) => {
      const promptId = promptIdBySession.get(payload.sessionId);
      const text = extractTextContent(payload.message);
      if (text) {
        CustomerEvents.emitAssistantMessage(text, payload.sessionId, promptId);
      }

      for (const toolUse of extractToolUseBlocks(payload.message)) {
        CustomerEvents.emitToolCall(
          toolUse.name,
          toolUse.id,
          toolUse.input,
          payload.sessionId,
          promptId
        );
      }
    },

    [AgentEvent.ToolCallComplete]: (payload: {
      id: string;
      result: string;
      isError: boolean;
      sessionId: string;
    }) => {
      CustomerEvents.emitToolResult(
        payload.id,
        payload.result,
        payload.isError,
        payload.sessionId,
        promptIdBySession.get(payload.sessionId)
      );
    },
  };
}

/**
 * Start forwarding turn token usage to the customer token counters.
 * Idempotent.
 *
 * Safe to call before the remote flag fetch settles: SensitiveCustomerOtel is
 * read per turn, so counters begin on the first turn after the flag arrives
 * rather than needing the subscriber to be started again.
 *
 * The legacy event handlers are wired only when the client actually routes
 * the legacy event spans to the customer sink. That decision is made once, at
 * pipeline construction, so reading it once here cannot go stale.
 */
export function startCustomerOtelEventSubscriber(options?: {
  /** Whether to emit the five legacy event spans; see `CustomerEvents`. */
  emitLegacyEventSpans?: boolean;
}): void {
  if (unsubscribe) return;

  const emitLegacyEventSpans = options?.emitLegacyEventSpans ?? false;

  logInfo('[CustomerOtelEventSubscriber] subscribing to agent events', {
    state: `emitLegacyEventSpans=${emitLegacyEventSpans}`,
  });

  unsubscribe = subscribeToAgentEventsAcrossScopes({
    ...(emitLegacyEventSpans ? buildLegacyEventHandlers() : {}),

    [AgentEvent.AgentTurnCompleted]: (payload) => {
      // Read the flag live rather than a value captured at startup: the
      // remote flag fetch settles after telemetry starts, and token telemetry
      // should begin once it does.
      if (getFlag(FactoryFeatureFlags.SensitiveCustomerOtel)) {
        const {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
        } = payload.tokenUsage;

        if (emitLegacyEventSpans) {
          CustomerEvents.emitTurnComplete(
            {
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheWriteTokens: cacheCreationTokens,
            },
            payload.sessionId,
            promptIdBySession.get(payload.sessionId)
          );
        }

        if (inputTokens) {
          CustomerMetrics.addToCounter(
            MetricName.TOKEN_INPUT_USAGE,
            inputTokens
          );
        }
        if (outputTokens) {
          CustomerMetrics.addToCounter(
            MetricName.TOKEN_OUTPUT_USAGE,
            outputTokens
          );
        }
        if (cacheReadTokens) {
          CustomerMetrics.addToCounter(
            MetricName.TOKEN_CACHE_READ_USAGE,
            cacheReadTokens
          );
        }
        if (cacheCreationTokens) {
          CustomerMetrics.addToCounter(
            MetricName.TOKEN_CACHE_WRITE_USAGE,
            cacheCreationTokens
          );
        }
      }

      promptIdBySession.delete(payload.sessionId);
    },
  });
}
