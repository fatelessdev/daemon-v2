import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';

import type { ReactElement, ReactNode } from 'react';

interface ConfirmInterruptViewProps {
  /**
   * Command-specific prompt copy. Defaults to the generic
   * `common:confirmInterrupt.prompt` used by the §4.2 in-pane callers.
   */
  message?: string;
  /**
   * A data-loss/behavioral caveat folded into the same dialog (§4.1) so the user
   * sees a single confirm rather than two. Omitted → no warning line.
   */
  warning?: string;
  /**
   * Replaces the Enter/Esc hint, such as while the confirmed action prepares;
   * `null` drops it for hosts that show the keys elsewhere.
   */
  hint?: ReactNode;
}

/**
 * Presentational confirm-interrupt dialog body: the "Droid is still working"
 * prompt (generic or command-specific), an optional folded warning line, and an
 * Enter/Esc hint. Shared by the confirm-interrupt pane (§4.1 submit-time
 * mutators and §4.2 sessions/missions/create-skill) and the in-place `/login`
 * account-switch confirm so the wording stays consistent across every
 * abandoning action.
 */
export function ConfirmInterruptView({
  message,
  warning,
  hint,
}: ConfirmInterruptViewProps = {}): ReactElement {
  const { t } = useTranslation();
  const hintLine =
    hint === undefined ? (
      <Text color={COLORS.text.muted}>{t('common:confirmInterrupt.hint')}</Text>
    ) : (
      hint
    );
  return (
    <Box
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={1}
      marginTop={1}
      flexDirection="column"
    >
      <Text>{message ?? t('common:confirmInterrupt.prompt')}</Text>
      {warning ? (
        <Box marginTop={1}>
          <Text color={COLORS.warning}>{warning}</Text>
        </Box>
      ) : null}
      {hintLine ? <Box marginTop={1}>{hintLine}</Box> : null}
    </Box>
  );
}
