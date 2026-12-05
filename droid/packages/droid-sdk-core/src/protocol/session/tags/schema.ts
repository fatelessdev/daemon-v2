import { z } from 'zod';

import { ReasoningEffort } from '../../llm/enums';
import { buildAgentMentionRoster } from '../../sessionV2/mentions';
import {
  filterInvalidArrayEntries,
  isProtocolVersionAtLeast,
  readableListSchema,
} from '../../shared/schemas';
import { wireRole } from '../../shared/wire-role';
import {
  MISSION_SYMBOL_COLOR_PATTERN,
  MISSION_V2_SESSION_TAG,
  SESSION_TAG_STARTED_BY_TOP_LEVEL,
} from './constants';
import {
  MissionMachineRemovalMode,
  MissionMachineTargetKind,
  MissionV2SessionKind,
  MissionV2UserMessaging,
} from './enums';

import type { DecompSessionType } from '../../droid/enums';
import type { MentionableMember } from '../../sessionV2/types';
import type { ZodType, ZodTypeDef } from 'zod';

export const SessionTagSchema = z.object({
  name: z.string().min(1),
  metadata: z.record(z.string()).optional(),
});

export type SessionTag = z.infer<typeof SessionTagSchema>;

/**
 * The subset of the `mission-v2` tag every mission participant carries in
 * every storage mode: its role and the orchestrator's session id. Session
 * records created through the metadata-only register route carry exactly
 * this, so grouping and roster reads parse the pointer and never depend on
 * the full identity.
 */
export const MissionV2SessionTagPointerSchema = z.object({
  kind: z.nativeEnum(MissionV2SessionKind),
  missionId: z.string().min(1),
});
export type MissionV2SessionTagPointer = z.infer<
  typeof MissionV2SessionTagPointerSchema
>;

/**
 * The first `mission-v2` tag whose metadata satisfies `schema`. A session can
 * carry the bare tag a client created it with next to the identity its daemon
 * filled in later, so the bare one must not shadow the identity.
 */
export function parseMissionV2SessionTag<T>(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined,
  schema: ZodType<T, ZodTypeDef, unknown>
): T | undefined {
  for (const tag of tags ?? []) {
    if (tag.name !== MISSION_V2_SESSION_TAG || !tag.metadata) {
      continue;
    }
    const parsed = schema.safeParse(tag.metadata);
    if (parsed.success) {
      return parsed.data;
    }
  }
  return undefined;
}

/**
 * The role and mission id on the session's `mission-v2` tag, accepting both
 * the full identity and the subset that metadata-only registrations carry.
 */
export function getMissionV2SessionTagPointer(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): MissionV2SessionTagPointer | undefined {
  return parseMissionV2SessionTag(tags, MissionV2SessionTagPointerSchema);
}

/**
 * Whether a mission pointer describes the session it is attached to: an agent
 * points at its orchestrator, which is also its caller, and an orchestrator
 * points at itself and has no caller.
 */
export function isMissionPointerConsistentWithSession({
  id,
  callingSessionId,
  pointer,
}: {
  id: string;
  callingSessionId: string | undefined;
  pointer: MissionV2SessionTagPointer | undefined;
}): boolean {
  return pointer?.kind === MissionV2SessionKind.Agent
    ? callingSessionId === pointer.missionId
    : callingSessionId === undefined && pointer?.missionId === id;
}

/** Whether the tags mark a mission agent (as opposed to the orchestrator). */
export function isMissionV2AgentSession(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return (
    getMissionV2SessionTagPointer(tags)?.kind === MissionV2SessionKind.Agent
  );
}

/** Whether the tags mark a mission's orchestrator, its lead. */
export function isMissionV2OrchestratorSession(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return (
    getMissionV2SessionTagPointer(tags)?.kind ===
    MissionV2SessionKind.Orchestrator
  );
}

/** Whether the tags mark the user's top-level session. */
export function isMissionV2TopLevelSession(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return (
    getMissionV2SessionTagPointer(tags)?.kind === MissionV2SessionKind.TopLevel
  );
}

// The backend workstream move parses the stored machine list and writes it
// back, so its targets retain unknown keys.
const MissionLocalMachineTargetSchema = z
  .object({ kind: z.literal(MissionMachineTargetKind.Local) })
  .passthrough();
// Mission defaults reject unknown target keys; stored mission tags derive
// passthrough targets below for their load-and-save paths.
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

/**
 * Exact CPU and memory of an environment machine's computers. Preset names
 * are only server-side labels for these; a client never resolves them.
 */
export const MissionMachineComputerSizeSchema = z.object({
  cpuMillis: z.number().int().positive(),
  memoryMiB: z.number().int().positive(),
});
export type MissionMachineComputerSize = z.infer<
  typeof MissionMachineComputerSizeSchema
>;

const MissionMachineTargetSchema = z.discriminatedUnion('kind', [
  MissionLocalMachineTargetSchema,
  MissionComputerMachineTargetSchema.passthrough(),
  MissionTemplateMachineTargetSchema.extend({
    /**
     * Decoded only: the tag stores sizes in `machineComputerResources`, and
     * `encodeMissionV2OrchestratorSettings` moves this back there. Keys a
     * newer writer added to a size are kept for the write back.
     */
    size: MissionMachineComputerSizeSchema.passthrough().optional(),
  }).passthrough(),
]);
export type MissionMachineTarget = z.infer<typeof MissionMachineTargetSchema>;

/** Stable identity of a target, for dedupe and picker item ids. */
export function missionMachineTargetKey(target: MissionMachineTarget): string {
  switch (target.kind) {
    case MissionMachineTargetKind.Local:
      return 'local';
    case MissionMachineTargetKind.Computer:
      return `computer:${target.computerId}`;
    case MissionMachineTargetKind.Template:
      return `template:${target.templateId}`;
    default: {
      const exhaustive: never = target;
      return exhaustive;
    }
  }
}

/**
 * Identity of a listing, the one rule every writer and reader of machine
 * lists dedupes by: an environment at its exact `target.size`, or unsized,
 * and any other target as itself. Sizes compare by exact values, so an
 * unsized machine matches only another unsized one.
 */
export function missionMachineListingKey(target: MissionMachineTarget): string {
  const key = missionMachineTargetKey(target);
  return target.kind === MissionMachineTargetKind.Template && target.size
    ? `${key}@${target.size.cpuMillis}/${target.size.memoryMiB}`
    : key;
}

/** `target` at `size`, or at the environment's default size when absent. */
export function withMissionMachineSize(
  target: MissionMachineTarget,
  size: MissionMachineComputerSize | undefined
): MissionMachineTarget {
  if (target.kind !== MissionMachineTargetKind.Template) return target;
  const { size: _previous, ...rest } = target;
  return size ? { ...rest, size } : rest;
}

/**
 * A remote target with any fields this version does not know dropped, not
 * refused: a newer client's machine edit, or a stored removal's target. Its
 * `size` is kept, so a size it can't read fails the target and a size on a
 * computer reaches the edit's refusal rather than being dropped.
 */
export const MissionRemoteMachineTargetInputSchema = z.discriminatedUnion(
  'kind',
  [
    MissionComputerMachineTargetSchema.extend({
      size: MissionMachineComputerSizeSchema.optional(),
    }).strip(),
    MissionTemplateMachineTargetSchema.extend({
      size: MissionMachineComputerSizeSchema.optional(),
    }).strip(),
  ]
);

/** Applied to the orchestrator's current tags, never to a client-supplied snapshot. */
export const MissionMachinesEditRequestSchema = z.object({
  add: z
    .array(
      z.object({
        /** An environment's `size` is omitted for its default size. */
        target: MissionRemoteMachineTargetInputSchema,
        description: z.string().trim().optional(),
      })
    )
    .optional(),
  remove: z
    .array(
      z.discriminatedUnion('mode', [
        z.object({
          label: z.string().trim().min(1),
          mode: z.literal(MissionMachineRemovalMode.WindDown),
          /**
           * How long agents there may keep running, up to a day. The runner
           * turns it into a deadline with its own clock.
           */
          windDownMs: z
            .number()
            .int()
            .positive()
            .max(24 * 60 * 60 * 1000),
        }),
        z.object({
          label: z.string().trim().min(1),
          mode: z.literal(MissionMachineRemovalMode.StopNow),
        }),
      ])
    )
    .optional(),
  defaultMachineLabel: z.string().trim().min(1).nullable().optional(),
  descriptions: z.record(z.string()).optional(),
  /**
   * New computer size of listed environment machines, by label; null returns
   * a machine to the environment's default size. Applies to agents' fresh
   * computers launched after the edit.
   */
  sizes: z.record(MissionMachineComputerSizeSchema.nullable()).optional(),
  /**
   * Fills in a top-level session's list for the first time: applied only
   * while its tag is not yet marked seeded, and a no-op otherwise, so two
   * clients seeding at once list the machines once. The default is named by
   * target because the daemon picks the labels of the machines it adds. A
   * daemon that predates this field applies the rest of the edit as is.
   */
  seed: z
    .object({
      defaultMachineTarget: MissionRemoteMachineTargetInputSchema.optional(),
    })
    .optional(),
});
export type MissionMachinesEdit = z.infer<
  typeof MissionMachinesEditRequestSchema
>;

/**
 * Shape check only. Length, `MISSION_MACHINE_LABEL_PATTERN`, uniqueness
 * (compared by `normalizeMissionMachineLabel`) and the reserved
 * `MISSION_ORCHESTRATOR_MACHINE_LABEL` are guaranteed by the writers at
 * mission start (`newMissionMachineLabel` when deriving labels, the SDK's
 * `workstreams.start` when a caller supplies them), not by the stored tag, so
 * older missions and newer writers' labels keep parsing.
 */
const MissionMachineLabelSchema = z.string().trim().min(1);

/** Labels are derived from machine names and model-typed at spawn; compare loosely. */
export function normalizeMissionMachineLabel(label: string): string {
  return label.trim().toLowerCase();
}

/**
 * One machine the orchestrator may run agents on, as configured in the mission
 * wizard. The label is what the model passes as `target`; the description is
 * what it reads in the mission brief to choose.
 */
export const MissionMachineSchema = z
  .object({
    label: MissionMachineLabelSchema,
    target: MissionMachineTargetSchema,
    description: z.string().trim().optional(),
  })
  .passthrough();
export type MissionMachine = z.infer<typeof MissionMachineSchema>;

/**
 * Reads a session tag metadata value that carries an object or array as one
 * JSON-encoded string, such as the machine list or a workstream's setup
 * summary. Tag metadata is `Record<string, string>` on the wire (see
 * `SessionTagSchema`), the shape the daemon protocol, Firestore documents and
 * Prem's JSONB tag filters all store.
 *
 * Malformed JSON becomes a Zod issue on `field` rather than a thrown parse
 * error. The decoded value is `unknown`, so always compose this with a shape
 * schema, e.g. `jsonEncodedTagValueSchema('machines').pipe(z.array(...))`.
 */
export function jsonEncodedTagValueSchema(field: string) {
  return z.string().transform((value, ctx): unknown => {
    try {
      return JSON.parse(value);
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

/** `machines` as stored, or as {@link joinMissionMachineSizes} decoded it. */
const MissionMachineListTagValueSchema = z.union([
  jsonEncodedTagValueSchema('machines'),
  z.array(z.unknown()),
]);

const MissionMachinesFromTagSchema = MissionMachineListTagValueSchema.pipe(
  filterInvalidArrayEntries(MissionMachineSchema)
);

const MACHINE_COMPUTER_RESOURCES_TAG_KEY = 'machineComputerResources';

/**
 * Who added each machine, by normalized label, kept off the machine entries
 * for the same reason as sizes. Decoded onto each machine as `addedBy`, which
 * {@link getMissionMachineAddedBy} reads.
 */
export const MISSION_MACHINE_ADDED_BY_TAG_KEY = 'machineAddedBy';

/**
 * Tag keys stored beside `machines` and rewritten with it, so a writer of
 * `machines` sets or clears each one.
 */
export const MISSION_MACHINE_SIDECAR_TAG_KEYS: readonly string[] = [
  MACHINE_COMPUTER_RESOURCES_TAG_KEY,
  MISSION_MACHINE_ADDED_BY_TAG_KEY,
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A member read from a tag, which any writer may have set: named as when it
 * was recorded (`buildAgentMentionRoster`), or absent.
 */
const MissionMemberSchema = z
  .unknown()
  .transform((member): MentionableMember | undefined =>
    isPlainRecord(member) &&
    typeof member.userId === 'string' &&
    typeof member.name === 'string'
      ? buildAgentMentionRoster([{ userId: member.userId, name: member.name }])
          .members[0]
      : undefined
  );

/**
 * The member who added `machine`, when a machine edit recorded one. Absent
 * for machines listed at start or added by the workstream's own account.
 */
export function getMissionMachineAddedBy(
  machine: object
): MentionableMember | undefined {
  return MissionMemberSchema.parse((machine as { addedBy?: unknown }).addedBy);
}

function decodedTagJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/**
 * One raw machine with its size joined onto its target from the tag's size
 * sidecar (normalized label → `{ templateId, cpuMillis, memoryMiB }`). An
 * entry for another environment is a leftover from an older writer that
 * retargeted the machine, so it is ignored. An entry, or a whole sidecar,
 * that can't be read makes the size `null`, so the machine fails validation
 * rather than reading as the environment's default size.
 */
function joinMissionMachineSize(
  machine: unknown,
  sizes: ReadonlyMap<string, unknown> | undefined
): unknown {
  if (!isPlainRecord(machine) || !isPlainRecord(machine.target)) {
    return machine;
  }
  const { size: _wire, ...target } = machine.target;
  if (target.kind !== MissionMachineTargetKind.Template) return machine;
  if (sizes === undefined)
    return { ...machine, target: { ...target, size: null } };
  const entry =
    typeof machine.label === 'string'
      ? sizes.get(normalizeMissionMachineLabel(machine.label))
      : undefined;
  if (entry === undefined) return { ...machine, target };
  if (!isPlainRecord(entry) || typeof entry.templateId !== 'string') {
    return { ...machine, target: { ...target, size: null } };
  }
  const { templateId, ...size } = entry;
  return {
    ...machine,
    target: templateId === target.templateId ? { ...target, size } : target,
  };
}

/**
 * The machine with its `addedBy` from the sidecar; an unreadable sidecar or
 * entry only loses the attribution.
 */
function joinMissionMachineAddedBy(
  machine: unknown,
  addedBy: ReadonlyMap<string, unknown>
): unknown {
  if (!isPlainRecord(machine)) return machine;
  const { addedBy: _wire, ...rest } = machine;
  const member = MissionMemberSchema.parse(
    typeof machine.label === 'string'
      ? addedBy.get(normalizeMissionMachineLabel(machine.label))
      : undefined
  );
  return member ? { ...rest, addedBy: member } : rest;
}

/**
 * Decodes the size sidecar by joining each entry onto its machine's target as
 * `target.size`, before the machine list is validated, so a size is read with
 * its machine: an unreadable one makes that machine unreadable. Every schema
 * that reads an orchestrator's machine list runs this first. It joins the
 * `machineAddedBy` sidecar onto each machine the same way.
 */
function joinMissionMachineSizes(metadata: unknown): unknown {
  if (!isPlainRecord(metadata)) return metadata;
  const {
    [MACHINE_COMPUTER_RESOURCES_TAG_KEY]: rawSizes,
    [MISSION_MACHINE_ADDED_BY_TAG_KEY]: rawAddedBy,
    ...rest
  } = metadata;
  const machines = decodedTagJson(rest.machines);
  if (!Array.isArray(machines)) return rest;
  const decodedAddedBy = rawAddedBy == null ? {} : decodedTagJson(rawAddedBy);
  const addedBy = new Map(
    isPlainRecord(decodedAddedBy)
      ? Object.entries(decodedAddedBy).map(([label, member]) => [
          normalizeMissionMachineLabel(label),
          member,
        ])
      : []
  );
  const decodedSizes = rawSizes == null ? {} : decodedTagJson(rawSizes);
  // A Map, so a label such as "constructor" never reads an inherited property.
  const sizes = isPlainRecord(decodedSizes)
    ? new Map(
        Object.entries(decodedSizes).map(([label, entry]) => [
          normalizeMissionMachineLabel(label),
          entry,
        ])
      )
    : undefined;
  return {
    ...rest,
    machines: machines.map((machine) =>
      joinMissionMachineAddedBy(joinMissionMachineSize(machine, sizes), addedBy)
    ),
  };
}

/**
 * The tag values for `machines`: wire machines and the size and `addedBy`
 * sidecars. Keys of a size this version doesn't know are written back with it.
 */
function splitMissionMachineSizes(machines: readonly MissionMachine[]): {
  machines: MissionMachine[];
  machineComputerResources: Record<string, Record<string, unknown>>;
  machineAddedBy: Record<string, MentionableMember>;
} {
  const sizes: [string, Record<string, unknown>][] = [];
  const addedBy: [string, MentionableMember][] = [];
  const wire = machines.map((joined) => {
    const { addedBy: _addedBy, ...machine } = joined;
    const member = getMissionMachineAddedBy(joined);
    if (member) {
      addedBy.push([normalizeMissionMachineLabel(machine.label), member]);
    }
    if (machine.target.kind !== MissionMachineTargetKind.Template) {
      return machine;
    }
    const { size, ...target } = machine.target;
    if (size) {
      sizes.push([
        normalizeMissionMachineLabel(machine.label),
        { templateId: target.templateId, ...size },
      ]);
    }
    return { ...machine, target };
  });
  // Own keys even for a stored label such as `__proto__`, which an
  // assignment into `{}` would turn into a prototype change.
  return {
    machines: wire,
    machineComputerResources: Object.fromEntries(sizes),
    machineAddedBy: Object.fromEntries(addedBy),
  };
}

const MissionRemovedMachineSchema = z
  .object({
    label: MissionMachineLabelSchema,
    // Historical targets stay opaque so newer kinds never free a used label.
    target: z.object({ kind: z.string().min(1) }).passthrough(),
    removedAt: z.number(),
    // Unknown modes remain inert, but the label must stay reserved.
    mode: z.string(),
    deadline: z.number().optional(),
  })
  .passthrough();
export type MissionRemovedMachine = z.infer<typeof MissionRemovedMachineSchema>;

const MissionRemovedMachinesFromTagSchema = jsonEncodedTagValueSchema(
  'removedMachines'
).pipe(readableListSchema(MissionRemovedMachineSchema));

/**
 * The orchestrator tag's machine lists read strictly: a value that isn't JSON,
 * or an entry this version can't read, fails the whole read where the tag
 * schema drops the entry. Machine edits read through this, so they never
 * write a list back with entries dropped.
 */
export const StrictMissionMachineListsSchema = z.preprocess(
  joinMissionMachineSizes,
  z.object({
    machines: MissionMachineListTagValueSchema.pipe(
      z.array(MissionMachineSchema)
    ).optional(),
    removedMachines: jsonEncodedTagValueSchema('removedMachines')
      .pipe(
        z.array(
          MissionRemovedMachineSchema.superRefine(({ target }, ctx) => {
            // A kind this version doesn't know stays opaque; a known one
            // must be readable, size included, to be written back.
            if (
              (target.kind === MissionMachineTargetKind.Template ||
                target.kind === MissionMachineTargetKind.Computer) &&
              !MissionRemoteMachineTargetInputSchema.safeParse(target).success
            ) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['target'],
                message: 'Unreadable removed machine target',
              });
            }
          })
        )
      )
      .optional(),
  })
);

/**
 * Model and reasoning effort for the mission's agents, chosen in the
 * mission's settings and kept on the orchestrator's tag. `SpawnAgent` starts
 * each agent on them, and a running agent reads them from that tag at the
 * start of its next turn. Absent means each agent starts on the orchestrator's
 * model and effort at spawn, and running agents keep theirs.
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
 * The settings an orchestrator's `mission-v2` tag carries next to its
 * identity: a read schema for stored tag metadata, so it must accept what a
 * newer writer saved. Unknown keys, such as the runner-written `spaceId`,
 * are ignored.
 */
const MissionV2OrchestratorSettingsFieldsSchema = z
  .object({
    /**
     * Machines the orchestrator may run agents on, from the wizard. Absent on
     * a mission that runs on the orchestrator's machine only. Environment
     * machines' sizes are stored beside them in `machineComputerResources`,
     * kept off `MissionMachineSchema` for the same reason as
     * `defaultMachineLabel`, and read as `target.size`.
     */
    machines: MissionMachinesFromTagSchema.optional(),
    /**
     * Historical labels and removal instructions. A machine edit keeps a
     * label reserved for its machine (an environment at its size): adding
     * that machine back takes the label again and drops its removal, so an
     * edit never leaves a label both listed and removed. Other writers, such
     * as a workstream move through an older peer, may not hold to that.
     */
    removedMachines: MissionRemovedMachinesFromTagSchema.optional(),
    /**
     * Label of the machine `SpawnAgent` runs on when the model omits
     * `target`: the user's default template when the mission has one. Names
     * an entry in `machines`; absent when there is none, and an untargeted
     * agent then runs on the orchestrator machine. A label that matches no
     * entry should be treated as absent rather than fail the mission. Kept
     * off `MissionMachineSchema` because readers built while it was strict
     * reject a machine with an unknown key, and with it the machine list.
     */
    defaultMachineLabel: MissionMachineLabelSchema.optional(),
    /**
     * Organization team the mission is attributed to, chosen when the
     * mission starts. Absent when the mission belongs to no team.
     */
    teamId: z.string().trim().min(1).optional(),
    /**
     * Icon name the user picked to represent the mission, chosen when the
     * mission starts. Readers resolve it against the glyphs they offer and
     * fall back to their default when it is absent or unknown, so it carries
     * no limits here: a bad value must not invalidate the rest of the tag.
     */
    symbol: z.string().optional(),
    /**
     * Color the user picked for the mission's icon, as lowercase `#rrggbb`.
     * Absent shows the icon in the reader's default color. It carries no
     * limits here, like `symbol`: a value in any other form, such as one a
     * newer writer saves, parses and is resolved to absent, so no reader
     * paints a color it cannot measure and the tag keeps its identity.
     */
    symbolColor: z
      .string()
      .optional()
      .catch(undefined)
      .transform((color) =>
        color !== undefined && MISSION_SYMBOL_COLOR_PATTERN.test(color)
          ? color
          : undefined
      ),
    /**
     * Name of the machine the orchestrator runs on, as the user knows it,
     * written when the mission starts. Absent from older writers and from
     * writers that do not know it; the reader then names its own machine.
     * A blank name reads as absent rather than failing the tag.
     */
    orchestratorMachineName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .catch(undefined),
  })
  .merge(MissionV2AgentModelSettingsSchema);

export const MissionV2OrchestratorSettingsSchema = wireRole(
  z.preprocess(
    joinMissionMachineSizes,
    MissionV2OrchestratorSettingsFieldsSchema
  ),
  'read'
);
export type MissionV2OrchestratorSettings = z.infer<
  typeof MissionV2OrchestratorSettingsSchema
>;

/**
 * Tag metadata is strings on the wire, so an orchestrator flag such as Ledger
 * arrives as "true". Any other value reads as off rather than failing the
 * whole mission identity.
 */
const MissionV2FlagFromTagSchema = z
  .union([z.literal(true), z.literal('true')])
  .transform((): true => true)
  .optional()
  .catch(undefined);

const MissionV2SessionTagMetadataBaseSchema = z.object({
  /**
   * The lead's session id, shared by every session in the mission: the
   * orchestrator's, or a top-level session's own id, which its agents share.
   */
  missionId: z.string().min(1),
});

/**
 * Structured metadata on the `mission-v2` session tag. Tag metadata is a
 * string record on the wire, so parse with this schema instead of reading
 * keys directly. Unknown keys are ignored, which lets older fields ride along
 * until their readers are gone. The first tag that parses is the session's
 * identity, and the only `mission-v2` tag a tag patch changes.
 *
 * The mission title, an agent's title, and the session's visibility are not
 * here: all are ordinary session fields (`title`, `privacyLevel`).
 */
export const MissionV2SessionTagMetadataSchema = wireRole(
  z.preprocess(
    joinMissionMachineSizes,
    z.discriminatedUnion('kind', [
      MissionV2SessionTagMetadataBaseSchema.extend({
        kind: z.literal(MissionV2SessionKind.Orchestrator),
        /**
         * Ledger, turned on by `/migrate` or set at launch by a client: the
         * orchestrator then follows the Ledger workflow. Once on it stays on;
         * nothing writes it back to off.
         */
        ledger: MissionV2FlagFromTagSchema,
        /**
         * CVE remediation, turned on when the CVE remediation skills run in the
         * orchestrator: clients then read the workstream's CVE task list and
         * offer its Tasks tab. Once on it stays on, as Ledger does.
         */
        cveRemediation: MissionV2FlagFromTagSchema,
        /**
         * Outcome evidence, stamped when the workstream is created: the
         * orchestrator's prompt then asks for screenshots and recordings of
         * user-visible results, and every agent it spawns carries the flag too.
         * Absent on workstreams created before it existed.
         */
        evidence: MissionV2FlagFromTagSchema,
        /**
         * The Missions 1.0 mission this workstream continues, which is that
         * mission's orchestrator session id. Set once at start; the mission
         * itself is not changed, so this is the only link between the two.
         */
        continuedFromMissionId: z.string().min(1).optional().catch(undefined),
        /**
         * How the orchestrator reaches the human, stamped when the mission
         * starts. Absent on missions that reply in plain text. An unknown value
         * reads as absent rather than failing the mission identity.
         */
        userMessaging: z
          .nativeEnum(MissionV2UserMessaging)
          .optional()
          .catch(undefined),
        /**
         * Daemon (Hackbot HQ): a mirror of the lead's `workstreamProfile`
         * session setting, so listings can show it. The setting decides
         * behaviour; an unknown value reads as absent.
         */
        workstreamProfile: z.literal('hackbot-hq').optional().catch(undefined),
      }).merge(MissionV2OrchestratorSettingsFieldsSchema),
      MissionV2SessionTagMetadataBaseSchema.extend({
        kind: z.literal(MissionV2SessionKind.Agent),
        /**
         * The computer the orchestrator runs on, so the agent can address it
         * through the daemon on that machine. Absent when the workstream runs
         * on one machine, or the orchestrator runs on a device with no
         * computer record.
         */
        orchestratorComputerId: z.string().min(1).optional(),
        /**
         * The execution template the agent's computer was provisioned from.
         * That computer exists only for this agent, so work that must outlive
         * the session targets the template instead.
         * Absent when the agent runs on the orchestrator's machine or on an
         * existing computer.
         */
        templateId: z.string().min(1).optional(),
        /**
         * The label of the machine the agent was started on, so a removal of
         * one size of an environment governs only that size's agents. Absent
         * when the agent runs on the orchestrator's machine, and on agents
         * spawned before it was stamped; a malformed value reads as absent.
         */
        machineLabel: z.string().min(1).optional().catch(undefined),
        /** Outcome evidence, copied from the orchestrator when the agent is spawned. */
        evidence: MissionV2FlagFromTagSchema,
        /**
         * Daemon (Hackbot ADR-0003): an agent `SpawnAgent` started with
         * `detachSpace`. It never attaches to the workstream's shared space,
         * not even through the orchestrator's attachment. Set once at spawn.
         */
        detachedSpace: MissionV2FlagFromTagSchema,
      })
        /**
         * On an agent, the orchestrator's agent settings it last took up, so a
         * turn switches it only when the mission's settings changed since, never
         * back from a model picked for this agent alone.
         */
        .merge(
          MissionV2OrchestratorSettingsFieldsSchema.pick({
            agentModel: true,
            agentReasoningEffort: true,
          })
        ),
      MissionV2SessionTagMetadataBaseSchema.extend({
        kind: z.literal(MissionV2SessionKind.TopLevel),
        /**
         * Set once the machine list was first filled in or edited, so a list
         * the user emptied is never filled in again. An empty list is stored
         * as no list, so this is what tells the two apart.
         */
        machinesSeeded: MissionV2FlagFromTagSchema,
      })
        /**
         * The machines a top-level session's agents may run on, and the model
         * they run, kept as an orchestrator keeps them.
         */
        .merge(
          MissionV2OrchestratorSettingsFieldsSchema.pick({
            machines: true,
            removedMachines: true,
            defaultMachineLabel: true,
            agentModel: true,
            agentReasoningEffort: true,
          })
        ),
    ])
  ),
  'read'
);

export type MissionV2SessionTagMetadata = z.infer<
  typeof MissionV2SessionTagMetadataSchema
>;

/**
 * A session that leads agents of its own and keeps their machines: a
 * workstream's orchestrator or the user's top-level session.
 */
export type MissionV2LeadTagMetadata = Extract<
  MissionV2SessionTagMetadata,
  { kind: MissionV2SessionKind.Orchestrator | MissionV2SessionKind.TopLevel }
>;

export function isMissionV2Lead(
  identity: MissionV2SessionTagMetadata | null | undefined
): identity is MissionV2LeadTagMetadata {
  return (
    identity?.kind === MissionV2SessionKind.Orchestrator ||
    identity?.kind === MissionV2SessionKind.TopLevel
  );
}

/**
 * Changes to a session's tags, keyed by tag name. `null` removes every tag
 * with that name. An object creates the tag when the session has none by
 * that name, then sets each named metadata key, or deletes it for `null`, on
 * every tag with that name; keys the patch does not name stay as they are.
 * A `mission-v2` object changes only the tag readers take the mission
 * identity from, when one parses (`MissionV2SessionTagMetadataSchema`), so a
 * duplicate the change would repair never takes over the identity.
 * Writers send this instead of a whole tag list so that keys another writer
 * changed in the meantime survive.
 */
export const SessionTagPatchSchema = z.record(
  z.string().min(1),
  z.record(z.string().nullable()).nullable()
);

export type SessionTagPatch = z.infer<typeof SessionTagPatchSchema>;

function patchSessionTagMetadata(
  { metadata, ...tag }: SessionTag,
  change: Record<string, string | null>
): SessionTag {
  const next = Object.fromEntries(
    Object.entries({ ...metadata, ...change }).filter(
      (entry): entry is [string, string] => entry[1] !== null
    )
  );
  return Object.keys(next).length > 0 ? { ...tag, metadata: next } : tag;
}

/**
 * The tags after `patch`. Existing tags keep their order and created tags
 * append in patch order; a tag left without metadata keys carries no
 * `metadata`.
 */
export function applySessionTagPatch(
  tags: readonly SessionTag[] | undefined,
  patch: SessionTagPatch
): SessionTag[] {
  const changes = new Map(Object.entries(patch));
  const identityTag = tags?.find((tag) =>
    parseMissionV2SessionTag([tag], MissionV2SessionTagMetadataSchema)
  );
  const patched = (tags ?? []).flatMap((tag) => {
    const change = changes.get(tag.name);
    if (change === undefined) return [tag];
    if (change === null) return [];
    const unread =
      identityTag !== undefined &&
      tag.name === MISSION_V2_SESSION_TAG &&
      tag !== identityTag;
    return unread ? [tag] : [patchSessionTagMetadata(tag, change)];
  });
  const created = [...changes].flatMap(([name, change]) =>
    change === null || tags?.some((tag) => tag.name === name)
      ? []
      : [patchSessionTagMetadata({ name }, change)]
  );
  return [...patched, ...created];
}

/** The first protocol version whose `update_session_settings` applies `tagPatch`. */
export const TAG_PATCH_PROTOCOL_VERSION = '1.321.0';

/**
 * The first protocol version whose `update_session_settings` applies a
 * workstream machine edit (`missionMachines`); an older peer drops the field
 * and changes nothing.
 */
export const MISSION_MACHINES_EDIT_PROTOCOL_VERSION = '1.365.0';

/**
 * The first protocol version whose machine edits apply computer sizes
 * (`add[].target.size` and `sizes`); an older peer drops them and lists or
 * keeps the machine at its default size.
 */
export const MISSION_MACHINE_SIZE_EDIT_PROTOCOL_VERSION = '1.376.0';

export const MISSION_MACHINE_SIZE_EDIT_UNSUPPORTED_MESSAGE =
  "Update Droid on the orchestrator computer to change machines' computer sizes.";

export const MISSION_MACHINE_SIZES_START_UNSUPPORTED_MESSAGE =
  'Update Droid on the orchestrator computer to start a workstream with machine computer sizes.';

/**
 * How a settings update changes a session's tags: `tags` replaces the whole
 * list, and `tagPatch` changes the tags it names. A patch carries the tags it
 * was built from, which never go on the wire: see {@link sessionTagsUpdateForPeer}.
 */
export type SessionTagsUpdate =
  | { tags?: SessionTag[]; tagPatch?: undefined; tagPatchBase?: undefined }
  | {
      tags?: undefined;
      tagPatch: SessionTagPatch;
      tagPatchBase: readonly SessionTag[] | undefined;
    };

/** Whether a machine edit sets or resets any machine's computer size. */
export function missionMachinesEditSetsSizes(
  edit: MissionMachinesEdit
): boolean {
  return (
    (edit.add ?? []).some(
      ({ target }) =>
        target.kind === MissionMachineTargetKind.Template &&
        target.size !== undefined
    ) || Object.keys(edit.sizes ?? {}).length > 0
  );
}

/**
 * Whether `tags` carry orchestrator machine sizes. The codec writes
 * `machineComputerResources` only when some machine has a size, so a
 * `mission-v2` tag with a non-empty value there is sized; it is read without
 * parsing, so a malformed entry beside a valid one still counts. A peer that
 * predates sizes drops them and launches every agent at its environment's
 * default size.
 */
export function sessionTagsCarryMachineSizes(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return (tags ?? []).some(
    ({ name, metadata }) =>
      name === MISSION_V2_SESSION_TAG &&
      Boolean(metadata?.[MACHINE_COMPUTER_RESOURCES_TAG_KEY])
  );
}

/**
 * Whether a settings frame, as sent, writes orchestrator machine sizes: its
 * whole tag list carries them, or its patch sets them on `mission-v2`. Pass
 * the frame {@link sessionTagsUpdateForPeer} projected for the peer, not the
 * update it came from, whose `tagPatchBase` never goes on the wire.
 */
export function sessionTagsUpdateCarriesMachineSizes({
  tags,
  tagPatch,
}: {
  tags?: readonly Pick<SessionTag, 'name' | 'metadata'>[];
  tagPatch?: SessionTagPatch;
}): boolean {
  return (
    sessionTagsCarryMachineSizes(tags) ||
    Boolean(
      tagPatch?.[MISSION_V2_SESSION_TAG]?.[MACHINE_COMPUTER_RESOURCES_TAG_KEY]
    )
  );
}

/**
 * Why a peer at `peerProtocolVersion` cannot apply `edit`, worded for the
 * user, or undefined when it can. An older peer acknowledges the edit while
 * dropping the parts it predates, so callers refuse it instead of sending.
 * For the direct exec client, which never authenticates with a daemon; the
 * daemon client reads size support from its authenticate result instead.
 */
export function unsupportedMissionMachinesEdit(
  edit: MissionMachinesEdit,
  peerProtocolVersion: string | undefined
): string | undefined {
  if (
    !isProtocolVersionAtLeast(
      peerProtocolVersion,
      MISSION_MACHINES_EDIT_PROTOCOL_VERSION
    )
  ) {
    return 'Update Droid on the orchestrator computer to change workstream machines.';
  }
  if (
    missionMachinesEditSetsSizes(edit) &&
    !isProtocolVersionAtLeast(
      peerProtocolVersion,
      MISSION_MACHINE_SIZE_EDIT_PROTOCOL_VERSION
    )
  ) {
    return MISSION_MACHINE_SIZE_EDIT_UNSUPPORTED_MESSAGE;
  }
  return undefined;
}

/**
 * The settings params to send a peer that reported `peerProtocolVersion`. A
 * peer before TAG_PATCH_PROTOCOL_VERSION, or one that reported no version,
 * strips `tagPatch` and still acknowledges the update, so it gets the patch
 * applied to its base, as the whole tag list.
 */
export function sessionTagsUpdateForPeer<Params extends SessionTagsUpdate>(
  { tagPatch, tagPatchBase, ...params }: Params,
  peerProtocolVersion: string | undefined
) {
  if (tagPatch === undefined) return params;
  return isProtocolVersionAtLeast(
    peerProtocolVersion,
    TAG_PATCH_PROTOCOL_VERSION
  )
    ? { ...params, tagPatch }
    : { ...params, tags: applySessionTagPatch(tagPatchBase, tagPatch) };
}

/**
 * The string metadata an orchestrator's `mission-v2` tag stores for
 * `settings`, which `MissionV2OrchestratorSettingsSchema` reads back. Unset
 * settings and an empty machine list are left out.
 */
export function encodeMissionV2OrchestratorSettings(
  settings: MissionV2OrchestratorSettings
): Record<string, string> {
  const { machines, machineComputerResources, machineAddedBy } =
    splitMissionMachineSizes(settings.machines ?? []);
  return {
    ...(machines.length > 0 ? { machines: JSON.stringify(machines) } : {}),
    ...(settings.removedMachines && settings.removedMachines.length > 0
      ? { removedMachines: JSON.stringify(settings.removedMachines) }
      : {}),
    ...(settings.defaultMachineLabel
      ? { defaultMachineLabel: settings.defaultMachineLabel }
      : {}),
    ...(Object.keys(machineComputerResources).length > 0
      ? { machineComputerResources: JSON.stringify(machineComputerResources) }
      : {}),
    ...(Object.keys(machineAddedBy).length > 0
      ? { [MISSION_MACHINE_ADDED_BY_TAG_KEY]: JSON.stringify(machineAddedBy) }
      : {}),
    ...(settings.teamId ? { teamId: settings.teamId } : {}),
    ...(settings.symbol ? { symbol: settings.symbol } : {}),
    ...(settings.symbolColor &&
    MISSION_SYMBOL_COLOR_PATTERN.test(settings.symbolColor)
      ? { symbolColor: settings.symbolColor }
      : {}),
    ...(settings.orchestratorMachineName
      ? { orchestratorMachineName: settings.orchestratorMachineName }
      : {}),
    ...(settings.agentModel ? { agentModel: settings.agentModel } : {}),
    ...(settings.agentReasoningEffort
      ? { agentReasoningEffort: settings.agentReasoningEffort }
      : {}),
  };
}

/**
 * The patch that rewrites the settings `keys` on a `mission-v2` tag: a
 * named key takes its encoded value, or is removed when `settings` leaves it
 * unset. Every other key keeps its stored string, including ones this reader
 * does not know or cannot parse.
 */
export function missionV2OrchestratorSettingsPatch(
  keys: readonly (keyof MissionV2OrchestratorSettings)[],
  settings: MissionV2OrchestratorSettings
): SessionTagPatch {
  const encoded = encodeMissionV2OrchestratorSettings(settings);
  // Sizes and `addedBy` ride on `machines` in memory, so their sidecars
  // change with it.
  const tagKeys: string[] = keys.includes('machines')
    ? [...keys, ...MISSION_MACHINE_SIDECAR_TAG_KEYS]
    : [...keys];
  return {
    [MISSION_V2_SESSION_TAG]: Object.fromEntries(
      tagKeys.map((key) => [key, encoded[key] ?? null])
    ),
  };
}

/**
 * Metadata on the `started-by-top-level` tag. A persisted-read schema, so
 * unknown keys a newer writer adds are ignored.
 */
const StartedByTopLevelTagMetadataSchema = wireRole(
  z.object({
    /** The top-level session that started this work. */
    sessionId: z.string().min(1),
  }),
  'read'
);

/** The top-level session that started the session with these tags, if any. */
export function getStartedByTopLevelSessionId(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): string | undefined {
  for (const tag of tags ?? []) {
    if (tag.name !== SESSION_TAG_STARTED_BY_TOP_LEVEL) continue;
    const parsed = StartedByTopLevelTagMetadataSchema.safeParse(
      tag.metadata ?? {}
    );
    if (parsed.success) return parsed.data.sessionId;
  }
  return undefined;
}

/** The tag that marks work the top-level session `sessionId` started. */
export function buildStartedByTopLevelTag(sessionId: string): SessionTag {
  return {
    name: SESSION_TAG_STARTED_BY_TOP_LEVEL,
    metadata: { sessionId },
  };
}

export interface MissionSessionTagMetadata {
  role: DecompSessionType;
  missionId: string;
}
