import { z } from 'zod';
import zodToJsonSchema from 'zod-to-json-schema';

import {
  PR_AUTOFIX_DELIVERY_LIMIT_OPTIONS,
  PrAutofixDeliveryLimitChoiceSchema,
  PrAutofixDeliveryLimitSchema,
  PrAutofixUpdateTypesSchema,
} from '@factory/common/api/pr-autofix';
import { MISSION_AGENT_TITLE_MAX_LENGTH } from '@factory/common/api/v0/missions';
import { OwnedWorkKindSchema } from '@factory/common/api/v0/sessions';
import {
  DroidExecutionStatus,
  EXPERIMENTS_DIRECTORY,
  MissionAgentArchive,
  MissionAgentAttentionKind,
  TASK_FIELDS_LIMITS,
  TASK_ID_PATTERN,
  TASK_INPUT_MAX_LENGTH,
  TASK_KEY_PATTERN,
  WorkstreamTaskSchema,
  WorkstreamTaskStatus,
} from '@factory/common/session';
import { ContextPathSchema } from '@factory/droid-sdk-core/protocol/context';
import {
  AskUserCollectedAnswerSchema,
  AskUserQuestionSchema,
  ToolConfirmationOutcome,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MISSION_MACHINE_DESCRIPTION_MAX_LENGTH,
  MISSION_MACHINE_LABEL_MAX_LENGTH,
  MISSION_MACHINE_LABEL_PATTERN,
  MISSION_ORCHESTRATOR_MACHINE_LABEL,
  MissionMachineTargetKind,
  MissionRemoteMachineTargetSchema,
  normalizeMissionMachineLabel,
} from '@factory/droid-sdk-core/protocol/session';
import { MessageRole } from '@factory/droid-sdk-core/protocol/sessionV2';
import { getExperimentIdFromPath } from '@factory/utils/mission';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';

import type { InputJSONSchema } from '../../types';

/** Daemon (Hackbot ADR-0003): where a spawned agent's folder comes from. */
export const SpawnAgentIsolationSchema = z.enum([
  'shared',
  'worktree',
  'clean-clone',
]);
export type SpawnAgentIsolation = z.infer<typeof SpawnAgentIsolationSchema>;

/** An http or https URL of at most `maxLength` characters. */
function httpUrlInputSchema(maxLength: number) {
  return z
    .string()
    .trim()
    .max(maxLength)
    .url()
    .refine((value) => /^https?:\/\//i.test(value), {
      message: 'url must be an http or https link',
    });
}

export const TaskIdSchema = z
  .string()
  .trim()
  .regex(
    TASK_ID_PATTERN,
    'taskId must be a task folder name: letters, digits, - and _'
  );

/** No description: field text is prompt text, which changes only with its evals. */
const SpawnAgentTaskFields = { taskId: TaskIdSchema.optional() };

/**
 * Tool inputs are fixed: the machine list lives in the workstream brief in the
 * system prompt, not in the schema, so adding a machine never changes the
 * tool block or breaks the prompt cache. This is what the model sees while
 * workstream tasks are off; `SpawnAgentInputSchema` adds `taskId`.
 */
export const SpawnAgentBaseInputSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(MISSION_AGENT_TITLE_MAX_LENGTH)
      .describe(
        "The agent's session title: a short description of what it owns, shown to the user and as the sender label on its messages."
      ),
    prompt: z
      .string()
      .trim()
      .min(1)
      .describe(
        'The opening user message: what the agent owns and the first piece of work. The agent knows nothing else about the workstream until you tell it.'
      ),
    target: z
      .string()
      .trim()
      .min(1)
      .max(MISSION_MACHINE_LABEL_MAX_LENGTH)
      .optional()
      .describe(
        "A machine label from the workstream brief. Omit to use the brief's default machine."
      ),
    // Daemon (Hackbot ADR-0003): per-agent launch options. Every one is
    // optional and, omitted, leaves the spawn exactly as Factory's.
    model: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "A model id for this agent alone. Omit to start it on the workstream's agent model; a later change to the workstream's agent model still switches it."
      ),
    reasoningEffort: z
      .nativeEnum(ReasoningEffort)
      .optional()
      .describe(
        "Reasoning effort for this agent alone. Omit for the workstream's agent effort."
      ),
    allowedSkills: z
      .array(z.string().trim().min(1))
      .optional()
      .describe(
        'The only skill names this agent may use (an empty list allows none). Omit to give it every skill.'
      ),
    allowedTools: z
      .array(z.string().trim().min(1))
      .optional()
      .describe(
        'The only tool ids this agent may use. Omit to give it the usual tools.'
      ),
    toolExecutionMode: z
      .nativeEnum(ToolExecutionMode)
      .optional()
      .describe(
        'direct_only exposes tools directly; script_only only through Script. Omit to resolve it from the model.'
      ),
    droidShieldEnabled: z
      .boolean()
      .optional()
      .describe(
        "false turns off Droid Shield's secret scan on this agent's git commands. Omit to follow the user's setting."
      ),
    isolation: SpawnAgentIsolationSchema.optional().describe(
      "Where the agent works. shared (the default): the orchestrator's folder. worktree: a new git worktree of that repository. clean-clone: a fresh local clone of it, on this machine only."
    ),
    detachSpace: z
      .boolean()
      .optional()
      .describe(
        "true keeps the agent out of the workstream's shared folder and out of your folder. Needs isolation worktree or clean-clone (worktree when omitted)."
      ),
    maxDelegationDepth: z
      .number()
      .int()
      .min(0)
      .max(1)
      .optional()
      .describe(
        'How deep the agent may delegate: 0 takes away its Task tool; 1 (the default) lets it run subagents.'
      ),
    unattended: z
      .boolean()
      .optional()
      .describe(
        "Set true only for an agent that works with nobody watching its chat, such as a listener agent that owns a source's automation, or one started for each item it reports. It starts at High autonomy, within the organization's maximum, instead of at your level, so it does not stop on an approval nobody answers. Omit for every other agent."
      ),
  })
  .strict();

/** Every field the executor takes; the catalog advertises `taskId` only while the session has it on. */
export const SpawnAgentInputSchema =
  SpawnAgentBaseInputSchema.extend(SpawnAgentTaskFields).strict();
export type SpawnAgentInput = z.infer<typeof SpawnAgentInputSchema>;

const spawnAgentInputJsonSchemas = new Map<string, InputJSONSchema>();

/**
 * A top-level session's `taskId`. Its prompt is new and evaluated with this
 * text, unlike an orchestrator's, whose field stays undescribed.
 */
const SpawnAgentTopLevelInputSchema = SpawnAgentInputSchema.extend({
  taskId: TaskIdSchema.optional().describe(
    'The id of a task you created with CreateTask for this work. The agent gets that task in its context; omit it when no task covers the work.'
  ),
}).strict();

/**
 * `SpawnAgent`'s input as the model sees it: no `target` in a workstream
 * whose shared folder is a directory on this machine (every agent runs here),
 * and `taskId` while the session's stored workstream tasks value is on,
 * described for a top-level session.
 * Converted on first read, like `createTool` does, to keep it off startup.
 */
export function getSpawnAgentInputJsonSchema({
  oneMachine,
  taskId,
  topLevel = false,
}: {
  oneMachine: boolean;
  taskId: boolean;
  topLevel?: boolean;
}): InputJSONSchema {
  const key = `${oneMachine}:${taskId}:${topLevel}`;
  const cached = spawnAgentInputJsonSchemas.get(key);
  if (cached) return cached;

  const withTask = !taskId
    ? SpawnAgentBaseInputSchema
    : topLevel
      ? SpawnAgentTopLevelInputSchema
      : SpawnAgentInputSchema;
  const schema = zodToJsonSchema(
    oneMachine ? withTask.omit({ target: true }) : withTask
  ) as InputJSONSchema;
  spawnAgentInputJsonSchemas.set(key, schema);
  return schema;
}

export const SpawnAgentResultSchema = z.object({
  sessionId: z
    .string()
    .min(1)
    .describe(
      "The new agent's session id; address it with this in SendMessage and InterruptAgent"
    ),
  systemReminder: z
    .string()
    .optional()
    .describe(
      'Placement guidance for further agents when this computer is low on disk space.'
    ),
  watching: z
    .boolean()
    .optional()
    .describe(
      "A top-level session's agent only: whether it is on your watch list."
    ),
  watchNote: z
    .string()
    .optional()
    .describe('Why the agent could not be watched, when it could not.'),
});
export type SpawnAgentResult = z.infer<typeof SpawnAgentResultSchema>;

export const ListAgentsInputSchema = z
  .object({
    includeArchived: z
      .boolean()
      .optional()
      .describe(
        'Also list archived agents, marked archived: "computer-kept" or "computer-deleted". Omit to list only active ones.'
      ),
  })
  .strict();
export type ListAgentsInput = z.infer<typeof ListAgentsInputSchema>;

/**
 * One agent row; fields are null when unknown, except `waitingOn`, whose
 * null is a report of nothing pending: it says "unknown" when the agent's
 * prompts could not be read.
 */
const ListAgentsAgentSchema = z
  .object({
    sessionId: z.string().min(1),
    title: z.string().min(1).nullable(),
    status: z.nativeEnum(DroidExecutionStatus).nullable(),
    waitingOn: z
      .union([z.nativeEnum(MissionAgentAttentionKind), z.literal('unknown')])
      .nullable()
      .describe(
        'What the agent is blocked on until the user acts: a tool permission or a question; null when nothing is pending, "unknown" when its prompts could not be read'
      ),
    createdAt: z.number().nullable().describe('Epoch ms'),
    updatedAt: z.number().nullable().describe('Epoch ms of the last change'),
    archived: z
      .nativeEnum(MissionAgentArchive)
      .optional()
      .describe(
        'Absent while the agent is live. "computer-kept": its session was archived, and SendMessage to it restores it unless its machine was removed from the workstream. "computer-deleted": its computer was deleted, so the agent is gone and takes no messages or interrupts; spawn a replacement with SpawnAgent'
      ),
    fromLocalRoster: z
      .literal(true)
      .optional()
      .describe(
        "Set when the agent list couldn't be read and the row comes from the agents this orchestrator recorded on its own machine: status and waitingOn are unknown, and an archived agent is not marked"
      ),
    transcriptPath: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe(
        "The agent's transcript (JSONL) on this machine: its session file, or the Shared File Space's copy of it. Null when no copy is on this machine, as for an agent on another machine whose transcript is not published"
      ),
  })
  .strict();

export const ListAgentsResultSchema = z
  .object({
    agents: z.array(ListAgentsAgentSchema),
    archivedNote: z
      .string()
      .min(1)
      .optional()
      .describe('How many archived agents the list leaves out'),
    localRosterNote: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Why the agents are listed from this orchestrator's own records instead"
      ),
  })
  .strict();
export type ListAgentsResult = z.infer<typeof ListAgentsResultSchema>;

/** Most messages one ViewSession returns, so a long transcript stays bounded. */
const VIEW_SESSION_MESSAGE_LIMIT_MAX = 30;

/**
 * One piece of the user's work: a session, a workstream or a workstream
 * agent. `waitingOn` follows ListAgents: null is a report of nothing pending.
 */
const WorkItemSchema = z
  .object({
    sessionId: z.string().min(1),
    title: z.string().min(1).nullable(),
    status: z.nativeEnum(DroidExecutionStatus).nullable(),
    kind: OwnedWorkKindSchema.describe(
      '"session" for a plain session, "workstream" for a workstream orchestrator, "agent" for an agent a workstream started'
    ),
    workstreamId: z
      .string()
      .min(1)
      .nullable()
      .describe(
        "The workstream's orchestrator session id for a workstream or one of its agents; null for a plain session"
      ),
    waitingOn: z
      .union([z.nativeEnum(MissionAgentAttentionKind), z.literal('unknown')])
      .nullable()
      .describe(
        'What the session is blocked on until the user acts: a tool permission or a question; null when nothing is pending, "unknown" when it could not be read'
      ),
    createdAt: z.number().describe('Epoch ms'),
    updatedAt: z.number().describe('Epoch ms of the last change'),
    pullRequests: z
      .array(z.string().min(1))
      .optional()
      .describe('URLs of the pull requests the session opened or worked on'),
  })
  .strict();

export const ListSessionsInputSchema = z
  .object({
    cursor: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'The nextCursor of a previous ListSessions, to read the next page. Omit to start with the most recently updated work.'
      ),
    watching: z
      .boolean()
      .optional()
      .describe("true to list only the sessions you're watching"),
  })
  .strict();
export type ListSessionsInput = z.infer<typeof ListSessionsInputSchema>;

export const ListSessionsResultSchema = z
  .object({
    items: z.array(WorkItemSchema),
    nextCursor: z
      .string()
      .min(1)
      .nullable()
      .describe('Pass as cursor to read older work; null on the last page'),
  })
  .strict();
export type ListSessionsResult = z.infer<typeof ListSessionsResultSchema>;

const OwnedWorkSessionIdSchema = z
  .string()
  .trim()
  .min(1)
  .describe(
    'The session id of a session, workstream or agent ListSessions returned'
  );

export const ViewSessionInputSchema = z
  .object({
    sessionId: OwnedWorkSessionIdSchema,
    messageLimit: z
      .number()
      .int()
      .min(1)
      .max(VIEW_SESSION_MESSAGE_LIMIT_MAX)
      .optional()
      .describe(
        `How many of the latest transcript messages to return, up to ${VIEW_SESSION_MESSAGE_LIMIT_MAX}; 10 when omitted`
      ),
    cursor: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'The olderMessagesCursor of a previous ViewSession of the same session, to read further back in its transcript'
      ),
  })
  .strict();
export type ViewSessionInput = z.infer<typeof ViewSessionInputSchema>;

const WorkMessageSchema = z
  .object({
    role: z.nativeEnum(MessageRole),
    from: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Who sent a user message other than the user: a workstream agent, its orchestrator or a member of a shared session, such as [From agent "Billing fix"]'
      ),
    text: z.string().describe('The message text, cut short when long'),
    toolCalls: z
      .array(z.string().min(1))
      .optional()
      .describe('Names of the tools the message called'),
    truncated: z
      .literal(true)
      .optional()
      .describe('Set when the text was cut short'),
    createdAt: z.number().describe('Epoch ms'),
  })
  .strict();

/** A permission prompt or question a session waits on, as ViewSession shows it. */
const PendingPromptSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('permission'),
      requestId: z.string().min(1).describe('Pass to AnswerPrompt'),
      toolCalls: z
        .array(
          z
            .object({
              toolName: z.string().min(1),
              input: z
                .string()
                .describe('The tool input as JSON, cut short when long'),
            })
            .strict()
        )
        .describe('The tool calls the session asks permission for'),
      options: z
        .array(
          z
            .object({
              value: z.string().min(1).describe('Pass as selectedOption'),
              label: z.string(),
            })
            .strict()
        )
        .describe('The answers AnswerPrompt accepts for this prompt'),
    })
    .strict(),
  z
    .object({
      type: z.literal('ask-user'),
      requestId: z.string().min(1).describe('Pass to AnswerPrompt'),
      questions: z.array(
        z
          .object({
            index: z.number().int(),
            question: z.string(),
            context: AskUserQuestionSchema.shape.context
              .removeCatch()
              .describe(
                'Why the question is asked and what the choice affects'
              ),
            options: AskUserQuestionSchema.shape.options,
            optionDescriptions:
              AskUserQuestionSchema.shape.optionDescriptions.describe(
                'What choosing each option means, in the order of options'
              ),
            multiSelect: AskUserQuestionSchema.shape.multiSelect,
          })
          .strict()
      ),
    })
    .strict(),
]);

export const ViewSessionResultSchema = z
  .object({
    work: WorkItemSchema,
    artifacts: z
      .array(
        z
          .object({
            kind: z.string().min(1),
            url: z.string().min(1),
            title: z.string().min(1).optional(),
          })
          .strict()
      )
      .describe(
        'Issues, documents and other records the session worked on, besides its pull requests'
      ),
    messages: z
      .array(WorkMessageSchema)
      .describe('The latest transcript messages, oldest first'),
    olderMessagesCursor: z
      .string()
      .min(1)
      .nullable()
      .describe(
        'Pass as cursor to read the messages before these; null when there are none'
      ),
    transcriptNote: z
      .string()
      .min(1)
      .optional()
      .describe('Why the transcript is missing or incomplete, when it is'),
    pendingPrompts: z
      .array(PendingPromptSchema)
      .optional()
      .describe(
        'The permission prompts and questions the session is waiting on, read from its computer only while it waits on one.'
      ),
    pendingPromptsNote: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Why the session's pending prompts couldn't be read, when they couldn't"
      ),
    drivenDirectly: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "true when a person, not you, sent its latest human message: the user is driving it directly. null when its synced messages couldn't be read; absent when they do not say."
      ),
  })
  .strict();
export type ViewSessionResult = z.infer<typeof ViewSessionResultSchema>;

const StartWatchSchema = z
  .boolean()
  .optional()
  .describe(
    'false to skip hearing when it finishes a turn or waits on a prompt. Omit to watch it.'
  );

export const StartSessionInputSchema = z
  .object({
    prompt: z
      .string()
      .trim()
      .min(1)
      .describe(
        'The opening message: the task, the repository, the constraints and what done looks like. The session knows nothing else about the request.'
      ),
    title: z
      .string()
      .trim()
      .min(1)
      .max(MISSION_AGENT_TITLE_MAX_LENGTH)
      .optional()
      .describe('A short title for the session. Omit to let it title itself.'),
    computerId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "The id of one of the user's computers to start on. Omit to start on this computer."
      ),
    workingDirectory: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "The folder to start in on that computer, such as a repository checkout. Omit to inherit this session's folder on this computer, or use the default folder on a different computer."
      ),
    watch: StartWatchSchema,
  })
  .strict();
export type StartSessionInput = z.infer<typeof StartSessionInputSchema>;

export const StartedWorkResultSchema = z
  .object({
    sessionId: z
      .string()
      .min(1)
      .describe(
        'The new session id; ListSessions and ViewSession find it by this'
      ),
    computerId: z
      .string()
      .min(1)
      .nullable()
      .describe('The computer it runs on, or null when this one has no id'),
    watching: z
      .boolean()
      .describe(
        'Whether you hear when it finishes a turn or waits on a prompt'
      ),
    watchNote: z
      .string()
      .min(1)
      .optional()
      .describe("Why it isn't watched though you asked, when it isn't"),
  })
  .strict();
export type StartedWorkResult = z.infer<typeof StartedWorkResultSchema>;

const StartWorkstreamMachineSchema = z
  .object({
    label: z
      .string()
      .trim()
      .min(1)
      .max(MISSION_MACHINE_LABEL_MAX_LENGTH)
      .regex(
        MISSION_MACHINE_LABEL_PATTERN,
        'A label holds letters, digits, spaces, "_", "." or "-", starting with a letter or digit'
      )
      .describe(
        'The name the orchestrator uses to place agents on this machine, such as "api-box"'
      ),
    target: z
      .discriminatedUnion('kind', [
        MissionRemoteMachineTargetSchema.options[0].extend({
          computerId: z
            .string()
            .trim()
            .min(1)
            .describe("The id of one of the user's computers"),
        }),
        MissionRemoteMachineTargetSchema.options[1].extend({
          templateId: z
            .string()
            .trim()
            .min(1)
            .describe(
              'The id of a Factory Environment that gets a fresh computer for each agent'
            ),
        }),
      ])
      .describe("Where this machine's agents run"),
    description: z
      .string()
      .trim()
      .min(1)
      .max(MISSION_MACHINE_DESCRIPTION_MAX_LENGTH)
      .optional()
      .describe('What is on the machine and what it is for'),
  })
  .strict();

export const StartWorkstreamInputSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(MISSION_AGENT_TITLE_MAX_LENGTH)
      .describe("The workstream's name, shown to the user"),
    brief: z
      .string()
      .trim()
      .min(1)
      .describe(
        "The orchestrator's opening message: the goal, the repositories, the constraints, how to split the work and what done looks like."
      ),
    // Only an existing computer for now; a template branch can join this
    // later as a discriminated union without changing the computer shape.
    target: z
      .object({
        kind: z.literal(MissionMachineTargetKind.Computer),
        computerId: StartSessionInputSchema.shape.computerId.describe(
          "The id of one of the user's computers to run the orchestrator on. Omit to run it on this computer."
        ),
        workingDirectory: StartSessionInputSchema.shape.workingDirectory,
      })
      .strict()
      .optional()
      .describe(
        "Where the orchestrator runs. Omit to run it on this computer in this session's folder."
      ),
    machines: z
      .array(StartWorkstreamMachineSchema)
      .min(1)
      .optional()
      .describe(
        "Other machines the orchestrator may run agents on. Omit to run every agent on the orchestrator's computer."
      ),
    watch: StartWatchSchema,
  })
  .strict()
  .superRefine(({ machines = [] }, ctx) => {
    const reserved = normalizeMissionMachineLabel(
      MISSION_ORCHESTRATOR_MACHINE_LABEL
    );
    const seen = new Set<string>();
    machines.forEach(({ label }, index) => {
      const normalized = normalizeMissionMachineLabel(label);
      if (normalized === reserved || seen.has(normalized)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['machines', index, 'label'],
          message:
            normalized === reserved
              ? `"${label}" is reserved for the orchestrator's own computer`
              : `"${label}" is already used; labels are compared ignoring case`,
        });
      }
      seen.add(normalized);
    });
  });
export type StartWorkstreamInput = z.infer<typeof StartWorkstreamInputSchema>;

const UserRequestedSchema = z
  .literal(true)
  .optional()
  .describe(
    "true only after a call was refused because the user drives the session directly or its driver couldn't be read, and the user asked for this exact action"
  );

export const MessageSessionInputSchema = z
  .object({
    sessionId: OwnedWorkSessionIdSchema,
    message: z.string().trim().min(1).describe('The message'),
    userRequested: UserRequestedSchema,
  })
  .strict();
export type MessageSessionInput = z.infer<typeof MessageSessionInputSchema>;

export const MessageSessionResultSchema = z
  .object({
    sessionId: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();
export type MessageSessionResult = z.infer<typeof MessageSessionResultSchema>;

export const AnswerPromptInputSchema = z
  .object({
    sessionId: OwnedWorkSessionIdSchema,
    requestId: z
      .string()
      .trim()
      .min(1)
      .describe(
        "The requestId of a pending prompt, from a watch update or ViewSession's pendingPrompts"
      ),
    selectedOption: z
      .nativeEnum(ToolConfirmationOutcome)
      .optional()
      .describe(
        "For a permission prompt: one of the prompt's options[].value, other than a proceed_auto_run one, which changes the session's autonomy"
      ),
    answers: z
      .array(
        AskUserCollectedAnswerSchema.omit({ question: true })
          .extend({
            index: z.number().int().describe("The question's index"),
            answer: z
              .string()
              .trim()
              .min(1)
              .describe(
                'The chosen option, several joined with ", " for a multi-select question, or free text'
              ),
          })
          .strict()
      )
      .min(1)
      .optional()
      .describe('For questions: exactly one answer per question'),
    cancelled: z
      .literal(true)
      .optional()
      .describe('For questions: dismiss them without answering'),
    userRequested: UserRequestedSchema,
  })
  .strict()
  .refine(
    ({ selectedOption, answers, cancelled }) =>
      [selectedOption, answers, cancelled].filter(
        (value) => value !== undefined
      ).length === 1,
    { message: 'Give exactly one of selectedOption, answers and cancelled' }
  );
export type AnswerPromptInput = z.infer<typeof AnswerPromptInputSchema>;

export const AnswerPromptResultSchema = z
  .object({
    sessionId: z.string().min(1),
    requestId: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();
export type AnswerPromptResult = z.infer<typeof AnswerPromptResultSchema>;

export const WatchInputSchema = z
  .object({ sessionId: OwnedWorkSessionIdSchema })
  .strict();
export type WatchInput = z.infer<typeof WatchInputSchema>;

export const WatchResultSchema = z
  .object({
    sessionId: z.string().min(1),
    changed: z.boolean().describe('false when the watch list already said so'),
    message: z.string().min(1),
  })
  .strict();
export type WatchResult = z.infer<typeof WatchResultSchema>;

export const SendMessageInputSchema = z
  .object({
    sessionId: z
      .string()
      .trim()
      .min(1)
      .describe(
        "The recipient's session id: an agent's session id, or the orchestrator's"
      ),
    message: z.string().trim().min(1).describe('The message'),
  })
  .strict();

/**
 * The widest `SendMessage` input, which every call is validated against;
 * the executor refuses `taskId` from an agent.
 */
export const SendMessageOrchestratorInputSchema =
  SendMessageInputSchema.extend(SpawnAgentTaskFields).strict();
export type SendMessageInput = z.infer<
  typeof SendMessageOrchestratorInputSchema
>;

let sendMessageOrchestratorInputJsonSchema: InputJSONSchema | undefined;

/**
 * The orchestrator's `SendMessage` input while the session's stored
 * workstream tasks value is on. Agents keep `SendMessageInputSchema`, so
 * they all share one cached prompt prefix.
 */
export function getSendMessageOrchestratorInputJsonSchema(): InputJSONSchema {
  sendMessageOrchestratorInputJsonSchema ??= zodToJsonSchema(
    SendMessageOrchestratorInputSchema
  ) as InputJSONSchema;
  return sendMessageOrchestratorInputJsonSchema;
}

/** Acknowledgement only: the message is queued on the recipient; nothing waits for a reply. */
export const SendMessageResultSchema = z
  .object({
    sessionId: z
      .string()
      .min(1)
      .describe('The session the message was delivered to'),
    message: z.string().min(1),
  })
  .strict();
export type SendMessageResult = z.infer<typeof SendMessageResultSchema>;

/** MessageUser's input as it is advertised. */
export const MessageUserLlmInputSchema = z
  .object({
    text: z.string().trim().min(1).describe('The message, in Markdown'),
    threadId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'The id of the thread this post belongs in: the thread= value of the message that caused it, a threadId an earlier call returned, or the messageId of a top-level post you made; omit only for a top-level post nothing in the chat caused, or the title that opens a thread for a piece of work'
      ),
  })
  .strict();

/**
 * What MessageUser accepts beyond what it advertises: a blank `threadId`,
 * which names no thread, as it does on AskUser and RequestAttention. Models
 * send `""` for a top-level post, and refusing it costs a second call for
 * the same post.
 */
export const MessageUserInputSchema = MessageUserLlmInputSchema.extend({
  threadId: z.string().trim().optional(),
}).strict();
export type MessageUserInput = z.infer<typeof MessageUserInputSchema>;

export const MessageUserResultSchema = z
  .object({
    messageId: z.string().min(1),
    threadId: z.string().min(1).optional(),
  })
  .strict();
export type MessageUserResult = z.infer<typeof MessageUserResultSchema>;

export const InterruptAgentInputSchema = z
  .object({
    sessionId: z.string().trim().min(1).describe("The agent's session id"),
  })
  .strict();
export type InterruptAgentInput = z.infer<typeof InterruptAgentInputSchema>;

export const InterruptAgentResultSchema = z
  .object({
    sessionId: z.string().min(1),
    message: z
      .string()
      .min(1)
      .optional()
      .describe('Set when the agent was already idle, with nothing to stop'),
  })
  .strict();
export type InterruptAgentResult = z.infer<typeof InterruptAgentResultSchema>;

export const RenameAgentInputSchema = InterruptAgentInputSchema.extend({
  title: SpawnAgentInputSchema.shape.title.describe(
    "The agent's new title: the work it owns, in words a person scanning the Agents tab understands"
  ),
}).strict();
export type RenameAgentInput = z.infer<typeof RenameAgentInputSchema>;

export const RenameAgentResultSchema = z
  .object({
    sessionId: z.string().min(1),
    title: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();
export type RenameAgentResult = z.infer<typeof RenameAgentResultSchema>;

export const ArchiveAgentResultSchema = z
  .object({
    sessionId: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();
export type ArchiveAgentResult = z.infer<typeof ArchiveAgentResultSchema>;

export const SetPrAutofixInputSchema = z
  .object({
    prUrl: z
      .string()
      .trim()
      .url()
      .describe('The pull request or merge request URL'),
    enabled: z
      .boolean()
      .describe(
        "True turns PR auto-fix on, so the PR's failed checks, reviews and merge conflicts are sent to the agent that opened or worked on it; false stops them"
      ),
  })
  .strict();
export type SetPrAutofixInput = z.infer<typeof SetPrAutofixInputSchema>;

export const SetPrAutofixResultSchema = z
  .object({
    prUrl: z.string().min(1),
    /** The agent session the PR's updates go to; absent when they go to none. */
    sessionId: z.string().min(1).optional(),
    enabled: z.boolean(),
    /** The PR reached its delivery limit and sends nothing until turned on again. */
    paused: z.boolean(),
    message: z.string().min(1),
  })
  .strict();
export type SetPrAutofixResult = z.infer<typeof SetPrAutofixResultSchema>;

const { shape: updateTypes } = PrAutofixUpdateTypesSchema;
const PrAutofixUpdateTypesInputSchema = PrAutofixUpdateTypesSchema.extend({
  failedChecks: updateTypes.failedChecks.describe('Failed required checks'),
  nonRequiredChecks: updateTypes.nonRequiredChecks.describe(
    'Also failed checks that are not required; applies only with failedChecks'
  ),
  reviewsAndComments: updateTypes.reviewsAndComments.describe(
    'Reviews and comments from people'
  ),
  botComments: updateTypes.botComments.describe(
    'Also reviews and comments from bots; applies only with reviewsAndComments'
  ),
  mergeConflicts: updateTypes.mergeConflicts.describe(
    'Merge conflicts with the base branch'
  ),
})
  .partial()
  .strict();

const WORKSTREAM_DEFAULT_NOTE =
  "null goes back to the user's own default; omit to leave it unchanged.";

export const SetWorkstreamPrAutofixInputSchema = z
  .object({
    enabled: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        `Whether PRs the workstream's agents open from now on start with auto-fix on. PRs already open keep their own setting. ${WORKSTREAM_DEFAULT_NOTE}`
      ),
    deliveryLimit: PrAutofixDeliveryLimitChoiceSchema.nullable()
      .optional()
      .describe(
        `How many updates each of the workstream's PRs sends before auto-fix pauses it, for PRs already open too. One of ${PR_AUTOFIX_DELIVERY_LIMIT_OPTIONS.join(', ')}. ${WORKSTREAM_DEFAULT_NOTE}`
      ),
    updateTypes: PrAutofixUpdateTypesInputSchema.nullable()
      .optional()
      .describe(
        `Which updates the workstream's PRs send, for PRs already open too. Fields left out keep their current value. ${WORKSTREAM_DEFAULT_NOTE}`
      ),
    includeDraftPrs: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        `Whether draft PRs the workstream's agents open start with auto-fix on; when false, a draft starts off and auto-fix turns on once it is marked ready for review. ${WORKSTREAM_DEFAULT_NOTE}`
      ),
  })
  .strict();
export type SetWorkstreamPrAutofixInput = z.infer<
  typeof SetWorkstreamPrAutofixInputSchema
>;

/**
 * Each setting as it now applies, and the workstream's own choice for it;
 * a null choice follows the user's default. An effective value is absent
 * when the server does not report it.
 */
export const SetWorkstreamPrAutofixResultSchema = z
  .object({
    enabled: z.boolean(),
    enabledOverride: z.boolean().nullable(),
    deliveryLimit: PrAutofixDeliveryLimitSchema.optional(),
    deliveryLimitOverride: PrAutofixDeliveryLimitSchema.nullable(),
    updateTypes: PrAutofixUpdateTypesSchema.optional(),
    updateTypesOverride: PrAutofixUpdateTypesSchema.nullable(),
    includeDraftPrs: z.boolean().optional(),
    includeDraftPrsOverride: z.boolean().nullable(),
    message: z.string().min(1),
  })
  .strict();
export type SetWorkstreamPrAutofixResult = z.infer<
  typeof SetWorkstreamPrAutofixResultSchema
>;
const TaskIdInputSchema = TaskIdSchema.describe(
  'The task id, which is also its folder under tasks/ in the Shared File Space'
);

const TaskStatusInputSchema = z
  .nativeEnum(WorkstreamTaskStatus)
  .describe('todo, in_progress, in_review, done or canceled');

const TaskTitleInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(TASK_INPUT_MAX_LENGTH.title)
  .describe('A short description of the work, shown to the user');

const TaskNotesInputSchema = z.string().trim().max(TASK_INPUT_MAX_LENGTH.notes);

const TASK_KEY_RULE =
  'a letter or digit, then up to 63 letters, digits, _ or -';

const TaskStageInputSchema = z
  .string()
  .regex(TASK_KEY_PATTERN, { message: `must be ${TASK_KEY_RULE}` });

const TaskFieldValueInputOptions = [
  z.string().max(TASK_FIELDS_LIMITS.text),
  z.number().finite(),
  z.boolean(),
  z
    .array(z.string().max(TASK_FIELDS_LIMITS.listItem))
    .max(TASK_FIELDS_LIMITS.listItems),
] as const;

const TASK_FIELDS_RULE = `up to ${TASK_FIELDS_LIMITS.keys} names, each ${TASK_KEY_RULE}, with each value a string (up to ${TASK_FIELDS_LIMITS.text} characters), a number, a boolean, or a list of up to ${TASK_FIELDS_LIMITS.listItems} strings (up to ${TASK_FIELDS_LIMITS.listItem} characters each), and up to ${TASK_FIELDS_LIMITS.bytes / 1024} KiB as JSON in all`;

/**
 * A task's fields by name. Names are checked in a refinement rather than a
 * record key schema, so the schema advertised to models stays a plain object
 * of values and states the name rule in its description.
 */
function taskFieldsInputSchema<Value extends z.ZodTypeAny>(value: Value) {
  return z.record(z.string(), value).superRefine((fields, context) => {
    const names = Object.keys(fields);
    for (const name of names) {
      if (!TASK_KEY_PATTERN.test(name)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [name],
          message: `field names must be ${TASK_KEY_RULE}`,
        });
      }
    }
    if (names.length > TASK_FIELDS_LIMITS.keys) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `at most ${TASK_FIELDS_LIMITS.keys} fields`,
      });
    }
  });
}

const HttpUrlInputSchema = httpUrlInputSchema(TASK_INPUT_MAX_LENGTH.url);

const LinkLabelInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(TASK_INPUT_MAX_LENGTH.linkLabel)
  .optional()
  .describe('A short name for the link, such as Plan or Review');

const TaskLinkBaseInputOptions = [
  z
    .object({
      session_id: z
        .string()
        .trim()
        .min(1)
        .describe("A workstream agent's session id"),
    })
    .strict(),
  z.object({ pr_url: HttpUrlInputSchema }).strict(),
  z
    .object({
      document: z
        .object({
          path: ContextPathSchema.describe(
            'A file in the Shared File Space, such as tasks/<id>/plan.md'
          ),
          label: LinkLabelInputSchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      url: z
        .object({ url: HttpUrlInputSchema, label: LinkLabelInputSchema })
        .strict(),
    })
    .strict(),
] as const;

/** What the model sees while the Workstreams Autoresearch flag is off. */
const TaskLinkBaseInputSchema = z
  .union(TaskLinkBaseInputOptions)
  .describe(
    "One of { session_id } for an agent on the task, { pr_url } for a pull request that does this task's work, { document: { path, label? } } for a file in the Shared File Space, or { url: { url, label? } } for any other page, such as the issue or thread that prompted the task"
  );

const TaskLinkInputSchema = z
  .union([
    ...TaskLinkBaseInputOptions,
    z
      .object({
        experiment: z
          .object({
            path: ContextPathSchema.refine(
              (path) => getExperimentIdFromPath(path) !== undefined,
              {
                message: `path must name an experiment file, ${EXPERIMENTS_DIRECTORY}/<task-id>/<id>.json or ${EXPERIMENTS_DIRECTORY}/<id>.json`,
              }
            ).describe(
              `An experiment file you already wrote in the Shared File Space, such as ${EXPERIMENTS_DIRECTORY}/task-1/E-06.json`
            ),
            label: LinkLabelInputSchema,
          })
          .strict(),
      })
      .strict(),
  ])
  .describe(
    `One of { session_id } for an agent on the task, { pr_url } for a pull request that does this task's work, { document: { path, label? } } for a file in the Shared File Space, { url: { url, label? } } for any other page, such as the issue or thread that prompted the task, or { experiment: { path, label? } } for an experiment of an autoresearch run, kept in ${EXPERIMENTS_DIRECTORY}/<task-id>/`
  );

/**
 * A link to remove, matched by its session id, pull request URL, document
 * path, URL or experiment path whatever its label. Values are not validated,
 * so a malformed link written by hand can still be removed.
 */
const RequiredString = z.string().trim().min(1);
const TaskLinkRemovalBaseInputOptions = [
  z.object({ session_id: RequiredString }).strict(),
  z.object({ pr_url: RequiredString }).strict(),
  z
    .object({
      document: z
        // Kept as written: the shared space allows spaces at the ends of a
        // file name, so trimming could name a different document.
        .object({ path: z.string().min(1), label: z.string().optional() })
        .strict(),
    })
    .strict(),
  z
    .object({
      url: z
        .object({ url: RequiredString, label: z.string().optional() })
        .strict(),
    })
    .strict(),
] as const;
const TaskLinkRemovalInputSchema = z.union([
  ...TaskLinkRemovalBaseInputOptions,
  z
    .object({
      experiment: z
        .object({ path: z.string().min(1), label: z.string().optional() })
        .strict(),
    })
    .strict(),
]);

/**
 * CreateTask's input while the Workstreams Autoresearch flag is off: no
 * experiment links. `CreateTaskInputSchema` adds them, and every call is
 * validated against it whatever the flag.
 */
export const CreateTaskBaseInputSchema = z
  .object({
    title: TaskTitleInputSchema,
    notes: TaskNotesInputSchema.optional().describe(
      'Brief notes about the work to be done and the goal/deliverable. Notes are read as markdown, so put a blank line between paragraphs and one newline between list items'
    ),
    status: TaskStatusInputSchema.optional().describe(
      'The starting status; omit for todo'
    ),
    stage: TaskStageInputSchema.optional().describe(
      'The step of the work the task is at, such as triage or review'
    ),
    fields: taskFieldsInputSchema(z.union(TaskFieldValueInputOptions))
      .optional()
      .describe(
        `Facts about the task that the workstream charts, such as { "priority": "p1", "repo": "acme/api", "flaky": true }: ${TASK_FIELDS_RULE}`
      ),
    links: z.array(TaskLinkBaseInputSchema).optional(),
  })
  .strict();

export const CreateTaskInputSchema = CreateTaskBaseInputSchema.extend({
  links: z.array(TaskLinkInputSchema).optional(),
}).strict();
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;

export const ReadTaskInputSchema = z
  .object({ taskId: TaskIdInputSchema })
  .strict();
export type ReadTaskInput = z.infer<typeof ReadTaskInputSchema>;

/** UpdateTask's input while the Workstreams Autoresearch flag is off. */
export const UpdateTaskBaseInputSchema = z
  .object({
    taskId: TaskIdInputSchema,
    title: TaskTitleInputSchema.optional(),
    notes: TaskNotesInputSchema.optional().describe(
      "Replaces the task's notes; an empty string clears them. Notes are read as markdown, so put a blank line between paragraphs and one newline between list items"
    ),
    status: TaskStatusInputSchema.optional(),
    stage: TaskStageInputSchema.nullable()
      .optional()
      .describe(
        'The step of the work the task is at, such as triage or review; null removes it. A stage never changes the status: send status in the same call when it should change too'
      ),
    fields: taskFieldsInputSchema(
      z.union([...TaskFieldValueInputOptions, z.null()])
    )
      .optional()
      .describe(
        `Merged into the task's fields by name: a name you pass sets that value, null removes it, and names you omit stay. The task keeps ${TASK_FIELDS_RULE}`
      ),
    addLinks: z.array(TaskLinkBaseInputSchema).optional(),
    removeLinks: z
      .array(z.union(TaskLinkRemovalBaseInputOptions))
      .optional()
      .describe(
        'Links to remove, matched by session id, pull request URL, document path or URL, whatever their label'
      ),
  })
  .strict();

export const UpdateTaskInputSchema = UpdateTaskBaseInputSchema.extend({
  addLinks: z.array(TaskLinkInputSchema).optional(),
  removeLinks: z
    .array(TaskLinkRemovalInputSchema)
    .optional()
    .describe(
      'Links to remove, matched by session id, pull request URL, document path, URL or experiment path, whatever their label'
    ),
}).strict();
export type UpdateTaskInput = z.infer<typeof UpdateTaskInputSchema>;

let createTaskExperimentInputJsonSchema: InputJSONSchema | undefined;
let updateTaskExperimentInputJsonSchema: InputJSONSchema | undefined;

/** CreateTask's input as the model sees it while the Workstreams Autoresearch flag is on. */
export function getCreateTaskExperimentInputJsonSchema(): InputJSONSchema {
  createTaskExperimentInputJsonSchema ??= zodToJsonSchema(
    CreateTaskInputSchema
  ) as InputJSONSchema;
  return createTaskExperimentInputJsonSchema;
}

/** UpdateTask's input as the model sees it while the Workstreams Autoresearch flag is on. */
export function getUpdateTaskExperimentInputJsonSchema(): InputJSONSchema {
  updateTaskExperimentInputJsonSchema ??= zodToJsonSchema(
    UpdateTaskInputSchema
  ) as InputJSONSchema;
  return updateTaskExperimentInputJsonSchema;
}

export const DeleteTaskInputSchema = ReadTaskInputSchema;
export type DeleteTaskInput = ReadTaskInput;

/**
 * A task as the task tools return it. The status history stays in the file
 * for the app to read, so a tool result does not grow with every change.
 */
const TaskResultTaskSchema = WorkstreamTaskSchema.omit({
  status_history: true,
});

export const TaskResultSchema = z.object({ task: TaskResultTaskSchema });
export type TaskResult = z.infer<typeof TaskResultSchema>;

export const DeleteTaskResultSchema = z
  .object({
    taskId: z.string().min(1),
    deletedPaths: z
      .array(z.string().min(1))
      .describe("The task's files removed from the Shared File Space"),
  })
  .strict();
export type DeleteTaskResult = z.infer<typeof DeleteTaskResultSchema>;

export const ListTasksInputSchema = z
  .object({
    statuses: z
      .array(z.nativeEnum(WorkstreamTaskStatus))
      .min(1)
      .optional()
      .describe(
        'Only tasks in these statuses, such as ["todo", "in_progress"]; omit for every task'
      ),
  })
  .strict();
export type ListTasksInput = z.infer<typeof ListTasksInputSchema>;

export const ListTasksResultSchema = z.object({
  tasks: z
    .array(TaskResultTaskSchema)
    .describe('The tasks as stored, oldest first'),
  unreadable: z
    .array(
      z.object({
        path: z.string().min(1),
        reason: z.string().min(1),
      })
    )
    .optional()
    .describe('Task files that could not be read as tasks, and why'),
});
export type ListTasksResult = z.infer<typeof ListTasksResultSchema>;

/** RequestAttention's input as every session is advertised it. */
export const RequestAttentionLlmInputSchema = z
  .object({
    note: z
      .string()
      .trim()
      .min(1)
      .describe('One line telling the human why you want their attention'),
    target: z
      .string()
      .trim()
      .min(1)
      .describe(
        'What to look at: a document:// URI naming a file in the shared folder by its path, optionally at a heading, such as document://specs/checkout-plan.md#data-migration'
      ),
  })
  .strict();

/**
 * `threadId` is the thread a request shows in. It is advertised only to an
 * orchestrator that posts in threads, so the advertised schema leaves it
 * out. One schema validates every session's calls, so it passes validation
 * everywhere; the executor drops it for a session that was not offered it.
 */
export const RequestAttentionInputSchema =
  RequestAttentionLlmInputSchema.extend({
    threadId: z.string().trim().optional(),
  }).strict();
export type RequestAttentionInput = z.infer<typeof RequestAttentionInputSchema>;

export const RequestAttentionResultSchema = z.object({
  path: z.string().min(1).describe("The file's path in the shared folder"),
  heading: z
    .object({ slug: z.string().min(1), text: z.string() })
    .nullable()
    .describe('The heading the request points at, or null for the top'),
  headings: z
    .array(z.string())
    .optional()
    .describe(
      "Set when the target's heading is not in the file: the slugs of the headings it has, so you can retry with one"
    ),
  threadId: z
    .string()
    .min(1)
    .optional()
    .describe('The id of the thread the request shows in, when it named one'),
});
export type RequestAttentionResult = z.infer<
  typeof RequestAttentionResultSchema
>;
