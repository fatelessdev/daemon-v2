// SDK-owned writer policy for workstream settings. The orchestrator tag's
// reader, `MissionV2OrchestratorSettingsSchema` in droid-sdk-core, stays
// tolerant so older workstreams and newer writers' values keep parsing; this
// schema is what a caller's settings must meet before the SDK writes them.
import { z } from 'zod';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm/enums';
import {
  MISSION_MACHINE_DESCRIPTION_MAX_LENGTH,
  MISSION_MACHINE_LABEL_MAX_LENGTH,
  MISSION_MACHINE_LABEL_PATTERN,
  MISSION_ORCHESTRATOR_MACHINE_LABEL,
} from '@factory/droid-sdk-core/protocol/session/tags/constants';
import { MissionMachineTargetKind } from '@factory/droid-sdk-core/protocol/session/tags/enums';
import {
  MissionMachineComputerSizeSchema,
  MissionMachineSchema,
  missionMachineListingKey,
  normalizeMissionMachineLabel,
} from '@factory/droid-sdk-core/protocol/session/tags/schema';

import type { MissionMachineTarget } from '@factory/droid-sdk-core/protocol/session/tags/schema';

// The tag encoder leaves an empty string out, so a blank value has to fail
// here: it would otherwise vanish at start and clear the stored value on
// update, where only `null` clears.
const NonBlankStringSchema = z.string().trim().min(1);

const [localTarget, computerTarget, templateTarget] =
  MissionMachineSchema.shape.target.options;

const NoComputerSizeSchema = z
  .never({
    errorMap: () => ({
      message: 'Only an environment machine has a computer size',
    }),
  })
  .optional();

/**
 * Size of each agent's fresh computer on an environment machine, as the exact
 * CPU and memory the tag stores. The server judges it when an agent's
 * computer launches; a preset name would need a lookup against the backend
 * the caller's environment lives on, which a daemon connection doesn't know.
 */
const WorkstreamMachineSizeSchema = MissionMachineComputerSizeSchema.extend({
  preset: z
    .never({
      errorMap: () => ({
        message:
          "A machine size is its exact cpuMillis and memoryMiB; read a preset's values from the environment's computerSizes",
      }),
    })
    .optional(),
});

const NoSizeLocalTargetSchema = localTarget
  .extend({ size: NoComputerSizeSchema })
  .strip();
const NoSizeComputerTargetSchema = computerTarget
  .extend({ size: NoComputerSizeSchema })
  .strip();

// Stored tags retain unknown keys; new machines write only fields this SDK
// knows. An environment machine's omitted size is the environment's default.
const WorkstreamMachineSchema = MissionMachineSchema.extend({
  target: z.discriminatedUnion('kind', [
    NoSizeLocalTargetSchema,
    NoSizeComputerTargetSchema,
    templateTarget
      .extend({ size: WorkstreamMachineSizeSchema.optional() })
      .strip(),
  ]),
}).strip();

function refineWorkstreamSettings(
  {
    machines = [],
    defaultMachineLabel,
  }: {
    machines?: readonly {
      label: string;
      description?: string;
      target: MissionMachineTarget;
    }[];
    defaultMachineLabel?: string;
  },
  ctx: z.RefinementCtx
): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: 'custom', path, message });
  const reserved = normalizeMissionMachineLabel(
    MISSION_ORCHESTRATOR_MACHINE_LABEL
  );
  const labels = new Set<string>();
  machines.forEach(({ label, description = '' }, index) => {
    const normalized = normalizeMissionMachineLabel(label);
    if (
      label.length > MISSION_MACHINE_LABEL_MAX_LENGTH ||
      !MISSION_MACHINE_LABEL_PATTERN.test(label)
    ) {
      issue(
        ['machines', index, 'label'],
        `"${label}" must be at most ${MISSION_MACHINE_LABEL_MAX_LENGTH} letters, digits, spaces, "_", "." or "-", starting with a letter or digit`
      );
    } else if (normalized === reserved || labels.has(normalized)) {
      issue(
        ['machines', index, 'label'],
        normalized === reserved
          ? `"${label}" is reserved for the orchestrator's own machine`
          : `"${label}" is already used; labels are compared ignoring case`
      );
    }
    if (description.length > MISSION_MACHINE_DESCRIPTION_MAX_LENGTH) {
      issue(
        ['machines', index, 'description'],
        `A description is at most ${MISSION_MACHINE_DESCRIPTION_MAX_LENGTH} characters`
      );
    }
    labels.add(normalized);
  });
  const sizeHolders = new Map<string, string>();
  machines.forEach(({ label, target }, index) => {
    if (target.kind !== MissionMachineTargetKind.Template) return;
    const key = missionMachineListingKey(target);
    const holder = sizeHolders.get(key);
    if (holder === undefined) {
      sizeHolders.set(key, label);
    } else {
      issue(
        ['machines', index],
        `"${holder}" already uses this environment at ${target.size ? 'this' : 'the default'} computer size. Pick another size, or use "${holder}".`
      );
    }
  });
  if (
    defaultMachineLabel !== undefined &&
    !labels.has(normalizeMissionMachineLabel(defaultMachineLabel))
  ) {
    issue(
      ['defaultMachineLabel'],
      `"${defaultMachineLabel}" names no entry in machines`
    );
  }
}

/**
 * Settings a caller supplies to `unstable.workstreams.start` or
 * `unstable.workstreams.updateSettings`, checked before they are encoded onto
 * the orchestrator's tag. Every field is at least as strict as
 * the tag's reader, so the reader parses back what this accepts. It adds what
 * the reader leaves to writers: non-blank trimmed strings, the label and
 * description limits, label uniqueness, the reserved orchestrator label, a
 * default label that names a machine, and one machine per environment and
 * size. It also rejects the unknown agent reasoning effort the reader would
 * read as unset.
 */
export const WorkstreamSettingsInputSchema = z
  .object({
    machines: z.array(WorkstreamMachineSchema).optional(),
    defaultMachineLabel: NonBlankStringSchema.optional(),
    teamId: NonBlankStringSchema.max(128).optional(),
    symbol: NonBlankStringSchema.optional(),
    agentModel: NonBlankStringSchema.optional(),
    agentReasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
  })
  .superRefine(refineWorkstreamSettings);
export type WorkstreamMachine = NonNullable<
  z.input<typeof WorkstreamSettingsInputSchema>['machines']
>[number];
