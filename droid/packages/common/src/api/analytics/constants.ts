import { LLMMessageCallType } from '../../llm/enums';
import {
  BugAttributionExclusionReason,
  BugAttributionExclusionSource,
  UsageSource,
} from './enums';

/** Keep usage trends readable while retaining remaining usage in Others. */
export const TOOL_USAGE_TREND_TOP_LIMIT = 7;

/** Bound each user's detail payload while retaining totals over every item. */
export const TOOL_USAGE_PER_USER_LIMIT = 5;

/** Hard page ceiling for a selected user's named items. */
export const TOOL_USAGE_USER_ITEMS_MAX_LIMIT = 1000;

/** Display bound for ranked usage breakdowns. */
export const TOOL_USAGE_BREAKDOWN_LIMIT = 6;

/** Bounded history used to identify previously observed, inactive items. */
export const TOOL_USAGE_INACTIVE_LOOKBACK_DAYS = 90;

/** Complete UTC days without recorded usage required for the inactivity signal. */
export const TOOL_USAGE_INACTIVE_DAYS = 30;

export const BUG_ATTRIBUTION_HIGH_CONFIDENCE_THRESHOLD = 0.8;
export const BUG_ATTRIBUTION_MODERATE_CONFIDENCE_THRESHOLD = 0.65;
/**
 * The dashboard's confidence bands, highest first. A confidence falls in the
 * first band whose floor it reaches, or else in the last, which has none.
 * Readers add up bands from several stores by label, so every store bands
 * confidences with this list.
 */
export const BUG_ATTRIBUTION_CONFIDENCE_BANDS: readonly {
  band: string;
  floor: number | null;
}[] = [
  { band: '0.95 - 1.00', floor: 0.95 },
  {
    band: `${BUG_ATTRIBUTION_HIGH_CONFIDENCE_THRESHOLD.toFixed(2)} - 0.95`,
    floor: BUG_ATTRIBUTION_HIGH_CONFIDENCE_THRESHOLD,
  },
  {
    band: `${BUG_ATTRIBUTION_MODERATE_CONFIDENCE_THRESHOLD.toFixed(2)} - ${BUG_ATTRIBUTION_HIGH_CONFIDENCE_THRESHOLD.toFixed(2)}`,
    floor: BUG_ATTRIBUTION_MODERATE_CONFIDENCE_THRESHOLD,
  },
  {
    band: `0.50 - ${BUG_ATTRIBUTION_MODERATE_CONFIDENCE_THRESHOLD.toFixed(2)}`,
    floor: 0.5,
  },
  { band: '< 0.50', floor: null },
];
/** Sources one dashboard row lists; its source count still covers the rest. */
export const BUG_ATTRIBUTION_SOURCES_LIMIT = 5;
export const BUG_ATTRIBUTION_METHODS = [
  'revert',
  'explicit_ref',
  'szz',
  'szz_context',
  'pickaxe',
  'stack_trace',
  'deploy_window',
  'llm',
  'llm_last_resort',
] as const;
/** Most repositories one bug attribution request may filter on. */
export const BUG_ATTRIBUTION_MAX_REPOS = 50;

export const BUG_ATTRIBUTION_EXCLUSION_SOURCES = {
  [BugAttributionExclusionReason.Redetection]:
    BugAttributionExclusionSource.Rule,
  [BugAttributionExclusionReason.NoFix]: BugAttributionExclusionSource.Rule,
  [BugAttributionExclusionReason.NonDefect]: BugAttributionExclusionSource.Rule,
  [BugAttributionExclusionReason.PreRelease]:
    BugAttributionExclusionSource.Rule,
  [BugAttributionExclusionReason.FixPrNotAFix]:
    BugAttributionExclusionSource.Rule,
  [BugAttributionExclusionReason.LlmNotDefect]:
    BugAttributionExclusionSource.LlmPick,
  [BugAttributionExclusionReason.ExternalCause]:
    BugAttributionExclusionSource.LlmPick,
} as const satisfies Record<
  BugAttributionExclusionReason,
  BugAttributionExclusionSource
>;

/**
 * Filter value for members the analytics marts carry no `work_role` for.
 * Selectable alongside the real roles so a role filter can cover every member
 * of the org: without it, spend by unlabeled members has no bucket, and a spend
 * numerator scoped by role could never be reconciled with a role-scoped output
 * denominator.
 */
export const UNKNOWN_WORK_ROLE = 'unknown';

/**
 * Cost Analytics combines live Local Signals and signals-async spend into one
 * customer-facing source. Both bill as `Managed_Service` and are told apart by
 * `message_call_type`, so this bucket never shows up as its own invoice line.
 */
export const ADVANCED_ANALYTICS_USAGE_SOURCE = 'Advanced_Analytics';
export const ADVANCED_ANALYTICS_CALL_TYPES = [
  LLMMessageCallType.LocalSignalsClassification,
  LLMMessageCallType.SignalsAsync,
] as const;
/**
 * Legacy `usage_source` values written before Local Signals billed as
 * `Managed_Service`. Kept only so historical billing rows still fall into the
 * Advanced Analytics bucket; nothing emits them anymore.
 */
export const ADVANCED_ANALYTICS_BILLING_SOURCES = [
  UsageSource.LocalSignals,
  UsageSource.LocalSignalsBackfill,
] as const;

/**
 * Customer-facing sources exposed by Analytics usage filters and charts.
 * Local Signals' live and async records share one synthetic source derived
 * from their call type (or legacy usage source).
 */
export const ANALYTICS_USAGE_SOURCES = [
  UsageSource.ManagedService,
  UsageSource.BYOK,
  UsageSource.Compute,
  ADVANCED_ANALYTICS_USAGE_SOURCE,
  UsageSource.Prem,
] as const;

/**
 * Query-time bucket for routed messages with no `router.reason` record: the
 * org had telemetry off or the flag unset, the session was resumed after a
 * restart, or the datapoint was lost in flight. Never emitted by the CLI.
 */
export const ROUTER_REASON_UNATTRIBUTED = 'unattributed';

/** Hard cap on `limit` for the sessions export. */
export const SESSIONS_EXPORT_MAX_LIMIT = 500;
/** Page size when `limit` is omitted. */
export const SESSIONS_EXPORT_DEFAULT_LIMIT = 100;
/** Longest date window a single request may cover, in days. */
export const SESSIONS_EXPORT_MAX_RANGE_DAYS = 366;
/** Upper bound on ids accepted in `user_ids` and `session_ids`. */
export const SESSIONS_EXPORT_MAX_IDS = 200;

/** Hard cap on `limit` for the PR attribution export. */
export const PRS_EXPORT_MAX_LIMIT = 500;
/** Page size when `limit` is omitted. */
export const PRS_EXPORT_DEFAULT_LIMIT = 100;
/** The `state` set a PR export lists when the caller names none: PRs that finished in the window. */
export const PRS_EXPORT_DEFAULT_STATE = 'merged,closed';
/** The `state` set an aggregate (`group_by`) PR request counts when the caller names none: a merged-PR series. */
export const PRS_EXPORT_GROUPED_DEFAULT_STATE = 'merged';
/** Longest date window a single request may cover, in days. */
export const PRS_EXPORT_MAX_RANGE_DAYS = 366;
/** Upper bound on values accepted in `user_ids`. */
export const PRS_EXPORT_MAX_IDS = 200;
/** Upper bound on values accepted in `repo`. */
export const PRS_EXPORT_MAX_SCOPES = 50;
/**
 * Most root session ids the mart keeps per PR (newest first). The array is
 * the attribution, so this is also the floor of the served `session_count`.
 */
export const PRS_EXPORT_ROOT_SESSION_IDS_CAP = 500;

/** Hard cap on `limit` for the project attribution export. */
export const PROJECTS_EXPORT_MAX_LIMIT = 500;
/** Page size when `limit` is omitted. */
export const PROJECTS_EXPORT_DEFAULT_LIMIT = 100;
/** Longest date window a single request may cover, in days. */
export const PROJECTS_EXPORT_MAX_RANGE_DAYS = 366;
/** Upper bound on ids accepted in `user_ids`. */
export const PROJECTS_EXPORT_MAX_IDS = 200;
/** Upper bound on container URLs accepted in `project`. */
export const PROJECTS_EXPORT_MAX_URLS = 50;
/**
 * Most root session ids the mart keeps per container (newest first). The
 * array is the attribution, so this is also the floor of the served
 * `session_count`.
 */
export const PROJECTS_EXPORT_ROOT_SESSION_IDS_CAP = 500;

/** Hard cap on `limit` for the ticket attribution export. */
export const TICKETS_EXPORT_MAX_LIMIT = 500;
/** Page size when `limit` is omitted. */
export const TICKETS_EXPORT_DEFAULT_LIMIT = 100;
/** Longest date window a single request may cover, in days. */
export const TICKETS_EXPORT_MAX_RANGE_DAYS = 366;
/** Upper bound on ids accepted in `user_ids`. */
export const TICKETS_EXPORT_MAX_IDS = 200;
/** Upper bound on container URLs accepted across `project` and `projects`. */
export const TICKETS_EXPORT_MAX_PROJECTS = 50;
/**
 * Most root session ids the mart keeps per work item (newest first). The
 * array is the attribution, so this is also the floor of the served
 * `session_count`.
 */
export const TICKETS_EXPORT_ROOT_SESSION_IDS_CAP = 500;
