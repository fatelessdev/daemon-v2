import { Box, Text } from 'ink';
import { useEffect, useRef, useState } from 'react';

import { SandboxEnvironmentStatus } from '@factory/common/api/v0/environments/enums';
import { MISSION_TITLE_MAX_LENGTH } from '@factory/common/api/v0/missions';
import { WorktreeLifecycle } from '@factory/droid-sdk-core/protocol/droid';
import { MissionMachineTargetKind } from '@factory/droid-sdk-core/protocol/session';
import { assertNever } from '@factory/utils/errors';
import {
  hasMissionMachineSizeChoice,
  missionMachineSize,
} from '@factory/utils/mission';

import {
  getMissionDefaultsAccess,
  isMissionDefaultsSupported,
} from '@/api/missionDefaults';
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
import {
  DROIDS_VIEW_PICKER_COLUMN_MAX_WIDTH,
  DROIDS_VIEW_PICKER_ROWS,
  DROIDS_VIEW_WORKTREE_OPTIONS,
} from '@/components/droids-view/constants';
import {
  FolderPickerRows,
  getWorktreeOption,
  PickerRow,
  WorktreeOptionRows,
} from '@/components/droids-view/DroidsTargetPicker';
import {
  DroidsWorktreeSupport,
  FolderPickerItemKind,
  FolderPickerStatus,
} from '@/components/droids-view/enums';
import type {
  FolderPickerItem,
  NewDroidWorktree,
} from '@/components/droids-view/types';
import {
  getMachineDaemonVersionLabel,
  getPickerVersionColumnWidth,
  getMachineKindLabel,
  getMachineStateLabel,
  getWorktreeUnavailableMessage,
  safeDroidText,
  safeErrorText,
} from '@/components/droids-view/utils';
import { MissionDefaultsEditor } from '@/components/mission-defaults/MissionDefaultsEditor';
import {
  formatMissionDefaultsSize,
  missionDefaultsComputers,
} from '@/components/mission-defaults/utils';
import {
  NewMissionV2ReviewRow,
  NewMissionV2Step,
} from '@/components/mission-roster/enums';
import type {
  NewMissionV2FormProps,
  NewMissionV2PickedPath,
  NewMissionV2Review,
  NewMissionV2WorktreeTarget,
} from '@/components/mission-roster/types';
import { getMissionAgentMachinesValue } from '@/components/mission-roster/utils';
import { shortenHomePath } from '@/components/plugin/pluginDisplay';
import { Spinner } from '@/components/Spinner';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMissionDefaults } from '@/hooks/useMissionDefaults';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { getI18n } from '@/i18n';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { MachineFolderKind, MachineKind } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import type { MachineEntry, MachineFolder } from '@/services/machines/types';
import { MissionSharedFolderAccess } from '@/services/mission-v2/enums';
import {
  checkMissionLeadFolder,
  getDefaultMissionLeadChoiceIndex,
  getMissionAgentMachinesSummary,
  getMissionLeadChoices,
  getMissionLeadSnapshot,
  isMissionLeadChoiceStartable,
  listMissionLeadFolders,
  missionLeadChoiceKey,
  readMissionSharedFolderAccess,
} from '@/services/mission-v2/lead';
import type { MissionLeadChoice } from '@/services/mission-v2/types';
import { usePacedStore } from '@/utils/changeSignal';
import {
  displayWidth,
  padEndByDisplayWidth,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { cleanPastedText } from '@/utils/pasteHandler';
import { truncateMiddle } from '@/utils/truncate';

import type { ReactNode } from 'react';

/**
 * Rows around the machine or folder list: borders, title, label, the line
 * under the list (with room to wrap once) and the help line.
 */
const LIST_CHROME_ROWS = 10;
const REVIEW_SEPARATOR = ' · ';
/** The fewest columns a shortened working directory keeps on the review. */
const REVIEW_FOLDER_MIN_WIDTH = 4;

/** New missions start in a worktree they keep, as on the desktop. */
const DEFAULT_WORKTREE_INDEX = DROIDS_VIEW_WORKTREE_OPTIONS.indexOf(
  WorktreeLifecycle.Persistent
);

function choiceName(choice: MissionLeadChoice): string {
  switch (choice.kind) {
    case MissionMachineTargetKind.Local:
      return getI18n().t('common:newMission.local');
    case MissionMachineTargetKind.Computer:
      return safeDroidText(choice.machine.name);
    case MissionMachineTargetKind.Template:
      return safeDroidText(choice.template.name);
    default:
      return assertNever(choice);
  }
}

function choiceVersion(choice: MissionLeadChoice): string | undefined {
  return choice.kind === MissionMachineTargetKind.Computer
    ? getMachineDaemonVersionLabel(choice.machine.daemonVersion)
    : undefined;
}

/** The machine whose folder the lead starts in; a template's fresh computer keeps its default folder. */
function getFolderMachine(
  choice: MissionLeadChoice,
  thisMachine: MachineEntry | undefined
): MachineEntry | undefined {
  switch (choice.kind) {
    case MissionMachineTargetKind.Local:
      return thisMachine;
    case MissionMachineTargetKind.Computer:
      return choice.machine;
    case MissionMachineTargetKind.Template:
      return undefined;
    default:
      return assertNever(choice);
  }
}

function choiceDetail(
  choice: MissionLeadChoice,
  local: { name: string; cwd: string }
): string {
  const t = getI18n().t;
  switch (choice.kind) {
    case MissionMachineTargetKind.Local:
      return `${safeDroidText(local.name)} · ${safeDroidText(shortenHomePath(local.cwd))}`;
    case MissionMachineTargetKind.Computer:
      return `${getMachineKindLabel(choice.machine)} · ${getMachineStateLabel(choice.machine)}`;
    case MissionMachineTargetKind.Template:
      switch (choice.template.status) {
        case SandboxEnvironmentStatus.Ready:
          return t('common:newMission.templateDetail');
        case SandboxEnvironmentStatus.Failed:
          return t('common:newMission.templateFailed');
        case SandboxEnvironmentStatus.Building:
          return t('common:newMission.templateBuilding');
        default:
          return assertNever(choice.template.status);
      }
    default:
      return assertNever(choice);
  }
}

/**
 * New Mission in `/missions`: the mission's name, then the machine its lead
 * runs on, then on this machine or a computer the folder it starts in, and
 * for a folder in git whether it starts in a new worktree, then a review of
 * where it starts and where its agents run, from which Mission Defaults open
 * in the form's place. Progress lines replace the review while the lead
 * starts; a failed start returns to it with the reason, and a declined one
 * reopens with its `draft`.
 */
export function NewMissionV2Form({
  templateCatalog,
  templatesEnabled,
  draft,
  onStart,
  connectMachine,
  onCancel,
  onOpenDefaults,
  height,
}: NewMissionV2FormProps) {
  const t = getI18n().t;
  const { width } = useTerminalDimensions();
  const inventory = getMachineInventory();
  const { machines } = usePacedStore(inventory.subscribe, inventory.getState);
  // A lead elsewhere takes its agents' machines from Mission Defaults, so it
  // waits for their read; a read that fails or finds none uses the built-in
  // defaults.
  const missionDefaults = useMissionDefaults();
  const userDefaults =
    missionDefaults.settings ?? (missionDefaults.settled ? null : undefined);
  // The computer list leaves out an unlisted computer, such as a template's,
  // so the inventory is asked for the ones the defaults name that it lacks,
  // and the lead waits for its answer too, whatever it finds: its agents'
  // machines are those the inventory holds when it starts. The wait is for
  // those computers, not for the defaults: defaults that name none of them
  // start no lookup, which would wait for the first computer list, and a
  // refresh that names the same ones reopens nothing.
  const lackedComputerIds = (
    userDefaults ? missionDefaultsComputers(userDefaults) : []
  )
    .filter((computer) => inventory.lacksComputers([computer]))
    .map(({ computerId }) => computerId)
    .toSorted()
    .join(',');
  const [lookedUpComputerIds, setLookedUpComputerIds] = useState('');
  useEffect(() => {
    if (!lackedComputerIds) return;
    let current = true;
    void inventory
      .lookUpComputers(
        lackedComputerIds.split(',').map((computerId) => ({ computerId }))
      )
      .then(() => {
        if (current) setLookedUpComputerIds(lackedComputerIds);
      });
    return () => {
      current = false;
    };
  }, [inventory, lackedComputerIds]);
  // It also waits for where the organization lets shared folders live,
  // which decides whether those machines apply.
  const [sharedFolders, setSharedFolders] =
    useState<MissionSharedFolderAccess>();
  useMountEffect(() => {
    let current = true;
    const settle = (access: MissionSharedFolderAccess) => {
      if (current) setSharedFolders(access);
    };
    readMissionSharedFolderAccess().then(settle, () =>
      settle(MissionSharedFolderAccess.Unreadable)
    );
    return () => {
      current = false;
    };
  });
  const defaultsSettled =
    userDefaults !== undefined &&
    (!lackedComputerIds || lookedUpComputerIds === lackedComputerIds) &&
    sharedFolders !== undefined;
  const [step, setStep] = useState(
    draft ? NewMissionV2Step.Machine : NewMissionV2Step.Name
  );
  // A computer nothing else dialed would read as checking forever, so each
  // visit to the machine step dials the listed ones (never waking a paused
  // one) and the form keeps them connected while it shows.
  const goToStep = (next: NewMissionV2Step) => {
    if (next === NewMissionV2Step.Machine) inventory.discover();
    setStep(next);
  };
  // Bumped when the folder step is left or reloaded, the lead starts or the
  // form closes, so a late listing or check for an earlier visit is dropped.
  const folderVisitRef = useRef(0);
  useMountEffect(() => {
    const release = inventory.holdConnections();
    if (draft) inventory.discover();
    return () => {
      folderVisitRef.current += 1;
      release();
    };
  });
  const [title, setTitle] = useState(draft?.title ?? '');
  const [nameError, setNameError] = useState<string>();
  const [selectedKey, setSelectedKey] = useState(draft?.choiceKey);
  // The step total counts the path last picked, not the row under the
  // cursor, so it changes only when a pick does.
  const [pickedPath, setPickedPath] = useState<NewMissionV2PickedPath>({
    choiceKey: draft?.choiceKey,
    worktreeStep: false,
  });
  // The lead's name as the machine step was left, to name it if it goes.
  const [pinnedLeadName, setPinnedLeadName] = useState('');
  const [startError, setStartError] = useState(draft?.error);
  const [progress, setProgress] = useState<string[]>([]);
  const [folderStatus, setFolderStatus] = useState(FolderPickerStatus.Loading);
  const [folders, setFolders] = useState<MachineFolder[]>([]);
  const [folderIndex, setFolderIndex] = useState(0);
  const [typedPath, setTypedPath] = useState<string>();
  const [folderChecking, setFolderChecking] = useState(false);
  const [folderError, setFolderError] = useState<string>();
  // Set while the worktree step shows, for the folder it was offered for.
  const [worktreeTarget, setWorktreeTarget] =
    useState<NewMissionV2WorktreeTarget>();
  // Set while the review shows, for where the lead is to start.
  const [review, setReview] = useState<NewMissionV2Review>();
  const [reviewIndex, setReviewIndex] = useState(0);
  // Mission Defaults take the form's place; the form keeps its choices.
  const [editingDefaults, setEditingDefaults] = useState(false);
  // The Starting step renders a frame later, so a second Enter in the same
  // frame would otherwise start a second lead.
  const startingRef = useRef(false);
  const defaultsAccess = getMissionDefaultsAccess();
  const reviewRows = [
    NewMissionV2ReviewRow.Start,
    ...(isMissionDefaultsSupported(defaultsAccess)
      ? [NewMissionV2ReviewRow.EditDefaults]
      : []),
  ];

  const templates = templatesEnabled ? templateCatalog.templates : [];
  const choices = getMissionLeadChoices({ machines, templates });
  const keyedIndex =
    selectedKey === undefined
      ? -1
      : choices.findIndex(
          (choice) => missionLeadChoiceKey(choice) === selectedKey
        );
  const defaultIndex = getDefaultMissionLeadChoiceIndex(choices, userDefaults);
  const selectedIndex = keyedIndex >= 0 ? keyedIndex : defaultIndex;
  const selected = choices[selectedIndex] ?? choices[0];
  const pickedChoice =
    choices.find(
      (choice) => missionLeadChoiceKey(choice) === pickedPath.choiceKey
    ) ??
    choices[defaultIndex] ??
    choices[0];
  const snapshot = getMissionLeadSnapshot({
    choice: selected,
    machines,
    templates,
    userDefaults,
    sharedFolders,
  });
  const thisMachine = machines.find(
    ({ kind }) => kind === MachineKind.ThisMachine
  );
  const local = {
    name: thisMachine?.name ?? '',
    cwd: getAgentWorkingDirectory(),
  };
  const isLocalLead = selected.kind === MissionMachineTargetKind.Local;
  const folderMachine = getFolderMachine(selected, thisMachine);
  // The review is the last step.
  const totalSteps =
    (getFolderMachine(pickedChoice, thisMachine)
      ? pickedPath.worktreeStep
        ? 4
        : 3
      : 2) + 1;
  const waitingForDefaults = !defaultsSettled && !isLocalLead;
  const selectedFolder =
    typedPath === undefined ? folders[folderIndex] : undefined;
  // Leaving the machine step pins its key, so a lead that drops out of the
  // inventory is not swapped for the default one.
  const leadGone =
    (step === NewMissionV2Step.Folder ||
      step === NewMissionV2Step.Worktree ||
      step === NewMissionV2Step.Review) &&
    keyedIndex < 0;
  useEffect(() => {
    if (!leadGone) return;
    folderVisitRef.current += 1;
    setFolderChecking(false);
    setFolderError(undefined);
    setTypedPath(undefined);
    setWorktreeTarget(undefined);
    setReview(undefined);
    setSelectedKey(undefined);
    setPickedPath({ choiceKey: undefined, worktreeStep: false });
    setStartError(t('common:newMission.leadGone', { machine: pinnedLeadName }));
    goToStep(NewMissionV2Step.Machine);
  }, [leadGone, pinnedLeadName, t]);

  /**
   * Shows the review of where the lead starts, pinning its machine so one
   * that drops out of the inventory is not swapped for the default one.
   */
  const openReview = (target: Omit<NewMissionV2Review, 'returnStep'> = {}) => {
    if (!isMissionLeadChoiceStartable(selected)) {
      setStartError(
        t('common:newMission.notStartable', { machine: choiceName(selected) })
      );
      return;
    }
    // A folder check still running must not move the form off the review.
    folderVisitRef.current += 1;
    setStartError(undefined);
    setSelectedKey(missionLeadChoiceKey(selected));
    setPickedPath((previous) =>
      previous.choiceKey === missionLeadChoiceKey(selected)
        ? previous
        : { choiceKey: missionLeadChoiceKey(selected), worktreeStep: false }
    );
    setPinnedLeadName(choiceName(selected));
    setReview({ ...target, returnStep: step });
    setReviewIndex(0);
    goToStep(NewMissionV2Step.Review);
  };

  const start = async ({
    cwd,
    worktree,
  }: {
    cwd?: string;
    worktree?: NewDroidWorktree;
  }) => {
    if (startingRef.current) return;
    // Defaults that came to name a computer the inventory lacks since the
    // machine step, by their refresh or an edit, have it looked up first.
    if (waitingForDefaults) return;
    // The machine can stop being startable while the review shows.
    if (!isMissionLeadChoiceStartable(selected)) {
      setStartError(
        t('common:newMission.notStartable', { machine: choiceName(selected) })
      );
      return;
    }
    setStartError(undefined);
    setProgress([]);
    goToStep(NewMissionV2Step.Starting);
    startingRef.current = true;
    // A second Enter in the same frame may have checked the folder again.
    folderVisitRef.current += 1;
    try {
      await onStart(
        {
          title: title.trim(),
          choice: selected,
          snapshot,
          ...(cwd ? { cwd } : {}),
          ...(worktree ? { worktree } : {}),
        },
        (line) => setProgress((previous) => [...previous, line])
      );
    } catch (error) {
      setStartError(
        t('common:newMission.startFailed', { error: safeErrorText(error) })
      );
      goToStep(NewMissionV2Step.Review);
    } finally {
      startingRef.current = false;
    }
  };

  const loadFolders = (machine: MachineEntry) => {
    folderVisitRef.current += 1;
    const visit = folderVisitRef.current;
    setFolderStatus(FolderPickerStatus.Loading);
    setFolderError(undefined);
    setTypedPath(undefined);
    void listMissionLeadFolders(machine, connectMachine).then(
      (listed) => {
        if (visit !== folderVisitRef.current) return;
        setFolders(listed);
        setFolderIndex(
          Math.max(
            0,
            listed.findIndex(({ kind }) => kind === MachineFolderKind.Default)
          )
        );
        setFolderStatus(FolderPickerStatus.Ready);
      },
      (error: unknown) => {
        if (visit !== folderVisitRef.current) return;
        setFolderError(safeErrorText(error));
        setFolderStatus(FolderPickerStatus.Failed);
      }
    );
  };

  /**
   * Checks the folder on the machine, then offers a new worktree of it when
   * it is in git, or starts the lead there. The machine's default folder
   * starts the lead where it always has, so its path is not sent.
   */
  const checkFolderAndContinue = async (
    machine: MachineEntry,
    folder: string,
    { isDefault }: { isDefault: boolean }
  ) => {
    const visit = folderVisitRef.current;
    setFolderChecking(true);
    setFolderError(undefined);
    const checked = await checkMissionLeadFolder(machine, folder, {
      isDefault,
    }).catch((error: unknown) => ({
      ok: false as const,
      error: safeErrorText(error),
    }));
    if (visit !== folderVisitRef.current) return;
    setFolderChecking(false);
    if (!checked.ok) {
      // The reason names the folder, which the machine or the user supplied.
      setFolderError(safeDroidText(checked.error));
      return;
    }
    const { cwd, support } = checked;
    const startCwd = isDefault ? undefined : cwd;
    if (
      support !== DroidsWorktreeSupport.Available &&
      support !== DroidsWorktreeSupport.Unsupported
    ) {
      setPickedPath((previous) => ({ ...previous, worktreeStep: false }));
      openReview({ cwd: startCwd, folder: cwd });
      return;
    }
    setPickedPath((previous) => ({ ...previous, worktreeStep: true }));
    setStartError(undefined);
    setWorktreeTarget({
      cwd: startCwd,
      folder: cwd,
      support,
      selectedIndex: DEFAULT_WORKTREE_INDEX,
    });
    folderVisitRef.current += 1;
    goToStep(NewMissionV2Step.Worktree);
  };
  useKeypressHandler(
    (event) => {
      if (matchKeyboardChord(event, 'ctrl-c')) return false;
      switch (step) {
        case NewMissionV2Step.Name: {
          if (matchKeyboardChord(event, 'escape')) {
            onCancel();
            return true;
          }
          if (matchKeyboardChord(event, 'enter')) {
            const trimmed = title.trim();
            if (!trimmed) {
              setNameError(t('common:newMission.nameRequired'));
            } else if (trimmed.length > MISSION_TITLE_MAX_LENGTH) {
              setNameError(
                t('common:newMission.nameTooLong', {
                  max: MISSION_TITLE_MAX_LENGTH,
                })
              );
            } else {
              setNameError(undefined);
              goToStep(NewMissionV2Step.Machine);
            }
            return true;
          }
          return false;
        }
        case NewMissionV2Step.Machine: {
          if (matchKeyboardChord(event, 'escape')) {
            setStartError(undefined);
            goToStep(NewMissionV2Step.Name);
            return true;
          }
          if (
            matchKeyboardChord(event, 'up-arrow') ||
            matchKeyboardChord(event, 'down-arrow')
          ) {
            const delta = matchKeyboardChord(event, 'up-arrow') ? -1 : 1;
            const next =
              choices[
                Math.min(Math.max(selectedIndex + delta, 0), choices.length - 1)
              ];
            if (next) setSelectedKey(missionLeadChoiceKey(next));
            return true;
          }
          if (matchKeyboardChord(event, 'enter')) {
            if (waitingForDefaults) return true;
            if (folderMachine && isMissionLeadChoiceStartable(selected)) {
              setStartError(undefined);
              setSelectedKey(missionLeadChoiceKey(selected));
              setPickedPath({
                choiceKey: missionLeadChoiceKey(selected),
                worktreeStep: false,
              });
              setPinnedLeadName(choiceName(selected));
              setWorktreeTarget(undefined);
              goToStep(NewMissionV2Step.Folder);
              loadFolders(folderMachine);
            } else {
              openReview();
            }
            return true;
          }
          return true;
        }
        case NewMissionV2Step.Folder: {
          if (leadGone) return true;
          if (folderChecking) {
            // Esc drops the pending check, so its late result cannot start a lead.
            if (matchKeyboardChord(event, 'escape')) {
              folderVisitRef.current += 1;
              setFolderChecking(false);
            }
            return true;
          }
          if (!folderMachine) {
            goToStep(NewMissionV2Step.Machine);
            return true;
          }
          if (typedPath !== undefined) {
            if (matchKeyboardChord(event, 'escape')) {
              setTypedPath(undefined);
              setFolderError(undefined);
              return true;
            }
            if (matchKeyboardChord(event, 'enter')) {
              const path = typedPath.trim();
              if (path) {
                void checkFolderAndContinue(folderMachine, path, {
                  isDefault: false,
                });
              }
              return true;
            }
            return false;
          }
          if (matchKeyboardChord(event, 'escape')) {
            folderVisitRef.current += 1;
            setFolderError(undefined);
            setStartError(undefined);
            goToStep(NewMissionV2Step.Machine);
            return true;
          }
          if (folderStatus === FolderPickerStatus.Failed) {
            if (matchKeyboardChord(event, 'enter')) loadFolders(folderMachine);
            return true;
          }
          if (folderStatus !== FolderPickerStatus.Ready) return true;
          if (
            matchKeyboardChord(event, 'up-arrow') ||
            matchKeyboardChord(event, 'down-arrow')
          ) {
            const delta = matchKeyboardChord(event, 'up-arrow') ? -1 : 1;
            // The last row, after the folders, types a path.
            setFolderIndex(
              Math.min(Math.max(folderIndex + delta, 0), folders.length)
            );
            setFolderError(undefined);
            return true;
          }
          if (matchKeyboardChord(event, 'enter')) {
            const folder = folders[folderIndex];
            if (folder) {
              void checkFolderAndContinue(folderMachine, folder.path, {
                isDefault: folder.kind === MachineFolderKind.Default,
              });
            } else {
              // This machine's path starts as the TUI's folder, to edit.
              setTypedPath(isLocalLead ? shortenHomePath(local.cwd) : '');
              setFolderError(undefined);
            }
            return true;
          }
          return true;
        }
        case NewMissionV2Step.Worktree: {
          if (leadGone || !worktreeTarget) return true;
          if (matchKeyboardChord(event, 'escape')) {
            setWorktreeTarget(undefined);
            setStartError(undefined);
            goToStep(NewMissionV2Step.Folder);
            return true;
          }
          const available =
            worktreeTarget.support === DroidsWorktreeSupport.Available;
          if (
            available &&
            (matchKeyboardChord(event, 'up-arrow') ||
              matchKeyboardChord(event, 'down-arrow'))
          ) {
            const delta = matchKeyboardChord(event, 'up-arrow') ? -1 : 1;
            setWorktreeTarget({
              ...worktreeTarget,
              selectedIndex: Math.min(
                Math.max(worktreeTarget.selectedIndex + delta, 0),
                DROIDS_VIEW_WORKTREE_OPTIONS.length - 1
              ),
            });
            return true;
          }
          if (matchKeyboardChord(event, 'enter')) {
            const lifecycle = available
              ? DROIDS_VIEW_WORKTREE_OPTIONS[worktreeTarget.selectedIndex]
              : undefined;
            openReview({
              cwd: worktreeTarget.cwd,
              folder: worktreeTarget.folder,
              ...(available && {
                worktreeChoice: lifecycle ? { worktree: { lifecycle } } : {},
              }),
            });
            return true;
          }
          return true;
        }
        case NewMissionV2Step.Review: {
          if (leadGone || !review) return true;
          if (matchKeyboardChord(event, 'escape')) {
            setStartError(undefined);
            goToStep(review.returnStep);
            return true;
          }
          if (
            matchKeyboardChord(event, 'up-arrow') ||
            matchKeyboardChord(event, 'down-arrow')
          ) {
            const delta = matchKeyboardChord(event, 'up-arrow') ? -1 : 1;
            setReviewIndex(
              Math.min(Math.max(reviewIndex + delta, 0), reviewRows.length - 1)
            );
            return true;
          }
          if (matchKeyboardChord(event, 'enter')) {
            const row = reviewRows[reviewIndex];
            switch (row) {
              case undefined:
                break;
              case NewMissionV2ReviewRow.Start:
                void start({
                  cwd: review.cwd,
                  worktree: review.worktreeChoice?.worktree,
                });
                break;
              case NewMissionV2ReviewRow.EditDefaults:
                setStartError(undefined);
                onOpenDefaults();
                setEditingDefaults(true);
                break;
              default:
                return assertNever(row);
            }
            return true;
          }
          return true;
        }
        case NewMissionV2Step.Starting:
          return true;
        default:
          return assertNever(step);
      }
    },
    // Above the app's Navigation handler, which closes `/missions` on Esc;
    // here Esc steps back first.
    { layer: KeypressLayer.Overlay, isActive: !editingDefaults }
  );

  const helpText = ((): string => {
    switch (step) {
      case NewMissionV2Step.Name:
        return t('common:newMission.nameHelp');
      case NewMissionV2Step.Machine:
        return t('common:newMission.pickerHelp');
      case NewMissionV2Step.Folder:
        if (typedPath !== undefined)
          return t('common:newMission.folderTypeHelp');
        switch (folderStatus) {
          case FolderPickerStatus.Loading:
            return t('common:newMission.folderLoadingHelp');
          case FolderPickerStatus.Failed:
            return t('common:newMission.folderRetryHelp');
          case FolderPickerStatus.Ready:
            return t('common:newMission.pickerHelp');
          default:
            return assertNever(folderStatus);
        }
      case NewMissionV2Step.Worktree:
        return worktreeTarget?.support === DroidsWorktreeSupport.Unsupported
          ? t('common:newMission.worktreeUnsupportedHelp')
          : t('common:newMission.pickerHelp');
      case NewMissionV2Step.Review:
        return t('common:newMission.reviewHelp');
      case NewMissionV2Step.Starting:
        return t('common:newMission.startingHelp');
      default:
        return assertNever(step);
    }
  })();
  const worktreeFolderLabel = worktreeTarget
    ? safeDroidText(shortenHomePath(worktreeTarget.folder))
    : '';
  const stepNumber = ((): number => {
    switch (step) {
      case NewMissionV2Step.Name:
        return 1;
      case NewMissionV2Step.Machine:
        return 2;
      case NewMissionV2Step.Folder:
        return 3;
      case NewMissionV2Step.Worktree:
        return 4;
      case NewMissionV2Step.Review:
      case NewMissionV2Step.Starting:
        return totalSteps;
      default:
        return assertNever(step);
    }
  })();
  const statusRows =
    (step === NewMissionV2Step.Machine &&
    templatesEnabled &&
    (templateCatalog.loading || templateCatalog.error)
      ? 1
      : 0) + (startError ? 1 : 0);
  const listRows = Math.min(
    DROIDS_VIEW_PICKER_ROWS,
    getBudgetedVisibleRowCount({
      paneHeight: height,
      chromeRows: LIST_CHROME_ROWS + statusRows,
      fallbackRows: DROIDS_VIEW_PICKER_ROWS,
    })
  );
  const folderMachineName = folderMachine
    ? safeDroidText(folderMachine.name)
    : '';
  const nameWidth = Math.min(
    DROIDS_VIEW_PICKER_COLUMN_MAX_WIDTH,
    Math.max(0, ...choices.map((choice) => displayWidth(choiceName(choice))))
  );
  const versionColumnWidth = getPickerVersionColumnWidth({
    versionLabels: choices.map(choiceVersion),
    room: getMenuContentWidth(width) - 2 - nameWidth - 2,
    trailingWidth: Math.max(
      0,
      ...choices.map((choice) => displayWidth(choiceDetail(choice, local)))
    ),
  });
  const { windowStart, visibleItems } = getWindowedListSlice({
    items: choices,
    selectedIndex,
    visibleCount: listRows,
  });
  const folderItems = [
    ...folders.map((folder): FolderPickerItem => ({
      kind: FolderPickerItemKind.Folder,
      folder,
    })),
    { kind: FolderPickerItemKind.TypePath } satisfies FolderPickerItem,
  ];
  const folderWindow = getWindowedListSlice({
    items: folderItems,
    selectedIndex: folderIndex,
    visibleCount: listRows,
  });

  if (editingDefaults) {
    return (
      <MissionDefaultsEditor
        access={defaultsAccess}
        templateCatalog={templateCatalog}
        templatesEnabled={templatesEnabled}
        onClose={() => {
          setEditingDefaults(false);
          missionDefaults.reread();
        }}
        height={height}
      />
    );
  }

  // Every agent machine on an environment the server offers a choice of
  // sizes for, sized or not, so a machine left at the default size reads as
  // such. While sizing is off the offer is the default alone; a size stored
  // before an offer shrank still shows.
  const sizedMachines =
    selected.kind === MissionMachineTargetKind.Local
      ? []
      : snapshot.machines.flatMap(({ label, target }) => {
          if (target.kind !== MissionMachineTargetKind.Template) return [];
          const offer = templates.find(
            ({ id }) => id === target.templateId
          )?.computerSizes;
          if (!hasMissionMachineSizeChoice(offer, missionMachineSize(target))) {
            return [];
          }
          return [
            t('common:newMission.reviewSize', {
              machine: safeDroidText(label),
              size: formatMissionDefaultsSize(
                missionMachineSize(target),
                offer
              ),
            }),
          ];
        });
  const defaultsLoading = (
    <>
      <Spinner /> {t('common:newMission.defaultsLoading')}
    </>
  );
  const reviewLabels = {
    orchestrator: t('common:newMission.reviewOrchestrator'),
    agents: t('common:missionSettings.agentsRunOn'),
    ...(sizedMachines.length > 0 && {
      sizes: t('common:newMission.reviewSizes'),
    }),
  };
  const reviewLabelWidth = Math.max(
    ...Object.values(reviewLabels).map(displayWidth)
  );
  const reviewTerm = (label: string, value: ReactNode) => (
    <Box>
      <Box flexShrink={0}>
        <Text>
          {'  '}
          {padEndByDisplayWidth(label, reviewLabelWidth)}
          {'  '}
        </Text>
      </Box>
      <Text color={COLORS.text.secondary} wrap="truncate-end">
        {value}
      </Text>
    </Box>
  );
  const reviewOrchestrator = ((): string => {
    if (!review) return '';
    const machine = choiceName(selected);
    const worktree = review.worktreeChoice
      ? getWorktreeOption(review.worktreeChoice.worktree?.lifecycle).label
      : undefined;
    if (review.folder === undefined) {
      return [machine, worktree]
        .filter((part) => part !== undefined)
        .join(REVIEW_SEPARATOR);
    }
    // The working directory shortens in the middle so the worktree choice
    // after it stays in view.
    const fixedWidth =
      displayWidth(machine) +
      displayWidth(REVIEW_SEPARATOR) +
      (worktree === undefined
        ? 0
        : displayWidth(REVIEW_SEPARATOR) + displayWidth(worktree));
    const folder = truncateMiddle(
      safeDroidText(shortenHomePath(review.folder)),
      Math.max(
        REVIEW_FOLDER_MIN_WIDTH,
        getMenuContentWidth(width) - reviewLabelWidth - 4 - fixedWidth
      )
    );
    return [machine, folder, worktree]
      .filter((part) => part !== undefined)
      .join(REVIEW_SEPARATOR);
  })();

  return (
    <MenuContainer width={width} helpText={helpText} showDefaultHelp={false}>
      {/* MenuContainer stacks headerRight under the title; the step sits on the title row. */}
      <Box justifyContent="space-between" marginBottom={1}>
        <Text color={COLORS.text.menuTitle}>
          {t('common:newMission.title')}
        </Text>
        <Text color={COLORS.text.muted}>
          {t('common:newMission.step', {
            step: stepNumber,
            total: totalSteps,
          })}
        </Text>
      </Box>
      {step === NewMissionV2Step.Name ? (
        <Box flexDirection="column">
          <Text>{t('common:newMission.nameLabel')}</Text>
          <Box>
            <Text color={COLORS.text.muted}>{'> '}</Text>
            <TextInput
              value={title}
              onChange={(value) => {
                setTitle(cleanPastedText(value));
                setNameError(undefined);
              }}
            />
          </Box>
          <Text
            color={nameError ? COLORS.error : COLORS.text.muted}
            wrap="truncate-end"
          >
            {'  '}
            {nameError ??
              t('common:newMission.nameHint', {
                max: MISSION_TITLE_MAX_LENGTH,
              })}
          </Text>
        </Box>
      ) : step === NewMissionV2Step.Machine ? (
        <Box flexDirection="column">
          <Text>{t('common:newMission.machineLabel')}</Text>
          {visibleItems.map((choice, offset) => {
            const index = windowStart + offset;
            return (
              <PickerRow
                key={missionLeadChoiceKey(choice)}
                selected={index === selectedIndex}
                muted={!isMissionLeadChoiceStartable(choice)}
              >
                {padEndByDisplayWidth(
                  truncateEndByDisplayWidth(choiceName(choice), nameWidth),
                  nameWidth
                )}
                {versionColumnWidth > 0 ? (
                  <Text color={COLORS.text.muted}>
                    {padEndByDisplayWidth(
                      ` ${choiceVersion(choice) ?? ''}`,
                      versionColumnWidth
                    )}
                  </Text>
                ) : null}
                {'  '}
                <Text color={COLORS.text.muted}>
                  {choiceDetail(choice, local)}
                </Text>
              </PickerRow>
            );
          })}
          {templatesEnabled && templateCatalog.loading ? (
            <Text color={COLORS.text.muted}>
              {'  '}
              {t('common:droidsView.templatesLoading')}
            </Text>
          ) : templatesEnabled && templateCatalog.error ? (
            <Text color={COLORS.error} wrap="truncate-end">
              {'  '}
              {t('common:newMission.templatesLoadFailed', {
                error: safeDroidText(templateCatalog.error),
              })}
            </Text>
          ) : null}
          <Box marginTop={1}>
            {waitingForDefaults ? (
              <Text color={COLORS.text.muted} wrap="truncate-end">
                {defaultsLoading}
              </Text>
            ) : (
              <Text color={COLORS.text.muted} wrap="wrap">
                {getMissionAgentMachinesSummary({
                  choice: selected,
                  snapshot,
                  sharedFolders,
                })}
              </Text>
            )}
          </Box>
          {startError ? (
            <Text color={COLORS.error} wrap="wrap">
              {startError}
            </Text>
          ) : null}
        </Box>
      ) : step === NewMissionV2Step.Worktree && worktreeTarget ? (
        <Box flexDirection="column">
          <Text wrap="truncate-end">
            {t('common:droidsView.worktreePickerTitle', {
              folder: worktreeFolderLabel,
              machine: folderMachineName,
            })}
          </Text>
          {worktreeTarget.support === DroidsWorktreeSupport.Available ? (
            <>
              <WorktreeOptionRows
                selectedIndex={worktreeTarget.selectedIndex}
              />
              <Box marginTop={1}>
                <Text color={COLORS.text.muted} wrap="wrap">
                  {DROIDS_VIEW_WORKTREE_OPTIONS[worktreeTarget.selectedIndex]
                    ? t('common:newMission.worktreeShared')
                    : t('common:newMission.worktreeNone')}
                </Text>
              </Box>
            </>
          ) : (
            <Text color={COLORS.text.muted} wrap="wrap">
              {getWorktreeUnavailableMessage(worktreeTarget.support, {
                machine: folderMachineName,
                folder: worktreeFolderLabel,
              })}
            </Text>
          )}
          {startError ? (
            <Text color={COLORS.error} wrap="wrap">
              {startError}
            </Text>
          ) : null}
        </Box>
      ) : step === NewMissionV2Step.Review && review ? (
        <Box flexDirection="column">
          <Text wrap="truncate-end">
            {t('common:newMission.reviewTitle', {
              title: safeDroidText(title.trim()),
            })}
          </Text>
          <Box flexDirection="column" marginY={1}>
            {reviewTerm(reviewLabels.orchestrator, reviewOrchestrator)}
            {reviewTerm(
              reviewLabels.agents,
              // The machine step explains why a local lead keeps its agents.
              selected.kind === MissionMachineTargetKind.Local
                ? t('common:missionSettings.agentsLeadOnly')
                : waitingForDefaults
                  ? defaultsLoading
                  : getMissionAgentMachinesValue(snapshot)
            )}
            {sizedMachines.map((line, index) => (
              <Box key={`${index}:${line}`}>
                {reviewTerm(
                  index === 0 ? (reviewLabels.sizes ?? '') : '',
                  line
                )}
              </Box>
            ))}
          </Box>
          {reviewRows.map((row, index) => (
            <PickerRow key={row} selected={index === reviewIndex}>
              {row === NewMissionV2ReviewRow.Start
                ? t('common:newMission.reviewStart')
                : t('common:missionSettings.editDefaults')}
            </PickerRow>
          ))}
          {startError ? (
            <Text color={COLORS.error} wrap="wrap">
              {startError}
            </Text>
          ) : null}
        </Box>
      ) : step === NewMissionV2Step.Folder ? (
        <Box flexDirection="column">
          <Text>
            {isLocalLead
              ? t('common:newMission.localFolderLabel')
              : t('common:newMission.folderLabel', {
                  machine: folderMachineName,
                })}
          </Text>
          {folderStatus === FolderPickerStatus.Loading ? (
            <Text color={COLORS.text.muted} wrap="truncate-end">
              <Spinner />{' '}
              {isLocalLead
                ? t('common:newMission.localFoldersLoading')
                : t('common:newMission.folderConnecting', {
                    machine: folderMachineName,
                  })}
            </Text>
          ) : folderStatus === FolderPickerStatus.Failed ? (
            <Text color={COLORS.error} wrap="wrap">
              {t('common:droidsView.folderListFailed', {
                machine: folderMachineName,
                error: folderError ?? '',
              })}
            </Text>
          ) : typedPath !== undefined ? (
            <Box>
              <Text color={COLORS.text.muted}>{'> '}</Text>
              <TextInput
                value={typedPath}
                onChange={(value) => {
                  setTypedPath(cleanPastedText(value));
                  setFolderError(undefined);
                }}
                focus={!folderChecking}
              />
            </Box>
          ) : (
            <FolderPickerRows
              items={folderItems}
              visibleItems={folderWindow.visibleItems}
              windowStart={folderWindow.windowStart}
              selectedIndex={folderIndex}
              machineName={folderMachineName}
            />
          )}
          {folderStatus === FolderPickerStatus.Ready ? (
            <Box marginTop={1}>
              {folderChecking ? (
                <Text color={COLORS.text.muted} wrap="truncate-end">
                  <Spinner /> {t('common:newMission.folderChecking')}
                </Text>
              ) : folderError ? (
                <Text color={COLORS.error} wrap="wrap">
                  {folderError}
                </Text>
              ) : selectedFolder ? (
                <Text color={COLORS.text.muted} wrap="wrap">
                  {t('common:newMission.folderStartsIn', {
                    path: safeDroidText(shortenHomePath(selectedFolder.path)),
                  })}
                </Text>
              ) : null}
            </Box>
          ) : null}
          {startError ? (
            <Text color={COLORS.error} wrap="wrap">
              {startError}
            </Text>
          ) : null}
        </Box>
      ) : (
        <Box flexDirection="column">
          {progress.map((line, index) => {
            const latest = index === progress.length - 1;
            return (
              <Text
                key={`${index}:${line}`}
                color={latest ? COLORS.text.primary : COLORS.text.muted}
                wrap="truncate-end"
              >
                {latest ? <Spinner /> : '✓'} {safeDroidText(line)}
              </Text>
            );
          })}
        </Box>
      )}
    </MenuContainer>
  );
}
