import { Box, Text } from 'ink';
import React from 'react';

import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2/messages/enums';

import { COLORS } from '@/components/chat/themedColors';
import {
  parseSlashCommandMarkup,
  renderTerminalSetupNudgeLines,
} from '@/components/startupShellFrame';
import { StyledLines } from '@/components/StyledLines';
import { MessageRole, MessageType } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';

/** Heads the transcript projection for the session; never enters SSM. */
export function createTerminalSetupNudgeMessage(
  content: string
): HistoryMessage {
  return {
    id: 'system-initial-terminal-nudge',
    role: MessageRole.System,
    content,
    messageType: MessageType.TerminalSetupNudge,
    visibility: MessageVisibility.UserOnly,
    transient: true,
  };
}

/** Highlights backtick-delimited slash commands in system message copy. */
export function highlightSlashCommands(text: string): React.ReactNode {
  const runs = parseSlashCommandMarkup(text);
  if (runs.every((run) => !run.isCommand)) return text;
  return runs.map((run, index) =>
    run.isCommand ? (
      <Text key={index} color={COLORS.toolName} bold>
        {run.text}
      </Text>
    ) : (
      run.text
    )
  );
}

/**
 * The transcript's terminal-setup tip, painted from the same rows as the
 * startup shell so the handoff cannot displace the composer beneath it.
 */
export function TerminalSetupNudgeRow({
  content,
  contentWidth,
}: {
  content: string;
  contentWidth: number;
}) {
  return (
    <Box flexDirection="column" width="100%">
      <StyledLines
        lines={renderTerminalSetupNudgeLines(content, contentWidth)}
      />
    </Box>
  );
}
