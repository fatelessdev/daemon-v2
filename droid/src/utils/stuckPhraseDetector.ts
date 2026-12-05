import { createHash } from 'node:crypto';

import {
  ContentBlock,
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo } from '@factory/logging';
import { isRouterModel } from '@factory/utils/llm';
import { SYSTEM_REMINDER_MESSAGE_ID_PREFIX } from '@factory/utils/session';

import {
  isSessionModelUpgradeAvailable,
  resolveUpgradeTarget,
} from '@/models/sessionModelUpgrade';
import { ConversationStateManager } from '@/services/ConversationStateManager';
import { getSessionService } from '@/services/SessionService';
import {
  STUCK_PHRASE_NUDGE_TEXT,
  STUCK_THRESHOLD,
  STUCK_WINDOW_TURNS,
} from '@/utils/constants';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';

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

export function isUpgradeNudgeDue(history: FactoryDroidMessage[]): boolean {
  if (hasRecentUpgradeInvocation(history)) return false;
  return countStuckPhraseSignals(history) >= STUCK_THRESHOLD;
}

/**
 * Id of the user turn `history` is in, used as the one-shot latch key for
 * the stuck-phrase nudge: it fires at most once per user turn and a later
 * user message re-arms it.
 *
 * Deliberately anchors on the user turn rather than the assistant messages
 * that carry the stuck signal. That signal lives in a rolling window of
 * recent assistant turns with no natural per-occurrence identity, and on
 * echo-prone routed models the assistant repeats its reminder handling
 * ("...I have not expressed difficulty...") every send; latching on the
 * user turn collapses a genuine stuck streak to a single nudge instead of
 * one per response. The turn is the one a tool call records and a load
 * rebuilds, so a resumed run asks the transcript for the id the live run
 * stored under.
 */
function findStuckNudgeSeedMessageId(
  history: FactoryDroidMessage[]
): string | undefined {
  return history.findLast((row) =>
    ConversationStateManager.isVisibleUserTurnMessage(row)
  )?.id;
}

/** Marks an upgrade nudge's message id; the key of the turn it nudged follows it. */
const UPGRADE_NUDGE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}upgrade-nudge:`;

/**
 * Id of the one nudge row a user turn gets. A fixed-length key, so any seed
 * id fits the server's message id limit, hashed from the id's UTF-16 code
 * units: UTF-8 would give every lone surrogate the same bytes.
 */
function upgradeNudgeMessageId(seedMessageId: string): string {
  const key = createHash('sha256')
    .update(seedMessageId, 'utf16le')
    .digest('hex');
  return `${UPGRADE_NUDGE_ID_PREFIX}${key.slice(0, 16)}`;
}

/**
 * The upgrade nudge owed to the request assembled from `history`, the
 * retained transcript: the id of the one row its user turn gets and that
 * row's text. The caller stores the row before it assembles the request.
 *
 * Nothing is owed when no upgrade target is defined or
 * when the current turn is not router-driven: the cached router pick is
 * retained while either slot is still Auto Model, so explicit-model turns
 * (e.g. spec mode with a pinned model) must not receive upgrade nudges.
 *
 * The nudge is one-shot per seed, and its row is the latch: the current user
 * turn nudges at most once (the transcript holds the row, so restarts and
 * resumes do not re-fire), while a later turn nudges again. Planning records
 * nothing, so a row that was not stored is planned again for the next
 * request. Nothing is owed when the upgrade chain cannot actually be used
 * (org policy, availability) -- an unsatisfiable nudge only bloats context
 * and, on models that echo reminder handling, leaks into output.
 *
 * Nothing is owed while `history` ends in an assistant row. The request
 * drops a trailing assistant row, and a reply the loop rejected without
 * storing it stays there: a nudge stored behind it would send that reply.
 */
export async function planUpgradeNudge(
  history: FactoryDroidMessage[]
): Promise<{ messageId: string; text: string } | undefined> {
  const sessionService = getSessionService();
  if (!isRouterModel(sessionService.getDisplayActiveModel())) {
    return undefined;
  }
  const effective = sessionService.getEffectiveFactoryRouterModel();
  if (!isSessionModelUpgradeAvailable(effective)) {
    return undefined;
  }

  if (history.at(-1)?.role === MessageRole.Assistant) {
    return undefined;
  }
  if (!isUpgradeNudgeDue(history)) {
    return undefined;
  }
  const seedMessageId = findStuckNudgeSeedMessageId(history);
  if (seedMessageId === undefined) {
    return undefined;
  }
  const messageId = upgradeNudgeMessageId(seedMessageId);
  if (sessionService.hasPersistedMessage(messageId)) {
    return undefined;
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
    return undefined;
  }

  return { messageId, text: wrapInSystemReminder(STUCK_PHRASE_NUDGE_TEXT) };
}
