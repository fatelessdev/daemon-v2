import { Box, type DOMElement } from 'ink';

import type { ReactNode, Ref } from 'react';

interface ChatScreenProps {
  messages: ReactNode;
  inputArea: ReactNode;
  inputAreaRef?: Ref<DOMElement>;
}

export function ChatScreen({
  messages,
  inputArea,
  inputAreaRef,
}: ChatScreenProps) {
  return (
    <Box flexDirection="column" width="100%">
      {messages}
      <Box ref={inputAreaRef} flexShrink={0} width="100%" marginTop={0}>
        {inputArea}
      </Box>
    </Box>
  );
}
