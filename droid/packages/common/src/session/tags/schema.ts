import { z } from 'zod';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { MissionV2SessionKind } from '@factory/droid-sdk-core/protocol/session';

import {
  MISSION_MACHINE_DESCRIPTION_MAX_LENGTH,
  MISSION_MACHINE_LABEL_MAX_LENGTH,
  MISSION_MACHINE_LABEL_PATTERN,
} from './constants';
import { MissionMachineTargetKind } from './enums';
import { ListenerItemSchema } from '../listeners/schema';

const MissionLocalMachineTargetSchema = z
  .object({ kind: z.literal(MissionMachineTargetKind.Local) })
  .strict();
const MissionComputerMachineTargetSchema = z
  .object({
    kind: z.literal(MissionMachineTargetKind.Computer),
    computerId: z.string().min(1),
  })
  .strict();
const MissionTemplateMachineTargetSchema = z
  .object({
    kind: z.literal(MissionMachineTargetKind.Template),
    templateId: z.string().min(1),
  })
  .strict();

/**
 * Targets that exist independently of the device the wizard runs on, so they
 * can be saved as a user's defaults and reused from any device. `Local` is
 * excluded because it only means something on the device that wrote it.
 */
export const MissionRemoteMachineTargetSchema = z.discriminatedUnion('kind', [
  MissionComputerMachineTargetSchema,
  MissionTemplateMachineTargetSchema,
]);
export type MissionRemoteMachineTarget = z.infer<
  typeof MissionRemoteMachineTargetSchema
>;

const MissionMachineTargetSchema = z.discriminatedUnion('kind', [
  MissionLocalMachineTargetSchema,
  MissionComputerMachineTargetSchema,
  MissionTemplateMachineTargetSchema,
]);
export type MissionMachineTarget = z.infer<typeof MissionMachineTargetSchema>;

/**
 * Shape check only. Uniqueness and the reserved
 * `MISSION_ORCHESTRATOR_MACHINE_LABEL` are guaranteed by the writer that
 * derives labels at mission start (`newMissionMachineLabel`), not by the
 * stored tag, so older missions keep parsing.
 */
const MissionMachineLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(MISSION_MACHINE_LABEL_MAX_LENGTH)
  .regex(MISSION_MACHINE_LABEL_PATTERN);

/**
 * One machine the orchestrator may run agents on, as configured in the mission
 * wizard. The label is what the model passes as `target`; the description is
 * what it reads in the mission brief to choose.
 */
const MissionMachineSchema = z
  .object({
    label: MissionMachineLabelSchema,
    target: MissionMachineTargetSchema,
    description: z
      .string()
      .trim()
      .max(MISSION_MACHINE_DESCRIPTION_MAX_LENGTH)
      .optional(),
  })
  .strict();
export type MissionMachine = z.infer<typeof MissionMachineSchema>;

const MissionMachinesSchema = z.array(MissionMachineSchema);

// Session tag metadata is `Record<string, string>` on the wire (see
// SessionTagSchema), and that shape is what the daemon protocol, Firestore
// documents and Prem's JSONB tag filters all store. A value that is an object
// or array, such as the machine list or a listener item agent's source item, is
// carried as one JSON-encoded string and decoded here; a malformed value
// becomes a Zod issue rather than a thrown parse error.
function jsonEncodedTagValueSchema(field: string) {
  return z.string().transform((value, ctx): unknown => {
    try {
      return JSON.parse(value);
      // eslint-disable-next-line factory/require-catch-handling -- malformed tag JSON is expected input from older writers and surfaces as a Zod issue with the parse error attached
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${field} is not valid JSON`,
        params: { cause: error },
      });
      return z.NEVER;
    }
  });
}

const MissionMachinesFromTagSchema = jsonEncodedTagValueSchema('machines').pipe(
  MissionMachinesSchema
);

const ListenerItemFromTagSchema =
  jsonEncodedTagValueSchema('listenerItem').pipe(ListenerItemSchema);

/**
 * Tag metadata is strings on the wire, so Ledger arrives as "true". Any other
 * value reads as off rather than failing the whole mission identity.
 */
const MissionV2LedgerFromTagSchema = z
  .union([z.literal(true), z.literal('true')])
  .transform((): true => true)
  .optional()
  .catch(undefined);

const MissionV2SessionTagMetadataBaseSchema = z.object({
  /** The orchestrator's session id, shared by every session in the mission. */
  missionId: z.string().min(1),
});

/**
 * Model and reasoning effort for the mission's agents, chosen in the
 * mission's settings and kept on the orchestrator's tag. `SpawnAgent` starts
 * each agent on them, and a running agent reads them from that tag at the
 * start of its next turn. Absent means each agent starts on its machine's
 * default model and effort, and running agents keep theirs.
 */
const MissionV2AgentModelSettingsSchema = z.object({
  // A blank or malformed model reads as unset, as an unknown effort does
  // below: an unusable optional setting must not cost the mission its
  // identity. The writer trims and drops blanks.
  agentModel: z.string().trim().min(1).optional().catch(undefined),
  // An effort this build does not know yet reads as unset rather than
  // failing the whole mission identity on an older reader.
  agentReasoningEffort: z
    .nativeEnum(ReasoningEffort)
    .optional()
    .catch(undefined),
});
export type MissionV2AgentModelSettings = z.infer<
  typeof MissionV2AgentModelSettingsSchema
>;

/**
 * Structured metadata on the `mission-v2` session tag. Tag metadata is a
 * string record on the wire, so parse with this schema instead of reading
 * keys directly. Unknown keys are ignored, which lets older fields ride along
 * until their readers are gone.
 *
 * The mission title, an agent's title, and the session's visibility are not
 * here: all are ordinary session fields (`title`, `privacyLevel`).
 */
export const MissionV2SessionTagMetadataSchema = z.discriminatedUnion('kind', [
  MissionV2SessionTagMetadataBaseSchema.extend({
    kind: z.literal(MissionV2SessionKind.Orchestrator),
    /**
     * Machines the orchestrator may run agents on, from the wizard. Absent on
     * a mission that runs on the orchestrator's machine only.
     */
    machines: MissionMachinesFromTagSchema.optional(),
    /**
     * Label of the machine `SpawnAgent` runs on when the model omits
     * `target`: the user's default template when the mission has one. Names
     * an entry in `machines`; absent when there is none, and an untargeted
     * agent then runs on the orchestrator machine. A label that matches no
     * entry should be treated as absent rather than fail the mission. Kept
     * off `MissionMachineSchema`, which is strict, so older readers keep
     * parsing the machine list.
     */
    defaultMachineLabel: MissionMachineLabelSchema.optional(),
    /**
     * Organization team the mission is attributed to, chosen when the
     * mission starts. Absent when the mission belongs to no team.
     */
    teamId: z.string().trim().min(1).max(128).optional(),
    /**
     * Icon name the user picked to represent the mission, chosen when the
     * mission starts. Readers resolve it against the glyphs they offer and
     * fall back to their default when it is absent or unknown, so it carries
     * no limits here: a bad value must not invalidate the rest of the tag.
     */
    symbol: z.string().optional(),
    /**
     * Ledger, turned on by `/migrate`: the orchestrator then follows the
     * Ledger workflow. Once on it stays on; nothing writes it back to off.
     */
    ledger: MissionV2LedgerFromTagSchema,
    /**
     * Daemon (Hackbot HQ): a mirror of the lead's `workstreamProfile`
     * session setting, so listings can show it. The setting decides
     * behaviour; an unknown value reads as absent.
     */
    workstreamProfile: z.literal('hackbot-hq').optional().catch(undefined),
  }).merge(MissionV2AgentModelSettingsSchema),
  MissionV2SessionTagMetadataBaseSchema.extend({
    kind: z.literal(MissionV2SessionKind.Agent),
    /**
     * The computer the orchestrator runs on, so the agent can address it
     * through the daemon on that machine. Absent when the orchestrator runs
     * on a device with no computer record.
     */
    orchestratorComputerId: z.string().min(1).optional(),
    /**
     * The execution template the agent's computer was provisioned from.
     * That computer exists only for this agent, so work that must outlive
     * the session, such as a listener, targets the template instead.
     * Absent when the agent runs on the orchestrator's machine or on an
     * existing computer.
     */
    templateId: z.string().min(1).optional(),
    /**
     * The listener the agent belongs to, which is the listener's session id;
     * a listener's own tag carries its own id. Set once at spawn; absent on
     * agents outside any listener.
     */
    listenerId: z.string().min(1).optional(),
    /**
     * On an agent a listener spawned for one item, that item: its source,
     * title, link and an excerpt of its details. Set once at spawn. A
     * malformed value reads as absent so it never costs the agent its
     * identity.
     */
    listenerItem: ListenerItemFromTagSchema.optional().catch(undefined),
    /**
     * Daemon (Hackbot ADR-0003): an agent `SpawnAgent` started with
     * `detachSpace`. It never attaches to the workstream's shared space,
     * not even through the orchestrator's attachment. Set once at spawn.
     */
    detachedSpace: MissionV2LedgerFromTagSchema,
  })
    /**
     * On an agent, the orchestrator's agent settings it last took up, so a
     * turn switches it only when the mission's settings changed since, never
     * back from a model picked for this agent alone.
     */
    .merge(MissionV2AgentModelSettingsSchema),
]);

export type MissionV2SessionTagMetadata = z.infer<
  typeof MissionV2SessionTagMetadataSchema
>;
