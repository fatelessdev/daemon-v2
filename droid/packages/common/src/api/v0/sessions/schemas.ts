import { z } from 'zod';

import {
  MissionV2SessionKind,
  SessionArtifactsSchema,
  SessionTagSchema,
} from '@factory/droid-sdk-core/protocol/session';
import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import {
  DEFAULT_SESSION_SEARCH_SESSIONS,
  MAX_SESSION_SEARCH_SESSIONS,
} from '../../../session/constants';
import {
  DroidExecutionStatus,
  MissionAgentAttentionKind,
} from '../../../session/enums';
import {
  MissionAgentAttentionSchema,
  SessionUsageSummarySchema,
} from '../../../session/schema';
import {
  LOCAL_ONLY_SESSION_SETTINGS_KEYS,
  SessionSettingsSchema,
} from '../../../session/settings';
import { isPostgresText } from '../../../shared';
import {
  CloudSyncSessionArtifactsReadSchema,
  CloudSyncSessionIdsQuerySchema,
  CloudSyncSessionSearchQuerySchema,
} from '../../prem/schemas';
import { sessionMetadataTimestampSchema } from '../../sessions/schemas';
import {
  ComputerResourcesRequestSchema,
  ComputerSchema,
} from '../computers/schemas';
import {
  DroidComputerTargetSchema,
  DroidEnvironmentTargetSchema,
  EnvironmentTargetSizingConstraintSchema,
} from '../droid/schemas';
import { MISSION_TITLE_MAX_LENGTH } from '../missions/constants';
import {
  PaginationMetaSchema,
  PaginationQuerySchema,
} from '../pagination/schemas';

/**
 * Token-usage fields that live in session settings but are not accepted or
 * exposed by the public API. The API surface only carries
 * {@link SessionSchema.factoryCredits} so consumers get a single cost figure
 * without raw provider token counts; the child listing returns a rolled-up
 * {@link ChildSessionSchema.usage} summary only on explicit opt-in.
 */
const TOKEN_USAGE_SETTINGS_KEYS = {
  tokenUsage: true,
  inclusiveTokenUsage: true,
  lastCallTokenUsage: true,
  childInclusiveTokenUsageBySessionId: true,
  assistantActiveTimeMs: true,
} as const;

/**
 * Settings the daemon derives and syncs to the cloud record but that no caller
 * may set. The router's resolved pick is a cached decision for
 * `model: factory-router`; the v0 handlers never forward it to the daemon and
 * `GET` does not yet return `sessionSettings`, so it is not part of the public
 * shape.
 */
const DAEMON_OWNED_SETTINGS_KEYS = {
  effectiveFactoryRouterModel: true,
  missionMachinesPromptBaseline: true,
  // Resolution bookkeeping; callers set the mode through `toolExecutionMode`.
  toolExecutionModeOverride: true,
  toolExecutionModeModelId: true,
  toolExecutionModeRefreshPending: true,
  toolExecutionModeLegacyPin: true,
  // Surfaced as the top-level `artifacts` field on the session, never inside
  // settings.
  artifacts: true,
  // Pinned by the daemon at session creation or an older session's first user
  // turn; changing it would change the requested thinking display and the
  // AskUser description mid-session.
  thinkingDisplay: true,
  // Saved by older daemons, which still read it to pick the session's AskUser
  // tool; this daemon never reads it, and clients never set it.
  claudeAskUserQuestions: true,
  // Set by the daemon at session creation; changing it would change the
  // session's system prompt mid-session.
  claudeProgressUpdateCadence: true,
  // Saved by older daemons and no longer read; clients never set it.
  workstreamTasks: true,
} as const;

const CreateSessionSettingsSchema = SessionSettingsSchema.omit({
  ...LOCAL_ONLY_SESSION_SETTINGS_KEYS,
  ...TOKEN_USAGE_SETTINGS_KEYS,
  ...DAEMON_OWNED_SETTINGS_KEYS,
  // Public /api/v0 forwarding (apps/backend internal.ts, OpenAPI, and Swift
  // client) is intentionally separate from the CLI/protocol toggle so /api/v0
  // does not accept a field that backend creation currently drops.
  subagentsInheritSystemPrompt: true,
});

// System prompts are accepted only during creation. They are immutable and may
// contain sensitive instructions, so update and response shapes exclude them.
const PublicSessionSettingsSchema = CreateSessionSettingsSchema.omit({
  systemPrompt: true,
});

export const SessionIdSchema = z
  .object({
    sessionId: z.string().describe('Session ID'),
  })
  .strict();

export const SessionComputerQuerySchema = z
  .object({
    computerId: z.string().optional().describe('Computer ID to query directly'),
  })
  .strict();

export const GetSessionQuerySchema = SessionComputerQuerySchema.extend({
  includePinned: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Set to true to add pinned to the answer: true when your pinned list holds this session, false when it does not.'
    ),
});

// A plain decimal string, so JavaScript number spellings such as `1e3`,
// `0x10` or ` 1` cannot select a different window than the caller wrote.
// It stays a string like `limit`: route query schemas must output strings.
// The stored-timestamp schema owns the range, which ends at year 9999 because
// Postgres rejects the extended years that later instants serialize to.
function epochMillisecondsQuerySchema(minimum: number) {
  const range = sessionMetadataTimestampSchema.min(minimum);
  return z
    .string()
    .regex(
      /^(0|[1-9]\d{0,15})$/,
      'Must be a Unix timestamp in whole milliseconds'
    )
    .refine(
      (val) => range.safeParse(Number(val)).success,
      `Must be between ${range.minValue} and ${range.maxValue}`
    );
}

export const ListSessionsQuerySchema = PaginationQuerySchema.extend({
  computerId: z.string().optional().describe('Computer ID to query directly'),
  sessionIds: CloudSyncSessionIdsQuerySchema.optional().describe(
    'Comma-separated set of 1–100 session UUIDs, counted before deduplication. Unknown or inaccessible IDs are omitted. Returns only normally listable matches in last-update order, not input order. Use limit=100 for up to 100 matches; repeat the same IDs with each cursor and time window. Older storage that cannot apply this filter returns 503, never an unfiltered list. Not supported with a nonempty computerId or on the workstreams list.'
  ),
  excludeSubagents: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      "`excludeSubagents=true` omits sessions with a public `parent_session_id`. Mission and legacy child sessions without that public parent remain listed. Filtering can produce short or empty pages with `hasMore=true`; continue using `nextCursor`. A fork of a child session inherits that child's parent lineage, so it is omitted when the child is. When supplied, `excludeSubagents` cannot be combined with `sessionIds` or a non-empty `computerId`, even when it is `false`."
    ),
  updatedAfter: epochMillisecondsQuerySchema(0)
    .optional()
    .describe(
      'List only sessions whose last update time (Unix ms) is at or after this time'
    ),
  // Prem treats a zero upper bound as unset.
  updatedBefore: epochMillisecondsQuerySchema(1)
    .optional()
    .describe(
      'List only sessions whose last update time (Unix ms) is before this time; at least 1 and later than updatedAfter'
    ),
}).strip();

// Prem resolves the cursor among all of the caller's sessions and restarts
// the list for an id it cannot find, so the backend cannot reject one.
export const ListWorkstreamsQuerySchema = PaginationQuerySchema.extend({
  cursor: z
    .string()
    .optional()
    .describe(
      'The nextCursor of the previous page. Workstreams are ordered by last update, so one updated while you page can move to an earlier page. A cursor that names none of your sessions starts the list again from the most recently updated workstream.'
    ),
}).strip();

export const DroidExecutionStatusSchema = z
  .nativeEnum(DroidExecutionStatus)
  .describe('Current session execution status');

export const SessionSchema = z
  .object({
    sessionId: z.string().describe('Session ID'),
    parent_session_id: z
      .string()
      .optional()
      .describe(
        'Immediate parent session ID for a Task subagent, if one exists'
      ),
    title: z.string().optional().describe('Session title'),
    status: DroidExecutionStatusSchema,
    messageCount: z.number().int().describe('Number of messages in session'),

    createdAt: z
      .number()
      .int()
      .describe(
        "Creation timestamp (Unix ms). Read from a computer with computerId, a single session reports its earliest message's creation time (the request time when it has no messages), and a list reports when the session file was created (its last update time when the computer did not record that)"
      ),
    updatedAt: z
      .number()
      .int()
      .describe(
        "Last update timestamp (Unix ms). Read from a computer with computerId, a single session reports its latest message's update time (the request time when it has no messages)"
      ),
    completedAt: z
      .number()
      .int()
      .optional()
      .describe('Completion timestamp (Unix ms)'),

    computerId: z
      .string()
      .optional()
      .describe(
        "The computer the session runs on: your computer on the session's host, otherwise the computer the session records. Absent when its host has none of your computers and it records none. Read from a computer with computerId, that computer"
      ),

    sessionSettings: PublicSessionSettingsSchema.optional(),

    tags: z
      .array(SessionTagSchema)
      .optional()
      .describe(
        'Session tags. A workstream carries a mission-v2 tag whose metadata has kind "orchestrator" and a missionId equal to its own sessionId; spaceId appears once its shared folder is attached'
      ),

    artifacts: CloudSyncSessionArtifactsReadSchema.optional().describe(
      'Integration artifacts (pull requests, issues, pages) the session touched, oldest first'
    ),

    /**
     * Total Factory credits consumed by the session and all its subagent
     * sessions (inclusive usage). Derived from persisted usage when available
     * (`inclusiveTokenUsage.factoryCredits`, falling back to `tokenUsage`).
     */
    factoryCredits: z
      .number()
      .optional()
      .describe(
        'Total Factory credits consumed by the session and its subagents'
      ),
  })
  .strict();

/**
 * A session detail body the backend builds. Clients read the published
 * document, not this schema.
 */
export const SessionDetailSchema = wireRole(
  SessionSchema.extend({
    pinned: z
      .boolean()
      .optional()
      .describe(
        'Pin preference reported by this operation. Present on a successful getSession response when includePinned=true, or on a successful updateSession response when its body supplied pinned. Absence means not reported, not unpinned.'
      ),
    archived: z
      .boolean()
      .optional()
      .describe(
        'Archive state reported by this operation. Present on a successful updateSession response when its body supplied archived. Absence means not reported, not unarchived.'
      ),
  }),
  'write'
);

// Create session request
export const CreateSessionRequestSchema = z
  .object({
    computerId: z.string().describe('Computer ID to connect'),
    cwd: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe('Working directory for the session on the computer.'),
    sessionSettings: CreateSessionSettingsSchema.optional(),
    blockOnStartupLoad: z
      .boolean()
      .optional()
      .describe(
        'Wait up to 5 more seconds before responding so the session can be read back from the API, and make each turn wait for MCP servers and connectors to load before it starts. The session is created either way: if its record is not stored within that time, or cannot be stored, reading it returns 404 until it is.'
      ),
  })
  .strict();

// POST /sessions/workstreams. The server sets the mission mode and identity;
// the target reuses the Droid Execution API's selectors.
export const CreateWorkstreamRequestSchema = z
  .object({
    target: z
      .discriminatedUnion('kind', [
        DroidEnvironmentTargetSchema,
        DroidComputerTargetSchema,
      ])
      .describe(
        'Where the workstream runs: a fresh computer from an environment, or an existing computer you own'
      ),
    title: z
      .string()
      .trim()
      .min(1)
      .max(MISSION_TITLE_MAX_LENGTH)
      .refine(
        isPostgresText,
        'Title cannot contain a NUL character or an unpaired surrogate'
      )
      .describe(
        'Workstream title. It cannot contain a NUL character or an unpaired surrogate'
      ),
    brief: z
      .string()
      .trim()
      .min(1)
      .describe('First message to the workstream orchestrator'),
    computerResources: ComputerResourcesRequestSchema.optional().describe(
      "Size of the orchestrator's fresh computer. Only allowed with an environment target."
    ),
    // Staged: published documents leave this field out until Top-Level Droid
    // launches (STAGED_OPENAPI_ENUM_VALUES), and the server answers 403 for it
    // while the flag is off. Omitted, the start is an orchestrator.
    sessionKind: z
      .literal(MissionV2SessionKind.TopLevel)
      .optional()
      .describe(
        "Start a top-level session instead of an orchestrator: one session that oversees all of your work and can't edit code or run a shell"
      ),
  })
  .superRefine((request, context) => {
    const sizing = EnvironmentTargetSizingConstraintSchema.safeParse(request);
    if (!sizing.success)
      for (const issue of sizing.error.issues) context.addIssue(issue);
  });

// List sessions response
export const SessionListResponseSchema = z
  .object({
    sessions: z.array(SessionSchema),
    pagination: PaginationMetaSchema,
  })
  .strict();

// GET /sessions/work and /sessions/work/{sessionId}. Staged behind the
// top_level_droid flag, so these stay out of the public spec until it ships.
export const ListOwnedWorkQuerySchema = ListWorkstreamsQuerySchema.extend({
  cursor: z
    .string()
    .optional()
    .describe(
      'The nextCursor of the previous page. Sessions are ordered by last update, so one updated while you page can move to an earlier page. A cursor that names none of your sessions starts the list again.'
    ),
  startedByTopLevel: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      '`true` to keep only the sessions and workstreams a top-level session started for you. Filtering happens per page, so a page can hold fewer items than `limit`, or none, while `hasMore` is true. Kept for older clients; use `watching` instead.'
    ),
  watching: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      '`true` to list only the sessions on the watch list of your top-level session `topLevelSessionId`.'
    ),
  topLevelSessionId: z
    .string()
    .uuid()
    .optional()
    .describe(
      'Your top-level session whose watch list `watching` reads. Required when `watching` is `true`.'
    ),
});

/**
 * What a piece of work waits on, read tolerantly: a kind this client does
 * not know still reads as waiting on something, and only an unreadable
 * value reads as absent, never as null (not blocked).
 */
const OwnedWorkAttentionSchema = z
  .object({
    kind: z
      .nativeEnum(MissionAgentAttentionKind)
      .optional()
      .catch(undefined)
      .describe(
        'What the session waits on; absent for a kind this client does not know'
      ),
    since: z
      .number()
      .optional()
      .catch(undefined)
      .describe('When the wait began (Unix ms)'),
  })
  .strip();

/** What a piece of the caller's work is: a plain session, a workstream, or one of its agents. */
export const OwnedWorkKindSchema = z.enum(['session', 'workstream', 'agent']);

export const OwnedWorkItemSchema = z.object({
  sessionId: z.string().min(1).describe('Session ID'),
  title: z.string().describe('Session title; empty until the session has one'),
  status: DroidExecutionStatusSchema.nullable()
    .catch(null)
    .describe(
      'What the session is doing; null for a status this client does not know'
    ),
  kind: OwnedWorkKindSchema.catch('session').describe(
    '`session` for a plain session, `workstream` for a workstream orchestrator, `agent` for an agent a workstream started. More values may be added; a value this client does not know reads as a plain session'
  ),
  workstreamId: z
    .string()
    .min(1)
    .nullable()
    .describe(
      "The workstream the session belongs to: a workstream's own id, an agent's orchestrator id, null for a plain session"
    ),
  attention: OwnedWorkAttentionSchema.nullable()
    .optional()
    .catch(undefined)
    .describe(
      'What the session is waiting on (a permission prompt or a question), or null when it is not blocked; absent when session storage could not say'
    ),
  computerId: z
    .string()
    .min(1)
    .nullable()
    .describe('The computer the session runs on, or null when none is known'),
  createdAt: z.number().int().describe('Creation timestamp (Unix ms)'),
  updatedAt: z.number().int().describe('Last update timestamp (Unix ms)'),
  artifacts: CloudSyncSessionArtifactsReadSchema.optional().describe(
    'Integration artifacts (pull requests, issues, pages) the session touched, oldest first'
  ),
  drivenDirectly: z
    .boolean()
    .nullable()
    .optional()
    .describe(
      'Whether a person, not your top-level session, sent the latest human message, or null when the synced messages could not be read. Only reading one item reports it, and only when the synced messages say or could not be read'
    ),
});

export const ListOwnedWorkResponseSchema = z.object({
  sessions: z.array(OwnedWorkItemSchema),
  pagination: PaginationMetaSchema,
  filters: z
    .object({
      startedByTopLevel: z
        .boolean()
        .optional()
        .describe('True when only work a top-level session started is listed'),
      watching: z
        .boolean()
        .optional()
        .describe('True when only watched sessions are listed'),
    })
    .optional()
    .describe(
      'The filters the server applied to this page. A server that ignores a filter leaves it out, so clients can tell it was not applied'
    ),
});

const searchQuerySchema = CloudSyncSessionSearchQuerySchema.shape.query;

// POST /api/v0/sessions/search; Prem's text search parses the same body.
export const SearchSessionsRequestSchema = z
  .object({
    query: searchQuerySchema
      .refine(
        isPostgresText,
        'Query cannot contain a NUL character or an unpaired surrogate'
      )
      .describe(
        `Phrase to find, matched as written and ignoring case. Leading and trailing whitespace is removed first; the rest is ${searchQuerySchema.minLength} to ${searchQuerySchema.maxLength} UTF-16 code units and cannot contain NUL or an unpaired surrogate.`
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_SESSION_SEARCH_SESSIONS)
      .default(DEFAULT_SESSION_SEARCH_SESSIONS)
      .describe(
        `Most sessions to return, from 1 to ${MAX_SESSION_SEARCH_SESSIONS}. Defaults to ${DEFAULT_SESSION_SEARCH_SESSIONS}.`
      ),
    updatedAfter: sessionMetadataTimestampSchema
      .optional()
      .describe(
        'Only search sessions last updated at or after this time (Unix ms)'
      ),
    // Prem treats a zero upper bound as unset.
    updatedBefore: sessionMetadataTimestampSchema
      .min(1)
      .optional()
      .describe(
        'Only search sessions last updated before this time (Unix ms); later than updatedAfter'
      ),
  })
  .refine(
    ({ updatedAfter, updatedBefore }) =>
      updatedAfter === undefined ||
      updatedBefore === undefined ||
      updatedAfter < updatedBefore,
    {
      message: 'updatedAfter must be earlier than updatedBefore.',
      path: ['updatedAfter'],
    }
  );

export const SessionSearchResponseSchema = z.object({
  sessions: z
    .array(
      z.object({
        sessionId: z.string().describe('Session ID'),
        title: z.string().optional().describe('Session title'),
        updatedAt: z.number().int().describe('Last update timestamp (Unix ms)'),
        hits: z
          .array(
            z.object({
              messageId: z
                .string()
                .describe(
                  'ID of the message that holds the match, for `GET /api/v0/sessions/{sessionId}/messages/{messageId}`, which cannot open a message whose ID has the reserved form `__name__`'
                ),
              snippet: z
                .string()
                .describe(
                  'Excerpt of the matching text block, with `…` where text was cut'
                ),
            })
          )
          .describe(
            "The session's newest matching text blocks, newest message first by the millisecond it was stored; not necessarily all of them"
          ),
      })
    )
    .describe(
      'Sessions that contain the phrase, most recently updated first; at most `limit`'
    ),
});

// GET /sessions/workstreams/home
const LIST_HOME_WORKSTREAMS_MAX_LIMIT = 50;

export const ListHomeWorkstreamsQuerySchema = z
  .object({
    limit: z
      .string()
      .default('20')
      .refine((val) => {
        const num = Number(val);
        return (
          !Number.isNaN(num) &&
          num >= 1 &&
          num <= LIST_HOME_WORKSTREAMS_MAX_LIMIT
        );
      }, `Limit must be a number between 1 and ${LIST_HOME_WORKSTREAMS_MAX_LIMIT}`)
      .transform((val) => String(Math.floor(Number(val))))
      .describe(
        `Maximum number of workstreams to return (1-${LIST_HOME_WORKSTREAMS_MAX_LIMIT})`
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        'The nextCursor of the previous page. Workstreams are ordered by last update, so one updated while you page can move to an earlier page.'
      ),
  })
  .strip();

/** Whose workstream a home row is: the caller's own, or one shared with them. */
const HomeWorkstreamAccessSchema = z.enum(['owner', 'member']);

export const HomeWorkstreamSchema = z.object({
  sessionId: z
    .string()
    .min(1)
    .describe("The workstream's id: its orchestrator session ID"),
  title: z.string().describe('Workstream title; empty until it has one'),
  status: DroidExecutionStatusSchema.nullable()
    .catch(null)
    .describe(
      'What the orchestrator is doing; null for a status this client does not know'
    ),
  access: HomeWorkstreamAccessSchema.catch('member').describe(
    '`owner` for a workstream you started, `member` for one shared with you. More values may be added; treat a value you do not know as `member`'
  ),
  attention: OwnedWorkAttentionSchema.nullable()
    .optional()
    .catch(undefined)
    .describe(
      'What the orchestrator is waiting on (a permission prompt or a question), or null when it is not blocked; absent when session storage could not say, and for a workstream shared with you'
    ),
  needsActionCount: z
    .number()
    .int()
    .nullable()
    .describe(
      'Items in your inbox from this workstream that need your action; null when your inbox could not be read (it is not enabled for you, or it is unavailable)'
    ),
  preview: z
    .object({
      text: z
        .string()
        .describe(
          "One line about the workstream's latest activity: the text your inbox shows for the newest item it has there, collapsed to one line of at most 140 characters"
        ),
      at: z.number().int().describe('When that item was last active (Unix ms)'),
    })
    .nullable()
    .describe(
      'The newest item this workstream has in your inbox; null when it has none or your inbox could not be read'
    ),
  createdAt: z.number().int().describe('Creation timestamp (Unix ms)'),
  updatedAt: z.number().int().describe('Last update timestamp (Unix ms)'),
});

export const ListHomeWorkstreamsResponseSchema = z.object({
  workstreams: z.array(HomeWorkstreamSchema),
  pagination: PaginationMetaSchema,
});

export const SetSessionWatchRequestSchema = z.object({
  topLevelSessionId: z
    .string()
    .uuid()
    .describe('Your top-level session that hears about the session'),
  sessionId: z.string().uuid().describe('One of your own live sessions'),
  watching: z.boolean().describe('True to add the watch, false to remove it'),
});

export const SetSessionWatchResponseSchema = z.object({
  changed: z.boolean().describe('False when the watch list already said so'),
});
// Update session request (PATCH)
export const UpdateSessionRequestSchema = z
  .object({
    // Script capabilities are captured at creation and ignored on PATCH.
    sessionSettings: PublicSessionSettingsSchema.omit({
      toolExecutionMode: true,
      allowSubagentsInScripts: true,
    })
      .strip()
      .optional(),
    pinned: z
      .boolean()
      .optional()
      .describe(
        "true pins the session for you and false unpins it; omit it to leave the pin unchanged. Only a person can change their own session's pin preference."
      ),
    archived: z
      .boolean()
      .optional()
      .describe(
        'true archives the session record and false unarchives it; omit it to leave the archive state unchanged. A session already in the requested state is left as it is; otherwise true answers 409 with code session_not_idle while the status is pending or running.'
      ),
  })
  .strict();

// Interrupt session response
export const InterruptResponseSchema = z
  .object({
    status: DroidExecutionStatusSchema,
  })
  .strict();

// GET /sessions/{sessionId}/children
export const ChildSessionsParamsSchema = z
  .object({
    sessionId: z.string().min(1).describe('The parent session id'),
  })
  .strict();

// Opt-in because released CLIs parse the child rows strictly and would reject
// any field they do not know.
export const ChildSessionsQuerySchema = z.object({
  includeArtifacts: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Whether to include each child session’s integration artifacts (pull requests, issues, pages).'
    ),
  includeAttention: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Whether to include what each child session is waiting on (a permission prompt or a question).'
    ),
  includeUsage: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Whether to include each child session’s token usage and Factory Standard Credits, rolled up with its Task subagents.'
    ),
  includeArchived: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Whether to include archived child sessions, such as a mission agent whose computer was reclaimed, each with its archivedAt. The response sets archivedIncluded when it does.'
    ),
});

export const ChildSessionSchema = z.object({
  sessionId: z.string().min(1).describe('Session ID'),
  title: z.string().describe('Session title; empty until the session has one'),
  status: DroidExecutionStatusSchema,
  createdAt: z.number().int().describe('Creation timestamp (Unix ms)'),
  updatedAt: z
    .number()
    .int()
    .describe(
      'Last update timestamp (Unix ms); the status has held at least since then'
    ),
  tags: z
    .array(SessionTagSchema)
    .optional()
    .describe('Session tags, including any mission identity'),
  artifacts: SessionArtifactsSchema.optional().describe(
    'Integration artifacts the session created; only returned when includeArtifacts=true'
  ),
  attention: MissionAgentAttentionSchema.nullable()
    .optional()
    .describe(
      'What the session is waiting on, or null when it is not blocked; only returned when includeAttention=true'
    ),
  usage: SessionUsageSummarySchema.nullable()
    .optional()
    .describe(
      'Token usage and Factory Standard Credits for the session and its Task subagents, or null when it has not reported any; factoryCredits is omitted when the organization hides billable usage. For enterprise organizations tokenCountsScope is byok_only and the token counts cover only calls the client reported as BYOK; managed-inference calls, and usage reported before clients tagged BYOK calls, count as zero. Only returned when includeUsage=true'
    ),
  archivedAt: z
    .number()
    .int()
    .nullable()
    .optional()
    .describe(
      'When the session was archived (Unix ms), or null when it is archived but its stored marker has no readable time; absent for a live session. Only returned when includeArchived=true'
    ),
  computerId: z
    .string()
    .min(1)
    .nullable()
    .describe(
      'The computer id the session records, or null when it records none, as for an agent an orchestrator starts on its own machine. Act on an agent by its session id: session operations find the machine it runs on, and GET /api/v0/sessions/{sessionId} reports it'
    ),
  computer: ComputerSchema.pick({
    id: true,
    name: true,
    status: true,
    providerStatus: true,
  })
    .extend({
      /** The execution template the computer was created from; null for a pre-existing computer. */
      templateId: z.string().min(1).nullable(),
    })
    .nullable()
    .describe(
      "The computer that computerId names, when the caller owns it; null when computerId is null, that computer is gone, or it is someone else's. Compare with computerId to tell these apart"
    ),
});

export const ListChildSessionsResponseSchema = z.object({
  sessions: z.array(ChildSessionSchema),
  archivedIncluded: z
    .literal(true)
    .optional()
    .describe(
      'Present when the list includes archived child sessions, as includeArchived=true asks for'
    ),
});

export const SessionElicitationParamsSchema = SessionIdSchema.extend({
  requestId: z.string().min(1).describe('Pending elicitation ID'),
});
