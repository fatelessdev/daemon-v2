import { Box, Text } from 'ink';
import { Trans, useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';

interface CompactionConfirmationProps {
  currentSessionId?: string;
  instructions?: string;
  mode?: 'compress' | 'handoff';
  variant?: 'confirmation' | 'status';
  width?: number;
  onConfirm?: () => void;
  onCancel?: () => void;
}

export function CompactionConfirmation({
  currentSessionId,
  instructions,
  mode = 'compress',
  variant = 'confirmation',
  width = 70,
  onConfirm,
  onCancel,
}: CompactionConfirmationProps) {
  const { t } = useTranslation();
  const isStatus = variant === 'status';

  useKeypressHandler((event) => {
    // The app's Esc handler stops an in-flight compression like any turn.
    if (isStatus) {
      return;
    }
    if (plainChar(event) === 'q' || isKey(event, NamedKey.Escape)) {
      onCancel?.();
      return;
    }
    if (isKey(event, NamedKey.Return)) {
      onConfirm?.();
    }
  });

  const instructionsBlock = instructions ? (
    <Box flexDirection="column">
      <Text color={COLORS.primary}>{t('common:compaction.instructions')}</Text>
      <Text color={COLORS.text.primary}>{instructions}</Text>
    </Box>
  ) : null;

  // While compacting, the status row above the input owns the spinner, so the
  // box only echoes the instructions the summary follows.
  if (isStatus) {
    return instructionsBlock ? (
      <Box
        borderStyle="round"
        borderColor={COLORS.primary}
        marginTop={1}
        paddingX={1}
        width={width}
      >
        {instructionsBlock}
      </Box>
    ) : null;
  }

  return (
    <Box
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={1}
      width={width}
    >
      <Box flexDirection="column" width="100%">
        <Text bold>
          {t(
            mode === 'handoff'
              ? 'common:compaction.handoffTitle'
              : 'common:compaction.title'
          )}
        </Text>
        <Box marginTop={1} />
        {currentSessionId ? (
          <Text>
            <Trans
              i18nKey="common:compaction.compactSession"
              components={{
                session: <Text color={COLORS.primary} />,
              }}
              values={{ sessionId: currentSessionId }}
            />
          </Text>
        ) : (
          <Text>{t('common:compaction.compactThis')}</Text>
        )}
        <Text color={COLORS.text.muted}>
          {t(
            mode === 'handoff'
              ? 'common:compaction.newSessionNote'
              : 'common:compaction.inPlaceNote'
          )}
        </Text>
        {mode === 'handoff' && (
          <Text color={COLORS.text.muted}>
            {t('common:compaction.comeBackNote')}
          </Text>
        )}
        {instructionsBlock && <Box marginTop={1}>{instructionsBlock}</Box>}
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:compaction.confirmHint')}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
