import { Box, Text } from 'ink';
import { useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/archive` current-session confirm as a bottom pane (architecture §4
 * Confirm variant, idle-only command). Enter archives the session named in the
 * payload; Esc cancels with no change. Copy is shared with the `/sessions`
 * picker's archive confirm so the two surfaces can never drift. Both text
 * lines truncate to one physical row (the pane is fixed-height, and the title
 * is user-controlled and unbounded).
 */
export function ArchiveConfirmPane({
  payload,
}: PaneComponentProps<PaneKind.ArchiveConfirm>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  const { t } = useTranslation('common');
  const [isArchiving, setIsArchiving] = useState(false);
  const sessionId = payload?.sessionId;
  const sessionTitle = payload?.sessionTitle ?? '';

  useKeypressHandler((event) => {
    const char = plainChar(event);
    if (!wiring) {
      return;
    }
    if (isKey(event, NamedKey.Escape) || char === 'q') {
      if (!isArchiving) {
        wiring.onArchiveCancel();
      }
      return;
    }
    if (isKey(event, NamedKey.Return) && !isArchiving && sessionId) {
      setIsArchiving(true);
      void wiring.onArchiveConfirm(sessionId);
    }
  });

  if (!wiring) {
    return <Box />;
  }

  return (
    <Box
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={1}
      flexDirection="column"
    >
      {isArchiving ? (
        <Text bold color={COLORS.text.primary}>
          {t('sessions.archiving')}
        </Text>
      ) : (
        <>
          <Text bold color={COLORS.highlightDanger} wrap="truncate-end">
            {t('sessions.archiveConfirmPrompt', { title: sessionTitle })}
          </Text>
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {t('sessions.archiveDescription')}
          </Text>
          <Box marginTop={1}>
            <Text color={COLORS.text.muted}>
              {t('sessions.helpArchiveConfirm')}
            </Text>
          </Box>
        </>
      )}
    </Box>
  );
}
