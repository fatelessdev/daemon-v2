import { MAX_COMPACTION_TOKEN_LIMIT } from '@factory/common/api/user';
import { MissionMachineTargetKind } from '@factory/common/session';
import { formatNumber } from '@factory/utils/format';
import {
  missionMachineTargetKey,
  sameUserMissionMachines,
} from '@factory/utils/mission';

import { MissionDefaultsAccess } from '@/api/enums';
import type { MissionDefaultsDraft } from '@/components/mission-defaults/types';
import { getI18n } from '@/i18n';

import type { UserMissionDefaultSettings } from '@factory/common/api/user';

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

export function getMissionDefaultsDraft(
  settings: UserMissionDefaultSettings
): MissionDefaultsDraft {
  return {
    defaultTemplate: settings.defaultTemplate,
    machines: settings.machines,
    orchestratorCompactionTokenLimit: settings.orchestratorCompactionTokenLimit,
  };
}

export function sameDefaultTemplate(
  a: MissionDefaultsDraft['defaultTemplate'],
  b: MissionDefaultsDraft['defaultTemplate']
): boolean {
  return a?.templateId === b?.templateId && a?.description === b?.description;
}

/** Whether two drafts would store the same Mission Defaults. */
export function sameMissionDefaultsDraft(
  a: MissionDefaultsDraft,
  b: MissionDefaultsDraft
): boolean {
  return (
    a.orchestratorCompactionTokenLimit === b.orchestratorCompactionTokenLimit &&
    sameDefaultTemplate(a.defaultTemplate, b.defaultTemplate) &&
    sameUserMissionMachines(a.machines, b.machines)
  );
}

/**
 * The machine key of the default environment, which is already one of every
 * mission's machines and so cannot be listed again.
 */
export function getDefaultEnvironmentMachineKey(
  settings: Pick<UserMissionDefaultSettings, 'defaultTemplate'>
): string | undefined {
  return (
    settings.defaultTemplate &&
    missionMachineTargetKey({
      kind: MissionMachineTargetKind.Template,
      templateId: settings.defaultTemplate.templateId,
    })
  );
}

/**
 * `draft` moved from `shown`, what it started from, onto `latest`: each field
 * the draft left as shown takes its value from `latest`, so a change made
 * elsewhere since is kept unless this draft changed that field too.
 */
export function rebaseMissionDefaultsDraft(
  draft: MissionDefaultsDraft,
  shown: MissionDefaultsDraft,
  latest: MissionDefaultsDraft
): MissionDefaultsDraft {
  return {
    defaultTemplate: sameDefaultTemplate(
      draft.defaultTemplate,
      shown.defaultTemplate
    )
      ? latest.defaultTemplate
      : draft.defaultTemplate,
    machines: sameUserMissionMachines(draft.machines, shown.machines)
      ? latest.machines
      : draft.machines,
    orchestratorCompactionTokenLimit:
      draft.orchestratorCompactionTokenLimit ===
      shown.orchestratorCompactionTokenLimit
        ? latest.orchestratorCompactionTokenLimit
        : draft.orchestratorCompactionTokenLimit,
  };
}

/**
 * The settings to store: `current` with the draft rebased onto it.
 * Descriptions are stored trimmed, and a machine that is now the default
 * environment is dropped, as the backend refuses to list it twice.
 */
export function applyMissionDefaultsDraft(
  current: UserMissionDefaultSettings,
  draft: MissionDefaultsDraft,
  shown: MissionDefaultsDraft
): UserMissionDefaultSettings {
  const { defaultTemplate, machines, orchestratorCompactionTokenLimit } =
    rebaseMissionDefaultsDraft(draft, shown, getMissionDefaultsDraft(current));
  const { defaultTemplate: _replaced, ...rest } = current;
  const defaultKey = getDefaultEnvironmentMachineKey({ defaultTemplate });
  return {
    ...rest,
    ...(defaultTemplate && {
      defaultTemplate: {
        ...defaultTemplate,
        description: defaultTemplate.description.trim(),
      },
    }),
    orchestratorCompactionTokenLimit,
    machines: machines
      .filter(({ target }) => missionMachineTargetKey(target) !== defaultKey)
      .map((machine) => ({
        ...machine,
        description: machine.description.trim(),
      })),
  };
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
