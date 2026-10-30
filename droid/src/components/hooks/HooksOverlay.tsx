import { Box } from 'ink';
import { useState } from 'react';

import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

import { HookActionsFlow } from '@/components/hooks/HookActionsFlow';
import { HookEditorFlow } from '@/components/hooks/HookEditorFlow';
import { HooksManagerMenu } from '@/components/hooks/HooksManagerMenu';
import { HooksFlow, MessageType } from '@/hooks/enums';
import type { UseHooksManager } from '@/hooks/types';
import type { HooksManagerScope } from '@/services/types';

type Props = {
  width: number;
  controller: UseHooksManager;
  paneHeight?: number;
  addEphemeralSystemMessage?: (
    content: string,
    options?: { messageType?: MessageType; visibility?: MessageVisibility }
  ) => void;
  onTranscriptRenderChanged?: () => void;
};

function isEditableScope(
  scope: HooksManagerScope
): scope is SettingsLevel.User | SettingsLevel.Project {
  return scope === SettingsLevel.User || scope === SettingsLevel.Project;
}

export function HooksOverlay({
  width,
  controller,
  paneHeight,
  addEphemeralSystemMessage,
  onTranscriptRenderChanged,
}: Props) {
  const {
    flow,
    setFlow,
    activeScope,
    setActiveScope,
    selectedHook,
    setSelectedHook,
    close,
  } = controller;
  const [refreshKey, setRefreshKey] = useState(0);

  const returnToBrowse = (refresh = false) => {
    if (refresh) setRefreshKey((key) => key + 1);
    setSelectedHook(null);
    setFlow(HooksFlow.Browse);
  };

  return (
    <Box width={width}>
      {flow === HooksFlow.Browse && (
        <HooksManagerMenu
          activeScope={activeScope}
          paneHeight={paneHeight}
          onScopeChange={setActiveScope}
          onSelectHook={(hook) => {
            setSelectedHook(hook);
            setFlow(HooksFlow.Actions);
          }}
          onAddHook={(scope) => {
            setActiveScope(scope);
            setSelectedHook(null);
            setFlow(HooksFlow.Editor);
          }}
          onClose={close}
          refreshKey={refreshKey}
          onRefresh={() => setRefreshKey((key) => key + 1)}
          addEphemeralSystemMessage={addEphemeralSystemMessage}
          onTranscriptRenderChanged={onTranscriptRenderChanged}
        />
      )}
      {flow === HooksFlow.Actions && selectedHook && (
        <HookActionsFlow
          record={selectedHook}
          onEdit={() => setFlow(HooksFlow.Editor)}
          onComplete={() => returnToBrowse(true)}
          onBack={() => returnToBrowse()}
        />
      )}
      {flow === HooksFlow.Editor && isEditableScope(activeScope) && (
        <HookEditorFlow
          scope={activeScope}
          existingRecord={selectedHook}
          onCancel={() => {
            if (selectedHook) setFlow(HooksFlow.Actions);
            else returnToBrowse();
          }}
          onComplete={() => returnToBrowse(true)}
        />
      )}
    </Box>
  );
}
