/**
 * The plan's rate-limit state, read from the `anthropic-ratelimit-unified-*`
 * headers on every reply, and the overage guard built on it
 * (docs/claude-plan-relay.md, "Design"). Claude Code decides the same way:
 * a request drew on usage credits when the unified status is `rejected` but
 * overage was allowed, or when `overage-in-use` is `true` (decoded from
 * `claude` 2.1.329; pi-claude-code's `src/billing.ts`).
 *
 * The state only arrives after a request was accepted, so the guard can stop
 * the next turn, not the one that already drew credits. The real protection
 * is leaving usage credits off at claude.ai/settings/usage.
 */

type Headers = Record<string, string | string[] | undefined>;

const PREFIX = 'anthropic-ratelimit-unified-';

function header(headers: Headers, name: string): string | undefined {
  const value = headers[`${PREFIX}${name}`];
  return Array.isArray(value) ? value[0] : value;
}

function epochSeconds(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n * 1000 : undefined;
}

export interface PlanLimitState {
  status?: string;
  overageStatus?: string;
  /** This request was paid from usage credits. */
  usedCredits: boolean;
  /** When the limit that stopped the plan resets (epoch ms). */
  resetsAt?: number;
  fiveHourUtilization?: number;
  weeklyUtilization?: number;
}

export function readPlanLimit(headers: Headers): PlanLimitState | undefined {
  const status = header(headers, 'status');
  if (status === undefined) return undefined;
  const overageStatus = header(headers, 'overage-status');
  const usedCredits =
    (status === 'rejected' &&
      (overageStatus === 'allowed' || overageStatus === 'allowed_warning')) ||
    header(headers, 'overage-in-use') === 'true';
  // The claim names the window that decided the status (`five_hour`,
  // `seven_day`, …); its reset is the one that lifts it.
  const claim = header(headers, 'representative-claim');
  const window =
    claim === 'five_hour' ? '5h' : claim?.startsWith('seven_day') ? '7d' : undefined;
  const windowResets = ['5h', '7d']
    .filter((w) => header(headers, `${w}-status`) === 'rejected')
    .map((w) => epochSeconds(header(headers, `${w}-reset`)))
    .filter((t): t is number => t !== undefined);
  const resetsAt =
    epochSeconds(header(headers, 'reset')) ??
    (window ? epochSeconds(header(headers, `${window}-reset`)) : undefined) ??
    (windowResets.length > 0 ? Math.max(...windowResets) : undefined);
  const utilization = (name: string) => {
    const n = Number(header(headers, `${name}-utilization`));
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    status,
    overageStatus,
    usedCredits,
    resetsAt,
    fiveHourUtilization: utilization('5h'),
    weeklyUtilization: utilization('7d'),
  };
}

/** When nothing says when the limit resets, refuse for this long before trying again. */
const UNKNOWN_RESET_MS = 60 * 60 * 1000;

/**
 * Refuses turns after a reply drew on usage credits, until the plan's limit
 * resets. `DAEMON_CLAUDE_PLAN_ALLOW_USAGE_CREDITS=1` turns it off for a user
 * who wants to keep going on credits.
 */
export class OverageGuard {
  private blockedUntil: number | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  record(state: PlanLimitState | undefined): void {
    if (!state?.usedCredits) return;
    this.blockedUntil = state.resetsAt ?? this.now() + UNKNOWN_RESET_MS;
  }

  /** The time the guard lifts, while it refuses turns. */
  refusesUntil(): number | undefined {
    if (process.env.DAEMON_CLAUDE_PLAN_ALLOW_USAGE_CREDITS === '1') {
      return undefined;
    }
    if (this.blockedUntil === undefined) return undefined;
    if (this.now() >= this.blockedUntil) {
      this.blockedUntil = undefined;
      return undefined;
    }
    return this.blockedUntil;
  }
}

/**
 * Anthropic's refusal text when third-party traffic would be billed to usage
 * credits (pi-claude-code's pattern).
 */
export const USAGE_CREDITS_REFUSAL =
  /third-party apps now draw from your extra usage|out of extra usage|draws? from your usage credits/iu;
