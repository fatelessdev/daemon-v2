import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { useMountEffect } from '@/hooks/useMountEffect';
import { exitWithCode } from '@/utils/exitWithCode';

interface InvalidApiKeyExitProps {
  message: string;
}

/**
 * Terminal state for a configured-but-invalid FACTORY_API_KEY.
 *
 * With strict API-key precedence (CLI-135) a bad key shadows any stored WorkOS
 * session, so interactive login can never take effect. Mirror how other CLIs
 * treat an explicit-but-broken credential env var: show the actionable error
 * and exit non-zero instead of falling back to the login menu. The frame stays
 * on screen because the shutdown coordinator exits the process abruptly without
 * unmounting Ink.
 */
export function InvalidApiKeyExit({ message }: InvalidApiKeyExitProps) {
  useMountEffect(() => {
    void exitWithCode(1);
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={COLORS.error}>{message}</Text>
    </Box>
  );
}
