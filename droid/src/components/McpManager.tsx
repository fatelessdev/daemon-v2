import { Box } from 'ink';

import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { McpNavigator } from '@/commands/mcp/views/McpNavigator';
import { MessageType } from '@/hooks/enums';
import type { McpAuthRequiredInfo } from '@/services/mcp/types';

interface McpManagerProps {
  sessionId: string;
  mcpAuthPending?: McpAuthRequiredInfo | null;
  paneHeight?: number;
  isAgentRunning?: boolean;
  onClose: () => void;
  addEphemeralSystemMessage: (
    content: string,
    options?: {
      messageType?: MessageType;
      visibility?: MessageVisibility;
    }
  ) => void;
}

export function McpManager({
  sessionId,
  mcpAuthPending,
  paneHeight,
  isAgentRunning,
  onClose,
  addEphemeralSystemMessage,
}: McpManagerProps) {
  return (
    <Box flexDirection="column">
      <McpNavigator
        sessionId={sessionId}
        mcpAuthPending={mcpAuthPending}
        paneHeight={paneHeight}
        isAgentRunning={isAgentRunning}
        onExit={onClose}
        addEphemeralSystemMessage={addEphemeralSystemMessage}
      />
    </Box>
  );
}
