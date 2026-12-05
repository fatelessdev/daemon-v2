import { DEFAULT_MISSION_ORCHESTRATOR_COMPACTION_TOKEN_LIMIT } from '@factory/common/api/user';
import {
  MissionMachineTargetKind,
  missionMachineListingKey,
  withMissionMachineSize,
  missionMachineTargetKey,
} from '@factory/droid-sdk-core/protocol/session';

import type {
  UpdateUserMissionDefaultSettingsRequestInput,
  UserMissionDefaultSettings,
  UserMissionDefaultSettingsWithSizes,
  UserMissionMachine,
  UserMissionMachineWithSize,
} from '@factory/common/api/user';

type UserMissionDefaultSettingsRequest =
  UpdateUserMissionDefaultSettingsRequestInput['settings'];

/**
 * The budget an orchestrator compacts at. One place for the fallback, so
 * the settings page and the running orchestrator agree on it.
 */
export function resolveMissionOrchestratorCompactionTokenLimit(
  settings?: Pick<
    UserMissionDefaultSettings,
    'orchestratorCompactionTokenLimit'
  > | null
): number {
  return (
    settings?.orchestratorCompactionTokenLimit ??
    DEFAULT_MISSION_ORCHESTRATOR_COMPACTION_TOKEN_LIMIT
  );
}

/**
 * The API names a template target an environment. Keys a later backend
 * added to the target are sent back with it.
 */
function toUserMissionMachineRequest({
  target,
  ...machine
}: UserMissionMachine): UserMissionDefaultSettingsRequest['machines'][number] {
  if (target.kind !== MissionMachineTargetKind.Template) {
    return { ...machine, target };
  }
  const { kind: _kind, templateId, ...extensions } = target;
  return {
    ...machine,
    target: { ...extensions, kind: 'environment', environmentId: templateId },
  };
}

/**
 * The body that saves `settings`. A template default is sent under the
 * released `defaultEnvironment` field, because backends that predate
 * `defaultMachine` strip it and would save no default at all.
 */
export function toUserMissionDefaultSettingsRequest({
  defaultMachine,
  machines,
  ...settings
}: UserMissionDefaultSettings): UserMissionDefaultSettingsRequest {
  const request = {
    ...settings,
    machines: machines.map(toUserMissionMachineRequest),
  };
  if (defaultMachine === undefined) return request;
  const { target, description, ...extensions } = defaultMachine;
  if (target.kind === MissionMachineTargetKind.Template) {
    const { kind: _kind, templateId, ...targetExtensions } = target;
    return {
      ...request,
      defaultEnvironment: {
        ...targetExtensions,
        ...extensions,
        environmentId: templateId,
        description,
      },
    };
  }
  return {
    ...request,
    defaultMachine: toUserMissionMachineRequest(defaultMachine),
  };
}

function withoutSize({
  size: _size,
  ...machine
}: UserMissionMachineWithSize): UserMissionMachine {
  return machine;
}

/**
 * What a client that knows no sizes sees of the one list: no sizes, each
 * machine once (its first entry), and no entry for the default machine's
 * target, which the default already names.
 */
export function toLegacyUserMissionDefaults({
  defaultMachine,
  machines,
  ...settings
}: UserMissionDefaultSettingsWithSizes): UserMissionDefaultSettings {
  const seen = new Set<string>(
    defaultMachine ? [missionMachineTargetKey(defaultMachine.target)] : []
  );
  return {
    ...settings,
    ...(defaultMachine ? { defaultMachine: withoutSize(defaultMachine) } : {}),
    machines: machines.flatMap((machine) => {
      const key = missionMachineTargetKey(machine.target);
      if (seen.has(key)) return [];
      seen.add(key);
      return [withoutSize(machine)];
    }),
  };
}

/**
 * The one list after a save from a client that knows no sizes, which edited
 * `toLegacyUserMissionDefaults(stored)`. An entry that client saw follows
 * its list: kept with the description it sent, or dropped. An entry it could
 * not see (a further size of a machine, or one of the default's environment)
 * stays while its target is still listed. A machine it added has no size,
 * and the default keeps its size while its target is unchanged. So
 * `fromLegacyUserMissionDefaults(toLegacyUserMissionDefaults(s), s)` is `s`.
 */
export function fromLegacyUserMissionDefaults(
  legacy: UserMissionDefaultSettings,
  stored: UserMissionDefaultSettingsWithSizes | undefined
): UserMissionDefaultSettingsWithSizes {
  const { defaultMachine, machines, ...settings } = legacy;
  const listed = new Map(
    machines.map((machine) => [
      missionMachineTargetKey(machine.target),
      machine,
    ])
  );
  const legacyDefaultKey =
    defaultMachine && missionMachineTargetKey(defaultMachine.target);
  const storedDefaultKey =
    stored?.defaultMachine &&
    missionMachineTargetKey(stored.defaultMachine.target);
  const shown = new Set<string>(storedDefaultKey ? [storedDefaultKey] : []);
  const kept: UserMissionMachineWithSize[] = [];
  const keptKeys = new Set<string>();
  for (const machine of stored?.machines ?? []) {
    const key = missionMachineTargetKey(machine.target);
    if (!shown.has(key)) {
      shown.add(key);
      const sent = listed.get(key);
      if (sent) {
        kept.push({ ...machine, description: sent.description });
        keptKeys.add(key);
      }
      continue;
    }
    if (listed.has(key) || key === legacyDefaultKey) kept.push(machine);
  }
  const added = machines.filter(
    (machine) => !keptKeys.has(missionMachineTargetKey(machine.target))
  );
  const defaultSize =
    legacyDefaultKey !== undefined && legacyDefaultKey === storedDefaultKey
      ? stored?.defaultMachine?.size
      : undefined;
  const listedNext: UserMissionMachineWithSize[] = [...kept, ...added];
  const nextDefault: UserMissionMachineWithSize | undefined =
    defaultMachine && {
      ...defaultMachine,
      ...(defaultSize ? { size: defaultSize } : {}),
    };
  // A promoted or demoted default can leave two entries at one size.
  const sizedKeys = new Set<string>(
    nextDefault
      ? [
          missionMachineListingKey(
            withMissionMachineSize(nextDefault.target, nextDefault.size)
          ),
        ]
      : []
  );
  return {
    ...settings,
    ...(nextDefault ? { defaultMachine: nextDefault } : {}),
    machines: listedNext.filter((machine) => {
      const key = missionMachineListingKey(
        withMissionMachineSize(machine.target, machine.size)
      );
      if (sizedKeys.has(key)) return false;
      sizedKeys.add(key);
      return true;
    }),
  };
}
