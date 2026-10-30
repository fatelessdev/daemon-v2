import {
  MISSION_MACHINE_DESCRIPTION_MAX_LENGTH,
  MISSION_MACHINE_LABEL_MAX_LENGTH,
  MISSION_ORCHESTRATOR_MACHINE_LABEL,
  MissionMachineTargetKind,
} from '@factory/common/session';

import {
  EMPTY_MISSION_MACHINE_SNAPSHOT,
  ORCHESTRATOR_TEMPLATE_NOTE,
} from './constants';
import { MissionAgentMachinesKind, MissionMachinesPhrase } from './enums';
import { assertNever } from '../errors';

import type {
  MissionAgentMachinesSummary,
  MissionMachineOption,
  MissionMachineSnapshot,
  MissionMachinesDescription,
  MissionMachinesPhraser,
} from './types';
import type { UserMissionDefaultSettings } from '@factory/common/api/user';
import type {
  MissionMachine,
  MissionMachineTarget,
} from '@factory/common/session';

/** Labels are derived from machine names and model-typed at spawn; compare loosely. */
export function normalizeMissionMachineLabel(label: string): string {
  return label.trim().toLowerCase();
}

/** The mission machine `label` names, matched the way labels are compared everywhere else. */
export function findMissionMachine(
  machines: readonly MissionMachine[],
  label: string
): MissionMachine | undefined {
  const wanted = normalizeMissionMachineLabel(label);
  return machines.find(
    (machine) => normalizeMissionMachineLabel(machine.label) === wanted
  );
}

/** Stable identity of a target, for dedupe and picker item ids. */
export function missionMachineTargetKey(target: MissionMachineTarget): string {
  switch (target.kind) {
    case MissionMachineTargetKind.Local:
      return 'local';
    case MissionMachineTargetKind.Computer:
      return `computer:${target.computerId}`;
    case MissionMachineTargetKind.Template:
      return `template:${target.templateId}`;
    default:
      return assertNever(target);
  }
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
interface MissionMachineEntry {
  target: MissionMachineTarget;
  description: string;
  isDefault?: boolean;
}

/** The optional description as the tag stores it: trimmed, and absent when blank. */
function missionMachineDescription(
  description: string
): Pick<MissionMachine, 'description'> {
  const trimmed = description.trim();
  return trimmed ? { description: trimmed } : {};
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
 * user's default template comes first and stays the default; a template
 * orchestrator's template follows, and becomes the default only when the
 * user's default is unset or unavailable; then their additional machines. A
 * computer or local orchestrator adds nothing beyond itself. Labels are
 * derived from the current machine names, so a rename shows up on the next
 * start. The result is a snapshot; later settings changes leave a running
 * mission alone. Unavailable machines are skipped quietly.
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
  userDefaults: UserMissionDefaultSettings | undefined;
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

  const { defaultTemplate } = userDefaults;
  const defaultEntry: MissionMachineEntry | undefined = defaultTemplate && {
    target: {
      kind: MissionMachineTargetKind.Template,
      templateId: defaultTemplate.templateId,
    },
    description: defaultTemplate.description,
    isDefault: true,
  };
  const orchestratorTemplateEntry: MissionMachineEntry | undefined =
    orchestratorTarget?.kind === MissionMachineTargetKind.Template
      ? {
          target: orchestratorTarget,
          description: orchestratorTemplateDescription(
            [
              ...(defaultEntry ? [defaultEntry] : []),
              ...userDefaults.machines,
            ].find(
              ({ target }) =>
                missionMachineTargetKey(target) ===
                missionMachineTargetKey(orchestratorTarget)
            )?.description
          ),
          isDefault: true,
        }
      : undefined;
  // When the default template is the orchestrator's, the orchestrator's
  // entry stands in for it so the machine is listed once and keeps the note.
  // Later duplicates are dropped by target below, and only the first
  // available default wins.
  const defaultIsOrchestratorTemplate =
    defaultEntry !== undefined &&
    orchestratorTemplateEntry !== undefined &&
    missionMachineTargetKey(defaultEntry.target) ===
      missionMachineTargetKey(orchestratorTemplateEntry.target);
  const entries: MissionMachineEntry[] = [
    ...(defaultEntry && !defaultIsOrchestratorTemplate ? [defaultEntry] : []),
    ...(orchestratorTemplateEntry ? [orchestratorTemplateEntry] : []),
    ...userDefaults.machines,
  ];

  // Without a default, an omitted SpawnAgent target means the orchestrator
  // machine, so the label stays undefined.
  let defaultMachineLabel: string | undefined;
  for (const { target, description, isDefault } of entries) {
    const key = missionMachineTargetKey(target);
    if (orchestratorKeys.has(key) || takenKeys.has(key)) continue;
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
      target,
      ...missionMachineDescription(description),
    });
  }

  return { machines, defaultMachineLabel };
}

/**
 * Which machines a new mission's agents may use besides the orchestrator's:
 * the user's default template, their other machines, or both. Undefined when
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
