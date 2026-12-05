import { v4 as uuidv4 } from 'uuid';

import {
  COMPUTER_CONNECT_INTENT_TIMEOUT_MS,
  SUPERSEDED_FAILURE_REASON,
} from './constants';
import { logWarn } from './deps';
import { ComputerConnectStartType, Metric } from './enums';
import { Metrics } from './metrics';
import { ConnectionFailureReason } from './session/enums';

import type { ClientUiSurface } from './telemetry-values';
import type {
  ComputerConnectDialOutcome,
  ComputerConnectDialSettlement,
  ComputerConnectIntentDialHandle,
  ComputerConnectIntentTarget,
  MetricLabels,
  MetricOptions,
  TraceContext,
} from './types';

const INTENT_TIMEOUT_FAILURE_REASON = 'intent_timeout';

type ComputerConnectIntentOutcome = 'success' | 'failure' | 'abandoned';

type ComputerConnectRetryBucket = '0' | '1' | '2-3' | '4+';

/** Bounded metric label for an intent's re-dial count; the raw count stays on spans. */
export function getComputerConnectRetryBucket(
  retryCount: number
): ComputerConnectRetryBucket {
  if (retryCount <= 0) return '0';
  if (retryCount === 1) return '1';
  if (retryCount <= 3) return '2-3';
  return '4+';
}

interface OpenIntent extends ComputerConnectIntentTarget {
  id: string;
  startedAtMs: number;
  retryCount: number;
  dialsInFlight: number;
  lastFailureReason?: string;
  startType?: ComputerConnectStartType;
  traceContext?: TraceContext;
  timer: ReturnType<typeof setTimeout>;
}

interface ComputerConnectIntentTrackerOptions {
  getSurface: () => ClientUiSurface | undefined;
  now?: () => number;
}

/**
 * Records one outcome per user-visible computer connect intent, however many
 * dials it takes. Re-dials of a machine while its intent is open (user
 * activity, Retry, queued messages, preconnect, auto-connect) add to the
 * intent's retry count instead of emitting their own outcome.
 *
 * Each dial gets its start type and failure reason from the per-dial SLI
 * (`reportDialOutcome`) and is settled exactly once by its owner. An intent
 * closes once: `success` when the machine reaches Ready; `failure` on a
 * blocked failure (nothing redials it automatically), on timeout, or when it
 * is released after its last dial failed; `abandoned` when it is released
 * before any dial failed or while a dial is still running. A superseded dial
 * ends without recording a failure.
 */
export class ComputerConnectIntentTracker {
  private readonly intents = new Map<string, OpenIntent>();

  private readonly getSurface: () => ClientUiSurface | undefined;

  private readonly now: () => number;

  constructor(options: ComputerConnectIntentTrackerOptions) {
    this.getSurface = options.getSurface;
    this.now = options.now ?? Date.now;
  }

  hasOpenIntent(key: string): boolean {
    return this.intents.has(key);
  }

  /**
   * Attaches correlation metadata (e.g. from a passive reconnect that reaches
   * Ready) to an already-open intent without opening a new one or changing its
   * retry count.
   */
  updateOpenIntent(
    key: string,
    outcome: Pick<ComputerConnectDialOutcome, 'startType' | 'traceContext'>
  ): void {
    const intent = this.intents.get(key);
    if (!intent) return;
    if (
      outcome.startType &&
      intent.startType !== ComputerConnectStartType.Cold
    ) {
      intent.startType = outcome.startType;
    }
    if (outcome.traceContext) {
      intent.traceContext = outcome.traceContext;
    }
  }

  /** Opens an intent for `key`, or counts this dial as a retry of the open one. */
  beginDial(
    key: string,
    target: ComputerConnectIntentTarget
  ): ComputerConnectIntentDialHandle {
    const existing = this.intents.get(key);
    const intent = existing ?? this.open(key, target);
    if (existing) {
      intent.retryCount += 1;
    }
    intent.dialsInFlight += 1;
    let report: ComputerConnectDialOutcome = {};
    let settled = false;
    return {
      connectIntentId: intent.id,
      retryCount: intent.retryCount,
      reportDialOutcome: (outcome) => {
        report = { ...report, ...outcome };
        if (this.intents.get(key) !== intent) return;
        if (
          outcome.startType &&
          intent.startType !== ComputerConnectStartType.Cold
        ) {
          intent.startType = outcome.startType;
        }
        if (outcome.traceContext) {
          intent.traceContext = outcome.traceContext;
        }
      },
      settle: (settlement) => {
        if (settled) return;
        settled = true;
        this.settleDial({ key, intent, settlement, report });
      },
    };
  }

  markReady(
    key: string,
    outcome?: Pick<ComputerConnectDialOutcome, 'startType' | 'traceContext'>
  ): void {
    if (!this.intents.has(key)) return;
    if (outcome) {
      this.updateOpenIntent(key, outcome);
    }
    this.close(key, 'success');
  }

  /** The intent's owner went away without the machine reaching Ready. */
  release(key: string): void {
    const intent = this.intents.get(key);
    if (!intent) return;
    if (intent.dialsInFlight === 0 && intent.lastFailureReason) {
      this.close(key, 'failure', intent.lastFailureReason);
      return;
    }
    this.close(key, 'abandoned', intent.lastFailureReason);
  }

  destroy(): void {
    for (const key of [...this.intents.keys()]) {
      this.release(key);
    }
  }

  private open(key: string, target: ComputerConnectIntentTarget): OpenIntent {
    const intent: OpenIntent = {
      ...target,
      id: uuidv4(),
      startedAtMs: this.now(),
      retryCount: 0,
      dialsInFlight: 0,
      timer: setTimeout(() => {
        if (this.intents.get(key) !== intent) return;
        this.close(
          key,
          'failure',
          intent.dialsInFlight > 0
            ? INTENT_TIMEOUT_FAILURE_REASON
            : (intent.lastFailureReason ?? INTENT_TIMEOUT_FAILURE_REASON)
        );
      }, COMPUTER_CONNECT_INTENT_TIMEOUT_MS),
    };
    this.intents.set(key, intent);
    return intent;
  }

  private settleDial({
    key,
    intent,
    settlement,
    report,
  }: {
    key: string;
    intent: OpenIntent;
    settlement: ComputerConnectDialSettlement;
    report: ComputerConnectDialOutcome;
  }): void {
    if (this.intents.get(key) !== intent) return;
    intent.dialsInFlight = Math.max(0, intent.dialsInFlight - 1);
    if (settlement.kind === 'ready') {
      this.close(key, 'success');
      return;
    }
    // The SLI also sees manager-level replacements the owner does not.
    if (
      settlement.kind === 'superseded' ||
      report.failureReason === SUPERSEDED_FAILURE_REASON
    ) {
      return;
    }
    const failureReason =
      report.failureReason ?? ConnectionFailureReason.Unknown;
    intent.lastFailureReason = failureReason;
    if (settlement.blocked) {
      this.close(key, 'failure', failureReason);
    }
  }

  private close(
    key: string,
    outcome: ComputerConnectIntentOutcome,
    failureReason?: string
  ): void {
    const intent = this.intents.get(key);
    if (!intent) return;
    this.intents.delete(key);
    clearTimeout(intent.timer);
    // Intents close from connection state transitions; telemetry must never
    // turn a usable connection into a failed one.
    try {
      this.emit(intent, outcome, failureReason);
    } catch (error) {
      logWarn('[Daemon] Failed to record computer connect intent', {
        cause: error,
      });
    }
  }

  private emit(
    intent: OpenIntent,
    outcome: ComputerConnectIntentOutcome,
    failureReason: string | undefined
  ): void {
    const surface = this.getSurface();
    const labels: MetricLabels = {
      ...(surface && { surface }),
      ...(intent.computerId && { computerId: intent.computerId }),
      ...(intent.provider && { providerType: intent.provider }),
      attemptTrigger: intent.attemptTrigger,
      outcome,
      ...(failureReason && { failureReason }),
      ...(intent.startType && { startType: intent.startType }),
      retryBucket: getComputerConnectRetryBucket(intent.retryCount),
    };
    const metricOptions: MetricOptions | undefined = intent.traceContext
      ? { traceContext: intent.traceContext }
      : undefined;
    Metrics.addToCounter(
      Metric.FACTORY_APP_COMPUTER_CONNECT_INTENT_COUNT,
      1,
      labels,
      metricOptions
    );
    Metrics.recordHistogram(
      Metric.FACTORY_APP_COMPUTER_CONNECT_INTENT_DURATION_MS,
      this.now() - intent.startedAtMs,
      labels,
      metricOptions
    );
  }
}
