import { Box } from 'ink';

import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { SkillsMenu } from '@/components/skills/SkillsMenu';
import { MessageType } from '@/hooks/enums';
import type { UseSkillsMenu } from '@/hooks/types';

interface SkillsOverlayProps {
  width: number;
  controller: UseSkillsMenu;
  paneHeight?: number;
  addEphemeralSystemMessage?: (
    content: string,
    options?: { messageType?: MessageType; visibility?: MessageVisibility }
  ) => void;
  remoteSessionId?: string;
  onRemoteSkillsChanged?: (remoteSessionId: string) => void;
}

export function SkillsOverlay({
  width,
  controller,
  paneHeight,
  addEphemeralSystemMessage,
  remoteSessionId,
  onRemoteSkillsChanged,
}: SkillsOverlayProps) {
  const { activeTab, setActiveTab, close, setContentRowCount } = controller;

  return (
    <Box width={width}>
      <SkillsMenu
        activeTab={activeTab}
        onTabChange={setActiveTab}
        onClose={close}
        paneHeight={paneHeight}
        onRowCountChange={setContentRowCount}
        addEphemeralSystemMessage={addEphemeralSystemMessage}
        remoteSessionId={remoteSessionId}
        onRemoteSkillsChanged={onRemoteSkillsChanged}
      />
    </Box>
  );
}
