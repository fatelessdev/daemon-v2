import { z } from 'zod';

import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  filterInvalidArrayEntries,
  wireRole,
} from '@factory/droid-sdk-core/protocol/shared';

import { OnboardingWorkRole } from '../../organization/onboarding/enums';
import { PrincipalKindSchema } from '../service-accounts/schemas';
import {
  ADVANCED_ANALYTICS_USAGE_SOURCE,
  ANALYTICS_USAGE_SOURCES,
  BUG_ATTRIBUTION_METHODS,
  PROJECTS_EXPORT_DEFAULT_LIMIT,
  PRS_EXPORT_DEFAULT_LIMIT,
  PRS_EXPORT_DEFAULT_STATE,
  SESSIONS_EXPORT_DEFAULT_LIMIT,
  TICKETS_EXPORT_DEFAULT_LIMIT,
  TOOL_USAGE_BREAKDOWN_LIMIT,
  TOOL_USAGE_PER_USER_LIMIT,
  TOOL_USAGE_USER_ITEMS_MAX_LIMIT,
  UNKNOWN_WORK_ROLE,
} from './constants';
import {
  BugAttributionSourceKind,
  ToolUsageCategory,
  UsageSource,
} from './enums';

// Date format: YYYY-MM-DD
const DateStringSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format');

/**
 * User-declared onboarding work role, sourced from the BigQuery marts'
 * `work_role` column (self-selected at signup, not an authorization role).
 * Only ever used as a filter dimension on the Agent Effectiveness page.
 */
export const WorkRoleSchema = z.nativeEnum(OnboardingWorkRole);

/**
 * A selectable work-role filter value: a declared role, or the sentinel for
 * members with no declared role. Distinct from `WorkRoleSchema` because the
 * sentinel is a filter-only concept and never appears in a mart row.
 */
export const WorkRoleFilterSchema = z.union([
  WorkRoleSchema,
  z.literal(UNKNOWN_WORK_ROLE),
]);

export const AnalyticsQuerySchema = z
  .object({
    startDate: DateStringSchema.describe('Start date (YYYY-MM-DD)'),
    endDate: DateStringSchema.describe('End date (YYYY-MM-DD)'),
  })
  .strict();

/** Preserve the v1 validators and inferred types; v2 composes them below. */
export const BugAttributionSourceKindSchema = z.nativeEnum(
  BugAttributionSourceKind
);

export const BugAttributionMethodSchema = z.enum(BUG_ATTRIBUTION_METHODS);

/** The engine's methods: v1's and the model-pick rung, which v1 does not list. */
export const BugAttributionEngineMethodSchema = z.enum([
  ...BUG_ATTRIBUTION_METHODS,
  'llm_pick',
]);

export const BugAttributionSummarySchema = z
  .object({
    total_bugs: z.number(),
    attributed_bugs: z.number(),
    attribution_rate_pct: z.number().nullable(),
    total_attributions: z.number(),
    high_confidence_attributions: z.number(),
    high_confidence_pct: z.number().nullable(),
    merged_prs: z.number(),
    bug_inducing_prs: z.number(),
    revert_free_rate_pct: z.number().nullable(),
  })
  .strict();

export const BugAttributionMethodBreakdownSchema = z
  .object({
    method: BugAttributionMethodSchema,
    attributions: z.number(),
    avg_confidence: z.number().nullable(),
    high_confidence_attributions: z.number(),
  })
  .strict();

export const BugAttributionConfidenceBandSchema = z
  .object({
    band: z.string(),
    attributions: z.number(),
  })
  .strict();

export const BugAttributionSourceSchema = z
  .object({
    source: BugAttributionSourceKindSchema,
    url: z
      .string()
      .url()
      .refine((value) => /^https:\/\//i.test(value), {
        message: 'Bug attribution source URL must use HTTPS',
      }),
  })
  .strict();

const BugAttributionRowBaseSchema = z
  .object({
    attribution_id: z.string(),
    bug_id: z.string(),
    bug_title: z.string().nullable(),
    repo: z.string(),
    method: BugAttributionMethodSchema,
    confidence: z.number(),
    inducing_pr_number: z.number().int().nullable(),
    inducing_pr_title: z.string().nullable(),
    attributed_at: z.string().nullable(),
    bug_sources: z.array(BugAttributionSourceSchema).nullish(),
    bug_source_count: z.number().int().nonnegative().nullish(),
  })
  .strict();

export const BugAttributionRowSchema = BugAttributionRowBaseSchema.extend({
  confidence_reason: z.string().nullable().optional(),
})
  .strict()
  .transform((row) => ({
    ...row,
    confidence_reason: row.confidence_reason ?? null,
    bug_sources: row.bug_sources ?? [],
    bug_source_count: row.bug_source_count ?? row.bug_sources?.length ?? 0,
  }));

export const BugAttributionDataSchema = z
  .object({
    summary: BugAttributionSummarySchema.nullable(),
    methods: z.array(BugAttributionMethodBreakdownSchema),
    confidence_bands: z.array(BugAttributionConfidenceBandSchema),
    attributions: z.array(BugAttributionRowSchema),
  })
  .strict();

export const BugAttributionResponseSchema = z
  .object({
    data: BugAttributionDataSchema,
    meta: z
      .object({
        generated_at: z.string(),
        start_date: DateStringSchema.optional(),
        end_date: DateStringSchema.optional(),
      })
      .strict(),
  })
  .strict();

/**
 * `attribution_rate_pct` divides by every harvested bug. The attributable
 * fields drop bugs with an exclusion reason (no linked fix, a Sentry
 * redetection, a non-defect fix, or a cause that never reached production)
 * from both sides; bugs published before those checks existed have no reason
 * and count as attributable. Optional because older servers omit them.
 */
export const BugAttributionV2SummarySchema =
  BugAttributionSummarySchema.strip().extend({
    attributable_bugs: z.number().optional(),
    /** Attributable bugs with an attribution at any confidence. */
    attributed_attributable_bugs: z.number().optional(),
    attributable_attribution_rate_pct: z.number().nullable().optional(),
    /** Attributable bugs with an attribution at or above the high-confidence threshold. */
    confident_attributed_bugs: z.number().optional(),
    confident_attribution_rate_pct: z.number().nullable().optional(),
    /** Bugs published before exclusion checks existed; counted as attributable. */
    unclassified_bugs: z.number().optional(),
    /**
     * `bug_inducing_prs` and `revert_free_rate_pct` with each implicated PR
     * weighted by its largest share of a bug it induced with other PRs, so the
     * count can be fractional. Optional because older servers omit them.
     */
    share_weighted_bug_inducing_prs: z.number().optional(),
    share_weighted_revert_free_rate_pct: z.number().nullable().optional(),
  });

export const BugAttributionV2MethodBreakdownSchema =
  BugAttributionMethodBreakdownSchema.strip().extend({
    /** Readers retain methods added by newer producers. */
    method: z.string(),
  });

export const BugAttributionExclusionSchema = z.object({
  /** A BugAttributionExclusionReason today; readers must tolerate new reasons. */
  reason: z.string(),
  /** A BugAttributionExclusionSource today; older servers omit it. */
  source: z.string().optional(),
  bugs: z.number(),
});

export const BugAttributionV2SourceSchema =
  BugAttributionSourceSchema.strip().extend({
    /** Readers retain kinds added by newer producers. */
    source: z.string(),
    /** HTTPS policy belongs to the server writer and link-rendering boundary. */
    url: z.string().url(),
  });

export const BugAttributionV2RowSchema = BugAttributionRowBaseSchema.strip()
  .extend({
    method: z.string(),
    /**
     * This row's part of the bug's blame: a bug with several inducing PRs has
     * one row per PR, and their shares sum to 1. A sole inducer is 1; older
     * servers omit it.
     */
    inducer_share: z.number().optional(),
    bug_sources: z.array(BugAttributionV2SourceSchema).nullish(),
    confidence_reason: z.string().nullable().optional(),
  })
  .transform((row) => ({
    ...row,
    confidence_reason: row.confidence_reason ?? null,
    bug_sources: row.bug_sources ?? [],
    bug_source_count: row.bug_source_count ?? row.bug_sources?.length ?? 0,
  }));

export const BugAttributionV2DataSchema =
  BugAttributionDataSchema.strip().extend({
    summary: BugAttributionV2SummarySchema.nullable(),
    methods: z.array(BugAttributionV2MethodBreakdownSchema),
    confidence_bands: z.array(BugAttributionConfidenceBandSchema.strip()),
    /** Bugs left out of the attributable rates, by reason; older servers omit it. */
    exclusions: z.array(BugAttributionExclusionSchema).optional(),
    attributions: z.array(BugAttributionV2RowSchema),
  });

export const BugAttributionV2ResponseSchema =
  BugAttributionResponseSchema.strip().extend({
    data: BugAttributionV2DataSchema,
    meta: BugAttributionResponseSchema.shape.meta.strip().extend({
      start_date: z.string().optional(),
      end_date: z.string().optional(),
    }),
  });

// Endpoint-specific groupBy options
// Tokens: 'model' (by_model JSON column), 'reasoning_effort' (by_reasoning_effort)
const TokensGroupBySchema = z.enum(['model', 'reasoning_effort']);
const ToolsGroupBySchema = z.enum(['tool_name']);
const ActivityGroupBySchema = z.enum(['client']);

export const TokensQuerySchema = AnalyticsQuerySchema.extend({
  group_by: TokensGroupBySchema.optional().describe(
    'Group results by: model, reasoning_effort'
  ),
}).strict();

export const ToolsQuerySchema = AnalyticsQuerySchema.extend({
  group_by: ToolsGroupBySchema.optional().describe(
    'Group results by: tool_name'
  ),
}).strict();

export const ActivityQuerySchema = AnalyticsQuerySchema.extend({
  group_by: ActivityGroupBySchema.optional().describe(
    'Group results by: client'
  ),
}).strict();

export const AnalyticsUsersQuerySchema = AnalyticsQuerySchema.extend({
  limit: z
    .string()
    .optional()
    .default('20')
    .describe('Maximum users per page (1-100), or "all" to fetch everything'),
  cursor: z.string().optional().describe('User ID cursor for pagination'),
  search: z
    .string()
    .optional()
    .describe('Search by user email (case-insensitive partial match)'),
});

const AnalyticsUsersSummarySortFieldSchema = z.enum([
  'user',
  'days',
  'billable_tokens',
  'tool_calls',
  'sessions',
  'messages',
]);

const AnalyticsUsersSummarySortDirectionSchema = z.enum(['asc', 'desc']);

export const AnalyticsUsersSummaryQuerySchema = AnalyticsQuerySchema.extend({
  limit: z
    .string()
    .optional()
    .default('all')
    .describe('Maximum users per page (1-100), or "all" for summary export'),
  cursor: z.string().optional().describe('Opaque summary pagination cursor'),
  search: z.string().optional().describe('Search user ID, email, or name'),
  sort_by:
    AnalyticsUsersSummarySortFieldSchema.optional().default('billable_tokens'),
  sort_direction:
    AnalyticsUsersSummarySortDirectionSchema.optional().default('desc'),
});

export const AnalyticsUsersSummaryCursorSchema = z.object({
  sortBy: AnalyticsUsersSummarySortFieldSchema,
  sortDirection: AnalyticsUsersSummarySortDirectionSchema,
  sortValue: z.union([z.string(), z.number()]),
  userId: z.string(),
});

export const AnalyticsUsersExportQuerySchema = AnalyticsQuerySchema.extend({
  search: z.string().trim().min(1).optional(),
});

export const ToolUsageQuerySchema = AnalyticsQuerySchema.extend({
  category: z.nativeEnum(ToolUsageCategory),
}).strict();

export const ToolUsageUsersQuerySchema = ToolUsageQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().nonnegative().safe().default(0),
}).strict();

export const ToolUsageUserItemsQuerySchema = ToolUsageUsersQuerySchema.extend({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(TOOL_USAGE_USER_ITEMS_MAX_LIMIT)
    .default(20),
  userId: z.string().trim().min(1).max(200),
}).strip();

export const ToolUsageInactiveQuerySchema = ToolUsageQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().nonnegative().safe().default(0),
  search: z.string().trim().max(200).optional(),
  /** Sort by days since last use, descending means longest idle first. */
  sortDirection: z.enum(['asc', 'desc']).default('desc'),
}).strict();

export const MemberActivityGranularitySchema = z.enum(['day', 'week']);

/**
 * Filters for the compact Agent Effectiveness member-activity series.
 *
 * User and work-role values remain comma-separated at the HTTP boundary. The
 * backend parses them into typed arrays before querying the analytics mart.
 */
export const MemberActivityQuerySchema = AnalyticsQuerySchema.extend({
  granularity: MemberActivityGranularitySchema,
  user_ids: z.string().optional(),
  work_roles: z.string().optional(),
}).strict();

export const AnalyticsMetaSchema = z.object({
  org_id: z.string(),
  start_date: z.string(),
  end_date: z.string(),
  other_user_usage_restricted: z.boolean().optional(),
});

/** Internal product count, matching the users endpoint's range-distinct count. */
export const AnalyticsUsersCountResponseSchema = z.object({
  data: z.object({ total_users: z.number() }),
  meta: AnalyticsMetaSchema,
});

/** Freshness metadata for the session-attribution spend and intents endpoints. */
export const SessionAttributionAggregateMetaSchema = AnalyticsMetaSchema.extend(
  {
    /**
     * Oldest observed serving-table modification time in UTC, or null when unknown.
     * Not a completeness watermark, finality guarantee, or replayable snapshot ID.
     */
    as_of: z.string().datetime().nullable(),
  }
);

export const AnalyticsPaginationMetaSchema = AnalyticsMetaSchema.extend({
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  total_users: z.number(),
});

// Row schemas matching BigQuery tables (ungrouped - full daily aggregates)
// Raw token fields are omitted from entries without BYOK usage for orgs whose
// analytics hide Factory-managed token counts.
export const TokensDailySchema = z.object({
  date: z.string(),
  billable_tokens: z.number(),
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  cache_read_tokens: z.number().nullable().optional(),
  cache_write_tokens: z.number().nullable().optional(),
  by_model: z.array(z.any()).nullable(),
  by_user: z.array(z.any()).nullable(),
});

export const TokensDailyHiddenSchema = z.object({
  date: z.string(),
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  cache_read_tokens: z.number().nullable().optional(),
  cache_write_tokens: z.number().nullable().optional(),
});

/** Original daily totals, including Compute FSC, without the people breakdown. */
export const AggregateTokensDailySchema = wireRole(
  TokensDailySchema.omit({
    by_user: true,
  }),
  'read'
);

// Grouped response schemas
export const TokensGroupedSchema = z.object({
  date: z.string(),
  group_key: z.string(),
  billable_tokens: z.number(),
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
});

export const ToolsDailySchema = z.object({
  date: z.string(),
  tool_calls: z.number(),
  by_tool: z.array(z.any()).nullable(),
  tool_autonomy_level_ratio: z.record(z.number()).nullable(),
  mcp_users_with_mcp: z.number(),
  mcp_by_server: z.array(z.any()).nullable(),
  skills_invocations: z.number(),
  skills_by_name: z.array(z.any()).nullable(),
  web_users: z.number(),
  slash_commands_invocations: z.number(),
  slash_commands_by_name: z.array(z.any()).nullable(),
  hooks_invocations: z.number(),
  hooks_by_event: z.array(z.any()).nullable(),
  autonomy_ratio_avg: z.number().nullable(),
  autonomy_ratio_p50: z.number().nullable(),
  autonomy_ratio_p90: z.number().nullable(),
  tool_calls_per_session_avg: z.number().nullable(),
  user_turns_per_session_avg: z.number().nullable(),
});

export const ToolsGroupedSchema = z.object({
  date: z.string(),
  group_key: z.string(),
  tool_calls: z.number(),
});

export const ActivityDailySchema = z.object({
  date: z.string(),
  daily_active_users: z.number(),
  weekly_active_users: z.number(),
  monthly_active_users: z.number(),
  daily_active_users_by_client: z.record(z.number()).nullable(),
  sessions: z.number(),
  messages: z.number(),
  user_messages: z.number(),
});

// Activity grouped only has daily_active_users by client (sessions/messages are org-level only)
export const ActivityGroupedSchema = z.object({
  date: z.string(),
  group_key: z.string(),
  daily_active_users: z.number(),
});

export const ProductivityDailySchema = z.object({
  date: z.string(),
  files_created: z.number(),
  files_edited: z.number(),
  git_commits: z.number(),
  git_prs_created: z.number(),
  by_extension: z.array(z.any()).nullable(),
  by_language: z.array(z.any()).nullable(),
});

export const UsersDailySchema = z.object({
  user_id: z.string(),
  user_email: z.string().nullable(),
  // Resolved from the org's Firestore userProfiles at request time (not a mart
  // column): "First Last", or the email when no name is set. Absent when the
  // owner could not be resolved.
  display_name: z.string().nullable().optional(),
  date: z.string(),
  tool_calls: z.number(),
  // Optional because user-detail and legacy routes delete spend for orgs that
  // enable HideBillableTokens.
  billable_tokens: z.number().optional(),
  primary_model: z.string().nullable(),
  primary_model_tier: z.string().nullable(),
  files_created: z.number(),
  files_edited: z.number(),
  git_commits: z.number(),
  git_prs_created: z.number(),
  mcp_calls: z.number(),
  skill_calls: z.number(),
  slash_commands: z.number(),
  hooks: z.number(),
  sessions: z.number(),
  messages: z.number(),
  user_messages: z.number(),
  assistant_messages: z.number(),
  autonomy_ratio: z.number().nullable(),
  delegation_level: z.string().nullable(),
  languages: z.array(z.string()).nullable(),
  academy_highest_certification: z.string().nullable(),
  /**
   * ISO timestamp resolved from the user's Firestore Academy profile at request
   * time. Optional so other UsersDaily consumers remain compatible.
   */
  academy_highest_certification_completed_at: z.string().nullable().optional(),
  /**
   * User-declared onboarding work role; null when the user never selected one
   * or the mart does not carry the column.
   */
  work_role: WorkRoleSchema.nullable(),
});

/**
 * Validates one aggregated analytics row per user over a date range.
 *
 * Use for consumers such as the Adoption users table that do not need daily rows.
 */
export const UsersSummarySchema = z.object({
  user_id: z.string(),
  user_email: z.string().nullable(),
  /** Current human profile name from api_user_profiles, or service-account fallback. */
  display_name: z.string().nullable().optional(),
  /** Current WorkOS profile image from api_user_profiles. */
  avatar_url: z.string().nullable().optional(),
  principal_kind: z.enum(['human', 'service_account', 'unknown']),
  // Optional because the route deletes it before responding to orgs that hide
  // spend; the mart itself always returns it.
  billable_tokens: z.number().optional(),
  days: z.number(),
  sessions: z.number(),
  messages: z.number(),
  user_messages: z.number(),
  assistant_messages: z.number(),
  tool_calls: z.number(),
  files_created: z.number(),
  files_edited: z.number(),
  git_commits: z.number(),
  git_prs_created: z.number(),
  mcp_calls: z.number(),
  skill_calls: z.number(),
  slash_commands: z.number(),
  hooks: z.number(),
  /**
   * Mean of the user's daily autonomy ratios over the days they were active.
   * Null when the mart never populated the ratio for this user.
   */
  autonomy_ratio: z.number().nullable(),
  primary_model: z.string().nullable(),
  primary_model_tier: z.string().nullable(),
  delegation_level: z.string().nullable(),
  languages: z.array(z.string()),
  academy_highest_certification: z.string().nullable(),
  academy_highest_certification_completed_at: z.string().nullable(),
  academy_essentials_completed_at: z.string().nullable(),
  academy_advanced_completed_at: z.string().nullable(),
  academy_masters_completed_at: z.string().nullable(),
  /** Most recent UTC date the user appears on within the range. */
  last_active: z.string(),
});

/**
 * Observed usage in the selected UTC date range, not an inventory.
 * Counts retain the selected intermediate OTEL model's semantics.
 */
const ToolUsageItemSchema = z.object({
  name: z.string(),
  invocations: z.number().nonnegative(),
});

/** Full selected-user totals, independent of the requested item page. */
export const ToolUsageUserItemsDataSchema = wireRole(
  z.object({
    items: z.array(ToolUsageItemSchema),
    total_items: z.number().int().nonnegative(),
    total_invocations: z.number().nonnegative(),
  }),
  'read'
);

const ToolUsageDailySchema = z.object({
  date: DateStringSchema,
  invocations: z.number().nonnegative(),
});

const ToolUsageSeriesSchema = z.object({
  /** Null identifies the remaining items/users combined into Others. */
  id: z.string().nullable(),
  label: z.string(),
  daily: z.array(ToolUsageDailySchema),
});

export const InactiveToolUsageItemSchema = z.object({
  name: z.string(),
  last_observed: DateStringSchema,
});

export const ToolUsageOverviewDataSchema = z.object({
  total_invocations: z.number().nonnegative(),
  total_users: z.number().int().nonnegative(),
  total_items: z.number().int().nonnegative(),
  daily: z.array(ToolUsageDailySchema),
  daily_by_item: z.array(ToolUsageSeriesSchema),
  daily_by_user: z.array(ToolUsageSeriesSchema),
  /** Current identity classification, retaining unresolved accounts as unknown. */
  daily_by_account_type: z
    .array(
      ToolUsageSeriesSchema.extend({
        id: UsersSummarySchema.shape.principal_kind,
      })
    )
    .max(3),
  items: z.array(ToolUsageItemSchema),
  /** Previously used in the lookback window, with no recent recorded calls. */
  inactive_items: z
    .array(InactiveToolUsageItemSchema)
    .max(TOOL_USAGE_BREAKDOWN_LIMIT),
});

export const ToolUsageUserSchema = UsersSummarySchema.pick({
  user_id: true,
  user_email: true,
  display_name: true,
  avatar_url: true,
  principal_kind: true,
}).extend({
  /**
   * The agent profile a service account stands for, when it is one people
   * can pick. Absent for a person and for any other service account, and
   * from an older backend.
   */
  agent_profile_id: z.string().optional(),
  invocations: z.number().nonnegative(),
  item_count: z.number().int().nonnegative(),
  /** Top items by invocations; invocations and item_count include all items. */
  items: z.array(ToolUsageItemSchema).max(TOOL_USAGE_PER_USER_LIMIT),
});

const AggregateToolUsageDailySchema = ToolUsageDailySchema.extend({
  date: z.string(),
});

const AggregateToolUsageSeriesSchema = ToolUsageSeriesSchema.extend({
  daily: z.array(AggregateToolUsageDailySchema),
});

export const AggregateToolUsageOverviewDataSchema = wireRole(
  ToolUsageOverviewDataSchema.pick({
    total_invocations: true,
    total_users: true,
    total_items: true,
    daily: true,
    daily_by_item: true,
    daily_by_account_type: true,
    items: true,
    inactive_items: true,
  }).extend({
    daily: z.array(AggregateToolUsageDailySchema),
    daily_by_item: z.array(AggregateToolUsageSeriesSchema),
    daily_by_account_type: filterInvalidArrayEntries(
      AggregateToolUsageSeriesSchema.extend({
        id: UsersSummarySchema.shape.principal_kind,
      })
    ),
    inactive_items: z.array(
      InactiveToolUsageItemSchema.extend({ last_observed: z.string() })
    ),
  }),
  'read'
);

// One row per distinct Factory user active in the range (collapsed from the
// per-day users mart). Backs the Agent Effectiveness member filter, which only
// needs the roster identity, so this carries no per-day metrics.
export const AnalyticsMemberSchema = z.object({
  user_id: z.string(),
  user_email: z.string().nullable(),
  // Resolved from the org's Firestore userProfiles at request time (not a mart
  // column): "First Last", or the email when no name is set. Absent when the
  // owner could not be resolved.
  display_name: z.string().nullable().optional(),
  work_role: WorkRoleSchema.nullable(),
});

/**
 * One server-computed activity bucket for the Throughput chart.
 *
 * Weekly `active_users` are distinct across the whole displayed bucket, while
 * `sessions` remain additive.
 */
export const MemberActivityBucketSchema = z.object({
  date: z.string(),
  active_users: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative(),
});

// One row per (organization_id, author user_id, is_bot, UTC merge day),
// aggregated at query time from the per-PR `api_pull_requests` mart;
// organization_id is stripped from responses (redundant with meta).
export const MergedPrsDailySchema = z.object({
  date: z.string(),
  /** Factory user id linked to the PR author; null until the identity is resolved. */
  user_id: z.string().nullable(),
  /** User-declared onboarding work role of the linked user; null when unlinked/unlabeled. */
  work_role: WorkRoleSchema.nullable(),
  is_bot: z.boolean(),
  merged_pr_count: z.number(),
  /**
   * Line-count sums over the day's merged PRs, or null when *none* of them
   * carry line stats.
   *
   * Nullable because coverage is not universal: a provider can decline to
   * report a diff for an individual PR, and GitLab merge requests synced before
   * the move to its GraphQL API have no line counts at all. SQL `SUM` skips
   * nulls, so a bare sum would render "no data" as a confident `0` and silently
   * understate output. Pair with `prs_with_line_stats` to tell a real zero-line
   * day apart from an uncovered one.
   */
  total_additions: z.number().nullable(),
  total_deletions: z.number().nullable(),
  total_changed_files: z.number().nullable(),
  /**
   * How many of the day's merged PRs actually carried line stats. Equal to
   * `merged_pr_count` under full coverage, `0` when the sums are null, and
   * anything between when coverage is partial (the case a bare sum hides).
   * Kept nullable for readers that still tolerate the pre-aggregated mart.
   */
  prs_with_line_stats: z.number().nullable(),
  /**
   * Merged PRs on that day with at least one linked root session (a subset of
   * `merged_pr_count`). Kept optional-and-nullable for readers that still
   * tolerate the pre-aggregated mart, which could serve it absent.
   */
  attributed_merged_pr_count: z.number().nullable().optional(),
});

// One row per (organization_id, assignee_identity_id, UTC date); organization_id
// is stripped from responses (redundant with meta).
export const LinearIssuesDailySchema = z.object({
  date: z.string(),
  /**
   * Provider-scoped identity id of the issue assignee (`linear:<accountId>`);
   * the row grain key. Null on the org's unassigned-issues bucket row.
   */
  assignee_identity_id: z.string().nullable(),
  /**
   * Linear display name of the assignee. 1:1 with `assignee_identity_id` per
   * org today, but the identity id is authoritative. Null on unassigned rows.
   */
  assignee_login: z.string().nullable(),
  /** Factory user id linked to the assignee identity; null until resolved. */
  user_id: z.string().nullable(),
  /** Email associated with the assignee identity; null until resolved. */
  assignee_email: z.string().nullable(),
  /** User-declared onboarding work role of the linked user; null when unlinked/unlabeled. */
  work_role: WorkRoleSchema.nullable(),
  is_bot: z.boolean(),
  created_issue_count: z.number(),
  started_issue_count: z.number(),
  completed_issue_count: z.number(),
  canceled_issue_count: z.number(),
  /**
   * Sum of Linear estimate points across issues completed that day; null when
   * none of the completed issues carried an estimate.
   */
  completed_estimate_points: z.number().nullable(),
  /**
   * Issues completed that day whose delivery is attributed to an AI session
   * (a subset of `completed_issue_count`). Optional-and-nullable because the
   * field can be absent when the mart has not been rebuilt for AUT-1460 yet,
   * and the backend nulls it when it falls back to the pre-attributed
   * projection.
   */
  attributed_completed_issue_count: z.number().nullable().optional(),
  /**
   * Sum of Linear estimate points across attributed completed issues that day
   * (a subset of `completed_estimate_points`). Same optional-and-nullable
   * semantics as `attributed_completed_issue_count`.
   */
  attributed_completed_estimate_points: z.number().nullable().optional(),
});

// One row per (organization_id, assignee_identity_id, UTC date); organization_id
// is stripped from responses (redundant with meta). The Jira analog of
// LinearIssuesDailySchema.
export const JiraIssueDailyBaseSchema = z.object({
  date: z.string(),
  /**
   * Provider-scoped identity id of the issue assignee (`jira:<accountId>`);
   * the row grain key. Null on the org's unassigned-issues bucket row.
   */
  assignee_identity_id: z.string().nullable(),
  /**
   * Jira display name of the assignee. 1:1 with `assignee_identity_id` per
   * org today, but the identity id is authoritative. Null on unassigned rows.
   */
  assignee_login: z.string().nullable(),
  /** Factory user id linked to the assignee identity; null until resolved. */
  user_id: z.string().nullable(),
  /** Email associated with the assignee identity; null until resolved. */
  assignee_email: z.string().nullable(),
  is_bot: z.boolean(),
  created_issue_count: z.number(),
  started_issue_count: z.number(),
  canceled_issue_count: z.number(),
  completed_issue_count: z.number(),
});

export const JiraIssuesDailySchema = JiraIssueDailyBaseSchema.extend({
  /**
   * Sum of Jira story points across issues completed that day; null when none of
   * them carried an estimate. The Jira analog of `completed_estimate_points`.
   */
  completed_story_points: z.number().nullable(),
  /**
   * Issues completed that day whose delivery is attributed to an AI session
   * (a subset of `completed_issue_count`). Optional-and-nullable because the
   * field can be absent when the mart has not been rebuilt for AUT-1460 yet,
   * and the backend nulls it when it falls back to the pre-attributed
   * projection.
   */
  attributed_completed_issue_count: z.number().nullable().optional(),
  /**
   * Issues of type Epic completed that day whose delivery is attributed to an
   * AI session. Same optional-and-nullable semantics as
   * `attributed_completed_issue_count`.
   */
  attributed_completed_epic_count: z.number().nullable().optional(),
  /**
   * Sum of Jira story points across attributed completed issues that day (a
   * subset of `completed_story_points`). Same optional-and-nullable semantics
   * as `attributed_completed_issue_count`.
   */
  attributed_completed_story_points: z.number().nullable().optional(),
});

// Jira epics are the is_epic-filtered subset of issues and carry an assignee, so
// the epics mart shares the issue grain and counts. It deliberately omits
// completed_story_points: epics are the denominator in the per-epic ratios, and
// points are booked on the stories underneath them.
export const JiraEpicsDailySchema = JiraIssueDailyBaseSchema.extend({});

// One row per (organization_id, lead_identity_id, UTC date); organization_id
// is stripped from responses (redundant with meta). Projects have no assignee,
// so attribution follows the project LEAD.
export const LinearProjectsDailySchema = z.object({
  date: z.string(),
  /**
   * Provider-scoped identity id of the project lead (`linear:<accountId>`);
   * the row grain key. Null on the org's leadless-projects bucket row.
   */
  lead_identity_id: z.string().nullable(),
  /**
   * Linear display name of the lead. 1:1 with `lead_identity_id` per org
   * today, but the identity id is authoritative. Null on leadless rows.
   */
  lead_login: z.string().nullable(),
  /** Factory user id linked to the lead identity; null until resolved. */
  user_id: z.string().nullable(),
  /** Email associated with the lead identity; null until resolved. */
  lead_email: z.string().nullable(),
  is_bot: z.boolean(),
  started_project_count: z.number(),
  completed_project_count: z.number(),
  canceled_project_count: z.number(),
  /**
   * Projects completed that day whose delivery is attributed to an AI session
   * (a subset of `completed_project_count`). Optional-and-nullable because
   * the field can be absent when the mart has not been rebuilt for AUT-1460
   * yet, and the backend nulls it when it falls back to the pre-attributed
   * projection.
   */
  attributed_completed_project_count: z.number().nullable().optional(),
});

export const SessionAttributionIntentSchema = z.enum([
  'coding',
  'review',
  'planning',
  'research',
  'other',
  'unknown',
]);

// Full controlled primary-intent taxonomy emitted by the session tagger. These
// are the top-level treemap categories; the coarse `SessionAttributionIntent`
// bucket above is derived from these. 'unknown' represents an unclassified
// session (null primary_intent upstream, coalesced for display/filtering).
export const SessionAttributionPrimaryIntentSchema = z.enum([
  'code_generation',
  'debugging',
  'code_review',
  'knowledge_qa',
  'devops',
  'data',
  'documentation',
  'research',
  'planning',
  'automation',
  'agent_config',
  'noise',
  'other',
  'unknown',
]);

const SessionAttributionReadinessLevelSchema = z
  .number()
  .int()
  .min(0)
  .max(5)
  .nullable();

/**
 * One sub-intent slice of a primary bucket, used to tile the sub-intent leaves
 * inside their primary cell in the nested treemap. `sub_intent` is a controlled
 * leaf ('general' when the primary has no sub-intent taxonomy).
 */
export const SessionAttributionSubIntentSliceSchema = z.object({
  sub_intent: z.string(),
  productive_fsc: z.number().nonnegative(),
  session_count: z.number().int().nonnegative(),
});

/**
 * Safe, aggregate-only bucket used to size the attribution treemap. Keyed on
 * the controlled primary-intent taxonomy so the treemap and the per-session
 * rows label intent identically. `children` carries the per-sub-intent slices
 * for the nested drill-down; it is optional so the treemap degrades to flat
 * primary cells when the sub-intent breakdown is unavailable.
 */
export const SessionAttributionIntentBucketSchema = z.object({
  primary_intent: SessionAttributionPrimaryIntentSchema,
  productive_fsc: z.number().nonnegative(),
  session_count: z.number().int().nonnegative(),
  children: z.array(SessionAttributionSubIntentSliceSchema).optional(),
});

/**
 * One primary/sub intent slice of a single session's classification
 * checkpoints. `signal_count` is the number of Local Signals checkpoints tagged
 * with this pair; the UI renders the per-session distribution as a stacked bar.
 * `sub_intent` is a controlled leaf ('general' when the primary has no
 * sub-intent taxonomy or the checkpoint was unclassified).
 */
export const SessionAttributionIntentBreakdownItemSchema = z.object({
  primary_intent: SessionAttributionPrimaryIntentSchema,
  sub_intent: z.string(),
  signal_count: z.number().int().nonnegative(),
});

/**
 * Session owner identity surfaced on the Manager-gated admin endpoint so the
 * sessions list can attribute rows to a person (name + avatar). Service
 * accounts resolve to their configured name with no avatar.
 */
export const SessionAttributionOwnerSchema = z.object({
  display_name: z.string(),
  avatar_url: z.string().optional(),
});

/**
 * Discriminates a top-level attribution row. `session` is a real session
 * (standalone, a sub-agent root, or a mission orchestrator). `mission` is a
 * synthetic group header standing in for a mission whose orchestrator session
 * is not in-window, so its worker sessions still have a parent to nest under.
 * `automation` is a synthetic group header standing in for an automation, so
 * its run sessions nest beneath it.
 */
const SessionAttributionRowTypeSchema = z.enum([
  'session',
  'mission',
  'automation',
]);

/**
 * Whether a mission session is the orchestrator (the parent that fans out work)
 * or a worker (a sub-agent doing a slice of the mission).
 */
export const SessionAttributionMissionRoleSchema = z.enum([
  'orchestrator',
  'worker',
]);

/**
 * Provider-agnostic lifecycle state for work attributed to a session. PR-only
 * states stay distinct so the UI can distinguish merged from closed work and
 * draft from an ordinary open PR.
 */
export const SessionAttributionWorkItemStatusStateSchema = z.enum([
  'unknown',
  'open',
  'in_progress',
  'completed',
  'canceled',
  'paused',
  'draft',
  'merged',
  'closed',
  'mixed',
]);

export const SessionAttributionWorkItemStatusSchema = z.object({
  // A state added later renders as unknown rather than failing the whole row.
  state: SessionAttributionWorkItemStatusStateSchema.catch('unknown'),
  /** Provider-native status name, e.g. "In Review", "Merged", or "Paused". */
  label: z.string().min(1),
  /**
   * Provider-native lifecycle category/type, e.g. Linear's `triage`,
   * `backlog`, or `unstarted`. Optional for backward compatibility and for
   * providers whose normalized state already determines the presentation.
   */
  provider_category: z.string().min(1).optional(),
});

const SessionAttributionSafeUrlTitleSchema = z.object({
  url: z.string().url(),
  title: z.string(),
  kind: z.enum(['pr', 'issue']),
});

const SessionAttributionSafeUrlStatusSchema = z.object({
  url: z.string().url(),
  status: SessionAttributionWorkItemStatusSchema,
});

const SessionAttributionSafeUrlAuthorSchema = z.object({
  url: z.string().url(),
  author: SessionAttributionOwnerSchema,
});

/**
 * Fields shared by every attribution row, whether it is surfaced at the top
 * level or nested beneath a parent. Free-text local signals, prompts, and
 * messages are intentionally excluded; the opaque session_id is surfaced so the
 * UI can label rows. `owner` is only populated on the admin endpoint
 * (Manager-gated); the personal endpoint omits it because the caller is always
 * the owner.
 */
const sessionAttributionRowBase = {
  cursor: z.string(),
  session_id: z.string(),
  completed_at: z.string(),
  /**
   * Wall-clock duration from the session's first message to its last, in whole
   * seconds. Null when the session has no measurable message range; optional
   * so clients tolerate responses from backends that predate the field.
   */
  duration_seconds: z.number().int().nonnegative().nullable().optional(),
  intent: SessionAttributionIntentSchema,
  primary_intent: SessionAttributionPrimaryIntentSchema,
  intent_breakdown: z
    .array(SessionAttributionIntentBreakdownItemSchema)
    .optional(),
  productive_fsc: z.number().nonnegative(),
  /**
   * The session's total FSC spend, including spend not attributed to a
   * productive intent (sessions without local signals have all their spend
   * unclassified, so productive_fsc alone reads as 0). Optional so clients
   * tolerate responses from backends that predate the field.
   */
  factory_standard_credits: z.number().nonnegative().optional(),
  readiness_level: SessionAttributionReadinessLevelSchema,
  session_title: z.string().nullable(),
  safe_urls: z.array(z.string().url()),
  /**
   * Per-URL titles for the session's `safe_urls`: PR titles (joined from the
   * SCM pull-request history) and Linear issue names (joined by issue key).
   * Sparse and optional: only URLs whose title resolved appear, and the whole
   * field is absent on backends/marts that predate it, so the UI degrades to
   * the bare link. Not every `safe_url` is guaranteed a match.
   */
  safe_url_titles: z.array(SessionAttributionSafeUrlTitleSchema).optional(),
  /**
   * Latest synced lifecycle status for entries in `safe_urls`. Sparse and
   * optional so older backends and work items without synced provider metadata
   * degrade to an explicit unknown state in the UI.
   */
  safe_url_statuses: z.array(SessionAttributionSafeUrlStatusSchema).optional(),
  /**
   * Synced SCM author for pull-request entries in `safe_urls`. Sparse and
   * optional because issue URLs have assignees at the inventory aggregate
   * level and older pull-request documents may not resolve an identity.
   */
  safe_url_authors: z.array(SessionAttributionSafeUrlAuthorSchema).optional(),
  owner: SessionAttributionOwnerSchema.optional(),
  /**
   * Nesting linkage. All optional so clients tolerate responses from a backend
   * whose serving mart predates the linkage columns; when absent the list
   * degrades to the legacy flat shape.
   */
  row_type: SessionAttributionRowTypeSchema.optional(),
  /** Real parent session id for a sub-agent; absent on a root/standalone row. */
  parent_session_id: z.string().optional(),
  /** Mission this row belongs to (present on orchestrators and workers). */
  mission_id: z.string().optional(),
  mission_role: SessionAttributionMissionRoleSchema.optional(),
  /** Worker count on a synthetic `mission` row; absent on real sessions. */
  worker_count: z.number().int().nonnegative().optional(),
  /**
   * Automation this row belongs to. Present on a synthetic `automation` row and
   * on its run children so the UI can label and group runs.
   */
  automation_id: z.string().optional(),
  /**
   * Automation display name, on a synthetic `automation` row and on its run
   * children so a run can be labelled by its automation. Visible to its owner
   * and organization members when shared organization-wide; otherwise null so
   * the UI can fall back to a generic label.
   */
  automation_title: z.string().nullable().optional(),
  /** Run count on a synthetic `automation` row; absent on real sessions. */
  run_count: z.number().int().nonnegative().optional(),
};

/**
 * A nested child row (a sub-agent of a session, or a worker of a mission). It
 * carries no further `sub_sessions` of its own: the backend flattens a whole
 * sub-agent subtree under its top-level root, so children are always one level
 * deep.
 */
const SessionAttributionChildSessionSchema = z.object(
  sessionAttributionRowBase
);

/**
 * A top-level attribution row plus any child rows nested beneath it.
 * `sub_sessions` is optional and omitted when a row has no nestable children.
 */
export const SessionAttributionSessionSchema = z.object({
  ...sessionAttributionRowBase,
  sub_sessions: z.array(SessionAttributionChildSessionSchema).optional(),
});

/** Provider whose grouping container is a Linear project or Jira epic. */
export const SessionAttributionProjectProviderSchema = z.enum([
  'linear',
  'jira',
]);

/**
 * Aggregate-only filters accepted by the intent treemap endpoint. The selected
 * intent is deliberately absent: every response includes all children so
 * drill-down stays client-side.
 */
export const SessionAttributionIntentsQuerySchema = AnalyticsQuerySchema.extend(
  {
    user_ids: z.string().optional(),
    work_roles: z.string().optional(),
  }
).strict();

export const SessionAttributionIntentsResponseSchema = z.object({
  data: z.object({
    intent_buckets: z.array(SessionAttributionIntentBucketSchema),
  }),
  meta: SessionAttributionAggregateMetaSchema.extend({
    scope: z.literal('admin'),
  }),
});

/**
 * Compact project reference used by Session rows. Projectless work items omit
 * the id and render as "No project" rather than disappearing from inventory.
 */
export const SessionAttributionInventoryProjectRefSchema = z.object({
  provider: SessionAttributionProjectProviderSchema,
  project_id: z.string().optional(),
  project_name: z.string(),
  url: z.string().url().optional(),
});

/** Compact work-item reference used by Session inventory rows. */
export const SessionAttributionInventoryTicketRefSchema = z.object({
  provider: SessionAttributionProjectProviderSchema,
  ticket_id: z.string(),
  ticket_key: z.string().optional(),
  title: z.string().optional(),
  url: z.string().url().optional(),
  related_urls: z.array(z.string().url()).optional(),
});

const SessionAttributionInventoryAggregateFieldsSchema = z.object({
  /**
   * Total FSC of distinct linked sessions, not an allocation to this item.
   * Shared sessions appear in each linked item's total; rows are not additive.
   */
  linked_session_fsc: z.number().optional(),
  session_count: z.number().int().nonnegative(),
  ticket_count: z.number().int().nonnegative(),
  contributor_count: z.number().int().nonnegative(),
  /**
   * Raw user ids are deliberately not exposed; `contributor_count` still
   * includes identities that cannot be decorated.
   */
  contributors: z.array(SessionAttributionOwnerSchema),
  /**
   * Exact FSC attributable to this row, or null when at least one contributing
   * session linked to several work items and section-level allocation is not
   * available. Null is never equivalent to zero.
   */
  factory_standard_credits: z.number().nonnegative().nullable(),
  latest_completed_at: z.string().optional(),
});

export const SessionAttributionInventoryProjectSchema =
  SessionAttributionInventoryAggregateFieldsSchema.extend({
    provider: SessionAttributionProjectProviderSchema,
    project_id: z.string().optional(),
    project_name: z.string(),
    url: z.string().url().optional(),
    related_urls: z.array(z.string().url()).optional(),
    status: SessionAttributionWorkItemStatusSchema.optional(),
    deadline: z.string().optional(),
  });

export const SessionAttributionInventoryTicketSchema =
  SessionAttributionInventoryAggregateFieldsSchema.extend({
    provider: SessionAttributionProjectProviderSchema,
    ticket_id: z.string(),
    ticket_key: z.string().optional(),
    title: z.string().optional(),
    url: z.string().url().optional(),
    related_urls: z.array(z.string().url()).optional(),
    project_id: z.string().optional(),
    project_name: z.string().optional(),
    status: SessionAttributionWorkItemStatusSchema.optional(),
    deadline: z.string().optional(),
  });

export const SessionAttributionInventorySessionSchema = z.object({
  session_id: z.string(),
  session_title: z.string(),
  /**
   * Sessions folded into the row, the root included, when the row comes from
   * the root-session export. Absent from the per-session inventory.
   */
  session_count: z.number().int().positive().optional(),
  /** Present when this session was launched by an automation. */
  automation_id: z.string().optional(),
  /** Viewer-safe automation name when available. */
  automation_title: z.string().nullable().optional(),
  /**
   * Wall-clock duration from the session's first message to its last, in whole
   * seconds. Null when no measurable message range is available.
   */
  duration_seconds: z.number().int().nonnegative().nullable().optional(),
  owner: SessionAttributionOwnerSchema.optional(),
  projects: z.array(SessionAttributionInventoryProjectRefSchema),
  tickets: z.array(SessionAttributionInventoryTicketRefSchema),
  safe_urls: z.array(z.string().url()).optional(),
  safe_url_titles: z.array(SessionAttributionSafeUrlTitleSchema).optional(),
  safe_url_statuses: z.array(SessionAttributionSafeUrlStatusSchema).optional(),
  safe_url_authors: z.array(SessionAttributionSafeUrlAuthorSchema).optional(),
  /**
   * Every intent represented by the top-level session and its sub-agents,
   * ordered by attributed FSC. The first item is also exposed as
   * `primary_intent` for backward compatibility.
   */
  primary_intents: z.array(SessionAttributionPrimaryIntentSchema).optional(),
  primary_intent: SessionAttributionPrimaryIntentSchema.optional(),
  completion_outcome: z.string().optional(),
  factory_standard_credits: z.number().nonnegative(),
  completed_at: z.string(),
});

export const SessionAttributionInventoryUserSchema = z.object({
  /** Stable Factory user id, when the source carries one; drilldowns scope by it. */
  user_id: z.string().optional(),
  owner: SessionAttributionOwnerSchema.optional(),
  session_count: z.number().int().nonnegative(),
  ticket_count: z.number().int().nonnegative(),
  project_count: z.number().int().nonnegative(),
  factory_standard_credits: z.number().nonnegative(),
  latest_completed_at: z.string().optional(),
});

export const SessionAttributionInventorySchema = z.object({
  projects: z.array(SessionAttributionInventoryProjectSchema),
  tickets: z.array(SessionAttributionInventoryTicketSchema),
  sessions: z.array(SessionAttributionInventorySessionSchema),
  users: z.array(SessionAttributionInventoryUserSchema),
});

// Usage chart schemas (Orb subscription usage for bar charts)
export const UsageChartDataPointSchema = z.object({
  date: z.string(),
  tokens: z.number(),
  dimensionValue: z.string().optional(),
});

export const UsageChartMetaSchema = z.object({
  orgId: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  groupBy: z.string().optional(),
  aggregationMessage: z.string().optional(),
});

export const UsageQuerySchema = AnalyticsQuerySchema.extend({
  limit: z
    .string()
    .optional()
    .default('1000')
    .describe('Maximum rows per page (1-10000)'),
  offset: z.string().optional().default('0').describe('Number of rows to skip'),
});

export const UsageDailySchema = z.object({
  date_pst: z.string(),
  user_email: z.string(),
  model_id: z.string(),
  factory_standard_credits: z.number(),
});

// Usage events chart schemas (MongoDB-backed usage analytics)
const DateParamSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format');

/**
 * Maps legacy Local Signals URLs to the unified Advanced Analytics dimension,
 * then validates every selectable usage source.
 */
export const AnalyticsUsageSourceSchema = z.preprocess(
  (value) =>
    value === UsageSource.LocalSignals ||
    value === UsageSource.LocalSignalsBackfill
      ? ADVANCED_ANALYTICS_USAGE_SOURCE
      : value,
  z.enum(ANALYTICS_USAGE_SOURCES)
);

/** Authentication methods selectable in usage-event credit reports. */
export const UsageEventsAuthTypeSchema = z.enum(['access_token', 'api_key']);

export const UsageEventsModelProviderSchema = z.nativeEnum(ModelProvider);

/**
 * Enterprise Consumption usage filters. Each lists the values to keep: values
 * within a filter OR together, filters AND together, and an absent filter
 * keeps everything.
 */
export const EnterpriseUsageFiltersSchema = z.object({
  userEmails: z.array(z.string()).optional(),
  modelIds: z.array(z.string()).optional(),
  authTypes: z.array(UsageEventsAuthTypeSchema).optional(),
  userTypes: z.array(PrincipalKindSchema).optional(),
  usageSources: z.array(AnalyticsUsageSourceSchema).optional(),
});

/**
 * One Enterprise Consumption filter as a search param: comma-separated values,
 * trimmed and deduplicated, with blanks dropped. A missing param holds none.
 */
export const EnterpriseFilterParamSchema = z
  .string()
  .nullish()
  .transform((param) => [
    ...new Set(
      (param ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
    ),
  ]);

const UsageEventsChartRequestShape = {
  startDate: DateParamSchema.describe('Start date in UTC (YYYY-MM-DD)'),
  endDate: DateParamSchema.describe('End date in UTC (YYYY-MM-DD)'),
  userEmail: z.string().optional(),
  modelId: z.string().optional(),
  authType: UsageEventsAuthTypeSchema.optional(),
  userType: PrincipalKindSchema.optional(),
  usageSource: AnalyticsUsageSourceSchema.optional(),
};

function isValidUsageEventsDateRange({
  startDate,
  endDate,
}: {
  startDate: string;
  endDate: string;
}): boolean {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  const days = Math.floor((end - start) / 86_400_000) + 1;
  return days > 0 && days <= 90;
}

const usageEventsDateRangeRefinement = {
  message: 'Date range must be 1-90 days and startDate must precede endDate',
};

export const UsageEventsChartOptionsRequestSchema = z
  .object({
    endDate: UsageEventsChartRequestShape.endDate,
    startDate: UsageEventsChartRequestShape.startDate,
  })
  .refine(isValidUsageEventsDateRange, usageEventsDateRangeRefinement);

export const UsageEventsChartRequestSchema = z
  .object({
    ...UsageEventsChartRequestShape,
    groupBy: z
      .enum(['userEmail', 'modelId', 'authType', 'userType', 'usageSource'])
      .optional(),
  })
  .refine(isValidUsageEventsDateRange, usageEventsDateRangeRefinement);

/**
 * Managed credit usage served by Backend. Adds the model-provider filter and
 * grouping, which Backend derives from the model registry; Prem serves
 * {@link UsageEventsChartRequestSchema} without them.
 */
export const ManagedUsageEventsChartRequestSchema = z
  .object({
    ...UsageEventsChartRequestShape,
    modelProvider: UsageEventsModelProviderSchema.optional(),
    groupBy: z
      .enum([
        'userEmail',
        'modelId',
        'modelProvider',
        'authType',
        'userType',
        'usageSource',
      ])
      .optional(),
  })
  .refine(isValidUsageEventsDateRange, usageEventsDateRangeRefinement);

export const SubOrganizationUsageRequestSchema = z
  .object({
    ...UsageEventsChartRequestShape,
    modelProvider: UsageEventsModelProviderSchema.optional(),
    groupBy: z
      .enum([
        'userEmail',
        'modelId',
        'modelProvider',
        'authType',
        'userType',
        'usageSource',
        'organization',
      ])
      .optional(),
    orgId: z.string().optional(),
  })
  .refine(isValidUsageEventsDateRange, usageEventsDateRangeRefinement);

export const UsageEventsChartOptionsResponseSchema = z.object({
  userEmails: z.array(z.string()),
  /**
   * The name to show for an entry in `userEmails` that people do not know by
   * its email: an agent profile's label, for the account the profile runs
   * as. The email stays the value a filter sends. An older backend sends no
   * names.
   */
  userNameByEmail: z.record(z.string(), z.string()).optional(),
  modelIds: z.array(z.string()),
  /**
   * Provider of each entry in `modelIds`, as the provider filter and grouping
   * resolve it. A plain string so a provider added later still parses. Only
   * sources that support the provider filter send it.
   */
  providerByModelId: z.record(z.string(), z.string()).optional(),
  authTypes: z.array(z.string()),
  usageSources: z.array(AnalyticsUsageSourceSchema),
});

export const AggregateUsageEventsChartOptionsResponseSchema =
  UsageEventsChartOptionsResponseSchema.pick({
    modelIds: true,
    providerByModelId: true,
    authTypes: true,
    usageSources: true,
  }).extend({
    usageSources: filterInvalidArrayEntries(AnalyticsUsageSourceSchema),
  });

/**
 * Query for the attributed-spend series. Mirrors the page's other scoping
 * filters so the coverage figure describes the same slice the tiles do: a
 * coverage number computed org-wide would contradict a role-scoped page.
 */
export const AttributedSpendQuerySchema = AnalyticsQuerySchema.extend({
  user_ids: z
    .string()
    .optional()
    .describe('Comma-separated Factory user ids to scope to'),
  work_roles: z
    .string()
    .optional()
    .describe('Comma-separated work roles to scope to'),
}).strict();

/**
 * One day of spend, carrying both the attributed slice and the total it came
 * from. Both sides travel together so a caller can never render the attributed
 * numerator without the coverage that makes it readable.
 */
export const AttributedSpendDailySchema = z.object({
  date: z.string(),
  totalSessions: z.number(),
  attributedSessions: z.number(),
  totalFsc: z.number(),
  attributedFsc: z.number(),
});

// ---------------------------------------------------------------------------
// Sessions export (preview), GET /api/v1/analytics/sessions
// ---------------------------------------------------------------------------
//
// The response schemas below are read schemas (docs/api-compatibility.md):
// enums the server may extend are plain strings or carry a `.catch` fallback,
// and numeric policy (positivity, integrality) is enforced by the producer,
// not here, so a newer server never fails an older reader's parse.

/** Aggregations the sessions export can serve instead of rows. */
const SessionsExportGroupBySchema = wireRole(z.enum(['user']), 'write');

/**
 * Filters for the sessions export. Every row is a root session
 * with its Task sub-agents folded in, so `session_ids` match root ids and
 * `issue_key` / `pull_request_url` match any link carried by the subtree.
 * There is no work-role filter: `work_role` is served on the row, and a
 * `work_roles=` query is stripped like any other unknown parameter.
 */
export const SessionsExportQuerySchema = AnalyticsQuerySchema.extend({
  /** Comma-separated Factory user ids; filters on the root's owner. */
  user_ids: z.string().optional(),
  /** Comma-separated root session ids. */
  session_ids: z.string().optional(),
  /** Returns the orchestrator row and every worker row of one mission. */
  mission_id: z.string().trim().min(1).max(200).optional(),
  /** Case-insensitive issue key, e.g. `AUT-2419`. */
  issue_key: z.string().trim().min(1).max(200).optional(),
  /** Pull request URL; canonicalised server-side before matching. */
  pull_request_url: z.string().trim().url().max(2048).optional(),
  /** `true` keeps only rows with at least one issue or PR; `false` the rest. */
  attributed: z.enum(['true', 'false']).optional(),
  /** Keeps rows with at least one issue from this tracker. */
  provider: SessionAttributionProjectProviderSchema.optional(),
  /** Keeps rows whose rolled-up primary intent is this value. */
  primary_intent: SessionAttributionPrimaryIntentSchema.optional(),
  /** Comma-separated expansions ({@link SessionsExportIncludeSchema}). */
  include: z.string().optional(),
  /**
   * `user` folds the matching roots into one row per owner
   * ({@link SessionsExportUserRowSchema}) instead of listing them. The other
   * filters still select the roots that are folded; of the expansions only
   * `include=owners` applies.
   */
  group_by: SessionsExportGroupBySchema.optional(),
  /** Page size (1-500). Validated in parseSessionsExportParams. */
  limit: z.string().optional().default(String(SESSIONS_EXPORT_DEFAULT_LIMIT)),
  cursor: z.string().optional(),
}).strip();

/**
 * One issue linked anywhere in the root's subtree. Two roll-up levels travel
 * together: `project_*` is the Linear project or the Jira project (the
 * administrative bucket every Jira issue has), and `epic_*` is the Jira
 * parent epic when one exists. Linear entries always carry null `epic_*`,
 * because a Linear project is the feature-level analog of a Jira epic.
 */
export const SessionsExportIssueSchema = z.object({
  /** `linear` or `jira` today; readers must tolerate new providers. */
  provider: z.string(),
  issue_id: z.string(),
  key: z.string().nullable(),
  url: z.string().nullable(),
  project_id: z.string().nullable(),
  project_name: z.string().nullable(),
  epic_id: z.string().nullable(),
  epic_key: z.string().nullable(),
  epic_name: z.string().nullable(),
  /** Provider-native status category at mart-build time. */
  status_category: z.string().nullable(),
  /** Synced issue title; null when the issue is not synced. `include=link_metadata` only. */
  title: z.string().nullable().optional(),
});

/** One pull request linked anywhere in the root's subtree. */
export const SessionsExportPullRequestSchema = z.object({
  /** Canonical URL: lower-cased host and path, no query or fragment. */
  url: z.string(),
  /** `github` or `gitlab` today; readers must tolerate new providers. */
  provider: z.string(),
  /** `owner/name` for GitHub, the full namespace path for GitLab; lower-cased. */
  repo: z.string(),
  number: z.number(),
  /** Synced PR title; null when the PR is not synced. `include=link_metadata` only. */
  title: z.string().nullable().optional(),
  /** Synced PR lifecycle status; null when the PR is not synced. `include=link_metadata` only. */
  status: SessionAttributionWorkItemStatusSchema.nullable().optional(),
  /** PR author login; null when the PR is not synced. `include=link_metadata` only. */
  author: SessionAttributionOwnerSchema.nullable().optional(),
});

/**
 * One root session. `session_id` is a real session id; `session_count` says
 * how many sessions (root included) are folded into the row. Mission
 * orchestrators and workers are separate rows sharing `mission_id`.
 *
 * The Local Signals fields (`primary_intent`, `issues`, `pull_requests`) are
 * null when an API key's organization lacks Advanced Analytics consent; an
 * empty array means signals found no link. Each expansion key is present only
 * when its `include=` value was requested, so a request without `include=`
 * yields none of them.
 */
export const SessionsExportRowSchema = wireRole(
  z.object({
    session_id: z.string(),
    owner_user_id: z.string().nullable(),
    work_role: z.string().nullable(),
    started_at: z.string(),
    completed_at: z.string(),
    /** Sessions folded into the row, the root included; always at least 1. */
    session_count: z.number(),
    mission_id: z.string().nullable(),
    /** A role this reader does not know reads as null. */
    mission_role: SessionAttributionMissionRoleSchema.nullable().catch(null),
    automation_id: z.string().nullable(),
    /** Lifetime FSC summed over the whole subtree, not windowed. */
    factory_standard_credits: z.number(),
    /** An intent this reader does not know reads as `unknown`. */
    primary_intent:
      SessionAttributionPrimaryIntentSchema.nullable().catch('unknown'),
    issues: z.array(SessionsExportIssueSchema).nullable(),
    pull_requests: z.array(SessionsExportPullRequestSchema).nullable(),
    /** Root session title; null when the session has none. `include=titles` only. */
    session_title: z.string().nullable().optional(),
    /** Resolved owner; null when the id cannot be resolved. `include=owners` only. */
    owner: SessionAttributionOwnerSchema.nullable().optional(),
    /** `completed_at - started_at` in whole seconds. `include=duration` only. */
    duration_seconds: z.number().int().nonnegative().nullable().optional(),
  }),
  'read'
);

const SessionsExportMetaSchema = AnalyticsMetaSchema.extend({
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  /** Matching rows across the whole window; present on the first page only. */
  total_count: z.number().nullable(),
});

export const SessionsExportResponseSchema = z.object({
  data: z.array(SessionsExportRowSchema),
  meta: SessionsExportMetaSchema,
});

/**
 * One owner's roots folded into a row (`group_by=user`). Roots with no
 * owner are not served. Counts are over the roots the request's filters
 * selected: `session_count` is the roots; `ticket_count`, `project_count`
 * and `pr_count` the distinct issues, containers (Linear project or Jira
 * epic) and pull requests linked anywhere in their subtrees. The link counts
 * are null when an API key's organization lacks Advanced Analytics consent.
 */
export const SessionsExportUserRowSchema = wireRole(
  z.object({
    user_id: z.string(),
    session_count: z.number(),
    ticket_count: z.number().nullable(),
    project_count: z.number().nullable(),
    pr_count: z.number().nullable(),
    /** The newest `completed_at` among the owner's roots. */
    latest_completed_at: z.string(),
    /** Lifetime subtree FSC summed over the owner's roots. */
    factory_standard_credits: z.number(),
    /** Resolved owner; null when the id cannot be resolved. `include=owners` only. */
    owner: SessionAttributionOwnerSchema.nullable().optional(),
  }),
  'read'
);

export const SessionsExportUsersResponseSchema = z.object({
  data: z.array(SessionsExportUserRowSchema),
  meta: SessionsExportMetaSchema,
});

// ---------------------------------------------------------------------------
// PR attribution export (preview), GET /api/v1/analytics/prs
// ---------------------------------------------------------------------------
//
// Read schemas again: `provider` and `state` are plain strings on the row so
// a provider or state the server adds later never fails an older reader.

/**
 * `draft` is an open PR the provider flags as a draft, so `open` means
 * open and not draft; `closed` means closed without merging. A PR is in
 * exactly one state, and entered it at one moment: `merged_at`,
 * `closed_at`, or `opened_at` for the two open states. The export
 * windows and orders every row on that moment (`state_at` on the row).
 */
export const PrsExportStateSchema = z.enum([
  'open',
  'draft',
  'merged',
  'closed',
]);

/**
 * Providers the export serves. Bitbucket PRs are synced but have no
 * canonical URL yet, so they stay out of the public contract until
 * `/prs` and `/session-attribution` can add them together.
 */
export const PrsExportProviderSchema = z.enum(['github', 'gitlab']);

/**
 * Aggregations the PR export can serve instead of rows: one bucket per UTC
 * day, or per UTC day and author. A bucket's day is the day its PRs entered
 * their state, the same moment the row mode windows on.
 */
export const PrsExportGroupBySchema = wireRole(
  z.enum(['day', 'day,author']),
  'write'
);

/**
 * Filters for the PR attribution export. One row per pull request the org
 * has synced, windowed on the moment it entered its current state (see
 * `state`) and narrowed by dimension columns only:
 * `user_ids` selects on the PR's author, and `work_roles` does too, resolved
 * at query time against the users mart rather than stored on the PR row, so
 * a role change applies without a rebuild. A PR's identity is its canonical
 * URL, but the export takes no identity or reverse lookup (a PR URL or a
 * session id): those need no window and belong to `/session-attribution`,
 * whose rows already carry `pull_requests[]`.
 */
export const PrsExportQuerySchema = AnalyticsQuerySchema.extend({
  /**
   * Comma-separated states the page lists; any combination. Each row is
   * windowed and ordered on the moment it entered its state (merged:
   * `merged_at`; closed: `closed_at`; open and draft: `opened_at`), so
   * the default lists the PRs that finished in the window, whichever way.
   * An unknown state is a 400. The cohort question (PRs opened in the
   * window, whatever happened to them since) has no spelling here.
   */
  state: z.string().default(PRS_EXPORT_DEFAULT_STATE),
  /**
   * Serves daily buckets instead of rows; every filter still selects the PRs
   * that are counted. An aggregate has no page and no row text, so `limit`,
   * `cursor` and `include` are a 400 with it, and an omitted `state`
   * means `merged` rather than the row default.
   */
  group_by: PrsExportGroupBySchema.optional(),
  provider: PrsExportProviderSchema.optional(),
  /** Comma-separated lower-cased `owner/name` (GitLab: namespace path). */
  repo: z.string().optional(),
  /** Comma-separated Factory user ids; filters on the author. */
  user_ids: z.string().optional(),
  /** Comma-separated onboarding work roles of the author, `unknown` included; joined from the users mart at query time. */
  work_roles: z.string().optional(),
  /** Comma-separated Factory user ids; keeps PRs with at least one linked root owned by one of them (`attribution.contributor_user_ids`). */
  contributor_user_ids: z.string().optional(),
  /** `true` keeps PRs at least one root session linked; `false` the rest. */
  attributed: z.enum(['true', 'false']).optional(),
  /** Bot-authored PRs (dependabot, renovate) are excluded unless `true`. */
  include_bots: z.enum(['true', 'false']).default('false'),
  /** Comma-separated expansions ({@link AttributionExportIncludeSchema}): `titles` adds the provider-reported `title` to every row. */
  include: z.string().optional(),
  /** Page size (1-500). Validated in parsePrsExportParams. */
  limit: z.string().optional().default(String(PRS_EXPORT_DEFAULT_LIMIT)),
  cursor: z.string().optional(),
}).strip();

/**
 * The PR's author as the provider reports it, bridged to a Factory member
 * through the org's linked SCM identities. `login` is null when the provider
 * gave no author; `user_id` is null while the identity is unlinked. `is_bot`
 * is the identity's bot flag (false when unknown) and drives the default
 * `include_bots=false` exclusion. Other attributes of the author (work role
 * and the like) live on the users export.
 */
export const PrsExportAuthorSchema = z.object({
  login: z.string().nullable(),
  user_id: z.string().nullable(),
  is_bot: z.boolean(),
});

/**
 * Factory attribution of one PR: the root sessions whose subtree linked it.
 * `factory_standard_credits` sums each linked root's lifetime subtree FSC,
 * so a root that touched several PRs counts fully under each; summing this
 * column over PRs is not a share of org consumption.
 */
export const PrsExportAttributionSchema = z.object({
  /** Optional additive count of the distinct contributor_user_ids. */
  contributor_count: z.number().int().nonnegative().optional(),
  /** Length of `root_session_ids`; 0 when unattributed. Floors at the cap when `session_ids_truncated`. */
  session_count: z.number(),
  /** Distinct owners of the linked roots, sorted. */
  contributor_user_ids: z.array(z.string()),
  factory_standard_credits: z.number(),
  first_session_at: z.string().nullable(),
  last_session_at: z.string().nullable(),
  /** Newest linked roots first, capped at PRS_EXPORT_ROOT_SESSION_IDS_CAP. */
  root_session_ids: z.array(z.string()),
  /** True when `root_session_ids` hit the cap, so more roots may exist than `session_count` reports. */
  session_ids_truncated: z.boolean(),
});

/**
 * The canonical pull request URL is the identifier across the Analytics API:
 * `url` here equals `pull_requests[].url` on the sessions export
 * byte for byte, so the two join on the string. `provider`, `host` and
 * `repo` describe the PR; they are not a second key, and the row carries no
 * provider number or id (the number is the last path segment of `url`).
 */
export const PrsExportRowSchema = z.object({
  /** Canonical URL: lower-cased host and path, no query or fragment. The row's identity. */
  url: z.string(),
  /** `github` or `gitlab` today; readers must tolerate new providers. */
  provider: z.string(),
  /** Null when the synced URL has a shape the parser does not know. */
  host: z.string().nullable(),
  /** `owner/name` for GitHub, the full namespace path for GitLab; lower-cased. */
  repo: z.string().nullable(),
  /** One of {@link PrsExportStateSchema} (`draft` is an open draft); readers must tolerate new states. */
  state: z.string(),
  /** When the PR entered `state`: `merged_at`, `closed_at` or `opened_at`. The window and the page order apply to it. */
  state_at: z.string(),
  /** Present only with `include=titles`; null when unsynced. */
  title: z.string().nullable().optional(),
  opened_at: z.string(),
  merged_at: z.string().nullable(),
  closed_at: z.string().nullable(),
  /** Null when the provider sync carried no line statistics. */
  additions: z.number().nullable(),
  deletions: z.number().nullable(),
  changed_files: z.number().nullable(),
  author: PrsExportAuthorSchema,
  attribution: PrsExportAttributionSchema,
  /** The provider's own last-updated time for the PR. */
  source_updated_at: z.string(),
});

const PrsExportMetaSchema = AnalyticsMetaSchema.extend({
  /** The normalised `state` set the window was applied to; each one of {@link PrsExportStateSchema}. */
  state: z.array(z.string()),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  /** Matching rows across the whole window; present on the first page only. */
  total_count: z.number().nullable(),
});

export const PrsExportResponseSchema = z.object({
  data: z.array(PrsExportRowSchema),
  meta: PrsExportMetaSchema,
});

export const AggregatePrsExportAttributionSchema =
  PrsExportAttributionSchema.omit({
    contributor_user_ids: true,
    root_session_ids: true,
  }).extend({
    contributor_count: z.number().int().nonnegative(),
  });

export const AggregatePrsExportRowSchema = PrsExportRowSchema.omit({
  author: true,
}).extend({ attribution: AggregatePrsExportAttributionSchema });

export const AggregatePrsExportResponseSchema = PrsExportResponseSchema.extend({
  data: z.array(AggregatePrsExportRowSchema),
});

/**
 * One UTC day of pull requests (`group_by=day`). Days with no matching PR
 * are absent.
 */
export const PrsDailyRowSchema = z.object({
  date: z.string(),
  pr_count: z.number(),
  /** PRs of the day with at least one linked root session; the `attributed=true` predicate. */
  attributed_pr_count: z.number(),
  /**
   * Line-count sums over the day's PRs, or null when none of them carry
   * line stats: a provider can decline to report a diff, and a bare sum
   * would serve "no data" as a confident 0. `prs_with_line_stats` tells a
   * real zero-line day apart from an uncovered or partly covered one.
   */
  total_additions: z.number().nullable(),
  total_deletions: z.number().nullable(),
  total_changed_files: z.number().nullable(),
  prs_with_line_stats: z.number(),
});

/** One author's UTC day of pull requests (`group_by=day,author`). */
export const PrsDailyAuthorRowSchema = PrsDailyRowSchema.extend({
  author: PrsExportAuthorSchema,
  /** The linked member's onboarding work role as of now; null when unlinked or undeclared. */
  work_role: z.string().nullable(),
});

const PrsDailyMetaSchema = AnalyticsMetaSchema.extend({
  /** The normalised `state` set that was counted; each one of {@link PrsExportStateSchema}. */
  state: z.array(z.string()),
  /** One of {@link PrsExportGroupBySchema}. */
  group_by: z.string(),
});

export const PrsDailyResponseSchema = z.object({
  data: z.array(PrsDailyRowSchema),
  meta: PrsDailyMetaSchema,
});

export const PrsDailyAuthorResponseSchema = z.object({
  data: z.array(PrsDailyAuthorRowSchema),
  meta: PrsDailyMetaSchema,
});

/**
 * One billed user's spend from one triggering user over the window. A service
 * account's delegated sessions split by the person who started each one. Spend
 * nobody triggered on the billed user's behalf has a null
 * `triggered_by_user_id`, so each `user_id`'s rows add up to its billed total.
 */
const UserTriggerCostRowSchema = z.object({
  /**
   * The billed user or service account (`sa_` prefix). Null for billing rows
   * with no user id; those group by `user_email` and are kept so the rows
   * still add up to the org's total.
   */
  user_id: z.string().nullable(),
  user_email: z.string().nullable(),
  triggered_by_user_id: z.string().nullable(),
  /** Null when the triggering user has no email in the session's org. */
  triggered_by_email: z.string().nullable(),
  /**
   * Factory Standard Credits billed in the window. Omitted when the
   * organization hides billable usage from API keys.
   */
  fsc: z.number().optional(),
  sessions: z.number(),
});

export const UserTriggerCostResponseSchema = z.object({
  data: z.array(UserTriggerCostRowSchema),
  meta: AnalyticsMetaSchema,
});

// ---------------------------------------------------------------------------
// Project attribution export (preview), GET /api/v1/analytics/projects
// ---------------------------------------------------------------------------
//
// Read schemas again: `provider`, `kind` and `state` are plain strings on the
// row so a value the server adds later never fails an older reader.

/**
 * Which project timestamp the date window and the page order apply to.
 * `active` (default) keeps containers whose linked sessions ran in the
 * window and orders on `created_at`; `completed` windows on `completed_at`
 * and keeps completed projects only; `created` windows on `created_at`.
 */
export const ProjectsExportDateBasisSchema = z.enum([
  'active',
  'completed',
  'created',
]);

/**
 * Normalised across Linear project statuses and Jira epic status categories.
 * Validates the caller's `state` list; the row's `state` is an open string.
 */
export const ProjectsExportStateSchema = wireRole(
  SessionAttributionWorkItemStatusStateSchema.extract([
    'open',
    'in_progress',
    'paused',
    'completed',
    'canceled',
  ]),
  'write'
);

/**
 * Filters for the project attribution export. One row per container (Linear
 * project, Jira epic) the org has synced, windowed by date and narrowed by
 * dimension columns. A container's identity is its URL: `project` looks
 * containers up by it (a ticket row's `project.url` resolves to its name
 * here) and then the date window does not apply. Reverse lookups by session
 * belong to `/session-attribution`, whose rows carry `issues[]` per root.
 */
export const ProjectsExportQuerySchema = AnalyticsQuerySchema.extend({
  /** `active` (default) selects containers worked on in the window; `completed` and `created` window on the matching timestamp. */
  date_basis: ProjectsExportDateBasisSchema.default('active'),
  /** Comma-separated states. A 400 with `date_basis=completed`, which already selects completed projects. */
  state: z.string().optional(),
  /** A container is a Linear project or a Jira epic. */
  provider: SessionAttributionProjectProviderSchema.optional(),
  /**
   * Comma-separated container URLs (at most `PROJECTS_EXPORT_MAX_URLS`).
   * A lookup: keeps those containers whatever the date window, which then
   * applies to nothing; the other filters still narrow.
   */
  project: z.string().trim().min(1).optional(),
  /**
   * Comma-separated Factory user ids; keeps containers with at least one
   * linked root owned by one of them (`attribution.contributor_user_ids`).
   * A container has no assignee, so there is no `user_ids` here: that name
   * selects on a dimension of the row itself on `/prs` and `/tickets`.
   */
  contributor_user_ids: z.string().optional(),
  /** `true` keeps containers at least one root session linked; `false` the rest. */
  attributed: z.enum(['true', 'false']).optional(),
  /** Comma-separated expansions ({@link AttributionExportIncludeSchema}): `titles` adds the provider-reported `title` to every row. */
  include: z.string().optional(),
  /** Page size (1-500). Validated in parseProjectsExportParams. */
  limit: z.string().optional().default(String(PROJECTS_EXPORT_DEFAULT_LIMIT)),
  cursor: z.string().optional(),
}).strip();

/**
 * Factory attribution of one work item or container: the root sessions whose
 * subtree linked it. `factory_standard_credits` sums each linked root's
 * lifetime subtree FSC, so a root that touched several items counts fully
 * under each; summing this column over rows is not a share of org
 * consumption.
 */
export const WorkItemAttributionSchema = wireRole(
  z.object({
    /** Optional additive count of the distinct contributor_user_ids. */
    contributor_count: z.number().int().nonnegative().optional(),
    /** Length of `root_session_ids`; 0 when unattributed. Floors at the cap when `session_ids_truncated`. */
    session_count: z.number(),
    /** Distinct owners of the linked roots, sorted. */
    contributor_user_ids: z.array(z.string()),
    factory_standard_credits: z.number(),
    /** Newest linked roots first, capped. */
    root_session_ids: z.array(z.string()),
    /** True when `root_session_ids` hit the cap, so more roots may exist than `session_count` reports. */
    session_ids_truncated: z.boolean(),
  }),
  'read'
);

/**
 * A container's roots are the DISTINCT union over every root that linked
 * the container itself or any work item under it, so a root touching two
 * tickets of the same project counts once here; a container's FSC is never
 * the sum of its tickets' FSC.
 */
export const ProjectsExportAttributionSchema = WorkItemAttributionSchema.extend(
  {
    /** Work items under the container with at least one linked root. */
    linked_ticket_count: z.number(),
  }
);

/**
 * A row is addressed by `id` (stable) or `url` (human); `provider` and
 * `kind` describe what it is.
 */
export const ProjectsExportRowSchema = z.object({
  /**
   * UUIDv5 of `${provider}:${site_id ?? ''}:${external_id}` under the
   * namespace `8a6d23b3-391b-4048-b001-65e10778367c`. Identifies the
   * external entity, not the org's row: stable across key and URL changes
   * and identical across orgs connected to the same site.
   */
  id: z.string().uuid(),
  /** Linear project URL or Jira epic URL (the Jira key is its last path segment). */
  url: z.string(),
  /** `linear` or `jira` today; readers must tolerate new providers. */
  provider: z.string(),
  /** The provider's own id: Linear project UUID or Jira epic issue id. */
  external_id: z.string(),
  /**
   * What level of the hierarchy the row is. `project` for every row today
   * (a Linear project or a Jira epic); `initiative` and `theme` are reserved
   * for the levels above it, which land as additive rows. Readers must
   * tolerate new kinds.
   */
  kind: z.string(),
  /** One of {@link ProjectsExportStateSchema}; readers must tolerate new states. */
  state: z.string(),
  /** Present only with `include=titles`; null when unsynced. */
  title: z.string().nullable().optional(),
  created_at: z.string(),
  completed_at: z.string().nullable(),
  attribution: ProjectsExportAttributionSchema,
});

const ProjectsExportMetaSchema = AnalyticsMetaSchema.extend({
  /** One of {@link ProjectsExportDateBasisSchema}, as applied to the window and order. */
  date_basis: z.string(),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  /** Matching rows across the whole window; present on the first page only. */
  total_count: z.number().nullable(),
});

export const ProjectsExportResponseSchema = z.object({
  data: z.array(ProjectsExportRowSchema),
  meta: ProjectsExportMetaSchema,
});

export const AggregateWorkItemAttributionSchema =
  WorkItemAttributionSchema.omit({
    contributor_user_ids: true,
    root_session_ids: true,
  }).extend({ contributor_count: z.number().int().nonnegative() });

export const AggregateProjectsExportRowSchema = ProjectsExportRowSchema.extend({
  attribution: AggregateWorkItemAttributionSchema.extend({
    linked_ticket_count:
      ProjectsExportAttributionSchema.shape.linked_ticket_count,
  }),
});

export const AggregateProjectsExportResponseSchema =
  ProjectsExportResponseSchema.extend({
    data: z.array(AggregateProjectsExportRowSchema),
  });

// ---------------------------------------------------------------------------
// Ticket attribution export (preview), GET /api/v1/analytics/tickets
// ---------------------------------------------------------------------------
//
// Read schemas again: `provider`, `kind` and `state` are plain strings on the
// row so a value the server adds later never fails an older reader.

/**
 * Which ticket timestamp the date window and the page order apply to.
 * `active` (default) keeps work items whose linked sessions ran in the
 * window and orders on `created_at`; `completed` windows on `completed_at`
 * and keeps completed tickets only; `created` windows on `created_at`.
 */
export const TicketsExportDateBasisSchema = z.enum([
  'active',
  'completed',
  'created',
]);

/**
 * Normalised across Linear and Jira status categories; a work item is never
 * `paused`. Validates the caller's `state` list; the row's `state` is an
 * open string.
 */
export const TicketsExportStateSchema = wireRole(
  z.enum(['open', 'in_progress', 'completed', 'canceled']),
  'write'
);

/** A work item is a Linear issue or a Jira issue that is not an epic. */
export const TicketsExportProviderSchema = z.enum(['linear', 'jira']);

/**
 * Filters for the ticket attribution export. One row per work item (Linear
 * issue, Jira issue below the epic) the org has synced, windowed by date and
 * narrowed by dimension columns only. `project` and `parent` narrow the
 * page to one container's or one work item's children, the one
 * cross-entity shape a list takes; the export has no lookup by key, URL or
 * session id, which belong to `/session-attribution`.
 */
export const TicketsExportQuerySchema = AnalyticsQuerySchema.extend({
  /** `active` (default) selects work items worked on in the window; `completed` and `created` window on the matching timestamp. */
  date_basis: TicketsExportDateBasisSchema.default('active'),
  /** Comma-separated states. A 400 with `date_basis=completed`, which already selects completed tickets. */
  state: z.string().optional(),
  provider: TicketsExportProviderSchema.optional(),
  /** Comma-separated container URLs (Linear project, Jira epic), or `none` alone for work items in no container. */
  project: z.string().trim().min(1).optional(),
  /** One work-item or container URL; keeps its direct children. */
  parent: z.string().trim().url().max(2048).optional(),
  /** Comma-separated Factory user ids; filters on the assignee. */
  user_ids: z.string().optional(),
  /** Comma-separated onboarding work roles of the assignee, `unknown` included. */
  work_roles: z.string().optional(),
  /** Comma-separated Factory user ids; keeps work items with at least one linked root owned by one of them (`attribution.contributor_user_ids`). */
  contributor_user_ids: z.string().optional(),
  /** `true` keeps work items at least one root session linked; `false` the rest. */
  attributed: z.enum(['true', 'false']).optional(),
  /** Comma-separated expansions ({@link AttributionExportIncludeSchema}): `titles` adds the provider-reported `title` to every row. */
  include: z.string().optional(),
  /** Page size (1-500). Validated in parseTicketsExportParams. */
  limit: z.string().optional().default(String(TICKETS_EXPORT_DEFAULT_LIMIT)),
  cursor: z.string().optional(),
}).strip();

/**
 * A row is addressed by `id` (stable) or `url` (human); `url` equals
 * `issues[].url` on the sessions export. `provider` and `kind`
 * describe what the row is.
 */
export const TicketsExportRowSchema = z.object({
  /**
   * UUIDv5 of `${provider}:${site_id ?? ''}:${external_id}` under the
   * namespace `8a6d23b3-391b-4048-b001-65e10778367c`, the same recipe as
   * `/projects`. Identifies the external work item, not the org's row:
   * stable across key and URL changes and identical across orgs connected
   * to the same site.
   */
  id: z.string().uuid(),
  /** Linear issue URL or Jira browse URL, as the provider reports it. */
  url: z.string(),
  /** Provider issue key (`ENG-123`); the value `issue_key` takes on `/session-attribution`. */
  key: z.string(),
  /** `linear` or `jira` today; readers must tolerate new providers. */
  provider: z.string(),
  /** The provider's own id: Linear issue UUID or Jira issue id. */
  external_id: z.string(),
  /**
   * `sub_issue` when the parent is a synced work item, else `issue`.
   * Readers must tolerate new kinds.
   */
  kind: z.string(),
  /** The synced parent, whatever its level (a Jira story's parent is its epic); null when none or unsynced. */
  parent: z.object({ url: z.string() }).nullable(),
  /** The container (Linear project, Jira epic) the work item rolls up to; its URL matches a `/projects` row, which carries the name. Null when none or unsynced. */
  project: z.object({ url: z.string() }).nullable(),
  /** One of {@link TicketsExportStateSchema}; readers must tolerate new states. */
  state: z.string(),
  /** Present only with `include=titles`; null when unsynced. */
  title: z.string().nullable().optional(),
  /** Linear estimate or Jira story points; null when unset. */
  story_points: z.number().nullable(),
  /** The assignee as a Factory member; null when unassigned or unlinked. */
  assignee: z.object({ user_id: z.string() }).nullable(),
  created_at: z.string(),
  completed_at: z.string().nullable(),
  /** Direct attribution: the roots whose subtree linked this work item. */
  attribution: WorkItemAttributionSchema,
});

const TicketsExportMetaSchema = AnalyticsMetaSchema.extend({
  /** One of {@link TicketsExportDateBasisSchema}, as applied to the window and order. */
  date_basis: z.string(),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  /** Matching rows across the whole window; present on the first page only. */
  total_count: z.number().nullable(),
});

export const TicketsExportResponseSchema = z.object({
  data: z.array(TicketsExportRowSchema),
  meta: TicketsExportMetaSchema,
});

export const AggregateTicketsExportRowSchema = TicketsExportRowSchema.omit({
  assignee: true,
}).extend({ attribution: AggregateWorkItemAttributionSchema });

export const AggregateTicketsExportResponseSchema =
  TicketsExportResponseSchema.extend({
    data: z.array(AggregateTicketsExportRowSchema),
  });

/**
 * Expansions a caller may request with `include=`: `titles` the root's
 * session title, `owners` the resolved owner identity, `link_metadata` synced
 * PR/issue details, and `duration` the wall-clock span of the root.
 */
export const SessionsExportIncludeSchema = wireRole(
  z.enum(['titles', 'owners', 'link_metadata', 'duration']),
  'write'
);

/** Expansions `/prs`, `/tickets` and `/projects` accept with `include=`: `titles` adds each row's provider-reported `title`. */
export const AttributionExportIncludeSchema = wireRole(
  z.enum(['titles']),
  'write'
);

export const TokenUsageQuerySchema = z
  .object({
    measure: z.literal('tokens').default('tokens'),
    view: z.enum(['daily', 'breakdown']).default('daily'),
    scope: z.literal('organization').default('organization'),
    start_date: DateStringSchema,
    end_date: DateStringSchema,
    group_by: z
      .enum([
        'model',
        'reasoning_effort',
        'usage_source',
        'auth_type',
        'principal_kind',
        'principal',
      ])
      .optional(),
    model_id: z.string().min(1).max(512).optional(),
    model_tier: z.string().min(1).max(512).optional(),
    reasoning_effort: z.string().min(1).max(512).optional(),
    usage_source: z.string().min(1).max(512).optional(),
    auth_type: z.string().min(1).max(512).optional(),
    principal_id: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(200),
    cursor: z.string().min(1).max(16384).optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.view === 'breakdown') !== (value.group_by !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'group_by is required only for breakdown',
      });
    }
  });

const TokenUsageCounterCoverageReadSchema = z.object({
  eligible_record_count: z.string(),
  unavailable_record_count: z.string(),
});
const TokenUsageCounterQualityReadSchema = z.object({
  numeric_record_count: z.string(),
  unavailable_record_count: z.string(),
  semantic_eligibility_counts: z.record(z.string()),
  parse_state_counts: z.record(z.string()),
  reporting_quality_counts: z.record(z.string()),
});
const TokenUsageQualityReadSchema = z.object({
  input_tokens: TokenUsageCounterQualityReadSchema,
  output_tokens: TokenUsageCounterQualityReadSchema,
  total_tokens: TokenUsageCounterQualityReadSchema,
  cache_read_tokens: TokenUsageCounterQualityReadSchema.optional(),
  cache_write_tokens: TokenUsageCounterQualityReadSchema.optional(),
});
export const TokenUsageMetricSetSchema = z.object({
  raw_input_tokens: z.string().nullable(),
  raw_output_tokens: z.string().nullable(),
  raw_cache_read_tokens: z.string().nullable(),
  raw_cache_write_tokens: z.string().nullable(),
  raw_total_tokens: z.string().nullable(),
  recorded_preview: z.object({
    recorded_input_tokens: z.string().nullable(),
    recorded_output_tokens: z.string().nullable(),
    recorded_cache_read_tokens: z.string().nullable(),
    recorded_cache_write_tokens: z.string().nullable(),
    recorded_total_tokens: z.string().nullable(),
    quality: TokenUsageQualityReadSchema,
  }),
});
export const TokenUsageResponseSchema = z.object({
  data: z.array(
    TokenUsageMetricSetSchema.extend({
      date: z.string().optional(),
      dimensions: z.record(z.string().nullable()),
    })
  ),
  summary: TokenUsageMetricSetSchema,
  coverage: z.object({
    record_count: z.string(),
    counters: z.object({
      input_tokens: TokenUsageCounterCoverageReadSchema,
      output_tokens: TokenUsageCounterCoverageReadSchema,
      total_tokens: TokenUsageCounterCoverageReadSchema,
      cache_read_tokens: TokenUsageCounterCoverageReadSchema.optional(),
      cache_write_tokens: TokenUsageCounterCoverageReadSchema.optional(),
    }),
  }),
  meta: z.object({
    measure: z.string(),
    mode: z.string(),
    metric_basis: z.string(),
    canonical_metric_basis: z.string(),
    recorded_total_definition: z.string(),
    population: z.string(),
    clock: z.string(),
    start_date: z.string(),
    end_date: z.string(),
    end_exclusive: z.string(),
    scope: z.string(),
    org_id: z.string(),
    cache_visible: z.boolean(),
    canonical_status: z.string(),
    recorded_preview_status: z.string(),
    last_observed_publication: z.string().nullable(),
    limitations: z.array(z.string()),
  }),
  pagination: z.object({
    limit: z.number(),
    next_cursor: z.string().nullable(),
  }),
});

export const AnalyticsMetricsV2QuerySchema = z.object({
  metrics_version: z.literal('2'),
  measure: z.enum(['tokens', 'customer_usd', 'tokens_and_customer_usd']),
});

export const AnalyticsTokenCapabilitiesResponseSchema = z.object({
  metrics_version: z.string(),
  measure: z.string(),
  scope: z.string(),
  presentation_enabled: z.boolean().optional().catch(undefined),
  queries: z.array(
    z.object({
      query_key: z.string(),
      supports_tokens: z.boolean().optional().catch(undefined),
      presentation_enabled: z.boolean().optional().catch(undefined),
      supported_filter_keys: z.array(z.string()).optional(),
    })
  ),
  meta: z.object({
    org_id: z.string(),
    payer_org_id: z.string(),
    presentation_cohort: z.string(),
    other_user_usage_restricted: z.boolean().optional(),
  }),
});

export const AnalyticsTokenCapabilitiesResponseWriteSchema = wireRole(
  z.object({
    metrics_version: z.literal('2'),
    measure: z.literal('tokens'),
    scope: z.enum(['company', 'personal', 'enterprise']),
    presentation_enabled: z.boolean(),
    queries: z.array(
      z.object({
        query_key: z.string(),
        supports_tokens: z.boolean(),
        presentation_enabled: z.boolean(),
        supported_filter_keys: z.array(z.string()).optional(),
      })
    ),
    meta: z.object({
      org_id: z.string(),
      payer_org_id: z.string(),
      presentation_cohort: z.enum(['legacy', 'tokens']),
      other_user_usage_restricted: z.boolean().optional(),
    }),
  }),
  'write'
);

const UsageMetricIntegerSchema = z.string().regex(/^(0|[1-9][0-9]*)$/);
const UsageMetricAvailabilitySchema = z.enum([
  'empty',
  'unavailable',
  'partial',
  'available',
  'not_applicable',
]);
const UsageSourceCompletenessSchema = z.enum([
  'complete',
  'partial',
  'unknown',
]);

const CanonicalCounterCoverageWriteSchema =
  TokenUsageCounterCoverageReadSchema.extend({
    eligible_record_count: UsageMetricIntegerSchema,
    unavailable_record_count: UsageMetricIntegerSchema,
  });

const CanonicalCounterQualityWriteSchema =
  TokenUsageCounterQualityReadSchema.extend({
    numeric_record_count: UsageMetricIntegerSchema,
    unavailable_record_count: UsageMetricIntegerSchema,
    semantic_eligibility_counts: z.record(UsageMetricIntegerSchema),
    parse_state_counts: z.record(UsageMetricIntegerSchema),
    reporting_quality_counts: z.record(UsageMetricIntegerSchema),
  });

const CanonicalTokenQualityWriteSchema = TokenUsageQualityReadSchema.extend({
  input_tokens: CanonicalCounterQualityWriteSchema,
  output_tokens: CanonicalCounterQualityWriteSchema,
  total_tokens: CanonicalCounterQualityWriteSchema,
  cache_read_tokens: CanonicalCounterQualityWriteSchema.optional(),
  cache_write_tokens: CanonicalCounterQualityWriteSchema.optional(),
});

const CanonicalTokenCoverageWriteShape = {
  resource_observation_count: UsageMetricIntegerSchema,
  input: CanonicalCounterCoverageWriteSchema,
  output: CanonicalCounterCoverageWriteSchema,
  total: CanonicalCounterCoverageWriteSchema,
  cache_read: CanonicalCounterCoverageWriteSchema.optional(),
  cache_write: CanonicalCounterCoverageWriteSchema.optional(),
};

const CanonicalTokenMetricsWriteShape = {
  input: UsageMetricIntegerSchema.nullable(),
  output: UsageMetricIntegerSchema.nullable(),
  total: UsageMetricIntegerSchema.nullable(),
  cache_read: UsageMetricIntegerSchema.nullable().optional(),
  cache_write: UsageMetricIntegerSchema.nullable().optional(),
  quality: TokenUsageQualityReadSchema.optional(),
};

export const CanonicalTokenMetricsWriteSchema = wireRole(
  z
    .object({
      ...CanonicalTokenMetricsWriteShape,
      quality: CanonicalTokenQualityWriteSchema.optional(),
      state: UsageMetricAvailabilitySchema,
      coverage: z.object({
        ...CanonicalTokenCoverageWriteShape,
        source_completeness: UsageSourceCompletenessSchema,
      }),
    })

    .superRefine((metrics, context) => {
      const observed = UsageMetricIntegerSchema.safeParse(
        metrics.coverage.resource_observation_count
      );
      if (!observed.success) return;
      const count = BigInt(observed.data);
      const counters: Array<
        'input' | 'output' | 'total' | 'cache_read' | 'cache_write'
      > = ['input', 'output', 'total', 'cache_read', 'cache_write'];
      for (const counter of counters) {
        const value = metrics[counter];
        const coverage = metrics.coverage[counter];
        if ((value === undefined) !== (coverage === undefined)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [counter],
            message: 'Counter and coverage visibility must agree.',
          });
        }
        if (!coverage) continue;
        const parsedEligible = UsageMetricIntegerSchema.safeParse(
          coverage.eligible_record_count
        );
        const parsedUnavailable = UsageMetricIntegerSchema.safeParse(
          coverage.unavailable_record_count
        );
        if (!parsedEligible.success || !parsedUnavailable.success) continue;
        const eligible = BigInt(parsedEligible.data);
        if (eligible + BigInt(parsedUnavailable.data) !== count) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['coverage', counter],
            message: 'Counter coverage must partition the observed population.',
          });
        }
        if ((eligible === BigInt(0)) !== (value === null)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [counter],
            message:
              'Counter availability must agree with eligible observations.',
          });
        }
        if (metrics.state === 'unavailable' && value !== null) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [counter],
            message: 'Unavailable counters must be null.',
          });
        }
      }
      if (metrics.state === 'empty' && count !== BigInt(0)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['state'],
          message: 'An empty scope cannot contain observations.',
        });
      }
      if (metrics.quality) {
        if (
          metrics.cache_read === undefined &&
          metrics.quality.cache_read_tokens !== undefined
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['quality', 'cache_read_tokens'],
            message: 'Hidden cache quality must be absent.',
          });
        }
        if (
          metrics.cache_write === undefined &&
          metrics.quality.cache_write_tokens !== undefined
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['quality', 'cache_write_tokens'],
            message: 'Hidden cache quality must be absent.',
          });
        }
      }
    }),
  'write'
);

/** Unknown future states must never become an available count or zero. */
export const CanonicalTokenMetricsSchema = z
  .object({
    input: z.string().nullable(),
    output: z.string().nullable(),
    total: z.string().nullable(),
    cache_read: z.string().nullable().optional(),
    cache_write: z.string().nullable().optional(),
    quality: TokenUsageQualityReadSchema.optional(),
    state: UsageMetricAvailabilitySchema.catch('unavailable'),
    coverage: z.object({
      resource_observation_count: z.string(),
      input: TokenUsageCounterCoverageReadSchema,
      output: TokenUsageCounterCoverageReadSchema,
      total: TokenUsageCounterCoverageReadSchema,
      cache_read: TokenUsageCounterCoverageReadSchema.optional(),
      cache_write: TokenUsageCounterCoverageReadSchema.optional(),
      source_completeness: UsageSourceCompletenessSchema.catch('unknown'),
    }),
  })
  .transform((metrics) => {
    if (metrics.state !== 'unavailable') return metrics;
    return {
      ...metrics,
      input: null,
      output: null,
      total: null,
      ...(metrics.cache_read === undefined ? {} : { cache_read: null }),
      ...(metrics.cache_write === undefined ? {} : { cache_write: null }),
    };
  });

const AnalyticsTokenMetricsMetaSchema = z.object({
  other_user_usage_restricted: z.boolean().optional(),
  metrics_version: z.string(),
  requested_measure: z.string(),
  org_id: z.string(),
  start_date: z.string(),
  end_date: z.string(),
  clock: z.string(),
  population: z.string(),
  as_of: z.string().nullable(),
  derived_metric_basis: z.record(z.string()).optional(),
  native_count_basis: z
    .object({
      sessions: z.string().optional(),
      messages: z.string().optional(),
      merged_prs: z.string().optional(),
      completed_tickets: z.string().optional(),
    })
    .optional(),
});

// Preserve native count fields without tying them to eligible token counters.
const AnalyticsTokenNativeCountShape = {
  sessions: z.number().nullable().optional(),
  messages: z.number().nullable().optional(),
  merged_prs: z.number().nullable().optional(),
  completed_tickets: z.number().nullable().optional(),
};
export const AnalyticsTokenNativeCountsSchema = wireRole(
  z.object(AnalyticsTokenNativeCountShape),
  'read'
);
const NativeCountWriteSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .nullable()
  .optional();
const AnalyticsTokenNativeCountWriteShape = {
  sessions: NativeCountWriteSchema,
  messages: NativeCountWriteSchema,
  merged_prs: NativeCountWriteSchema,
  completed_tickets: NativeCountWriteSchema,
};

const TokenBreakdownCountWriteSchema = NativeCountWriteSchema.unwrap();
const TokenBreakdownStatisticsSchema = z
  .record(z.string().nullable())
  .optional();
const TokenBreakdownStatisticsWriteSchema = z
  .record(
    z
      .string()
      .regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/)
      .nullable()
  )
  .optional();
const TokenBreakdownRelatedSchema = z.object({
  relation: z.string(),
  id: z.string().nullable(),
  dimensions: z.record(z.string().nullable()),
  native_counts: z.record(z.number().nullable()).optional(),
  usage_metrics: z.object({ tokens: CanonicalTokenMetricsSchema }).optional(),
});
const TokenBreakdownRelatedWriteSchema = TokenBreakdownRelatedSchema.extend({
  native_counts: z.record(TokenBreakdownCountWriteSchema).optional(),
  usage_metrics: z
    .object({ tokens: CanonicalTokenMetricsWriteSchema })
    .optional(),
});

export const AnalyticsTokenMetricsResponseSchema = z.object({
  data: z.array(
    z.object({
      ...AnalyticsTokenNativeCountShape,
      date: z.string().nullable().optional(),
      dimensions: z.record(z.string().nullable()),
      native_counts: z.record(z.number().nullable()).optional(),
      statistics: TokenBreakdownStatisticsSchema,
      related: z.array(TokenBreakdownRelatedSchema).optional(),
      usage_metrics: z.object({ tokens: CanonicalTokenMetricsSchema }),
    })
  ),
  summary: z.object({
    ...AnalyticsTokenNativeCountShape,
    native_counts: z.record(z.number().nullable()).optional(),
    statistics: TokenBreakdownStatisticsSchema,
    usage_metrics: z.object({ tokens: CanonicalTokenMetricsSchema }),
  }),
  meta: AnalyticsTokenMetricsMetaSchema,
});

export const AnalyticsTokenMetricsResponseWriteSchema = wireRole(
  AnalyticsTokenMetricsResponseSchema.extend({
    data: z.array(
      AnalyticsTokenMetricsResponseSchema.shape.data.element.extend({
        ...AnalyticsTokenNativeCountWriteShape,
        native_counts: z.record(TokenBreakdownCountWriteSchema).optional(),
        statistics: TokenBreakdownStatisticsWriteSchema,
        related: z.array(TokenBreakdownRelatedWriteSchema).optional(),
        usage_metrics: z.object({ tokens: CanonicalTokenMetricsWriteSchema }),
      })
    ),
    summary: AnalyticsTokenMetricsResponseSchema.shape.summary.extend({
      ...AnalyticsTokenNativeCountWriteShape,
      native_counts: z.record(TokenBreakdownCountWriteSchema).optional(),
      statistics: TokenBreakdownStatisticsWriteSchema,
      usage_metrics: z.object({ tokens: CanonicalTokenMetricsWriteSchema }),
    }),
    meta: AnalyticsTokenMetricsMetaSchema.extend({
      metrics_version: z.literal('2'),
      requested_measure: z.literal('tokens'),
    }),
  }),
  'write'
);
