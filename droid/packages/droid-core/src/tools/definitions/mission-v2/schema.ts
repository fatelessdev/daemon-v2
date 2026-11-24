import { z } from 'zod';
import zodToJsonSchema from 'zod-to-json-schema';

import { MISSION_AGENT_TITLE_MAX_LENGTH } from '@factory/common/api/v0/missions';
import {
  DroidExecutionStatus,
  MISSION_MACHINE_LABEL_MAX_LENGTH,
  LISTENER_ITEM_MAX_LENGTH,
  MissionAgentAttentionKind,
} from '@factory/common/session';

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

/**
 * Tool inputs are fixed: the machine list lives in the workstream brief in the
 * system prompt, not in the schema, so adding a machine never changes the
 * tool block or breaks the prompt cache. This is what the model sees while
 * Listeners are off; `SpawnAgentInputSchema` adds `listenerId` and
 * `listenerItem`.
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
  })
  .strict();

export const SpawnAgentInputSchema = SpawnAgentBaseInputSchema.extend({
  listenerId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Only when the agent handles an item a listener sent you: the listenerId from that listener-item message. Omit for every other agent.'
    ),
  listenerItem: z
    .object({
      source: z
        .string()
        .trim()
        .min(1)
        .max(LISTENER_ITEM_MAX_LENGTH.source)
        .describe("The item's `source` line, such as `slack` or `linear`."),
      label: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("The item's `label` line, when it has one."),
      id: z.string().trim().min(1).max(LISTENER_ITEM_MAX_LENGTH.id),
      title: z.string().trim().min(1),
      url: z
        .string()
        .trim()
        .max(LISTENER_ITEM_MAX_LENGTH.url)
        .url()
        .refine((value) => /^https?:\/\//i.test(value), {
          message: 'url must be an http or https link',
        })
        .optional(),
      details: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("The item's details line."),
    })
    .strict()
    .optional()
    .describe(
      "With listenerId: the item this agent handles, copied from the listener-item message, so the user can see where the agent's work came from."
    ),
}).strict();
export type SpawnAgentInput = z.infer<typeof SpawnAgentInputSchema>;

let spawnAgentListenersInputJsonSchema: InputJSONSchema | undefined;

/**
 * `SpawnAgent`'s input as the model sees it while Listeners are on.
 * Converted on first read, like `createTool` does, to keep it off startup.
 */
export function getSpawnAgentListenersInputJsonSchema(): InputJSONSchema {
  spawnAgentListenersInputJsonSchema ??= zodToJsonSchema(
    SpawnAgentInputSchema
  ) as InputJSONSchema;
  return spawnAgentListenersInputJsonSchema;
}

export const SpawnAgentResultSchema = z
  .object({
    sessionId: z
      .string()
      .min(1)
      .describe(
        "The new agent's session id; address it with this in SendMessage and InterruptAgent"
      ),
  })
  .strict();
export type SpawnAgentResult = z.infer<typeof SpawnAgentResultSchema>;

export const CreateListenerInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(MISSION_AGENT_TITLE_MAX_LENGTH)
      .describe(
        'The listener\'s short name, such as "Sentry triage"; it titles the listener\'s session and names its folder.'
      ),
    goal: z
      .string()
      .trim()
      .min(1)
      .describe(
        'What the listener should achieve, in the words the user gave; the listener starts its setup interview from it.'
      ),
    target: z
      .string()
      .trim()
      .min(1)
      .max(MISSION_MACHINE_LABEL_MAX_LENGTH)
      .optional()
      .describe(
        "A machine label from the workstream brief for the listener. Omit to use the brief's default machine."
      ),
  })
  .strict();
export type CreateListenerInput = z.infer<typeof CreateListenerInputSchema>;

export const CreateListenerResultSchema = z.object({
  listenerId: z
    .string()
    .min(1)
    .describe(
      "The listener id, which is the listener's session id; pass it as listenerId to SpawnAgent for agents handling its items"
    ),
  slug: z
    .string()
    .min(1)
    .describe('The folder name under listeners/ in the shared space'),
});
export type CreateListenerResult = z.infer<typeof CreateListenerResultSchema>;

export const ListAgentsInputSchema = z
  .object({
    includeArchived: z
      .boolean()
      .optional()
      .describe(
        'Also list archived agents, marked archived: true. Omit to list only active ones.'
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
      .literal(true)
      .optional()
      .describe('Present on an archived agent, listed with includeArchived'),
  })
  .strict();
export type ListAgentsAgent = z.infer<typeof ListAgentsAgentSchema>;

export const ListAgentsResultSchema = z
  .object({
    agents: z.array(ListAgentsAgentSchema),
    archivedNote: z
      .string()
      .min(1)
      .optional()
      .describe(
        "How many archived agents the list leaves out, or why archived agents can't be listed"
      ),
  })
  .strict();
export type ListAgentsResult = z.infer<typeof ListAgentsResultSchema>;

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
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;

/** Acknowledgement only: the message is queued on the recipient; nothing waits for a reply. */
export const SendMessageResultSchema = z
  .object({
    message: z.string().min(1),
  })
  .strict();
export type SendMessageResult = z.infer<typeof SendMessageResultSchema>;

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
  title: SpawnAgentBaseInputSchema.shape.title.describe(
    "The agent's new title: the area it owns, in words a person scanning the Agents tab understands"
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
