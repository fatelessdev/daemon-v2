import { Box, Text } from 'ink';

import { MissionV2SessionKind } from '@factory/common/session';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { resolveMissionOrchestratorCompactionTokenLimit } from '@factory/utils/mission';
import {
  getMissionV2SessionTagMetadata,
  setMissionV2AgentModelSettings,
} from '@factory/utils/session';

import { getMissionDefaultsAccess } from '@/api/missionDefaults';
import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { safeDroidText } from '@/components/droids-view/utils';
import { MissionDefaultsEditor } from '@/components/mission-defaults/MissionDefaultsEditor';
import { formatTokenCount } from '@/components/mission-defaults/utils';
import {
  MISSION_ROSTER_PANE_CHROME_COLUMNS,
  MISSION_SETTINGS_DEFAULT_OPTION_ID,
} from '@/components/mission-roster/constants';
import { MissionSettingsRow } from '@/components/mission-roster/enums';
import type { MissionSettingsProps } from '@/components/mission-roster/types';
import {
  getMissionAgentMachinesValue,
  getMissionModelName,
  getMissionModelReasoning,
  getMissionSettingsRows,
  getMissionSettingText,
  getMissionSettingsRowBudget,
  insertMissionRosterActionHints,
  nextAgentModelSettings,
  nextOrchestratorModelSettings,
} from '@/components/mission-roster/utils';
import { ModelSelector } from '@/components/ModelSelector';
import { ReasoningEffortSelector } from '@/components/ReasoningEffortSelector';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMissionDefaults } from '@/hooks/useMissionDefaults';
import {
  useDefaultSessionSettings,
  useLoadedSessionSettings,
  useSessionAvailableModels,
} from '@/hooks/useSessionSettings';
import { getI18n } from '@/i18n';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { useAvailableModels } from '@/models/availability';
import { getReasoningEffortDisplayName } from '@/models/config';
import { getRemoteDaemonMachineId } from '@/services/droids-view/droidState';
import { displayWidth, padEndByDisplayWidth } from '@/utils/displayWidth';

import type { MissionV2AgentModelSettings } from '@factory/common/session';

const LABEL_GAP = 2;

/**
 * The mission roster's Settings tab: the orchestrator's model and reasoning,
 * and those of the agents it starts from now on, then what the mission takes
 * from Mission Defaults: where its agents run, fixed at its start, and the
 * orchestrator's compaction budget, which follows them. Enter opens the
 * selected setting's picker, or Mission Defaults; Tab goes back to the
 * roster's first tab, and the roster handles its other keys. Model changes
 * need this client's copy of the orchestrator, which opening it once loads.
 */
export function MissionSettings({
  roster,
  width,
  height,
  header,
  missionDefaults,
  onTab,
  onPaneKey,
}: MissionSettingsProps) {
  const t = getI18n().t;
  const { model, openSettingsPicker, closeSettingsPicker } = roster;
  const picker = roster.settings?.picker;
  const defaultsAccess = getMissionDefaultsAccess();
  const settingsRows = getMissionSettingsRows(defaultsAccess);
  const userDefaults = useMissionDefaults();
  const lead = model.roster.lead.droid;
  const isRemote = getRemoteDaemonMachineId(lead.machineId) !== undefined;
  const loaded = useLoadedSessionSettings(lead.sessionId);
  // Only a remote orchestrator's daemon knows its machine's custom models.
  const sessionModels = useSessionAvailableModels(
    isRemote ? lead.sessionId : null
  );
  const localDefaultModelId = useDefaultSessionSettings().model;
  const builtInModels = useAvailableModels();

  const {
    tags,
    modelId: orchestratorModelId,
    reasoningEffort: orchestratorEffort,
  } = loaded;
  const metadata = getMissionV2SessionTagMetadata(tags);
  const isOrchestrator = metadata?.kind === MissionV2SessionKind.Orchestrator;
  const agentSettings: MissionV2AgentModelSettings = isOrchestrator
    ? {
        agentModel: metadata.agentModel,
        agentReasoningEffort: metadata.agentReasoningEffort,
      }
    : {};
  // Each agent's machine picks for Default; the orchestrator's machine
  // default is the best guess at what that will be, known only for this one.
  const agentDefaultModelId = isRemote
    ? undefined
    : (localDefaultModelId ?? undefined);
  const agentModelId = agentSettings.agentModel ?? agentDefaultModelId;
  const agentModelReasoning =
    agentModelId === undefined
      ? undefined
      : getMissionModelReasoning(agentModelId, sessionModels);
  const modelName = (modelId: string) =>
    safeDroidText(getMissionModelName(modelId, sessionModels));
  const defaultLabel = (name: string | undefined) =>
    name
      ? t('common:missionSettings.defaultOption', { name })
      : t('common:missionSettings.defaultOptionUnknown');
  // The roster's lead lists no machines, so they come from the orchestrator's
  // own tags, or the mission on screen's when that is its orchestrator.
  const orchestratorMetadata = isOrchestrator
    ? metadata
    : model.identity?.kind === MissionV2SessionKind.Orchestrator
      ? model.identity
      : undefined;
  const canSave = orchestratorModelId !== undefined && !roster.settingsSaving;
  const canSaveAgents = canSave && isOrchestrator;

  const saveAgentSettings = (next: MissionV2AgentModelSettings) => {
    const nextTags = setMissionV2AgentModelSettings(tags, next);
    if (nextTags) void roster.saveSettings({ tags: nextTags });
  };
  const closePicker = closeSettingsPicker;

  const label = (row: MissionSettingsRow) => getMissionSettingText(row).label;
  const agentModelDefaultLabel = defaultLabel(
    agentDefaultModelId === undefined
      ? undefined
      : modelName(agentDefaultModelId)
  );
  const agentEffortDefaultLabel = defaultLabel(
    agentModelReasoning &&
      getReasoningEffortDisplayName(agentModelReasoning.defaultReasoningEffort)
  );
  const values: Record<MissionSettingsRow, string> = {
    [MissionSettingsRow.OrchestratorModel]: orchestratorModelId
      ? modelName(orchestratorModelId)
      : '',
    [MissionSettingsRow.OrchestratorReasoning]: orchestratorEffort
      ? getReasoningEffortDisplayName(orchestratorEffort)
      : '',
    [MissionSettingsRow.AgentModel]: agentSettings.agentModel
      ? modelName(agentSettings.agentModel)
      : agentModelDefaultLabel,
    [MissionSettingsRow.AgentReasoning]: agentSettings.agentReasoningEffort
      ? getReasoningEffortDisplayName(agentSettings.agentReasoningEffort)
      : agentEffortDefaultLabel,
    [MissionSettingsRow.MissionDefaults]: '',
  };
  const isEditable = (row: MissionSettingsRow) => {
    switch (row) {
      case MissionSettingsRow.OrchestratorModel:
      case MissionSettingsRow.OrchestratorReasoning:
        return canSave;
      case MissionSettingsRow.AgentModel:
      case MissionSettingsRow.AgentReasoning:
        return canSaveAgents;
      case MissionSettingsRow.MissionDefaults:
        return true;
      default: {
        const unreachable: never = row;
        return unreachable;
      }
    }
  };

  const { selectedIndex } = useMenuListSelection({
    rows: settingsRows,
    rowKey: (row) => row,
    onSelect: (row) => {
      if (!isEditable(row)) return;
      if (row === MissionSettingsRow.MissionDefaults) missionDefaults.onOpen();
      openSettingsPicker(row);
    },
    onAdditionalKey: (event) => {
      if (!isKey(event, NamedKey.Tab)) return false;
      onTab();
      return true;
    },
    isActive: picker === undefined,
  });
  useKeypressHandler(onPaneKey, {
    layer: KeypressLayer.Navigation,
    isActive: picker === undefined,
  });

  if (picker === MissionSettingsRow.MissionDefaults) {
    return (
      <MissionDefaultsEditor
        access={defaultsAccess}
        templateCatalog={missionDefaults.templateCatalog}
        templatesEnabled={missionDefaults.templatesEnabled}
        height={height}
        onClose={() => {
          closePicker();
          userDefaults.reread();
        }}
      />
    );
  }

  if (picker === MissionSettingsRow.OrchestratorModel && orchestratorModelId) {
    return (
      <ModelSelector
        title={label(picker)}
        currentModel={orchestratorModelId}
        currentReasoningEffort={orchestratorEffort}
        sessionModels={sessionModels}
        hideTabs
        paneHeight={height}
        onSelect={(modelId) => {
          closePicker();
          void roster.saveSettings(
            nextOrchestratorModelSettings({
              modelId,
              currentEffort: orchestratorEffort,
              sessionModels,
            })
          );
        }}
        onCancel={closePicker}
      />
    );
  }
  if (
    picker === MissionSettingsRow.OrchestratorReasoning &&
    orchestratorModelId
  ) {
    return (
      <ReasoningEffortSelector
        title={label(picker)}
        currentEffort={orchestratorEffort}
        supportedEfforts={
          getMissionModelReasoning(orchestratorModelId, sessionModels)
            .supportedReasoningEfforts
        }
        onSelect={(reasoningEffort) => {
          closePicker();
          void roster.saveSettings({ reasoningEffort });
        }}
        onCancel={closePicker}
      />
    );
  }
  if (picker === MissionSettingsRow.AgentModel) {
    return (
      <ModelSelector
        title={label(picker)}
        currentModel={
          agentSettings.agentModel ?? MISSION_SETTINGS_DEFAULT_OPTION_ID
        }
        currentReasoningEffort={agentSettings.agentReasoningEffort}
        // An agent's machine starts it on a custom model it has no
        // configuration for, which fails at its first model call.
        compatibleModelsOnly={builtInModels}
        additionalOptions={[
          {
            id: MISSION_SETTINGS_DEFAULT_OPTION_ID,
            label: agentModelDefaultLabel,
          },
        ]}
        hideTabs
        paneHeight={height}
        onOptionSelect={(optionId) => {
          if (optionId !== MISSION_SETTINGS_DEFAULT_OPTION_ID) return;
          closePicker();
          saveAgentSettings({
            agentReasoningEffort: agentSettings.agentReasoningEffort,
          });
        }}
        onSelect={(modelId) => {
          closePicker();
          saveAgentSettings(
            nextAgentModelSettings({
              current: agentSettings,
              modelId,
              sessionModels,
            })
          );
        }}
        onCancel={closePicker}
      />
    );
  }
  if (picker === MissionSettingsRow.AgentReasoning) {
    const { agentReasoningEffort } = agentSettings;
    // With no model known, Medium alone, as desktop offers.
    const supported = agentModelReasoning?.supportedReasoningEfforts ?? [
      ReasoningEffort.Medium,
    ];
    return (
      <ReasoningEffortSelector
        title={label(picker)}
        currentEffort={agentReasoningEffort}
        supportedEfforts={
          agentReasoningEffort === undefined ||
          supported.includes(agentReasoningEffort)
            ? supported
            : [...supported, agentReasoningEffort]
        }
        defaultOption={{
          label: agentEffortDefaultLabel,
          onSelect: () => {
            closePicker();
            saveAgentSettings({
              ...agentSettings,
              agentReasoningEffort: undefined,
            });
          },
        }}
        onSelect={(effort) => {
          closePicker();
          saveAgentSettings({ ...agentSettings, agentReasoningEffort: effort });
        }}
        onCancel={closePicker}
      />
    );
  }

  const innerWidth = Math.max(0, width - MISSION_ROSTER_PANE_CHROME_COLUMNS);
  const modelRows = settingsRows.filter(
    (row) => row !== MissionSettingsRow.MissionDefaults
  );
  const inherited = [
    {
      label: t('common:missionSettings.agentsRunOn'),
      value: orchestratorMetadata
        ? getMissionAgentMachinesValue({
            machines: orchestratorMetadata.machines ?? [],
            defaultMachineLabel: orchestratorMetadata.defaultMachineLabel,
          })
        : '',
      note: t('common:missionSettings.agentsRunOnNote'),
    },
    {
      label: t('common:missionSettings.compaction'),
      value: t('common:missionDefaults.compactionValue', {
        tokens: formatTokenCount(
          resolveMissionOrchestratorCompactionTokenLimit(
            userDefaults.settings ?? null
          )
        ),
      }),
      note: undefined,
    },
  ];
  const labelWidth =
    Math.max(
      ...modelRows.map((row) => displayWidth(label(row))),
      ...inherited.map((row) => displayWidth(row.label))
    ) + LABEL_GAP;
  const selected = settingsRows[selectedIndex];
  const renderRow = (row: MissionSettingsRow) => {
    const isSelected = row === selected;
    return (
      <Box key={row} flexShrink={0}>
        <Text
          wrap="truncate-end"
          color={isSelected ? COLORS.primary : undefined}
        >
          {isSelected ? '> ' : '  '}
          {row === MissionSettingsRow.MissionDefaults
            ? `${label(row)} →`
            : padEndByDisplayWidth(label(row), labelWidth)}
          <Text color={isSelected ? COLORS.primary : COLORS.text.secondary}>
            {values[row]}
          </Text>
        </Text>
      </Box>
    );
  };
  const notice = roster.settingsSaving
    ? t('common:missionSettings.saving')
    : (roster.feedback ??
      (orchestratorModelId === undefined
        ? t('common:missionSettings.needsOpenMission')
        : undefined));
  const rows = getMissionSettingsRowBudget(
    height,
    innerWidth,
    settingsRows,
    notice !== undefined
  );
  return (
    <Box
      flexDirection="column"
      width={width}
      height={height}
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={1}
      overflow="hidden"
    >
      {header}
      {modelRows.map(renderRow)}
      {/* MISSION_SETTINGS_INHERITED_ROWS budgets this block. */}
      <Box
        flexShrink={0}
        marginTop={rows.inheritedGap}
        height={rows.inheritedHeading}
        overflow="hidden"
      >
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {'  '}
          {t('common:missionSettings.inheritedHeading')}
        </Text>
      </Box>
      {inherited.map((row) => (
        <Box key={row.label} flexShrink={0}>
          <Text wrap="truncate-end" color={COLORS.text.muted}>
            {'  '}
            {padEndByDisplayWidth(row.label, labelWidth)}
            <Text color={COLORS.text.secondary}>{row.value}</Text>
            {row.note ? <Text>{`  ${row.note}`}</Text> : null}
          </Text>
        </Box>
      ))}
      {settingsRows.includes(MissionSettingsRow.MissionDefaults)
        ? renderRow(MissionSettingsRow.MissionDefaults)
        : null}
      <Box
        flexShrink={0}
        marginTop={rows.descriptionGap}
        height={rows.description}
        overflow="hidden"
      >
        <Text color={COLORS.text.muted}>
          {selected ? getMissionSettingText(selected).description : ''}
        </Text>
      </Box>
      {/* MISSION_SETTINGS_CHROME_ROWS keeps this row while it is empty. */}
      <Box flexShrink={0} height={rows.notice} overflow="hidden">
        <Text color={COLORS.warning} wrap="truncate-end">
          {notice === undefined ? '' : safeDroidText(notice)}
        </Text>
      </Box>
      <Box flexShrink={0} marginTop={rows.hintGap}>
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {insertMissionRosterActionHints(
            t('common:missionSettings.hints'),
            [t('common:missionRoster.hintTabAgents')],
            innerWidth
          )}
        </Text>
      </Box>
    </Box>
  );
}
