import { z } from 'zod';

import { filterInvalidArrayEntries } from '../shared/schemas';
import { RiskLevel } from './enums';

type ScriptRunResultValue =
  | null
  | boolean
  | number
  | string
  | ScriptRunResultValue[]
  | { [key: string]: ScriptRunResultValue };

/** JSON-safe value returned inline by a completed durable Script run. */
export const ScriptRunResultValueSchema: z.ZodType<ScriptRunResultValue> =
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(z.lazy(() => ScriptRunResultValueSchema)),
    z.record(z.lazy(() => ScriptRunResultValueSchema)),
  ]);

const scriptRunIdentityShape = { toolCallId: z.string().min(1) };

/**
 * Not `.strict()`: a read schema strips unknown keys (docs/api-compatibility.md).
 * Released readers before this version parse this object strictly, so the
 * writer adds nothing to it; a running run's progress travels in the text
 * block before the snapshot.
 */
const scriptRunningResultSchema = z.object({
  ...scriptRunIdentityShape,
  status: z.literal('running'),
});

const scriptBackgroundTaskSchema = z
  .object({
    taskId: z.string().min(1),
    description: z.string().min(1).optional(),
  })
  .strict();

const scriptTerminalHandoffShape = {
  backgroundTasks: z.array(scriptBackgroundTaskSchema).min(1).optional(),
};

const scriptCompletedInlineResultSchema = z
  .object({
    ...scriptRunIdentityShape,
    status: z.literal('completed'),
    result: ScriptRunResultValueSchema,
    ...scriptTerminalHandoffShape,
  })
  .strict();
const scriptCompletedArtifactResultSchema = z
  .object({
    ...scriptRunIdentityShape,
    status: z.literal('completed'),
    resultPath: z.string().min(1),
    ...scriptTerminalHandoffShape,
  })
  .strict();
const scriptFailedResultSchema = z
  .object({
    ...scriptRunIdentityShape,
    status: z.literal('failed'),
    error: z.string(),
    ...scriptTerminalHandoffShape,
  })
  .strict();

const scriptInterruptedCallSchema = z
  .object({
    toolUseId: z.string().min(1),
    name: z.string().min(1),
    input: z.record(ScriptRunResultValueSchema),
    taskId: z.string().min(1).optional(),
  })
  .strict();

const scriptCancelledResultSchema = z
  .object({
    ...scriptRunIdentityShape,
    status: z.literal('cancelled'),
    interruptedCalls: z.array(scriptInterruptedCallSchema),
    ...scriptTerminalHandoffShape,
  })
  .strict();

/** Canonical public snapshot returned while waiting for a durable Script run. */
export const ScriptRunResultSchema = z.union([
  scriptRunningResultSchema,
  scriptCompletedInlineResultSchema,
  scriptCompletedArtifactResultSchema,
  scriptFailedResultSchema,
  scriptCancelledResultSchema,
]);

/** Canonical public snapshot returned by Script and WaitForScript. */
export { ScriptRunResultSchema as ScriptWaitResultSchema };

/** Supported categories for chat-addressable settings operations. */
export const ChatSettingsOperationKindSchema = z.enum([
  'setting',
  'resource',
  'account',
]);

/** Restricted JSON Schema shape accepted for a chat settings operation input. */
export const ChatSettingsInputJsonSchemaSchema = z
  .object({
    type: z.literal('object'),
    properties: z.record(z.unknown()),
    required: z.array(z.string()).optional(),
    additionalProperties: z.boolean().optional(),
  })
  .strict();

/**
 * One settings operation exposed to the model and proposal renderer.
 * Include only display-safe metadata, never credentials or hidden policy state.
 */
export const ChatSettingsCatalogItemSchema = z
  .object({
    operationId: z.string().min(1).max(160),
    pageId: z.string().min(1).max(80),
    section: z.string().min(1).max(120),
    label: z.string().min(1).max(160),
    description: z.string().min(1).max(500),
    kind: ChatSettingsOperationKindSchema,
    riskLevel: z.nativeEnum(RiskLevel),
    inputSchema: ChatSettingsInputJsonSchemaSchema,
  })
  .strict();

/** Complete catalog of settings operations available in the current client. */
export const ChatSettingsCatalogSchema = z
  .array(ChatSettingsCatalogItemSchema)
  .max(300);

/** Model request to list the settings operations the sending client offers. */
export const ListSettingsToolInputSchema = z.object({});

/** The settings operations StageSettingsChanges can stage this session. */
export const ListSettingsToolResultSchema = z.object({
  operations: filterInvalidArrayEntries(ChatSettingsCatalogItemSchema),
});

/** Model request to stage one or more catalog-backed settings operations. */
export const StageSettingsChangesToolInputSchema = z
  .object({
    summary: z.string().max(500).optional(),
    changes: z
      .array(
        z
          .object({
            operationId: z.string().min(1).max(160),
            arguments: z.record(ScriptRunResultValueSchema),
          })
          .strict()
      )
      .min(1)
      .max(20),
  })
  .strict();

const stagedSettingsAcceptedItemSchema = z
  .object({
    index: z.number().int().nonnegative(),
    operationId: z.string().min(1),
  })
  .strict();

const stagedSettingsRejectedItemSchema = stagedSettingsAcceptedItemSchema
  .extend({
    reason: z.string().min(1),
  })
  .strict();

/** Client result identifying the staged operations it accepted or rejected. */
export const StageSettingsChangesToolResultSchema = z
  .object({
    status: z.literal('staged'),
    accepted: z.array(stagedSettingsAcceptedItemSchema),
    rejected: z.array(stagedSettingsRejectedItemSchema),
  })
  .strict();

// ============================================================
// Common Tool Input Schemas
// These schemas define the input parameters for tools and are
// shared between droid-core (execution) and component-library (rendering)
// ============================================================

/**
 * Edit tool input (Anthropic-style find/replace)
 */
export const EditToolInputSchema = z.object({
  file_path: z.string(),
  old_str: z.string(),
  new_str: z.string(),
  change_all: z.boolean().optional(),
});

/**
 * Create tool input
 */
export const CreateToolInputSchema = z.object({
  file_path: z.string(),
  content: z.string(),
});

/**
 * Read tool input
 */
export const ReadToolInputSchema = z.object({
  file_path: z.string(),
  offset: z.number().optional(),
  limit: z.number().optional(),
  image_quality: z.enum(['default', 'high']).optional(),
});

/**
 * Execute tool input
 */
export const ExecuteToolInputSchema = z.object({
  summary: z.string().optional(),
  command: z.string(),
  timeout: z.number().optional(),
  riskLevel: z.nativeEnum(RiskLevel).optional(),
  riskLevelReason: z.string().optional(),
  fireAndForget: z.boolean().optional(),
});

/**
 * Glob tool input
 */
export const GlobToolInputSchema = z.object({
  patterns: z.array(z.string()).optional(),
  folder: z.string().optional(),
  excludePatterns: z.array(z.string()).optional(),
});

/**
 * Grep tool input
 */
export const GrepToolInputSchema = z.object({
  pattern: z.string(),
  path: z.string().optional(),
  glob_pattern: z.union([z.string(), z.array(z.string())]).optional(),
  case_insensitive: z.boolean().optional(),
  output_mode: z.enum(['file_paths', 'content']).optional(),
  context: z.number().optional(),
  context_before: z.number().optional(),
  context_after: z.number().optional(),
  line_numbers: z.boolean().optional(),
  head_limit: z.number().optional(),
});

/**
 * LS tool input
 */
export const LSToolInputSchema = z.object({
  directory_path: z.string().optional(),
  ignorePatterns: z.array(z.string()).optional(),
});

/**
 * WebSearch tool input
 */
export const WebSearchToolInputSchema = z.object({
  query: z.string(),
  numResults: z.number().optional(),
  includeDomains: z.array(z.string()).optional(),
  excludeDomains: z.array(z.string()).optional(),
  category: z.string().optional(),
});

/**
 * FetchUrl tool input
 */
export const FetchUrlToolInputSchema = z.object({
  url: z.string(),
});

/**
 * Task (subagent) tool input
 */
export const TaskToolInputSchema = z.object({
  subagent_type: z
    .string()
    .describe(
      'The custom droid name/identifier to run (must match an available droid; do not guess)'
    ),
  description: z
    .string()
    .describe('A short (3-5 word) description of the task (used in UI)'),
  prompt: z
    .string()
    .describe('The full task prompt for the subagent to execute'),
});

/**
 * TodoWrite tool input
 */
export const TodoWriteToolInputSchema = z.object({
  todos: z.string(),
});

/**
 * ExitSpecMode tool input
 */
export const ExitSpecModeToolInputSchema = z.object({
  plan: z.string(),
  title: z.string().optional(),
});

/**
 * Skill tool input
 */
export const SkillToolInputSchema = z.object({
  skill: z.string(),
});

/**
 * ApplyPatch tool input
 */
export const ApplyPatchToolInputSchema = z.object({
  file_path: z.string(),
  patch: z.string(),
});

/**
 * ProposeMission tool input
 */
export const ProposeMissionToolInputSchema = z.object({
  proposal: z.string(),
  title: z.string().optional(),
});

/**
 * RecommendMission tool input
 */
export const RecommendMissionToolInputSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Why this work warrants durable multi-agent Mission planning and execution.'
      ),
  })
  .strict();

// ============================================================
// Common Tool Result Schemas
// These define the shape of data returned by tools
// ============================================================

/**
 * RecommendMission tool result: whether the user accepted the recommendation
 * and the session became a Mission orchestrator.
 */
export const RecommendMissionToolResultSchema = z
  .object({
    accepted: z.boolean(),
  })
  .strict();

/**
 * Diff line for Edit/Create tool results
 */
export const DiffLineSchema = z.object({
  type: z.enum(['added', 'removed', 'unchanged', 'context']),
  content: z.string(),
  lineNumber: z
    .object({
      old: z.number().optional(),
      new: z.number().optional(),
    })
    .optional(),
});

const FileWriteResultSchema = z.object({
  success: z.literal(true),
  file_path: z.string(),
  systemReminder: z.string().optional(),
});

/** Successful Edit result persisted as JSON text. */
export const EditToolResultSchema = FileWriteResultSchema.extend({
  diffLines: filterInvalidArrayEntries(DiffLineSchema),
  linesAdded: z.number().int().nonnegative(),
  linesRemoved: z.number().int().nonnegative(),
});

/**
 * Successful Create result persisted as JSON text. A new file has nothing to
 * compare against, so its result names only the path; a Create that replaced
 * a file reports the change as an Edit does.
 */
export const CreateToolResultSchema = z.union([
  FileWriteResultSchema.extend({ diffLines: z.never().optional() }),
  EditToolResultSchema,
]);

/**
 * Common result payload for file operation tools (Edit, Create, ApplyPatch)
 */
export const FileOperationResultSchema = z.object({
  success: z.boolean().optional(),
  diff: z.string().optional(),
  diffLines: filterInvalidArrayEntries(DiffLineSchema)
    .optional()
    .catch(undefined),
  content: z.string().optional(),
  message: z.string().optional(),
  file_path: z.string().optional(),
  filePath: z.string().optional(),
});

/**
 * One file operation's outcome in a persisted ApplyPatch tool result, in
 * patch order. An entry with `error` set was not applied: ApplyPatch applies
 * hunks best-effort and reports each failed file instead of aborting the
 * whole patch.
 */
export const ApplyPatchFileChangeSchema = z.object({
  file_path: z.string(),
  display_operation: z.enum(['create', 'update', 'delete']),
  /** Destination path when the file was moved */
  moved_to: z.string().optional(),
  /** Unified diff for updates */
  diff: z.string().optional(),
  /** Full content for creates */
  content: z.string().optional(),
  systemReminder: z.string().optional(),
  /** Why this file operation was not applied */
  error: z.string().optional(),
});

/**
 * Persisted result of a successful ApplyPatch tool call. This is the shared
 * contract between the CLI executor that persists it, the model-facing
 * output transform, and the CLI/web/desktop renderers that parse it back
 * out of session history — always `safeParse` at those ingestion points.
 * At least one entry is applied; a fully failed patch persists as a tool
 * error instead.
 */
export const ApplyPatchToolResultSchema = z.object({
  success: z.literal(true),
  files: filterInvalidArrayEntries(ApplyPatchFileChangeSchema, 1),
});
