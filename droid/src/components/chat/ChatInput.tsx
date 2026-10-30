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
import { filterVisibleSlashCommands } from '@/commands/visibility';
import { ChatFileSuggestions } from '@/components/chat/chat-file-suggestions';
import { CommandSuggestions } from '@/components/chat/CommandSuggestions';
import { DEFAULTS, TEXT_RANGES_PROP_TYPE } from '@/components/chat/constants';
import { ImageAttachment } from '@/components/chat/ImageAttachment';
import {
  clipTextRanges,
  HighlightedText,
  sameTextRanges,
} from '@/components/chat/skillTokenHighlight';
import { COLORS } from '@/components/chat/themedColors';
import {
  ChatInputProps,
  FileSuggestion,
  ChatInputApi,
  type TextRange,
} from '@/components/chat/types';
import {
  measureRenderedInputRegion,
  resolveChatInputMaxVisibleRows,
  resolveInputFrameLayout,
} from '@/components/chat/viewportBudget';
import { toDisplayColumn } from '@/components/common/inputLayout';
import { SelectableList } from '@/components/SelectableList';
import type { SelectableListItem } from '@/components/types';
// Keyboard-handling hook
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { useFeatureFlagValue } from '@/feature-flags/hooks';
import type { ChatKeyboardSuggestionSelection } from '@/hooks/types';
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
  findSkillTokens,
  getSkillNames,
  matchSlashCommandToken,
} from '@/utils/commandMatching';
import { displayWidth as getDisplayWidth } from '@/utils/displayWidth';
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

const isWindows = isWindowsLike();

const inputFrameLayout = resolveInputFrameLayout(isWindows);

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

// Optimized cursor line component to minimize DOM operations
function CursorLineComponent({
  text,
  cursorCol,
  skillRanges,
  color,
  dim,
  isTerminalFocused,
  isFocused,
}: {
  text: string;
  cursorCol: number;
  skillRanges: readonly TextRange[];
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
        ranges={skillRanges}
        color={color}
        dim={dim || isFocused === false}
        formatSegment={renderableText}
      />
    );
  }

  const atCursor = text.charAt(cursorCol) || ' ';
  const isCursorOnSkill = skillRanges.some(
    ({ start, end }) => cursorCol >= start && cursorCol < end
  );

  return (
    <>
      <HighlightedText
        text={text.substring(0, cursorCol)}
        ranges={clipTextRanges(skillRanges, 0, cursorCol)}
        color={color}
        dim={dim}
        formatSegment={renderableText}
      />
      <Text inverse color={isCursorOnSkill ? COLORS.primary : undefined}>
        {renderableText(atCursor) || ' '}
      </Text>
      <HighlightedText
        text={text.substring(cursorCol + 1)}
        ranges={clipTextRanges(skillRanges, cursorCol + 1, text.length)}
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
  skillRanges: TEXT_RANGES_PROP_TYPE,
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
  /** Skill token spans, relative to this display line. */
  skillRanges: readonly TextRange[];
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
  skillRanges,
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
  const isFirstLine = index === 0;
  const commandHintText = isFirstLine
    ? commandHints?.[line.toLowerCase()]
    : undefined;
  const lineText = isEmpty && isFirstLine ? displayPlaceholder : line;

  // Pre-calculate colors and symbols
  const promptColor = isBashMode
    ? LINE_COLORS.prompt.bash
    : (modePromptColor ?? LINE_COLORS.prompt.normal);
  const isPlaceholder = isEmpty && isFirstLine;
  const lineSkillRanges = isPlaceholder ? [] : skillRanges;

  const promptSymbol = isFirstLine
    ? isBashMode
      ? isBashExecuting
        ? PROMPT_SYMBOLS.executing
        : PROMPT_SYMBOLS.bash
      : modeLabel && isWindows
        ? PROMPT_SYMBOLS.spec
        : PROMPT_SYMBOLS.normal
    : PROMPT_SYMBOLS.continuation;

  return (
    <Box key={stableKey} width="100%">
      {modeLabel && modeFrameColor && isWindows && isFirstLine ? (
        <>
          <Text color={modeFrameColor}>{modeLabel} </Text>
          <Text color={promptColor}>&gt; </Text>
        </>
      ) : (
        <Text color={promptColor}>{promptSymbol}</Text>
      )}
      {!isCurrentLine ? (
        <HighlightedText
          text={lineText}
          ranges={lineSkillRanges}
          dim={isPlaceholder || !isFocused}
          formatSegment={renderableText}
        />
      ) : (
        // Optimized cursor line rendering
        <CursorLine
          text={lineText}
          cursorCol={cursorCol}
          skillRanges={lineSkillRanges}
          dim={isPlaceholder}
          isTerminalFocused={isTerminalFocused}
          isFocused={isFocused}
        />
      )}
      {commandHintText && isCurrentLine && (
        <Text dimColor>{commandHintText}</Text>
      )}
    </Box>
  );
}

InputLineComponent.propTypes = {
  line: PropTypes.string.isRequired,
  index: PropTypes.number.isRequired,
  isCurrentLine: PropTypes.bool.isRequired,
  cursorCol: PropTypes.number.isRequired,
  skillRanges: TEXT_RANGES_PROP_TYPE,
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
      sameTextRanges(prevProps.skillRanges, nextProps.skillRanges) &&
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
  onOpenHelp,
  isBashMode = false,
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
  onCursorPositionChange,
  onWarning,
  onCopied,
  interactionMode,
  isMissionActive = false,
  isMissionV2 = false,
  missionV2Kind,
  missionTitle,
  onDownArrowAtBottom,
  onUpArrowAtTop,
  onEmptyLeft,
  onDroidsViewShortcut,
  hiddenCommands,
  searchFiles,
  skills,
  customCommands,
  commandsNotice,
  restoreDraftOnRejectedSubmit = false,
  onQueuedMessagesReviewShortcut,
  onPullQueuedMessageShortcut,
  onCommandMenuVisibilityChange,
  draftAttachments: controlledDraftAttachments,
  setDraftAttachments: setControlledDraftAttachments,
  draftPastedBlocksRef,
}: ChatInputProps) {
  const { t } = useTranslation('common');

  // Get terminal focus state from KeypressProvider
  const { isTerminalFocused } = useKeypressProvider();

  // Get random placeholder text only for the first message
  const randomPlaceholder = useRandomPlaceholder(
    isFirstMessage && !isBashMode,
    initialRandomPlaceholder
  );

  // Check feature flags for command visibility
  const isLinkWorkEnabled = useFeatureFlagValue(FactoryFeatureFlags.LinkWork);
  const isAgentEffectivenessReportFeatureEnabled = useFeatureFlagValue(
    FactoryFeatureFlags.AgentEffectivenessReport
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
      }).filter((command) => !hiddenCommands?.includes(command.name))
    );
  }, [
    isLinkWorkEnabled,
    isAgentEffectivenessReportVisible,
    isMissionActive,
    commandCatalog.commands,
    hiddenCommands,
    skills,
    customCommands,
  ]);

  // Suggestions state
  const [suggestions, setSuggestionsState] = useState<FileSuggestion[]>([]);
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(0);
  const [showSuggestions, setShowSuggestionsState] = useState(false);
  const [showCommands, setShowCommandsState] = useState(false);
  const [filteredCommands, setFilteredCommandsState] =
    useState(availableCommands);
  const autocompleteStateRef = useRef({
    showSuggestions,
    showCommands,
    suggestions,
    filteredCommands,
  });
  autocompleteStateRef.current = {
    showSuggestions,
    showCommands,
    suggestions,
    filteredCommands,
  };
  const updateAutocompleteState = useCallback(
    (next: Partial<typeof autocompleteStateRef.current>) => {
      autocompleteStateRef.current = {
        ...autocompleteStateRef.current,
        ...next,
      };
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
  const loadingTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(false);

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
  }, []);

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
    getDraftRevision,
  } = useImageAttachments({
    currentModel,
    onWarning,
    draftAttachments: controlledDraftAttachments,
    setDraftAttachments: setControlledDraftAttachments,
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
    ((text: string, attachments: ChatDraftAttachments) => boolean) | undefined
  >(undefined);
  // The draft an unconfirmed send handed back, and that send's message IDs.
  const unsentDraftRef = useRef<
    { text: string; draftRevision: number; ids: UserMessageIds } | undefined
  >(undefined);
  const handleSubmit = useCallback(
    async (text: string, options?: ChatSubmitOptions) => {
      if (!onSubmit) return;

      const attachments = draftAttachments;
      const hasAttachments = hasChatDraftAttachments(attachments);
      const unsent = unsentDraftRef.current;
      unsentDraftRef.current = undefined;
      // Any edit makes this a new message, which needs its own IDs.
      const unsentIds =
        unsent?.text === text && unsent.draftRevision === getDraftRevision()
          ? unsent.ids
          : undefined;

      if (hasAttachments) {
        clearDraftAttachmentsStateOnly();
      }
      const submittedDraftRevision = getDraftRevision();

      let settled = false;
      let restored = false;
      const restoreDraft = (ids?: UserMessageIds) => {
        // The submitted attachment files are deleted once this settles, and
        // attachments added while the send was pending are a newer draft.
        if (
          !restored &&
          !settled &&
          getDraftRevision() === submittedDraftRevision
        ) {
          restored =
            restoreRejectedDraftRef.current?.(text, attachments) ?? false;
        }
        if (restored && ids) {
          unsentDraftRef.current = {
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
        if (attachments.images.length > 0 && !restored) {
          await deleteDraftImageFiles(attachments.images);
        }
      }
    },
    [
      onSubmit,
      draftAttachments,
      clearDraftAttachmentsStateOnly,
      getDraftRevision,
      deleteDraftImageFiles,
      restoreDraftOnRejectedSubmit,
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
    editorGuidance,
    focusInput,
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
    onOpenHelp,
    filteredCommands,
    availableCommands,
    hiddenCommands,
    isBashMode,
    onBashSubmit,
    onModeToggle,
    onAutonomyLevelCycle,
    onModelCycle,
    onReasoningCycle,
    historyService,
    onToggleBashMode,
    handleImagePaste,
    handleImageFilePathPaste,
    draftAttachments,
    clearDraftAttachments,
    draftPastedBlocksRef,
    onWarning,
    onCopied,
    initialValue,
    initialCursorPosition,
    onInputChange,
    onCursorPositionChange,
    onEditorInputApplied: applyEditorInputToActiveInput,
    width,
    firstLineInset,
    onDownArrowAtBottom,
    onUpArrowAtTop,
    onEmptyLeft,
    onDroidsViewShortcut,
    onQueuedMessagesReviewShortcut,
    onPullQueuedMessageShortcut,
    maxVisibleRows: maxVisibleInputRows,
  });
  restoreRejectedDraftRef.current = (text, attachments) => {
    let restored = false;
    setInput((current) => {
      if (current) return current;
      restored = true;
      return text;
    });
    if (!restored) return false;
    setCursorPosition(text.length);
    // The submit marked this text as already reported; report it again so
    // the parent's copy of the draft is not left empty.
    onInputChange?.(text);
    if (hasChatDraftAttachments(attachments)) {
      setDraftAttachments(attachments);
    }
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
      appendInput: (text: string) => {
        const next = input ? `${input}\n\n${text}` : text;
        setInput(next);
        setCursorPosition(next.length);
      },
      getInput: () => input,
      closeSuggestions: closeAutocompleteMenus,
      focusInput,
    };
    inputApiRef.current = api;
    return () => {
      if (inputApiRef) inputApiRef.current = null;
    };
  }, [
    inputApiRef,
    input,
    setInput,
    setCursorPosition,
    setDraftAttachments,
    closeAutocompleteMenus,
    focusInput,
  ]);

  // Handle suggestions state updates in keyboard handler
  // Implements debouncing (120ms) and stale-result protection for file suggestions
  const updateSuggestions = useCallback(
    async (newInput?: string, newCursorPosition?: number) => {
      const textToCheck = newInput ?? input;
      const positionToCheck = newCursorPosition ?? cursorPosition;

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
          (hiddenCommands?.includes(commandToken.query.toLowerCase()) ||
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
        if (
          ChatFileSuggestions.isInPathContext({
            text: textToCheck,
            cursorPosition: positionToCheck,
          })
        ) {
          const extraction = ChatFileSuggestions.extractPathQuery({
            text: textToCheck,
            cursorPosition: positionToCheck,
          });
          if (extraction) {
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
                .getSuggestions(extraction.pathQuery)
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
                    // Clear loading state
                    if (loadingTimerRef.current) {
                      clearTimeout(loadingTimerRef.current);
                      loadingTimerRef.current = null;
                    }
                    setIsLoadingSuggestions(false);

                    setSuggestions(fileSuggestionsList);
                    setSelectedSuggestionIndex(0);
                    setShowSuggestions(fileSuggestionsList.length > 0);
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
      }

      // Not in any suggestion context - clear everything
      cancelFileSuggestionLookup();
      setSuggestions([]);
      setShowSuggestions(false);
    },
    [
      input,
      cursorPosition,
      fileSuggestions,
      cancelFileSuggestionLookup,
      availableCommands,
      hiddenCommands,
      commandCatalog.status,
      commandsNotice,
      disableSlashCommands,
      disableFileSuggestions,
      setShowCommands,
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
      const result = ChatFileSuggestions.completeFilePath({
        text: currentInput,
        cursorPosition: currentCursorPosition,
        selectedSuggestion: suggestion,
      });
      setInput(result.newText);
      setCursorPosition(result.newCursorPosition);
      setShowSuggestions(false);
      setSuggestions([]);
    },
    [setInput, setCursorPosition, cancelFileSuggestionLookup]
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
    if (!suggestInitialValueOnMount || initialValue.length === 0) return;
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
      '/compress ': t('chatInput.compressHint'),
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
  const skillRanges = useMemo(
    () => (isBashMode ? [] : findSkillTokens(input, skillNames)),
    [input, isBashMode, skillNames]
  );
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
        <Text color={modeColor} dimColor wrap="truncate-end">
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
          skillRanges: clipTextRanges(
            skillRanges,
            bufferStart,
            bufferStart + bufferText.length
          ).map(({ start, end }) => ({
            start: toDisplayColumn(line, bufferText, start),
            end: toDisplayColumn(line, bufferText, end),
          })),
        };
      }),
    [displayLines, lineMapping, cursorLine, viewport.hiddenAbove, skillRanges]
  );

  const inputLines = linesWithKeys.map(
    ({ line, index, stableKey, isCurrentLine, skillRanges: lineRanges }) => (
      <InputLine
        key={stableKey}
        line={line}
        index={index}
        isCurrentLine={isCurrentLine}
        cursorCol={cursorCol}
        skillRanges={lineRanges}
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
        <Text dimColor>
          {t('chatInput.moreAbove', { count: viewport.hiddenAbove })}
        </Text>
      ) : null}
    </Box>
  ) : null;
  const bottomViewportIndicatorLine = viewport.isViewported ? (
    <Box key="input-viewport-hidden-below" width="100%">
      {viewport.hiddenBelow > 0 ? (
        <Text dimColor>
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
      <Text dimColor wrap="truncate-end">
        {belowInputRow}
      </Text>
    </Box>
  ) : null;
  const vimModeLine = vimMode ? (
    <Box paddingLeft={PROMPT_SYMBOLS.continuation.length}>
      <Text dimColor wrap="truncate-end">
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
            <Box flexDirection="column" width="100%">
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
          <Box flexDirection="column" width="100%">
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
          helpText={t('chatInput.navigationHint')}
          width={width}
        />
      )}

      {/* Loading indicator for file suggestions (appears after 200ms delay to avoid flicker) */}
      {isLoadingSuggestions && !showSuggestions && (
        <Box paddingLeft={2}>
          <Text dimColor>{t('chatInput.loadingSuggestions')}</Text>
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
