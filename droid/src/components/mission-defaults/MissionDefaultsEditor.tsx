import { Box, Text } from 'ink';
import { useRef, useState, useSyncExternalStore } from 'react';

import { MAX_COMPACTION_TOKEN_LIMIT } from '@factory/common/api/user';
import {
  MISSION_MACHINE_DESCRIPTION_MAX_LENGTH,
  MissionMachineTargetKind,
} from '@factory/common/session';
import {
  missionMachineTargetKey,
  resolveMissionOrchestratorCompactionTokenLimit,
  sameUserMissionMachines,
} from '@factory/utils/mission';

import { MissionDefaultsAccess } from '@/api/enums';
import {
  readMissionDefaults,
  updateMissionDefaults,
} from '@/api/missionDefaults';
import { getMissionApiErrorMessage } from '@/api/missions';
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
  isOtherTargetMachine,
  safeDroidText,
} from '@/components/droids-view/utils';
import {
  MissionDefaultsRow,
  MissionDefaultsView,
} from '@/components/mission-defaults/enums';
import type { MissionDefaultsDraft } from '@/components/mission-defaults/types';
import {
  applyMissionDefaultsDraft,
  getDefaultEnvironmentMachineKey,
  getMissionDefaultsDraft,
  formatTokenCount,
  parseCompactionTokenLimit,
  rebaseMissionDefaultsDraft,
  sameDefaultTemplate,
  sameMissionDefaultsDraft,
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
import { getWrappedRowCount } from '@/utils/displayWidth';
import { cleanPastedText } from '@/utils/pasteHandler';

import type { UserMissionDefaultSettings } from '@factory/common/api/user';
import type { MissionMachineOption } from '@factory/utils/mission';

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

/**
 * Mission Defaults, as on the desktop: Remote delegation saves at once;
 * the default environment, the additional machines and the compaction
 * budget are a draft that Ctrl+S saves. Each save applies only what it
 * changed to the settings as the backend holds them then, and a
 * failed one keeps the draft with the backend's reason.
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
  const [stored, setStored] = useState<UserMissionDefaultSettings>();
  const [loadError, setLoadError] = useState<string>();
  const [signedOut, setSignedOut] = useState(false);
  const [draft, setDraft] = useState<MissionDefaultsDraft>();
  const [view, setView] = useState(MissionDefaultsView.Main);
  const [rowKey, setRowKey] = useState(MissionDefaultsRow.RemoteDelegation);
  const [machineIndex, setMachineIndex] = useState(0);
  const [addIndex, setAddIndex] = useState(0);
  const [pickIndex, setPickIndex] = useState(0);
  const [pickedTemplateId, setPickedTemplateId] = useState<string>();
  const [editingKey, setEditingKey] = useState<string>();
  const [inputValue, setInputValue] = useState('');
  const [inputError, setInputError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // A load or save that lands after the editor closed is dropped.
  const mountedRef = useRef(true);
  // Keys that arrive before the next render must not start a second save.
  const savingRef = useRef(false);

  const load = () => {
    setLoadError(undefined);
    readMissionDefaults().then(
      (settings) => {
        if (!mountedRef.current) return;
        if (settings) setStored(settings);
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
  const canEdit = access === MissionDefaultsAccess.Available && !signedOut;
  const storedDraft = stored && getMissionDefaultsDraft(stored);
  const current = draft ?? storedDraft;
  const isDirty =
    draft !== undefined &&
    storedDraft !== undefined &&
    !sameMissionDefaultsDraft(draft, storedDraft);
  const machinesDirty =
    draft !== undefined &&
    storedDraft !== undefined &&
    !sameUserMissionMachines(draft.machines, storedDraft.machines);
  const defaultDirty =
    draft !== undefined &&
    storedDraft !== undefined &&
    !sameDefaultTemplate(draft.defaultTemplate, storedDraft.defaultTemplate);
  const defaultTemplate = current?.defaultTemplate;
  const missingDescription =
    current?.machines.some(({ description }) => !description.trim()) ?? false;
  const delegationOn = stored?.remoteDelegationEnabled ?? false;
  const templateName = (templateId: string | undefined) =>
    safeDroidText(templates.find(({ id }) => id === templateId)?.name ?? '') ||
    t(
      templatesEnabled && templateCatalog.loading
        ? 'common:droidsView.templatesLoading'
        : 'common:missionDefaults.unavailableEnvironment'
    );
  const defaultEnvironmentKey =
    current && getDefaultEnvironmentMachineKey(current);
  const listedKeys = new Set(
    (current?.machines ?? []).map(({ target }) =>
      missionMachineTargetKey(target)
    )
  );
  const takenKeys = new Set([
    ...listedKeys,
    ...(defaultEnvironmentKey ? [defaultEnvironmentKey] : []),
  ]);
  // Only templates can be the default; a None row clears one that is set.
  const defaultChoices: (MissionMachineOption | undefined)[] = [
    ...(defaultTemplate ? [undefined] : []),
    ...getMissionMachineOptions([], templates),
  ];
  const unpickableReason = (option: MissionMachineOption) => {
    const key = missionMachineTargetKey(option.target);
    return key !== defaultEnvironmentKey && listedKeys.has(key)
      ? t('common:missionDefaults.alreadyOnList')
      : option.unavailableReason;
  };
  // The current default stays pickable while its template rebuilds, so its
  // description can still be edited.
  const canPick = (option: MissionMachineOption) =>
    missionMachineTargetKey(option.target) === defaultEnvironmentKey ||
    unpickableReason(option) === undefined;
  // This machine runs the TUI, not mission agents, and an unlisted computer
  // (such as a template's) is not one to add by name.
  const addable = getMissionMachineOptions(
    machines.filter((machine) => isOtherTargetMachine(machine)),
    templates
  ).filter(({ target }) => !takenKeys.has(missionMachineTargetKey(target)));
  // Machine edits made before delegation was turned off stay reachable, so a
  // draft that needs a description can still be finished or undone.
  const machinesReachable = delegationOn || machinesDirty;
  const defaultReachable = delegationOn || defaultDirty;
  const mainRows = [
    MissionDefaultsRow.RemoteDelegation,
    ...(defaultReachable ? [MissionDefaultsRow.DefaultEnvironment] : []),
    ...(machinesReachable ? [MissionDefaultsRow.Machines] : []),
    MissionDefaultsRow.Compaction,
  ];
  const selectedRow = mainRows.includes(rowKey)
    ? rowKey
    : MissionDefaultsRow.RemoteDelegation;
  // The lists can shrink under the cursor: a save or the live inventory.
  const machineCursor = Math.min(machineIndex, current?.machines.length ?? 0);
  const addCursor = Math.max(0, Math.min(addIndex, addable.length - 1));
  const pickCursor = Math.max(
    0,
    Math.min(pickIndex, defaultChoices.length - 1)
  );
  const compactionLimit = resolveMissionOrchestratorCompactionTokenLimit(
    current ?? null
  );
  const machineName = (key: string) =>
    safeDroidText(knownMachines.get(key)?.name ?? '') ||
    t('common:missionDefaults.unavailableMachine');

  const editDraft = (
    edit: (base: MissionDefaultsDraft) => MissionDefaultsDraft
  ) => {
    if (!current) return;
    setDraft(edit(current));
    setSaveError(undefined);
    setConfirmDiscard(false);
  };

  const save = async (
    edit: (base: UserMissionDefaultSettings) => UserMissionDefaultSettings,
    onSaved?: () => void
  ) => {
    if (savingRef.current) return;
    savingRef.current = true;
    const shown = storedDraft;
    setSaving(true);
    setSaveError(undefined);
    setConfirmDiscard(false);
    try {
      const saved = await updateMissionDefaults(edit);
      if (!mountedRef.current) return;
      setStored(saved);
      // A draft kept across this save must compare against what it saved.
      if (shown) {
        setDraft(
          (pending) =>
            pending &&
            rebaseMissionDefaultsDraft(
              pending,
              shown,
              getMissionDefaultsDraft(saved)
            )
        );
      }
      onSaved?.();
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
    if (missingDescription) {
      setSaveError(t('common:missionDefaults.everyMachineNeedsDescription'));
      return;
    }
    void save(
      (base) => applyMissionDefaultsDraft(base, draft, storedDraft),
      () => setDraft(undefined)
    );
  };

  const openDescription = (key: string, description: string) => {
    setEditingKey(key);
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
          if (matchKeyboardChord(event, 'enter')) {
            switch (selectedRow) {
              case MissionDefaultsRow.RemoteDelegation: {
                const next = !delegationOn;
                void save((base) => ({
                  ...base,
                  remoteDelegationEnabled: next,
                }));
                break;
              }
              case MissionDefaultsRow.DefaultEnvironment:
                // Past the None row when the default is not listed, so one
                // Enter does not clear it.
                setPickIndex(
                  Math.max(
                    defaultChoices.findIndex(
                      (option) =>
                        option?.target.kind ===
                          MissionMachineTargetKind.Template &&
                        option.target.templateId === defaultTemplate?.templateId
                    ),
                    defaultTemplate ? 1 : 0
                  )
                );
                setSaveError(undefined);
                setView(MissionDefaultsView.DefaultEnvironment);
                break;
              case MissionDefaultsRow.Machines:
                setMachineIndex(0);
                setSaveError(undefined);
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
        case MissionDefaultsView.DefaultEnvironment: {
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
              editDraft(({ defaultTemplate: _cleared, ...base }) => base);
              setView(MissionDefaultsView.Main);
            } else if (
              option.target.kind === MissionMachineTargetKind.Template &&
              canPick(option)
            ) {
              const { templateId } = option.target;
              setPickedTemplateId(templateId);
              setInputValue(
                defaultTemplate?.templateId === templateId
                  ? defaultTemplate.description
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
            setView(MissionDefaultsView.DefaultEnvironment);
            return true;
          }
          // The description field owns every other key, Enter included.
          return false;
        }
        case MissionDefaultsView.Machines: {
          const rowCount = current.machines.length + 1;
          const machine = current.machines[machineCursor];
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
          if (matchKeyboardChord(event, 'ctrl-x')) {
            if (machine) {
              editDraft((base) => ({
                ...base,
                machines: base.machines.filter(
                  (_listed, index) => index !== machineCursor
                ),
              }));
            }
            return true;
          }
          if (matchKeyboardChord(event, 'enter')) {
            if (machine) {
              openDescription(
                missionMachineTargetKey(machine.target),
                machine.description
              );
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
              editDraft((base) => ({
                ...base,
                machines: [...base.machines, { target, description: '' }],
              }));
              setMachineIndex(current.machines.length);
              openDescription(missionMachineTargetKey(target), '');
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

  const status = saving
    ? { text: t('common:missionDefaults.saving'), color: COLORS.text.muted }
    : saveError
      ? { text: saveError, color: COLORS.error }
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
                .map(cleanPastedText)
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
              defaultReachable
                ? MissionDefaultsRow.DefaultEnvironment
                : undefined,
              t('common:missionDefaults.defaultEnvironment'),
              defaultTemplate
                ? templateName(defaultTemplate.templateId)
                : t('common:missionDefaults.defaultEnvironmentNone'),
              !delegationOn
            )}
            {row(
              machinesReachable ? MissionDefaultsRow.Machines : undefined,
              t('common:missionDefaults.additionalMachines'),
              t('common:missionDefaults.machineCount', {
                count: current.machines.length,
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
      case MissionDefaultsView.DefaultEnvironment: {
        const { windowStart, visibleItems } = getWindowedListSlice({
          items: defaultChoices,
          selectedIndex: pickCursor,
          visibleCount: listRows,
        });

        return (
          <Box flexDirection="column">
            <Text color={COLORS.text.muted} wrap="wrap">
              {t('common:missionDefaults.defaultEnvironmentIntro')}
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
                    {t('common:missionDefaults.defaultEnvironmentNone')}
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
                  {key === defaultEnvironmentKey ? (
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
          templateName(pickedTemplateId),
          t('common:missionDefaults.environmentDescriptionPlaceholder'),
          (description) => {
            if (pickedTemplateId) {
              editDraft((base) => ({
                ...base,
                defaultTemplate: { templateId: pickedTemplateId, description },
              }));
            }
            setView(MissionDefaultsView.Main);
          }
        );
      case MissionDefaultsView.Machines: {
        const rows = [...current.machines, undefined];
        const { windowStart, visibleItems } = getWindowedListSlice({
          items: rows,
          selectedIndex: machineCursor,
          visibleCount: listRows,
        });
        return (
          <Box flexDirection="column">
            <Text color={COLORS.text.muted} wrap="wrap">
              {t('common:missionDefaults.machinesIntro')}
            </Text>
            {visibleItems.map((machine, offset) => {
              const index = windowStart + offset;
              const selected = index === machineCursor;
              if (!machine) {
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
              const key = missionMachineTargetKey(machine.target);
              const description = safeDroidText(machine.description);
              return (
                <Text
                  key={key}
                  wrap="truncate-end"
                  color={selected ? COLORS.primary : COLORS.text.primary}
                >
                  {selected ? '› ' : '  '}
                  {machineName(key)}
                  {'  '}
                  <Text
                    color={description ? COLORS.text.muted : COLORS.warning}
                  >
                    {description ||
                      t('common:missionDefaults.needsDescription')}
                  </Text>
                </Text>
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
      case MissionDefaultsView.Description:
        return renderDescriptionInput(
          machineName(editingKey ?? ''),
          t('common:missionDefaults.descriptionPlaceholder'),
          (description) => {
            editDraft((base) => ({
              ...base,
              machines: base.machines.map((listed) =>
                missionMachineTargetKey(listed.target) === editingKey
                  ? { ...listed, description }
                  : listed
              ),
            }));
            setView(MissionDefaultsView.Machines);
          }
        );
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
    view === MissionDefaultsView.DefaultEnvironment
      ? t('common:missionDefaults.chooseDefaultEnvironment')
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
        ? t('common:missionDefaults.helpMain')
        : view === MissionDefaultsView.Machines
          ? t('common:missionDefaults.helpMachines')
          : view === MissionDefaultsView.AddMachine
            ? t('common:missionDefaults.helpAdd')
            : view === MissionDefaultsView.DefaultEnvironment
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
