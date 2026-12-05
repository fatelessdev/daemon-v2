import {
  MISSION_AGENT_COMPUTER_NAME_PREFIX,
  MissionV2SessionKind,
  MissionV2SessionTagMetadataSchema,
} from '@factory/common/session';
import {
  MISSION_MACHINE_DESCRIPTION_MAX_LENGTH,
  MISSION_MACHINE_LABEL_MAX_LENGTH,
  MISSION_ORCHESTRATOR_MACHINE_LABEL,
  MissionMachineRemovalMode,
  MissionMachineTargetKind,
  MissionRemoteMachineTargetInputSchema,
  missionMachineListingKey,
  missionMachineTargetKey,
  normalizeMissionMachineLabel,
  parseMissionV2SessionTag,
  withMissionMachineSize,
} from '@factory/droid-sdk-core/protocol/session';

import { CONNECTED_MODEL_PROVIDERS } from '../models/connectedProviders';
import { getCustomModelProviderId } from '../models/customModels';
import {
  EMPTY_MISSION_MACHINE_SNAPSHOT,
  ORCHESTRATOR_TEMPLATE_NOTE,
} from './constants';
import {
  MissionAgentMachinesKind,
  MissionMachineDescriptionIssue,
  MissionMachineRemovalStanding,
  MissionMachinesPhrase,
} from './enums';

import type {
  MissionAgentMachinesSummary,
  MissionMachineOption,
  MissionMachineRemovalStatus,
  MissionMachineSnapshot,
  MissionMachinesDescription,
  MissionMachinesPhraser,
} from './types';
import type {
  MissionMachine,
  MissionMachineComputerSize,
  MissionMachineTarget,
  MissionRemoteMachineTarget,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import type { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';

/**
 * SpawnAgent records template provenance on the agent, so it survives a
 * renamed or unavailable Computer. Pointer-only registrations use the legacy
 * agent-owned computer name; a shared template-created computer is not enough.
 */
export function getMissionAgentTemplateId({
  sessionId,
  tags,
  computer,
}: {
  sessionId: string;
  tags?: readonly SessionTag[];
  computer?: { name: string; templateId?: string | null } | null;
}): string | undefined {
  const identity = parseMissionV2SessionTag(
    tags,
    MissionV2SessionTagMetadataSchema
  );
  const taggedTemplateId =
    identity?.kind === MissionV2SessionKind.Agent
      ? identity.templateId
      : undefined;
  return (
    taggedTemplateId ??
    (computer?.name === `${MISSION_AGENT_COMPUTER_NAME_PREFIX}${sessionId}`
      ? (computer.templateId ?? undefined)
      : undefined)
  );
}

/** The label of the machine SpawnAgent stamped on the agent's tag, if any. */
export function getMissionAgentMachineLabel(
  tags: readonly SessionTag[] | undefined
): string | undefined {
  const identity = parseMissionV2SessionTag(
    tags,
    MissionV2SessionTagMetadataSchema
  );
  return identity?.kind === MissionV2SessionKind.Agent
    ? identity.machineLabel
    : undefined;
}

/** The mission machine `label` names, matched the way labels are compared everywhere else. */
export function findMissionMachine<T extends Pick<MissionMachine, 'label'>>(
  machines: readonly T[],
  label: string
): T | undefined {
  const wanted = normalizeMissionMachineLabel(label);
  return machines.find(
    (machine) => normalizeMissionMachineLabel(machine.label) === wanted
  );
}

/**
 * Whether a lead's active machine list offers SpawnAgent a machine other than
 * this one. Removed machines don't count: an agent can't be placed on them.
 */
export function hasSelectableMissionMachines(
  machines: readonly { target: { kind: string } }[] | undefined
): boolean {
  return (machines ?? []).some(
    (machine) => machine.target.kind !== MissionMachineTargetKind.Local
  );
}

/** Whether `machine` is a template, which starts a fresh computer for each agent. */
export function isMissionTemplateMachine(
  machine: Pick<MissionMachine, 'target'>
): boolean {
  return machine.target.kind === MissionMachineTargetKind.Template;
}

/**
 * Whether `target` is a machine other than the orchestrator's: a template
 * provisions a fresh computer, and any computer but the one the orchestrator
 * runs on is another machine.
 */
export function isMissionMachineElsewhere(
  target: MissionMachineTarget,
  orchestratorComputerId: string | undefined
): boolean {
  return (
    target.kind === MissionMachineTargetKind.Template ||
    (target.kind === MissionMachineTargetKind.Computer &&
      target.computerId !== orchestratorComputerId)
  );
}

/**
 * Whether a custom model resolves on every machine of the user: connection
 * sync writes each connected account's provider under its canonical id, so
 * only that id's rows exist on a fresh machine. A provider entry the user
 * wrote under another id leases the same credential but exists only where
 * that entry does.
 */
function isPortableConnectedModel(model: {
  id: string;
  credentialSource?: CustomModelCredentialSource;
}): boolean {
  if (model.credentialSource === undefined) return false;
  const providerId = getCustomModelProviderId(model.id);
  return CONNECTED_MODEL_PROVIDERS.some(
    (provider) =>
      provider.credentialSource === model.credentialSource &&
      provider.providerType === providerId
  );
}

/**
 * Whether a workstream's agents may be offered a custom model from the
 * orchestrator's catalog. An organization's model and one leased from an
 * account the user connected resolve on every machine the user's agents run
 * on. Any other custom model is configured in the orchestrator machine's own
 * settings, so it is offered only while no agent can start elsewhere: another
 * machine lacks its configuration and would fail the agent's first model call.
 */
export function isCustomModelOfferedToMissionAgents({
  model,
  isOrganizationModel,
  machines,
  orchestratorComputerId,
}: {
  model: { id: string; credentialSource?: CustomModelCredentialSource };
  isOrganizationModel: boolean;
  machines: readonly MissionMachine[];
  /** Absent when the orchestrator runs on a device with no computer record. */
  orchestratorComputerId: string | undefined;
}): boolean {
  return (
    isOrganizationModel ||
    isPortableConnectedModel(model) ||
    !machines.some(({ target }) =>
      isMissionMachineElsewhere(target, orchestratorComputerId)
    )
  );
}

/** A listed or removed machine's target as this version reads it, with its keys. */
function readMissionRemoteMachineTarget(
  target: unknown
):
  | { key: string; targetKey: string; target: MissionRemoteMachineTarget }
  | undefined {
  const parsed = MissionRemoteMachineTargetInputSchema.safeParse(target);
  if (!parsed.success) return undefined;
  return {
    key: missionMachineListingKey(parsed.data),
    targetKey: missionMachineTargetKey(parsed.data),
    target: parsed.data,
  };
}

/** Whether this version enforces a removal recorded with `mode`; others stay inert. */
export function isEnforceableMissionMachineRemovalMode(
  mode: string
): mode is MissionMachineRemovalMode {
  return (
    mode === MissionMachineRemovalMode.StopNow ||
    mode === MissionMachineRemovalMode.WindDown
  );
}

/** A label for a target, matched as SpawnAgent stamps it on agents. */
function labelKeyOf(label: unknown, targetKey: string): string | undefined {
  return typeof label === 'string'
    ? `${normalizeMissionMachineLabel(label)}\0${targetKey}`
    : undefined;
}

/**
 * Each removal record, in order, with where it stands. A machine is a target
 * at an exact size: an environment unsized and the same environment at a
 * size are two machines. A machine listed again, at its size or under its
 * label for its target, cancels all its removals. Otherwise removals are
 * recorded in order, so a machine's latest one governs it, whatever its
 * mode, and earlier ones are superseded. Enforcement, the machines notice,
 * the removal wake and taking a label back all read records through this.
 *
 * `byTarget` reads as versions before labels were stamped on agents did,
 * for an agent that can't tell two sizes of its environment apart: a
 * target's latest removal governs it until any machine lists the target.
 */
export function getMissionMachineRemovalStandings<
  Removal extends { target?: unknown; label?: unknown },
>(
  state: {
    machines?: readonly { label: string; target: unknown }[];
    removedMachines?: readonly Removal[];
  },
  { byTarget = false }: { byTarget?: boolean } = {}
): MissionMachineRemovalStatus<Removal>[] {
  const listed = new Map<string, string>();
  for (const machine of state.machines ?? []) {
    const read = readMissionRemoteMachineTarget(machine.target);
    if (!read) continue;
    listed.set(byTarget ? read.targetKey : read.key, machine.label);
    const labelKey = labelKeyOf(machine.label, read.targetKey);
    if (!byTarget && labelKey) listed.set(labelKey, machine.label);
  }
  const removals = state.removedMachines ?? [];
  const reads = removals.map((removal) =>
    readMissionRemoteMachineTarget(removal.target)
  );
  const keyOf = (read: NonNullable<(typeof reads)[number]>) =>
    byTarget ? read.targetKey : read.key;
  const latestIndex = new Map<string, number>();
  reads.forEach((read, index) => {
    if (read) latestIndex.set(keyOf(read), index);
  });
  return removals.map(
    (removal, index): MissionMachineRemovalStatus<Removal> => {
      const read = reads[index];
      if (!read) {
        return { standing: MissionMachineRemovalStanding.Unreadable, removal };
      }
      const key = keyOf(read);
      const labelKey = byTarget
        ? undefined
        : labelKeyOf(removal.label, read.targetKey);
      const listedAs =
        listed.get(key) ??
        (labelKey === undefined ? undefined : listed.get(labelKey));
      const found = { removal, key, target: read.target };
      if (listedAs !== undefined) {
        return {
          standing: MissionMachineRemovalStanding.Relisted,
          ...found,
          listedAs,
        };
      }
      return {
        standing:
          latestIndex.get(key) === index
            ? MissionMachineRemovalStanding.InForce
            : MissionMachineRemovalStanding.Superseded,
        ...found,
      };
    }
  );
}
/** The stored size of an environment machine; undefined for any other target. */
export function missionMachineSize(
  target: MissionMachineTarget
): MissionMachineComputerSize | undefined {
  return target.kind === MissionMachineTargetKind.Template
    ? target.size
    : undefined;
}

/**
 * Derives a valid label from a machine or template name without exposing
 * machine IDs, suffixing " 2", " 3", ... until it is unique (ignoring case)
 * against `existingLabels` and the reserved orchestrator label.
 */
export function newMissionMachineLabel(
  name: string,
  existingLabels: readonly string[]
): string {
  const base =
    name
      .replace(/[^A-Za-z0-9 _.-]/g, '-')
      .replace(/^[^A-Za-z0-9]+/, '')
      .slice(0, MISSION_MACHINE_LABEL_MAX_LENGTH)
      .trim() || 'Machine';
  const labels = new Set(
    [MISSION_ORCHESTRATOR_MACHINE_LABEL, ...existingLabels].map(
      normalizeMissionMachineLabel
    )
  );
  let label = base;
  let suffix = 2;
  while (labels.has(normalizeMissionMachineLabel(label))) {
    const ending = ` ${suffix++}`;
    label = `${base.slice(0, MISSION_MACHINE_LABEL_MAX_LENGTH - ending.length).trimEnd()}${ending}`;
  }
  return label;
}

/** A machine the user's Mission Defaults name, before availability is checked. */
interface MissionDefaultsMachineEntry {
  target: MissionMachineTarget;
  description: string;
  /** Environment machines only; absent: the environment's default size. */
  size?: MissionMachineComputerSize;
}

interface MissionMachineEntry extends MissionDefaultsMachineEntry {
  isDefault?: boolean;
}

/** The optional description as the tag stores it: trimmed, and absent when blank. */
export function missionMachineDescription(
  description: string
): Pick<MissionMachine, 'description'> {
  const trimmed = description.trim();
  return trimmed ? { description: trimmed } : {};
}

/** Why a user-entered machine description cannot be saved; undefined when it can. */
export function missionMachineDescriptionIssue(
  description: string
): MissionMachineDescriptionIssue | undefined {
  const trimmed = description.trim();
  if (!trimmed) return MissionMachineDescriptionIssue.Required;
  if (trimmed.length > MISSION_MACHINE_DESCRIPTION_MAX_LENGTH) {
    return MissionMachineDescriptionIssue.TooLong;
  }
  return undefined;
}

/** The user's description of the orchestrator's template, followed by the note, within the tag's limit. */
function orchestratorTemplateDescription(userDescription = ''): string {
  const room =
    MISSION_MACHINE_DESCRIPTION_MAX_LENGTH -
    ORCHESTRATOR_TEMPLATE_NOTE.length -
    1;
  const own = userDescription.trim().slice(0, Math.max(room, 0)).trim();
  return own
    ? `${own} ${ORCHESTRATOR_TEMPLATE_NOTE}`
    : ORCHESTRATOR_TEMPLATE_NOTE;
}

/**
 * The machine list a mission starts with, minus anything the orchestrator
 * cannot use. Agents may always run on the orchestrator's own machine. The
 * user's default machine comes first and stays the default, unless it is
 * the orchestrator's own computer, which agents already default to; a
 * template orchestrator's template follows, and becomes the default only
 * when the user's default is unset or unavailable; then their additional
 * machines. A computer or local orchestrator adds nothing beyond itself.
 * Labels are derived from the current machine names, so a rename shows up on
 * the next start. The result is a snapshot; later settings changes leave a
 * running mission alone. Unavailable machines are skipped quietly. An
 * environment may appear once per computer size, and a sized machine keeps
 * its size as `target.size`.
 */
export function buildMissionMachineSnapshot({
  orchestratorTarget,
  localComputerId,
  userDefaults,
  options,
}: {
  /** Absent until the user picks an orchestrator machine. */
  orchestratorTarget: MissionMachineTarget | undefined;
  /** This device's registered computer, which a local orchestrator also occupies. */
  localComputerId: string | undefined;
  /** The user's Mission Defaults; absent until loaded. */
  userDefaults:
    | {
        remoteDelegationEnabled: boolean;
        defaultMachine?: MissionDefaultsMachineEntry;
        machines: readonly MissionDefaultsMachineEntry[];
      }
    | undefined;
  options: readonly MissionMachineOption[];
}): MissionMachineSnapshot {
  if (!userDefaults?.remoteDelegationEnabled) {
    return EMPTY_MISSION_MACHINE_SNAPSHOT;
  }

  const machines: MissionMachine[] = [];
  const takenLabels: string[] = [];
  const takenKeys = new Set<string>();
  // Template targets never count as the orchestrator's own machine: each
  // agent on a template gets a fresh computer.
  const orchestratorKeys = new Set<string>();
  if (
    orchestratorTarget &&
    orchestratorTarget.kind !== MissionMachineTargetKind.Template
  ) {
    orchestratorKeys.add(missionMachineTargetKey(orchestratorTarget));
  }
  if (
    localComputerId &&
    orchestratorTarget?.kind === MissionMachineTargetKind.Local
  ) {
    orchestratorKeys.add(
      missionMachineTargetKey({
        kind: MissionMachineTargetKind.Computer,
        computerId: localComputerId,
      })
    );
  }
  const findOption = (target: MissionMachineTarget) => {
    const key = missionMachineTargetKey(target);
    return options.find(
      (option) => missionMachineTargetKey(option.target) === key
    );
  };

  const { defaultMachine } = userDefaults;
  const defaultEntry: MissionMachineEntry | undefined = defaultMachine && {
    ...defaultMachine,
    isDefault: true,
  };
  const userMachines: readonly MissionMachineEntry[] = userDefaults.machines;
  const orchestratorTemplateSource =
    orchestratorTarget?.kind === MissionMachineTargetKind.Template
      ? [...(defaultEntry ? [defaultEntry] : []), ...userMachines].find(
          ({ target }) =>
            missionMachineTargetKey(target) ===
            missionMachineTargetKey(orchestratorTarget)
        )
      : undefined;
  // A size on the orchestrator's own target, such as an agent profile's,
  // is the one its computer starts at, so its agents get it too.
  const orchestratorTemplateSize =
    orchestratorTarget?.kind === MissionMachineTargetKind.Template
      ? (orchestratorTarget.size ?? orchestratorTemplateSource?.size)
      : undefined;
  const orchestratorTemplateEntry: MissionMachineEntry | undefined =
    orchestratorTarget?.kind === MissionMachineTargetKind.Template
      ? {
          target: orchestratorTarget,
          description: orchestratorTemplateDescription(
            orchestratorTemplateSource?.description
          ),
          ...(orchestratorTemplateSize && { size: orchestratorTemplateSize }),
          isDefault: true,
        }
      : undefined;
  // When the default is the orchestrator's template, the orchestrator's
  // entry stands in for it so the machine is listed once and keeps the note.
  // Later duplicates are dropped below (an environment by its size, any
  // other target by itself), and only the first available default wins.
  const defaultIsOrchestratorTemplate =
    defaultEntry !== undefined &&
    orchestratorTemplateEntry !== undefined &&
    missionMachineTargetKey(defaultEntry.target) ===
      missionMachineTargetKey(orchestratorTemplateEntry.target);
  const entries: MissionMachineEntry[] = [
    ...(defaultEntry && !defaultIsOrchestratorTemplate ? [defaultEntry] : []),
    ...(orchestratorTemplateEntry ? [orchestratorTemplateEntry] : []),
    ...userMachines,
  ];

  // Without a default, an omitted SpawnAgent target means the orchestrator
  // machine, so the label stays undefined.
  let defaultMachineLabel: string | undefined;
  for (const { target, description, size, isDefault } of entries) {
    const targetKey = missionMachineTargetKey(target);
    const sized = withMissionMachineSize(target, size);
    const key = missionMachineListingKey(sized);
    if (orchestratorKeys.has(targetKey) || takenKeys.has(key)) continue;
    const option = findOption(target);
    if (!option || option.unavailableReason !== undefined) continue;
    const label = newMissionMachineLabel(option.name, takenLabels);
    takenLabels.push(label);
    takenKeys.add(key);
    if (isDefault && defaultMachineLabel === undefined) {
      defaultMachineLabel = label;
    }
    machines.push({
      label,
      target: sized,
      ...missionMachineDescription(description),
    });
  }

  return { machines, defaultMachineLabel };
}

/**
 * Which machines a new mission's agents may use besides the orchestrator's:
 * the user's default machine, their other machines, or both. Undefined when
 * the snapshot lists none.
 */
export function summarizeMissionAgentMachines({
  machines,
  defaultMachineLabel,
}: MissionMachineSnapshot): MissionAgentMachinesSummary | undefined {
  const count = machines.filter(
    (machine) => machine.label !== defaultMachineLabel
  ).length;
  if (defaultMachineLabel && count > 0) {
    return {
      kind: MissionAgentMachinesKind.DefaultAndYours,
      defaultMachine: defaultMachineLabel,
      count,
    };
  }
  if (defaultMachineLabel) {
    return {
      kind: MissionAgentMachinesKind.DefaultOnly,
      defaultMachine: defaultMachineLabel,
    };
  }
  if (count > 0) return { kind: MissionAgentMachinesKind.YoursOnly, count };
  return undefined;
}

type FormatMissionMachineList = (
  items: readonly string[],
  options?: Intl.ListFormatOptions
) => string;

/**
 * Names a set of machines as one noun phrase, or `undefined` when it has
 * none. A `Local` target is the orchestrator's own machine, which callers
 * name separately, so it contributes no label.
 */
function describeMachineSet({
  machines,
  phrase,
  formatList,
}: {
  machines: readonly MissionMachine[];
  phrase: MissionMachinesPhraser;
  formatList: FormatMissionMachineList;
}): string | undefined {
  const labelsOf = (kind: MissionMachineTargetKind) =>
    machines.flatMap((machine) =>
      machine.target.kind === kind ? [machine.label] : []
    );
  const computers = labelsOf(MissionMachineTargetKind.Computer);
  const templates = labelsOf(MissionMachineTargetKind.Template);
  const yourMachines = phrase(MissionMachinesPhrase.YourMachines, {
    count: computers.length,
    machines: formatList(computers, { type: 'unit' }),
  });
  const freshComputer = phrase(MissionMachinesPhrase.FreshComputerFrom, {
    count: templates.length,
    environments: formatList(
      templates.map((name) =>
        phrase(MissionMachinesPhrase.TemplateName, { name })
      ),
      { type: 'disjunction' }
    ),
  });
  if (templates.length === 0) {
    return computers.length === 0 ? undefined : yourMachines;
  }
  return computers.length === 0
    ? freshComputer
    : phrase(MissionMachinesPhrase.FreshComputerOrYourMachines, {
        freshComputer,
        yourMachines,
      });
}

/**
 * Where a mission's agents run: the machine an agent gets when the
 * orchestrator names none, and the other machines it may pick instead.
 */
export function describeMissionMachines({
  machines,
  defaultMachineLabel,
  phrase,
  formatList,
}: {
  machines: readonly MissionMachine[];
  defaultMachineLabel?: string;
  phrase: MissionMachinesPhraser;
  formatList: FormatMissionMachineList;
}): MissionMachinesDescription {
  // Agents fall back to the orchestrator's machine when the label names no
  // entry, so a stale label must not be described as the default.
  const defaultMachine =
    defaultMachineLabel === undefined
      ? undefined
      : findMissionMachine(machines, defaultMachineLabel);
  const defaultPhrase =
    defaultMachine === undefined
      ? undefined
      : describeMachineSet({ machines: [defaultMachine], phrase, formatList });
  const otherMachines = describeMachineSet({
    machines:
      defaultPhrase === undefined
        ? machines
        : machines.filter((machine) => machine !== defaultMachine),
    phrase,
    formatList,
  });
  return {
    defaultMachine:
      defaultPhrase ?? phrase(MissionMachinesPhrase.OrchestratorMachine),
    ...(otherMachines === undefined ? {} : { otherMachines }),
  };
}
