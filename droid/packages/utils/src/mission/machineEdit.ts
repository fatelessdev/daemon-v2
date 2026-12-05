import { USER_MISSION_MACHINES_MAX } from '@factory/common/api/user';
import {
  SHARED_FOLDER_REFUSAL_MESSAGES,
  SharedFolderRefusalMessageKey,
} from '@factory/common/organization';
import {
  applySessionTagPatch,
  isMissionV2Lead,
  MISSION_MACHINE_DESCRIPTION_MAX_LENGTH,
  MISSION_ORCHESTRATOR_MACHINE_LABEL,
  MISSION_V2_SESSION_TAG,
  MissionMachineRemovalMode,
  MissionMachineTargetKind,
  MissionV2SessionKind,
  normalizeMissionMachineLabel,
  missionMachineListingKey,
  missionMachineTargetKey,
  withMissionMachineSize,
} from '@factory/droid-sdk-core/protocol/session';

import {
  getMissionV2SessionTagMetadata,
  getMissionV2SessionTagPointer,
  readMissionV2MachineListsStrict,
  withMissionV2MachineMetadata,
} from '../session';
import {
  MISSION_MACHINE_EDIT_NOT_LEAD_MESSAGE,
  MISSION_MACHINE_SIZE_TAKEN,
} from './constants';
import {
  MissionMachineEditFailureReason,
  MissionMachineRemovalStanding,
  MissionMachineSizeConflictRole,
} from './enums';
import { MissionMachineEditError } from './errors';
import {
  findMissionMachine,
  getMissionMachineRemovalStandings,
  isEnforceableMissionMachineRemovalMode,
  isMissionMachineElsewhere,
  missionMachineDescription,
  missionMachineSize,
  newMissionMachineLabel,
} from './machineLabels';
import { formatMissionMachineSize } from './missionDefaultsDraft';

import type {
  MissionMachineEditInput,
  MissionMachineSizeRefusalData,
} from './types';
import type {
  MissionMachine,
  MissionMachinesEdit,
  MissionMachineTarget,
  MissionRemovedMachine,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';

function oneMachineRefusal(): MissionMachineEditError {
  return new MissionMachineEditError(
    MissionMachineEditFailureReason.OneMachine,
    SHARED_FOLDER_REFUSAL_MESSAGES[SharedFolderRefusalMessageKey.OneMachine]
  );
}

function unknownLabelRefusal(label: string): MissionMachineEditError {
  return new MissionMachineEditError(
    MissionMachineEditFailureReason.UnknownMachineLabel,
    `No listed workstream machine matches "${label}"`
  );
}

function notEnvironmentRefusal(): MissionMachineEditError {
  return new MissionMachineEditError(
    MissionMachineEditFailureReason.NotEnvironmentMachine,
    'Only environment machines have a computer size'
  );
}

/**
 * The listed machines after an edit's size changes (`sizes`), which name
 * machines still listed after its removals. Refuses every size change the
 * reducer refuses, so a caller can read before applying the edit.
 */
export function applyMissionMachineSizeEdits({
  machines,
  sizes = {},
}: {
  machines: readonly MissionMachine[];
  sizes: MissionMachinesEdit['sizes'];
}): {
  machines: MissionMachine[];
  /** Normalized labels of the machines whose size the edit sets or clears. */
  sizedLabels: Set<string>;
} {
  let next = [...machines];
  const sizedLabels = new Set<string>();
  for (const [label, size] of Object.entries(sizes)) {
    const machine = findMissionMachine(next, label);
    if (!machine) throw unknownLabelRefusal(label);
    if (machine.target.kind !== MissionMachineTargetKind.Template) {
      throw notEnvironmentRefusal();
    }
    const key = normalizeMissionMachineLabel(machine.label);
    if (sizedLabels.has(key)) {
      throw new MissionMachineEditError(
        MissionMachineEditFailureReason.DuplicateComputerSize,
        "A machine's computer size can only be edited once per request"
      );
    }
    sizedLabels.add(key);
    const resized = {
      ...machine,
      target: withMissionMachineSize(machine.target, size ?? undefined),
    };
    next = next.map((candidate) =>
      candidate === machine ? resized : candidate
    );
  }
  return { machines: next, sizedLabels };
}

/**
 * The additions that list a new machine, the first of each identity. An
 * addition matching a listed machine keeps that entry, so a writer can resend
 * its additions without first reading what is already there. An environment
 * is one machine per exact size, and an unsized addition matches only an
 * unsized machine. `machines` must already hold the edit's size changes, so
 * an edit can resize a machine and add its environment at the old size.
 */
export function newMissionMachineAdditions<
  Addition extends { target: MissionMachineTarget },
>({
  machines,
  additions,
}: {
  machines: readonly Pick<MissionMachine, 'target'>[];
  additions: readonly Addition[];
}): Addition[] {
  const listedKeys = new Set(
    machines.map(({ target }) => missionMachineListingKey(target))
  );
  return additions.filter((addition) => {
    const key = missionMachineListingKey(addition.target);
    if (listedKeys.has(key)) return false;
    listedKeys.add(key);
    return true;
  });
}

/** The refusal for `machine` taking the size `clash` already runs at. */
function sizeTakenRefusal({
  machine,
  clash,
  defaultMachineLabel,
}: {
  machine: Pick<MissionMachine, 'label' | 'target'>;
  clash: Pick<MissionMachine, 'label'>;
  defaultMachineLabel: string | undefined;
}): MissionMachineEditError {
  const size = missionMachineSize(machine.target);
  const data: MissionMachineSizeRefusalData = {
    reason: MISSION_MACHINE_SIZE_TAKEN,
    label: machine.label,
    clashLabel: clash.label,
    clashRole:
      defaultMachineLabel !== undefined &&
      normalizeMissionMachineLabel(defaultMachineLabel) ===
        normalizeMissionMachineLabel(clash.label)
        ? MissionMachineSizeConflictRole.Default
        : MissionMachineSizeConflictRole.Additional,
    ...(size && { size }),
  };
  const sizeText = size ? formatMissionMachineSize(size) : 'the default size';
  return new MissionMachineEditError(
    MissionMachineEditFailureReason.ComputerSizeConflict,
    `${clash.label} already uses this environment at ${sizeText}; choose another size for ${machine.label}`,
    { data }
  );
}

/**
 * The label a target added back takes again, from its removal in force, and
 * the removal records that hold that label. Only when that removal has a mode
 * this version enforces and every record holding the label is such a removal
 * of this target: a different target with the same name never gets it, and
 * neither does a target with an older removal of that label in a mode this
 * version keeps as it is.
 */
function reclaimableLabel({
  key,
  machines,
  removedMachines,
}: {
  key: string;
  machines: readonly MissionMachine[];
  removedMachines: readonly MissionRemovedMachine[];
}): { label: string; holders: Set<MissionRemovedMachine> } | undefined {
  const standings = getMissionMachineRemovalStandings({
    machines,
    removedMachines,
  });
  const inForce = standings.find(
    (status) =>
      status.standing === MissionMachineRemovalStanding.InForce &&
      status.key === key
  )?.removal;
  if (
    !inForce ||
    !isEnforceableMissionMachineRemovalMode(inForce.mode) ||
    normalizeMissionMachineLabel(inForce.label) ===
      MISSION_ORCHESTRATOR_MACHINE_LABEL ||
    findMissionMachine(machines, inForce.label)
  ) {
    return undefined;
  }
  const label = normalizeMissionMachineLabel(inForce.label);
  const holders = standings.filter(
    ({ removal }) => normalizeMissionMachineLabel(removal.label) === label
  );
  return holders.every(
    (status) =>
      status.standing !== MissionMachineRemovalStanding.Unreadable &&
      status.key === key &&
      isEnforceableMissionMachineRemovalMode(status.removal.mode)
  )
    ? {
        label: inForce.label,
        holders: new Set(holders.map(({ removal }) => removal)),
      }
    : undefined;
}

/**
 * Validates a live machine edit and applies it to the orchestrator's tag.
 * Listed and removed labels stay reserved for their targets, so a target
 * added back takes its old label again, and unrelated raw metadata survives.
 * Every refusal of an edit comes from here.
 */
export function applyMissionV2MachineEdit({
  tags,
  sessionId,
  edit,
  machineNames = new Map(),
  orchestratorComputerId,
  oneMachine,
  editor,
  now = Date.now(),
}: MissionMachineEditInput): SessionTag[] {
  // The pointer reads the role without the machine lists, so a list this
  // version can't read is reported as such.
  const pointer = getMissionV2SessionTagPointer(tags);
  if (
    (pointer?.kind !== MissionV2SessionKind.Orchestrator &&
      pointer?.kind !== MissionV2SessionKind.TopLevel) ||
    pointer.missionId !== sessionId
  ) {
    throw new MissionMachineEditError(
      MissionMachineEditFailureReason.NotOrchestrator,
      MISSION_MACHINE_EDIT_NOT_LEAD_MESSAGE
    );
  }
  const metadata = getMissionV2SessionTagMetadata(tags);
  const lists = readMissionV2MachineListsStrict(tags);
  if (!isMissionV2Lead(metadata) || !lists) {
    throw new MissionMachineEditError(
      MissionMachineEditFailureReason.UnreadableMachines,
      "This workstream has machines this version of Droid can't read; update Droid on the orchestrator computer"
    );
  }

  if (
    edit.seed &&
    (metadata.kind !== MissionV2SessionKind.TopLevel || metadata.machinesSeeded)
  ) {
    return tags ?? [];
  }

  let machines = [...lists.machines];
  let removedMachines: MissionRemovedMachine[] = [...lists.removedMachines];
  if (
    (edit.add ?? []).some(
      ({ target }) =>
        target.kind !== MissionMachineTargetKind.Template &&
        target.size !== undefined
    )
  ) {
    throw notEnvironmentRefusal();
  }
  const takenLabels = [
    ...machines.map((machine) => machine.label),
    ...removedMachines.map((machine) => machine.label),
  ];
  for (const removal of edit.remove ?? []) {
    const machine = findMissionMachine(machines, removal.label);
    if (
      normalizeMissionMachineLabel(removal.label) ===
        MISSION_ORCHESTRATOR_MACHINE_LABEL ||
      (machine &&
        !isMissionMachineElsewhere(machine.target, orchestratorComputerId))
    ) {
      throw new MissionMachineEditError(
        MissionMachineEditFailureReason.OrchestratorMachine,
        "The orchestrator's own machine cannot be removed"
      );
    }
    if (!machine) throw unknownLabelRefusal(removal.label);
    machines = machines.filter((candidate) => candidate !== machine);
    // Two sizes of one environment are two machines; the target's size tells
    // which of them the removal names once the label is no longer listed.
    removedMachines.push({
      label: machine.label,
      target: machine.target,
      removedAt: now,
      mode: removal.mode,
      ...(removal.mode === MissionMachineRemovalMode.WindDown
        ? { deadline: now + removal.windDownMs }
        : {}),
    });
  }
  // Applied before additions, so an addition is matched against the sizes
  // the edit leaves, not the ones it replaces.
  const resized = applyMissionMachineSizeEdits({
    machines,
    sizes: edit.sizes,
  });
  machines = resized.machines;
  const newAdditions = newMissionMachineAdditions({
    machines,
    additions: edit.add ?? [],
  });
  if (newAdditions.length > 0 && oneMachine) throw oneMachineRefusal();
  if (newAdditions.length > 0 && orchestratorComputerId === undefined) {
    throw new MissionMachineEditError(
      MissionMachineEditFailureReason.OrchestratorRemoteAccessDisabled,
      "Turn on Remote Control on the orchestrator's computer to add machines"
    );
  }
  if (
    newAdditions.length > 0 &&
    machines.length + newAdditions.length > USER_MISSION_MACHINES_MAX
  ) {
    throw new MissionMachineEditError(
      MissionMachineEditFailureReason.TooManyMachines,
      `A workstream can list at most ${USER_MISSION_MACHINES_MAX} agent machines`
    );
  }

  const descriptionFields = (value: string | undefined) => {
    const fields = missionMachineDescription(value ?? '');
    if (
      fields.description !== undefined &&
      fields.description.length > MISSION_MACHINE_DESCRIPTION_MAX_LENGTH
    ) {
      throw new MissionMachineEditError(
        MissionMachineEditFailureReason.DescriptionTooLong,
        `A machine description can contain at most ${MISSION_MACHINE_DESCRIPTION_MAX_LENGTH} characters`
      );
    }
    return fields;
  };
  for (const addition of newAdditions) {
    if (
      addition.target.kind === MissionMachineTargetKind.Computer &&
      addition.target.computerId === orchestratorComputerId
    ) {
      throw new MissionMachineEditError(
        MissionMachineEditFailureReason.OrchestratorMachine,
        "The orchestrator's own computer cannot be added as an agent machine"
      );
    }
    const name = machineNames.get(missionMachineTargetKey(addition.target));
    if (name === undefined) {
      throw new MissionMachineEditError(
        MissionMachineEditFailureReason.MachineUnavailable,
        'The machine is unavailable'
      );
    }
    // Listing a removed machine again, at the same size, takes its label
    // back and cancels its removal. Any other size is a new machine, and the
    // removed one keeps winding down under its label.
    const key = missionMachineListingKey(addition.target);
    const reclaimed = reclaimableLabel({ key, machines, removedMachines });
    // The removals that held the label leave the removed list: a label both
    // listed and removed would read as removed to an older SpawnAgent, which
    // checks removals first.
    if (reclaimed !== undefined) {
      removedMachines = removedMachines.filter(
        (removal) => !reclaimed.holders.has(removal)
      );
    }
    const label = reclaimed?.label ?? newMissionMachineLabel(name, takenLabels);
    takenLabels.push(label);
    machines.push({
      label,
      target: addition.target,
      ...descriptionFields(addition.description),
      ...(editor && { addedBy: editor }),
    });
  }

  const describedLabels = new Set<string>();
  for (const [label, description] of Object.entries(edit.descriptions ?? {})) {
    const machine = findMissionMachine(machines, label);
    if (!machine) throw unknownLabelRefusal(label);
    const key = normalizeMissionMachineLabel(label);
    if (describedLabels.has(key)) {
      throw new MissionMachineEditError(
        MissionMachineEditFailureReason.DuplicateDescription,
        'A machine description can only be edited once per request'
      );
    }
    describedLabels.add(key);
    const { description: _previous, ...entry } = machine;
    machines = machines.map((candidate) =>
      candidate === machine
        ? { ...entry, ...descriptionFields(description) }
        : candidate
    );
  }

  const seedDefaultTarget = edit.seed?.defaultMachineTarget;
  const seedDefaultKey =
    seedDefaultTarget && missionMachineListingKey(seedDefaultTarget);
  const defaultLabel =
    seedDefaultKey !== undefined
      ? machines.find(
          ({ target }) => missionMachineListingKey(target) === seedDefaultKey
        )?.label
      : edit.defaultMachineLabel === undefined
        ? metadata.defaultMachineLabel
        : (edit.defaultMachineLabel ?? undefined);
  const defaultMachine =
    defaultLabel === undefined
      ? undefined
      : findMissionMachine(machines, defaultLabel);
  if (edit.defaultMachineLabel != null && !defaultMachine) {
    throw unknownLabelRefusal(edit.defaultMachineLabel);
  }

  // Checked once every size is applied, so two machines can trade sizes in
  // one request.
  for (const machine of machines) {
    if (!resized.sizedLabels.has(normalizeMissionMachineLabel(machine.label))) {
      continue;
    }
    const key = missionMachineListingKey(machine.target);
    const clash = machines.find(
      (other) =>
        other !== machine && missionMachineListingKey(other.target) === key
    );
    if (clash) {
      throw sizeTakenRefusal({
        machine,
        clash,
        defaultMachineLabel: defaultMachine?.label,
      });
    }
  }

  // A default saved before the workstream was confined stays until changed.
  if (
    oneMachine &&
    edit.defaultMachineLabel != null &&
    defaultMachine &&
    isMissionMachineElsewhere(defaultMachine.target, orchestratorComputerId)
  ) {
    throw oneMachineRefusal();
  }
  const edited = withMissionV2MachineMetadata(tags, {
    machines,
    removedMachines,
    defaultMachineLabel: defaultMachine?.label,
  });
  // A top-level session's list counts as seeded from its first edit on, so
  // emptying it doesn't bring the seed back.
  return metadata.kind === MissionV2SessionKind.TopLevel
    ? applySessionTagPatch(edited, {
        [MISSION_V2_SESSION_TAG]: { machinesSeeded: 'true' },
      })
    : edited;
}
