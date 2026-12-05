import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { useMountEffect } from '@/hooks/useMountEffect';
import { exitWithCode } from '@/utils/exitWithCode';

interface UnverifiedApiKeyExitProps {
  message: string;
}

/**
 * Terminal state for a configured FACTORY_API_KEY that did not verify, whether
 * the backend rejected it or did not answer for it.
 *
 * With strict API-key precedence (CLI-135) such a key shadows any stored WorkOS
 * session, so interactive login can never take effect. Mirror how other CLIs
 * treat an explicit-but-broken credential env var: show the actionable error
 * and exit non-zero instead of falling back to the login menu. The frame stays
 * on screen because the shutdown coordinator exits the process abruptly without
 * unmounting Ink.
 */
export function UnverifiedApiKeyExit({ message }: UnverifiedApiKeyExitProps) {
  useMountEffect(() => {
    void exitWithCode(1);
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={COLORS.error}>{message}</Text>
    </Box>
  );
}
