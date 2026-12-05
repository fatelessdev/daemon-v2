import { MAX_COMPACTION_TOKEN_LIMIT } from '@factory/common/api/user';
import { MissionMachineTargetKind } from '@factory/droid-sdk-core/protocol/session';
import { assertNever } from '@factory/utils/errors';
import { formatNumber } from '@factory/utils/format';
import {
  defaultOfferedComputerSize,
  firstFreeMissionMachineSize,
  formatMissionMachineSize,
  hasMissionMachineSizeChoice,
  MissionDefaultsMachineRole,
  MissionDefaultsRebaseConflict,
  missionDefaultsDraftFromSettings,
  MissionMachineSizeConflictRole,
  missionMachineSizeChoices,
  missionDefaultsSizeConflicts,
  missionMachineListingKey,
  sameMissionDefaultsDraft,
  sameMissionMachineSize,
  withMissionMachineSize,
} from '@factory/utils/mission';

import { MissionDefaultsAccess } from '@/api/enums';
import { getI18n } from '@/i18n';

import type {
  UserMissionDefaultSettings,
  UserMissionDefaultSettingsWithSizes,
} from '@factory/common/api/user';
import type { SandboxEnvironment } from '@factory/common/api/v0/environments';
import type { OfferedComputerSize } from '@factory/droid-sdk-core/environments';
import type {
  MissionMachineComputerSize,
  MissionMachineTarget,
} from '@factory/droid-sdk-core/protocol/session';
import type {
  MissionDefaultsDraft,
  MissionDefaultsDraftMachine,
  MissionDefaultsSizeConflict,
} from '@factory/utils/mission';

/** The environments whose offers the editor reads sizes from. */
type SizeOfferEnvironment = Pick<SandboxEnvironment, 'id' | 'computerSizes'>;

/**
 * What the Mission Defaults row in `/missions` says; undefined hides it.
 * Empty until the settings are first read.
 */
export function getMissionDefaultsSummary(
  access: MissionDefaultsAccess,
  settings: UserMissionDefaultSettings | null | undefined
): string | undefined {
  const t = getI18n().t;
  switch (access) {
    case MissionDefaultsAccess.Unsupported:
      return undefined;
    case MissionDefaultsAccess.NeedsAccount:
      return t('common:missionDefaults.needsAccount');
    case MissionDefaultsAccess.Available:
      if (settings === undefined) return '';
      if (settings !== null && !settings.remoteDelegationEnabled) {
        return t('common:missionDefaults.summaryOff');
      }
      return t('common:missionDefaults.summaryOn', {
        count: settings?.machines.length ?? 0,
      });
    default: {
      const unreachable: never = access;
      return unreachable;
    }
  }
}

/**
 * The computers these defaults name, as the default machine or another. The
 * computer list leaves out an unlisted one, such as a template's, so what
 * draws them asks the inventory for them.
 */
export function missionDefaultsComputers(
  settings: UserMissionDefaultSettingsWithSizes
): { computerId: string }[] {
  return missionDefaultsDraftFromSettings(settings).machines.flatMap(
    ({ target }) => ('computerId' in target ? [target] : [])
  );
}

/** Whether two drafts list the same machines, in order, at the same sizes. */
export function sameMissionDefaultsMachines(
  a: MissionDefaultsDraft,
  b: MissionDefaultsDraft
): boolean {
  return sameMissionDefaultsDraft(a, { ...a, machines: b.machines });
}

/** `draft` with only its machines of `role`. */
export function missionDefaultsMachinesOfRole(
  draft: MissionDefaultsDraft,
  role: MissionDefaultsMachineRole
): MissionDefaultsDraft {
  return {
    ...draft,
    machines: draft.machines.filter((machine) => machine.role === role),
  };
}

/** Whether `size` is one of `offer`'s entries, by exact values. */
function isOfferedMissionMachineSize(
  size: MissionMachineComputerSize,
  offer: readonly OfferedComputerSize[] | undefined
): boolean {
  return offer?.some((entry) => sameMissionMachineSize(entry, size)) ?? false;
}

/**
 * The size ←/→ moves to among the machine's size choices
 * (`missionMachineSizeChoices`), wrapping around.
 */
export function stepMissionMachineSize(
  size: MissionMachineComputerSize | undefined,
  offer: readonly OfferedComputerSize[] | undefined,
  step: 1 | -1
): MissionMachineComputerSize | undefined {
  const choices = missionMachineSizeChoices(offer, size);
  const from = Math.max(
    0,
    choices.findIndex((choice) => sameMissionMachineSize(choice.size, size))
  );
  return choices[(from + step + choices.length) % choices.length]?.size;
}

/**
 * How the editor treats sizes for `draft`, all derived from the draft, the
 * stored settings it started from, the environments' offers and two flags.
 * A machine shows a size row when its environment offers a choice on a
 * server that stores sizes, or when it already has a size, so a size the
 * offer dropped can still be reset. A size problem blocks a save only where
 * it shows and can be fixed: on the default machine, or on an additional one
 * while the machines are reachable; saving drops a hidden repeat. A size the
 * offer lacks blocks a save unless the stored settings already held it.
 */
export function deriveMissionDefaultsSizing({
  draft,
  stored,
  environments,
  sizesSupported,
  machinesReachable,
}: {
  draft: Pick<MissionDefaultsDraft, 'machines'>;
  stored: Pick<MissionDefaultsDraft, 'machines'> | undefined;
  environments: readonly SizeOfferEnvironment[];
  sizesSupported: boolean;
  machinesReachable: boolean;
}) {
  const offerFor = (
    target: MissionMachineTarget
  ): readonly OfferedComputerSize[] | undefined =>
    target.kind === MissionMachineTargetKind.Template
      ? environments.find(({ id }) => id === target.templateId)?.computerSizes
      : undefined;
  const isSizable = (target: MissionMachineTarget) =>
    sizesSupported &&
    target.kind === MissionMachineTargetKind.Template &&
    hasMissionMachineSizeChoice(offerFor(target));
  const hasSizeRow = (machine: MissionDefaultsDraftMachine) =>
    machine.size !== undefined || isSizable(machine.target);
  const sizeShown = (machine: MissionDefaultsDraftMachine) =>
    hasSizeRow(machine) &&
    (machine.role === MissionDefaultsMachineRole.Default || machinesReachable);
  const conflicts = missionDefaultsSizeConflicts(draft);
  const defaultIndex = draft.machines.findIndex(
    ({ role }) => role === MissionDefaultsMachineRole.Default
  );
  const defaultMachine = draft.machines[defaultIndex];
  const storedKeys = new Set(
    stored?.machines.map(
      ({ role, target, size }) =>
        `${role}:${missionMachineListingKey(withMissionMachineSize(target, size))}`
    )
  );
  return {
    offerFor,
    isSizable,
    hasSizeRow,
    conflicts,
    blocking: conflicts.filter(({ index }) => {
      const machine = draft.machines[index];
      return machine !== undefined && sizeShown(machine);
    }),
    defaultConflict:
      defaultMachine && hasSizeRow(defaultMachine)
        ? conflicts.find(({ index }) => index === defaultIndex)
        : undefined,
    unofferedSize: draft.machines.some(
      (machine) =>
        machine.size !== undefined &&
        sizeShown(machine) &&
        !isOfferedMissionMachineSize(machine.size, offerFor(machine.target)) &&
        !storedKeys.has(
          `${machine.role}:${missionMachineListingKey(withMissionMachineSize(machine.target, machine.size))}`
        )
    ),
    /** The first size choice of a sizable environment no machine takes. */
    freeSize: (target: MissionMachineTarget) =>
      target.kind === MissionMachineTargetKind.Template && isSizable(target)
        ? firstFreeMissionMachineSize(
            draft,
            target.templateId,
            offerFor(target)
          )
        : undefined,
  };
}
/** An offered size as the editor lists it: its name, CPU, and memory. */
function formatPresetSize(offered: OfferedComputerSize): string {
  return getI18n().t('common:missionDefaults.sizePreset', {
    name: offered.label,
    cpu: offered.cpuMillis / 1_000,
    memory: offered.memoryMiB / 1_024,
  });
}

/** A machine's size as the editor names it; none reads as the default. */
export function formatMissionDefaultsSize(
  size: MissionMachineComputerSize | undefined,
  offer: readonly OfferedComputerSize[] | undefined
): string {
  const t = getI18n().t;
  if (!size) {
    const defaultSize = defaultOfferedComputerSize(offer);
    return defaultSize
      ? t('common:missionDefaults.sizeDefault', {
          size: formatPresetSize(defaultSize),
        })
      : t('common:missionDefaults.sizeDefaultUnknown');
  }
  const offered = offer?.find((entry) => sameMissionMachineSize(entry, size));
  return offered
    ? formatPresetSize(offered)
    : t('common:missionDefaults.sizeUnlisted', {
        size: formatMissionMachineSize(size),
      });
}

/**
 * Why a machine cannot be listed at its size, naming the other by its role.
 * An unsized clash names the size as the size row does, "Default (…)".
 */
export function formatMissionDefaultsSizeConflict(
  { role, size }: Pick<MissionDefaultsSizeConflict, 'role' | 'size'>,
  offer: readonly OfferedComputerSize[] | undefined
): string {
  const t = getI18n().t;
  const label = size
    ? formatMissionMachineSize(size, offer)
    : formatMissionDefaultsSize(undefined, offer);
  switch (role) {
    case MissionMachineSizeConflictRole.Default:
      return t('common:missionDefaults.sizeConflictDefault', { size: label });
    case MissionMachineSizeConflictRole.Additional:
      return t('common:missionDefaults.sizeConflictAdditional', {
        size: label,
      });
    case MissionMachineSizeConflictRole.AnotherAdditional:
      return t('common:missionDefaults.sizeConflictAnotherAdditional', {
        size: label,
      });
    default:
      return assertNever(role);
  }
}

/**
 * Why a save was not made: a setting changed elsewhere in a way the draft
 * also changed. The draft is kept, so saving again overwrites that change.
 */
export function formatMissionDefaultsRebaseConflict(
  conflict: MissionDefaultsRebaseConflict
): string {
  const t = getI18n().t;
  const setting = (() => {
    switch (conflict) {
      case MissionDefaultsRebaseConflict.RemoteDelegation:
        return t('common:missionDefaults.remoteDelegation');
      case MissionDefaultsRebaseConflict.CompactionTokenLimit:
        return t('common:missionDefaults.compaction');
      case MissionDefaultsRebaseConflict.DefaultMachine:
        return t('common:missionDefaults.defaultMachine');
      case MissionDefaultsRebaseConflict.Machines:
      case MissionDefaultsRebaseConflict.RepeatedMachine:
        return t('common:missionDefaults.additionalMachines');
      default:
        return assertNever(conflict);
    }
  })();
  return t('common:missionDefaults.saveConflict', { setting });
}

/** A token count grouped as the UI language groups digits. */
export function formatTokenCount(value: number): string {
  return formatNumber(value, getI18n().language);
}

/**
 * Plain digits, or digits grouped in threes by spaces, commas, dots,
 * apostrophes or underscores, so "1.000.000" reads as a million while "1.5"
 * is refused rather than read as 15.
 */
const TOKEN_COUNT_PATTERN = /^(\d+|\d{1,3}([\s,.'_]\d{3})+)$/;

/** A typed compaction limit, or undefined when it is not one the API takes. */
export function parseCompactionTokenLimit(text: string): number | undefined {
  const trimmed = text.trim();
  if (!TOKEN_COUNT_PATTERN.test(trimmed)) return undefined;
  const value = Number(trimmed.replace(/\D/g, ''));
  return value >= 1 && value <= MAX_COMPACTION_TOKEN_LIMIT ? value : undefined;
}
