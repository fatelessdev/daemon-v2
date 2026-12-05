import { Box } from 'ink';
import { useContext } from 'react';

import { CustomModelsContext } from '@/components/custom-models/CustomModelsContext';
import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { RemoteSettingsList } from '@/components/remote-settings/RemoteSettingsList';
import { SettingsList } from '@/components/SettingsList';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/settings` list as a tall manager bottom pane (architecture §4 Manager
 * variant). The settings object is swapped when the settings file is reloaded
 * from an external editor while open, so it (plus the editor status) comes live
 * from {@link ManagerPanesContext}; the host mirrors open/close via effect-sync
 * and `SettingsList` owns navigation + Esc-to-close. The PaneHost-computed
 * `height` sizes the internal list so it honors the budget.
 */
export function SettingsPane({
  height,
}: PaneComponentProps<PaneKind.Settings>): ReactElement {
  const wiring = useContext(ManagerPanesContext);
  const customModels = useContext(CustomModelsContext);
  if (wiring?.remoteSettings) {
    const target = wiring.remoteSettings;
    const openOnMachine = customModels?.openOnMachine;
    return (
      <RemoteSettingsList
        key={`${target.machineId}:${target.cwd ?? ''}`}
        target={target}
        onManageCustomModels={
          openOnMachine ? () => openOnMachine(target) : undefined
        }
        onOpenLocalSettings={wiring.onOpenLocalSettings}
        tuiDisplay={wiring.tuiDisplay?.current}
        onClose={wiring.onSettingsClose}
        paneHeight={height}
        onRowCountChange={wiring.onSettingsRowCountChange}
      />
    );
  }
  if (!wiring || !wiring.settings) {
    return <Box />;
  }
  return (
    <SettingsList
      settings={wiring.settings}
      onManageCustomModels={customModels?.open}
      onThemeChanged={wiring.onSettingsThemeChanged}
      onActiveOrganizationChanged={wiring.onActiveOrganizationChanged}
      tuiDisplay={wiring.tuiDisplay}
      editorStatus={wiring.settingsEditorStatus}
      onEditSettingsFile={wiring.onEditSettingsFile}
      onClose={wiring.onSettingsClose}
      paneHeight={height}
      onRowCountChange={wiring.onSettingsRowCountChange}
      initialRow={wiring.settingsInitialRow ?? undefined}
      missionDefaults={wiring.missionDefaults}
      scope={wiring.settingsScope}
    />
  );
}
