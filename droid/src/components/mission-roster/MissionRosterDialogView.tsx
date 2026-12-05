import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { TextInput } from '@/components/common/TextInput';
import { ConfirmInterruptView } from '@/components/ConfirmInterruptView';
import { MISSION_ROSTER_DIALOG_CHROME_COLUMNS } from '@/components/mission-roster/constants';
import { MissionRosterDialogKind } from '@/components/mission-roster/enums';
import type { MissionRosterDialog } from '@/components/mission-roster/types';
import {
  fitMissionRosterDialogMessage,
  getMissionRosterDialogMessage,
} from '@/components/mission-roster/utils';
import type { MissionRosterController } from '@/hooks/types';
import { getI18n } from '@/i18n';

/**
 * A roster dialog `width` columns wide, as countMissionRosterDialogRows
 * budgets its rows: a stop or archive question, or the rename editor. Given
 * fewer `rows` than that, a question is cut short to fit them.
 */
export function MissionRosterDialogView({
  roster,
  dialog,
  width,
  rows,
}: {
  roster: Pick<MissionRosterController, 'saving' | 'setRenameValue' | 'rename'>;
  dialog: MissionRosterDialog;
  width: number;
  rows?: number;
}) {
  if (dialog.kind === MissionRosterDialogKind.Rename) {
    return (
      <Box
        flexShrink={0}
        flexDirection="column"
        marginTop={1}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={1}
      >
        <Text wrap="truncate-end">
          {getI18n().t('common:droidsView.rename', { title: dialog.title })}
        </Text>
        <TextInput
          width={Math.max(1, width - MISSION_ROSTER_DIALOG_CHROME_COLUMNS)}
          maxVisibleRows={1}
          value={dialog.value}
          onChange={roster.setRenameValue}
          onSubmit={(value) => {
            void roster.rename({ ...dialog, value });
          }}
          focus={!roster.saving}
        />
      </Box>
    );
  }
  return (
    <Box flexShrink={0} flexDirection="column">
      <ConfirmInterruptView
        message={
          rows === undefined
            ? getMissionRosterDialogMessage(dialog)
            : fitMissionRosterDialogMessage(dialog, width, rows)
        }
        hint={null}
      />
    </Box>
  );
}
