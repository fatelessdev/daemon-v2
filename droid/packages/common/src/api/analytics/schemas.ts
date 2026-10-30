import { z } from 'zod';

import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import {
  ADVANCED_ANALYTICS_USAGE_SOURCE,
  ANALYTICS_USAGE_SOURCES,
  BUG_ATTRIBUTION_METHODS,
  PROJECTS_EXPORT_DEFAULT_LIMIT,
  PRS_EXPORT_DEFAULT_LIMIT,
  SESSION_ATTRIBUTION_EXPORT_DEFAULT_LIMIT,
  TICKETS_EXPORT_DEFAULT_LIMIT,
  TOOL_USAGE_BREAKDOWN_LIMIT,
  TOOL_USAGE_PER_USER_LIMIT,
  UNKNOWN_WORK_ROLE,
} from './constants';
import {
  BugAttributionSourceKind,
  ToolUsageCategory,
  UsageSource,
} from './enums';
import { OnboardingWorkRole } from '../../organization/onboarding/enums';
import { PrincipalKindSchema } from '../service-accounts/schemas';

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

export const BugAttributionSourceKindSchema = z.nativeEnum(
  BugAttributionSourceKind
);

export const BugAttributionMethodSchema = z.enum(BUG_ATTRIBUTION_METHODS);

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

export const BugAttributionRowBaseSchema = z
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
export const TokensDailySchema = z.object({
  date: z.string(),
  billable_tokens: z.number(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read_tokens: z.number().nullable(),
  cache_write_tokens: z.number().nullable(),
  by_model: z.array(z.any()).nullable(),
  by_user: z.array(z.any()).nullable(),
});

export const TokensDailyHiddenSchema = z.object({
  date: z.string(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read_tokens: z.number().nullable(),
  cache_write_tokens: z.number().nullable(),
});

// Grouped response schemas
export const TokensGroupedSchema = z.object({
  date: z.string(),
  group_key: z.string(),
  billable_tokens: z.number(),
  input_tokens: z.number(),
  output_tokens: z.number(),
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
  invocations: z.number().nonnegative(),
  item_count: z.number().int().nonnegative(),
  /** Top items by invocations; invocations and item_count include all items. */
  items: z.array(ToolUsageItemSchema).max(TOOL_USAGE_PER_USER_LIMIT),
});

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

// One row per (organization_id, author_identity_id, UTC date); organization_id
// is stripped from responses (redundant with meta).
export const MergedPrsDailySchema = z.object({
  date: z.string(),
  /** Provider-scoped identity id of the PR author (e.g. `github:octocat`); the row grain key. */
  author_identity_id: z.string(),
  /**
   * SCM provider login of the PR author (e.g. GitHub username). 1:1 with
   * `author_identity_id` per org today, but logins can collide across
   * providers, so the identity id is authoritative.
   */
  author_login: z.string(),
  /** Factory user id linked to the author identity; null until resolved. */
  user_id: z.string().nullable(),
  /** Email associated with the author identity; null until resolved. */
  author_email: z.string().nullable(),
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
   * Null only when served by a mart predating the column.
   */
  prs_with_line_stats: z.number().nullable(),
  /**
   * Merged PRs on that day whose delivery is attributed to an AI session (a
   * subset of `merged_pr_count`). Optional-and-nullable because the field can
   * be absent when the mart has not been rebuilt for AUT-1460 yet, and the
   * backend nulls it when it falls back to the pre-attributed projection.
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

// One row per completed epic or project, not per day: cycle time is a property
// of the delivered unit of work, so there is nothing to aggregate daily. Only
// the fields the cycle-time metric needs are projected — the mart also carries
// names, URLs and owners, which no caller needs and which would put issue-tracker
// content on the wire for no benefit.
export const ProjectCompletionSchema = z.object({
  /**
   * Issue-tracker the unit of work came from. `'linear'` (projects) today;
   * `'jira'` (epics) once the Jira half of the mart lands (AUT-1456). Callers
   * should treat this as an open string set rather than switch on it, so new
   * providers appear in the metric without a client change.
   */
  provider: z.string(),
  /** UTC day the epic or project was completed; the range filter key. */
  completed_day: z.string(),
  /**
   * Days from `started_at` to `completed_at`. Null when the tracker never
   * recorded a start (a project moved straight to done), which is why the mean
   * is taken over non-null values rather than over every completed row.
   */
  duration_days_started_to_completed: z.number().nullable(),
  /**
   * Days from `created_at` to `completed_at`. Always present for a completed
   * row, so it is the denominator-stable alternative to the started-to-completed
   * duration.
   */
  duration_days_created_to_completed: z.number().nullable(),
  /**
   * True when the completed unit of work is attributed to an AI session; the
   * boolean per-project flag that drives the attributed slice of the cycle-time
   * chart. Optional-and-nullable because the field can be absent when the mart
   * has not been rebuilt for AUT-1460 yet, and the backend nulls it when it
   * falls back to the pre-attributed projection.
   */
  is_attributed: z.boolean().nullable().optional(),
});

// One row per delivered Linear issue or non-epic Jira ticket. The serving mart
// resolves configured status boundaries before this reaches the API, so the
// client receives only the duration and assignee-scoped attribution fields it
// needs, never issue titles, URLs, or workflow labels.
export const WorkItemCompletionSchema = z.object({
  provider: z.string(),
  /** UTC day of the selected end-status transition; the range filter key. */
  end_day: z.string(),
  /** Days between the selected start and end status transitions. */
  duration_days: z.number(),
  is_attributed: z.boolean().nullable().optional(),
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

export const SessionAttributionReadinessLevelSchema = z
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
 * One primary/sub intent slice of a project's FSC spend: the managed-service
 * credits spent inside checkpoint sections tagged with this intent pair,
 * summed across the project's attributed sessions. FSC-weighted (unlike the
 * per-session `signal_count` breakdown) so long segments count for their
 * cost, not one checkpoint. Sections can overlap, so slices are proportions,
 * not an exact partition of the projects' FSC totals.
 */
export const SessionAttributionProjectIntentBreakdownItemSchema = z.object({
  primary_intent: SessionAttributionPrimaryIntentSchema,
  sub_intent: z.string(),
  fsc: z.number().nonnegative(),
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
export const SessionAttributionRowTypeSchema = z.enum([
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
  state: SessionAttributionWorkItemStatusStateSchema,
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
export const SessionAttributionChildSessionSchema = z.object(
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

/**
 * Session-list sort column. `user` orders by resolved owner display name, which
 * is not a mart column (names come from Firestore post-query), so the backend
 * pages `user` by completed_at and the client re-orders the loaded rows by
 * name; `date` and `fsc` are mart columns and are ordered server-side.
 */
const SessionAttributionSortKeySchema = z.enum(['date', 'user', 'fsc']);
const SessionAttributionSortDirectionSchema = z.enum(['asc', 'desc']);

/** Provider whose grouping container is a Linear project or Jira epic. */
export const SessionAttributionProjectProviderSchema = z.enum([
  'linear',
  'jira',
]);

export const SessionAttributionQuerySchema = AnalyticsQuerySchema.extend({
  /** Include standalone PR-linked sessions in the bounded inventory scan. */
  include_pull_requests: z.enum(['true', 'false']).optional(),
  provider: SessionAttributionProjectProviderSchema.optional(),
  cursor: z.string().optional(),
  // Page size (1-100); the UI pages with a cursor. Validated in
  // parseSessionAttributionParams.
  limit: z.string().optional().default('25'),
  primary_intent: SessionAttributionPrimaryIntentSchema.optional(),
  readiness_level: z.string().optional(),
  /**
   * Case-insensitive substring search applied server-side across a session's
   * safe fields (session id, coarse/primary intent, PR/issue URLs, and titles
   * visible to the current scope). Personal scope searches caller-owned titles;
   * Manager-gated admin scope searches organization-wide titles. Bound as a
   * parameterized `LIKE` value so it can never alter the query structure.
   */
  search: z.string().trim().max(200).optional(),
  /**
   * Comma-separated Factory user ids the frontend resolved from the same search
   * term against the loaded member directory. OR'd with the text predicate so
   * typing a person's name finds their sessions even though owner display names
   * are not a mart column. Ignored on the personal endpoint.
   */
  search_owner_ids: z.string().optional(),
  /** Sort column for the sessions list; defaults to `date`. */
  sort_key: SessionAttributionSortKeySchema.optional().default('date'),
  /** Sort direction for the sessions list; defaults to `desc`. */
  sort_dir: SessionAttributionSortDirectionSchema.optional().default('desc'),
  /**
   * Restrict admin-scope results to a single session owner (Factory user id).
   * Ignored on the personal endpoint, which is already scoped to the caller.
   */
  user_id: z.string().optional(),
  /**
   * Comma-separated Factory user ids. Admin-scope results are restricted to
   * sessions owned by these users. Ignored on the personal endpoint, which is
   * already scoped to the caller.
   */
  user_ids: z.string().optional(),
  /**
   * Comma-separated onboarding work roles. Admin-scope results are restricted
   * to sessions whose owner carries one of these roles; when combined with
   * `user_ids`, both filters apply (AND). Ignored on the personal endpoint.
   */
  work_roles: z.string().optional(),
  /**
   * Projects endpoint only. `inventory` omits the legacy per-project session
   * groups from the response (`projects` is returned empty) for callers that
   * read only `inventory` and `intent_buckets`; the groups are the bulk of the
   * payload. Ignored by the sessions endpoints.
   */
  view: z.enum(['inventory']).optional(),
}).strip();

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
 * One project (Linear project or Jira epic) grouping the sessions attributed
 * to its issues via their `safe_urls`. `project_id` is the provider-native
 * grouping id (Linear project id / Jira epic key). A session referencing
 * issues in multiple projects appears under each, so per-project totals are
 * honest per-project attributions rather than a partition of org spend.
 * Sessions with no resolvable project are omitted entirely.
 */
export const SessionAttributionProjectSchema = z.object({
  provider: SessionAttributionProjectProviderSchema,
  project_id: z.string(),
  project_name: z.string(),
  /** Canonical project/epic URL when the provider exposes one. */
  url: z.string().url().optional(),
  /** The project's lead (Linear projects with a synced lead only). */
  lead: SessionAttributionOwnerSchema.optional(),
  /** Latest synced lifecycle status of the Linear project or Jira epic. */
  status: SessionAttributionWorkItemStatusSchema.optional(),
  /**
   * FSC attributed to each (primary, sub) intent across the project's
   * sessions, from the Local Signals spend mart (per-checkpoint section
   * spend), so the drill-down charts where the project's credits went rather
   * than what fraction of checkpoints saw an intent.
   */
  intent_breakdown: z
    .array(SessionAttributionProjectIntentBreakdownItemSchema)
    .optional(),
  session_count: z.number().int().nonnegative(),
  productive_fsc: z.number().nonnegative(),
  factory_standard_credits: z.number().nonnegative(),
  /** ISO timestamp of the most recently completed session in the project. */
  latest_completed_at: z.string(),
  sessions: z.array(SessionAttributionSessionSchema),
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
export const UsageChartQuerySchema = z.object({
  startDate: z.string(),
  endDate: z.string().optional(),
  groupBy: z.enum(['userEmail', 'modelId']).optional(),
  userEmail: z.string().optional(),
  modelId: z.string().optional(),
});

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

// Usage chart options schemas (for dropdown population)
export const UsageChartBillingPeriodSchema = z.object({
  id: z.string(),
  label: z.string(),
  startDate: z.string(),
  endDate: z.string().nullable(),
});

export const UsageChartOptionsResponseSchema = z.object({
  userEmails: z.array(z.string()),
  modelIds: z.array(z.string()),
  billingPeriods: z.array(UsageChartBillingPeriodSchema),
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
// Session attribution export (preview), GET /api/v1/analytics/session-attribution
// ---------------------------------------------------------------------------
//
// The response schemas below are read schemas (docs/api-compatibility.md):
// enums the server may extend are plain strings or carry a `.catch` fallback,
// and numeric policy (positivity, integrality) is enforced by the producer,
// not here, so a newer server never fails an older reader's parse.

/**
 * Filters for the session attribution export. Every row is a root session
 * with its Task sub-agents folded in, so `session_ids` match root ids and
 * `issue_key` / `pull_request_url` match any link carried by the subtree.
 * `include_subagents` is reserved for a future per-session mode and is
 * rejected by the route until that mode ships.
 */
export const SessionAttributionExportQuerySchema = AnalyticsQuerySchema.extend({
  /** Comma-separated Factory user ids; filters on the root's owner. */
  user_ids: z.string().optional(),
  /** Comma-separated onboarding work roles, `unknown` included. */
  work_roles: z.string().optional(),
  /** Comma-separated root session ids. */
  session_ids: z.string().optional(),
  /** Returns the orchestrator row and every worker row of one mission. */
  mission_id: z.string().trim().min(1).max(200).optional(),
  /** Case-insensitive issue key, e.g. `AUT-2419`. */
  issue_key: z.string().trim().min(1).max(200).optional(),
  /** Pull request URL; canonicalised server-side before matching. */
  pull_request_url: z.string().trim().url().max(2048).optional(),
  /** `true` keeps only rows with at least one issue or PR; `false` the rest. */
  linked: z.enum(['true', 'false']).optional(),
  /** Page size (1-500). Validated in parseSessionAttributionExportParams. */
  limit: z
    .string()
    .optional()
    .default(String(SESSION_ATTRIBUTION_EXPORT_DEFAULT_LIMIT)),
  cursor: z.string().optional(),
}).strip();

/**
 * One issue linked anywhere in the root's subtree. Two roll-up levels travel
 * together: `project_*` is the Linear project or the Jira project (the
 * administrative bucket every Jira issue has), and `epic_*` is the Jira
 * parent epic when one exists. Linear entries always carry null `epic_*`,
 * because a Linear project is the feature-level analog of a Jira epic.
 */
export const SessionAttributionExportIssueSchema = z.object({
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
});

/** One pull request linked anywhere in the root's subtree; metadata-free. */
export const SessionAttributionExportPullRequestSchema = z.object({
  /** Canonical URL: lower-cased host and path, no query or fragment. */
  url: z.string(),
  /** `github` or `gitlab` today; readers must tolerate new providers. */
  provider: z.string(),
  /** `owner/name` for GitHub, the full namespace path for GitLab; lower-cased. */
  repo: z.string(),
  number: z.number(),
});

/**
 * One root session. `session_id` is a real session id; `session_count` says
 * how many sessions (root included) are folded into the row. Mission
 * orchestrators and workers are separate rows sharing `mission_id`.
 */
export const SessionAttributionExportRowSchema = z.object({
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
  primary_intent: SessionAttributionPrimaryIntentSchema.catch('unknown'),
  issues: z.array(SessionAttributionExportIssueSchema),
  pull_requests: z.array(SessionAttributionExportPullRequestSchema),
});

/**
 * Which table served the page. `root_session_mart` is the precomputed
 * `api_root_session_attribution` mart.
 */
export const SessionAttributionExportSourceSchema = z.enum([
  'root_session_mart',
]);

/**
 * What `completed_at` measures. The mart uses the last user-driven billed
 * activity across the subtree, so background rows (title generation, routing)
 * do not move it.
 */
export const SessionAttributionExportCompletedAtBasisSchema = z.enum([
  'last_user_driven_activity',
]);

const SessionAttributionExportMetaSchema = AnalyticsMetaSchema.extend({
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  /** Matching rows across the whole window; present on the first page only. */
  total_count: z.number().nullable(),
  /** One of {@link SessionAttributionExportSourceSchema}; new sources may appear. */
  source: z.string(),
  /** `lifetime_subtree` today. */
  fsc_basis: z.string(),
  /** One of {@link SessionAttributionExportCompletedAtBasisSchema}; new bases may appear. */
  completed_at_basis: z.string(),
});

export const SessionAttributionExportResponseSchema = z.object({
  data: z.array(SessionAttributionExportRowSchema),
  meta: SessionAttributionExportMetaSchema,
});

// ---------------------------------------------------------------------------
// PR attribution export (preview), GET /api/v1/analytics/prs
// ---------------------------------------------------------------------------
//
// Read schemas again: `provider` and `state` are plain strings on the row so
// a provider or state the server adds later never fails an older reader.

/** Which PR timestamp the date window and the page order apply to. */
export const PrsExportDateBasisSchema = z.enum(['merged', 'opened']);

/**
 * `draft` is an open PR the provider flags as a draft, so `open` means
 * open and not draft; `closed` means closed without merging. Only
 * `date_basis=opened` can select states, since `merged` already implies
 * one.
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
 * Filters for the PR attribution export. One row per pull request the org
 * has synced, windowed by date and narrowed by dimension columns only:
 * `user_ids` selects on the PR's author, and `work_roles` does too, resolved
 * at query time against the users mart rather than stored on the PR row, so
 * a role change applies without a rebuild. A PR's identity is its canonical
 * URL, but the export takes no identity or reverse lookup (a PR URL or a
 * session id): those need no window and belong to `/session-attribution`,
 * whose rows already carry `pull_requests[]`.
 */
export const PrsExportQuerySchema = AnalyticsQuerySchema.extend({
  /** `merged` (default) windows on `merged_at` and keeps merged PRs only; `opened` windows on `opened_at`. */
  date_basis: PrsExportDateBasisSchema.default('merged'),
  /** Comma-separated states; `date_basis=opened` only. A 400 with `merged`, which already selects merged PRs. */
  state: z.string().optional(),
  provider: PrsExportProviderSchema.optional(),
  /** Comma-separated lower-cased `owner/name` (GitLab: namespace path). */
  repo: z.string().optional(),
  /** Comma-separated Factory user ids; filters on the author. */
  user_ids: z.string().optional(),
  /** Comma-separated onboarding work roles of the author, `unknown` included; joined from the users mart at query time. */
  work_roles: z.string().optional(),
  /** `true` keeps PRs at least one root session linked; `false` the rest. */
  attributed: z.enum(['true', 'false']).optional(),
  /** Bot-authored PRs (dependabot, renovate) are excluded unless `true`. */
  include_bots: z.enum(['true', 'false']).default('false'),
  /** `true` adds the provider-reported `title` to every row. Access-token (product UI) callers only; API keys get 400. */
  include_title: z.enum(['true', 'false']).default('false'),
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
 * `url` here equals `pull_requests[].url` on the session attribution export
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
  /** Present only when an access-token caller set `include_title=true`; null when unsynced. */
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

/** Which table served the page. `pull_requests_mart` is `api_pull_requests`. */
export const PrsExportSourceSchema = z.enum(['pull_requests_mart']);

const PrsExportMetaSchema = AnalyticsMetaSchema.extend({
  /** One of {@link PrsExportDateBasisSchema}, as applied to the window and order. */
  date_basis: z.string(),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  /** Matching rows across the whole window; present on the first page only. */
  total_count: z.number().nullable(),
  /** One of {@link PrsExportSourceSchema}; new sources may appear. */
  source: z.string(),
  /** `linked_root_sessions_lifetime` today. */
  fsc_basis: z.string(),
});

export const PrsExportResponseSchema = z.object({
  data: z.array(PrsExportRowSchema),
  meta: PrsExportMetaSchema,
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
 * dimension columns only. A container's identity is its URL, but the export
 * takes no identity or reverse lookup: those need no window and belong to
 * `/session-attribution`, whose rows carry `issues[]` per root.
 */
export const ProjectsExportQuerySchema = AnalyticsQuerySchema.extend({
  /** `active` (default) selects containers worked on in the window; `completed` and `created` window on the matching timestamp. */
  date_basis: ProjectsExportDateBasisSchema.default('active'),
  /** Comma-separated states. A 400 with `date_basis=completed`, which already selects completed projects. */
  state: z.string().optional(),
  /** A container is a Linear project or a Jira epic. */
  provider: SessionAttributionProjectProviderSchema.optional(),
  /** `true` keeps containers at least one root session linked; `false` the rest. */
  attributed: z.enum(['true', 'false']).optional(),
  /** `true` adds the provider-reported `name` to every row. Access-token (product UI) callers only; API keys get 400. */
  include_title: z.enum(['true', 'false']).default('false'),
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
 *
 * @see api/tickets-projects-spec.md §3.2
 */
export const WorkItemAttributionSchema = wireRole(
  z.object({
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
 * tickets of the same project counts once here (PROJECTS_EXPORT_COST_RULE).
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
  /** Present only when an access-token caller set `include_title=true`; null when unsynced. */
  name: z.string().nullable().optional(),
  created_at: z.string(),
  completed_at: z.string().nullable(),
  attribution: ProjectsExportAttributionSchema,
});

/** Which table served the page. `projects_mart` is `api_projects`. The meta's `source` is an open string. */
export const ProjectsExportSourceSchema = wireRole(
  z.enum(['projects_mart']),
  'write'
);

const ProjectsExportMetaSchema = AnalyticsMetaSchema.extend({
  /** One of {@link ProjectsExportDateBasisSchema}, as applied to the window and order. */
  date_basis: z.string(),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  /** Matching rows across the whole window; present on the first page only. */
  total_count: z.number().nullable(),
  /** One of {@link ProjectsExportSourceSchema}; new sources may appear. */
  source: z.string(),
  /** `linked_root_sessions_lifetime` today. */
  fsc_basis: z.string(),
  /** PROJECTS_EXPORT_COST_RULE today. */
  project_cost_rule: z.string(),
});

export const ProjectsExportResponseSchema = z.object({
  data: z.array(ProjectsExportRowSchema),
  meta: ProjectsExportMetaSchema,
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
  /** `true` keeps work items at least one root session linked; `false` the rest. */
  attributed: z.enum(['true', 'false']).optional(),
  /** `true` adds the provider-reported `title` to every row. Access-token (product UI) callers only; API keys get 400. */
  include_title: z.enum(['true', 'false']).default('false'),
  /** Page size (1-500). Validated in parseTicketsExportParams. */
  limit: z.string().optional().default(String(TICKETS_EXPORT_DEFAULT_LIMIT)),
  cursor: z.string().optional(),
}).strip();

/**
 * A row is addressed by `id` (stable) or `url` (human); `url` equals
 * `issues[].url` on the session attribution export. `provider` and `kind`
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
  /** Present only when an access-token caller set `include_title=true`; null when unsynced. */
  title: z.string().nullable().optional(),
  /** Linear estimate or Jira story points; null when unset. */
  story_points: z.number().nullable(),
  /** The assignee as a Factory member; null when unassigned or the identity is unlinked. */
  assignee: z.object({ user_id: z.string() }).nullable(),
  created_at: z.string(),
  completed_at: z.string().nullable(),
  /** Direct attribution: the roots whose subtree linked this work item. */
  attribution: WorkItemAttributionSchema,
});

/** Which table served the page. `tickets_mart` is `api_tickets`. The meta's `source` is an open string. */
export const TicketsExportSourceSchema = wireRole(
  z.enum(['tickets_mart']),
  'write'
);

const TicketsExportMetaSchema = AnalyticsMetaSchema.extend({
  /** One of {@link TicketsExportDateBasisSchema}, as applied to the window and order. */
  date_basis: z.string(),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  /** Matching rows across the whole window; present on the first page only. */
  total_count: z.number().nullable(),
  /** One of {@link TicketsExportSourceSchema}; new sources may appear. */
  source: z.string(),
  /** `linked_root_sessions_lifetime` today. */
  fsc_basis: z.string(),
});

export const TicketsExportResponseSchema = z.object({
  data: z.array(TicketsExportRowSchema),
  meta: TicketsExportMetaSchema,
});
