import { Box, Text } from 'ink';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { OutputStyle, type TuiDisplay } from '@factory/common/cli';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  CURRENT_COMPACTION_MODEL,
  SubagentAutonomyLevel,
} from '@factory/common/settings';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  AnthropicConversationCacheMode,
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { isRouterModel } from '@factory/utils/llm';

import { isMissionDefaultsSupported } from '@/api/missionDefaults';
import { fetchActiveOrganizationOptions } from '@/components/ActiveOrganizationSelector';
import { COLORS } from '@/components/chat/themedColors';
import {
  STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT,
  STANDARD_MENU_VISIBLE_ROW_COUNT,
} from '@/components/common/constants';
import { FilterableMenuContainer } from '@/components/common/FilterableMenuContainer';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { getMenuContentWidth } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { CompactionLimitSelector } from '@/components/CompactionLimitSelector';
import { safeDroidText } from '@/components/droids-view/utils';
import { SettingsRowId, SettingsTab } from '@/components/enums';
import { ModelSelector } from '@/components/ModelSelector';
import { OutputStyleSelector } from '@/components/OutputStyleSelector';
import { ReasoningEffortSelector } from '@/components/ReasoningEffortSelector';
import {
  MISSION_ROLE_ROWS,
  SPEC_SAME_AS_MAIN_OPTION_ID,
  SUBAGENT_INHERIT_OPTION_ID,
  SUBAGENT_ORG_DEFAULT_OPTION_ID,
  SUBAGENT_TIER_ROWS,
} from '@/components/remote-settings/constants';
import { RemoteSettingUnavailableReason } from '@/components/remote-settings/enums';
import type {
  RemoteSettingRow,
  RemoteSettingsChange,
  RemoteSettingsTarget,
} from '@/components/remote-settings/types';
import { useRemoteSettings } from '@/components/remote-settings/useRemoteSettings';
import {
  buildRemoteSettingsRows,
  getCompactionPerModelRowKey,
  getRemoteDefaultModelId,
  getNextDroidCoreModel,
  getNextImageGenerationModel,
  getMissionModelParams,
  getRemoteAutonomyLevels,
  getRemoteCompactionLimit,
  getRemoteDefaultEffort,
  getRemoteEffortFor,
  getRemoteDefaultSpecSaveDir,
  getRemoteDisabledEfforts,
  getRemoteMissionDefaults,
  getRemoteModelName,
  getRemoteOutputStyleOptions,
  getRemoteSettingsExtraRows,
  getRemoteSubagentModel,
  getRemoteSupportedEfforts,
  getSubagentModelParams,
  getSubagentOptionParams,
  getThisComputerValues,
  nextInCycle,
} from '@/components/remote-settings/utils';
import { nextAnthropicConversationCacheMode } from '@/components/SettingsList';
import { getSpecModeReasoningEfforts } from '@/components/SpecModeModelConfigurator';
import { SpecSaveDirSelector } from '@/components/SpecSaveDirSelector';
import type { SettingsListInitialRow } from '@/components/types';
import { KeypressLayer } from '@/contexts/enums';
import { useFeatureFlagValue } from '@/feature-flags/hooks';
import { areMissionsHidden } from '@/feature-flags/service';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import {
  SETTINGS_LIST_CHROME_ROWS,
  SETTINGS_MENU_LIST_SAFETY_ROWS,
  SETTINGS_MENU_OUTER_CHROME_ROWS,
  SETTINGS_SECTION_HEADER_ROW_IDS,
} from '@/panes/constants';
import { isMissionsV2TuiEnabled } from '@/services/mission/missionV2Access';
import { getSettingsService } from '@/services/SettingsService';
import {
  displayWidth as getDisplayWidth,
  padEndByDisplayWidth,
} from '@/utils/displayWidth';
import { cleanPastedText } from '@/utils/pasteHandler';

import type { DaemonUpdateSessionDefaultsRequestParams } from '@factory/droid-sdk-core/protocol/daemon';

type SubagentAutonomyValue = NonNullable<
  DaemonUpdateSessionDefaultsRequestParams['subagentAutonomyLevel']
>;

type MissionRoleRow = (typeof MISSION_ROLE_ROWS)[number];
type SubagentTierRow = (typeof SUBAGENT_TIER_ROWS)[number];

type Picker =
  | { kind: 'model' }
  | { kind: 'reasoning'; model: string; fromModelPicker: boolean }
  | { kind: 'spec-model' }
  | { kind: 'spec-reasoning'; model: string }
  | { kind: 'mission-model'; entry: MissionRoleRow }
  | { kind: 'mission-reasoning'; entry: MissionRoleRow; model: string }
  | { kind: 'subagent-model'; entry: SubagentTierRow }
  | { kind: 'subagent-reasoning'; entry: SubagentTierRow; model: string }
  | { kind: 'compaction-limit' }
  | { kind: 'compaction-per-model-pick' }
  | { kind: 'compaction-per-model-limit'; modelId: string; isNew: boolean }
  | { kind: 'compaction-model' }
  | { kind: 'spec-save-dir' }
  | { kind: 'output-style' };

const MIN_SETTINGS_MENU_ROWS = 3;

interface RemoteSettingsListProps {
  target: RemoteSettingsTarget;
  onClose: () => void;
  onManageCustomModels?: () => void;
  /** Opens this computer's `/settings` at the same row. */
  onOpenLocalSettings: (row: SettingsListInitialRow) => void;
  /** The display this terminal is in, where its /settings shows one. */
  tuiDisplay?: TuiDisplay;
  paneHeight?: number;
  onRowCountChange?: (count: number | undefined) => void;
}

/**
 * `/settings` for a droid on another machine: the same tabs and rows as a
 * local session, read from and written to that machine's daemon. Rows its
 * daemon cannot change stay visible but disabled, saying where to change them.
 */
export function RemoteSettingsList({
  target,
  onClose,
  onManageCustomModels,
  onOpenLocalSettings,
  tuiDisplay,
  paneHeight,
  onRowCountChange,
}: RemoteSettingsListProps) {
  const { t } = useTranslation();
  const { width: terminalWidth } = useTerminalDimensions();
  const oneHourCaching = useFeatureFlagValue(
    FactoryFeatureFlags.OneHourAnthropicCaching
  );
  const outputStyle = useFeatureFlagValue(
    FactoryFeatureFlags.OutputStyleSetting
  );
  const routedModelVisibilityFlag = useFeatureFlagValue(
    FactoryFeatureFlags.FactoryRouterPickVisibility
  );
  const missionsV2Enabled = isMissionsV2TuiEnabled();
  const missionV2Defaults = missionsV2Enabled && isMissionDefaultsSupported();
  // This computer's /settings hides the row when its org neither hands the
  // choice to users nor turns it on.
  const localRoutedModelVisibility =
    getSettingsService().getRoutedModelVisibility();
  const routedModelVisibility =
    routedModelVisibilityFlag &&
    (localRoutedModelVisibility.usersChoose ||
      localRoutedModelVisibility.enabled);
  const { defaults, loadError, pendingKey, notice, update } =
    useRemoteSettings(target);
  const [selectedTab, setSelectedTab] = useState(SettingsTab.Session);
  const [searchQuery, setSearchQuery] = useState('');
  const [picker, setPicker] = useState<Picker | null>(null);
  // "Keep using this legacy model" is recorded on the machine along with the
  // change that picks it, so it waits here until that change is sent.
  const legacyAcknowledgementRef = useRef<string | undefined>(undefined);
  const [activeOrganization, setActiveOrganization] = useState<string>();

  useMountEffect(() => {
    let cancelled = false;
    void fetchActiveOrganizationOptions()
      .then((result) => {
        if (!cancelled && result.activeOrganizationName) {
          setActiveOrganization(result.activeOrganizationName);
        }
      })
      // The row keeps its placeholder, as this computer's /settings hides it.
      .catch((error: unknown) => {
        logWarn('[RemoteSettings] Could not load the active organization', {
          cause: error,
        });
      });
    return () => {
      cancelled = true;
    };
  });

  const machine = useMemo(
    () => safeDroidText(target.machine),
    [target.machine]
  );
  const pickerTitle = (title: string) =>
    t('common:settings.remote.pickerTitle', { title, machine });

  const missionsHidden = areMissionsHidden();
  const missionsTabHidden = !missionsV2Enabled && missionsHidden;
  const tabs = useMemo(
    () => [
      {
        id: SettingsTab.Session,
        label: t('common:settings.headerSessionDefaults'),
      },
      ...(missionsTabHidden
        ? []
        : [
            {
              id: SettingsTab.Missions,
              label: t(
                missionsV2Enabled
                  ? 'common:settings.headerWorkstreams'
                  : 'common:settings.headerMissions'
              ),
            },
          ]),
      {
        id: SettingsTab.Preferences,
        label: t('common:settings.headerPreferences'),
      },
      {
        id: SettingsTab.Sounds,
        label: t('common:settings.headerSounds'),
      },
      {
        id: SettingsTab.Subagents,
        label: t('common:settings.tabSubagents'),
      },
    ],
    [missionsTabHidden, missionsV2Enabled, t]
  );

  const canManageCustomModels = Boolean(onManageCustomModels);
  const thisComputerValues = useMemo(
    () => getThisComputerValues(activeOrganization, tuiDisplay),
    [activeOrganization, tuiDisplay]
  );
  const allRows = useMemo(
    () =>
      defaults
        ? buildRemoteSettingsRows({
            defaults,
            thisComputerValues,
            pendingKey,
            canManageCustomModels,
            flags: {
              oneHourCaching,
              outputStyle,
              routedModelVisibility,
              missionV2Defaults,
              tuiFullscreen: tuiDisplay !== undefined,
            },
          }).filter(
            // Hide legacy rows from the tab and search, not Workstream defaults.
            (row) =>
              !missionsHidden ||
              row.tab !== SettingsTab.Missions ||
              row.id === SettingsRowId.MissionV2Defaults
          )
        : [],
    [
      missionsHidden,
      defaults,
      thisComputerValues,
      pendingKey,
      canManageCustomModels,
      oneHourCaching,
      outputStyle,
      routedModelVisibility,
      missionV2Defaults,
      tuiDisplay,
    ]
  );

  const rows = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (query) {
      return allRows.filter(
        (row) =>
          row.label.toLowerCase().includes(query) ||
          row.value.toLowerCase().includes(query)
      );
    }
    return allRows.filter((row) => row.tab === selectedTab);
  }, [allRows, searchQuery, selectedTab]);

  const currentTabRowCount = useMemo(
    () => allRows.filter((row) => row.tab === selectedTab).length,
    [allRows, selectedTab]
  );

  const statusLines: Array<{ text: string; color: string }> = [];
  if (!defaults) {
    statusLines.push(
      loadError
        ? { text: loadError, color: COLORS.error }
        : {
            text: t('common:settings.remote.loading', { machine }),
            color: COLORS.text.muted,
          }
    );
  }
  if (notice) {
    statusLines.push({ text: notice, color: COLORS.error });
  }
  const description = t(
    defaults?.cloudConfigSync && defaults.userPreferencesAutoSyncAvailable
      ? 'common:settings.remote.noteSynced'
      : 'common:settings.remote.note',
    { machine }
  );
  const extraRows = getRemoteSettingsExtraRows({
    description,
    hints: [
      t('common:settings.remote.yourTerminalHint', { machine }),
      t('common:settings.remote.editOnMachineHint'),
    ],
    statusLines: statusLines.map((line) => line.text),
    width: getMenuContentWidth(terminalWidth),
  });

  const isMainMenuActive = picker === null;
  useEffect(() => {
    onRowCountChange?.(
      isMainMenuActive ? currentTabRowCount + extraRows : undefined
    );
  }, [isMainMenuActive, currentTabRowCount, extraRows, onRowCountChange]);

  const closePicker = () => {
    legacyAcknowledgementRef.current = undefined;
    setPicker(null);
  };

  const save = (key: string, change: RemoteSettingsChange) => {
    const acknowledged = legacyAcknowledgementRef.current;
    const withAcknowledgement = (
      params: DaemonUpdateSessionDefaultsRequestParams
    ) =>
      acknowledged
        ? { ...params, acknowledgeLegacyModelId: acknowledged }
        : params;
    closePicker();
    void update(
      key,
      typeof change === 'function'
        ? (latest) => withAcknowledgement(change(latest))
        : withAcknowledgement(change)
    );
  };

  const activate = (row: RemoteSettingRow) => {
    if (
      row.unavailable?.reason === RemoteSettingUnavailableReason.ThisComputer
    ) {
      onOpenLocalSettings(row.unavailable.localRow);
      return;
    }
    if (!defaults || pendingKey || row.disabled) return;
    const mission = MISSION_ROLE_ROWS.find((entry) => entry.rowId === row.id);
    if (mission) {
      setPicker({ kind: 'mission-model', entry: mission });
      return;
    }
    const subagent = SUBAGENT_TIER_ROWS.find((entry) => entry.rowId === row.id);
    if (subagent) {
      setPicker({ kind: 'subagent-model', entry: subagent });
      return;
    }
    switch (row.id) {
      case SettingsRowId.CustomModels:
        onManageCustomModels?.();
        return;
      case SettingsRowId.Model:
        setPicker({ kind: 'model' });
        return;
      case SettingsRowId.Reasoning: {
        const model = getRemoteDefaultModelId(defaults);
        if (model) {
          setPicker({ kind: 'reasoning', model, fromModelPicker: false });
        }
        return;
      }
      case SettingsRowId.InteractionMode:
        save(row.key, {
          interactionMode:
            defaults.interactionMode === DroidInteractionMode.Spec
              ? DroidInteractionMode.Auto
              : DroidInteractionMode.Spec,
        });
        return;
      case SettingsRowId.AutonomyLevel:
        save(row.key, {
          interactionMode:
            defaults.interactionMode ?? DroidInteractionMode.Auto,
          autonomyLevel: nextInCycle(
            getRemoteAutonomyLevels(defaults),
            defaults.autonomyLevel ?? AutonomyLevel.Off
          ),
        });
        return;
      case SettingsRowId.SpecModeModel:
        setPicker({ kind: 'spec-model' });
        return;
      case SettingsRowId.ImageGenerationModel:
        save(row.key, {
          imageGenerationModel: getNextImageGenerationModel(defaults),
        });
        return;
      case SettingsRowId.DroidCoreModel:
        save(row.key, { droidCoreModel: getNextDroidCoreModel(defaults) });
        return;
      case SettingsRowId.MissionSkipScrutiny:
        save(row.key, {
          missionModelSettings: {
            skipScrutiny: !defaults.missionSettings?.skipScrutiny,
          },
        });
        return;
      case SettingsRowId.MissionSkipUserTesting:
        save(row.key, {
          missionModelSettings: {
            skipUserTesting: !defaults.missionSettings?.skipUserTesting,
          },
        });
        return;
      case SettingsRowId.CompactionLimit:
        setPicker({ kind: 'compaction-limit' });
        return;
      case SettingsRowId.CompactionPerModel:
        if (row.modelId) {
          setPicker({
            kind: 'compaction-per-model-limit',
            modelId: row.modelId,
            isNew: false,
          });
        }
        return;
      case SettingsRowId.CompactionPerModelAdd:
        setPicker({ kind: 'compaction-per-model-pick' });
        return;
      case SettingsRowId.CompactionModel:
        setPicker({ kind: 'compaction-model' });
        return;
      case SettingsRowId.AnthropicConversationCacheMode:
        save(row.key, {
          anthropicConversationCacheMode: nextAnthropicConversationCacheMode(
            defaults.anthropicConversationCacheMode ??
              AnthropicConversationCacheMode.FiveMinutes
          ),
        });
        return;
      case SettingsRowId.CloudSessionSync:
        save(row.key, {
          cloudSessionSync: !(defaults.cloudSessionSync ?? true),
        });
        return;
      case SettingsRowId.SpecSaveDir:
        setPicker({ kind: 'spec-save-dir' });
        return;
      case SettingsRowId.OutputStyle:
        setPicker({ kind: 'output-style' });
        return;
      case SettingsRowId.IncludeCoauthoredByDroid:
        save(row.key, {
          includeCoAuthoredByDroid: !defaults.includeCoAuthoredByDroid,
        });
        return;
      case SettingsRowId.EnableDroidShield:
        save(row.key, { enableDroidShield: !defaults.enableDroidShield });
        return;
      case SettingsRowId.HooksEnabled:
        save(row.key, { hooksDisabled: !defaults.hooksDisabled });
        return;
      case SettingsRowId.SubagentAutonomy: {
        const cycle: SubagentAutonomyValue[] = [
          SubagentAutonomyLevel.Inherit,
          ...getRemoteAutonomyLevels(defaults),
        ];
        save(row.key, {
          subagentAutonomyLevel: nextInCycle(
            cycle,
            defaults.subagentAutonomyLevel ?? SubagentAutonomyLevel.Inherit
          ),
        });
        break;
      }
      default:
        break;
    }
  };

  const { selectedIndex } = useMenuListSelection({
    rows,
    // The cursor stops on unavailable rows so the hint can explain them.
    isSelectable: (row) => !row.disabled || row.unavailable !== undefined,
    rowKey: (row) => row.key,
    epoch: selectedTab,
    anchorKey: rows[0]?.key ?? null,
    onSelect: activate,
    onCancel: onClose,
    isActive: isMainMenuActive,
    enableCharKeys: false,
  });

  useKeypressHandler(
    (event) => {
      if (isKey(event, NamedKey.Tab) && !searchQuery.trim()) {
        setSelectedTab(
          nextInCycle(
            tabs.map((tab) => tab.id),
            selectedTab
          )
        );
        return true;
      }
      return false;
    },
    { isActive: isMainMenuActive, layer: KeypressLayer.Navigation }
  );

  const maxLabelWidth = useMemo(
    () => Math.max(0, ...rows.map((row) => getDisplayWidth(row.label))),
    [rows]
  );

  if (picker && defaults) {
    const efforts = (model: string) =>
      getRemoteSupportedEfforts(defaults, model);
    const specEfforts = (model: string) =>
      getSpecModeReasoningEfforts({
        mainModel: getRemoteDefaultModelId(defaults) ?? '',
        mainReasoningEffort: defaults.reasoningEffort,
        specModel: model,
        supportedEfforts: efforts(model),
      });
    const disabledEfforts = (model: string) =>
      getRemoteDisabledEfforts(defaults, model);
    const effortFor = (model: string, current?: ReasoningEffort) =>
      getRemoteEffortFor(defaults, model, current);
    const modelSelectorProps = {
      paneHeight,
      hideTabs: true,
      sessionModels: defaults.availableModels,
      legacyModels: {
        overrides: defaults.legacyModelOverrides ?? [],
        acknowledge: (modelId: string) => {
          legacyAcknowledgementRef.current = modelId;
        },
      },
      canEditModelList: false,
      onCancel: closePicker,
    };

    switch (picker.kind) {
      case 'model':
        return (
          <ModelSelector
            {...modelSelectorProps}
            currentModel={getRemoteDefaultModelId(defaults) ?? ''}
            currentReasoningEffort={defaults.reasoningEffort}
            title={pickerTitle(t('common:settings.defaultModel'))}
            onSelect={(model: string) => {
              if (efforts(model).length > 1) {
                setPicker({ kind: 'reasoning', model, fromModelPicker: true });
                return;
              }
              save(SettingsRowId.Model, {
                modelId: model,
                reasoningEffort: getRemoteDefaultEffort(defaults, model),
              });
            }}
          />
        );
      case 'reasoning':
        return (
          <ReasoningEffortSelector
            title={pickerTitle(t('common:settings.defaultReasoningLevel'))}
            currentEffort={effortFor(picker.model, defaults.reasoningEffort)}
            supportedEfforts={efforts(picker.model)}
            disabledEfforts={disabledEfforts(picker.model)}
            onSelect={(effort: ReasoningEffort) =>
              picker.fromModelPicker
                ? save(SettingsRowId.Model, {
                    modelId: picker.model,
                    reasoningEffort: effort,
                  })
                : save(SettingsRowId.Reasoning, {
                    reasoningEffort: effort,
                  })
            }
            onCancel={() =>
              picker.fromModelPicker
                ? setPicker({ kind: 'model' })
                : closePicker()
            }
          />
        );
      case 'spec-model':
        return (
          <ModelSelector
            {...modelSelectorProps}
            currentModel={
              defaults.specModeModelId ?? SPEC_SAME_AS_MAIN_OPTION_ID
            }
            currentReasoningEffort={defaults.specModeReasoningEffort}
            title={pickerTitle(t('common:settings.defaultSpecModeModel'))}
            additionalOptions={[
              {
                id: SPEC_SAME_AS_MAIN_OPTION_ID,
                label: t('common:settings.sameAsMain'),
              },
            ]}
            onOptionSelect={(optionId: string) => {
              if (optionId !== SPEC_SAME_AS_MAIN_OPTION_ID) return;
              save(SettingsRowId.SpecModeModel, {
                specModeModelId: null,
                specModeReasoningEffort: null,
              });
            }}
            onSelect={(model: string) => {
              const choices = specEfforts(model);
              if (choices.length > 1) {
                setPicker({ kind: 'spec-reasoning', model });
                return;
              }
              save(SettingsRowId.SpecModeModel, {
                specModeModelId: model,
                specModeReasoningEffort:
                  choices[0] ?? getRemoteDefaultEffort(defaults, model),
              });
            }}
          />
        );
      case 'spec-reasoning':
        return (
          <ReasoningEffortSelector
            title={pickerTitle(t('common:settings.defaultSpecModeModel'))}
            currentEffort={effortFor(
              picker.model,
              defaults.specModeReasoningEffort
            )}
            supportedEfforts={specEfforts(picker.model)}
            disabledEfforts={disabledEfforts(picker.model)}
            onSelect={(effort: ReasoningEffort) =>
              save(SettingsRowId.SpecModeModel, {
                specModeModelId: picker.model,
                specModeReasoningEffort: effort,
              })
            }
            onCancel={() => setPicker({ kind: 'spec-model' })}
          />
        );
      case 'mission-model':
      case 'mission-reasoning': {
        const { entry } = picker;
        const current = getRemoteMissionDefaults(defaults)[entry.role];
        const title = t(entry.labelKey);
        const apply = (model: string, effort: ReasoningEffort) =>
          save(entry.rowId, getMissionModelParams(entry.role, model, effort));
        if (picker.kind === 'mission-reasoning') {
          return (
            <ReasoningEffortSelector
              title={pickerTitle(title)}
              currentEffort={effortFor(picker.model, current.effort)}
              supportedEfforts={efforts(picker.model)}
              disabledEfforts={disabledEfforts(picker.model)}
              onSelect={(effort: ReasoningEffort) =>
                apply(picker.model, effort)
              }
              onCancel={() => setPicker({ kind: 'mission-model', entry })}
            />
          );
        }
        return (
          <ModelSelector
            {...modelSelectorProps}
            currentModel={current.model ?? ''}
            currentReasoningEffort={current.effort}
            title={pickerTitle(title)}
            missionMode
            initialTab={entry.role}
            onSelect={(model: string) => {
              if (efforts(model).length > 1) {
                setPicker({ kind: 'mission-reasoning', entry, model });
                return;
              }
              apply(model, efforts(model)[0] ?? ReasoningEffort.None);
            }}
          />
        );
      }
      case 'subagent-model':
      case 'subagent-reasoning': {
        const { entry } = picker;
        const { tier, rowId } = entry;
        const current = getRemoteSubagentModel(defaults, tier);
        const fallback = defaults.subagentModelFallbacks?.[`${tier}Model`];
        const orgModelName =
          fallback?.source === SettingsLevel.Org ? fallback.name : undefined;
        const title = t(`common:settings.${tier}TaskModel`);
        const apply = (model: string, effort?: ReasoningEffort) =>
          save(rowId, getSubagentModelParams(tier, model, effort));
        if (picker.kind === 'subagent-reasoning') {
          return (
            <ReasoningEffortSelector
              title={pickerTitle(
                t(`common:settings.${tier}TaskReasoningLevel`)
              )}
              currentEffort={effortFor(picker.model, current.effort)}
              supportedEfforts={efforts(picker.model)}
              disabledEfforts={disabledEfforts(picker.model)}
              onSelect={(effort: ReasoningEffort) =>
                apply(picker.model, effort)
              }
              onCancel={() => setPicker({ kind: 'subagent-model', entry })}
            />
          );
        }
        const reasoningManaged = Boolean(
          defaults.management?.subagent?.[`${tier}ReasoningEffort`]?.disabled
        );
        return (
          <ModelSelector
            {...modelSelectorProps}
            currentModel={
              orgModelName !== undefined &&
              defaults.management?.subagent?.[`${tier}Model`]?.source ===
                SettingsLevel.Org
                ? SUBAGENT_ORG_DEFAULT_OPTION_ID
                : (current.model ?? SUBAGENT_INHERIT_OPTION_ID)
            }
            currentReasoningEffort={current.effort}
            title={pickerTitle(title)}
            additionalOptions={[
              {
                id: SUBAGENT_INHERIT_OPTION_ID,
                label: t('common:settings.subagentTaskInheritOption'),
              },
              ...(orgModelName === undefined
                ? []
                : [
                    {
                      id: SUBAGENT_ORG_DEFAULT_OPTION_ID,
                      label: t('common:settings.subagentTaskOrgDefaultOption', {
                        name: orgModelName,
                      }),
                    },
                  ]),
            ]}
            onOptionSelect={(optionId: string) => {
              const params = getSubagentOptionParams(tier, optionId);
              if (params) save(rowId, params);
            }}
            onSelect={(model: string) => {
              if (efforts(model).length > 1 && !reasoningManaged) {
                setPicker({ kind: 'subagent-reasoning', entry, model });
                return;
              }
              apply(model);
            }}
          />
        );
      }
      case 'compaction-limit':
        return (
          <CompactionLimitSelector
            title={pickerTitle(t('common:settings.compactionTokenLimit'))}
            currentLimit={getRemoteCompactionLimit(defaults)}
            onSelect={(limit: number) =>
              save(SettingsRowId.CompactionLimit, {
                compactionTokenLimit: limit,
              })
            }
            onCancel={closePicker}
          />
        );
      case 'compaction-per-model-pick':
        return (
          <ModelSelector
            {...modelSelectorProps}
            currentModel={getRemoteDefaultModelId(defaults) ?? ''}
            title={pickerTitle(t('common:settings.compactionPerModelAdd'))}
            onSelect={(model: string) =>
              isRouterModel(model)
                ? closePicker()
                : setPicker({
                    kind: 'compaction-per-model-limit',
                    modelId: model,
                    isNew: true,
                  })
            }
          />
        );
      case 'compaction-per-model-limit': {
        const perModel = defaults.compactionTokenLimitPerModel ?? {};
        return (
          <CompactionLimitSelector
            title={pickerTitle(
              t('common:compactionLimitSelector.perModelTitle', {
                model: getRemoteModelName(defaults, picker.modelId),
              })
            )}
            currentLimit={
              perModel[picker.modelId] ?? getRemoteCompactionLimit(defaults)
            }
            onSelect={(limit: number) =>
              save(
                picker.isNew
                  ? SettingsRowId.CompactionPerModelAdd
                  : getCompactionPerModelRowKey(picker.modelId),
                (latest) => ({
                  compactionTokenLimitPerModel: {
                    ...latest.compactionTokenLimitPerModel,
                    [picker.modelId]: limit,
                  },
                })
              )
            }
            onCancel={() =>
              picker.isNew
                ? setPicker({ kind: 'compaction-per-model-pick' })
                : closePicker()
            }
          />
        );
      }
      case 'compaction-model': {
        const select = (model: string) =>
          save(SettingsRowId.CompactionModel, { compactionModel: model });
        return (
          <ModelSelector
            {...modelSelectorProps}
            currentModel={defaults.compactionModel ?? CURRENT_COMPACTION_MODEL}
            title={pickerTitle(t('common:settings.compactionModel'))}
            additionalOptions={[
              {
                id: CURRENT_COMPACTION_MODEL,
                label: t('common:settings.compactionModelCurrent'),
              },
            ]}
            onOptionSelect={select}
            onSelect={select}
          />
        );
      }
      case 'spec-save-dir':
        return (
          <SpecSaveDirSelector
            title={pickerTitle(t('common:settings.specSaveDirectory'))}
            projectFactoryDetected={Boolean(
              defaults.specSavePresets?.projectFactoryDir
            )}
            gitRootDir={null}
            initialValue={defaults.specSaveDir || undefined}
            defaultDir={safeDroidText(getRemoteDefaultSpecSaveDir(defaults))}
            createCustomDirectory={false}
            onCancel={closePicker}
            onSave={(value) =>
              save(SettingsRowId.SpecSaveDir, { specSaveDir: value ?? null })
            }
          />
        );
      case 'output-style':
        return (
          <OutputStyleSelector
            title={pickerTitle(t('common:settings.outputStyle'))}
            currentId={defaults.outputStyle ?? OutputStyle.Default}
            options={getRemoteOutputStyleOptions(defaults)}
            onSelect={(id) =>
              save(SettingsRowId.OutputStyle, { outputStyle: id })
            }
            onCancel={closePicker}
          />
        );
      default: {
        const unreachable: never = picker;
        return unreachable;
      }
    }
  }

  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows: SETTINGS_LIST_CHROME_ROWS + extraRows,
    fallbackRows: STANDARD_MENU_VISIBLE_ROW_COUNT,
    minRows: MIN_SETTINGS_MENU_ROWS,
  });
  const contentMinHeight =
    paneHeight !== undefined
      ? Math.max(
          MIN_SETTINGS_MENU_ROWS,
          paneHeight -
            SETTINGS_MENU_OUTER_CHROME_ROWS -
            SETTINGS_MENU_LIST_SAFETY_ROWS
        )
      : STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT;
  const { visibleItems, padCount } = getWindowedListSlice({
    items: rows,
    selectedIndex,
    visibleCount,
    anchorRow: Math.min(3, Math.max(0, visibleCount - 1)),
  });

  const badgesFor = (row: RemoteSettingRow): string[] => {
    const badges: string[] = [];
    if (
      row.unavailable?.reason === RemoteSettingUnavailableReason.ThisComputer
    ) {
      badges.push(t('common:settings.remote.yourTerminal'));
    } else if (
      row.unavailable?.reason === RemoteSettingUnavailableReason.DroidMachine
    ) {
      badges.push(t('common:settings.remote.editOnMachine', { machine }));
    }
    if (row.managedBy === SettingsLevel.Org) {
      badges.push(t('common:settings.managedByOrg'));
    } else if (row.managedBy === SettingsLevel.Runtime) {
      badges.push(t('common:settings.overriddenByRuntime'));
    } else if (row.managedBy === SettingsLevel.Folder) {
      badges.push(t('common:settings.overriddenByFolder'));
    } else if (row.managedBy === SettingsLevel.Project) {
      badges.push(t('common:settings.overriddenByProject'));
    } else if (row.orgDefault) {
      badges.push(t('common:settings.defaultFromOrg'));
    }
    return badges;
  };

  const selectedReason = rows[selectedIndex]?.unavailable?.reason;
  let hint = '';
  if (selectedReason === RemoteSettingUnavailableReason.ThisComputer) {
    hint = t('common:settings.remote.yourTerminalHint', { machine });
  } else if (selectedReason === RemoteSettingUnavailableReason.DroidMachine) {
    hint = t('common:settings.remote.editOnMachineHint');
  }

  return (
    <FilterableMenuContainer
      title={t('common:settings.remote.title', { machine })}
      description={description}
      width={terminalWidth}
      tabs={tabs}
      activeTab={selectedTab}
      hideHeaderWhenSearching
      searchValue={searchQuery}
      onSearchChange={(value) => setSearchQuery(cleanPastedText(value))}
      searchPlaceholder="Filter settings..."
      helpText="↑↓ navigate · Enter select · Tab switch tab · Esc cancel"
      minContentHeight={contentMinHeight}
    >
      {visibleItems.map((row) => {
        const isSelected = rows.indexOf(row) === selectedIndex;
        const badges = badgesFor(row);
        return (
          <Box
            key={row.key}
            marginTop={SETTINGS_SECTION_HEADER_ROW_IDS.has(row.id) ? 1 : 0}
          >
            <Box width={2}>
              <Text> </Text>
            </Box>
            <Text
              bold={isSelected}
              color={isSelected ? COLORS.text.primary : COLORS.text.muted}
            >
              {padEndByDisplayWidth(row.label, maxLabelWidth)}
            </Text>
            <Text
              bold={isSelected}
              color={
                isSelected
                  ? COLORS.text.primary
                  : row.disabled
                    ? COLORS.text.muted
                    : COLORS.text.secondary
              }
            >
              {'      '}
              {row.value}
            </Text>
            {badges.length > 0 && (
              <Text color={COLORS.text.muted}> {badges.join(' ')}</Text>
            )}
          </Box>
        );
      })}
      {padCount > 0 &&
        Array.from({ length: padCount }, (_, i) => (
          <Text key={`pad-${i}`}> </Text>
        ))}
      <Text color={COLORS.text.muted}>{hint || ' '}</Text>
      {statusLines.map((line) => (
        <Text key={line.text} color={line.color}>
          {line.text}
        </Text>
      ))}
    </FilterableMenuContainer>
  );
}
