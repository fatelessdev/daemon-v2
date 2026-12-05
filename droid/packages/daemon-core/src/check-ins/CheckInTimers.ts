import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  isSystemNotice,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  isStopHookContinuationMessageId,
  parseAskUserAnswerMessageId,
} from '@factory/droid-sdk-core/protocol/tools';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { withFileLockSync } from '@factory/runtime/file-lock';
import {
  openTranscriptForRead,
  parseTranscriptMessageRecordBuffer,
  visitTranscriptRecordBuffersReverseFromHandle,
} from '@factory/runtime/session-paths';
import { isErrnoException } from '@factory/utils/errors';
import { GENERATED_SESSION_SOURCES } from '@factory/utils/session';

import {
  CHECK_IN_DELAY_MS,
  CHECK_IN_MESSAGE,
  CHECK_IN_MESSAGE_TOOL_MESSAGING,
} from './constants';
import { CheckInDecision } from './enums';
import { CheckInTimerSchema, CheckInTimersFileSchema } from './schemas';

import type {
  CheckInMessage,
  CheckInTimer,
  CheckInTranscriptMessage,
  CheckInTranscriptSummary,
} from './types';
import type { SessionNotification } from '@factory/droid-sdk-core/protocol/droid';

const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** A human message older than this arms nothing when a session loads. */
const ARM_ON_LOAD_MAX_AGE_MS = ONE_WEEK_MS;

const WATCHDOG_INTERVAL_MS = 30_000;

/** setTimeout fires at once for a delay above a signed 32-bit int. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const CHECK_IN_METRIC = 'daemon_check_in_count';

function blockTypes(message: CheckInMessage): Set<unknown> {
  return new Set(
    message.content.map((block) =>
      typeof block === 'object' && block !== null && 'type' in block
        ? block.type
        : undefined
    )
  );
}

/**
 * A message a person typed: a user message with text, no tool result, no
 * `sender` (orchestrator and agent messages carry one) and no system source.
 * The harness's own user messages (notices, queued AskUser answers, a Stop
 * hook's continuation) are left out. A message without a source, from an
 * older client, counts as human.
 */
export function isHumanMessage(message: CheckInMessage): boolean {
  if (
    message.role !== MessageRole.User ||
    message.sender !== undefined ||
    message.hookEventName !== undefined ||
    message.hiddenFromUserViews === true ||
    isSystemNotice(message)
  ) {
    return false;
  }
  if (
    message.id !== undefined &&
    (parseAskUserAnswerMessageId(message.id) !== undefined ||
      isStopHookContinuationMessageId(message.id))
  ) {
    return false;
  }
  if (
    message.visibility === MessageVisibility.UserOnly ||
    message.visibility === MessageVisibility.LLMOnly
  ) {
    return false;
  }
  if (
    message.userMessageSource !== undefined &&
    GENERATED_SESSION_SOURCES.has(message.userMessageSource)
  ) {
    return false;
  }
  const types = blockTypes(message);
  return (
    types.has(MessageContentBlockType.Text) &&
    !types.has(MessageContentBlockType.ToolResult)
  );
}

/** An assistant message that ended its turn: no tool call, not cut short. */
function isCleanEndTurn(message: CheckInMessage): boolean {
  return (
    message.role === MessageRole.Assistant &&
    message.endedEarly !== true &&
    !blockTypes(message).has(MessageContentBlockType.ToolUse)
  );
}

function isCheckInMessage(message: CheckInMessage): boolean {
  return (
    message.role === MessageRole.User &&
    message.userMessageSource === SessionOrigin.Automation &&
    message.content.some(
      (block) =>
        typeof block === 'object' &&
        block !== null &&
        'text' in block &&
        (block.text === CHECK_IN_MESSAGE ||
          block.text === CHECK_IN_MESSAGE_TOOL_MESSAGING)
    )
  );
}

/** The fields the check-in reads from a persisted message's payload. */
const TranscriptMessageSchema = z
  .object({
    role: z.string(),
    content: z.union([z.string(), z.array(z.unknown())]),
    userMessageSource: z.string().optional(),
    sender: z.unknown().optional(),
    visibility: z.string().optional(),
    endedEarly: z.boolean().optional(),
    hookEventName: z.string().optional(),
    hiddenFromUserViews: z.boolean().optional(),
  })
  .passthrough();

/** The message in one transcript record; undefined for any other record. */
function parseTranscriptRecord(
  record: Buffer
): CheckInTranscriptMessage | undefined {
  let parsed: ReturnType<typeof parseTranscriptMessageRecordBuffer>;
  try {
    parsed = parseTranscriptMessageRecordBuffer(record);
  } catch (error) {
    // The record is user content, so only the error's name is logged.
    logWarn('[Daemon] Check-in skipped an unreadable transcript record', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
  if (!parsed) return undefined;
  const at = Date.parse(parsed.timestamp);
  const message = TranscriptMessageSchema.safeParse(parsed.message);
  if (Number.isNaN(at) || !message.success) return undefined;
  const { content } = message.data;
  return {
    at,
    message: {
      ...message.data,
      id: parsed.id,
      content:
        typeof content === 'string'
          ? [{ type: MessageContentBlockType.Text, text: content }]
          : content,
    },
  };
}

/** How much of a transcript's end the check reads. */
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * The messages at the end of the transcript at `transcriptPath`, oldest
 * first; undefined when there is no transcript. Only the last
 * {@link TRANSCRIPT_TAIL_BYTES} are read, so a human message further back
 * reads as absent.
 */
export async function readTranscriptTail(
  transcriptPath: string | null
): Promise<CheckInTranscriptMessage[] | undefined> {
  if (!transcriptPath) return undefined;
  let handle: fs.promises.FileHandle;
  try {
    handle = await openTranscriptForRead(transcriptPath);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    const startByte = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const newestFirst: CheckInTranscriptMessage[] = [];
    await visitTranscriptRecordBuffersReverseFromHandle(
      handle,
      (record, { offset }) => {
        // A read that starts mid-file starts mid-record. A record still
        // being written is not JSON yet, so parsing skips it.
        if (startByte > 0 && offset === startByte) return;
        const message = parseTranscriptRecord(record);
        if (message) newestFirst.push(message);
      },
      { startByte, endByte: size }
    );
    return newestFirst.reverse();
  } finally {
    await handle.close();
  }
}

export function summarizeTranscript(
  messages: readonly CheckInTranscriptMessage[]
): CheckInTranscriptSummary {
  // Rows only a person sees (renames, hook rows, notices) are not part of
  // the conversation the model ended.
  const conversation = messages.filter(
    ({ message }) => message.visibility !== MessageVisibility.UserOnly
  );
  let humanIndex = -1;
  for (let index = conversation.length - 1; index >= 0; index--) {
    if (isHumanMessage(conversation[index]!.message)) {
      humanIndex = index;
      break;
    }
  }
  const last = conversation.at(-1);
  const summary: CheckInTranscriptSummary = {
    endsOnCleanEndTurn: last !== undefined && isCleanEndTurn(last.message),
  };
  if (humanIndex < 0) return summary;
  const human = conversation[humanIndex]!;
  summary.lastHumanMessageAt = human.at;
  if (human.message.id !== undefined) {
    summary.lastHumanMessageId = human.message.id;
  }
  summary.checkInAt = conversation
    .slice(humanIndex + 1)
    .find((entry) => isCheckInMessage(entry.message))?.at;
  if (summary.endsOnCleanEndTurn && humanIndex < conversation.length - 1) {
    summary.endTurnAt = last!.at;
  }
  return summary;
}

function isSettled(timer: CheckInTimer): boolean {
  return timer.firedAt !== undefined || timer.droppedAt !== undefined;
}

function isPending(timer: CheckInTimer): timer is CheckInTimer & {
  dueAt: number;
} {
  return timer.dueAt !== undefined && !isSettled(timer);
}

/** Both name the same human message and due time. */
function isSameArm(a: CheckInTimer, b: CheckInTimer): boolean {
  return (
    a.humanMessageId === b.humanMessageId &&
    a.lastHumanMessageAt === b.lastHumanMessageAt &&
    a.dueAt === b.dueAt
  );
}

/**
 * The transcript ends on a human message after the one that armed `timer`,
 * which this daemon did not see arrive. The times only order two different
 * messages: a live arm's time is the message's creation, the transcript's
 * is when it was saved.
 */
function hasNewerHumanMessage(
  summary: CheckInTranscriptSummary,
  timer: CheckInTimer
): boolean {
  return (
    summary.lastHumanMessageId !== undefined &&
    summary.lastHumanMessageAt !== undefined &&
    summary.lastHumanMessageId !== timer.humanMessageId &&
    summary.lastHumanMessageAt > timer.lastHumanMessageAt
  );
}

interface CheckInTimersOptions {
  filePath: string;
  delayMs?: number;
  isEnabled: () => boolean;
  /** The session is a workstream orchestrator. */
  isOrchestrator: (sessionId: string) => boolean;
  isArchived: (sessionId: string) => boolean;
  /** This daemon may act for the session: no other process hosts it. */
  ownsSession: (sessionId: string) => boolean;
  getWorkingState: (sessionId: string) => DroidWorkingState | undefined;
  /** An AskUser or permission prompt in the session's thread waits on the human. */
  hasPendingPrompt: (sessionId: string) => boolean;
  /** The transcript's last messages, or undefined when it is gone. */
  readTranscript: (
    sessionId: string
  ) => Promise<CheckInTranscriptMessage[] | undefined>;
  /**
   * Hands the check-in to the session, opening it when it is not loaded;
   * resolves true once accepted. `admit` is asked right before the hand-off,
   * and a false answer hands nothing over.
   */
  deliver: (sessionId: string, admit: () => boolean) => Promise<boolean>;
  now?: () => number;
}

interface CheckInVerdict {
  decision: CheckInDecision;
  reason?: string;
}

function logDecision(sessionId: string, status: string, reason?: string): void {
  Metrics.addToCounter(CHECK_IN_METRIC, 1, { status, reason });
  logInfo('[Daemon] Check-in timer decision', {
    sessionId,
    state: status,
    reason,
  });
}

/**
 * One-shot check-in timers for workstream orchestrator sessions. A human
 * message arms a session's timer; each clean end-turn of the orchestrator
 * after it, including turns an agent's report started, restarts the timer,
 * and a turn cut short stops it until the next one. Once it is due the
 * session gets the check-in at most once, if it is still eligible. The
 * timers live in one JSON file beside the daemon's crons, are never listed
 * or broadcast, and no client can address them.
 */
export class CheckInTimers {
  private readonly options: CheckInTimersOptions;

  private readonly delayMs: number;

  private readonly now: () => number;

  /** Sessions whose due timer waits for the running turn to end. */
  private readonly deferred = new Set<string>();

  /**
   * Orchestrators that loaded or got a human message while the gate read
   * off, as before flags load; they are armed from the transcript once it
   * reads on.
   */
  private readonly unreconciled = new Set<string>();

  private readonly evaluating = new Set<string>();

  /** Working-state changes per session, so a read can tell a turn ran during it. */
  private readonly stateChanges = new Map<string, number>();

  /** Bumped by `stop`, so an evaluation already running claims nothing after. */
  private generation = 0;

  private timeout: ReturnType<typeof setTimeout> | undefined;

  private watchdog: ReturnType<typeof setInterval> | undefined;

  constructor(options: CheckInTimersOptions) {
    this.options = options;
    this.delayMs = options.delayMs ?? CHECK_IN_DELAY_MS;
    this.now = options.now ?? Date.now;
  }

  /** Starts firing; an overdue timer is evaluated now, once. */
  start(): void {
    if (this.watchdog) return;
    // A frozen process (a paused Computer, a sleeping laptop) delays its
    // timeout by the freeze, so the wall clock is re-read on an interval.
    this.watchdog = setInterval(() => this.tick(), WATCHDOG_INTERVAL_MS);
    this.watchdog.unref?.();
    this.tick();
  }

  stop(): void {
    this.generation += 1;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.timeout) clearTimeout(this.timeout);
    this.watchdog = undefined;
    this.timeout = undefined;
    this.deferred.clear();
    this.unreconciled.clear();
  }

  /** Milliseconds until the next timer is due; null when none is. */
  getWakeInMs(): number | null {
    const now = this.now();
    // Overdue timers are handled while the machine is awake; counting them
    // would keep a Computer awake when no owner here can settle them.
    const next = this.readTimers()
      .filter(isPending)
      .map((timer) => timer.dueAt)
      .filter((dueAt) => dueAt > now);
    return next.length > 0 ? Math.min(...next) - now : null;
  }

  observeSessionNotification(
    sessionId: string,
    notification: SessionNotification
  ): void {
    try {
      this.observe(sessionId, notification);
    } catch (error) {
      logException(error, '[Daemon] Check-in could not observe notification', {
        sessionId,
      });
    }
  }

  /**
   * Arms the timer from the transcript of a session that loaded: one that
   * existed before this daemon armed timers, moved here, or got a human
   * message this daemon did not see.
   */
  async observeSessionLoaded(sessionId: string): Promise<void> {
    if (!this.options.isOrchestrator(sessionId)) return;
    if (!this.options.isEnabled()) {
      this.unreconciled.add(sessionId);
      return;
    }
    await this.reconcile(sessionId);
  }

  private async reconcile(sessionId: string): Promise<void> {
    const messages = await this.options.readTranscript(sessionId);
    if (!messages) return;
    const summary = summarizeTranscript(messages);
    const derived = this.deriveTimer(sessionId, summary);
    if (!derived) return;
    // A live notification may have armed it while the transcript was read.
    const armed = this.update(sessionId, (current) =>
      !current || hasNewerHumanMessage(summary, current) ? derived : undefined
    );
    if (armed) this.reschedule();
  }

  /** The timer the transcript's last human message arms, if it arms one. */
  private deriveTimer(
    sessionId: string,
    summary: CheckInTranscriptSummary
  ): CheckInTimer | undefined {
    const { lastHumanMessageAt, lastHumanMessageId } = summary;
    const now = this.now();
    if (
      lastHumanMessageAt === undefined ||
      now - lastHumanMessageAt > ARM_ON_LOAD_MAX_AGE_MS
    ) {
      return undefined;
    }
    const timer: CheckInTimer = {
      sessionId,
      humanMessageId: lastHumanMessageId,
      lastHumanMessageAt,
    };
    if (summary.checkInAt !== undefined) {
      timer.firedAt = summary.checkInAt;
    } else if (summary.endTurnAt !== undefined) {
      // Only a timer this daemon armed and then slept through fires late; one
      // derived here may never have been armed, so it waits a full delay.
      const dueAt = summary.endTurnAt + this.delayMs;
      timer.dueAt = dueAt > now ? dueAt : now + this.delayMs;
    }
    return timer;
  }

  private observe(sessionId: string, notification: SessionNotification): void {
    switch (notification.type) {
      case SessionNotificationType.CREATE_MESSAGE: {
        const { message } = notification;
        if (!isHumanMessage(message)) return;
        if (!this.options.isOrchestrator(sessionId)) return;
        if (!this.options.isEnabled()) {
          this.unreconciled.add(sessionId);
          return;
        }
        this.deferred.delete(sessionId);
        this.update(sessionId, () => ({
          sessionId,
          humanMessageId: message.id,
          lastHumanMessageAt: message.createdAt,
        }));
        return;
      }
      case SessionNotificationType.AGENT_TURN_COMPLETED: {
        const completed =
          notification.reason === AgentTurnCompletionReason.Completed;
        // Every turn of every session ends here, so the lock is taken only
        // for an armed timer this turn moves.
        const armedTimer = this.getTimer(sessionId);
        if (
          !armedTimer ||
          isSettled(armedTimer) ||
          (!completed && armedTimer.dueAt === undefined)
        ) {
          return;
        }
        const dueAt = completed ? this.now() + this.delayMs : undefined;
        this.deferred.delete(sessionId);
        const moved = this.update(sessionId, (current) => {
          if (!current || isSettled(current)) return undefined;
          const { dueAt: _previous, ...waiting } = current;
          return dueAt === undefined ? waiting : { ...waiting, dueAt };
        });
        if (moved) this.reschedule();
        return;
      }
      case SessionNotificationType.DROID_WORKING_STATE_CHANGED: {
        // Only an evaluation's transcript read compares the count.
        if (this.evaluating.has(sessionId)) {
          this.stateChanges.set(
            sessionId,
            (this.stateChanges.get(sessionId) ?? 0) + 1
          );
        }
        if (
          notification.newState === DroidWorkingState.Idle &&
          this.deferred.delete(sessionId)
        ) {
          void this.evaluate(sessionId);
        }
        break;
      }
      default:
        break;
    }
  }

  private isIdle(sessionId: string): boolean {
    return (
      (this.options.getWorkingState(sessionId) ?? DroidWorkingState.Idle) ===
      DroidWorkingState.Idle
    );
  }

  private tick(): void {
    if (!this.watchdog) return;
    if (this.unreconciled.size > 0 && this.options.isEnabled()) {
      for (const sessionId of this.unreconciled) {
        this.unreconciled.delete(sessionId);
        void this.reconcile(sessionId).catch((error: unknown) => {
          logException(error, '[Daemon] Check-in could not arm on load', {
            sessionId,
          });
        });
      }
    }
    const now = this.now();
    for (const timer of this.readTimers()) {
      if (!isPending(timer) || timer.dueAt > now) continue;
      // A worker that exits mid-turn sends no Idle notification.
      if (this.deferred.has(timer.sessionId) && !this.isIdle(timer.sessionId)) {
        continue;
      }
      this.deferred.delete(timer.sessionId);
      void this.evaluate(timer.sessionId);
    }
    this.reschedule();
  }

  private reschedule(): void {
    if (!this.watchdog) return;
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = undefined;
    const wakeInMs = this.getWakeInMs();
    if (wakeInMs === null) return;
    this.timeout = setTimeout(
      () => this.tick(),
      Math.min(wakeInMs, MAX_TIMEOUT_MS)
    );
    this.timeout.unref?.();
  }

  private defer(sessionId: string, reason: string): void {
    this.deferred.add(sessionId);
    logDecision(sessionId, CheckInDecision.Defer, reason);
  }

  /** Runs the check for a due timer and delivers or drops it. */
  async evaluate(sessionId: string): Promise<void> {
    if (this.evaluating.has(sessionId)) return;
    this.evaluating.add(sessionId);
    const { generation } = this;
    try {
      const basis = this.getTimer(sessionId);
      if (!basis || !isPending(basis) || basis.dueAt > this.now()) return;
      if (!this.options.ownsSession(sessionId)) return;
      // Flags may not have loaded yet when the daemon starts; the timer
      // waits for the next tick rather than settling on a default.
      if (!this.options.isEnabled()) return;
      if (!this.isIdle(sessionId)) {
        this.defer(sessionId, 'turn_running');
        return;
      }
      const stateChanges = this.stateChanges.get(sessionId);
      const messages = await this.options.readTranscript(sessionId);
      if (generation !== this.generation) return;
      // A turn that ran during the read may have left it mid-turn.
      if (
        this.stateChanges.get(sessionId) !== stateChanges ||
        !this.isIdle(sessionId)
      ) {
        this.defer(sessionId, 'turn_running');
        return;
      }
      // Everything after the read is synchronous through the claim, so no
      // message or prompt can land between the check and the claim.
      const { verdict, rearmed } = this.decide(basis, messages);
      const firedAt = this.now();
      const claimed = this.update(sessionId, (current) => {
        if (!current || !isSameArm(current, basis) || isSettled(current)) {
          return undefined;
        }
        switch (verdict.decision) {
          case CheckInDecision.Rearm:
            return rearmed;
          case CheckInDecision.Deliver:
            return { ...current, firedAt };
          default:
            return { ...current, droppedAt: firedAt };
        }
      });
      if (!claimed) return;
      logDecision(sessionId, verdict.decision, verdict.reason);
      if (verdict.decision !== CheckInDecision.Deliver) return;
      const fired: CheckInTimer = { ...basis, firedAt };
      let refusal: CheckInVerdict | undefined;
      const delivered = await this.options.deliver(sessionId, () => {
        refusal = this.checkAdmission(sessionId, fired, generation);
        return refusal === undefined;
      });
      if (refusal) {
        this.withdraw(sessionId, fired, refusal);
      } else if (!delivered) {
        logDecision(sessionId, 'undelivered');
      }
    } catch (error) {
      logException(error, '[Daemon] Check-in failed', { sessionId });
    } finally {
      this.evaluating.delete(sessionId);
      this.stateChanges.delete(sessionId);
      this.reschedule();
    }
  }

  private decide(
    timer: CheckInTimer,
    messages: CheckInTranscriptMessage[] | undefined
  ): { verdict: CheckInVerdict; rearmed?: CheckInTimer } {
    const { sessionId } = timer;
    const drop = (reason: string) => ({
      verdict: { decision: CheckInDecision.Drop, reason },
    });
    if (!this.options.isOrchestrator(sessionId)) {
      return drop('not_orchestrator');
    }
    if (this.options.isArchived(sessionId)) return drop('archived');
    if (!messages) return drop('no_transcript');
    const summary = summarizeTranscript(messages);
    if (hasNewerHumanMessage(summary, timer)) {
      // The deadline belongs to the older message; the newer one starts its
      // own, as if it had armed the timer on load.
      const rearmed = this.deriveTimer(sessionId, summary);
      return rearmed
        ? {
            verdict: {
              decision: CheckInDecision.Rearm,
              reason: 'newer_human_message',
            },
            rearmed,
          }
        : drop('newer_human_message');
    }
    if (this.options.hasPendingPrompt(sessionId)) {
      return drop('prompt_pending');
    }
    if (
      summary.checkInAt !== undefined &&
      summary.checkInAt >= timer.lastHumanMessageAt
    ) {
      return drop('already_checked_in');
    }
    if (!summary.endsOnCleanEndTurn) return drop('not_clean_end_turn');
    // A turn this daemon did not see end, as while another process hosted
    // the session, starts the quiet period over.
    if (
      summary.endTurnAt !== undefined &&
      summary.endTurnAt + this.delayMs > this.now()
    ) {
      return {
        verdict: { decision: CheckInDecision.Rearm, reason: 'newer_end_turn' },
        rearmed: { ...timer, dueAt: summary.endTurnAt + this.delayMs },
      };
    }
    return { verdict: { decision: CheckInDecision.Deliver } };
  }

  /**
   * Why the claimed check-in may no longer go in, now that its session is
   * open: opening it can take long enough for a person to write, a prompt to
   * come back, a turn to start, or the daemon to stop.
   */
  private checkAdmission(
    sessionId: string,
    fired: CheckInTimer,
    generation: number
  ): CheckInVerdict | undefined {
    if (generation !== this.generation) {
      return { decision: CheckInDecision.Defer, reason: 'stopped' };
    }
    const current = this.getTimer(sessionId);
    if (!current || !isSameArm(current, fired)) {
      return { decision: CheckInDecision.Drop, reason: 'newer_human_message' };
    }
    if (this.options.hasPendingPrompt(sessionId)) {
      return { decision: CheckInDecision.Drop, reason: 'prompt_pending' };
    }
    if (!this.isIdle(sessionId)) {
      return { decision: CheckInDecision.Defer, reason: 'turn_running' };
    }
    return undefined;
  }

  /** Takes back a claim the check-in was refused admission under. */
  private withdraw(
    sessionId: string,
    fired: CheckInTimer,
    refusal: CheckInVerdict
  ): void {
    logDecision(sessionId, refusal.decision, refusal.reason);
    this.update(sessionId, (current) =>
      current && isSameArm(current, fired) && current.firedAt === fired.firedAt
        ? {
            ...current,
            firedAt: undefined,
            ...(refusal.decision === CheckInDecision.Drop && {
              droppedAt: this.now(),
            }),
          }
        : undefined
    );
    if (
      refusal.decision === CheckInDecision.Defer &&
      refusal.reason !== 'stopped'
    ) {
      this.deferred.add(sessionId);
    }
  }

  private getTimer(sessionId: string): CheckInTimer | undefined {
    return this.readTimers().find((timer) => timer.sessionId === sessionId);
  }

  private readTimers(): CheckInTimer[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.options.filePath, 'utf-8');
    } catch (error) {
      if (!(isErrnoException(error) && error.code === 'ENOENT')) {
        logWarn('[Daemon] Check-in timers file is unreadable', {
          cause: error,
        });
      }
      return [];
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      logWarn('[Daemon] Check-in timers file is not JSON', { cause: error });
      return [];
    }
    // A rejected file reads as no timers, and the next write replaces it.
    const file = CheckInTimersFileSchema.safeParse(json);
    if (!file.success) {
      logWarn('[Daemon] Check-in timers file failed validation', {
        count: file.error.issues.length,
      });
      return [];
    }
    const timers: CheckInTimer[] = [];
    let rejected = 0;
    for (const entry of file.data.timers) {
      const timer = CheckInTimerSchema.safeParse(entry);
      if (timer.success) timers.push(timer.data);
      else rejected += 1;
    }
    if (rejected > 0) {
      logWarn('[Daemon] Check-in timers file has invalid timers', {
        count: rejected,
      });
    }
    return timers;
  }

  /**
   * Replaces the session's timer with what `change` returns for it under
   * the file lock; undefined leaves it. Returns whether it wrote.
   */
  private update(
    sessionId: string,
    change: (current: CheckInTimer | undefined) => CheckInTimer | undefined
  ): boolean {
    // A live holder is never reclaimed: one paused inside the lock would
    // still publish its claim after another daemon took the lock and its own.
    return withFileLockSync(
      `${this.options.filePath}.lock`,
      () => {
        const timers = this.readTimers();
        const current = timers.find((timer) => timer.sessionId === sessionId);
        const next = change(current);
        if (!next) return false;
        this.writeTimers([
          ...timers.filter((timer) => timer.sessionId !== sessionId),
          next,
        ]);
        return true;
      },
      { waitMs: 2_000 }
    );
  }

  private writeTimers(timers: CheckInTimer[]): void {
    const { filePath } = this.options;
    // A settled timer whose human message is past the arm-on-load horizon
    // could not be re-armed from its transcript either, so it is spent. A
    // timer still waiting for its end-turn is kept however long that takes.
    const horizon = this.now() - ARM_ON_LOAD_MAX_AGE_MS;
    const kept = timers.filter(
      (timer) =>
        (timer.dueAt === undefined && !isSettled(timer)) ||
        timer.lastHumanMessageAt >= horizon ||
        (isPending(timer) && timer.dueAt >= horizon)
    );
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(
      tmpPath,
      `${JSON.stringify({ version: 1, timers: kept }, null, 2)}\n`,
      { encoding: 'utf-8', mode: 0o600 }
    );
    fs.renameSync(tmpPath, filePath);
  }
}
