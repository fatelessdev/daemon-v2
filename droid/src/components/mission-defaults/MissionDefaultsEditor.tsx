import { Box, Text } from 'ink';
import { useRef, useState, useSyncExternalStore } from 'react';

import { MAX_COMPACTION_TOKEN_LIMIT } from '@factory/common/api/user';
import {
  MISSION_MACHINE_DESCRIPTION_MAX_LENGTH,
  MissionMachineTargetKind,
} from '@factory/droid-sdk-core/protocol/session';
import {
  missionDefaultsConflictsStillOverwritten,
  missionDefaultsDraftFromSettings,
  MissionDefaultsMachineRole,
  missionMachineListingKey,
  missionMachineTargetKey,
  rebaseMissionDefaultsDraft,
  resolveMissionOrchestratorCompactionTokenLimit,
  sameMissionDefaultsDraft,
  withMissionMachineSize,
} from '@factory/utils/mission';

import { MissionDefaultsAccess } from '@/api/enums';
import {
  isComputerDefaultSupported,
  readMissionDefaults,
  saveMissionDefaults,
} from '@/api/missionDefaults';
import { getMissionApiErrorMessage } from '@/api/missions';
import type { MissionDefaultsRead } from '@/api/types';
import { COLORS } from '@/components/chat/themedColors';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import {
  getMenuContentWidth,
  MenuContainer,
} from '@/components/common/MenuContainer';
import { TextInput } from '@/components/common/TextInput';
import type { DroidTemplateCatalog } from '@/components/droids-view/types';
import {
  getMachineDaemonVersionLabel,
  isOtherTargetMachine,
  isTargetMachine,
  safeDroidText,
} from '@/components/droids-view/utils';
import {
  MissionDefaultsRow,
  MissionDefaultsView,
} from '@/components/mission-defaults/enums';
import {
  deriveMissionDefaultsSizing,
  formatMissionDefaultsRebaseConflict,
  formatMissionDefaultsSize,
  formatMissionDefaultsSizeConflict,
  formatTokenCount,
  missionDefaultsComputers,
  missionDefaultsMachinesOfRole,
  parseCompactionTokenLimit,
  sameMissionDefaultsMachines,
  stepMissionMachineSize,
} from '@/components/mission-defaults/utils';
import { Spinner } from '@/components/Spinner';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { getI18n } from '@/i18n';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import { getMissionMachineOptions } from '@/services/mission-v2/lead';
import { displayWidth, getWrappedRowCount } from '@/utils/displayWidth';
import { cleanPastedText } from '@/utils/pasteHandler';

import type { UserMissionMachine } from '@factory/common/api/user';
import type { MissionMachineComputerSize } from '@factory/droid-sdk-core/protocol/session';
import type {
  MissionDefaultsDraft,
  MissionDefaultsDraftMachine,
  MissionDefaultsRebaseConflict,
  MissionDefaultsSizeConflict,
  MissionMachineOption,
} from '@factory/utils/mission';

const PROMPT_MARKER_WIDTH = '> '.length;
/** Rows around the machine lists: borders, title, intro, status and help. */
const MACHINE_LIST_CHROME_ROWS = 9;
const MACHINE_LIST_FALLBACK_ROWS = 8;
/** Rows around the main view's content: margin, borders, title and help. */
const MAIN_VIEW_CHROME_ROWS = 6;
const MAIN_VIEW_SETTING_ROWS = 4;

interface MissionDefaultsEditorProps {
  access: MissionDefaultsAccess;
  templateCatalog: DroidTemplateCatalog;
  templatesEnabled: boolean;
  onClose: () => void;
  /**
   * Rows the editor may draw: its machine lists scroll to fit, and the main
   * view drops its notes when they would not.
   */
  height?: number;
}

function withMachineSize(
  machine: MissionDefaultsDraftMachine,
  size: MissionMachineComputerSize | undefined
): MissionDefaultsDraftMachine {
  const { size: _previous, ...rest } = machine;
  return size && machine.target.kind === MissionMachineTargetKind.Template
    ? { ...rest, size }
    : rest;
}

/**
 * Mission Defaults, as on the desktop: Remote delegation saves at once;
 * the default machine, the additional machines and the compaction
 * budget are a draft that Ctrl+S saves. A save replaces the settings only
 * while they are as the editor read them; when they changed elsewhere it
 * moves onto that change, or keeps the draft and names the setting both
 * changed. A failed save keeps the draft with the backend's reason.
 */
export function MissionDefaultsEditor({
  access,
  templateCatalog,
  templatesEnabled,
  onClose,
  height,
}: MissionDefaultsEditorProps) {
  const t = getI18n().t;
  const { width } = useTerminalDimensions();
  const inventory = getMachineInventory();
  const { machines } = useSyncExternalStore(
    inventory.subscribe,
    inventory.getState
  );
  const [stored, setStored] = useState<MissionDefaultsRead>();
  const [loadError, setLoadError] = useState<string>();
  const [signedOut, setSignedOut] = useState(false);
  // A conflict belongs to the draft it was found for: it stays shown until
  // that draft is saved or discarded, whatever other saves happen meanwhile.
  const [pending, setPending] = useState<{
    draft: MissionDefaultsDraft;
    conflicts: readonly MissionDefaultsRebaseConflict[];
  }>();
  const draft = pending?.draft;
  const [view, setView] = useState(MissionDefaultsView.Main);
  const [rowKey, setRowKey] = useState(MissionDefaultsRow.RemoteDelegation);
  const [machineIndex, setMachineIndex] = useState(0);
  const [addIndex, setAddIndex] = useState(0);
  const [pickIndex, setPickIndex] = useState(0);
  const [pickedTarget, setPickedTarget] =
    useState<UserMissionMachine['target']>();
  // An index, not a key: an environment can be listed twice at two sizes.
  const [editingIndex, setEditingIndex] = useState<number>();
  const [inputValue, setInputValue] = useState('');
  const [inputError, setInputError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  // The clash message depends on the view it shows in, so it is worded at
  // render rather than stored when Ctrl+S is refused.
  const [sizeClashRefused, setSizeClashRefused] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // A load or save that lands after the editor closed is dropped.
  const mountedRef = useRef(true);
  // Keys that arrive before the next render must not start a second save.
  const savingRef = useRef(false);

  const accept = (read: MissionDefaultsRead) => {
    setStored(read);
    void inventory.lookUpComputers(missionDefaultsComputers(read.settings));
  };
  const load = () => {
    setLoadError(undefined);
    readMissionDefaults().then(
      (read) => {
        if (!mountedRef.current) return;
        if (read) accept(read);
        else setSignedOut(true);
      },
      (error: unknown) => {
        if (mountedRef.current) {
          setLoadError(safeDroidText(getMissionApiErrorMessage(error)));
        }
      }
    );
  };
  useMountEffect(() => {
    if (access === MissionDefaultsAccess.Available) load();
    return () => {
      mountedRef.current = false;
    };
  });

  const templates = templatesEnabled ? templateCatalog.templates : [];
  const knownMachines = new Map(
    getMissionMachineOptions(machines, templates).map((option) => [
      missionMachineTargetKey(option.target),
      option,
    ])
  );
  // A machine's daemon version gives way before the status after its name.
  const machineVersion = (
    target: MissionMachineOption['target'],
    name: string,
    status: string
  ) => {
    const entry =
      target.kind === MissionMachineTargetKind.Computer
        ? machines.find(({ computer }) => computer?.id === target.computerId)
        : undefined;
    const label = getMachineDaemonVersionLabel(entry?.daemonVersion);
    const rowWidth =
      2 +
      displayWidth(name) +
      (label === undefined ? 0 : 1 + displayWidth(label)) +
      (status ? 2 + displayWidth(status) : 0);
    return label !== undefined && rowWidth <= getMenuContentWidth(width) ? (
      <Text color={COLORS.text.muted}>{` ${label}`}</Text>
    ) : null;
  };
  const canEdit = access === MissionDefaultsAccess.Available && !signedOut;
  const storedDraft =
    stored && missionDefaultsDraftFromSettings(stored.settings);
  const current = draft ?? storedDraft;
  const isDirty =
    draft !== undefined &&
    storedDraft !== undefined &&
    !sameMissionDefaultsDraft(draft, storedDraft);
  // The default machine stays reachable whatever delegation is, so only the
  // additional machines count here.
  const machinesDirty =
    draft !== undefined &&
    storedDraft !== undefined &&
    !sameMissionDefaultsMachines(
      missionDefaultsMachinesOfRole(
        draft,
        MissionDefaultsMachineRole.Additional
      ),
      missionDefaultsMachinesOfRole(
        storedDraft,
        MissionDefaultsMachineRole.Additional
      )
    );
  const currentMachines = current?.machines ?? [];
  const defaultIndex = currentMachines.findIndex(
    ({ role }) => role === MissionDefaultsMachineRole.Default
  );
  const defaultMachine: MissionDefaultsDraftMachine | undefined =
    currentMachines[defaultIndex];
  // The additional machines with their places in the draft's one list.
  const additional = currentMachines.flatMap((machine, index) =>
    machine.role === MissionDefaultsMachineRole.Additional
      ? [{ machine, index }]
      : []
  );
  const missingDescription = currentMachines.some(
    ({ description }) => !description.trim()
  );
  const delegationOn = stored?.settings.remoteDelegationEnabled ?? false;
  // Machine edits made before delegation was turned off stay reachable, so a
  // draft that needs a description can still be finished or undone.
  const machinesReachable = delegationOn || machinesDirty;
  const {
    offerFor,
    isSizable,
    hasSizeRow,
    conflicts: sizeConflicts,
    blocking: blockingConflicts,
    defaultConflict: defaultSizeConflict,
    unofferedSize,
    freeSize,
  } = deriveMissionDefaultsSizing({
    draft: { machines: currentMachines },
    stored: storedDraft,
    environments: templates,
    sizesSupported: stored?.current !== undefined,
    machinesReachable,
  });
  const defaultSizable =
    defaultMachine !== undefined && hasSizeRow(defaultMachine);
  const conflictText = (conflict: MissionDefaultsSizeConflict) => {
    const machine = currentMachines[conflict.index];
    return formatMissionDefaultsSizeConflict(
      conflict,
      machine && offerFor(machine.target)
    );
  };
  const templateName = (templateId: string | undefined) =>
    safeDroidText(templates.find(({ id }) => id === templateId)?.name ?? '') ||
    t(
      templatesEnabled && templateCatalog.loading
        ? 'common:droidsView.templatesLoading'
        : 'common:missionDefaults.unavailableEnvironment'
    );
  const machineName = (key: string) =>
    safeDroidText(knownMachines.get(key)?.name ?? '') ||
    t('common:missionDefaults.unavailableMachine');
  const defaultMachineName = (target: UserMissionMachine['target']) =>
    target.kind === MissionMachineTargetKind.Template
      ? templateName(target.templateId)
      : machineName(missionMachineTargetKey(target));
  const defaultMachineKey =
    defaultMachine && missionMachineTargetKey(defaultMachine.target);
  // Machines by target and exact size: an unsized environment is listed
  // apart from the same environment at its default size.
  const listedKeys = new Set(
    additional.map(({ machine }) =>
      missionMachineListingKey(
        withMissionMachineSize(machine.target, machine.size)
      )
    )
  );
  const takenKeys = new Set(
    currentMachines.map(({ target, size }) =>
      missionMachineListingKey(withMissionMachineSize(target, size))
    )
  );
  // This machine runs the TUI, not mission agents, and an unlisted computer
  // (such as a template's) is not one to add by name.
  const remoteOptions = getMissionMachineOptions(
    machines.filter((machine) => isOtherTargetMachine(machine)),
    templates
  );
  // This machine can be the default, since the default also picks where
  // orchestrators start. A backend that cannot save a computer default
  // would drop it, and the default it replaced, from the save.
  const pickableDefaults = getMissionMachineOptions(
    isComputerDefaultSupported()
      ? machines.filter((machine) => isTargetMachine(machine))
      : [],
    templates
  );
  // A None row clears a default that is set. A default missing from the
  // lists, gone or still loading, keeps its own row so the picker opens on
  // it rather than on None.
  const defaultChoices: (MissionMachineOption | undefined)[] = [
    ...(defaultMachine ? [undefined] : []),
    ...(defaultMachine &&
    !pickableDefaults.some(
      ({ target }) => missionMachineTargetKey(target) === defaultMachineKey
    )
      ? [
          {
            target: defaultMachine.target,
            name: defaultMachineName(defaultMachine.target),
          },
        ]
      : []),
    ...pickableDefaults,
  ];
  // A new default starts unsized; a listed environment can still be the
  // default at another size.
  const unpickableReason = (option: MissionMachineOption) =>
    missionMachineTargetKey(option.target) !== defaultMachineKey &&
    listedKeys.has(missionMachineListingKey(option.target)) &&
    !isSizable(option.target)
      ? t('common:missionDefaults.alreadyOnList')
      : option.unavailableReason;
  // The current default stays pickable while its machine is unavailable, so
  // its description can still be edited.
  const canPick = (option: MissionMachineOption) =>
    missionMachineTargetKey(option.target) === defaultMachineKey ||
    unpickableReason(option) === undefined;
  // A sizable environment already listed can be listed again at a size no
  // machine takes yet.
  const addable = remoteOptions.filter(
    ({ target }) =>
      !takenKeys.has(missionMachineListingKey(target)) ||
      freeSize(target) !== undefined
  );
  const mainRows = [
    MissionDefaultsRow.RemoteDelegation,
    // The default also picks where orchestrators start, so delegation
    // being off does not lock it.
    MissionDefaultsRow.DefaultMachine,
    ...(machinesReachable ? [MissionDefaultsRow.Machines] : []),
    MissionDefaultsRow.Compaction,
  ];
  const selectedRow = mainRows.includes(rowKey)
    ? rowKey
    : MissionDefaultsRow.RemoteDelegation;
  // The lists can shrink under the cursor: a save or the live inventory.
  const machineCursor = Math.min(machineIndex, additional.length);
  const addCursor = Math.max(0, Math.min(addIndex, addable.length - 1));
  const pickCursor = Math.max(
    0,
    Math.min(pickIndex, defaultChoices.length - 1)
  );
  const compactionLimit = resolveMissionOrchestratorCompactionTokenLimit(
    current ?? null
  );

  const editDraft = (
    edit: (base: MissionDefaultsDraft) => MissionDefaultsDraft
  ) => {
    if (!current) return;
    setPending({ draft: edit(current), conflicts: pending?.conflicts ?? [] });
    setSaveError(undefined);
    setSizeClashRefused(false);
    setConfirmDiscard(false);
  };

  const editMachine = (
    index: number,
    edit: (machine: MissionDefaultsDraftMachine) => MissionDefaultsDraftMachine
  ) =>
    editDraft((base) => ({
      ...base,
      machines: base.machines.map((machine, at) =>
        at === index ? edit(machine) : machine
      ),
    }));

  const stepSize = (index: number, step: 1 | -1) =>
    editMachine(index, (machine) =>
      withMachineSize(
        machine,
        stepMissionMachineSize(machine.size, offerFor(machine.target), step)
      )
    );

  /**
   * The draft after a save, now compared against what the backend holds,
   * so saving it again overwrites only the settings `conflicts` names.
   */
  const settleDraft = (
    next: MissionDefaultsDraft | undefined,
    conflicts: readonly MissionDefaultsRebaseConflict[]
  ) => setPending(next && { draft: next, conflicts });

  /**
   * Saves `next`: the draft itself when `replacesDraft`, else a change made
   * at once (Remote delegation) that leaves the pending draft to move onto
   * what the backend holds afterwards.
   */
  const save = async (
    next: MissionDefaultsDraft,
    { replacesDraft = false }: { replacesDraft?: boolean } = {}
  ) => {
    if (savingRef.current || !stored || !storedDraft) return;
    savingRef.current = true;
    const shown = storedDraft;
    // Keys are ignored while saving, so the draft cannot change meanwhile.
    const kept = replacesDraft ? undefined : pending;
    setSaving(true);
    setSaveError(undefined);
    setSizeClashRefused(false);
    setConfirmDiscard(false);
    try {
      const result = await saveMissionDefaults(next, stored);
      if (!mountedRef.current) return;
      accept(result.read);
      const unsaved = 'draft' in result ? result : undefined;
      if (replacesDraft) {
        settleDraft(unsaved?.draft, unsaved?.conflicts ?? []);
        return;
      }
      const rebased =
        kept &&
        rebaseMissionDefaultsDraft({
          base: shown,
          mine: kept.draft,
          theirs: missionDefaultsDraftFromSettings(result.read.settings),
        });
      // The stored read already holds the other side of a conflict shown
      // before, so the rebase cannot find it again; it is carried forward.
      settleDraft(rebased?.draft, [
        ...(kept?.conflicts ?? []),
        ...(unsaved?.conflicts ?? []),
        ...(rebased?.conflicts ?? []),
      ]);
    } catch (error) {
      if (mountedRef.current) {
        setSaveError(safeDroidText(getMissionApiErrorMessage(error)));
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const saveDraft = () => {
    if (!draft || !storedDraft || !isDirty) return;
    setSizeClashRefused(false);
    if (missingDescription) {
      setSaveError(t('common:missionDefaults.everyMachineNeedsDescription'));
      return;
    }
    if (blockingConflicts.length > 0) {
      setSaveError(undefined);
      setSizeClashRefused(true);
      return;
    }
    if (unofferedSize) {
      setSaveError(t('common:missionDefaults.sizeUnavailable'));
      return;
    }
    void save(draft, { replacesDraft: true });
  };

  const openDescription = (index: number, description: string) => {
    setEditingIndex(index);
    setInputValue(description);
    setInputError(undefined);
    setView(MissionDefaultsView.Description);
  };

  useKeypressHandler(
    (event) => {
      if (matchKeyboardChord(event, 'ctrl-c')) return false;
      if (!canEdit || !current) {
        if (matchKeyboardChord(event, 'escape')) onClose();
        else if (loadError && matchKeyboardChord(event, 'enter')) load();
        return true;
      }
      if (saving) return true;
      const move = matchKeyboardChord(event, 'up-arrow')
        ? -1
        : matchKeyboardChord(event, 'down-arrow')
          ? 1
          : 0;
      const sizeStep = matchKeyboardChord(event, 'left-arrow')
        ? -1
        : matchKeyboardChord(event, 'right-arrow')
          ? 1
          : 0;
      if (
        matchKeyboardChord(event, 'ctrl-s') &&
        (view === MissionDefaultsView.Main ||
          view === MissionDefaultsView.Machines)
      ) {
        saveDraft();
        return true;
      }
      switch (view) {
        case MissionDefaultsView.Main: {
          if (matchKeyboardChord(event, 'escape')) {
            if (isDirty && !confirmDiscard) {
              setConfirmDiscard(true);
            } else {
              onClose();
            }
            return true;
          }
          if (move !== 0) {
            const index = mainRows.indexOf(selectedRow);
            const next =
              mainRows[
                Math.min(Math.max(index + move, 0), mainRows.length - 1)
              ];
            if (next) setRowKey(next);
            return true;
          }
          if (sizeStep !== 0) {
            if (
              selectedRow === MissionDefaultsRow.DefaultMachine &&
              defaultSizable
            ) {
              stepSize(defaultIndex, sizeStep);
            }
            return true;
          }
          if (matchKeyboardChord(event, 'enter')) {
            switch (selectedRow) {
              case MissionDefaultsRow.RemoteDelegation: {
                const next = !delegationOn;
                if (storedDraft) {
                  void save({ ...storedDraft, remoteDelegationEnabled: next });
                }
                break;
              }
              case MissionDefaultsRow.DefaultMachine:
                setPickIndex(
                  Math.max(
                    defaultChoices.findIndex(
                      (option) =>
                        option !== undefined &&
                        missionMachineTargetKey(option.target) ===
                          defaultMachineKey
                    ),
                    0
                  )
                );
                setSaveError(undefined);
                setSizeClashRefused(false);
                setView(MissionDefaultsView.DefaultMachine);
                break;
              case MissionDefaultsRow.Machines:
                setMachineIndex(0);
                setSaveError(undefined);
                setSizeClashRefused(false);
                setView(MissionDefaultsView.Machines);
                break;
              case MissionDefaultsRow.Compaction:
                setInputValue(String(compactionLimit));
                setInputError(undefined);
                setView(MissionDefaultsView.Compaction);
                break;
              default: {
                const unreachable: never = selectedRow;
                return unreachable;
              }
            }
            return true;
          }
          return true;
        }
        case MissionDefaultsView.DefaultMachine: {
          if (matchKeyboardChord(event, 'escape')) {
            setView(MissionDefaultsView.Main);
            return true;
          }
          if (move !== 0) {
            setPickIndex(pickCursor + move);
            return true;
          }
          if (
            matchKeyboardChord(event, 'enter') &&
            pickCursor < defaultChoices.length
          ) {
            const option = defaultChoices[pickCursor];
            if (!option) {
              editDraft((base) => ({
                ...base,
                machines: base.machines.filter(
                  ({ role }) => role !== MissionDefaultsMachineRole.Default
                ),
              }));
              setView(MissionDefaultsView.Main);
            } else if (
              option.target.kind !== MissionMachineTargetKind.Local &&
              canPick(option)
            ) {
              const { target } = option;
              setPickedTarget(target);
              setInputValue(
                defaultMachine &&
                  missionMachineTargetKey(target) === defaultMachineKey
                  ? defaultMachine.description
                  : ''
              );
              setInputError(undefined);
              setView(MissionDefaultsView.DefaultDescription);
            }
          }
          return true;
        }
        case MissionDefaultsView.DefaultDescription: {
          if (matchKeyboardChord(event, 'escape')) {
            setView(MissionDefaultsView.DefaultMachine);
            return true;
          }
          // The description field owns every other key, Enter included.
          return false;
        }
        case MissionDefaultsView.Machines: {
          const rowCount = additional.length + 1;
          const listed = additional[machineCursor];
          if (matchKeyboardChord(event, 'escape')) {
            setView(MissionDefaultsView.Main);
            return true;
          }
          if (move !== 0) {
            setMachineIndex(
              Math.min(Math.max(machineCursor + move, 0), rowCount - 1)
            );
            return true;
          }
          if (sizeStep !== 0) {
            if (listed && hasSizeRow(listed.machine)) {
              stepSize(listed.index, sizeStep);
            }
            return true;
          }
          if (matchKeyboardChord(event, 'ctrl-x')) {
            if (listed) {
              editDraft((base) => ({
                ...base,
                machines: base.machines.filter(
                  (_machine, index) => index !== listed.index
                ),
              }));
            }
            return true;
          }
          if (matchKeyboardChord(event, 'enter')) {
            if (listed) {
              openDescription(listed.index, listed.machine.description);
            } else {
              setAddIndex(0);
              setView(MissionDefaultsView.AddMachine);
            }
            return true;
          }
          return true;
        }
        case MissionDefaultsView.AddMachine: {
          if (matchKeyboardChord(event, 'escape')) {
            setView(MissionDefaultsView.Machines);
            return true;
          }
          if (move !== 0) {
            setAddIndex(addCursor + move);
            return true;
          }
          if (matchKeyboardChord(event, 'enter')) {
            const option = addable[addCursor];
            const target = option?.target;
            if (
              option?.unavailableReason === undefined &&
              target &&
              target.kind !== MissionMachineTargetKind.Local
            ) {
              const size = freeSize(target)?.size;
              editDraft((base) => ({
                ...base,
                machines: [
                  ...base.machines,
                  withMachineSize(
                    {
                      role: MissionDefaultsMachineRole.Additional,
                      target,
                      description: '',
                    },
                    size
                  ),
                ],
              }));
              setMachineIndex(additional.length);
              openDescription(current.machines.length, '');
            }
            return true;
          }
          return true;
        }
        case MissionDefaultsView.Description: {
          if (matchKeyboardChord(event, 'escape')) {
            setView(MissionDefaultsView.Machines);
            return true;
          }
          // The description field owns every other key, Enter included.
          return false;
        }
        case MissionDefaultsView.Compaction: {
          if (matchKeyboardChord(event, 'escape')) {
            setView(MissionDefaultsView.Main);
            return true;
          }
          if (matchKeyboardChord(event, 'enter')) {
            const limit = parseCompactionTokenLimit(inputValue);
            if (limit === undefined) {
              setInputError(
                t('common:missionDefaults.compactionInvalid', {
                  max: formatTokenCount(MAX_COMPACTION_TOKEN_LIMIT),
                })
              );
              return true;
            }
            if (limit !== compactionLimit) {
              editDraft((base) => ({
                ...base,
                orchestratorCompactionTokenLimit: limit,
              }));
            }
            setView(MissionDefaultsView.Main);
            return true;
          }
          return false;
        }
        default: {
          const unreachable: never = view;
          return unreachable;
        }
      }
    },
    // Above the app's Navigation handler, which closes `/missions` on Esc;
    // here Esc steps back first.
    { layer: KeypressLayer.Overlay }
  );

  const listRows = getBudgetedVisibleRowCount({
    paneHeight: height,
    chromeRows: MACHINE_LIST_CHROME_ROWS,
    fallbackRows: MACHINE_LIST_FALLBACK_ROWS,
  });

  const defaultSizeConflictNote =
    defaultSizeConflict && conflictText(defaultSizeConflict);
  const [firstBlocking] = blockingConflicts;
  const sizeClashText =
    sizeClashRefused && firstBlocking
      ? view === MissionDefaultsView.Main && defaultSizeConflictNote
        ? defaultSizeConflictNote
        : conflictText(firstBlocking)
      : undefined;
  // A field moved back to what is stored is no longer overwritten.
  const [draftConflict] =
    pending && storedDraft
      ? missionDefaultsConflictsStillOverwritten(
          pending.conflicts,
          pending.draft,
          storedDraft
        )
      : [];
  const refusal =
    saveError ??
    sizeClashText ??
    (draftConflict && formatMissionDefaultsRebaseConflict(draftConflict));
  const status = saving
    ? { text: t('common:missionDefaults.saving'), color: COLORS.text.muted }
    : refusal
      ? { text: refusal, color: COLORS.error }
      : confirmDiscard
        ? {
            text: t('common:missionDefaults.discardConfirm'),
            color: COLORS.warning,
          }
        : isDirty
          ? {
              text: missingDescription
                ? t('common:missionDefaults.unsavedNeedsDescription')
                : t('common:missionDefaults.unsaved'),
              color: COLORS.warning,
            }
          : undefined;
  const statusLine = status ? (
    <Text color={status.color} wrap="wrap">
      {saving ? (
        <>
          <Spinner />{' '}
        </>
      ) : null}
      {status.text}
    </Text>
  ) : null;

  const renderSize = (
    machine: MissionDefaultsDraftMachine,
    selected: boolean
  ) => {
    const label = formatMissionDefaultsSize(
      machine.size,
      offerFor(machine.target)
    );
    return (
      <Text wrap="truncate-end" color={COLORS.text.muted}>
        {'    '}
        {t('common:missionDefaults.sizeLabel')}
        {'  '}
        <Text color={selected ? COLORS.primary : COLORS.text.secondary}>
          {selected ? `‹ ${label} ›` : label}
        </Text>
      </Text>
    );
  };

  const renderDescriptionInput = (
    machine: string,
    placeholder: string,
    commit: (description: string) => void
  ) => (
    <Box flexDirection="column">
      <Text>{t('common:missionDefaults.descriptionLabel', { machine })}</Text>
      <Box>
        <Text color={COLORS.text.muted}>{'> '}</Text>
        <TextInput
          multiline
          width={Math.max(1, getMenuContentWidth(width) - PROMPT_MARKER_WIDTH)}
          value={inputValue}
          onChange={(value) => {
            // Desktop saves multiline descriptions too: keep the line breaks,
            // and tabs as spaces so words don't merge when the control
            // characters go.
            setInputValue(
              value
                .replace(/\t/g, ' ')
                .split(/\r\n|[\r\n]/)
                .map((line) => cleanPastedText(line))
                .join('\n')
                .slice(0, MISSION_MACHINE_DESCRIPTION_MAX_LENGTH)
            );
            setInputError(undefined);
          }}
          onSubmit={(value) => {
            const description = value.trim();
            if (description) commit(description);
            else setInputError(t('common:missionDefaults.descriptionRequired'));
          }}
          placeholder={placeholder}
        />
      </Box>
      <Text color={inputError ? COLORS.error : COLORS.text.muted} wrap="wrap">
        {inputError ?? t('common:missionDefaults.descriptionHint')}
      </Text>
    </Box>
  );

  const renderBody = () => {
    if (!canEdit) {
      return (
        <Text color={COLORS.text.muted} wrap="wrap">
          {t('common:missionDefaults.needsAccount')}
        </Text>
      );
    }
    if (loadError) {
      return (
        <Text color={COLORS.error} wrap="wrap">
          {t('common:missionDefaults.loadFailed', { error: loadError })}
        </Text>
      );
    }
    if (!current) {
      return (
        <Text color={COLORS.text.muted}>
          <Spinner /> {t('common:missionDefaults.loading')}
        </Text>
      );
    }
    switch (view) {
      case MissionDefaultsView.Main: {
        // The settings and the status always show; the notes around them
        // give way, least needed first, when the pane is too short for all.
        const contentWidth = getMenuContentWidth(width);
        let spareRows =
          height === undefined
            ? Number.POSITIVE_INFINITY
            : height - MAIN_VIEW_CHROME_ROWS - MAIN_VIEW_SETTING_ROWS;
        const fits = (note: string, marginRows = 0) => {
          const rows = getWrappedRowCount(note, contentWidth) + marginRows;
          if (rows > spareRows) return false;
          spareRows -= rows;
          return true;
        };
        const delegationDescription = `  ${t('common:missionDefaults.remoteDelegationDescription')}`;
        const delegationOffNote = `  ${t('common:missionDefaults.turnDelegationOnToUseMachines')}`;
        const footer = t('common:missionDefaults.footer');
        if (status) {
          spareRows -= getWrappedRowCount(status.text, contentWidth);
        }
        if (defaultSizable) spareRows -= 1;
        // A clash with an additional machine must stay visible here: with
        // delegation off, the Machines view that names it is unreachable.
        const conflictNote = defaultSizeConflictNote
          ? `    ${defaultSizeConflictNote}`
          : undefined;
        if (conflictNote) {
          spareRows -= getWrappedRowCount(conflictNote, contentWidth);
        }
        const showDelegationOffNote = !delegationOn && fits(delegationOffNote);
        const showDelegationDescription = fits(delegationDescription);
        const showFooter = fits(footer, 1);
        const row = (
          id: MissionDefaultsRow | undefined,
          label: string,
          value: string,
          disabled = false
        ) => {
          const selected = id !== undefined && id === selectedRow;
          return (
            <Text
              wrap="truncate-end"
              color={
                selected
                  ? COLORS.primary
                  : disabled
                    ? COLORS.text.muted
                    : COLORS.text.primary
              }
            >
              {selected ? '› ' : '  '}
              {label}
              {'  '}
              <Text color={selected ? COLORS.primary : COLORS.text.muted}>
                {value}
              </Text>
            </Text>
          );
        };
        return (
          <Box flexDirection="column">
            {row(
              MissionDefaultsRow.RemoteDelegation,
              t('common:missionDefaults.remoteDelegation'),
              delegationOn
                ? t('common:missionDefaults.on')
                : t('common:missionDefaults.off')
            )}
            {showDelegationDescription ? (
              <Text color={COLORS.text.muted} wrap="wrap">
                {delegationDescription}
              </Text>
            ) : null}
            {row(
              MissionDefaultsRow.DefaultMachine,
              t('common:missionDefaults.defaultMachine'),
              defaultMachine
                ? defaultMachineName(defaultMachine.target)
                : t('common:missionDefaults.defaultMachineNone')
            )}
            {defaultMachine && defaultSizable
              ? renderSize(
                  defaultMachine,
                  selectedRow === MissionDefaultsRow.DefaultMachine
                )
              : null}
            {conflictNote ? (
              <Text color={COLORS.error} wrap="wrap">
                {conflictNote}
              </Text>
            ) : null}
            {row(
              machinesReachable ? MissionDefaultsRow.Machines : undefined,
              t('common:missionDefaults.additionalMachines'),
              t('common:missionDefaults.machineCount', {
                count: additional.length,
              }),
              !delegationOn
            )}
            {showDelegationOffNote ? (
              <Text color={COLORS.text.muted} wrap="wrap">
                {delegationOffNote}
              </Text>
            ) : null}
            {row(
              MissionDefaultsRow.Compaction,
              t('common:missionDefaults.compaction'),
              t('common:missionDefaults.compactionValue', {
                tokens: formatTokenCount(compactionLimit),
              })
            )}
            {showFooter ? (
              <Box marginTop={1}>
                <Text color={COLORS.text.muted} wrap="wrap">
                  {footer}
                </Text>
              </Box>
            ) : null}
            {statusLine}
          </Box>
        );
      }
      case MissionDefaultsView.DefaultMachine: {
        const { windowStart, visibleItems } = getWindowedListSlice({
          items: defaultChoices,
          selectedIndex: pickCursor,
          visibleCount: listRows,
        });

        return (
          <Box flexDirection="column">
            <Text color={COLORS.text.muted} wrap="wrap">
              {t('common:missionDefaults.defaultMachineIntro')}
            </Text>
            {visibleItems.map((option, offset) => {
              const selected = windowStart + offset === pickCursor;
              if (!option) {
                return (
                  <Text
                    key="none"
                    color={selected ? COLORS.primary : COLORS.text.primary}
                  >
                    {selected ? '› ' : '  '}
                    {t('common:missionDefaults.defaultMachineNone')}
                  </Text>
                );
              }
              const key = missionMachineTargetKey(option.target);
              const reason = unpickableReason(option);
              return (
                <Text
                  key={key}
                  wrap="truncate-end"
                  color={
                    selected
                      ? COLORS.primary
                      : canPick(option)
                        ? COLORS.text.primary
                        : COLORS.text.muted
                  }
                >
                  {selected ? '› ' : '  '}
                  {safeDroidText(option.name)}
                  {key === defaultMachineKey ? (
                    <Text color={COLORS.success}> ✓</Text>
                  ) : null}
                  {reason === undefined ? null : (
                    <Text color={COLORS.text.muted}>
                      {'  '}
                      {safeDroidText(reason)}
                    </Text>
                  )}
                </Text>
              );
            })}
            {templates.length > 0 ? null : templatesEnabled &&
              templateCatalog.loading ? (
              <Text color={COLORS.text.muted}>
                <Spinner /> {t('common:droidsView.templatesLoading')}
              </Text>
            ) : (
              <Text color={COLORS.text.muted} wrap="wrap">
                {templatesEnabled && templateCatalog.error
                  ? t('common:newMission.templatesLoadFailed', {
                      error: safeDroidText(templateCatalog.error),
                    })
                  : t('common:droidsView.templatesEmpty')}
              </Text>
            )}
          </Box>
        );
      }
      case MissionDefaultsView.DefaultDescription:
        return renderDescriptionInput(
          pickedTarget ? defaultMachineName(pickedTarget) : '',
          pickedTarget?.kind === MissionMachineTargetKind.Template
            ? t('common:missionDefaults.environmentDescriptionPlaceholder')
            : t('common:missionDefaults.descriptionPlaceholder'),
          (description) => {
            if (pickedTarget) {
              editDraft((base) => {
                const previous = base.machines.find(
                  ({ role }) => role === MissionDefaultsMachineRole.Default
                );
                // Picking the same default again keeps its size and any
                // keys a later backend added; a different one starts fresh
                // at the default size.
                const same =
                  previous &&
                  missionMachineTargetKey(previous.target) ===
                    missionMachineTargetKey(pickedTarget)
                    ? previous
                    : undefined;
                return {
                  ...base,
                  machines: [
                    withMachineSize(
                      {
                        role: MissionDefaultsMachineRole.Default,
                        target: pickedTarget,
                        description,
                        ...(same?.extensions && {
                          extensions: same.extensions,
                        }),
                      },
                      same?.size
                    ),
                    ...base.machines.filter(
                      ({ role }) => role !== MissionDefaultsMachineRole.Default
                    ),
                  ],
                };
              });
            }
            setView(MissionDefaultsView.Main);
          }
        );
      case MissionDefaultsView.Machines: {
        const rows = [...additional, undefined];
        // A sizable machine takes three lines (four with a conflict), so
        // fewer fit.
        const rowsPerMachine = additional.some(({ machine }) =>
          hasSizeRow(machine)
        )
          ? sizeConflicts.length > 0
            ? 4
            : 3
          : 1;
        const { windowStart, visibleItems } = getWindowedListSlice({
          items: rows,
          selectedIndex: machineCursor,
          visibleCount: Math.max(1, Math.floor(listRows / rowsPerMachine)),
        });
        return (
          <Box flexDirection="column">
            <Text color={COLORS.text.muted} wrap="wrap">
              {t('common:missionDefaults.machinesIntro')}
            </Text>
            {visibleItems.map((listed, offset) => {
              const selected = windowStart + offset === machineCursor;
              if (!listed) {
                return (
                  <Text
                    key="add"
                    color={selected ? COLORS.primary : COLORS.text.secondary}
                  >
                    {selected ? '› ' : '  '}
                    {t('common:missionDefaults.addMachine')}
                  </Text>
                );
              }
              const { machine, index } = listed;
              const key = missionMachineTargetKey(machine.target);
              const description = safeDroidText(machine.description);
              const descriptionText = (
                <Text color={description ? COLORS.text.muted : COLORS.warning}>
                  {description || t('common:missionDefaults.needsDescription')}
                </Text>
              );
              if (!hasSizeRow(machine)) {
                return (
                  <Text
                    key={`${index}:${key}`}
                    wrap="truncate-end"
                    color={selected ? COLORS.primary : COLORS.text.primary}
                  >
                    {selected ? '› ' : '  '}
                    {machineName(key)}
                    {machineVersion(
                      machine.target,
                      machineName(key),
                      description ||
                        t('common:missionDefaults.needsDescription')
                    )}
                    {'  '}
                    {descriptionText}
                  </Text>
                );
              }
              const conflict = sizeConflicts.find(
                (clash) => clash.index === index
              );
              // The size sits between the name and the description.
              return (
                <Box key={`${index}:${key}`} flexDirection="column">
                  <Text
                    wrap="truncate-end"
                    color={selected ? COLORS.primary : COLORS.text.primary}
                  >
                    {selected ? '› ' : '  '}
                    {machineName(key)}
                  </Text>
                  {renderSize(machine, selected)}
                  {conflict ? (
                    <Text wrap="truncate-end" color={COLORS.error}>
                      {'    '}
                      {conflictText(conflict)}
                    </Text>
                  ) : null}
                  <Text wrap="truncate-end">
                    {'    '}
                    {descriptionText}
                  </Text>
                </Box>
              );
            })}
            {statusLine}
          </Box>
        );
      }
      case MissionDefaultsView.AddMachine: {
        if (addable.length === 0) {
          return (
            <Text color={COLORS.text.muted}>
              {t('common:missionDefaults.noMachinesToAdd')}
            </Text>
          );
        }
        const { windowStart, visibleItems } = getWindowedListSlice({
          items: addable,
          selectedIndex: addCursor,
          visibleCount: listRows,
        });
        return (
          <Box flexDirection="column">
            {visibleItems.map((option, offset) => {
              const selected = windowStart + offset === addCursor;
              const unavailable = option.unavailableReason !== undefined;
              return (
                <Text
                  key={missionMachineTargetKey(option.target)}
                  wrap="truncate-end"
                  color={
                    selected
                      ? COLORS.primary
                      : unavailable
                        ? COLORS.text.muted
                        : COLORS.text.primary
                  }
                >
                  {selected ? '› ' : '  '}
                  {safeDroidText(option.name)}
                  {machineVersion(
                    option.target,
                    safeDroidText(option.name),
                    safeDroidText(option.unavailableReason ?? '')
                  )}
                  {unavailable ? (
                    <Text color={COLORS.text.muted}>
                      {'  '}
                      {safeDroidText(option.unavailableReason ?? '')}
                    </Text>
                  ) : null}
                </Text>
              );
            })}
          </Box>
        );
      }
      case MissionDefaultsView.Description: {
        const editing =
          editingIndex === undefined
            ? undefined
            : current.machines[editingIndex];
        return renderDescriptionInput(
          machineName(editing ? missionMachineTargetKey(editing.target) : ''),
          t('common:missionDefaults.descriptionPlaceholder'),
          (description) => {
            if (editingIndex !== undefined) {
              editMachine(editingIndex, (machine) => ({
                ...machine,
                description,
              }));
            }
            setView(MissionDefaultsView.Machines);
          }
        );
      }
      case MissionDefaultsView.Compaction:
        return (
          <Box flexDirection="column">
            <Text>{t('common:missionDefaults.compaction')}</Text>
            <Box>
              <Text color={COLORS.text.muted}>{'> '}</Text>
              <TextInput
                value={inputValue}
                onChange={(value) => {
                  setInputValue(cleanPastedText(value));
                  setInputError(undefined);
                }}
              />
            </Box>
            <Text
              color={inputError ? COLORS.error : COLORS.text.muted}
              wrap="wrap"
            >
              {inputError ??
                t('common:missionDefaults.compactionHint', {
                  max: formatTokenCount(MAX_COMPACTION_TOKEN_LIMIT),
                })}
            </Text>
          </Box>
        );
      default: {
        const unreachable: never = view;
        return unreachable;
      }
    }
  };

  const title =
    view === MissionDefaultsView.DefaultMachine
      ? t('common:missionDefaults.chooseDefaultMachine')
      : view === MissionDefaultsView.Machines
        ? t('common:missionDefaults.additionalMachines')
        : view === MissionDefaultsView.AddMachine
          ? t('common:missionDefaults.addTitle')
          : t('common:missionDefaults.title');
  const helpText =
    !canEdit || !current
      ? loadError
        ? t('common:missionDefaults.helpRetry')
        : t('common:missionDefaults.helpBack')
      : view === MissionDefaultsView.Main
        ? defaultSizable && selectedRow === MissionDefaultsRow.DefaultMachine
          ? t('common:missionDefaults.helpMainSize')
          : t('common:missionDefaults.helpMain')
        : view === MissionDefaultsView.Machines
          ? additional[machineCursor] &&
            hasSizeRow(additional[machineCursor].machine)
            ? t('common:missionDefaults.helpMachinesSize')
            : t('common:missionDefaults.helpMachines')
          : view === MissionDefaultsView.AddMachine
            ? t('common:missionDefaults.helpAdd')
            : view === MissionDefaultsView.DefaultMachine
              ? t('common:missionDefaults.helpPick')
              : view === MissionDefaultsView.Compaction
                ? t('common:missionDefaults.helpInput')
                : t('common:missionDefaults.helpDescription');

  return (
    <MenuContainer
      title={title}
      titleBold={false}
      width={width}
      helpText={helpText}
      showDefaultHelp={false}
    >
      {renderBody()}
    </MenuContainer>
  );
}
