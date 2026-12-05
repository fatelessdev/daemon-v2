import { Box, Text } from 'ink';
import { useState, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import {
  getMenuContentWidth,
  MenuContainer,
} from '@/components/common/MenuContainer';
import {
  quickSelectIndex,
  useMenuListSelection,
} from '@/components/common/menuListSelection';
import { MouseTargetBox } from '@/components/common/MouseTargetBox';
import { TextInput } from '@/components/common/TextInput';
import { useDraft } from '@/hooks/permissionQueue';
import type { ApprovalDraft } from '@/hooks/types';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import type { KeyPress } from '@/keyboard/types';
import { MissionProposalAction } from '@/types/enums';
import { displayWidth } from '@/utils/displayWidth';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

// The proposal body itself is intentionally not rendered here: it is pinned
// once into the Static transcript by the ProposeMission tool display, and the
// live confirmation card only adds the heading + menu — mirroring spec mode's
// SpecModeConfirmation. Rendering the body here too caused a duplicate,
// non-interactive card (CLI-1441).
interface MissionProposalConfirmationProps {
  title?: string;
  onConfirm: (action: MissionProposalAction, comment?: string) => void;
  onCancel: () => void;
  isFocused?: boolean;
  width?: number;
  /** The approval's draft, which brings back a comment being written when the form is drawn anew. */
  draft?: ApprovalDraft;
}

interface MenuItem {
  label: string;
  action: MissionProposalAction;
  color: string;
}

export function MissionProposalConfirmation({
  title,
  onConfirm,
  onCancel,
  isFocused = true,
  width,
  draft,
}: MissionProposalConfirmationProps) {
  const { t } = useTranslation();
  // Set, even empty, while the comment is being written.
  const [draftComment, setComment] = useDraft(draft, 'comment');
  const comment = draftComment ?? '';
  const [stage, setStage] = useState<'choose-option' | 'enter-comment'>(
    draftComment === undefined ? 'choose-option' : 'enter-comment'
  );
  const sanitizedTitle = useMemo(
    () =>
      title === undefined
        ? undefined
        : sanitizeTerminalDisplayText(title, { stripSgr: true }),
    [title]
  );
  const menuItems: MenuItem[] = [
    {
      label: t('common:missionProposalConfirmation.proceedWithProposal'),
      action: MissionProposalAction.Approve,
      color: COLORS.success,
    },
    {
      label: t('common:missionProposalConfirmation.proceedWithComment'),
      action: MissionProposalAction.ApproveWithComment,
      color: COLORS.success,
    },
    {
      label: t('common:missionProposalConfirmation.noAndExplain'),
      action: MissionProposalAction.Reject,
      color: COLORS.error,
    },
  ];

  const handleSelect = useCallback(
    async (index: number) => {
      const selectedItem = menuItems[index];
      const action = selectedItem.action;

      if (action === MissionProposalAction.ApproveWithComment) {
        setComment('');
        setStage('enter-comment');
        return;
      }

      // Clear any stale comment when not using ApproveWithComment
      // (user might have started typing a comment, pressed ESC, then selected another option)
      onConfirm(action, undefined);
    },
    [onConfirm, menuItems, setComment]
  );

  const handleCommentSubmit = useCallback(() => {
    onConfirm(MissionProposalAction.ApproveWithComment, comment);
  }, [onConfirm, comment]);

  // Canonical menu-list selection over the proposal actions, with the 1-3
  // quick-select shortcuts as additional keys. Leaving the comment stage
  // re-anchors the selection to the first option (the old setSelectedIndex(0)
  // on Esc-back). Char keys stay off so j/k/q can't fire while the comment
  // TextInput owns input.
  const { selectedIndex, hoverRow, pressRow } = useMenuListSelection<MenuItem>({
    rows: menuItems,
    rowKey: (item) => item.action,
    wrapAround: true,
    epoch: stage,
    onSelect: (_item, index) => {
      void handleSelect(index);
    },
    onCancel,
    onAdditionalKey: (event) => {
      const index = quickSelectIndex(event, 3);
      if (index === undefined) return false;
      void handleSelect(index);
      return true;
    },
    enableCharKeys: false,
    isActive: isFocused && stage === 'choose-option',
  });

  const handleInput = useCallback(
    (event: KeyPress) => {
      // In enter-comment stage, only handle Esc to go back
      // TextInput handles all other input
      if (stage === 'enter-comment' && isKey(event, NamedKey.Escape)) {
        setComment(undefined);
        setStage('choose-option');
      }
    },
    [stage, setComment]
  );

  useKeypressHandler(handleInput, { isActive: isFocused });

  const { width: terminalWidth } = useTerminalDimensions();
  const safeWidth = Math.min(width ?? terminalWidth, terminalWidth) - 2;
  const commentLabel = t('common:missionProposalConfirmation.commentLabel');
  const helpText =
    stage === 'enter-comment'
      ? t('common:missionProposalConfirmation.helpComment')
      : t('common:missionProposalConfirmation.helpMenu', {
          count: menuItems.length,
        });

  return (
    <Box flexDirection="column" width={safeWidth}>
      <Box paddingLeft={2} flexDirection="column">
        <Text color={COLORS.agi}>
          {t('common:missionProposalConfirmation.title')}
        </Text>
        {sanitizedTitle && (
          <Text color={COLORS.text.muted}>{sanitizedTitle}</Text>
        )}
      </Box>

      <MenuContainer
        width={safeWidth}
        helpText={helpText}
        showDefaultHelp={false}
        marginTop={0}
      >
        {stage === 'enter-comment' ? (
          <Box flexDirection="row">
            <Text color={COLORS.success}>{commentLabel}</Text>
            <TextInput
              multiline
              width={Math.max(
                1,
                getMenuContentWidth(safeWidth) - displayWidth(commentLabel)
              )}
              focus={isFocused}
              showCursor
              value={comment}
              onChange={setComment}
              onSubmit={handleCommentSubmit}
              placeholder={t(
                'common:missionProposalConfirmation.commentPlaceholder'
              )}
            />
          </Box>
        ) : (
          <Box flexDirection="column">
            {menuItems.map((item, index) => {
              const isSelected = index === selectedIndex;

              return (
                <MouseTargetBox
                  key={item.action}
                  onPress={pressRow && (() => pressRow(index))}
                  onHover={() => hoverRow(index)}
                >
                  <Text
                    color={isSelected ? COLORS.text.primary : COLORS.text.muted}
                    bold={isSelected}
                  >
                    {item.label}
                  </Text>
                </MouseTargetBox>
              );
            })}
          </Box>
        )}
      </MenuContainer>
    </Box>
  );
}
