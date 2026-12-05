import { Box, Text } from 'ink';
import { useCallback } from 'react';

import { logException, logInfo } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import { FolderTrustPromptState } from '@/components/enums';
import { KeypressLayer } from '@/contexts/enums';
import { useDoubleCtrlCExit } from '@/hooks/useDoubleCtrlCExit';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import { NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { exitByUser } from '@/utils/exitWithCode';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { recordStartupMilestone } from '@/utils/startupLatency';
import { wrapTerminalText } from '@/utils/terminalSegments';

/** Columns the frame takes from the title and the folder: border and padding. */
const FRAME_COLUMNS = 4;

/** Rows the frame's two borders take. */
const FRAME_ROWS = 2;

/** Columns the cursor takes in front of a choice. */
const CURSOR_COLUMNS = 2;

interface FolderTrustPromptProps {
  width: number;
  folderPath: string;
  onTrust: () => void;
  /**
   * Target directory to persist trust for. Defaults to the current folder's
   * trust root (startup gate). Provided by the mid-session /cwd gate so the
   * decision is recorded for the folder being switched into.
   */
  trustTargetPath?: string;
  /**
   * What declining does: `exit` terminates the process (startup gate, where
   * continuing would run untrusted config), `cancel` aborts the in-progress
   * action and returns control to the session (mid-session /cwd gate).
   */
  declineBehavior?: 'exit' | 'cancel';
  /** Invoked when the user declines in `cancel` mode. */
  onCancel?: () => void;
  /**
   * The most rows the prompt may take, when its host bounds them. The
   * folder and the choices come first: fewer rows than a row of the folder
   * over the choices draw nothing and take no answer. The frame shows when
   * its borders fit around that, the title when a row is left for the folder
   * beside it. A folder too long for its rows is cut on its last row, which
   * keeps the folder's end, and the rows that only space the prompt out, the
   * key hint and the blank rows above it and above the retry line, show once
   * those have theirs.
   */
  maxRows?: number;
  /**
   * Where the prompt stands. The caller keeps it: a prompt in a pane can
   * lose the screen to another pane and come back, and it must come back as
   * it was left, with Enter confirming the choice the cursor was on and a
   * save in flight still taking no answer.
   */
  state: FolderTrustPromptState;
  onStateChange: (state: FolderTrustPromptState) => void;
}

/**
 * Gate asking the user to confirm they trust a folder before any
 * project-sourced MCP servers or hooks are allowed to load (CLI-897). Used
 * both as the startup gate (declining exits) and the mid-session /cwd gate
 * (declining cancels the cwd change).
 */
export function FolderTrustPrompt({
  width,
  folderPath,
  onTrust,
  trustTargetPath,
  declineBehavior = 'exit',
  onCancel,
  maxRows = Number.POSITIVE_INFINITY,
  state,
  onStateChange,
}: FolderTrustPromptProps) {
  const declineSelected = state === FolderTrustPromptState.DeclineSelected;
  const asking =
    declineSelected || state === FolderTrustPromptState.TrustSelected;

  // Paths are attacker-influenced (a cloned repo controls its directory
  // names); strip control/escape sequences so they cannot spoof this prompt.
  const safeFolderPath = sanitizeTerminalDisplayText(folderPath, {
    stripSgr: true,
  });

  // Each line is wrapped here and drawn as the rows it wrapped to, so the
  // rows counted are the rows drawn. An estimate of how the renderer wraps a
  // line can come out a row short, and that row is the folder's last.
  const rowsOf = (line: string, columns: number) =>
    wrapTextToPhysicalRows(line, Math.max(columns, 1));
  const framedWidth = width - FRAME_COLUMNS;
  const labelWidth = width - CURSOR_COLUMNS;
  const title = rowsOf(getI18n().t('common:folderTrust.title'), framedWidth);
  const hint = rowsOf(
    getI18n().t(
      declineBehavior === 'cancel'
        ? 'common:folderTrust.navigationHintCancel'
        : 'common:folderTrust.navigationHint'
    ),
    width
  );
  const choices = [
    {
      rows: rowsOf(getI18n().t('common:folderTrust.yesTrust'), labelWidth),
      selected: !declineSelected,
    },
    {
      rows: rowsOf(
        getI18n().t(
          declineBehavior === 'cancel'
            ? 'common:folderTrust.noCancel'
            : 'common:folderTrust.noExit'
        ),
        labelWidth
      ),
      selected: declineSelected,
    },
  ];
  const saving = rowsOf(getI18n().t('common:folderTrust.saving'), width);
  const saveFailed = rowsOf(
    getI18n().t('common:folderTrust.saveFailed'),
    width
  );
  const retry = rowsOf(
    getI18n().t('common:folderTrust.pressEnterRetry'),
    width
  );
  let rowsUnderFrame = saveFailed.length + retry.length;
  if (asking) {
    rowsUnderFrame = choices[0].rows.length + choices[1].rows.length;
  } else if (state === FolderTrustPromptState.Saving) {
    rowsUnderFrame = saving.length;
  }
  const answerable = maxRows >= 1 + rowsUnderFrame;
  const framed = maxRows >= FRAME_ROWS + 1 + rowsUnderFrame;
  const titleShown = maxRows >= FRAME_ROWS + title.length + 1 + rowsUnderFrame;
  const rowsAboveFolder =
    (framed ? FRAME_ROWS : 0) + (titleShown ? title.length : 0);
  // Broken at the column, as a terminal breaks a path. The start says where
  // the folder is and the end tells it from its neighbours.
  const folder = wrapTerminalText(
    safeFolderPath,
    Math.max(framed ? framedWidth : width, 1),
    Math.max(maxRows - rowsAboveFolder - rowsUnderFrame, 1)
  );
  // The frame's borders, the title, the folder and the lines under the
  // frame, then the hint under its blank row.
  const spacedOut =
    maxRows >=
    rowsAboveFolder + folder.length + rowsUnderFrame + 1 + hint.length;

  useMountEffect(() => {
    if (declineBehavior === 'exit') {
      recordStartupMilestone('folder_trust_prompt');
    }
  });

  // Mid-session the app's System-layer handler already owns Ctrl+C; only the
  // startup gate renders before it exists.
  useDoubleCtrlCExit({ isActive: declineBehavior === 'exit' });

  const handleTrust = useCallback(async () => {
    onStateChange(FolderTrustPromptState.Saving);
    try {
      const folderTrustService = getFolderTrustService();
      if (trustTargetPath) {
        await folderTrustService.trustFolderForPath(trustTargetPath);
      } else {
        await folderTrustService.trustCurrentFolder();
      }
      logInfo('[FolderTrust] User trusted folder');
      onTrust();
    } catch (error) {
      logException(error, '[FolderTrust] Failed to persist trust decision');
      onStateChange(FolderTrustPromptState.Error);
    }
  }, [onStateChange, onTrust, trustTargetPath]);

  const handleDecline = useCallback(() => {
    if (declineBehavior === 'cancel') {
      logInfo('[FolderTrust] User declined folder trust, cancelling');
      onCancel?.();
      return;
    }
    logInfo('[FolderTrust] User declined folder trust, exiting');
    exitByUser(0);
  }, [declineBehavior, onCancel]);

  // The prompt is modal: every key but Ctrl+C stops here, so no handler
  // behind it (the app's Esc interrupt, its screen chords) acts while the
  // folder awaits a decision. Ctrl+C goes on to whichever exit handling is
  // live.
  useKeypressHandler(
    (event) => {
      if (matchKeyboardChord(event, 'ctrl-c')) {
        return false;
      }
      const char = plainChar(event);
      // Esc then Enter in one burst are the bytes of Alt+Enter, so a modified
      // Enter confirms nothing: a decline must not read as a grant.
      const enter = isKey(event, NamedKey.Return, {
        ctrl: false,
        altFamily: false,
      });
      if (state === FolderTrustPromptState.Error) {
        if (enter) {
          onStateChange(FolderTrustPromptState.TrustSelected);
        }
      } else if (asking) {
        if (char === '1' || char === 'y' || char === 'Y') {
          void handleTrust();
        } else if (char === '2' || char === 'n' || char === 'N') {
          handleDecline();
        } else if (
          isKey(event, NamedKey.UpArrow) ||
          isKey(event, NamedKey.DownArrow)
        ) {
          onStateChange(
            declineSelected
              ? FolderTrustPromptState.TrustSelected
              : FolderTrustPromptState.DeclineSelected
          );
        } else if (enter) {
          if (declineSelected) {
            handleDecline();
          } else {
            void handleTrust();
          }
        } else if (isKey(event, NamedKey.Escape)) {
          handleDecline();
        }
      }
      return true;
    },
    { layer: KeypressLayer.Overlay, isActive: answerable }
  );

  if (!answerable) {
    return null;
  }

  const folderRows = (
    <Box flexShrink={0}>
      <Text bold>{folder.join('\n')}</Text>
    </Box>
  );

  return (
    <Box flexDirection="column" width={width}>
      {framed ? (
        <Box
          borderStyle="round"
          borderColor={COLORS.border}
          paddingX={1}
          flexDirection="column"
          overflow="hidden"
        >
          <Box flexDirection="column" flexShrink={0}>
            {titleShown && (
              <Text bold color={COLORS.warning}>
                {title.join('\n')}
              </Text>
            )}
            {folderRows}
          </Box>
          {/* A short pane squeezes these rows out; the folder and the
              choices, which the decision needs, keep theirs. */}
          <Box flexDirection="column" overflow="hidden">
            <Box marginTop={1}>
              <Text>{getI18n().t('common:folderTrust.safetyCheck')}</Text>
            </Box>
            <Box marginTop={1}>
              <Text>{getI18n().t('common:folderTrust.accessDescription')}</Text>
            </Box>
          </Box>
        </Box>
      ) : (
        folderRows
      )}

      {asking && (
        <Box flexDirection="column" flexShrink={0}>
          {choices.map(({ rows, selected }) => {
            const color = selected ? COLORS.primary : undefined;
            return (
              <Box key={rows[0]}>
                <Box flexShrink={0}>
                  <Text color={color}>{selected ? '> ' : '  '}</Text>
                </Box>
                <Text color={color}>{rows.join('\n')}</Text>
              </Box>
            );
          })}
          {spacedOut ? (
            <Box marginTop={1}>
              <Text color={COLORS.text.muted}>{hint.join('\n')}</Text>
            </Box>
          ) : null}
        </Box>
      )}

      {state === FolderTrustPromptState.Saving && (
        <Box flexShrink={0}>
          <Text color={COLORS.text.muted}>{saving.join('\n')}</Text>
        </Box>
      )}

      {state === FolderTrustPromptState.Error && (
        <Box flexDirection="column" flexShrink={0}>
          <Text color={COLORS.error}>{saveFailed.join('\n')}</Text>
          <Box marginTop={spacedOut ? 1 : 0}>
            <Text color={COLORS.primary}>{retry.join('\n')}</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
