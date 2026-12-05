import * as path from 'path';

import { Box, Text } from 'ink';
import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { ToolConfirmationOutcome } from '@factory/droid-sdk-core/protocol/droid';
import { AutonomyLevel } from '@factory/droid-sdk-core/protocol/shared';
import { logInfo } from '@factory/logging';
import { clampAutonomyLevelToMax } from '@factory/utils';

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
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isCtrlLetter } from '@/keyboard/keyEventMatcher';
import type { KeyPress } from '@/keyboard/types';
import { getEditorService } from '@/services/EditorService';
import { getSettingsService } from '@/services/SettingsService';
import { SpecModeAction } from '@/types/enums';
import { displayWidth } from '@/utils/displayWidth';
import { detectEditor } from '@/utils/editorDetection';
import { calculateSpecFilePath } from '@/utils/factoryPaths';

enum ConfirmationStage {
  ChooseOption = 'choose-option',
  EnterComment = 'enter-comment',
  Editing = 'editing',
  ChooseAutonomy = 'choose-autonomy',
}

interface SpecModeConfirmationProps {
  title?: string;
  plan: string;
  /**
   * Outcome values emitted with the pending permission request. They are the
   * single source of truth for which approval choices exist: the autonomy
   * tiers offered here and the new-session handoff entry are derived from
   * them rather than re-reading settings or feature flags.
   */
  allowedOutcomes: ToolConfirmationOutcome[];
  onConfirm: (
    action: SpecModeAction,
    comment?: string,
    autonomyLevel?: AutonomyLevel,
    editedSpecContent?: string
  ) => void;
  onCancel: () => void;
  onEditorGuidance?: (message: string | null) => void;
  onReasoningCycle?: () => void;
  isFocused?: boolean;
  width?: number;
  /** Shown on the new-session handoff entry; computed by the agent with the permission request. */
  contextSavingsPercent?: number;
  ctrlCPressed?: boolean;
  defaultAutonomyLevel?: AutonomyLevel;
  /** The queue entry's draft, which `useDraft` reads and writes. */
  draft?: ApprovalDraft;
}

interface MenuItem {
  label: string;
  action: SpecModeAction;
}

interface AutonomyMenuItem {
  label: string;
  level: AutonomyLevel;
}

interface PendingAutonomyConfirmation {
  returnStage: ConfirmationStage.ChooseOption | ConfirmationStage.EnterComment;
  confirm: (level: AutonomyLevel) => void;
}

const AUTONOMY_LEVELS_IN_ORDER: AutonomyLevel[] = [
  AutonomyLevel.Off,
  AutonomyLevel.Low,
  AutonomyLevel.Medium,
  AutonomyLevel.High,
];

const APPROVAL_OUTCOME_FOR_LEVEL: Record<
  AutonomyLevel,
  ToolConfirmationOutcome
> = {
  [AutonomyLevel.Off]: ToolConfirmationOutcome.ProceedOnce,
  [AutonomyLevel.Low]: ToolConfirmationOutcome.ProceedAutoRunLow,
  [AutonomyLevel.Medium]: ToolConfirmationOutcome.ProceedAutoRunMedium,
  [AutonomyLevel.High]: ToolConfirmationOutcome.ProceedAutoRunHigh,
};

function getApprovalActionForAutonomyLevel(
  level: AutonomyLevel
): SpecModeAction {
  switch (level) {
    case AutonomyLevel.Low:
      return SpecModeAction.ApproveLow;
    case AutonomyLevel.Medium:
      return SpecModeAction.ApproveMedium;
    case AutonomyLevel.High:
      return SpecModeAction.ApproveHigh;
    case AutonomyLevel.Off:
    default:
      return SpecModeAction.Approve;
  }
}

export function SpecModeConfirmation({
  title,
  plan,
  allowedOutcomes,
  onConfirm: onConfirmProp,
  onCancel: onCancelProp,
  onEditorGuidance,
  onReasoningCycle,
  isFocused = true,
  width = 95,
  contextSavingsPercent,
  ctrlCPressed,
  defaultAutonomyLevel,
  draft,
}: SpecModeConfirmationProps) {
  const { t } = useTranslation();
  const settings = getSettingsService();
  const specSaveDirSetting = settings.getSpecSaveDir();
  const allowedAutonomyLevels = useMemo(() => {
    const levels = AUTONOMY_LEVELS_IN_ORDER.filter((level) =>
      allowedOutcomes.includes(APPROVAL_OUTCOME_FOR_LEVEL[level])
    );
    // A request without any approval outcome should not happen, but the
    // picker still needs at least one entry to stay navigable.
    return levels.length > 0 ? levels : [AutonomyLevel.Off];
  }, [allowedOutcomes]);
  const maxAllowedAutonomyLevel =
    allowedAutonomyLevels[allowedAutonomyLevels.length - 1];
  const [highlight, setHighlight] = useDraft(draft, 'highlight');
  // Once answered, the form may still be drawn while the answer is sent. It
  // then ignores input, which would otherwise change the draft a failed send
  // is retried from or start another answer, such as a new-session handoff.
  // A handoff is not sent as an answer: the app may decline it, as its
  // scheduled-loop warning does, and asks for it again in this form.
  const answeredRef = useRef(false);
  const onConfirm = useCallback(
    (...answer: Parameters<typeof onConfirmProp>) => {
      if (answeredRef.current) return;
      if (answer[0] !== SpecModeAction.ApproveNewSession) {
        answeredRef.current = true;
      }
      onConfirmProp(...answer);
    },
    [onConfirmProp]
  );
  // A cancel that fails to send comes back on the option that declines, so
  // Enter declines again rather than taking an option the user left.
  const onCancel = useCallback(() => {
    if (answeredRef.current) return;
    answeredRef.current = true;
    setHighlight(SpecModeAction.Reject);
    onCancelProp();
  }, [onCancelProp, setHighlight]);
  const selectKeyRef = useRef<(key: SpecModeAction) => void>(undefined);
  const [chosenLevel, setSelectedAutonomyLevel] = useDraft(draft, 'level');
  const [defaultLevel] = useState(
    () =>
      defaultAutonomyLevel ?? settings.getAutonomyLevel() ?? AutonomyLevel.Off
  );
  const selectedAutonomyLevel = clampAutonomyLevelToMax(
    chosenLevel ?? defaultLevel,
    maxAllowedAutonomyLevel
  );
  const [actualSpecPath, setActualSpecPath] = useState<string | null>(null);
  // Set, even empty, while the comment is being written.
  const [draftComment, setComment] = useDraft(draft, 'comment');
  const comment = draftComment ?? '';
  // The level chooser and the editor are not reopened from a draft: the
  // action they would complete is not part of it.
  const [stage, setStage] = useState<ConfirmationStage>(
    draftComment === undefined
      ? ConfirmationStage.ChooseOption
      : ConfirmationStage.EnterComment
  );
  const pendingAutonomyConfirmationRef =
    useRef<PendingAutonomyConfirmation | null>(null);
  // Bumped each time the autonomy picker opens so its selection re-anchors to
  // the clamped current level (the old setAutonomySelectedIndex call).
  const [autonomyEpoch, setAutonomyEpoch] = useState(0);
  const [editFilePath, setEditFilePath] = useState<string | null>(null);
  const editCleanupRef = useRef<(() => Promise<void>) | null>(null);
  const editReadContentRef = useRef<(() => Promise<string>) | null>(null);
  const editInProgressRef = useRef(false);
  const editAutonomyLevelRef = useRef<AutonomyLevel | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [isOpeningEditor, setIsOpeningEditor] = useState(false);

  // Detect which editor will be used for editing.
  const { editor, editorSource } = detectEditor();

  useEffect(() => {
    calculateSpecFilePath(specSaveDirSetting, title, plan)
      .then(setActualSpecPath)
      .catch((error) => {
        logInfo('[SpecModeConfirmation] Failed to calculate spec path', {
          error,
        });
        setActualSpecPath(null);
      });
  }, [title, plan, specSaveDirSetting]);

  const isNewSessionHandoffEnabled = allowedOutcomes.includes(
    ToolConfirmationOutcome.ProceedNewSession
  );

  const menuItems: MenuItem[] = useMemo(
    () => [
      {
        label: t('common:specModeConfirmation.proceedWithProposal'),
        action: SpecModeAction.Approve,
      },
      {
        label: t('common:specModeConfirmation.proceedWithComment'),
        action: SpecModeAction.ApproveWithComment,
      },
      ...(isNewSessionHandoffEnabled
        ? [
            {
              label:
                contextSavingsPercent !== undefined
                  ? t('common:specModeConfirmation.proceedAndClearContext', {
                      savings: contextSavingsPercent,
                    })
                  : t(
                      'common:specModeConfirmation.proceedAndClearContextNoPercent'
                    ),
              action: SpecModeAction.ApproveNewSession,
            },
          ]
        : []),
      {
        label: t('common:specModeConfirmation.manuallyEditSpec'),
        action: SpecModeAction.Edit,
      },
      {
        label: t('common:specModeConfirmation.noAndExplain'),
        action: SpecModeAction.Reject,
      },
    ],
    [contextSavingsPercent, isNewSessionHandoffEnabled, t]
  );

  const autonomyMenuItems: AutonomyMenuItem[] = useMemo(
    () =>
      allowedAutonomyLevels.map((level) => {
        switch (level) {
          case AutonomyLevel.Low:
            return {
              label: t('common:specModeConfirmation.proceedLowAutonomy'),
              level,
            };
          case AutonomyLevel.Medium:
            return {
              label: t('common:specModeConfirmation.proceedMediumAutonomy'),
              level,
            };
          case AutonomyLevel.High:
            return {
              label: t('common:specModeConfirmation.proceedHighAutonomy'),
              level,
            };
          case AutonomyLevel.Off:
          default:
            return {
              label: t('common:specModeConfirmation.proceedManualApprovals'),
              level: AutonomyLevel.Off,
            };
        }
      }),
    [allowedAutonomyLevels, t]
  );

  const cleanupEditTempDir = useCallback(async () => {
    const cleanup = editCleanupRef.current;
    editCleanupRef.current = null;
    editReadContentRef.current = null;
    setEditFilePath(null);

    if (!cleanup) {
      return;
    }

    try {
      await cleanup();
    } catch (error) {
      logInfo('[SpecModeConfirmation] Failed to clean up edit temp dir', {
        error,
      });
    }
  }, []);

  const chooseAutonomyForConfirmation = useCallback(
    (pendingConfirmation: PendingAutonomyConfirmation) => {
      const clampedLevel = clampAutonomyLevelToMax(
        selectedAutonomyLevel,
        maxAllowedAutonomyLevel
      );
      pendingAutonomyConfirmationRef.current = pendingConfirmation;
      setSelectedAutonomyLevel(clampedLevel);
      setAutonomyEpoch((epoch) => epoch + 1);
      setStage(ConfirmationStage.ChooseAutonomy);
    },
    [maxAllowedAutonomyLevel, selectedAutonomyLevel, setSelectedAutonomyLevel]
  );

  const confirmEditedSpecWithAutonomyLevel = useCallback(
    (level: AutonomyLevel, editedSpecContent: string) => {
      onEditorGuidance?.(null);
      setSelectedAutonomyLevel(level);
      onConfirm(
        getApprovalActionForAutonomyLevel(level),
        comment || undefined,
        undefined,
        editedSpecContent
      );
    },
    [comment, onConfirm, onEditorGuidance, setSelectedAutonomyLevel]
  );

  const confirmEditedSpecOrChooseAutonomy = useCallback(
    (editedSpecContent: string) => {
      const confirmedAutonomyLevel = editAutonomyLevelRef.current;
      if (confirmedAutonomyLevel !== null) {
        editAutonomyLevelRef.current = null;
        confirmEditedSpecWithAutonomyLevel(
          confirmedAutonomyLevel,
          editedSpecContent
        );
        return;
      }

      chooseAutonomyForConfirmation({
        returnStage: ConfirmationStage.ChooseOption,
        confirm: (level) =>
          confirmEditedSpecWithAutonomyLevel(level, editedSpecContent),
      });
    },
    [chooseAutonomyForConfirmation, confirmEditedSpecWithAutonomyLevel]
  );

  const handleEditSelected = useCallback(
    async (confirmedAutonomyLevel: AutonomyLevel) => {
      if (editInProgressRef.current) {
        return;
      }

      editInProgressRef.current = true;
      editAutonomyLevelRef.current = confirmedAutonomyLevel;
      setIsOpeningEditor(true);
      setEditError(null);
      setStage(ConfirmationStage.Editing);

      try {
        await cleanupEditTempDir();

        const fileName = actualSpecPath
          ? path.basename(actualSpecPath)
          : 'spec.md';
        const editorResult = await getEditorService().openTextAndWait({
          content: plan,
          fileName,
          tempDirPrefix: 'factory-spec-edit-',
        });
        if (!editorResult.success) {
          setEditError(editorResult.error ?? 'Failed to open editor.');
          return;
        }

        if (editorResult.isAsyncEditor) {
          editCleanupRef.current = editorResult.cleanup;
          editReadContentRef.current = editorResult.readContent;
          setEditFilePath(editorResult.filePath);
          onEditorGuidance?.(
            t('common:specModeConfirmation.saveAndCloseEditor', {
              filePath: editorResult.filePath,
            })
          );
          return;
        }

        confirmEditedSpecOrChooseAutonomy(editorResult.content);
      } catch (error) {
        setEditError(error instanceof Error ? error.message : String(error));
      } finally {
        editInProgressRef.current = false;
        setIsOpeningEditor(false);
      }
    },
    [
      actualSpecPath,
      cleanupEditTempDir,
      confirmEditedSpecOrChooseAutonomy,
      onEditorGuidance,
      plan,
      t,
    ]
  );

  const confirmWithAutonomyLevel = useCallback(
    (level: AutonomyLevel) => {
      const pending = pendingAutonomyConfirmationRef.current;
      if (!pending) {
        return;
      }

      pendingAutonomyConfirmationRef.current = null;
      onEditorGuidance?.(null);
      setSelectedAutonomyLevel(level);
      pending.confirm(level);
    },
    [onEditorGuidance, setSelectedAutonomyLevel]
  );

  const handleSelect = useCallback(
    (index: number) => {
      if (answeredRef.current) return;
      const selectedItem = menuItems[index];
      const action = selectedItem.action;
      // A number answers with an option the highlight may not be on; moving
      // the highlight and the menu's selection there keeps a retry after a
      // failed send, or a return from the autonomy picker, on that option.
      setHighlight(action);
      selectKeyRef.current?.(action);

      if (stage === ConfirmationStage.ChooseOption) {
        if (action === SpecModeAction.Approve) {
          chooseAutonomyForConfirmation({
            returnStage: ConfirmationStage.ChooseOption,
            confirm: (level) =>
              onConfirm(
                getApprovalActionForAutonomyLevel(level),
                comment || undefined,
                undefined,
                undefined
              ),
          });
          return;
        }
        if (action === SpecModeAction.ApproveWithComment) {
          setComment('');
          setStage(ConfirmationStage.EnterComment);
          return;
        }
        if (action === SpecModeAction.ApproveNewSession) {
          chooseAutonomyForConfirmation({
            returnStage: ConfirmationStage.ChooseOption,
            confirm: (level) =>
              onConfirm(
                SpecModeAction.ApproveNewSession,
                comment || undefined,
                level
              ),
          });
          return;
        }
        if (action === SpecModeAction.Edit) {
          chooseAutonomyForConfirmation({
            returnStage: ConfirmationStage.ChooseOption,
            confirm: (level) => {
              void handleEditSelected(level);
            },
          });
          return;
        }
      }

      onConfirm(action, comment || undefined);
    },
    [
      onConfirm,
      menuItems,
      stage,
      handleEditSelected,
      comment,
      chooseAutonomyForConfirmation,
      setComment,
      setHighlight,
    ]
  );

  // Canonical menu-list selection for the choose-option menu (wraparound
  // arrows, Enter selects, Esc cancels, printed 1-N numbers quick-select).
  // Char keys stay off: they would fire while the comment TextInput owns
  // input, and the old handler had no j/k/q bindings.
  const { selectedIndex, selectKey, hoverRow, pressRow } =
    useMenuListSelection<MenuItem>({
      rows: menuItems,
      rowKey: (item) => item.action,
      anchorKey: highlight,
      onIndexChange: (index) => {
        if (answeredRef.current) return;
        setHighlight(menuItems[index]?.action);
      },
      wrapAround: true,
      onSelect: (_item, index) => handleSelect(index),
      onCancel,
      onAdditionalKey: (event) => {
        const index = quickSelectIndex(event, menuItems.length);
        if (index === undefined) return false;
        handleSelect(index);
        return true;
      },
      enableCharKeys: false,
      isActive: isFocused && stage === ConfirmationStage.ChooseOption,
    });
  selectKeyRef.current = selectKey;

  // Canonical menu-list selection for the autonomy picker, re-anchored to the
  // clamped current level every time it opens (epoch).
  const {
    selectedIndex: autonomySelectedIndex,
    hoverRow: hoverAutonomyRow,
    pressRow: pressAutonomyRow,
  } = useMenuListSelection<AutonomyMenuItem>({
    rows: autonomyMenuItems,
    rowKey: (item) => item.level,
    epoch: autonomyEpoch,
    anchorKey: clampAutonomyLevelToMax(
      selectedAutonomyLevel,
      maxAllowedAutonomyLevel
    ),
    wrapAround: true,
    onSelect: (item) => confirmWithAutonomyLevel(item.level),
    onCancel: () => {
      if (answeredRef.current) return;
      setStage(
        pendingAutonomyConfirmationRef.current?.returnStage ??
          ConfirmationStage.ChooseOption
      );
      pendingAutonomyConfirmationRef.current = null;
    },
    onAdditionalKey: (event) => {
      const index = quickSelectIndex(event, autonomyMenuItems.length);
      if (index === undefined) return false;
      confirmWithAutonomyLevel(autonomyMenuItems[index].level);
      return true;
    },
    enableCharKeys: false,
    isActive: isFocused && stage === ConfirmationStage.ChooseAutonomy,
  });

  const handleEditingBack = useCallback(() => {
    void cleanupEditTempDir();
    editAutonomyLevelRef.current = null;
    onEditorGuidance?.(null);
    setEditError(null);
    selectKey(SpecModeAction.Edit);
    setStage(ConfirmationStage.ChooseOption);
  }, [cleanupEditTempDir, selectKey, onEditorGuidance]);

  const handleEditingDone = useCallback(async () => {
    const readContent = editReadContentRef.current;
    if (isOpeningEditor || editError || !editFilePath || !readContent) {
      return;
    }

    try {
      const finalEditedSpecContent = await readContent();
      await cleanupEditTempDir();
      confirmEditedSpecOrChooseAutonomy(finalEditedSpecContent);
    } catch (error) {
      setEditError(error instanceof Error ? error.message : String(error));
    }
  }, [
    cleanupEditTempDir,
    editError,
    editFilePath,
    isOpeningEditor,
    confirmEditedSpecOrChooseAutonomy,
  ]);

  const handleCommentSubmit = useCallback(
    (submittedComment?: string) => {
      const nextComment = submittedComment ?? comment;
      setComment(nextComment);
      chooseAutonomyForConfirmation({
        returnStage: ConfirmationStage.EnterComment,
        confirm: (level) =>
          onConfirm(
            getApprovalActionForAutonomyLevel(level),
            nextComment || undefined,
            undefined,
            undefined
          ),
      });
    },
    [chooseAutonomyForConfirmation, comment, onConfirm, setComment]
  );

  // Remaining bespoke keys. The two useMenuListSelection hooks above own
  // arrows/Enter/Escape/number keys for the choose-option and choose-autonomy
  // stages (Navigation layer); this handler keeps Tab reasoning-cycling
  // (every stage), Esc/Enter for the comment and editing stages, and the
  // ctrl-g edit shortcut.
  const handleInput = useCallback(
    (event: KeyPress) => {
      if (matchKeyboardChord(event, 'reasoning-cycle')) {
        onReasoningCycle?.();
        return;
      }
      if (answeredRef.current) return;

      // In enter-comment stage, only handle Esc to go back
      // TextInput handles all other input
      if (stage === ConfirmationStage.EnterComment) {
        if (matchKeyboardChord(event, 'escape')) {
          setComment(undefined);
          setHighlight(undefined);
          selectKey(null);
          setStage(ConfirmationStage.ChooseOption);
        }
        return;
      }

      if (stage === ConfirmationStage.Editing) {
        if (matchKeyboardChord(event, 'escape')) {
          handleEditingBack();
          return;
        }
        if (matchKeyboardChord(event, 'enter')) {
          void handleEditingDone();
          return;
        }
        return;
      }

      // ctrl-g shortcut for Edit plan and continue (only in choose-option stage)
      if (
        stage === ConfirmationStage.ChooseOption &&
        isCtrlLetter(event, 'g')
      ) {
        const editIndex = menuItems.findIndex(
          (item) => item.action === SpecModeAction.Edit
        );
        if (editIndex >= 0) {
          selectKey(SpecModeAction.Edit);
          handleSelect(editIndex);
        }
      }
    },
    [
      stage,
      menuItems,
      handleSelect,
      handleEditingDone,
      handleEditingBack,
      onReasoningCycle,
      selectKey,
      setComment,
      setHighlight,
    ]
  );

  useKeypressHandler(handleInput, { isActive: isFocused });

  const { width: terminalWidth } = useTerminalDimensions();
  const safeWidth = Math.min(width, terminalWidth) - 2;
  const commentLabel = t('common:specModeConfirmation.commentLabel');

  const editorSuffix =
    editorSource === 'IDE' ? editor : `${editor} via ${editorSource}`;
  // Tab cycles the reasoning only where the surface hands it the key.
  const reasoningHint = onReasoningCycle ? ' · Tab reasoning' : '';

  return (
    <Box flexDirection="column" width={safeWidth} paddingLeft={1}>
      <Box paddingLeft={3} marginBottom={1}>
        <Text color={COLORS.spec}>
          {t('common:specModeConfirmation.willSaveTo', {
            path:
              actualSpecPath || t('common:specModeConfirmation.calculating'),
          })}
        </Text>
      </Box>

      <MenuContainer
        width={safeWidth}
        helpText={
          stage === ConfirmationStage.EnterComment
            ? onReasoningCycle
              ? t('common:specModeConfirmation.helpComment')
              : t('common:specModeConfirmation.helpCommentNoReasoning')
            : stage === ConfirmationStage.Editing
              ? `↵ done${reasoningHint} · Esc back`
              : stage === ConfirmationStage.ChooseAutonomy
                ? `↑↓ navigate · 1-${autonomyMenuItems.length} select · Enter select${reasoningHint} · Esc back`
                : `↑↓ navigate · 1-${menuItems.length} select · Enter select${reasoningHint} · Esc cancel`
        }
        showDefaultHelp={false}
        marginTop={0}
      >
        <Box flexDirection="column">
          {stage === ConfirmationStage.EnterComment ? (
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
                  'common:specModeConfirmation.commentPlaceholder'
                )}
              />
            </Box>
          ) : stage === ConfirmationStage.Editing ? (
            <Text color={editError ? COLORS.error : COLORS.text.secondary}>
              {editError
                ? t('common:specModeConfirmation.editorError', {
                    error: editError,
                  })
                : isOpeningEditor
                  ? t('common:specModeConfirmation.openingEditor')
                  : t('common:specModeConfirmation.saveAndCloseEditor', {
                      filePath: editFilePath ?? '',
                    })}
            </Text>
          ) : stage === ConfirmationStage.ChooseAutonomy ? (
            <Box flexDirection="column">
              {autonomyMenuItems.map((item, index) => {
                const isSelected = index === autonomySelectedIndex;

                return (
                  <MouseTargetBox
                    key={item.level}
                    onPress={
                      pressAutonomyRow && (() => pressAutonomyRow(index))
                    }
                    onHover={() => hoverAutonomyRow(index)}
                  >
                    <Text
                      color={
                        isSelected ? COLORS.text.primary : COLORS.text.muted
                      }
                      bold={isSelected}
                    >
                      {index + 1}. {item.label}
                    </Text>
                  </MouseTargetBox>
                );
              })}
            </Box>
          ) : (
            <Box flexDirection="column">
              {comment && (
                <Box marginBottom={1}>
                  <Text color={COLORS.text.muted}>
                    {t('common:specModeConfirmation.commentLabel')}
                  </Text>
                  <Text color={COLORS.text.secondary}>{comment}</Text>
                </Box>
              )}
              {menuItems.map((item, index) => {
                const isSelected = index === selectedIndex;
                const isEditOption = item.action === SpecModeAction.Edit;

                return (
                  <MouseTargetBox
                    key={item.action}
                    onPress={pressRow && (() => pressRow(index))}
                    onHover={() => hoverRow(index)}
                  >
                    <Text
                      color={
                        isSelected ? COLORS.text.primary : COLORS.text.muted
                      }
                      bold={isSelected}
                    >
                      {index + 1}. {item.label}
                      {isEditOption && (
                        <Text color={COLORS.text.muted}> ({editorSuffix})</Text>
                      )}
                    </Text>
                  </MouseTargetBox>
                );
              })}
            </Box>
          )}
        </Box>
      </MenuContainer>
      {ctrlCPressed && (
        <Box paddingLeft={2}>
          <Text color={COLORS.text.muted}>
            {t('common:process.ctrlCToExit').trim()}
          </Text>
        </Box>
      )}
    </Box>
  );
}
