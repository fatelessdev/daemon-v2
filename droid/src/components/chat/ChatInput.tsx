/**
 * Multi-line chat input with cursor navigation
 */

import { Box, Text } from 'ink';
import PropTypes from 'prop-types';
import React, {
  useState,
  useCallback,
  useMemo,
  useRef,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { MissionV2SessionKind } from '@factory/common/session';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import { logException } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import { getAgentEffectivenessReportVisibility } from '@/commands/agentEffectivenessReportVisibility';
import { ensureSlashCommandsReady } from '@/commands/commandCatalog';
import {
  getSlashCommandCatalogSnapshot,
  subscribeSlashCommandCatalog,
} from '@/commands/commandCatalogSnapshot';
import { isCliSurfaceAvailable } from '@/commands/deploymentAvailability';
import { isSlashCommandInput } from '@/commands/parseCommandText';
import { commandRegistry } from '@/commands/registry';
import {
  isCustomSlashCommand,
  isSkillSlashCommand,
  orderSlashCommandsForMenu,
} from '@/commands/slashCommandMenuGroups';
import { type SlashCommandMenuGroupBlock } from '@/commands/types';
import {
  filterVisibleSlashCommands,
  getTypedOutHiddenCommands,
} from '@/commands/visibility';
import { ChatFileSuggestions } from '@/components/chat/chat-file-suggestions';
import { CommandSuggestions } from '@/components/chat/CommandSuggestions';
import { DEFAULTS, PROMPT_TOKENS_PROP_TYPE } from '@/components/chat/constants';
import { PromptTokenKind } from '@/components/chat/enums';
import { ImageAttachment } from '@/components/chat/ImageAttachment';
import {
  clipPromptTokens,
  findPromptTokens,
  HighlightedText,
  promptTokenStyle,
  samePromptTokens,
} from '@/components/chat/promptTokenHighlight';
import { COLORS } from '@/components/chat/themedColors';
import {
  ChatInputProps,
  FileSuggestion,
  ChatInputApi,
  type PromptToken,
} from '@/components/chat/types';
import {
  measureRenderedInputRegion,
  resolveChatInputMaxVisibleRows,
  resolveInputFrameLayout,
} from '@/components/chat/viewportBudget';
import {
  toBufferColumn,
  toDisplayColumn,
} from '@/components/common/inputLayout';
import type { MouseTargetPoint } from '@/components/common/types';
import { useMouseTarget } from '@/components/common/useMouseTarget';
import { SelectableList } from '@/components/SelectableList';
import type { SelectableListItem } from '@/components/types';
// Keyboard-handling hook
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { useFeatureFlagValue } from '@/feature-flags/hooks';
import {
  condenseComposerPastes,
  expandComposerPastes,
  selectComposerBashMode,
  selectComposerPastes,
  toDraftRange,
  useComposerDraftField,
  useComposerStore,
} from '@/hooks/composerStore';
import type {
  ChatKeyboardSuggestionSelection,
  SentComposerText,
} from '@/hooks/types';
import { useChatKeyboardInput } from '@/hooks/useChatKeyboardInput';
import { useImageAttachments } from '@/hooks/useImageAttachments';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useRandomPlaceholder } from '@/hooks/useRandomPlaceholder';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { VimMode } from '@/keyboard/enums';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getHistoryService } from '@/services/HistoryService';
import type {
  ChatDraftAttachments,
  ChatSubmitOptions,
  UserMessageIds,
} from '@/types/types';
import {
  hasChatDraftAttachments,
  withDraftAttachmentFiles,
} from '@/utils/chatDraftAttachments';
import {
  extractSlashCommandToken,
  getSkillNames,
  matchSlashCommandToken,
} from '@/utils/commandMatching';
import {
  expandTabStops,
  displayWidth as getDisplayWidth,
  RowCutter,
} from '@/utils/displayWidth';
import {
  getQueryLengthBucket,
  getResultCountBucket,
  recordInputLatency,
} from '@/utils/inputLatencyMetrics';
import { isWindowsLike } from '@/utils/isWsl';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { recordStartupBoundary } from '@/utils/startupLatency';
import { canViewTokenUsage } from '@/utils/tokenUsageVisibility';

const EDITOR_INPUT_API_RETRY_COUNT = 20;
const EDITOR_INPUT_API_RETRY_DELAY_MS = 25;

// Pre-calculated static values for performance
const PROMPT_SYMBOLS = {
  normal: '> ',
  bash: ' ! ',
  executing: ' ⏳ ',
  continuation: '  ',
  spec: '> ',
} as const;

const BELOW_INPUT_HINT_SEPARATOR = ' · ';

const LINE_COLORS = {
  prompt: {
    normal: COLORS.primary,
    bash: COLORS.success,
  },
  text: {
    normal: COLORS.text.primary,
    muted: COLORS.text.muted,
  },
} as const;

/**
 * Whether submission reads a draft for @ tags: a prompt, or a command that
 * turns its text into one (a skill, a custom command, `/loop <prompt>`). A
 * shell command, and any other command, gets its text as typed. Read from
 * the sent text, since a collapsed paste can hold the command; the scanned
 * text reads as a command exactly when the sent text does, and only a
 * command's lookup needs the whole sent text (a long one names no command).
 */
function draftReadsTags(
  scanned: SentComposerText,
  pastes: ReadonlyMap<string, string>,
  isBashMode: boolean
): boolean {
  if (isBashMode) return false;
  if (!isSlashCommandInput(scanned.text)) return true;
  const commandText = expandComposerPastes(scanned.draft, pastes)
    .text.trim()
    .slice(1);
  return (
    !commandRegistry.getCommand(commandText) ||
    commandRegistry.hasDeferredPromptResolver(commandText)
  );
}

function renderableText(text: string): string {
  return sanitizeTerminalDisplayText(text, { stripSgr: true });
}

export async function waitForChatInputApi(
  inputApiRef: React.MutableRefObject<ChatInputApi | null>,
  {
    retryCount = EDITOR_INPUT_API_RETRY_COUNT,
    retryDelayMs = EDITOR_INPUT_API_RETRY_DELAY_MS,
  }: { retryCount?: number; retryDelayMs?: number } = {}
): Promise<ChatInputApi | null> {
  for (let attempt = 0; attempt < retryCount; attempt += 1) {
    if (inputApiRef.current) {
      return inputApiRef.current;
    }

    await new Promise((resolve) => {
      setTimeout(resolve, retryDelayMs);
    });
  }

  return inputApiRef.current;
}

/** `title` follows the label while both fit, and gives way to it otherwise. */
function buildModeBorderText(
  width: number,
  label: string,
  title?: string
): string {
  const boundedWidth = Math.max(1, Math.floor(width));
  if (boundedWidth === 1) return '╭';
  if (boundedWidth === 2) return '╭╮';

  const interiorWidth = boundedWidth - 2;
  const titledSegment = title ? `── ${label} · ${title} ` : undefined;
  const labelSegment =
    titledSegment && getDisplayWidth(titledSegment) <= interiorWidth
      ? titledSegment
      : `── ${label} `;
  if (getDisplayWidth(labelSegment) > interiorWidth) {
    return `╭${'─'.repeat(interiorWidth)}╮`;
  }

  return `╭${labelSegment}${'─'.repeat(
    interiorWidth - getDisplayWidth(labelSegment)
  )}╮`;
}

/**
 * While the agent is running, the below-input "Enter to steer · Ctrl+Enter to
 * queue" hint is suppressed for slash-command drafts that are NOT steer-or-queue
 * (architecture §8): immediate-, confirm-interrupt-, and idle-only-class
 * commands and unknown `/…` input all bypass the steer/queue message semantics.
 * Steer-or-queue commands keep the
 * hint. The classification is arg-dependent (`/loop <prose>` is steer-or-queue
 * while bare `/loop` is immediate), so it is resolved through the same
 * deferred-prompt resolver the busy-dispatch path uses, not a static map.
 */
export function shouldSuppressRunningSessionSteerHint({
  input,
  hasDeferredPromptResolver,
}: {
  input: string;
  hasDeferredPromptResolver: (commandText: string) => boolean;
}): boolean {
  const trimmed = input.trim();
  if (!isSlashCommandInput(trimmed)) {
    return false;
  }
  return !hasDeferredPromptResolver(trimmed.slice(1));
}

/**
 * Picks the sole occupant of the single row budgeted below the input, in
 * descending priority. The steer and editor hints are joined only while the
 * result still fits on one row; otherwise the editor hint wins, since the draft
 * is truncated right then. Italian already exceeds an 80-column terminal joined.
 */
export function resolveBelowInputRow({
  availableWidth,
  editorGuidance,
  editorOverflowHint,
  isDraftClipped,
  isSteerHintApplicable,
  steerHint,
}: {
  availableWidth: number;
  editorGuidance: string | null;
  editorOverflowHint: string;
  isDraftClipped: boolean;
  isSteerHintApplicable: boolean;
  steerHint: string;
}): string | undefined {
  if (editorGuidance) {
    return editorGuidance;
  }
  if (!isDraftClipped) {
    return isSteerHintApplicable ? steerHint : undefined;
  }
  if (!isSteerHintApplicable) {
    return editorOverflowHint;
  }
  const joined = `${steerHint}${BELOW_INPUT_HINT_SEPARATOR}${editorOverflowHint}`;
  return getDisplayWidth(joined) <= availableWidth
    ? joined
    : editorOverflowHint;
}

export function resolveChatInputDisplayPlaceholder({
  isBashExecuting,
  isSessionRunning,
  isBashMode,
  isFirstMessage,
  isSpecMode,
  isMissionMode,
  executingCommand,
  runningSessionHint,
  specPlaceholder,
  missionPlaceholder,
  missionV2Placeholder,
  placeholder,
  randomPlaceholder,
}: {
  isBashExecuting?: boolean;
  isSessionRunning?: boolean;
  isBashMode?: boolean;
  isFirstMessage?: boolean;
  isSpecMode?: boolean;
  isMissionMode?: boolean;
  executingCommand: string;
  runningSessionHint: string;
  specPlaceholder: string;
  missionPlaceholder: string;
  /** Names who a Missions 2.0 session's messages go to, in every turn. */
  missionV2Placeholder?: string;
  placeholder?: string;
  randomPlaceholder?: string;
}): string {
  if (isBashExecuting) {
    return executingCommand;
  }
  if (isSessionRunning && !isBashMode) {
    return runningSessionHint;
  }
  if (missionV2Placeholder && !isBashMode) {
    return missionV2Placeholder;
  }
  if (!isFirstMessage) {
    return placeholder ?? '';
  }
  if (isSpecMode) {
    return specPlaceholder;
  }
  if (isMissionMode) {
    return missionPlaceholder;
  }
  return placeholder || randomPlaceholder || '';
}

const ignorePress = () => {};

/** The prompt before an input's first row; Windows names the mode ahead of it. */
function getFirstLinePromptSymbol(
  isBashMode: boolean,
  isBashExecuting: boolean,
  hasWindowsModeLabel: boolean
): string {
  // Behind a Windows mode label, the label's `>` stands in for the shell's.
  if (hasWindowsModeLabel) return PROMPT_SYMBOLS.spec;
  if (isBashMode) {
    return isBashExecuting ? PROMPT_SYMBOLS.executing : PROMPT_SYMBOLS.bash;
  }
  return PROMPT_SYMBOLS.normal;
}

// Optimized cursor line component to minimize DOM operations
function CursorLineComponent({
  text,
  cursorCol,
  tokens,
  color,
  dim,
  isTerminalFocused,
  isFocused,
}: {
  text: string;
  cursorCol: number;
  tokens: readonly PromptToken[];
  color?: string;
  dim?: boolean;
  isTerminalFocused?: boolean;
  isFocused?: boolean;
}) {
  // When terminal or input is out of focus, just render the full text without cursor
  if (isTerminalFocused === false || isFocused === false) {
    return (
      <HighlightedText
        text={text}
        tokens={tokens}
        color={color}
        dim={dim || isFocused === false}
        formatSegment={renderableText}
      />
    );
  }

  const atCursor = text.charAt(cursorCol) || ' ';
  const cursorToken = tokens.find(
    ({ start, end }) => cursorCol >= start && cursorCol < end
  );

  return (
    <>
      <HighlightedText
        text={text.substring(0, cursorCol)}
        tokens={clipPromptTokens(tokens, 0, cursorCol)}
        color={color}
        dim={dim}
        formatSegment={renderableText}
      />
      <Text
        inverse
        color={cursorToken && promptTokenStyle(cursorToken.kind).color}
      >
        {renderableText(atCursor) || ' '}
      </Text>
      <HighlightedText
        text={text.substring(cursorCol + 1)}
        tokens={clipPromptTokens(tokens, cursorCol + 1, text.length)}
        color={color}
        dim={dim}
        formatSegment={renderableText}
      />
    </>
  );
}

CursorLineComponent.propTypes = {
  text: PropTypes.string.isRequired,
  cursorCol: PropTypes.number.isRequired,
  tokens: PROMPT_TOKENS_PROP_TYPE,
  color: PropTypes.string,
  dim: PropTypes.bool,
  isTerminalFocused: PropTypes.bool,
};

const CursorLine = React.memo(CursorLineComponent);
CursorLine.displayName = 'CursorLine';

interface InputLineProps {
  line: string;
  index: number;
  isCurrentLine: boolean;
  cursorCol: number;
  /** Prompt token spans, relative to this display line. */
  tokens: readonly PromptToken[];
  isEmpty: boolean;
  displayPlaceholder: string;
  isBashMode: boolean;
  isBashExecuting: boolean;
  stableKey: string;
  isTerminalFocused?: boolean;
  isFocused?: boolean;
  modeFrameColor?: string;
  modeLabel?: string;
  modePromptColor?: string;
  commandHints?: Record<string, string>;
}

// Optimized line component with React.memo to prevent unnecessary re-renders
function InputLineComponent({
  line,
  index,
  isCurrentLine,
  cursorCol,
  tokens,
  isEmpty,
  displayPlaceholder,
  isBashMode,
  isBashExecuting,
  stableKey,
  isTerminalFocused,
  isFocused,
  modeFrameColor,
  modeLabel,
  modePromptColor,
  commandHints,
}: InputLineProps) {
  const isWindows = isWindowsLike();
  const isFirstLine = index === 0;
  const commandHintText = isFirstLine
    ? commandHints?.[line.toLowerCase()]
    : undefined;
  const rawText = isEmpty && isFirstLine ? displayPlaceholder : line;
  // The row draws as sibling <Text> pieces cut at the cursor and prompt
  // tokens, and Ink expands a tab from the start of its own piece. Expanded
  // from the row's start here, tabs land on the stops the row was measured
  // with.
  const lineText = expandTabStops(rawText);
  const toShownOffset = (offset: number) =>
    lineText === rawText
      ? offset
      : expandTabStops(rawText.slice(0, offset)).length;

  // Pre-calculate colors and symbols
  const promptColor = isBashMode
    ? LINE_COLORS.prompt.bash
    : (modePromptColor ?? LINE_COLORS.prompt.normal);
  const isPlaceholder = isEmpty && isFirstLine;
  const lineTokens = isPlaceholder
    ? []
    : lineText === rawText
      ? tokens
      : tokens.map((token) => ({
          ...token,
          start: toShownOffset(token.start),
          end: toShownOffset(token.end),
        }));

  // A theme with no mode color hides the label.
  const hasWindowsModeLabel = Boolean(modeLabel && modeFrameColor && isWindows);
  const promptSymbol = isFirstLine
    ? getFirstLinePromptSymbol(isBashMode, isBashExecuting, hasWindowsModeLabel)
    : PROMPT_SYMBOLS.continuation;

  return (
    <Box key={stableKey} width="100%">
      {hasWindowsModeLabel && isFirstLine ? (
        <>
          <Text color={modeFrameColor}>{modeLabel} </Text>
          <Text color={promptColor}>{promptSymbol}</Text>
        </>
      ) : (
        <Text color={promptColor}>{promptSymbol}</Text>
      )}
      {!isCurrentLine ? (
        <HighlightedText
          text={lineText}
          tokens={lineTokens}
          dim={isPlaceholder || !isFocused}
          formatSegment={renderableText}
        />
      ) : (
        // Optimized cursor line rendering
        <CursorLine
          text={lineText}
          cursorCol={toShownOffset(cursorCol)}
          tokens={lineTokens}
          dim={isPlaceholder}
          isTerminalFocused={isTerminalFocused}
          isFocused={isFocused}
        />
      )}
      {commandHintText && isCurrentLine && (
        <Text color={COLORS.text.muted}>{commandHintText}</Text>
      )}
    </Box>
  );
}

InputLineComponent.propTypes = {
  line: PropTypes.string.isRequired,
  index: PropTypes.number.isRequired,
  isCurrentLine: PropTypes.bool.isRequired,
  cursorCol: PropTypes.number.isRequired,
  tokens: PROMPT_TOKENS_PROP_TYPE,
  isEmpty: PropTypes.bool.isRequired,
  displayPlaceholder: PropTypes.string.isRequired,
  isBashMode: PropTypes.bool.isRequired,
  isBashExecuting: PropTypes.bool.isRequired,
  stableKey: PropTypes.string.isRequired,
  isTerminalFocused: PropTypes.bool,
  modeFrameColor: PropTypes.string,
  modeLabel: PropTypes.string,
  modePromptColor: PropTypes.string,
  commandHints: PropTypes.objectOf(PropTypes.string),
};

const InputLine = React.memo(InputLineComponent, (prevProps, nextProps) => {
  // Custom comparison function for React.memo

  // For non-cursor lines, ignore cursorCol and cursor-specific props
  if (!prevProps.isCurrentLine && !nextProps.isCurrentLine) {
    return (
      prevProps.line === nextProps.line &&
      samePromptTokens(prevProps.tokens, nextProps.tokens) &&
      prevProps.index === nextProps.index &&
      prevProps.isCurrentLine === nextProps.isCurrentLine &&
      prevProps.isEmpty === nextProps.isEmpty &&
      prevProps.displayPlaceholder === nextProps.displayPlaceholder &&
      prevProps.isBashMode === nextProps.isBashMode &&
      prevProps.isBashExecuting === nextProps.isBashExecuting &&
      prevProps.stableKey === nextProps.stableKey &&
      prevProps.modeFrameColor === nextProps.modeFrameColor &&
      prevProps.modeLabel === nextProps.modeLabel &&
      prevProps.modePromptColor === nextProps.modePromptColor
      // Notably NOT comparing cursorCol for non-cursor lines
    );
  }

  // For cursor lines or when cursor status changes, always re-render
  // This ensures cursor line updates properly and handles cursor line transitions
  return false;
});

InputLine.displayName = 'InputLine';

export function ChatInput({
  placeholder = DEFAULTS.INPUT_PLACEHOLDER,
  currentModel,
  onSubmit,
  onEscape,
  onRewindShortcut,
  width = DEFAULTS.INPUT_WIDTH,
  terminalHeight,
  workingDirectory = getAgentWorkingDirectory(),
  isFocused = true,
  navigation,
  isBashExecuting = false,
  isSessionRunning = false,
  isAgentActive = false,
  onInputRegionChange,
  onBashSubmit,
  onModeToggle,
  onAutonomyLevelCycle,
  onModelCycle,
  onReasoningCycle,
  onToggleBashMode,
  isFirstMessage = false,
  initialRandomPlaceholder,
  disableSlashCommands = false,
  disableFileSuggestions = false,
  inputApiRef,
  initialValue = '',
  initialCursorPosition,
  suggestInitialValueOnMount = false,
  onInputChange,
  onDraftEdited,
  onCursorPositionChange,
  onWarning,
  onCopied,
  interactionMode,
  isMissionActive = false,
  hasPendingQueuedQuestions = false,
  isMissionV2 = false,
  missionV2Kind,
  missionTitle,
  onDownArrowAtBottom,
  onUpArrowAtTop,
  hiddenCommands,
  searchFiles,
  skills,
  customCommands,
  commandsNotice,
  restoreDraftOnRejectedSubmit = false,
  onQueuedMessagesReviewShortcut,
  onPullQueuedMessageShortcut,
  onCommandMenuVisibilityChange,
  onMenuVisibilityChange,
  composerStore,
  promptStash,
}: ChatInputProps) {
  const { t } = useTranslation('common');
  const isWindows = isWindowsLike();
  const inputFrameLayout = resolveInputFrameLayout(isWindows);

  // Get terminal focus state from KeypressProvider
  const { isTerminalFocused } = useKeypressProvider();

  const store = useComposerStore(composerStore, () => ({
    text: initialValue,
    cursor: Math.max(
      0,
      Math.min(initialCursorPosition ?? 0, initialValue.length)
    ),
  }));
  const isBashMode = useComposerDraftField(store, selectComposerBashMode);
  const pastes = useComposerDraftField(store, selectComposerPastes);

  // Get random placeholder text only for the first message
  const randomPlaceholder = useRandomPlaceholder(
    isFirstMessage && !isBashMode,
    initialRandomPlaceholder
  );

  // Check feature flags for command visibility
  const isLinkWorkEnabled = useFeatureFlagValue(FactoryFeatureFlags.LinkWork);
  const isAgentEffectivenessReportFeatureEnabled = useFeatureFlagValue(
    FactoryFeatureFlags.AdvancedAnalytics
  );
  const [
    isAgentEffectivenessReportVisible,
    setIsAgentEffectivenessReportVisible,
  ] = useState(false);

  useEffect(() => {
    if (!isAgentEffectivenessReportFeatureEnabled) {
      setIsAgentEffectivenessReportVisible(false);
      return;
    }

    let isCurrent = true;
    void getAgentEffectivenessReportVisibility().then((isVisible) => {
      if (isCurrent) {
        setIsAgentEffectivenessReportVisible(isVisible);
      }
    });

    return () => {
      isCurrent = false;
    };
  }, [isAgentEffectivenessReportFeatureEnabled]);

  const commandCatalog = useSyncExternalStore(
    subscribeSlashCommandCatalog,
    getSlashCommandCatalogSnapshot,
    getSlashCommandCatalogSnapshot
  );

  // Get available command presentation, filtered by feature flags
  const availableCommands = useMemo(() => {
    const { deployment, airgapEnabled } = getRuntimeAuthConfig();
    const catalogCommands =
      skills || customCommands
        ? [
            ...commandCatalog.commands.filter(
              (command) =>
                !(skills && isSkillSlashCommand(command)) &&
                !(customCommands && isCustomSlashCommand(command))
            ),
            ...(customCommands ?? []),
            ...(skills ?? []),
          ]
        : commandCatalog.commands;
    return orderSlashCommandsForMenu(
      filterVisibleSlashCommands(catalogCommands, {
        deployment,
        airgapEnabled,
        factoryEnv: getEnv().env,
        isLinkWorkEnabled,
        isAgentEffectivenessReportVisible,
        isMissionActive,
        isTokenUsageVisible: canViewTokenUsage(),
        hasPendingQueuedQuestions,
      }).filter((command) => !hiddenCommands?.includes(command.name))
    );
  }, [
    isLinkWorkEnabled,
    isAgentEffectivenessReportVisible,
    isMissionActive,
    hasPendingQueuedQuestions,
    commandCatalog.commands,
    hiddenCommands,
    skills,
    customCommands,
  ]);

  const typedOutHiddenCommands = useMemo(
    () => getTypedOutHiddenCommands(hiddenCommands, hasPendingQueuedQuestions),
    [hiddenCommands, hasPendingQueuedQuestions]
  );

  // Suggestions state
  const [suggestions, setSuggestionsState] = useState<FileSuggestion[]>([]);
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(0);
  const [showSuggestions, setShowSuggestionsState] = useState(false);
  const [showCommands, setShowCommandsState] = useState(false);
  const [filteredCommands, setFilteredCommandsState] =
    useState(availableCommands);
  const [enterSelects, setEnterSelectsState] = useState(true);
  const [isLoadingSuggestions, setIsLoadingSuggestionsState] = useState(false);
  const autocompleteStateRef = useRef({
    showSuggestions,
    showCommands,
    suggestions,
    filteredCommands,
    enterSelects,
    isLoadingSuggestions,
  });
  autocompleteStateRef.current = {
    showSuggestions,
    showCommands,
    suggestions,
    filteredCommands,
    enterSelects,
    isLoadingSuggestions,
  };
  const onMenuVisibilityChangeRef = useRef(onMenuVisibilityChange);
  onMenuVisibilityChangeRef.current = onMenuVisibilityChange;
  const menuVisibleRef = useRef(false);
  // Every menu below the input changes through here, so the host hears of
  // each one from a single check, in the same update that draws it.
  const updateAutocompleteState = useCallback(
    (next: Partial<typeof autocompleteStateRef.current>) => {
      const state = { ...autocompleteStateRef.current, ...next };
      autocompleteStateRef.current = state;
      const menuVisible =
        state.showCommands ||
        (state.showSuggestions
          ? state.suggestions.length > 0
          : state.isLoadingSuggestions);
      if (menuVisible !== menuVisibleRef.current) {
        menuVisibleRef.current = menuVisible;
        onMenuVisibilityChangeRef.current?.(menuVisible);
      }
    },
    []
  );
  const setSuggestions = useCallback(
    (value: FileSuggestion[]) => {
      updateAutocompleteState({ suggestions: value });
      setSuggestionsState(value);
    },
    [updateAutocompleteState]
  );
  const setShowSuggestions = useCallback(
    (value: boolean) => {
      updateAutocompleteState({ showSuggestions: value });
      setShowSuggestionsState(value);
    },
    [updateAutocompleteState]
  );
  const setEnterSelects = useCallback(
    (value: boolean) => {
      updateAutocompleteState({ enterSelects: value });
      setEnterSelectsState(value);
    },
    [updateAutocompleteState]
  );
  const setIsLoadingSuggestions = useCallback(
    (value: boolean) => {
      updateAutocompleteState({ isLoadingSuggestions: value });
      setIsLoadingSuggestionsState(value);
    },
    [updateAutocompleteState]
  );
  // Notifying the parent in the same update keeps the menu and the footer it
  // replaces in one frame; an effect relay paints both for a frame first.
  const setShowCommands = useCallback(
    (value: boolean) => {
      updateAutocompleteState({ showCommands: value });
      setShowCommandsState(value);
      onCommandMenuVisibilityChange?.(value);
    },
    [updateAutocompleteState, onCommandMenuVisibilityChange]
  );
  // The host outlives this composer (screens such as the transcript or /review
  // replace it), so an open menu must not keep the host hiding its footer.
  const onCommandMenuVisibilityChangeRef = useRef(
    onCommandMenuVisibilityChange
  );
  onCommandMenuVisibilityChangeRef.current = onCommandMenuVisibilityChange;
  useEffect(
    () => () => {
      if (autocompleteStateRef.current.showCommands) {
        onCommandMenuVisibilityChangeRef.current?.(false);
      }
      if (menuVisibleRef.current) {
        onMenuVisibilityChangeRef.current?.(false);
      }
    },
    []
  );
  const setFilteredCommands = useCallback(
    (value: typeof filteredCommands) => {
      updateAutocompleteState({ filteredCommands: value });
      setFilteredCommandsState(value);
    },
    [updateAutocompleteState]
  );
  const getAutocompleteState = useCallback(
    () => autocompleteStateRef.current,
    []
  );
  const [commandMenuGroupBlock, setCommandMenuGroupBlock] = useState<
    SlashCommandMenuGroupBlock | undefined
  >(undefined);

  // Debounce and stale-result protection for file suggestions
  // - debounceTimerRef: holds the debounce timer to cancel rapid successive calls
  // - fileSuggestionsRequestIdRef: increments on each new request; stale results are discarded
  // - loadingTimerRef: delays showing loading indicator to avoid flicker
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null);
  const fileSuggestionsRequestIdRef = useRef(0);
  // The mention the open file menu, or the lookup in flight, was made for.
  const fileLookupMentionRef = useRef<{
    startIndex: number;
    closedTag: boolean;
  } | null>(null);
  const loadingTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Also invalidates the lookup in flight, whose result would otherwise reopen
  // the menu after the cursor left the @ token and make Enter pick, not submit.
  const cancelFileSuggestionLookup = useCallback(() => {
    fileSuggestionsRequestIdRef.current += 1;
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (loadingTimerRef.current) {
      clearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    }
    setIsLoadingSuggestions(false);
  }, [setIsLoadingSuggestions]);

  // Dismissing also drops the lookup in flight; hiding alone would let its
  // result reopen the menu, and Enter would pick a file instead of submitting.
  const closeAutocompleteMenus = useCallback(() => {
    cancelFileSuggestionLookup();
    setShowSuggestions(false);
    setShowCommands(false);
  }, [cancelFileSuggestionLookup, setShowSuggestions, setShowCommands]);

  // Image attachments
  const {
    draftAttachments,
    isProcessingImage,
    handleImagePaste,
    handleImageFilePathPaste,
    removeImage,
    clearDraftAttachments,
    clearDraftAttachmentsStateOnly,
    deleteDraftImageFiles,
    setDraftAttachments,
    getDraftAttachments,
    getDraftRevision,
  } = useImageAttachments({
    currentModel,
    onWarning,
    composerStore: store,
  });
  const { height: observedTerminalHeight } = useTerminalDimensions();

  // File suggestions handler
  const fileSuggestions = useMemo(
    () => new ChatFileSuggestions(workingDirectory, searchFiles),
    [workingDirectory, searchFiles]
  );

  useEffect(() => {
    cancelFileSuggestionLookup();
    setSuggestions([]);
    setShowSuggestions(false);
    setSelectedSuggestionIndex(0);
  }, [fileSuggestions]);

  // Get history service instance
  const historyService = useMemo(() => getHistoryService(), []);
  const runningSessionHint = t('chatInput.runningSessionHint');
  const maxVisibleInputRows = resolveChatInputMaxVisibleRows({
    terminalHeight: terminalHeight ?? observedTerminalHeight,
    isAgentActive,
    hasImageAttachments:
      draftAttachments.images.length > 0 || isProcessingImage,
    isLoadingSuggestions,
    showCommands,
    showSuggestions,
  });

  // Enhanced onSubmit that includes images. Clears local image state
  // immediately so the UI reflects that attachments were sent. After the
  // submission completes (successfully or not), deletes only the submitted
  // drafts' files: the agent keeps its own copies, and a draft the user
  // started while this submission was in flight must survive.
  const restoreRejectedDraftRef = useRef<
    | ((text: string, attachments: ChatDraftAttachments, id: number) => boolean)
    | undefined
  >(undefined);
  // The draft an unconfirmed send handed back, and that send's message IDs.
  const unsentDraftRef = useRef<
    | {
        draftId: number;
        text: string;
        draftRevision: number;
        ids: UserMessageIds;
      }
    | undefined
  >(undefined);
  // Text cleared and typed again is a new message, though its draft keeps
  // its id. A send clears the text too, but renews the id before any typing.
  // An undo puts the whole text back in one write, which typing never does
  // past its first character, so that is still the same message.
  useEffect(() => {
    let clearedId: number | undefined;
    return store.subscribe(() => {
      const { id, text } = store.getState().active;
      if (text === '') {
        clearedId = id;
        return;
      }
      const unsent = unsentDraftRef.current;
      if (clearedId === id && unsent?.draftId === id && unsent.text !== text) {
        unsentDraftRef.current = undefined;
      }
      clearedId = undefined;
    });
  }, [store]);
  const handleSubmit = useCallback(
    async (text: string, options?: ChatSubmitOptions) => {
      if (!onSubmit) return;

      // Read the store, not this render's copy: keys handled before the next
      // render may have changed the draft's attachments.
      const attachments = getDraftAttachments();
      const hasAttachments = hasChatDraftAttachments(attachments);
      const unsent = unsentDraftRef.current;
      unsentDraftRef.current = undefined;
      // Any edit, or another draft taking the composer, makes this a new
      // message, which needs its own IDs.
      const unsentIds =
        unsent?.draftId === store.getState().active.id &&
        unsent.text === text &&
        unsent.draftRevision === getDraftRevision()
          ? unsent.ids
          : undefined;
      // A take-back for what the draft held finds it again if it comes back.
      const submittedId = store.getState().active.id;
      store.renew();

      if (hasAttachments) {
        clearDraftAttachmentsStateOnly();
      }
      const submittedDraftRevision = getDraftRevision();

      let settled = false;
      let restored = false;
      const restoreDraft = (ids?: UserMessageIds) => {
        // The submitted attachment files are deleted once this settles.
        // Without a shelf, attachments added while the send was pending are a
        // newer draft the restore must not replace; with one, it parks them.
        if (
          !restored &&
          !settled &&
          (promptStash || getDraftRevision() === submittedDraftRevision)
        ) {
          restored =
            restoreRejectedDraftRef.current?.(text, attachments, submittedId) ??
            false;
        }
        if (restored && ids) {
          unsentDraftRef.current = {
            draftId: store.getState().active.id,
            text,
            draftRevision: getDraftRevision(),
            ids,
          };
        }
        return restored;
      };
      const submitOptions = withDraftAttachmentFiles(
        restoreDraftOnRejectedSubmit
          ? {
              ...options,
              draft: {
                ...(unsentIds && { unsentIds }),
                restore: restoreDraft,
              },
            }
          : options,
        attachments
      );

      try {
        const accepted = submitOptions
          ? await onSubmit(text, attachments.images, submitOptions)
          : await onSubmit(text, attachments.images);
        if (accepted === false && restoreDraftOnRejectedSubmit) restoreDraft();
      } finally {
        settled = true;
        if (!restored) {
          store.retire(submittedId);
          if (attachments.images.length > 0) {
            await deleteDraftImageFiles(attachments.images);
          }
        }
      }
    },
    [
      onSubmit,
      getDraftAttachments,
      clearDraftAttachmentsStateOnly,
      getDraftRevision,
      deleteDraftImageFiles,
      restoreDraftOnRejectedSubmit,
      promptStash,
      store,
    ]
  );

  // Create stable callback refs to avoid recreating the hook
  const updateSuggestionsRef =
    useRef<(newInput?: string, newCursorPosition?: number) => Promise<void>>(
      undefined
    );
  const selectSuggestionRef =
    useRef<(selection: ChatKeyboardSuggestionSelection) => void>(undefined);

  // Create stable callback functions that don't change on every render
  const stableUpdateSuggestions = useCallback(
    async (newInput?: string, newCursorPosition?: number) => {
      await updateSuggestionsRef.current?.(newInput, newCursorPosition);
    },
    []
  );

  const stableSelectSuggestion = useCallback(
    (selection: ChatKeyboardSuggestionSelection) => {
      selectSuggestionRef.current?.(selection);
    },
    []
  );

  const applyEditorInputToActiveInput = useMemo(() => {
    if (!inputApiRef) {
      return undefined;
    }

    return async (value: string) => {
      const inputApi = await waitForChatInputApi(inputApiRef);
      if (!inputApi) {
        onWarning?.(t('chatInput.editorApplyError'));
        return;
      }

      inputApi.setInput(value);
    };
  }, [inputApiRef, onWarning, t]);

  const isSpecMode = interactionMode === DroidInteractionMode.Spec;
  const isMissionMode = interactionMode === DroidInteractionMode.Mission;
  const specLabel = t('modes.spec');
  const missionLabel = t('modes.mission');
  const missionV2Label = t('modes.missionV2', {
    defaultValue: 'Workstreams',
  });
  const modeLabel = isMissionV2
    ? missionV2Label
    : isSpecMode
      ? specLabel
      : isMissionMode
        ? missionLabel
        : undefined;
  // On Windows the first row's prompt is `<label> > `, wider than the
  // continuation indent by the label and its trailing space.
  const firstLineInset =
    modeLabel && isWindows ? getDisplayWidth(modeLabel) + 1 : 0;

  // Use the keyboard input hook for all keyboard handling and get state from it
  const {
    input,
    cursorPosition,
    viewport,
    setInput,
    setCursorPosition,
    getLiveDraft,
    cancelHeldEnter,
    editorGuidance,
    focusInput,
    resetEscapeSequence,
    clearInput,
    vimMode,
  } = useChatKeyboardInput({
    showSuggestions,
    showCommands,
    selectedSuggestionIndex,
    setSelectedSuggestionIndex,
    closeAutocompleteMenus,
    setShowCommands,
    getAutocompleteState,
    selectSuggestion: stableSelectSuggestion,
    updateSuggestions: stableUpdateSuggestions,
    onSubmit: handleSubmit,
    onEscape,
    onRewindShortcut,
    isFocused: isFocused && !isBashExecuting,
    navigation,
    filteredCommands,
    availableCommands,
    hiddenCommands: typedOutHiddenCommands,
    onBashSubmit,
    onModeToggle,
    onAutonomyLevelCycle,
    onModelCycle,
    onReasoningCycle,
    historyService,
    onToggleBashMode,
    handleImagePaste,
    handleImageFilePathPaste,
    clearDraftAttachments,
    composerStore: store,
    promptStash,
    onWarning,
    onCopied,
    onInputChange,
    onDraftEdited,
    onCursorPositionChange,
    onEditorInputApplied: applyEditorInputToActiveInput,
    width,
    firstLineInset,
    onDownArrowAtBottom,
    onUpArrowAtTop,
    onQueuedMessagesReviewShortcut,
    onPullQueuedMessageShortcut,
    maxVisibleRows: maxVisibleInputRows,
  });
  restoreRejectedDraftRef.current = (text, attachments, id) => {
    if (promptStash) {
      promptStash.handBack({ text, attachments, id });
      return true;
    }
    const restored = store.restoreUnsent({
      id,
      text,
      cursor: text.length,
      pastes: new Map(),
      attachments,
      isBashMode: false,
    });
    if (!restored) return false;
    // A take-back that waited for this draft may have changed it.
    const { text: restoredText, cursor } = store.getState().active;
    onCursorPositionChange?.(cursor);
    // The submit marked this text as already reported; report it again so
    // the parent's copy of the draft is not left empty.
    onInputChange?.(restoredText);
    return true;
  };

  // Internal input_mounted boundary: declared after useChatKeyboardInput so it
  // runs after the keypress subscription effect in the same commit. External
  // input_ready is measured by the startup harness typing into this composer
  // and observing the visible echo.
  useEffect(() => {
    if (!isFocused || isBashExecuting) return;
    recordStartupBoundary('input_mounted');
  }, [isBashExecuting, isFocused]);

  const isEmpty = input.length === 0;
  const suppressRunningSessionSteerHint = shouldSuppressRunningSessionSteerHint(
    {
      input,
      hasDeferredPromptResolver: (commandText) =>
        commandRegistry.hasDeferredPromptResolver(commandText),
    }
  );
  const belowInputRow = resolveBelowInputRow({
    availableWidth:
      width -
      inputFrameLayout.horizontalColumns -
      PROMPT_SYMBOLS.continuation.length,
    editorGuidance,
    editorOverflowHint: t('chatInput.editorOverflowHint'),
    isDraftClipped: viewport.isViewported,
    isSteerHintApplicable:
      isSessionRunning &&
      !isBashMode &&
      !isBashExecuting &&
      !isEmpty &&
      !suppressRunningSessionSteerHint,
    steerHint: runningSessionHint,
  });
  const hasBelowInputRow = Boolean(belowInputRow);
  const hasVimModeRow = vimMode !== undefined;
  const hasHiddenRowsAbove = viewport.hiddenAbove > 0;
  const hasHiddenRowsBelow = viewport.hiddenBelow > 0;

  useLayoutEffect(() => {
    onInputRegionChange?.(
      measureRenderedInputRegion({
        contentRows: viewport.rowCount,
        hasBelowInputRow,
        hasHiddenRowsAbove,
        hasHiddenRowsBelow,
        hasVimModeRow,
      })
    );
  }, [
    hasBelowInputRow,
    hasHiddenRowsAbove,
    hasHiddenRowsBelow,
    hasVimModeRow,
    onInputRegionChange,
    viewport.rowCount,
  ]);

  // Expose imperative API to parent when requested
  useEffect(() => {
    if (!inputApiRef) return;
    const api: ChatInputApi = {
      setInput: (value: string) => {
        setInput(value);
        setCursorPosition(value.length);
      },
      setDraftAttachments,
      getInput: () => getLiveDraft().input,
      closeSuggestions: closeAutocompleteMenus,
      focusInput,
      resetEscapeSequence,
      clearInput,
    };
    inputApiRef.current = api;
    return () => {
      if (inputApiRef) inputApiRef.current = null;
    };
  }, [
    inputApiRef,
    getLiveDraft,
    setInput,
    setCursorPosition,
    setDraftAttachments,
    closeAutocompleteMenus,
    focusInput,
    resetEscapeSequence,
    clearInput,
  ]);

  // Handle suggestions state updates in keyboard handler
  // Implements debouncing (120ms) and stale-result protection for file suggestions
  const updateSuggestions = useCallback(
    async (newInput?: string, newCursorPosition?: number) => {
      // Effects call this without arguments after a commit whose render
      // snapshot may already trail keys handled since, so the omitted draft
      // is the live one, never the snapshot.
      const liveDraft = getLiveDraft();
      const textToCheck = newInput ?? liveDraft.input;
      const positionToCheck = newCursorPosition ?? liveDraft.cursorPosition;

      // Check for slash commands (optional) - these are instant (no debounce needed)
      if (!disableSlashCommands) {
        const commandToken = extractSlashCommandToken(
          textToCheck,
          positionToCheck
        );
        // A hidden command typed out in full closes the menu, so Enter
        // submits it instead of the nearest visible match.
        const namesHiddenCommand =
          commandToken?.kind === 'command' &&
          (typedOutHiddenCommands?.includes(commandToken.query.toLowerCase()) ||
            !isCliSurfaceAvailable(commandToken.query, getRuntimeAuthConfig));
        if (commandToken !== null && !namesHiddenCommand) {
          const commandQuery = commandToken.query;
          const slashMatchStart = performance.now();
          const { commands: filtered, menuGroupBlock } = matchSlashCommandToken(
            textToCheck,
            commandToken,
            availableCommands
          );
          recordInputLatency(
            Metric.CLI_TUI_SLASH_MATCH_LATENCY,
            performance.now() - slashMatchStart,
            {
              inputKind: 'slash',
              queryLengthBucket: getQueryLengthBucket(commandQuery),
              resultCountBucket: getResultCountBucket(filtered.length),
            }
          );

          if (
            filtered.length > 0 ||
            commandCatalog.status !== 'ready' ||
            commandsNotice !== undefined
          ) {
            // Opening the menu is first use: start or join discovery now
            // instead of waiting for the startup quiet window, which every
            // keystroke defers.
            if (
              !autocompleteStateRef.current.showCommands &&
              commandCatalog.status !== 'ready'
            ) {
              void ensureSlashCommandsReady().catch((error) => {
                logException(
                  error,
                  '[Commands] Failed to discover slash commands'
                );
              });
            }
            cancelFileSuggestionLookup();
            setFilteredCommands(filtered);
            setCommandMenuGroupBlock(menuGroupBlock);
            setShowCommands(true);
            setShowSuggestions(false);
            setSuggestions([]);
            setSelectedSuggestionIndex(0);
            return;
          }
        }
      }
      setShowCommands(false);
      setFilteredCommands(availableCommands);
      setCommandMenuGroupBlock(undefined);

      if (!disableFileSuggestions) {
        const { pastes: draftPastes, isBashMode: draftIsBashMode } =
          store.getState().active;
        const sent = condenseComposerPastes(textToCheck, draftPastes);
        const readsTags = draftReadsTags(sent, draftPastes, draftIsBashMode);
        const extraction = ChatFileSuggestions.extractPathQuery({
          sent,
          cursorPosition: positionToCheck,
          readsTags,
        });
        if (extraction) {
          // Whether a menu takes Enter is fixed by the mention it was fetched
          // for, so a menu or lookup must not cross into or out of a closed
          // quoted tag, or Enter acts for the wrong mention.
          const previous = fileLookupMentionRef.current;
          if (
            previous &&
            (previous.closedTag || extraction.closedTag) &&
            (previous.startIndex !== extraction.startIndex ||
              previous.closedTag !== extraction.closedTag)
          ) {
            cancelFileSuggestionLookup();
            setShowSuggestions(false);
            setSuggestions([]);
          }
          fileLookupMentionRef.current = {
            startIndex: extraction.startIndex,
            closedTag: extraction.closedTag,
          };

          // Cancel any pending debounce timer before starting a new one
          if (debounceTimerRef.current) {
            clearTimeout(debounceTimerRef.current);
          }

          const doFetch = () => {
            const suggestionsStart = performance.now();
            // Increment request ID for stale-result protection
            const myRequestId = ++fileSuggestionsRequestIdRef.current;

            // Start delayed loading indicator (200ms) to avoid flicker
            if (loadingTimerRef.current) {
              clearTimeout(loadingTimerRef.current);
            }
            loadingTimerRef.current = setTimeout(() => {
              // Only show loading if this request is still current
              if (myRequestId === fileSuggestionsRequestIdRef.current) {
                setIsLoadingSuggestions(true);
              }
            }, DEFAULTS.FILE_SUGGESTIONS_LOADING_DELAY_MS);

            // Perform the async file suggestions fetch
            void fileSuggestions
              .getSuggestions(extraction.pathQuery, readsTags, extraction.draft)
              .then((fileSuggestionsList) => {
                recordInputLatency(
                  Metric.CLI_TUI_FILE_SUGGESTION_LATENCY,
                  performance.now() - suggestionsStart,
                  {
                    inputKind: 'at',
                    outcome: 'ready',
                    queryLengthBucket: getQueryLengthBucket(
                      extraction.pathQuery
                    ),
                    resultCountBucket: getResultCountBucket(
                      fileSuggestionsList.length
                    ),
                  }
                );
                // Stale-result guard: only update state if this is still the latest request
                if (myRequestId === fileSuggestionsRequestIdRef.current) {
                  if (loadingTimerRef.current) {
                    clearTimeout(loadingTimerRef.current);
                    loadingTimerRef.current = null;
                  }

                  // A closed quoted tag is a finished mention: Enter sends it,
                  // as with no menu, and Tab drills into it.
                  setEnterSelects(!extraction.closedTag);
                  setSuggestions(fileSuggestionsList);
                  setSelectedSuggestionIndex(0);
                  setShowSuggestions(fileSuggestionsList.length > 0);
                  // After the matches, so the host never hears the loading
                  // line's rows freed just before the matches take them.
                  setIsLoadingSuggestions(false);
                }
              });
          };

          // Bare @ should open immediately; non-empty queries are debounced
          // to coalesce rapid typing.
          if (!extraction.pathQuery) {
            doFetch();
          } else {
            debounceTimerRef.current = setTimeout(
              doFetch,
              DEFAULTS.FILE_SUGGESTIONS_DEBOUNCE_MS
            );
          }

          return;
        }
      }

      // Not in any suggestion context - clear everything
      cancelFileSuggestionLookup();
      fileLookupMentionRef.current = null;
      setSuggestions([]);
      setShowSuggestions(false);
    },
    [
      getLiveDraft,
      fileSuggestions,
      cancelFileSuggestionLookup,
      availableCommands,
      typedOutHiddenCommands,
      commandCatalog.status,
      commandsNotice,
      disableSlashCommands,
      disableFileSuggestions,
      setShowCommands,
      setEnterSelects,
      setIsLoadingSuggestions,
      store,
    ]
  );

  // Handle suggestion selection
  const selectSuggestion = useCallback(
    ({
      suggestion,
      input: currentInput,
      cursorPosition: currentCursorPosition,
    }: ChatKeyboardSuggestionSelection) => {
      cancelFileSuggestionLookup();
      const { pastes: draftPastes, isBashMode: draftIsBashMode } =
        store.getState().active;
      const sent = condenseComposerPastes(currentInput, draftPastes);
      const result = ChatFileSuggestions.completeFilePath({
        sent,
        cursorPosition: currentCursorPosition,
        selectedSuggestion: suggestion,
        readsTags: draftReadsTags(sent, draftPastes, draftIsBashMode),
      });
      setInput(result.newText);
      setCursorPosition(result.newCursorPosition);
      setShowSuggestions(false);
      setSuggestions([]);
    },
    [setInput, setCursorPosition, cancelFileSuggestionLookup, store]
  );

  updateSuggestionsRef.current = updateSuggestions;
  selectSuggestionRef.current = selectSuggestion;

  useEffect(() => {
    if (!showCommands) {
      setFilteredCommands(availableCommands);
      return;
    }

    void updateSuggestionsRef.current?.();
  }, [availableCommands, showCommands, setFilteredCommands]);

  // The startup-shell draft never arrives by keystroke, so it is evaluated once
  // here. Mount-only on purpose: a later catalog publication must not reopen a
  // menu the user has since dismissed.
  useMountEffect(() => {
    if (
      !suggestInitialValueOnMount ||
      store.getState().active.text.length === 0
    ) {
      return;
    }
    void updateSuggestionsRef.current?.();
  });

  // Cleanup debounce and loading timers on unmount
  useEffect(
    () => () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      if (loadingTimerRef.current) {
        clearTimeout(loadingTimerRef.current);
      }
    },
    []
  );

  // Override placeholder based on mode
  const displayPlaceholder = resolveChatInputDisplayPlaceholder({
    isBashExecuting,
    isSessionRunning,
    isBashMode,
    isFirstMessage,
    isSpecMode,
    isMissionMode,
    executingCommand: t('chatInput.executingCommand'),
    runningSessionHint,
    specPlaceholder: t('chatInput.specPlaceholder'),
    missionPlaceholder: t('chatInput.missionPlaceholder'),
    missionV2Placeholder:
      missionV2Kind === MissionV2SessionKind.Agent
        ? t('chatInput.missionV2AgentPlaceholder')
        : missionV2Kind === MissionV2SessionKind.Orchestrator
          ? t('chatInput.missionV2LeadPlaceholder')
          : undefined,
    placeholder,
    randomPlaceholder,
  });

  const commandHints = useMemo<Record<string, string>>(
    () => ({
      '/btw ': t('chatInput.btwHint'),
      '/bug ': t('chatInput.bugHint'),
      '/rename ': t('chatInput.renameHint'),
      '/compact ': t('chatInput.compactHint'),
      '/compress ': t('chatInput.compactHint'),
      '/create-skill ': t('chatInput.createSkillHint'),
      '/cwd ': t('chatInput.cwdHint'),
      '/language ': t('chatInput.languageHint'),
      '/fast ': t('chatInput.fastHint'),
    }),
    [t]
  );

  const { displayLines, lineMapping, cursorLine, cursorCol } = viewport;
  const skillNames = useMemo(
    () => getSkillNames(availableCommands),
    [availableCommands]
  );
  const promptTokens = useMemo(() => {
    if (isBashMode) return [];
    // Found in text that reads like the text submission sends, so a quote
    // inside a collapsed paste opens or closes a tag here too.
    const sent = condenseComposerPastes(input, pastes);
    const tokens = findPromptTokens(sent.text, skillNames).flatMap((token) => {
      const shown = toDraftRange(sent, token);
      return shown ? [{ ...token, ...shown }] : [];
    });
    return draftReadsTags(sent, pastes, isBashMode)
      ? tokens
      : tokens.filter(({ kind }) => kind !== PromptTokenKind.FileMention);
  }, [input, isBashMode, pastes, skillNames]);
  const modeColor = isMissionV2
    ? COLORS.missionV2
    : isSpecMode
      ? COLORS.spec
      : isMissionMode
        ? COLORS.agi
        : undefined;
  const modePromptColor = isMissionV2
    ? COLORS.missionV2
    : isSpecMode
      ? COLORS.spec
      : isMissionMode
        ? COLORS.success
        : undefined;
  const composerTitle =
    isMissionV2 && missionTitle ? renderableText(missionTitle) : undefined;
  const modeBorderText = modeLabel
    ? buildModeBorderText(width, modeLabel, composerTitle)
    : undefined;
  // Windows has no top border to carry the title, so it takes the frame's top
  // padding row instead.
  const windowsTitleLine =
    isWindows && modeLabel && composerTitle ? (
      <Box width="100%">
        <Text color={modeColor} wrap="truncate-end">
          {`${modeLabel} · ${composerTitle}`}
        </Text>
      </Box>
    ) : null;
  // Pre-calculate line data with stable keys for performance
  const linesWithKeys = useMemo(
    () =>
      displayLines.map((line, index) => {
        const lineMap = lineMapping[index];
        const absoluteIndex = viewport.hiddenAbove + index;
        const stableKey = lineMap
          ? `${lineMap.rawLineIndex}-${lineMap.isWrapped ? absoluteIndex : 0}`
          : `line-${absoluteIndex}`;

        const bufferStart = lineMap?.bufferStart ?? 0;
        const bufferText = lineMap?.bufferText ?? line;
        return {
          line,
          index,
          stableKey,
          isCurrentLine: index === cursorLine,
          tokens: clipPromptTokens(
            promptTokens,
            bufferStart,
            bufferStart + bufferText.length
          ).map((token) => ({
            ...token,
            start: toDisplayColumn(line, bufferText, token.start),
            end: toDisplayColumn(line, bufferText, token.end),
          })),
        };
      }),
    [displayLines, lineMapping, cursorLine, viewport.hiddenAbove, promptTokens]
  );

  // A click on a row of the draft puts the cursor on the clicked cell, or
  // at the row's end past its text. The press still starts a selection.
  const placeCursorAt = ({ column, row }: MouseTargetPoint) => {
    const index =
      row - (windowsTitleLine ? 1 : 0) - (viewport.hiddenAbove > 0 ? 1 : 0);
    const line = displayLines[index];
    const lineMap = lineMapping[index];
    if (line === undefined || lineMap === undefined) return;
    // Mirrors the label InputLine draws: only on the buffer's first row.
    const hasWindowsModeLabel =
      Boolean(modeLabel && modeColor && isWindows) &&
      viewport.hiddenAbove === 0;
    const promptWidth =
      index === 0
        ? getDisplayWidth(
            getFirstLinePromptSymbol(
              isBashMode,
              isBashExecuting,
              hasWindowsModeLabel
            )
          ) + (hasWindowsModeLabel ? firstLineInset : 0)
        : PROMPT_SYMBOLS.continuation.length;
    // `goesOn` keeps a character wider than the clicked width out of the
    // cut, so a click on the right half of a row's first wide character
    // lands before it, as it does for later wide characters.
    const target = column - promptWidth;
    const cutter = new RowCutter(line);
    if (target > 0) cutter.cut(target, true);
    const position =
      lineMap.bufferStart +
      toBufferColumn(line, lineMap.bufferText, cutter.end);
    cancelHeldEnter();
    setCursorPosition(position);
    void updateSuggestionsRef.current?.(getLiveDraft().input, position);
  };
  // Registered even when it can't take the cursor, so a click on the draft
  // is never taken for a click on a link typed in it.
  const inputTargetRef = useMouseTarget(
    isFocused && !isBashExecuting ? placeCursorAt : ignorePress
  );

  const inputLines = linesWithKeys.map(
    ({ line, index, stableKey, isCurrentLine, tokens: lineTokens }) => (
      <InputLine
        key={stableKey}
        line={line}
        index={index}
        isCurrentLine={isCurrentLine}
        cursorCol={cursorCol}
        tokens={lineTokens}
        isEmpty={isEmpty}
        displayPlaceholder={displayPlaceholder}
        isBashMode={isBashMode}
        isBashExecuting={isBashExecuting}
        stableKey={stableKey}
        isTerminalFocused={isTerminalFocused}
        isFocused={isFocused}
        modeFrameColor={modeColor}
        // Only the buffer's first row leaves room for the Windows label.
        modeLabel={viewport.hiddenAbove === 0 ? modeLabel : undefined}
        modePromptColor={modePromptColor}
        commandHints={commandHints}
      />
    )
  );
  const topViewportIndicatorLine = viewport.isViewported ? (
    <Box key="input-viewport-hidden-above" width="100%">
      {viewport.hiddenAbove > 0 ? (
        <Text color={COLORS.text.muted}>
          {t('chatInput.moreAbove', { count: viewport.hiddenAbove })}
        </Text>
      ) : null}
    </Box>
  ) : null;
  const bottomViewportIndicatorLine = viewport.isViewported ? (
    <Box key="input-viewport-hidden-below" width="100%">
      {viewport.hiddenBelow > 0 ? (
        <Text color={COLORS.text.muted}>
          {t('chatInput.moreBelow', { count: viewport.hiddenBelow })}
        </Text>
      ) : null}
    </Box>
  ) : null;
  const inputFrameLines = viewport.isViewported
    ? [
        viewport.hiddenAbove > 0 ? topViewportIndicatorLine : null,
        ...inputLines,
        viewport.hiddenBelow > 0 ? bottomViewportIndicatorLine : null,
      ]
    : inputLines;
  // The budget credits this area exactly one row, so the occupant may not wrap:
  // a narrow terminal, or an interpolated editor error, would otherwise render
  // more rows than `measureRenderedInputRegion` reports.
  const belowInputRowLine = belowInputRow ? (
    <Box paddingLeft={PROMPT_SYMBOLS.continuation.length}>
      <Text color={COLORS.text.muted} wrap="truncate-end">
        {belowInputRow}
      </Text>
    </Box>
  ) : null;
  const vimModeLine = vimMode ? (
    <Box paddingLeft={PROMPT_SYMBOLS.continuation.length}>
      <Text color={COLORS.text.muted} wrap="truncate-end">
        {vimMode === VimMode.Normal
          ? t('chatInput.vimNormal')
          : t('chatInput.vimInsert')}
      </Text>
    </Box>
  ) : null;

  return (
    <Box flexDirection="column">
      {/* Image attachments display */}
      {(draftAttachments.images.length > 0 || isProcessingImage) && (
        <ImageAttachment
          images={draftAttachments.images}
          onRemove={removeImage}
          isProcessing={isProcessingImage}
          width={width}
        />
      )}

      {/* Input display */}
      {/* When in a named mode on non-Windows, render custom border with mode label */}
      {modeBorderText && modeColor && !isWindows ? (
        <Box flexDirection="column" width={width}>
          {/* Top border with left-aligned mode label */}
          <Box width={width}>
            <Text color={modeColor} dimColor={!isFocused}>
              {modeBorderText}
            </Text>
          </Box>
          {/* Content with side borders */}
          <Box
            borderStyle="round"
            borderColor={modeColor}
            borderDimColor={!isFocused}
            borderTop={false}
            width={width}
            paddingX={1}
          >
            <Box flexDirection="column" width="100%" ref={inputTargetRef}>
              {inputFrameLines}
              {belowInputRowLine}
              {vimModeLine}
            </Box>
          </Box>
        </Box>
      ) : (
        <Box
          borderStyle={inputFrameLayout.hasBorder ? 'round' : undefined}
          borderColor={inputFrameLayout.hasBorder ? COLORS.border : undefined}
          borderDimColor={!isFocused}
          width={width}
          paddingX={inputFrameLayout.paddingX}
          paddingTop={windowsTitleLine ? 0 : inputFrameLayout.paddingY}
          paddingBottom={inputFrameLayout.paddingY}
        >
          <Box flexDirection="column" width="100%" ref={inputTargetRef}>
            {windowsTitleLine}
            {inputFrameLines}
            {belowInputRowLine}
            {vimModeLine}
          </Box>
        </Box>
      )}

      {/* File suggestions */}
      {showSuggestions && suggestions.length > 0 && (
        <SelectableList
          items={suggestions.map((suggestion): SelectableListItem => ({
            label: suggestion.label,
            value: suggestion.value,
            fileDisplay: suggestion.fileDisplay,
          }))}
          selectedIndex={selectedSuggestionIndex}
          helpText={t(
            enterSelects
              ? 'chatInput.navigationHint'
              : 'chatInput.navigationHintEnterSends'
          )}
          width={width}
        />
      )}

      {/* Loading indicator for file suggestions (appears after 200ms delay to avoid flicker) */}
      {isLoadingSuggestions && !showSuggestions && (
        <Box paddingLeft={2}>
          <Text color={COLORS.text.muted}>
            {t('chatInput.loadingSuggestions')}
          </Text>
        </Box>
      )}

      {/* Command suggestions */}
      {showCommands && (
        <CommandSuggestions
          commands={filteredCommands}
          selectedIndex={selectedSuggestionIndex}
          width={width}
          isFiltering={Boolean(
            extractSlashCommandToken(input, cursorPosition)?.query
          )}
          menuGroupBlock={commandMenuGroupBlock}
          isLoading={
            commandCatalog.status === 'pending' ||
            (commandCatalog.status === 'stale' && filteredCommands.length === 0)
          }
          notice={commandsNotice}
        />
      )}
    </Box>
  );
}
