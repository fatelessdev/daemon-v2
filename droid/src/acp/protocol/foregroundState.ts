import {
  AgentTurnCompletionReason,
  DroidWorkingState,
} from '@factory/droid-sdk-core/protocol/droid';

import type {
  AcpIdleStateUpdate,
  AcpIntervalOutcome,
  AcpIntervalResult,
  AcpStateUpdate,
  WorkingStateTransition,
} from '@/acp/protocol/types';
import { getI18n } from '@/i18n';

const SUCCESSFUL_TURN_REASONS: ReadonlySet<AgentTurnCompletionReason> = new Set(
  [
    AgentTurnCompletionReason.Completed,
    AgentTurnCompletionReason.SpecHandoff,
    AgentTurnCompletionReason.PermissionRejected,
  ]
);

type ForegroundPhase = 'idle' | 'running' | 'requires_action';

/**
 * Resolves one foreground interval's terminal outcome and completion reason
 * into a single protocol-neutral `AcpIntervalResult`. Each ACP protocol face
 * projects this semantic outcome into its own wire form (v1 `PromptResponse |
 * RequestError`, v2 `state_update: idle`).
 */

export function resolveIntervalOutcome(
  outcome: AcpIntervalOutcome,
  reason: AgentTurnCompletionReason
): AcpIntervalResult {
  if (reason === AgentTurnCompletionReason.Cancelled) {
    return {
      stopReason: 'cancelled',
      agentText: null,
    };
  }
  if (SUCCESSFUL_TURN_REASONS.has(reason)) {
    return {
      stopReason: 'end_turn',
      agentText: null,
    };
  }
  // A recognized moderation error is a refusal whatever the turn's reason
  // (a provider can block with HTTP 403, which reads as an auth failure).
  // Other rejected requests (too large, invalid) remain errors. Droid has no
  // source for max_tokens or max_turn_requests: the agent loop continues past
  // truncated responses and has no per-turn request limit.
  if (outcome.refused) {
    return {
      stopReason: 'refusal',
      agentText: getI18n().t('errors:agent.contentModeration'),
    };
  }
  const message = outcome.message ?? `Agent turn ended: ${reason}`;
  return {
    stopReason: 'error',
    agentText: `Error: ${message}`,
    error: {
      reason,
      message,
    },
  };
}

function toIdleStateUpdate(result: AcpIntervalResult): AcpIdleStateUpdate {
  if (result.stopReason === 'error') {
    return {
      state: 'idle',
      stopReason: 'error',
      error: result.error,
    };
  }
  return {
    state: 'idle',
    stopReason: result.stopReason,
  };
}

/**
 * Runtime-fact foreground state reducer for one ACP session.
 *
 * Foreground phase (`idle` | `running` | `requires_action`) is driven solely
 * by daemon runtime facts (`DROID_WORKING_STATE_CHANGED`, `AGENT_TURN_COMPLETED`,
 * and `SESSION_PROCESS_EXITED`) rather than prompt-custody heuristics:
 *
 * - Non-idle, non-synthetic `DroidWorkingState` starts or resumes `running`;
 *   `WaitingForToolConfirmation` enters `requires_action` (preceded by
 *   `running` if transitioning from `idle`, keeping the ACP v2 state graph
 *   valid).
 * - Synthetic working-state rest pulses (`synthetic: true`, emitted for
 *   unadmitted/discarded prompts) are ignored so pre-admission failures never
 *   open a foreground interval.
 * - `DroidWorkingState.Idle` waits for the authoritative terminal completion
 *   event (`AGENT_TURN_COMPLETED`, `SESSION_PROCESS_EXITED`, disconnect, or
 *   close) instead of prematurely choosing `end_turn` — except for standalone
 *   manual compaction (`CompactingConversation -> Idle`), which does not emit
 *   `AGENT_TURN_COMPLETED`.
 * - Relayed child permissions never flip the parent's `DroidWorkingState` to
 *   `WaitingForToolConfirmation` while the parent streams, so the parent stays
 *   `running`.
 * - Persist-only `CREATE_MESSAGE` notices never move the session out of `idle`.
 * - Exactly one `AcpIntervalOutcome` belongs to the active interval, preventing
 *   one turn's error or refusal from spilling onto a queued prompt in the next
 *   turn.
 */
export class AcpForegroundState {
  private phase: ForegroundPhase = 'idle';

  private standaloneCompaction = false;

  private outcome: AcpIntervalOutcome = { message: null, refused: false };

  private cancelled = false;

  private pendingCancel = false;

  private intervalAbort: AbortController | null = null;

  private intervalSettled: Promise<void> | null = null;

  private resolveIntervalSettled: (() => void) | null = null;

  get isActive(): boolean {
    return this.phase !== 'idle';
  }

  /** Abort signal for the active foreground interval, aborted on cancel/close. */
  get abortSignal(): AbortSignal | undefined {
    return this.intervalAbort?.signal;
  }

  /** Resolves when the active foreground interval returns to `idle`. */
  get settled(): Promise<void> | undefined {
    return this.intervalSettled ?? undefined;
  }

  recordError(message: string, refused: boolean): void {
    this.outcome = { message, refused };
  }

  recordErrorIfEmpty(message: string): void {
    if (this.outcome.message === null) {
      this.outcome = { ...this.outcome, message };
    }
  }

  /**
   * Marks the active foreground interval as cancelled and aborts its dialog
   * signal. When `latchIfIdle` is set and the session is still `idle` (for
   * example, a cancel arrived after prompt admission but before `Thinking`),
   * latches cancellation so the opening interval and its terminal outcome
   * settle as `cancelled`.
   */
  markCancelled(options?: { latchIfIdle?: boolean }): boolean {
    if (this.phase === 'idle') {
      if (options?.latchIfIdle) {
        this.pendingCancel = true;
      }
      return false;
    }
    this.cancelled = true;
    this.intervalAbort?.abort();
    return true;
  }

  /**
   * Synchronizes the pre-start cancel latch with prompt custody: once no
   * prompt waits while the session is still `idle`, a pre-start cancel cannot
   * carry over onto a later autonomous or fresh turn.
   */
  syncWaitingPrompts(hasWaitingPrompts: boolean): void {
    if (!hasWaitingPrompts && this.phase === 'idle') {
      this.pendingCancel = false;
    }
  }

  /**
   * Completion reason implied by recorded interval diagnostics when a
   * foreground interval rests at `Idle` without an `AGENT_TURN_COMPLETED`
   * frame (standalone compaction or bounded older-worker fallback).
   */
  inferIdleReason(): AgentTurnCompletionReason {
    return this.outcome.refused || this.outcome.message !== null
      ? AgentTurnCompletionReason.Error
      : AgentTurnCompletionReason.Completed;
  }

  /**
   * Applies a `DROID_WORKING_STATE_CHANGED` notification and returns either
   * immediate ACP v2 state updates (`running` / `requires_action`), an
   * immediate completion for standalone manual compaction
   * (`CompactingConversation -> Idle`), or `idle_without_completion` when
   * an active non-compaction interval sees `Idle` ahead of a terminal report.
   */
  workingStateChanged(
    newState: DroidWorkingState,
    options?: { synthetic?: boolean }
  ): WorkingStateTransition {
    if (options?.synthetic) {
      return { kind: 'updates', updates: [] };
    }

    if (newState === DroidWorkingState.Idle) {
      if (this.phase === 'idle') {
        this.outcome = { message: null, refused: false };
        this.cancelled = false;
        return { kind: 'updates', updates: [] };
      }
      if (this.standaloneCompaction) {
        return { kind: 'completes', reason: this.inferIdleReason() };
      }
      return { kind: 'idle_without_completion' };
    }

    const updates: AcpStateUpdate[] = [];
    if (this.phase === 'idle') {
      this.openInterval();
      this.standaloneCompaction =
        newState === DroidWorkingState.CompactingConversation;
      this.phase = 'running';
      updates.push({ state: 'running' });
    } else if (newState !== DroidWorkingState.CompactingConversation) {
      this.standaloneCompaction = false;
    }

    if (newState === DroidWorkingState.WaitingForToolConfirmation) {
      if (this.phase !== 'requires_action') {
        this.phase = 'requires_action';
        updates.push({ state: 'requires_action' });
      }
      return { kind: 'updates', updates };
    }

    if (this.phase !== 'running') {
      this.phase = 'running';
      updates.push({ state: 'running' });
    }
    return { kind: 'updates', updates };
  }

  /**
   * Completes the current foreground interval (called on `AGENT_TURN_COMPLETED`,
   * standalone compaction completion, bounded `Idle` fallback,
   * `SESSION_PROCESS_EXITED`, daemon disconnect, or close fallback).
   *
   * Always computes the interval's single semantic `AcpIntervalResult` and
   * resets the interval outcome so nothing can leak into a later turn. Emits
   * an `idle` `state_update` only when a foreground interval was active.
   */
  completeInterval(
    reason: AgentTurnCompletionReason,
    options?: { overrideCancelled?: boolean }
  ): {
    wasActive: boolean;
    idleUpdate: AcpIdleStateUpdate | null;
    result: AcpIntervalResult;
  } {
    const wasActive = this.phase !== 'idle';
    const effectiveReason =
      this.cancelled || this.pendingCancel || options?.overrideCancelled
        ? AgentTurnCompletionReason.Cancelled
        : reason;
    const result = resolveIntervalOutcome(this.outcome, effectiveReason);
    this.phase = 'idle';
    this.standaloneCompaction = false;
    this.resetIntervalOutcome();
    const resolve = this.resolveIntervalSettled;
    this.intervalAbort = null;
    this.intervalSettled = null;
    this.resolveIntervalSettled = null;
    resolve?.();
    return {
      wasActive,
      idleUpdate: wasActive ? toIdleStateUpdate(result) : null,
      result,
    };
  }

  private openInterval(): void {
    this.cancelled = this.pendingCancel;
    this.pendingCancel = false;
    this.standaloneCompaction = false;
    this.intervalAbort = new AbortController();
    if (this.cancelled) {
      this.intervalAbort.abort();
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.intervalSettled = promise;
    this.resolveIntervalSettled = resolve;
  }

  private resetIntervalOutcome(): void {
    this.outcome = { message: null, refused: false };
    this.cancelled = false;
    this.pendingCancel = false;
  }
}
