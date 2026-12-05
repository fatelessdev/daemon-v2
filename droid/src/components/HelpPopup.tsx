import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { SupportedLocale } from '@factory/i18n';

import { COLORS } from '@/components/chat/themedColors';
import { getDroidsViewHintKey } from '@/components/droids-view/utils';
import { HelpCtrlO } from '@/components/enums';
import { areMissionsHidden } from '@/feature-flags/service';
import {
  formatChordLabelForHelp,
  formatChordPairLabelForHelp,
  getKeyboardChords,
  terminalSendsTranscriptPagingKeys,
} from '@/keyboard/keyboardChords';
import { isDroidsViewEnabled } from '@/services/droids-view/droidState';
import { displayWidth as getDisplayWidth } from '@/utils/displayWidth';
import { isWindowsLike } from '@/utils/isWsl';
import { isTwoLevelTranscriptEnabled } from '@/utils/transcriptView';

import type React from 'react';

interface HelpPopupProps {
  interactionMode?: DroidInteractionMode;
  autonomyLevel?: AutonomyLevel;
  width?: number;
  /** Whether the composer behind the popup binds Ctrl+S to the stash */
  canStashDraft?: boolean;
  /** What Ctrl+O does where Help opened. */
  ctrlO?: HelpCtrlO;
  /**
   * The transcript behind the popup takes the shared transcript keys of
   * `handleTranscriptKey`, Ctrl+Home/End among them.
   */
  transcriptKeys?: boolean;
  /** Opened from Workstream Control, where Tab and Shift+Tab walk its tabs. */
  workstreamControl?: boolean;
}

const isWindows = isWindowsLike();

const CTRL_O_ROW = {
  [HelpCtrlO.ChatLevels]: 'keybindings.expandedView',
  [HelpCtrlO.Folds]: 'keybindings.fullscreenToolOutput',
  [HelpCtrlO.Detailed]: 'keybindings.toggleDetailedView',
} as const satisfies Record<HelpCtrlO, string>;

const CTRL_O_TIP = {
  [HelpCtrlO.ChatLevels]: 'gettingStarted.tip4TwoLevel',
  [HelpCtrlO.Folds]: 'gettingStarted.tip4Fullscreen',
  [HelpCtrlO.Detailed]: 'gettingStarted.tip4',
} as const satisfies Record<HelpCtrlO, string>;

// Preferred width of the keyboard-shortcuts column. In the single-column
// (narrow) layout it is clamped to the available terminal width so the
// bordered sections never overflow horizontally; the caller is expected to
// wrap the popup in a scrollable viewport so nothing is hidden by height.
const SHORTCUTS_PANEL_WIDTH = 56;
// At/above this width the popup uses a two-column layout; below it everything
// stacks vertically into a single column.
const WIDE_THRESHOLD = 110;

interface KeyBindingRowProps {
  description: string;
  keys: string;
}

function KeyBindingRow({ description, keys }: KeyBindingRowProps) {
  return (
    <Box justifyContent="space-between" width="100%">
      <Box flexShrink={1} marginRight={2}>
        <Text color={COLORS.text.muted} wrap="wrap">
          {description}
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Text color={COLORS.primary}>{keys}</Text>
      </Box>
    </Box>
  );
}

interface ModeRowProps {
  label: string;
  desc: string;
  active: boolean;
  color: string;
  labelColor?: string;
}

function ModeRow({ label, desc, active, color, labelColor }: ModeRowProps) {
  const labelMinWidth = Math.max(18, getDisplayWidth(label) + 2);
  const resolvedLabelColor = labelColor ?? (active ? color : COLORS.text.muted);
  return (
    <Box width="100%">
      <Box width={labelMinWidth} flexShrink={0}>
        <Text color={resolvedLabelColor}>{label}</Text>
      </Box>
      <Text color={COLORS.primary} wrap="wrap">
        {desc}
      </Text>
    </Box>
  );
}

function NoteRow({ text }: { text: string }) {
  return (
    <Box width="100%">
      <Text color={COLORS.text.muted} wrap="wrap">
        {'• '}
        {text}
      </Text>
    </Box>
  );
}

function HelpSection({
  title,
  headerRight,
  children,
}: {
  title: string;
  headerRight?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Box
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={1}
      paddingY={0}
      flexDirection="column"
    >
      <Box paddingLeft={1} justifyContent="space-between">
        <Text bold>{title}</Text>
        {headerRight}
      </Box>
      <Box flexDirection="column" paddingLeft={1}>
        {children}
      </Box>
    </Box>
  );
}

function RecommendedWorkflowRow({
  label,
  value,
  labelColor,
}: {
  label: string;
  value: string;
  labelColor?: string;
}) {
  return (
    <Box width="100%">
      <Box flexShrink={0} minWidth={14}>
        <Text color={labelColor ?? COLORS.text.muted} bold>
          {label}
        </Text>
      </Box>
      <Text color={COLORS.text.muted}>{value}</Text>
    </Box>
  );
}

function ModesBox({
  interactionMode,
}: {
  interactionMode: DroidInteractionMode;
}) {
  const { t } = useTranslation('common');
  return (
    <HelpSection
      title={t('helpSections.modes')}
      headerRight={
        <Text color={COLORS.text.muted}>
          {t('common:helpPopup.shiftTabHint')}
        </Text>
      }
    >
      <ModeRow
        label={t('modes.auto')}
        desc={t('modeDescriptions.auto')}
        active={interactionMode === DroidInteractionMode.Auto}
        color={COLORS.primary}
      />
      <ModeRow
        label={t('modes.spec')}
        desc={t('modeDescriptions.spec')}
        active={interactionMode === DroidInteractionMode.Spec}
        color={COLORS.spec}
      />
      {areMissionsHidden() ? null : (
        <ModeRow
          label={t('modes.mission')}
          desc={t('modeDescriptions.mission')}
          active={interactionMode === DroidInteractionMode.Mission}
          color={COLORS.agi}
          labelColor={COLORS.agi}
        />
      )}
    </HelpSection>
  );
}

function AutonomyBox({ autonomyLevel }: { autonomyLevel: AutonomyLevel }) {
  const { t } = useTranslation('common');
  return (
    <HelpSection
      title={t('helpSections.autonomyLevels')}
      headerRight={
        <Text color={COLORS.text.muted}>{t('common:helpPopup.ctrlLHint')}</Text>
      }
    >
      <ModeRow
        label={t('autonomyLevels.off')}
        desc={t('autonomyDescriptions.off')}
        active={autonomyLevel === AutonomyLevel.Off}
        color={COLORS.primary}
      />
      <ModeRow
        label={t('autonomyLevels.low')}
        desc={t('autonomyDescriptions.low')}
        active={autonomyLevel === AutonomyLevel.Low}
        color={COLORS.highlight}
      />
      <ModeRow
        label={t('autonomyLevels.medium')}
        desc={t('autonomyDescriptions.medium')}
        active={autonomyLevel === AutonomyLevel.Medium}
        color={COLORS.highlight}
      />
      <ModeRow
        label={t('autonomyLevels.high')}
        desc={t('autonomyDescriptions.high')}
        active={autonomyLevel === AutonomyLevel.High}
        color={COLORS.highlight}
      />
    </HelpSection>
  );
}

function GettingStartedGuide({
  width,
  ctrlO,
  workstreamControl,
}: {
  width?: number;
  ctrlO: HelpCtrlO;
  /**
   * Workstream sessions have no Spec mode, and Workstream Control takes Tab
   * and Shift+Tab: the guide skips picking a mode and names no Tab key.
   */
  workstreamControl: boolean;
}) {
  const { t } = useTranslation('common');

  return (
    <Box flexDirection="column" width={width}>
      <Box
        borderStyle="round"
        borderColor={COLORS.primary}
        paddingX={1}
        paddingY={0}
        flexDirection="column"
      >
        <Box paddingLeft={1} flexDirection="column">
          <Text bold color={COLORS.primary}>
            {t('gettingStarted.title')}
          </Text>
          <Text color={COLORS.primary}>{t('gettingStarted.docsLink')}</Text>
        </Box>

        <Box paddingLeft={1} flexDirection="column" marginTop={1}>
          <Text bold color={COLORS.highlight}>
            {t('gettingStarted.step1Title')}
          </Text>
          <Text color={COLORS.text.muted}>{t('gettingStarted.step1Desc')}</Text>
        </Box>

        {workstreamControl ? null : (
          <Box paddingLeft={1} flexDirection="column">
            <Text bold color={COLORS.highlight}>
              {t('gettingStarted.step2Title')}
            </Text>
            <Text color={COLORS.text.muted}>
              {t('gettingStarted.step2Line1')}
            </Text>
            <Text color={COLORS.text.muted}>
              {t('gettingStarted.step2Line2')}
            </Text>
            <Text bold color={COLORS.spec}>
              {t('gettingStarted.step2Hint')}
            </Text>
          </Box>
        )}

        <Box paddingLeft={1} flexDirection="column">
          <Text bold color={COLORS.highlight}>
            {t(
              workstreamControl
                ? 'gettingStarted.workstreamStep2Title'
                : 'gettingStarted.step3Title'
            )}
          </Text>
          <Text color={COLORS.text.muted}>
            {t('gettingStarted.step3Line1')}
          </Text>
          <Text color={COLORS.text.muted}>
            {t('gettingStarted.step3Line2')}
          </Text>
          <Text color={COLORS.text.muted}>
            {t('gettingStarted.step3Line3')}
          </Text>
        </Box>

        <Box paddingLeft={1} flexDirection="column">
          <Text bold color={COLORS.highlight}>
            {t(
              workstreamControl
                ? 'gettingStarted.workstreamStep3Title'
                : 'gettingStarted.step4Title'
            )}
          </Text>
          <Text color={COLORS.text.muted}>{t('gettingStarted.step4Desc')}</Text>
        </Box>

        <Box paddingLeft={1} flexDirection="column">
          <Text bold color={COLORS.highlight}>
            {t(
              workstreamControl
                ? 'gettingStarted.workstreamStep4Title'
                : 'gettingStarted.step5Title'
            )}
          </Text>
          <Text color={COLORS.text.muted}>
            {t('gettingStarted.step5Line1')}
          </Text>
          <Text color={COLORS.text.muted}>
            {t('gettingStarted.step5Line2')}
          </Text>
        </Box>
      </Box>

      <Box
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={1}
        paddingY={0}
        flexDirection="column"
      >
        <Box paddingLeft={1}>
          <Text bold>{t('gettingStarted.workflowTitle')}</Text>
        </Box>
        <Box paddingLeft={1} flexDirection="column">
          <RecommendedWorkflowRow
            label={t('gettingStarted.workflowComplexLabel')}
            value={t('gettingStarted.workflowComplexValue')}
            labelColor={COLORS.highlight}
          />
          <RecommendedWorkflowRow
            label={t('gettingStarted.workflowQuickLabel')}
            value={t('gettingStarted.workflowQuickValue')}
            labelColor={COLORS.highlight}
          />
          {workstreamControl ? null : (
            <RecommendedWorkflowRow
              label={t('gettingStarted.workflowBudgetLabel')}
              value={t('gettingStarted.workflowBudgetValue')}
              labelColor={COLORS.highlight}
            />
          )}
        </Box>
        {workstreamControl ? null : (
          <Box paddingLeft={1} marginTop={1} flexDirection="column">
            <Text color={COLORS.text.muted}>
              {t('gettingStarted.workflowHint')}
            </Text>
          </Box>
        )}
      </Box>

      <HelpSection title={t('gettingStarted.tipsTitle')}>
        <NoteRow text={t('gettingStarted.tip1')} />
        <NoteRow text={t('gettingStarted.tip2')} />
        <NoteRow text={t('gettingStarted.tip3')} />
        <NoteRow text={t(CTRL_O_TIP[ctrlO])} />
        <NoteRow text={t('gettingStarted.tip5')} />
      </HelpSection>
    </Box>
  );
}

function ShortcutsPanel({
  interactionMode,
  autonomyLevel,
  isJapanese,
  width,
  canStashDraft,
  ctrlO,
  transcriptKeys,
  workstreamControl,
}: {
  interactionMode: DroidInteractionMode;
  autonomyLevel: AutonomyLevel;
  isJapanese: boolean;
  width: number;
  canStashDraft: boolean;
  ctrlO: HelpCtrlO;
  transcriptKeys: boolean;
  workstreamControl: boolean;
}) {
  const { t } = useTranslation('common');
  const pagingKeys = transcriptKeys && terminalSendsTranscriptPagingKeys();

  return (
    <Box flexDirection="column" width={width}>
      {workstreamControl ? (
        <HelpSection title={t('helpSections.workstreamControl')}>
          <KeyBindingRow
            description={t('keybindings.workstreamTabWalk')}
            keys="Tab / Shift + Tab"
          />
          <KeyBindingRow
            description={t('keybindings.workstreamSidebar')}
            keys={formatChordLabelForHelp(
              getKeyboardChords().workstreamSidebarToggle.label
            )}
          />
          <KeyBindingRow
            description={t('keybindings.workstreamCloseTab')}
            keys="Ctrl + W"
          />
          {isDroidsViewEnabled() ? (
            <KeyBindingRow
              description={t('keybindings.workstreamDroidsView')}
              keys={getDroidsViewHintKey(true, formatChordLabelForHelp)}
            />
          ) : null}
        </HelpSection>
      ) : null}
      <HelpSection title={t('helpSections.basics')}>
        <KeyBindingRow description={t('keybindings.sendSteer')} keys="Enter" />
        <KeyBindingRow
          description={t('keybindings.queue')}
          keys="Ctrl + Enter"
        />
        <KeyBindingRow
          description={t('keybindings.newLine')}
          keys={'\\ + Enter'}
        />
        <KeyBindingRow
          description={t('keybindings.pasteImage')}
          keys={isWindows ? 'Ctrl + V' : 'Ctrl/Cmd + V'}
        />
        <KeyBindingRow
          description={t('keybindings.clearInput')}
          keys="Double Esc / Ctrl+C"
        />
        {canStashDraft ? (
          <KeyBindingRow
            description={t('keybindings.stashDraft')}
            keys="Ctrl + S"
          />
        ) : null}
        <KeyBindingRow
          description={t('keybindings.rewind')}
          keys="Double Esc (input empty)"
        />
        <KeyBindingRow description={t('keybindings.cancelExit')} keys="Esc" />
        <KeyBindingRow
          description={t('keybindings.historyNavigation')}
          keys="↑/↓"
        />
      </HelpSection>

      <HelpSection title={t('helpSections.shortcuts')}>
        <KeyBindingRow description={t('keybindings.filePaths')} keys="@" />
        <KeyBindingRow description={t('keybindings.commandsMenu')} keys="/" />
        <KeyBindingRow description={t('keybindings.toggleBash')} keys="!" />
        {workstreamControl ? null : (
          <>
            <KeyBindingRow
              description={t('keybindings.changeModes')}
              keys={isWindows ? 'Ctrl + T' : 'Shift + Tab'}
            />
            <KeyBindingRow
              description={t('keybindings.cycleReasoning')}
              keys="Tab"
            />
          </>
        )}
        <KeyBindingRow
          description={t('keybindings.cycleModel')}
          keys="Ctrl + N"
        />
        <KeyBindingRow description={t(CTRL_O_ROW[ctrlO])} keys="Ctrl + O" />
        <KeyBindingRow
          description={t('keybindings.togglePlanScreen')}
          keys="Alt/Option + P"
        />
        <KeyBindingRow
          description={t('keybindings.editInEditor')}
          keys="Ctrl + P"
        />
        {isDroidsViewEnabled() ? (
          <KeyBindingRow
            description={t('keybindings.openDroidsView')}
            keys={formatChordLabelForHelp(
              getKeyboardChords().droidsViewToggle.label
            )}
          />
        ) : null}
        <KeyBindingRow
          description={t('keybindings.copyInput')}
          keys="Ctrl + Shift + C"
        />
        <KeyBindingRow
          description={t('keybindings.toggleAutoCompact')}
          keys="Alt/Option + X"
        />
        <KeyBindingRow
          description={t(
            transcriptKeys
              ? 'keybindings.transcriptScrollLine'
              : 'keybindings.transcriptHistoryPage'
          )}
          keys="Alt/Option + ↑/↓"
        />
        {pagingKeys ? (
          <KeyBindingRow
            description={t('keybindings.transcriptScrollPage')}
            keys="PgUp/PgDn"
          />
        ) : null}
        <KeyBindingRow
          description={t('keybindings.transcriptScrollUserTurn')}
          keys="Alt + PgUp/PgDn"
        />
        {pagingKeys ? (
          <KeyBindingRow
            description={t('keybindings.transcriptJumpEnds')}
            keys={formatChordPairLabelForHelp(
              getKeyboardChords().transcriptJumpOldest.label,
              getKeyboardChords().transcriptJumpNewest.label
            )}
          />
        ) : null}
        {transcriptKeys ? (
          <KeyBindingRow
            description={t('keybindings.transcriptJumpOldestNewest')}
            keys="Ctrl + Home/End"
          />
        ) : null}
        {pagingKeys ? (
          <KeyBindingRow
            description={t('keybindings.transcriptJumpNewest')}
            keys="End"
          />
        ) : null}
      </HelpSection>

      <HelpSection title={t('helpSections.navigation')}>
        <KeyBindingRow
          description={t('keybindings.jumpToLineStartEnd')}
          keys={isWindows ? 'Home/End' : 'Cmd + ←/→'}
        />
        <KeyBindingRow
          description={t('keybindings.deleteWord')}
          keys={isWindows ? 'Ctrl / Alt + Backspace' : 'Option + Delete'}
        />
        <KeyBindingRow
          description={t('keybindings.deleteLine')}
          keys={isWindows ? 'Ctrl + U' : 'Cmd + Delete'}
        />
      </HelpSection>

      {workstreamControl ? null : (
        <ModesBox interactionMode={interactionMode} />
      )}
      <AutonomyBox autonomyLevel={autonomyLevel} />

      {/* JIS Keyboard & IME Notes — shown only for Japanese locale */}
      {isJapanese && (
        <HelpSection title={t('helpSections.jisKeyboardNotes')}>
          <NoteRow text={t('jisNotes.ctrlShortcutsBypassIme')} />
          <NoteRow text={t('jisNotes.backslashPosition')} />
          <NoteRow text={t('jisNotes.bracketPositions')} />
          <NoteRow text={t('jisNotes.imeCompositionNote')} />
          <NoteRow text={t('jisNotes.escDismissesIme')} />
        </HelpSection>
      )}
    </Box>
  );
}

/**
 * The columns Help draws in when offered `available`: all of them in its two
 * columns, else only the shortcuts column's.
 */
export function getHelpPopupWidth(available: number): number {
  return available >= WIDE_THRESHOLD
    ? available
    : Math.min(SHORTCUTS_PANEL_WIDTH, available);
}

export function HelpPopup({
  interactionMode = DroidInteractionMode.Auto,
  autonomyLevel = AutonomyLevel.Off,
  width,
  canStashDraft = false,
  ctrlO = HelpCtrlO.ChatLevels,
  transcriptKeys = ctrlO === HelpCtrlO.Folds,
  workstreamControl = false,
}: HelpPopupProps) {
  const { i18n } = useTranslation('common');
  // Without the two-level transcript, the chat's Ctrl+O opens the detailed one at once.
  const shownCtrlO =
    ctrlO === HelpCtrlO.ChatLevels && !isTwoLevelTranscriptEnabled()
      ? HelpCtrlO.Detailed
      : ctrlO;
  const isJapanese = i18n.language === SupportedLocale.Japanese;

  const isWide = (width ?? 0) >= WIDE_THRESHOLD;

  // Two-column layout on wide terminals: shortcuts on the left, the getting
  // started guide on the right. All sections are always rendered; a scrollable
  // viewport around the popup keeps everything reachable regardless of height.
  if (isWide) {
    return (
      <Box flexDirection="row" width={width}>
        <Box flexShrink={0}>
          <ShortcutsPanel
            interactionMode={interactionMode}
            autonomyLevel={autonomyLevel}
            isJapanese={isJapanese}
            width={SHORTCUTS_PANEL_WIDTH}
            canStashDraft={canStashDraft}
            ctrlO={shownCtrlO}
            transcriptKeys={transcriptKeys}
            workstreamControl={workstreamControl}
          />
        </Box>
        <Box flexGrow={1} marginLeft={1}>
          <GettingStartedGuide
            ctrlO={shownCtrlO}
            workstreamControl={workstreamControl}
          />
        </Box>
      </Box>
    );
  }

  // Single-column layout: stack everything vertically and clamp the shortcuts
  // panel to the terminal width so its bordered sections never overflow.
  const panelWidth = width
    ? Math.min(SHORTCUTS_PANEL_WIDTH, width)
    : SHORTCUTS_PANEL_WIDTH;

  return (
    <Box flexDirection="column" width={width}>
      <ShortcutsPanel
        interactionMode={interactionMode}
        autonomyLevel={autonomyLevel}
        isJapanese={isJapanese}
        width={panelWidth}
        canStashDraft={canStashDraft}
        ctrlO={shownCtrlO}
        transcriptKeys={transcriptKeys}
        workstreamControl={workstreamControl}
      />
      <GettingStartedGuide
        width={width}
        ctrlO={shownCtrlO}
        workstreamControl={workstreamControl}
      />
    </Box>
  );
}
