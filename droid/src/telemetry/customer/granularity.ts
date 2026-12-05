/**
 * Telemetry granularity: the compliance switch that decides whether customer
 * telemetry may carry per-individual identity.
 */

import { TELEMETRY_GRANULARITIES } from '@factory/common/settings';
import { logException, logInfo, logWarn } from '@factory/logging';

import type { TelemetryGranularity } from '@/telemetry/customer/types';

import type { TelemetrySettings } from '@factory/common/settings';

const GRANULARITY_ENV_VAR = 'OTEL_TELEMETRY_GRANULARITY';

const GRANULARITY_VALUES: ReadonlySet<string> = new Set(
  TELEMETRY_GRANULARITIES
);

function isTelemetryGranularity(value: string): value is TelemetryGranularity {
  return GRANULARITY_VALUES.has(value);
}

/**
 * Attribute keys removed from every metric datapoint in aggregate mode.
 *
 * Covers direct identifiers (`user.id`, `user.email`) and indirect ones: a
 * commit hash, branch name, or pull-request reference resolves to its author in
 * the customer's git hosting. Classification is per attribute KEY at the export
 * choke point, so a metric added later is born clean unless it deliberately
 * reuses one of these keys.
 *
 * `organization.id` (the aggregation dimension), `session.id`,
 * `parent_session.id`, and `model.id` are deliberately retained: they are
 * session-scoped and not linkable back to an individual across sessions.
 */
export const AGGREGATE_MODE_STRIPPED_ATTRIBUTE_KEYS: ReadonlySet<string> =
  new Set([
    'user.id',
    'user.email',
    'commit.hash',
    'git.branch',
    'pr.number',
    'pr.url',
  ]);

/**
 * Remove {@link AGGREGATE_MODE_STRIPPED_ATTRIBUTE_KEYS} from a datapoint's
 * attributes. Mutates, because every caller passes an object it has just
 * built, and runs after their merges so it also catches an identifying key
 * the workload stamped itself (`commit.hash`, `pr.url`) or one that arrived
 * through `OTEL_RESOURCE_ATTRIBUTES`.
 */
export function stripAggregateModeAttributes(
  attributes: Record<string, unknown>
): void {
  for (const key of AGGREGATE_MODE_STRIPPED_ATTRIBUTE_KEYS) {
    // Guarded because the miss is the common case, and deleting an absent key
    // still forces the object out of its shape into dictionary mode, once per
    // datapoint.
    if (key in attributes) delete attributes[key];
  }
}

let hasWarnedMalformedEnv = false;
let hasLoggedAggregateMode = false;

/**
 * Resolve the effective telemetry granularity from the org-managed setting and
 * the machine-level `OTEL_TELEMETRY_GRANULARITY` env var.
 *
 * Most-restrictive-wins: either source asking for `aggregate` yields
 * `aggregate`. A malformed env value fails closed to `aggregate` rather than
 * silently exporting identity the machine tried to suppress.
 *
 * Call this per export batch rather than caching: it is a pure function of the
 * environment and its argument, and the caller should never pin a stale mode.
 */
function resolveTelemetryGranularity(
  managed: TelemetrySettings | undefined
): TelemetryGranularity {
  const rawEnv = process.env[GRANULARITY_ENV_VAR];
  const envIsMalformed =
    rawEnv !== undefined && rawEnv !== '' && !isTelemetryGranularity(rawEnv);

  if (envIsMalformed && !hasWarnedMalformedEnv) {
    hasWarnedMalformedEnv = true;
    // The value stays out of the log: it is arbitrary operator-authored
    // environment content.
    logWarn(
      '[TelemetryGranularity] Unrecognized OTEL_TELEMETRY_GRANULARITY; failing closed to aggregate'
    );
  }

  const isAggregate =
    managed?.granularity === 'aggregate' ||
    rawEnv === 'aggregate' ||
    envIsMalformed;

  if (!isAggregate) return 'user';

  if (!hasLoggedAggregateMode) {
    hasLoggedAggregateMode = true;
    logInfo(
      '[TelemetryGranularity] Aggregate mode: identity attributes stripped from metrics, message content disabled',
      { state: 'aggregate' }
    );
  }

  return 'aggregate';
}

/**
 * Whether identity must be withheld from this export. Every gate in the
 * pipeline asks this question rather than the granularity string, so a mode
 * added later cannot be mistaken for `user` by a stale `!== 'aggregate'`.
 *
 * Resolved per call for the same reason as {@link resolveTelemetryGranularity}.
 * A resolution failure fails closed to `true` here, at the primitive, so
 * every gate inherits the same guarantee instead of re-deriving it.
 */
export function isAggregateGranularity(
  managed: TelemetrySettings | undefined
): boolean {
  try {
    return resolveTelemetryGranularity(managed) === 'aggregate';
  } catch (error) {
    logException(
      error,
      '[TelemetryGranularity] Failed to resolve granularity; failing closed to aggregate'
    );
    return true;
  }
}

/** Clears the log-once guards so each test observes a fresh process. */
export function _resetGranularityForTests(): void {
  hasWarnedMalformedEnv = false;
  hasLoggedAggregateMode = false;
}
