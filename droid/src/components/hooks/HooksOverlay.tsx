import { Box } from 'ink';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

import { HookActionsFlow } from '@/components/hooks/HookActionsFlow';
import { HookEditorFlow } from '@/components/hooks/HookEditorFlow';
import { HooksManagerMenu } from '@/components/hooks/HooksManagerMenu';
import { HooksFlow } from '@/hooks/enums';
import type { UseHooksManager } from '@/hooks/types';
import { describeCopiedHooks } from '@/services/HooksManagerService';
import type { HooksManagerScope } from '@/services/types';

import type { HookSettings } from '@factory/common/settings';

type Props = {
  width: number;
  controller: UseHooksManager;
  paneHeight?: number;
};

function isEditableScope(
  scope: HooksManagerScope
): scope is SettingsLevel.User | SettingsLevel.Project {
  return scope === SettingsLevel.User || scope === SettingsLevel.Project;
}

export function HooksOverlay({ width, controller, paneHeight }: Props) {
  const {
    flow,
    setFlow,
    activeScope,
    setActiveScope,
    selectedHook,
    setSelectedHook,
    close,
  } = controller;
  const { t } = useTranslation();
  const [refreshKey, setRefreshKey] = useState(0);
  const [notices, setNotices] = useState<readonly string[]>([]);

  const returnToBrowse = () => {
    setSelectedHook(null);
    setFlow(HooksFlow.Browse);
  };
  const completeSave = (copies: HookSettings) => {
    setRefreshKey((key) => key + 1);
    setNotices(describeCopiedHooks(copies, t));
    returnToBrowse();
  };

  return (
    <Box width={width}>
      {flow === HooksFlow.Browse && (
        <HooksManagerMenu
          activeScope={activeScope}
          paneHeight={paneHeight}
          notices={notices}
          onScopeChange={(scope) => {
            setNotices([]);
            setActiveScope(scope);
          }}
          onSelectHook={(hook) => {
            setNotices([]);
            setSelectedHook(hook);
            setFlow(HooksFlow.Actions);
          }}
          onAddHook={(scope) => {
            setNotices([]);
            setActiveScope(scope);
            setSelectedHook(null);
            setFlow(HooksFlow.Editor);
          }}
          onClose={close}
          refreshKey={refreshKey}
          onRefresh={() => setRefreshKey((key) => key + 1)}
        />
      )}
      {flow === HooksFlow.Actions && selectedHook && (
        <HookActionsFlow
          record={selectedHook}
          onEdit={() => setFlow(HooksFlow.Editor)}
          onComplete={completeSave}
          onBack={returnToBrowse}
        />
      )}
      {flow === HooksFlow.Editor &&
        isEditableScope(activeScope) &&
        (selectedHook === null || !selectedHook.readOnly) && (
          <HookEditorFlow
            scope={activeScope}
            existingRecord={selectedHook}
            onCancel={() => {
              if (selectedHook) setFlow(HooksFlow.Actions);
              else returnToBrowse();
            }}
            onComplete={completeSave}
          />
        )}
    </Box>
  );
}
