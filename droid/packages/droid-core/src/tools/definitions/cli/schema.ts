import { z } from 'zod';
import zodToJsonSchema from 'zod-to-json-schema';

import { READINESS_CRITERIA } from '@factory/common/agentReadiness';
import {
  AgentEffectivenessCodingUsageRowSchema,
  AgentEffectivenessDateRangeSchema,
  AgentEffectivenessIsoDateSchema,
  AgentEffectivenessOrganizationTotalSchema,
  AgentEffectivenessUsageRequestSchema,
  AgentEffectivenessUsageResponseSchema,
} from '@factory/common/api/agent-effectiveness';
import {
  INBOX_MESSAGE_RECIPIENTS_MAX,
  INBOX_MESSAGE_SELF_RECIPIENT,
  InboxSendMessageRequestSchema,
} from '@factory/common/api/inbox';
import { askUserQuestionsInputSchema } from '@factory/common/askUser';
import {
  DEFAULT_SESSION_SEARCH_SESSIONS,
  MAX_SESSION_SEARCH_QUERY_LENGTH,
  MIN_SESSION_SEARCH_QUERY_LENGTH,
} from '@factory/common/session';
import {
  CronRecordSchema,
  DaemonCreateSessionGoalRequestParamsSchema,
  SESSION_GOAL_MAX_CONTINUATIONS,
  SessionGoalSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  AutomationCreateToolInputSchema,
  AutomationDeleteToolInputSchema,
  AutomationEditToolInputSchema,
  AutomationListToolInputSchema,
  AutomationFilesEditToolInputSchema,
  AutomationFilesReadToolInputSchema,
  AutomationReadToolInputSchema,
  AutomationRunOutcomeSetToolInputSchema,
  AutomationRunToolInputSchema,
  AutomationTemplatesListToolInputSchema,
  LOOP_INTERVAL_POLICY,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  DocumentBlockSchema,
  ImageBlockSchema,
  TextBlockSchema,
  ToolResultContentSchema,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { RiskLevel } from '@factory/droid-sdk-core/protocol/tools';
import {
  cronExpressionToIntervalMs,
  isRelativeCronStepExpression,
} from '@factory/utils/crons';
import { TOOL_CALL_SUMMARY_PATTERN } from '@factory/utils/toolCallSummary';
import { parseWorkItemUrl } from '@factory/utils/workItem';

import { InputJSONSchema } from '../../types';
import { readinessReportSchema } from '../schema';
import {
  DEFAULT_READ_LIMIT,
  EXECUTE_TIMEOUT_LONGER_JOBS,
  EXECUTE_TIMEOUT_MAX_SECONDS,
  SESSION_COMPRESS_GUARDS,
  TOOL_NAME_LISTING_WORDING,
} from './constants';
import {
  ExecuteRiskAudience,
  ReadinessReportNotUploadedReason,
  SearchSessionsScope,
  SessionCompressRejectionReason,
  SessionCompressStatus,
} from './enums';
import {
  getExecuteRiskCriteria,
  getExecuteRiskGuidance,
  renderExecuteRiskLevels,
} from './executeRiskCriteria';

import type { ToolListingWording } from './types';

export const readCliSchema = z.object({
  file_path: z
    .string()
    .describe(
      'The absolute path to the file to read (must be absolute, not relative)'
    ),
  offset: z
    .number()
    .optional()
    .default(1)
    .describe('The line number to start reading from (1-based, defaults to 1)'),
  limit: z
    .number()
    .optional()
    .default(DEFAULT_READ_LIMIT)
    .describe(
      `The maximum number of lines to read (defaults to ${DEFAULT_READ_LIMIT})`
    ),
  line_numbers: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Prefix each returned line with its line number as `12→text`. Ask for this when you need to cite, page, or check a line, instead of re-reading the file through cat -n, nl or sed. Only applicable when reading text files.'
    ),
  image_quality: z
    .enum(['default', 'high'])
    .optional()
    .default('default')
    .describe(
      'Image compression quality. "default" uses standard compression (~200KB), "high" uses higher fidelity (~1MB). Only applicable when reading image files.'
    ),
});

export const readCliStreamResultSchema = ToolResultContentSchema;

export const readCliResultSchema = z
  .union([
    z.string(),
    ImageBlockSchema,
    z.array(z.union([TextBlockSchema, DocumentBlockSchema])),
  ])
  .describe(
    'The contents of the file. For text files: the text content (might be truncated for large files with system notification). For images: the image as a base64 content block. For PDFs: an array containing text description and base64-encoded document data.'
  );

const executeCliExitShape = {
  exitCode: z
    .number()
    .int()
    .nullable()
    .describe('The exit code, or null when the process was signalled.'),
  signal: z
    .string()
    .optional()
    .describe('The signal that terminated the process, when one did.'),
  stoppedProcesses: z
    .number()
    .int()
    .optional()
    .describe(
      'How many processes the command left running were stopped as it returned, when any were.'
    ),
  pid: z.number().optional().describe('The managed background job PID.'),
};

/**
 * A program's Execute result: the output itself, or, past the Script result
 * cap, its size and the file that keeps it.
 */
export const executeCliResultSchema = z.union([
  z.object({
    output: z.string().describe('The captured output of the command.'),
    ...executeCliExitShape,
    outputFile: z.string().optional().describe('The background job log path.'),
  }),
  z.object({
    ...executeCliExitShape,
    outputBytes: z
      .number()
      .int()
      .describe('Bytes of output, over the Script result cap.'),
    outputFile: z
      .string()
      .describe('The file holding the whole output; Read it in slices.'),
  }),
]);

export type ExecuteCliResult = z.infer<typeof executeCliResultSchema>;

/** The model's raw arguments: defaults are applied by the executor, not a parser. */
export type ReadCliParams = z.input<typeof readCliSchema>;

/** Inputs of the `droid work-item` commands, each a CLI flag and a tool field. */
export const workItemCommandInputs = {
  link: z
    .object({
      workItemUrl: z
        .string()
        .describe(
          'The Linear URL identifying the work item this session is contributing to, e.g. https://linear.app/acme/issue/PLT-524.'
        ),
    })
    .strict()
    .superRefine(({ workItemUrl }, ctx) => {
      if (parseWorkItemUrl(workItemUrl)) return;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['workItemUrl'],
        message:
          'Only Linear work items are supported. Provide a valid Linear URL.',
      });
    }),
};

/** The `data` of a successful run of each `droid work-item` command. */
export const workItemCommandResults = {
  link: z.object({
    workItemUrl: z
      .string()
      .describe('The URL as stored: without credentials, query, or fragment.'),
    platform: z.literal('linear'),
    ticketId: z
      .string()
      .nullable()
      .describe('The ticket key in the URL, e.g. PLT-524; null when none.'),
  }),
};

const inboxMessageFields = InboxSendMessageRequestSchema.shape;

/** The model's share of the request; the executor adds the tool call and the sender. */
export const sendInboxMessageCliSchema = z.object({
  recipients: inboxMessageFields.recipients.describe(
    `Who receives the message: "${INBOX_MESSAGE_SELF_RECIPIENT}" for the user you are working for, or the email address of a member of their organization. At most ${INBOX_MESSAGE_RECIPIENTS_MAX}.`
  ),
  title: inboxMessageFields.title.describe(
    'Subject line shown in the inbox list and the email: plain text, specific to this message (e.g. "Nightly build fixed: flaky auth test quarantined").'
  ),
  body: inboxMessageFields.body.describe(
    'The message in Markdown, complete on its own: what happened, the key facts or numbers, links, and any next step for the reader. The reader may not open this session.'
  ),
});
export type SendInboxMessageParams = z.infer<typeof sendInboxMessageCliSchema>;

export type AutomationCreateParams = z.input<
  typeof AutomationCreateToolInputSchema
>;
export type AutomationListParams = z.infer<
  typeof AutomationListToolInputSchema
>;
export type AutomationTemplatesListParams = z.infer<
  typeof AutomationTemplatesListToolInputSchema
>;
export type AutomationReadParams = z.infer<
  typeof AutomationReadToolInputSchema
>;
export type AutomationEditParams = z.infer<
  typeof AutomationEditToolInputSchema
>;
export type AutomationDeleteParams = z.infer<
  typeof AutomationDeleteToolInputSchema
>;
export type AutomationRunParams = z.infer<typeof AutomationRunToolInputSchema>;
export type AutomationFilesReadParams = z.infer<
  typeof AutomationFilesReadToolInputSchema
>;
export type AutomationFilesEditParams = z.infer<
  typeof AutomationFilesEditToolInputSchema
>;
export type AutomationRunOutcomeSetParams = z.infer<
  typeof AutomationRunOutcomeSetToolInputSchema
>;

const loopTargetInput = z
  .object({
    loopId: z.string().trim().min(1).describe('Loop ID from loop list.'),
  })
  .strict();

const loopPromptInput = z.string().trim().min(1);

const loopCronInput = z
  .string()
  .trim()
  .regex(/^(\S+\s+){4}\S+$/, 'Expected a standard 5-field cron expression');

const LOOP_CRON_DESCRIPTION =
  '5-field cron expression in UTC. Pure step cadences are anchored to loop creation.';

const loopWaitForScheduleInput = z
  .boolean()
  .optional()
  .describe(
    'Wait for the first scheduled run instead of also running once now.'
  );

/** A step cadence is admitted only as an exact interval the loop policy allows. */
function refineLoopCadence(cron: string, ctx: z.RefinementCtx): void {
  if (!isRelativeCronStepExpression(cron)) return;
  const intervalMs = cronExpressionToIntervalMs(cron);
  if (
    intervalMs !== null &&
    intervalMs >= LOOP_INTERVAL_POLICY.minMs &&
    intervalMs <= LOOP_INTERVAL_POLICY.maxMs
  ) {
    return;
  }
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ['cron'],
    message: `A step cadence must be an exact ${LOOP_INTERVAL_POLICY.displayRange} interval; use one of: */5 * * * *, */30 * * * *, 0 */2 * * *`,
  });
}

/**
 * Inputs of the `droid loop` commands. Each field is both a CLI flag
 * (`waitForSchedule` is `--wait-for-schedule`) and a field of the command's
 * tool.
 */
export const loopCommandInputs = {
  create: z
    .object({
      prompt: loopPromptInput.describe(
        'The work, sent to this session on each run.'
      ),
      cron: loopCronInput
        .optional()
        .describe(
          `${LOOP_CRON_DESCRIPTION} Required unless maxContinuations is set.`
        ),
      waitForSchedule: loopWaitForScheduleInput,
      maxContinuations:
        DaemonCreateSessionGoalRequestParamsSchema.shape.maxContinuations
          .optional()
          .describe(
            `Instead of cron: make the prompt this session's goal. It is sent again each time you stop on your own, at most this many times (1-${SESSION_GOAL_MAX_CONTINUATIONS}) in all, until you cancel it or the user stops you.`
          ),
    })
    .strict()
    .superRefine(({ cron, waitForSchedule, maxContinuations }, ctx) => {
      if ((cron === undefined) === (maxContinuations === undefined)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [cron === undefined ? 'cron' : 'maxContinuations'],
          message:
            'Give exactly one of cron (run on a schedule) and maxContinuations (continue each time you stop)',
        });
        return;
      }
      if (cron === undefined) {
        if (waitForSchedule !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['waitForSchedule'],
            message: 'A goal has no schedule to wait for',
          });
        }
        return;
      }
      refineLoopCadence(cron, ctx);
    }),
  list: z.object({}),
  pause: loopTargetInput,
  resume: loopTargetInput,
  cancel: loopTargetInput,
};

/** The `data` of a successful run of each `droid loop` command. */
export const loopCommandResults = {
  // A create returns a loop or a goal, and each result refuses the other's
  // key: a value that carries both is neither.
  create: z.union([
    z.object({ loop: CronRecordSchema, goal: z.never().optional() }),
    z.object({ goal: SessionGoalSchema, loop: z.never().optional() }),
  ]),
  // A list always names the session's goal alongside its loops (null when it
  // has none or the host has no goals).
  list: z.object({
    loops: z.array(CronRecordSchema),
    goal: SessionGoalSchema.nullable(),
  }),
  pause: z.object({ loop: CronRecordSchema }),
  resume: z.object({ loop: CronRecordSchema }),
  cancel: z.object({ loopId: z.string() }),
};

/** Inputs of the `droid session` commands, as {@link loopCommandInputs}. */
export const sessionCommandInputs = {
  // No inputs. A key the model sends anyway (`reason`, say) is stripped
  // rather than rejected, on purpose: the request still runs.
  compress: z.object({}),
};

const contextUsageSchema = z
  .object({
    tokens: z
      .number()
      .describe('Context tokens the compaction threshold counted.'),
    limit: z
      .number()
      .describe(
        'The resolved compaction limit, never rounded, so not necessarily an integer.'
      ),
  })
  .describe("This session's context usage as last recorded, at a boundary.");

/** The `data` of a successful run of each `droid session` command. */
export const sessionCommandResults = {
  compress: z.discriminatedUnion('status', [
    z.object({
      status: z
        .literal(SessionCompressStatus.Scheduled)
        .describe(
          'The request is pending. It can go unserved: when the run is stopped or ends first, or when no run is in progress.'
        ),
      usage: contextUsageSchema,
    }),
    z.object({
      status: z.literal(SessionCompressStatus.Rejected),
      reason: z
        .nativeEnum(SessionCompressRejectionReason)
        .describe(
          `below_floor: the recorded usage is under ${SESSION_COMPRESS_GUARDS.floorPercent}% of the limit. compressing: a compression is already running. usage_unknown: no usage is recorded for this session.`
        ),
      usage: contextUsageSchema.nullable(),
    }),
  ]),
};

const appDescriptionSchema = z.object({
  description: z
    .string()
    .describe('Description of what the app does and its purpose'),
});

const appsSchema = z
  .record(z.string().min(1), appDescriptionSchema)
  .describe('Map of app paths to their descriptions for monorepo repositories');

const modelUsedSchema = z.object({
  id: z.string().describe('Model identifier'),
  reasoningEffort: z
    .enum(['low', 'medium', 'high', 'off'])
    .describe('Reasoning effort level used'),
});

const agentEffectivenessWorkItemSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  assigneeEmail: z.string().optional(),
  assigneeName: z.string().optional(),
  storyPoints: z.number().optional(),
  status: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  linkedPrIds: z.array(z.string()).default([]),
});

const agentEffectivenessPullRequestSchema = z.object({
  id: z.string(),
  url: z.string().optional(),
  repo: z.string().optional(),
  authorEmail: z.string().optional(),
  authorEmails: z.array(z.string()).optional(),
  authorLogin: z.string().optional(),
  authorName: z.string().optional(),
  mergedAt: z.string().optional(),
  additions: z.number(),
  deletions: z.number(),
  testFileChanges: z.number(),
  linkedWorkItemIds: z.array(z.string()).default([]),
  factorySessionIds: z.array(z.string()).default([]),
  aiAssisted: z.boolean().optional(),
  majorRework: z.boolean().optional(),
  defectLinked: z.boolean().optional(),
});

const resolvedAgentEffectivenessReportRequestSchema = z.object({
  orgId: z.string(),
  orgName: z.string().optional(),
  sourceType: z.enum(['upload', 'integration']),
  dateRange: AgentEffectivenessDateRangeSchema,
  startDate: AgentEffectivenessIsoDateSchema,
  endDate: AgentEffectivenessIsoDateSchema,
  workItems: z.array(agentEffectivenessWorkItemSchema),
  pullRequests: z.array(agentEffectivenessPullRequestSchema),
  checkedRepositories: z.array(z.string()),
  identityAliases: z
    .record(z.string())
    .optional()
    .describe(
      'Optional aliasEmail -> canonicalEmail lookup. When provided, the renderer canonicalizes every email on usage rows, work items, and pull requests before joining so aliases collapse onto a single row instead of appearing as separate users.'
    ),
  options: z.object({
    includeHtml: z.boolean().default(true),
    currency: z.string().default('USD'),
    fscUnitCostUsd: z.number().optional(),
  }),
});

const agentEffectivenessDailyUsageRowsSchema = z.object({
  date: AgentEffectivenessIsoDateSchema,
  usageRows: z.array(AgentEffectivenessCodingUsageRowSchema),
});

const MS_PER_DAY = 86_400_000;

/**
 * Inputs of the `droid analytics` commands. Each field is both a CLI flag
 * (`dailyUsageRows` is `--daily-usage-rows`, which takes JSON or @file) and
 * a field of the command's tool.
 */
export const analyticsCommandInputs = {
  effectivenessUsage: AgentEffectivenessUsageRequestSchema,
  effectivenessRender: z
    .object({
      request: resolvedAgentEffectivenessReportRequestSchema.describe(
        'The report request: orgId and orgName, sourceType, the resolved dateRange with startDate and endDate, the locally collected workItems, pullRequests, and checkedRepositories, an optional identityAliases lookup, and render options.'
      ),
      codingUsage: z
        .array(AgentEffectivenessCodingUsageRowSchema)
        .describe(
          'The codingUsage rows analytics effectiveness usage returned for the same period, one per user, passed on verbatim.'
        ),
      totalUsage: AgentEffectivenessOrganizationTotalSchema.optional().describe(
        'Unfiltered org-wide token/session totals returned alongside `codingUsage` by analytics effectiveness usage. When provided, the renderer uses this for the headline "Factory credits" card while every chart, scatter plot, ratio, and per-user table cell continues to use the filtered `codingUsage` rows.'
      ),
      dailyUsageRows: z
        .array(agentEffectivenessDailyUsageRowsSchema)
        .describe(
          'One entry per calendar day from startDate through endDate: its date and the codingUsage rows of an analytics effectiveness usage call with that day as both startDate and endDate.'
        ),
    })
    .strict()
    .describe(
      'Render and save the local Agent Effectiveness HTML report from already-collected Factory usage, pull request, work-item, repository, and daily usage data.'
    )
    .superRefine(({ request: { startDate, endDate }, dailyUsageRows }, ctx) => {
      const dayCount =
        Math.floor(
          (Date.parse(`${endDate}T00:00:00Z`) -
            Date.parse(`${startDate}T00:00:00Z`)) /
            MS_PER_DAY
        ) + 1;
      if (dayCount < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['request', 'endDate'],
          message: 'endDate must not be before startDate',
        });
      } else if (dailyUsageRows.length !== dayCount) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dailyUsageRows'],
          message: `Expected one row per day of ${startDate} to ${endDate} (${dayCount}), got ${dailyUsageRows.length}`,
        });
      }
    }),
  readinessStore: z
    .object({
      repoUrl: z
        .string()
        .min(1)
        .describe(
          'Repository URL (e.g., "https://github.com/owner/repo", "https://gitlab.com/owner/repo")'
        ),
      report: readinessReportSchema.describe(
        `Evaluation results for each criterion - must include all ${READINESS_CRITERIA.length} required keys: ${READINESS_CRITERIA.map((c) => c.id).join(', ')}`
      ),
      apps: appsSchema.optional(),
      commitHash: z
        .string()
        .optional()
        .describe(
          'Git commit hash at the time of report generation (from git rev-parse HEAD)'
        ),
      branch: z
        .string()
        .optional()
        .describe(
          'Git branch name at the time of report generation (from git rev-parse --abbrev-ref HEAD)'
        ),
      hasLocalChanges: z
        .boolean()
        .optional()
        .describe(
          'Whether there were uncommitted local changes (from git status --porcelain)'
        ),
      hasNonRemoteCommits: z
        .boolean()
        .optional()
        .describe(
          'Whether there were commits not pushed to remote (from git rev-list @{u}..HEAD --count)'
        ),
      modelUsed: modelUsedSchema
        .optional()
        .describe('Model and reasoning level used to generate the report'),
    })
    .strict(),
};

/** The `data` of a successful run of each `droid analytics` command. */
export const analyticsCommandResults = {
  effectivenessUsage: AgentEffectivenessUsageResponseSchema,
  effectivenessRender: z.object({
    filename: z.string(),
    path: z.string().describe('Absolute path of the saved HTML report.'),
    fileUrl: z
      .string()
      .describe('file:// URL of the report, to link with filename as text.'),
    trendPointCount: z
      .number()
      .int()
      .describe('Daily trend points rendered: one per day of the range.'),
  }),
  readinessStore: z.discriminatedUnion('uploaded', [
    z.object({
      uploaded: z.literal(true),
      reportId: z.string().describe('ID of the report stored in Factory.'),
    }),
    z.object({
      uploaded: z.literal(false),
      reason: z
        .nativeEnum(ReadinessReportNotUploadedReason)
        .describe(
          'Why the report stayed off Factory: the readinessReportUpload setting is never, the user declined, nobody could be asked, Airgap Mode, or the upload request failed.'
        ),
      localPath: z
        .string()
        .nullable()
        .describe(
          "Where the report was saved in the repository's .factory directory; null when saving it failed too."
        ),
      localError: z
        .string()
        .optional()
        .describe('Why saving locally failed, when localPath is null.'),
    }),
  ]),
};

export const lsCliSchema = z.object({
  directory_path: z
    .string()
    .optional()
    .describe(
      'The absolute path to the directory to list (must be absolute, not relative). Defaults to current working directory if not provided.'
    ),
  ignorePatterns: z
    .array(z.string())
    .optional()
    .describe(
      'Array of glob patterns to ignore when listing files and directories. Example: ["node_modules/**", "*.log", ".git/**"]'
    ),
});

export type LsCliParams = z.infer<typeof lsCliSchema>;

export const directoryEntrySchema = z.object({
  name: z.string().describe('Entry name within the listed directory.'),
  type: z
    .enum(['file', 'directory', 'symlink', 'other'])
    .describe(
      'Type of the entry itself, so a symlink to a directory is "symlink".'
    ),
  size: z
    .number()
    .int()
    .describe(
      'Size in bytes from lstat, so a symlink reports the length of its target path.'
    ),
});

export const lsResultSchema = z
  .array(directoryEntrySchema)
  .describe('Directory entries sorted by name, without "." or "..".');

export const globSearchResultSchema = z
  .array(z.string())
  .describe('Absolute paths of the matched files.');

export const grepContentLineSchema = z.object({
  path: z.string().describe('Absolute path of the file holding the record.'),
  line: z
    .number()
    .int()
    .describe(
      '1-based line number; under multiline search a record can span lines and this is its first.'
    ),
  text: z.string().describe('The record text without its trailing newline.'),
  kind: z
    .enum(['match', 'context'])
    .describe(
      '"match" when the record matched the pattern, "context" when it is a surrounding line.'
    ),
});

export const grepFilePathsResultSchema = z
  .array(z.string())
  .describe('Absolute paths of the matching files, in file_paths mode.');

export const grepContentResultSchema = z
  .array(grepContentLineSchema)
  .describe('One record per matching or context line, in content mode.');

export const grepSearchResultSchema = z.union([
  grepFilePathsResultSchema,
  grepContentResultSchema,
]);

export const grepSearchCliToolSchema = z.object({
  pattern: z
    .string()
    .describe(
      'A search pattern to match in file contents. Can be a literal string or a regular expression. Supports ripgrep regex syntax.'
    ),
  path: z
    .string()
    .optional()
    .describe(
      'Absolute path to a file or directory to search in. If not specified, searches in the current working directory.'
    ),
  glob_pattern: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe(
      'Glob pattern or array of glob patterns to filter files. Examples: "*.js" for JavaScript files, ["*.ts", "*.tsx"] for TypeScript files. Each maps to a ripgrep --glob parameter.'
    ),
  output_mode: z
    .enum(['file_paths', 'content'])
    .optional()
    .default('file_paths')
    .describe(
      'Output format: "file_paths" returns only matching file paths, "content" returns matching lines with context. Content mode supports -A/-B/-C context, -n line numbers, head_limit.'
    ),
  case_insensitive: z
    .boolean()
    .optional()
    .default(false)
    .describe('Perform case-insensitive matching (ripgrep -i flag).'),
  type: z
    .string()
    .optional()
    .describe(
      'Ripgrep file type filter for common file types (ripgrep --type flag). Examples: "js" for JavaScript, "py" for Python, "rust" for Rust, "cpp" for C++.'
    ),
  context_before: z
    .number()
    .optional()
    .describe(
      'Number of lines to show before each match (ripgrep -B flag). Only works with output_mode="content".'
    ),
  context_after: z
    .number()
    .optional()
    .describe(
      'Number of lines to show after each match (ripgrep -A flag). Only works with output_mode="content".'
    ),
  context: z
    .number()
    .optional()
    .describe(
      'Number of lines to show before and after each match (ripgrep -C flag). Only works with output_mode="content".'
    ),
  line_numbers: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Show line numbers in output (ripgrep -n flag). Only works with output_mode="content".'
    ),
  head_limit: z
    .number()
    .optional()
    .describe(
      'Limit output to first N lines/entries. Works with both output modes.'
    ),
  multiline: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Enable multiline mode where . matches newlines and patterns can span lines (ripgrep -U --multiline-dotall).'
    ),
  fixed_string: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Treat the pattern as a literal string instead of a regular expression (ripgrep -F flag). Useful for searching special characters like ?, *, etc.'
    ),
});

export type GrepSearchCliParams = z.input<typeof grepSearchCliToolSchema>;

/** Structural input checks; the executor validates regex and date semantics. */
export const searchSessionsCliToolSchema = z
  .object({
    query: z
      .string()
      .min(MIN_SESSION_SEARCH_QUERY_LENGTH)
      .max(MAX_SESSION_SEARCH_QUERY_LENGTH)
      .describe(
        'Case-insensitive safe regex: each alternative needs 3 consecutive literal letters/digits; at most 2 quantifiers above 1. Escape syntax for literals.'
      ),
    since: z
      .string()
      .optional()
      .describe(
        'ISO date/timestamp on or after 1970-01-01; omitted or empty searches all history.'
      ),
    scope: z
      .nativeEnum(SearchSessionsScope)
      .optional()
      .describe(
        'root: interactive top-level sessions (default); all: every kind; subagent: child sessions only.'
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(DEFAULT_SESSION_SEARCH_SESSIONS)
      .optional()
      .describe(
        `Maximum sessions, 1–${DEFAULT_SESSION_SEARCH_SESSIONS}; default ${DEFAULT_SESSION_SEARCH_SESSIONS}.`
      ),
    session_id: z
      .string()
      .uuid()
      .optional()
      .describe(
        'Restrict to this ancestor session and its descendants, ANDed with scope.'
      ),
  })
  .strict();

/** Sanitized compact text returned by SearchSessions. */
export const searchSessionsResultSchema = z.string();

export const readSessionCliToolSchema = z
  .object({
    session: z
      .string()
      .min(1)
      .describe(
        'Session ID or Factory session link, such as https://app.factory.ai/sessions/<id>.'
      ),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Cursor from the previous ReadSession result, to read older messages.'
      ),
  })
  .strict();

/** Sanitized transcript text returned by ReadSession. */
export const readSessionResultSchema = z.string();

const AGENT_RISK_GUIDANCE = getExecuteRiskGuidance(ExecuteRiskAudience.Agent);

/** The Execute `riskLevel` description; the schema below carries the default. */
export function getExecuteRiskLevelDescription({
  pushIsMedium = false,
}: { pushIsMedium?: boolean } = {}): string {
  return [
    `REQUIRED: Choose the appropriate risk level for this command. ${AGENT_RISK_GUIDANCE.consequences}`,
    AGENT_RISK_GUIDANCE.judgment.join(' '),
    AGENT_RISK_GUIDANCE.shellSyntax.join(' '),
    renderExecuteRiskLevels(
      getExecuteRiskCriteria(ExecuteRiskAudience.Agent, { pushIsMedium })
    ),
  ].join('\n\n');
}

const RISK_LEVEL_DESCRIPTION = getExecuteRiskLevelDescription();

const executeCliSchema = z.object({
  summary: z
    .string()
    .trim()
    .regex(
      TOOL_CALL_SUMMARY_PATTERN,
      'summary must be Sentence cased and 3-8 words long'
    )
    .describe(
      `REQUIRED: A Sentence cased summary of what the command is about, 3-8 words long.

Examples:
- "Print out numbers 1-100"
- "Run the dev server"
- "Remove legacy folders"
- "Clean up lint statements in recent files"`
    ),
  command: z.string().describe('The command to execute'),
  timeout: z
    .number()
    .max(
      EXECUTE_TIMEOUT_MAX_SECONDS,
      `must be at most ${EXECUTE_TIMEOUT_MAX_SECONDS} seconds; ${EXECUTE_TIMEOUT_LONGER_JOBS}`
    )
    .optional()
    .default(60)
    .describe(
      `Timeout in seconds (default: 60, max: ${EXECUTE_TIMEOUT_MAX_SECONDS}; ${EXECUTE_TIMEOUT_LONGER_JOBS})`
    ),
  riskLevelReason: z.string().default('High risk command'),
  riskLevel: z
    .nativeEnum(RiskLevel)
    .default(RiskLevel.HIGH)
    .describe(RISK_LEVEL_DESCRIPTION),
});

type ExecuteCliParams = z.infer<typeof executeCliSchema>;

export const executeCliWithBackgroundSchema = executeCliSchema.extend({
  fireAndForget: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Run command in background without waiting for completion. The PID and temp log path are returned. Read that file to inspect output, and stop the process later with `kill <pid>`.'
    ),
});

/**
 * Execute fields that only label the call or feed confirmation, which treats
 * an invalid risk level as HIGH. Input validation skips them, so a malformed
 * value never costs the model a turn.
 */
export const EXECUTE_LENIENT_INPUT_KEYS = [
  'summary',
  'riskLevelReason',
  'riskLevel',
] as const satisfies readonly (keyof ExecuteCliParams)[];

type ExecuteLenientInputKey = (typeof EXECUTE_LENIENT_INPUT_KEYS)[number];

/** The Execute input as validated: the lenient fields may hold anything. */
export type ExecuteCliWithBackgroundParams = Omit<
  z.input<typeof executeCliWithBackgroundSchema>,
  ExecuteLenientInputKey
> &
  Partial<Record<ExecuteLenientInputKey, unknown>>;

/**
 * LLM-facing variant of {@link executeCliWithBackgroundSchema}: the risk
 * riskLevel carries no zod default, so it lands in the JSON schema `required`
 * array. The runtime schema retains legacy reason parsing for old tool calls.
 */
export const executeCliWithBackgroundLlmSchema = executeCliWithBackgroundSchema
  .omit({ riskLevelReason: true })
  .extend({
    riskLevel: z.nativeEnum(RiskLevel).describe(RISK_LEVEL_DESCRIPTION),
  });

/**
 * Keys of the model's risk params, for the pre-execution presence check.
 */
export const EXECUTE_RISK_PARAM_KEYS = [
  'riskLevel',
] as const satisfies readonly (keyof ExecuteCliParams)[];

// Reduced Execute schema for sessions where risk gating can never fire
// (skip-permissions): riskLevel is never consumed, so it
// is dropped to save schema + output tokens. summary is kept because it
// still powers the UI/transcript label.
const executeCliMinimalWithBackgroundSchema =
  executeCliWithBackgroundSchema.omit({
    riskLevelReason: true,
    riskLevel: true,
  });

// LLM input schema without the risk-gating fields, swapped in by the tool
// registry when those fields are inert (see generateToolsFromRegistry).
export const executeCliMinimalInputJsonSchema = zodToJsonSchema(
  executeCliMinimalWithBackgroundSchema
) as InputJSONSchema;

export const editCliSchema = z.object({
  file_path: z.string().describe('The path to the file to edit'),
  old_str: z
    .string()
    .describe('The exact text to find and replace in the file'),
  new_str: z.string().describe('The text to replace the old_str with'),
  change_all: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Whether to replace all occurrences (true) or just the first one (false). Defaults to false.'
    ),
});

export type EditCliParams = z.input<typeof editCliSchema>;
export const createCliSchema = z.object({
  file_path: z.string().describe('The path to the file for the new file.'),
  content: z.string().describe('The content to write to the file'),
});

export type CreateCliParams = z.infer<typeof createCliSchema>;

// ---------------------------------------------------------------------------
// Apply Patch (CLI) schema
// ---------------------------------------------------------------------------

export const applyPatchCliSchema = z.object({
  input: z
    .string()
    .describe('The apply_patch command that you wish to execute.'),
});

export type ApplyPatchCliParams = z.infer<typeof applyPatchCliSchema>;

// ---------------------------------------------------------------------------
// AskUser schema
// ---------------------------------------------------------------------------

/**
 * The plain-text `questionnaire` shape AskUser took before every model was
 * offered `questions`. It is accepted, never offered, so a call already saved
 * in a session still runs when it is resumed.
 */
const askUserQuestionnaireSchema = z.object({ questionnaire: z.string() });

/**
 * Fields older calls carried, which a model resuming a saved session may
 * copy: `blocking`, from when the model chose whether the call blocks, and a
 * top-level `context`, from before per-question context. The strict
 * questionnaire schema accepts both so it does not fail the call (the
 * questions schema strips unknown keys), and they are ignored: the session
 * decides whether the call blocks, and the protocol has no top-level context.
 */
const askUserLegacyFields = {
  blocking: z.unknown().optional(),
  context: z.unknown().optional(),
};

/**
 * The thread a question waits in. Advertised only to an orchestrator that
 * posts in threads, so the offered schema does not list it. One schema
 * validates every session's calls, so it passes validation everywhere; the
 * executor drops it for a session that was not offered it.
 */
const askUserThreadIdFields = {
  threadId: z.string().optional(),
};

/** What the executor accepts: the offered questions shape or a saved call's questionnaire. */
export const askUserInputSchema = z.union([
  askUserQuestionnaireSchema
    .extend({ ...askUserLegacyFields, ...askUserThreadIdFields })
    .strict(),
  askUserQuestionsInputSchema.extend(askUserThreadIdFields),
]);

export type AskUserToolInput = z.infer<typeof askUserInputSchema>;

/** ToolSearch's `query` parameter doc, in the words of the listing the model reads. */
export function toolSearchQueryDoc({ one, many }: ToolListingWording): string {
  return `Query to load deferred tool schemas. Either "select:<${one}>[,<${one}>...]" with exact ${many} from the "Deferred tools:" system reminder, or keywords (e.g. "linear issue"; prefix a term with "+" to require it in the tool ${one}, e.g. "+slack send") that match words in tool ${many} and auto-load the best matches.`;
}

export const toolSearchSchema = z.object({
  query: z.string().describe(toolSearchQueryDoc(TOOL_NAME_LISTING_WORDING)),
  max_results: z
    .number()
    .int()
    .positive()
    .nullish()
    .describe(
      'Maximum number of tools to auto-load for a keyword query (default 5). Ignored for "select:" queries.'
    ),
});

export type ToolSearchParams = z.infer<typeof toolSearchSchema>;

export const sessionModelUpgradeCliSchema = z
  .object({})
  .describe('No input parameters.');

export const sessionModelUpgradeOutputSchema = z
  .string()
  .describe('A status message describing the session model change result.');
