import {
  ContentBlock,
  FactoryDroidMessage,
  FactoryDroidMessageWithCaching,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo } from '@factory/logging';
import { isRouterModel } from '@factory/utils/llm';

import { isInjectedSummaryMessage } from '@/hooks/compaction/CompactionManager';
import {
  isSessionModelUpgradeAvailable,
  resolveUpgradeTarget,
} from '@/models/sessionModelUpgrade';
import { getSessionService } from '@/services/SessionService';
import {
  STUCK_PHRASE_NUDGE_TEXT,
  STUCK_THRESHOLD,
  STUCK_WINDOW_TURNS,
} from '@/utils/constants';
import { extractMessageText } from '@/utils/conversationCopy';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';
import { generateUUID } from '@/utils/uuid';

// Phrases derived from first-principles stuckness categories
// (approach-reset, reconsideration, mid-thought correction, failure
// ack, meta-uncertainty, step-back), not from eval-specific traces.
const STUCK_PHRASES: readonly string[] = [
  'different approach',
  'another approach',
  'try a different',
  'try another',
  'let me reconsider',
  'let me rethink',
  'need to rethink',
  'actually, wait',
  'wait, actually',
  'hmm, wait',
  'on second thought',
  "isn't working",
  "that didn't work",
  "this doesn't work",
  "i'm missing something",
  'must be missing',
  'step back',
];

function countPhrasesInBlock(block: ContentBlock): number {
  let text: string | undefined;
  if (block.type === MessageContentBlockType.Thinking) {
    text = block.thinking;
  } else if (block.type === MessageContentBlockType.Text) {
    text = block.text;
  }
  if (!text) return 0;
  const lower = text.toLowerCase();
  let count = 0;
  for (const phrase of STUCK_PHRASES) {
    let idx = 0;
    for (;;) {
      const next = lower.indexOf(phrase, idx);
      if (next === -1) break;
      count++;
      idx = next + phrase.length;
    }
  }
  return count;
}

export function countStuckPhraseSignals(
  history: FactoryDroidMessage[],
  windowTurns: number = STUCK_WINDOW_TURNS
): number {
  let assistantSeen = 0;
  let count = 0;
  for (let i = history.length - 1; i >= 0 && assistantSeen < windowTurns; i--) {
    const msg = history[i];
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    assistantSeen++;
    for (const block of msg.content) {
      count += countPhrasesInBlock(block);
    }
  }
  return count;
}

export function hasRecentUpgradeInvocation(
  history: FactoryDroidMessage[],
  windowTurns: number = STUCK_WINDOW_TURNS
): boolean {
  let assistantSeen = 0;
  for (let i = history.length - 1; i >= 0 && assistantSeen < windowTurns; i--) {
    const msg = history[i];
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    assistantSeen++;
    for (const block of msg.content) {
      if (
        block.type === MessageContentBlockType.ToolUse &&
        block.name === 'UpgradeSessionModel'
      ) {
        return true;
      }
    }
  }
  return false;
}

export function shouldInjectUpgradeNudge(
  history: FactoryDroidMessage[]
): boolean {
  if (hasRecentUpgradeInvocation(history)) return false;
  return countStuckPhraseSignals(history) >= STUCK_THRESHOLD;
}

/**
 * Newest real user message id, used as the one-shot latch key for the
 * stuck-phrase nudge: it fires at most once per user turn and a later user
 * message re-arms it.
 *
 * Deliberately anchors on the user turn rather than the assistant messages
 * that carry the stuck signal. That signal lives in a rolling window of
 * recent assistant turns with no natural per-occurrence identity, and on
 * echo-prone routed models the assistant repeats its reminder handling
 * ("...I have not expressed difficulty...") every send; latching on the
 * user turn collapses a genuine stuck streak to a single nudge instead of
 * one per response. Reminder-only synthetic user messages (text blocks that
 * are empty once system reminders are stripped) never anchor the turn, so
 * an injected nudge cannot shift the anchor and re-arm itself; attachment-
 * only prompts (image/document blocks without text) are real turns and do.
 * The injected compaction summary never anchors either: it is rebuilt with a
 * fresh id on every send, so latching on it would re-arm the nudge on every
 * request after a mid-turn compaction.
 */
export function findStuckNudgeSeedMessageId(
  history: FactoryDroidMessage[]
): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== MessageRole.User) continue;
    if (!msg.id || isInjectedSummaryMessage(msg)) continue;
    if (extractMessageText(msg)) return msg.id;
    if (
      Array.isArray(msg.content) &&
      msg.content.some((block) => block.type !== MessageContentBlockType.Text)
    ) {
      return msg.id;
    }
  }
  return undefined;
}

/**
 * Appends an uncached message without changing the prepared prefix.
 * No-op when no upgrade target is defined or
 * when the current turn is not router-driven: the cached router pick is
 * retained while either slot is still Auto Model, so explicit-model turns
 * (e.g. spec mode with a pinned model) must not receive upgrade nudges.
 *
 * The nudge is one-shot per seed: the current user turn nudges at most
 * once (latched via session settings so restarts and resumes do not
 * re-fire), while a later turn nudges again. Nothing is injected when the
 * upgrade chain cannot actually be used (org policy, availability) -- an
 * unsatisfiable nudge only bloats context and, on models that echo
 * reminder handling, leaks into output.
 */
export async function maybeInjectUpgradeNudge(
  history: FactoryDroidMessageWithCaching[]
): Promise<FactoryDroidMessageWithCaching[]> {
  const sessionService = getSessionService();
  if (!isRouterModel(sessionService.getDisplayActiveModel())) {
    return history;
  }
  const effective = sessionService.getEffectiveFactoryRouterModel();
  if (!isSessionModelUpgradeAvailable(effective)) {
    return history;
  }

  if (!shouldInjectUpgradeNudge(history)) {
    return history;
  }
  const seedMessageId = findStuckNudgeSeedMessageId(history);
  if (
    seedMessageId === undefined ||
    seedMessageId === sessionService.getStuckNudgeSeedMessageId()
  ) {
    return history;
  }

  // Resolved lazily so the common no-nudge send stays synchronous-cheap.
  // On failure `targetModelId` carries the first unusable candidate, so
  // success is keyed on `reason` being absent.
  const resolution = await resolveUpgradeTarget(
    sessionService.getDisplayActiveModel(),
    effective
  );
  if (
    resolution.reason !== undefined ||
    resolution.targetModelId === undefined
  ) {
    logInfo('[Model-Router] Suppressed upgrade nudge for unupgradable pick', {
      sessionId: sessionService.getCurrentSessionId() ?? undefined,
      reason: resolution.reason,
    });
    return history;
  }

  sessionService.setStuckNudgeSeedMessageId(seedMessageId);

  logInfo('[Model-Router] Injected upgrade nudge', {
    sessionId: sessionService.getCurrentSessionId() ?? undefined,
    reason: 'stuck_phrase',
  });

  const now = Date.now();
  return [
    ...history,
    {
      id: generateUUID(),
      role: MessageRole.User,
      content: [
        {
          type: MessageContentBlockType.Text,
          text: wrapInSystemReminder(STUCK_PHRASE_NUDGE_TEXT),
        },
      ],
      visibility: MessageVisibility.LLMOnly,
      createdAt: now,
      updatedAt: now,
    },
  ];
}
