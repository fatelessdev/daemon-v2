import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { useSessionMigrationActive } from '@factory/daemon-sdk/messages';

import { COLORS } from '@/components/chat/themedColors';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

export function MigrationStatusRow({
  sessionId,
  width,
}: {
  sessionId: string | null;
  width: number;
}) {
  const { t } = useTranslation();
  const active = useSessionMigrationActive(
    getTuiDaemonAdapter().getSessionStateManager(),
    sessionId
  );
  if (!active) return null;

  return (
    <Box width={width} paddingLeft={1} height={1}>
      <Text color={COLORS.text.muted} wrap="truncate-end">
        {t('common:migration.statusLabel')}
      </Text>
    </Box>
  );
}
