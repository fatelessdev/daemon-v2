import {
  DEFAULT_USER_MISSION_DEFAULT_SETTINGS,
  MISSION_DEFAULTS_INCLUDE_DEFAULT_MACHINE_PARAM,
} from '@factory/common/api/user';
import {
  MissionMachineTargetKind,
  missionMachineListingKey,
  withMissionMachineSize,
  missionMachineTargetKey,
} from '@factory/droid-sdk-core/protocol/session';
import { MetaError } from '@factory/logging/errors';

import {
  MissionDefaultsMachineRole,
  MissionDefaultsRebaseConflict,
  MissionMachineSizeConflictRole,
} from './enums';
import {
  toLegacyUserMissionDefaults,
  toUserMissionDefaultSettingsRequest,
} from './missionDefaults';

import type {
  MissionDefaultsCurrent,
  MissionDefaultsDraft,
  MissionDefaultsDraftMachine,
  MissionDefaultsSaveOutcome,
  MissionDefaultsSaveTransport,
  MissionDefaultsSizeConflict,
  MissionMachineSizeChoice,
} from './types';
import type {
  GetUserMissionDefaultSettingsResponse,
  SaveUserMissionDefaultSettingsRequestInput,
  UpdateUserMissionDefaultSettingsRequestInput,
  UserMissionDefaultSettings,
  UserMissionDefaultSettingsWithSizes,
  UserMissionMachineWithSize,
} from '@factory/common/api/user';
import type { OfferedComputerSize } from '@factory/droid-sdk-core/environments';
import type {
  MissionMachineComputerSize,
  MissionRemoteMachineTarget,
} from '@factory/droid-sdk-core/protocol/session';

/** A save is sent once, then once more after merging onto a 409's read. */
const MAX_SAVE_SENDS = 2;

/** Settings as either save body sends them; only `replace` reads sizes. */
type SaveRequestSettings =
  UpdateUserMissionDefaultSettingsRequestInput['settings'];

/** Whether two sizes have the same exact values; two absent sizes match. */
export function sameMissionMachineSize(
  a: MissionMachineComputerSize | undefined,
  b: MissionMachineComputerSize | undefined
): boolean {
  return a?.cpuMillis === b?.cpuMillis && a?.memoryMiB === b?.memoryMiB;
}

function oneDecimal(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/**
 * The size launches get when they ask for none, from the offer.
 * @public
 */
export function defaultOfferedComputerSize(
  offer: readonly OfferedComputerSize[] | undefined
): OfferedComputerSize | undefined {
  return offer?.find(({ isDefault }) => isDefault);
}

/**
 * A size as a user reads it: the offered entry with these exact values, else
 * its values. Untranslated; UIs may word the values through their own keys.
 */
export function formatMissionMachineSize(
  size: MissionMachineComputerSize,
  offer?: readonly OfferedComputerSize[]
): string {
  return (
    offer?.find((entry) => sameMissionMachineSize(entry, size))?.label ??
    `${oneDecimal(size.cpuMillis / 1000)} vCPU, ${oneDecimal(size.memoryMiB / 1024)} GiB`
  );
}

/** The keys of `value` this version doesn't model, if any. */
function extensionsOf(
  value: object,
  known: readonly string[]
): { extensions?: Record<string, unknown> } {
  const entries = Object.entries(value).filter(([key]) => !known.includes(key));
  return entries.length > 0 ? { extensions: Object.fromEntries(entries) } : {};
}

function toDraftMachine(
  role: MissionDefaultsMachineRole,
  machine: {
    target: MissionRemoteMachineTarget;
    description: string;
    size?: MissionMachineComputerSize;
  }
): MissionDefaultsDraftMachine {
  const { size } = machine;
  return {
    role,
    target: machine.target,
    description: machine.description,
    ...(size && machine.target.kind === 'template' ? { size } : {}),
    ...extensionsOf(machine, ['target', 'description', 'size']),
  };
}

/** A draft of stored one-list settings, or of settings read with sizes. */
export function missionDefaultsDraftFromSettings(
  settings: UserMissionDefaultSettings | UserMissionDefaultSettingsWithSizes
): MissionDefaultsDraft {
  return {
    remoteDelegationEnabled: settings.remoteDelegationEnabled,
    ...(settings.orchestratorCompactionTokenLimit !== undefined
      ? {
          orchestratorCompactionTokenLimit:
            settings.orchestratorCompactionTokenLimit,
        }
      : {}),
    machines: [
      ...(settings.defaultMachine
        ? [
            toDraftMachine(
              MissionDefaultsMachineRole.Default,
              settings.defaultMachine
            ),
          ]
        : []),
      ...settings.machines.map((machine) =>
        toDraftMachine(MissionDefaultsMachineRole.Additional, machine)
      ),
    ],
    ...extensionsOf(settings, [
      'remoteDelegationEnabled',
      'orchestratorCompactionTokenLimit',
      'defaultMachine',
      'machines',
    ]),
  };
}

/**
 * The draft for a GET read: its one list in `current` when the backend
 * sent one, else its released settings, or `fallback` when the user never
 * saved. Sizes a response carries are read leniently: one that does not
 * parse reads as the default size. A machine is listed once at each size: a
 * stored repeat of an earlier one, such as the default stored again as an
 * additional machine, is dropped, so the form and a save's merge base read
 * the same list and the overlap heals on the next save. An environment may
 * repeat at other sizes.
 * @public
 */
export function loadMissionDefaultsDraft(
  response: Pick<GetUserMissionDefaultSettingsResponse, 'settings' | 'current'>,
  fallback: UserMissionDefaultSettings
): MissionDefaultsDraft {
  const loaded = missionDefaultsDraftFromSettings(
    (response.current ? response.current.settings : response.settings) ??
      fallback
  );
  const listedKeys = new Set<string>();
  return {
    ...loaded,
    machines: loaded.machines.filter((machine) => {
      const key = missionMachineListingKey(
        withMissionMachineSize(machine.target, machine.size)
      );
      if (listedKeys.has(key)) return false;
      listedKeys.add(key);
      return true;
    }),
  };
}

/**
 * Environment × size clashes, each on the later machine. Sizes compare by
 * exact values, as the reducer does: an unsized machine clashes only with
 * another unsized one. A clash with the default machine is also reported on
 * the default, once.
 */
export function missionDefaultsSizeConflicts(
  draft: Pick<MissionDefaultsDraft, 'machines'>
): MissionDefaultsSizeConflict[] {
  const conflicts: MissionDefaultsSizeConflict[] = [];
  const first = new Map<string, number>();
  let defaultReported = false;
  draft.machines.forEach((machine, index) => {
    if (machine.target.kind !== 'template') return;
    const { size } = machine;
    const key = missionMachineListingKey(
      withMissionMachineSize(machine.target, size)
    );
    const clashIndex = first.get(key);
    if (clashIndex === undefined) {
      first.set(key, index);
      return;
    }
    const sizeValues = size && {
      cpuMillis: size.cpuMillis,
      memoryMiB: size.memoryMiB,
    };
    if (
      draft.machines[clashIndex]?.role === MissionDefaultsMachineRole.Default
    ) {
      conflicts.push({
        index,
        role: MissionMachineSizeConflictRole.Default,
        clashIndex,
        size: sizeValues,
      });
      if (!defaultReported) {
        defaultReported = true;
        conflicts.push({
          index: clashIndex,
          role: MissionMachineSizeConflictRole.Additional,
          clashIndex: index,
          size: sizeValues,
        });
      }
      return;
    }
    conflicts.push({
      index,
      role: MissionMachineSizeConflictRole.AnotherAdditional,
      clashIndex,
      size: sizeValues,
    });
  });
  return conflicts;
}

/**
 * The sizes a machine's picker lists: Default (no size), then each offered
 * size besides the default in order, then `current` when it is none of
 * those, such as a size the offer has dropped or an explicit default size,
 * so it can always be reset. The default size is not offered explicitly:
 * Default already launches at it, and an explicit copy would be a second
 * listing of the same physical machine. Default carries the offer's default
 * entry; every other choice carries its own entry, if any.
 */
export function missionMachineSizeChoices(
  offer: readonly OfferedComputerSize[] | undefined,
  current?: MissionMachineComputerSize
): MissionMachineSizeChoice[] {
  const choices: MissionMachineSizeChoice[] = [
    { size: undefined, offered: defaultOfferedComputerSize(offer) },
    ...(offer ?? [])
      .filter(({ isDefault }) => !isDefault)
      .map((offered) => ({
        size: { cpuMillis: offered.cpuMillis, memoryMiB: offered.memoryMiB },
        offered,
      })),
  ];
  if (
    current &&
    !choices.some(({ size }) => size && sameMissionMachineSize(size, current))
  ) {
    choices.push({
      size: current,
      offered: offer?.find((offered) =>
        sameMissionMachineSize(offered, current)
      ),
    });
  }
  return choices;
}

/**
 * Whether a machine shows a size picker: its offer has a size besides the
 * default, or it has a size stored, which stays pickable after its offer
 * shrinks so it can be reset to Default.
 */
export function hasMissionMachineSizeChoice(
  offer: readonly OfferedComputerSize[] | undefined,
  current?: MissionMachineComputerSize
): boolean {
  return (
    current !== undefined || (offer ?? []).some(({ isDefault }) => !isDefault)
  );
}

/**
 * Whether no machine of the draft but the one at `exceptIndex` (the machine
 * being changed) is listed at this target and exact size; unsized is its
 * own size, apart from the offer's default.
 */
export function isMissionMachineSizeFree(
  draft: Pick<MissionDefaultsDraft, 'machines'>,
  target: MissionRemoteMachineTarget,
  size: MissionMachineComputerSize | undefined,
  exceptIndex?: number
): boolean {
  const key = missionMachineListingKey(withMissionMachineSize(target, size));
  return !draft.machines.some(
    (machine, index) =>
      index !== exceptIndex &&
      missionMachineListingKey(
        withMissionMachineSize(machine.target, machine.size)
      ) === key
  );
}

/**
 * The first of `templateId`'s size choices no other machine of the draft is
 * listed at (`exceptIndex` is the machine being changed): unsized first, as
 * `{ size: undefined }`, then each offered size besides the default in
 * order, so it never lists the default size a second time. Undefined when
 * every one is taken.
 */
export function firstFreeMissionMachineSize(
  draft: Pick<MissionDefaultsDraft, 'machines'>,
  templateId: string,
  offer: readonly OfferedComputerSize[] | undefined,
  exceptIndex?: number
): { size: MissionMachineComputerSize | undefined } | undefined {
  const target: MissionRemoteMachineTarget = {
    kind: MissionMachineTargetKind.Template,
    templateId,
  };
  const free = missionMachineSizeChoices(offer).find(({ size }) =>
    isMissionMachineSizeFree(draft, target, size, exceptIndex)
  );
  return free && { size: free.size };
}
/** Whether two machine lists hold the same machines, in order. */
function sameDraftMachines(
  a: readonly MissionDefaultsDraftMachine[],
  b: readonly MissionDefaultsDraftMachine[]
): boolean {
  return (
    a.length === b.length &&
    a.every((machine, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        machine.role === other.role &&
        machine.description === other.description &&
        missionMachineTargetKey(machine.target) ===
          missionMachineTargetKey(other.target) &&
        sameMissionMachineSize(machine.size, other.size)
      );
    })
  );
}

/**
 * Whether two drafts would save the same settings.
 * @public
 */
export function sameMissionDefaultsDraft(
  a: MissionDefaultsDraft,
  b: MissionDefaultsDraft
): boolean {
  return (
    a.remoteDelegationEnabled === b.remoteDelegationEnabled &&
    a.orchestratorCompactionTokenLimit === b.orchestratorCompactionTokenLimit &&
    sameDraftMachines(a.machines, b.machines)
  );
}

/** Whether a draft lists a machine twice: a computer, or an environment at one size. */
function hasRepeatedMachine(draft: MissionDefaultsDraft): boolean {
  const keys = draft.machines.map(({ target, size }) =>
    missionMachineListingKey(withMissionMachineSize(target, size))
  );
  return new Set(keys).size !== keys.length;
}

const machinesOfRole =
  (role: MissionDefaultsMachineRole) => (draft: MissionDefaultsDraft) =>
    draft.machines.filter((machine) => machine.role === role);

/** Whether two drafts set the field a rebase conflict names the same way. */
function sameRebaseField(
  field: MissionDefaultsRebaseConflict,
  a: MissionDefaultsDraft,
  b: MissionDefaultsDraft
): boolean {
  switch (field) {
    case MissionDefaultsRebaseConflict.RemoteDelegation:
      return a.remoteDelegationEnabled === b.remoteDelegationEnabled;
    case MissionDefaultsRebaseConflict.CompactionTokenLimit:
      return (
        a.orchestratorCompactionTokenLimit ===
        b.orchestratorCompactionTokenLimit
      );
    case MissionDefaultsRebaseConflict.DefaultMachine:
    case MissionDefaultsRebaseConflict.Machines: {
      const ofRole = machinesOfRole(
        field === MissionDefaultsRebaseConflict.DefaultMachine
          ? MissionDefaultsMachineRole.Default
          : MissionDefaultsMachineRole.Additional
      );
      return sameDraftMachines(ofRole(a), ofRole(b));
    }
    // The rebase kept every one of the draft's machines.
    case MissionDefaultsRebaseConflict.RepeatedMachine:
      return sameDraftMachines(a.machines, b.machines);
    default:
      return field satisfies never;
  }
}

/**
 * The `conflicts` whose field `draft` still sets differently from `stored`,
 * so saving `draft` over `stored` would still overwrite that field.
 */
export function missionDefaultsConflictsStillOverwritten(
  conflicts: readonly MissionDefaultsRebaseConflict[],
  draft: MissionDefaultsDraft,
  stored: MissionDefaultsDraft
): MissionDefaultsRebaseConflict[] {
  return conflicts.filter(
    (conflict) => !sameRebaseField(conflict, draft, stored)
  );
}

/**
 * `mine`, a draft edited from `base`, moved onto `theirs`, what the backend
 * holds now. Remote delegation, the compaction limit, the default machine
 * and the additional machines each come from whichever side changed them
 * from `base`. A field both changed differently keeps `mine` and is named
 * in the conflicts for the user to review, while the other side's changes
 * to other fields are still taken, so saving the result over `theirs`
 * overwrites only what the user chose to. When the result would list a
 * machine twice it keeps `mine`'s machines unchanged, so no row is ever
 * dropped, and still takes the other fields as above.
 */
export function rebaseMissionDefaultsDraft({
  base,
  mine,
  theirs,
}: {
  base: MissionDefaultsDraft;
  mine: MissionDefaultsDraft;
  theirs: MissionDefaultsDraft;
}): {
  draft: MissionDefaultsDraft;
  conflicts: MissionDefaultsRebaseConflict[];
} {
  const conflicts: MissionDefaultsRebaseConflict[] = [];
  const pick = <T>(
    field: MissionDefaultsRebaseConflict,
    read: (draft: MissionDefaultsDraft) => T
  ): T => {
    if (sameRebaseField(field, mine, base)) return read(theirs);
    if (
      !sameRebaseField(field, theirs, base) &&
      !sameRebaseField(field, mine, theirs)
    ) {
      conflicts.push(field);
    }
    return read(mine);
  };
  const remoteDelegationEnabled = pick(
    MissionDefaultsRebaseConflict.RemoteDelegation,
    (draft) => draft.remoteDelegationEnabled
  );
  const compaction = pick(
    MissionDefaultsRebaseConflict.CompactionTokenLimit,
    (draft) => draft.orchestratorCompactionTokenLimit
  );
  const defaultMachine = pick(
    MissionDefaultsRebaseConflict.DefaultMachine,
    machinesOfRole(MissionDefaultsMachineRole.Default)
  );
  const additional = pick(
    MissionDefaultsRebaseConflict.Machines,
    machinesOfRole(MissionDefaultsMachineRole.Additional)
  );
  const draft: MissionDefaultsDraft = {
    ...(theirs.extensions && { extensions: theirs.extensions }),
    remoteDelegationEnabled,
    ...(compaction !== undefined && {
      orchestratorCompactionTokenLimit: compaction,
    }),
    machines: [...defaultMachine, ...additional],
  };
  return hasRepeatedMachine(draft)
    ? {
        draft: { ...draft, machines: mine.machines },
        conflicts: [
          ...conflicts,
          MissionDefaultsRebaseConflict.RepeatedMachine,
        ],
      }
    : { draft, conflicts };
}

/**
 * Saves `draft`, edited from `opened`, through `send`. On a 409 the draft
 * moves onto the read the 409 carries (`rebaseMissionDefaultsDraft`) and is
 * sent once more, so a change made elsewhere to another field survives
 * without asking. It stops unsaved when both sides changed one field, when
 * merging would list a machine twice, or when the resend conflicts too.
 * Throws when the 409 carries no one list to merge onto.
 */
export async function saveMissionDefaultsDraft<
  Response extends Pick<GetUserMissionDefaultSettingsResponse, 'current'>,
>({
  draft,
  opened,
  send,
}: {
  draft: MissionDefaultsDraft;
  opened: MissionDefaultsCurrent;
  send: MissionDefaultsSaveTransport<Response>;
}): Promise<MissionDefaultsSaveOutcome<Response>> {
  const draftOf = (current: MissionDefaultsCurrent) =>
    loadMissionDefaultsDraft(
      { settings: null, current },
      DEFAULT_USER_MISSION_DEFAULT_SETTINGS
    );
  let base = opened;
  let mine = draft;
  for (let attempt = 1; ; attempt += 1) {
    const { conflict, response } = await send(mine, base);
    if (!conflict) return { saved: true, response };
    const theirs = response.current;
    if (!theirs) {
      throw new MetaError(
        'Workstream defaults changed elsewhere and the server no longer sends the list to merge onto'
      );
    }
    const rebased = rebaseMissionDefaultsDraft({
      base: draftOf(base),
      mine,
      theirs: draftOf(theirs),
    });
    if (rebased.conflicts.length > 0 || attempt === MAX_SAVE_SENDS) {
      return { saved: false, response, ...rebased };
    }
    base = theirs;
    mine = rebased.draft;
  }
}
/**
 * The API names a template target an environment. Keys a later backend
 * added to the machine or its target are sent back with it.
 */
function toRequestMachine({
  target,
  description,
  size,
  extensions,
}: MissionDefaultsDraftMachine): SaveRequestSettings['machines'][number] {
  if (target.kind !== 'template') {
    return { ...extensions, target, description };
  }
  const { kind: _kind, templateId, ...targetExtensions } = target;
  return {
    ...extensions,
    target: {
      ...targetExtensions,
      kind: 'environment',
      environmentId: templateId,
    },
    description,
    ...(size ? { size } : {}),
  };
}

/** The one list as a `replace` save sends it. */
function toSizedSaveSettings(draft: MissionDefaultsDraft): SaveRequestSettings {
  const defaultMachine = draft.machines.find(
    ({ role }) => role === MissionDefaultsMachineRole.Default
  );
  return {
    ...draft.extensions,
    remoteDelegationEnabled: draft.remoteDelegationEnabled,
    ...(draft.orchestratorCompactionTokenLimit !== undefined
      ? {
          orchestratorCompactionTokenLimit:
            draft.orchestratorCompactionTokenLimit,
        }
      : {}),
    ...(defaultMachine
      ? { defaultMachine: toRequestMachine(defaultMachine) }
      : {}),
    machines: draft.machines
      .filter(({ role }) => role === MissionDefaultsMachineRole.Additional)
      .map(toRequestMachine),
  };
}

/**
 * The one-list settings a draft stores, keeping keys a later backend added
 * so a draft read back from them still sends those keys on save.
 */
export function toMissionDefaultsWithSizes(
  draft: MissionDefaultsDraft
): UserMissionDefaultSettingsWithSizes {
  const toMachine = ({
    target,
    description,
    size,
    extensions,
  }: MissionDefaultsDraftMachine): UserMissionMachineWithSize => ({
    ...extensions,
    target,
    description,
    ...(size ? { size } : {}),
  });
  const defaultMachine = draft.machines.find(
    ({ role }) => role === MissionDefaultsMachineRole.Default
  );
  return {
    ...draft.extensions,
    remoteDelegationEnabled: draft.remoteDelegationEnabled,
    ...(draft.orchestratorCompactionTokenLimit !== undefined
      ? {
          orchestratorCompactionTokenLimit:
            draft.orchestratorCompactionTokenLimit,
        }
      : {}),
    ...(defaultMachine ? { defaultMachine: toMachine(defaultMachine) } : {}),
    machines: draft.machines
      .filter(({ role }) => role === MissionDefaultsMachineRole.Additional)
      .map(toMachine),
  };
}

/**
 * How a client saves `draft`: the PUT's query and body. Pass the
 * `current` of the read the draft came from. With it, the body replaces
 * the one list (exact sizes, the default under `defaultMachine`) only
 * while it still has that revision; a 409 with the current GET body means
 * it changed. Without it, the body is the released view (no sizes, each
 * machine once, an environment default under `defaultEnvironment`, which
 * backends that predate `defaultMachine` read), and the backend merges it
 * into the stored list so the sizes and repeats it hid survive.
 */
export function toMissionDefaultsSaveRequest(
  draft: MissionDefaultsDraft,
  { current }: { current?: { revision: string } }
): { query: string; body: SaveUserMissionDefaultSettingsRequestInput } {
  const query = new URLSearchParams({
    [MISSION_DEFAULTS_INCLUDE_DEFAULT_MACHINE_PARAM]: 'true',
  }).toString();
  return {
    query,
    body: current
      ? {
          replace: {
            basis: current.revision,
            settings: toSizedSaveSettings(draft),
          },
        }
      : {
          settings: toUserMissionDefaultSettingsRequest(
            toLegacyUserMissionDefaults(toMissionDefaultsWithSizes(draft))
          ),
        },
  };
}
