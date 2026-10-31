import { z } from 'zod';

import {
  SessionArtifactsSchema,
  SessionTagSchema,
} from '@factory/droid-sdk-core/protocol/session';

import { DroidExecutionStatus } from '../../../session/enums';
import {
  MissionAgentAttentionSchema,
  SessionUsageSummarySchema,
} from '../../../session/schema';
import {
  LOCAL_ONLY_SESSION_SETTINGS_KEYS,
  SessionSettingsSchema,
} from '../../../session/settings';
import { CloudSyncSessionArtifactsReadSchema } from '../../prem/schemas';
import { ComputerSchema } from '../computers/schemas';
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
  // Resolution bookkeeping; callers set the mode through `toolExecutionMode`.
  toolExecutionModeOverride: true,
  toolExecutionModeModelId: true,
  toolExecutionModeRefreshPending: true,
  toolExecutionModeLegacyPin: true,
  // Surfaced as the top-level `artifacts` field on the session, never inside
  // settings.
  artifacts: true,
} as const;

const CreateSessionSettingsSchema = SessionSettingsSchema.omit({
  ...LOCAL_ONLY_SESSION_SETTINGS_KEYS,
  ...TOKEN_USAGE_SETTINGS_KEYS,
  ...DAEMON_OWNED_SETTINGS_KEYS,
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

export const ListSessionsQuerySchema = PaginationQuerySchema.extend({
  computerId: z.string().optional().describe('Computer ID to query directly'),
}).strict();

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

    createdAt: z.number().int().describe('Creation timestamp (Unix ms)'),
    updatedAt: z.number().int().describe('Last update timestamp (Unix ms)'),
    completedAt: z
      .number()
      .int()
      .optional()
      .describe('Completion timestamp (Unix ms)'),

    computerId: z.string().optional().describe('Connected computer ID'),

    sessionSettings: PublicSessionSettingsSchema.optional(),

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
  })
  .strict();

// List sessions response
export const SessionListResponseSchema = z
  .object({
    sessions: z.array(SessionSchema),
    pagination: PaginationMetaSchema,
  })
  .strict();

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
      'Whether to include archived child sessions, each with archivedAt. The response sets archivedIncluded when it does.'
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
      'Token usage and Factory Standard Credits for the session and its Task subagents, or null when it has not reported any; factoryCredits is omitted when the organization hides billable usage. Only returned when includeUsage=true'
    ),
  archivedAt: z
    .number()
    .int()
    .optional()
    .describe(
      'When the session was archived (Unix ms); only returned for an archived session listed with includeArchived=true'
    ),
  computerId: z
    .string()
    .min(1)
    .nullable()
    .describe(
      "The computer the session records; null when it runs on the parent's own machine"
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
      "The recorded computer when the caller owns it, or null when there is none, it is gone, or it is someone else's; compare with computerId to tell these apart"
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
