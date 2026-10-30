/**
 * Custom hook for handling complex keyboard input in chat components
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { QueuePlacement } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import { isSkillSlashCommand } from '@/commands/slashCommandMenuGroups';
import { PASTE_KEY_GUARD_WINDOW_MS } from '@/components/chat/constants';
import { calculateChatInputMaxLineWidth } from '@/components/chat/viewportBudget';
import { wrapText } from '@/components/chat/wrapText';
import {
  buildTextInputWrappedLayout,
  getTextInputViewport,
  locateTextInputCursor,
  moveTextInputCursorRow,
} from '@/components/common/inputLayout';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import {
  getNonTmuxRepeatedKeySequenceResetMs,
  getRepeatedKeySequenceTimeoutMs,
} from '@/hooks/repeatedKeySequence';
import type {
  ChatKeyboardInputParams,
  ChatKeyboardInputResult,
  RepeatedKeyId,
  RepeatedKeyResolution,
} from '@/hooks/types';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import {
  KeyEventKind,
  NamedKey,
  TextEditingIntent,
  VimMode,
} from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import {
  hasAltFamily,
  isChar,
  isCtrlLetter,
  isKey,
  plainChar,
} from '@/keyboard/keyEventMatcher';
import { resolveTextEditingIntent } from '@/keyboard/textEditingIntents';
import type {
  KeyEvent,
  KeyPress,
  TextSpan,
  VimEngineState,
  VimKeyResult,
} from '@/keyboard/types';
import {
  clearPendingVimInput,
  createVimState,
  enterVimNormalMode,
  expandRangeToSpans,
  handleVimNormalModeKey,
  hasPendingVimInput,
  resetVimStateAfterSubmit,
} from '@/keyboard/vimEngine';
import { getEditorService } from '@/services/EditorService';
import { getSettingsService } from '@/services/SettingsService';
import type { OpenTextInEditorResult } from '@/services/types';
import { hasChatDraftAttachments } from '@/utils/chatDraftAttachments';
import {
  copyToClipboard,
  looksLikeImageFilePath,
  readFromClipboard,
} from '@/utils/clipboard';
import {
  completeSlashCommandToken,
  extractSlashCommandToken,
  selectSlashCommandForCompletion,
} from '@/utils/commandMatching';
import { displayWidth as getDisplayWidth } from '@/utils/displayWidth';
import { detectEditor } from '@/utils/editorDetection';
import {
  classifyKeyEvent,
  flushInputLatencyMetrics,
  getRowCountBucket,
  recordInputPerformanceSample,
  recordInputLatency,
} from '@/utils/inputLatencyMetrics';
import {
  applyEnterNewline,
  deleteWordAfterCursor as deleteWordAfterCursorUtil,
  deleteWordBeforeCursor as deleteWordBeforeCursorUtil,
  findNextWordBoundary,
  findPreviousWordBoundary,
  stripAnsiEscapeSequences,
} from '@/utils/textEditing';

type PendingEditorState = Extract<
  OpenTextInEditorResult,
  { success: true; isAsyncEditor: true }
>;

interface PastedTextOrImageOptions {
  allowClipboardImage?: boolean;
  allowTextInsert?: boolean;
  /**
   * True when the paste arrived with trusted framing (bracketed-paste event
   * or a programmatic clipboard read), so embedded newlines can never leak
   * as separate key events. An Enter inside the paste guard window is then a
   * deliberate keypress and is deferred instead of dropped.
   */
  framedPaste?: boolean;
}

interface PreparedPastedTextOrImage {
  normalizedText: string;
  imageFilePathText?: string;
}

// Platform detection
const isWindows = process.platform === 'win32';
const INPUT_COMMIT_METRIC_STALE_MS = 250;

function normalizePastedText(text: string | null | undefined): string {
  return (text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u2028/g, '\n')
    .replace(/\u2029/g, '\n')
    .replace(/\v/g, '\n')
    .replace(/\f/g, '\n');
}

function getImageFilePathPasteText(text: string): string | undefined {
  const trimmedText = text.trim();
  return trimmedText && looksLikeImageFilePath(trimmedText)
    ? trimmedText
    : undefined;
}

function preparePastedTextOrImage(
  text: string | null | undefined
): PreparedPastedTextOrImage {
  const normalizedText = normalizePastedText(text);
  const imageFilePathText = getImageFilePathPasteText(normalizedText);
  return {
    normalizedText,
    ...(imageFilePathText !== undefined && { imageFilePathText }),
  };
}

function getExactCommandTextFromInput(
  inputText: string,
  commands: ChatKeyboardInputParams['filteredCommands']
): string | null {
  const match = inputText.match(/^\/([^\s]+)([\s\S]*)$/);
  if (!match) {
    return null;
  }

  const exactCommand = commands?.find(
    (command) => command.name.toLowerCase() === match[1].toLowerCase()
  );
  if (!exactCommand) {
    return null;
  }

  return `/${exactCommand.name}${match[2]}`;
}

function namesHiddenCommand(
  inputText: string,
  hiddenCommands: readonly string[] | undefined
): boolean {
  const name = inputText.match(/^\/(\S+)/)?.[1];
  return (
    name !== undefined &&
    (hiddenCommands?.includes(name.toLowerCase()) ?? false)
  );
}

export function prunePastedBlocksMissingFromDrafts(
  pastedBlocks: Map<string, string>,
  drafts: readonly string[]
): Map<string, string> {
  let nextPastedBlocks: Map<string, string> | undefined;

  for (const placeholder of pastedBlocks.keys()) {
    if (!drafts.some((draft) => draft.includes(placeholder))) {
      nextPastedBlocks ??= new Map(pastedBlocks);
      nextPastedBlocks.delete(placeholder);
    }
  }

  return nextPastedBlocks ?? pastedBlocks;
}

function findPastedBlockSpans(
  pastedBlocks: Map<string, string>,
  input: string
): TextSpan[] {
  const spans: TextSpan[] = [];
  for (const placeholder of pastedBlocks.keys()) {
    for (
      let start = input.indexOf(placeholder);
      start !== -1;
      start = input.indexOf(placeholder, start + placeholder.length)
    ) {
      spans.push({ start, end: start + placeholder.length });
    }
  }
  return spans;
}

// Placeholders are atomic: submit expands them by exact match, so a cursor
// resting inside one would let any edit silently drop the paste. Moves that
// land inside snap to the edge in the direction of travel.
function snapCursorOutOfPastedBlocks(
  pastedBlocks: Map<string, string>,
  input: string,
  cursor: number,
  previousCursor: number
): number {
  const span = findPastedBlockSpans(pastedBlocks, input).find(
    ({ start, end }) => start < cursor && cursor < end
  );
  if (!span) {
    return cursor;
  }
  return cursor > previousCursor ? span.end : span.start;
}

function sanitizePastedTextForDisplay(text: string): string {
  return Array.from(stripAnsiEscapeSequences(text))
    .filter((char) => {
      const code = char.charCodeAt(0);
      return !(
        (code >= 0 && code <= 8) ||
        (code >= 14 && code <= 31) ||
        code === 127
      );
    })
    .join('');
}

/**
 * Custom hook for handling keyboard input in the chat interface
 */
export function useChatKeyboardInput({
  showSuggestions,
  showCommands,
  selectedSuggestionIndex,
  setSelectedSuggestionIndex: setSelectedSuggestionIndexState,
  closeAutocompleteMenus,
  setShowCommands,
  getAutocompleteState,
  selectSuggestion,
  updateSuggestions,
  onSubmit,
  onEscape,
  onRewindShortcut,
  isFocused = true,
  onOpenHelp,
  filteredCommands = [],
  availableCommands = filteredCommands,
  hiddenCommands,
  isBashMode = false,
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
  initialValue = '',
  initialCursorPosition,
  onInputChange,
  onCursorPositionChange,
  onEditorInputApplied,
  width,
  firstLineInset,
  maxVisibleRows,
  onDownArrowAtBottom,
  onUpArrowAtTop,
  onEmptyLeft,
  onDroidsViewShortcut,
  onQueuedMessagesReviewShortcut,
  onPullQueuedMessageShortcut,
  onWarning,
  onCopied,
}: ChatKeyboardInputParams): ChatKeyboardInputResult {
  // Pasted text blocks (placeholder -> original paste). A parent that keeps
  // the draft across remounts owns the map so the labels in that draft still
  // expand; otherwise the hook keeps its own. The state only triggers renders.
  const [, setPastedBlocksState] = useState<Map<string, string>>(new Map());
  const localPastedBlocksRef = useRef<Map<string, string>>(new Map());
  const pastedBlocksRef = draftPastedBlocksRef ?? localPastedBlocksRef;
  const setPastedBlocks = useCallback(
    (
      value:
        | Map<string, string>
        | ((prev: Map<string, string>) => Map<string, string>)
    ) => {
      const nextValue =
        typeof value === 'function' ? value(pastedBlocksRef.current) : value;
      pastedBlocksRef.current = nextValue;
      setPastedBlocksState(nextValue);
    },
    [pastedBlocksRef]
  );
  const pastedBlockCounter = useRef(0);

  /**
   * Helper function to expand pasted text placeholders
   */
  const expandPastedText = useCallback(
    (text: string): string => {
      let expandedText = text;
      const pastedBlocks = pastedBlocksRef.current;

      for (const [placeholder, actualText] of pastedBlocks) {
        if (expandedText.includes(placeholder)) {
          expandedText = expandedText.split(placeholder).join(actualText);
        }
      }

      return expandedText;
    },
    [pastedBlocksRef]
  );

  // Internal state management for input and cursor position
  const [input, setInputState] = useState(initialValue);
  // Key handlers read `inputRef`/`cursorPositionRef`, never the render
  // closure: a burst of key events is delivered in one turn and React batches
  // their setState calls into a single commit, so the second event must see
  // the first event's edit. Both setters mirror into their ref synchronously.
  const inputRef = useRef(input);
  const clearedDraftBeforeDoubleEscapeRef = useRef<
    { input: string; cursorPosition: number } | undefined
  >(undefined);
  // Vim keybindings: engine state lives in a ref (read on every keypress).
  const vimStateRef = useRef<VimEngineState>(createVimState());
  // A stored paste lives while any draft that can still come back shows its
  // label: the input itself, the draft history navigation returns to, the
  // draft a double Escape cleared for a third Escape to restore, and text
  // vim's register and undo stack can bring back (p, u).
  const prunePastedBlocks = useCallback(() => {
    const { register, undoStack } = vimStateRef.current;
    const prunedBlocks = prunePastedBlocksMissingFromDrafts(
      pastedBlocksRef.current,
      [
        inputRef.current,
        historyService?.getSavedDraft() ?? '',
        clearedDraftBeforeDoubleEscapeRef.current?.input ?? '',
        register?.text ?? '',
        ...undoStack.map((entry) => entry.text),
      ]
    );
    if (prunedBlocks !== pastedBlocksRef.current) {
      setPastedBlocks(prunedBlocks);
    }
  }, [historyService, setPastedBlocks]);
  // Submitting or replacing the draft drops its pastes, except the ones vim's
  // register still holds: the register outlives the draft, so p must keep
  // pasting the full content rather than a bare label.
  const clearPastedBlocksForNewDraft = useCallback(() => {
    const registerText = vimStateRef.current.register?.text;
    setPastedBlocks(
      registerText
        ? prunePastedBlocksMissingFromDrafts(pastedBlocksRef.current, [
            registerText,
          ])
        : new Map()
    );
    pastedBlockCounter.current = 0;
  }, [setPastedBlocks]);
  const setInput = useCallback(
    (value: string | ((prev: string) => string)) => {
      const next =
        typeof value === 'function' ? value(inputRef.current) : value;
      inputRef.current = next;
      setInputState(next);
      prunePastedBlocks();
    },
    [prunePastedBlocks]
  );
  const [cursorPosition, setCursorPositionState] = useState(() =>
    Math.max(0, Math.min(initialCursorPosition ?? 0, initialValue.length))
  );
  const cursorPositionRef = useRef(cursorPosition);
  const onCursorPositionChangeRef = useRef(onCursorPositionChange);
  onCursorPositionChangeRef.current = onCursorPositionChange;
  const setCursorPosition = useCallback(
    (value: number | ((prev: number) => number)) => {
      const previous = cursorPositionRef.current;
      const next = snapCursorOutOfPastedBlocks(
        pastedBlocksRef.current,
        inputRef.current,
        typeof value === 'function' ? value(previous) : value,
        previous
      );
      cursorPositionRef.current = next;
      setCursorPositionState(next);
      onCursorPositionChangeRef.current?.(next);
    },
    []
  );
  // The parent owns the highlighted popup row and may reset it between
  // renders; handler-driven moves mirror into the ref so an arrow followed by
  // Tab/Enter in the same turn selects the row the arrow landed on.
  const selectedSuggestionIndexRef = useRef(selectedSuggestionIndex);
  selectedSuggestionIndexRef.current = selectedSuggestionIndex;
  const setSelectedSuggestionIndex = useCallback(
    (value: number | ((prev: number) => number)) => {
      const next =
        typeof value === 'function'
          ? value(selectedSuggestionIndexRef.current)
          : value;
      selectedSuggestionIndexRef.current = next;
      setSelectedSuggestionIndexState(next);
    },
    [setSelectedSuggestionIndexState]
  );
  // Input and cursor at the last arrow move in the command menu. While both
  // still match, the highlighted row is an explicit choice that wins over a
  // typed name that happens to be an exact command. Moving the cursor re-filters
  // the menu and resets the highlight, so it must invalidate the choice too.
  const commandHighlightChosenAtRef = useRef<{
    input: string;
    cursorPosition: number;
  } | null>(null);
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const focusInput = useCallback(() => {
    isFocusedRef.current = true;
  }, []);
  const isBashModeRef = useRef(isBashMode);
  isBashModeRef.current = isBashMode;
  const toggleBashMode = useCallback((): boolean => {
    if (!onToggleBashMode) {
      return false;
    }
    isBashModeRef.current = !isBashModeRef.current;
    onToggleBashMode();
    return true;
  }, [onToggleBashMode]);
  const ignoredInputChangeValueRef = useRef<string | undefined>(undefined);
  const ignoredClearedInputChangeRef = useRef(false);
  // Reports follow the input, not the callback's identity. A parent that passes
  // a new callback on every render can re-render many times in one task (one
  // sync commit per store update); reporting the unchanged draft after each of
  // those commits sets its state every time and trips React's nested-update
  // limit.
  const onInputChangeRef = useRef(onInputChange);
  onInputChangeRef.current = onInputChange;
  const reportedInputRef = useRef<string | undefined>(undefined);
  const reportInputChange = useCallback((value: string) => {
    reportedInputRef.current = value;
    onInputChangeRef.current?.(value);
  }, []);

  useEffect(() => {
    if (ignoredClearedInputChangeRef.current && input === '') {
      // Once the clear lands, a late run for the submitted text can no longer
      // come, so that text arriving again (a history recall) is a real change.
      ignoredClearedInputChangeRef.current = false;
      ignoredInputChangeValueRef.current = undefined;
      return;
    }

    if (ignoredInputChangeValueRef.current !== undefined) {
      if (ignoredInputChangeValueRef.current === input) {
        ignoredInputChangeValueRef.current = undefined;
        return;
      }

      ignoredInputChangeValueRef.current = undefined;
      ignoredClearedInputChangeRef.current = false;
    }

    // Report the live value, not this commit's: keys can be handled between a
    // commit and its passive effects, and the input can unmount before the
    // newer commit's effect runs, so `input` may already be stale here.
    reportInputChange(inputRef.current);
  }, [input]);

  // A clear and a restore of the same text in one batch (Enter, then Up
  // recalls it) leave `input` unchanged, so the effect above never runs.
  useEffect(() => {
    if (inputRef.current !== reportedInputRef.current) {
      reportInputChange(inputRef.current);
    }
  });

  const ignoreSubmittedInputChangeEffects = useCallback(
    (submittedInput: string) => {
      ignoredInputChangeValueRef.current = submittedInput;
      ignoredClearedInputChangeRef.current = true;
    },
    []
  );

  const createPastedBlockPlaceholder = useCallback(
    (preview: string, lineCount: number): string => {
      const basePlaceholder = `[${preview}... ${lineCount} lines]`;
      const pastedBlocks = pastedBlocksRef.current;
      if (!pastedBlocks.has(basePlaceholder)) {
        return basePlaceholder;
      }

      let placeholder: string;
      do {
        pastedBlockCounter.current += 1;
        placeholder = `[${preview}... ${lineCount} lines, paste ${pastedBlockCounter.current}]`;
      } while (pastedBlocks.has(placeholder));

      return placeholder;
    },
    []
  );

  // Track ongoing paste operation to prevent accidental message sending.
  // Framed pastes defer an in-window Enter until the window closes (the
  // keypress was deliberate); unframed pastes drop it (it may be the paste's
  // own trailing newline arriving as a separate event).
  const isPastingRef = useRef(false);
  const pasteWindowFramedRef = useRef(true);
  const pendingPasteEnterRef = useRef<KeyPress | undefined>(undefined);
  const pasteResetTimeoutRef = useRef<NodeJS.Timeout | undefined>(undefined);
  const pendingAsyncPasteCountRef = useRef(0);

  // Vim keybindings: the mode mirrors vimStateRef into state so the UI can
  // render an indicator.
  const [vimInputMode, setVimInputMode] = useState<VimMode>(VimMode.Insert);
  const isVimModeEnabled = getSettingsService().getVimMode();

  // Every submit returns the next prompt to vim INSERT mode. Deliberately not
  // gated on isVimModeEnabled: it is a no-op while vim is off, and because
  // vim can only be toggled through a submitted command (/vim, /settings),
  // this reset is also what keeps stale NORMAL state from surviving a toggle.
  const resetVimForNextPrompt = useCallback((): void => {
    vimStateRef.current = resetVimStateAfterSubmit(vimStateRef.current);
    setVimInputMode(VimMode.Insert);
  }, []);

  // Every submit path goes through here, so none can send a bare paste label
  // or leave the submitted draft's pastes and vim state behind.
  const takeDraftForSubmit = useCallback(
    (text: string): string => {
      const expandedText = expandPastedText(text);
      clearPastedBlocksForNewDraft();
      resetVimForNextPrompt();
      return expandedText;
    },
    [expandPastedText, clearPastedBlocksForNewDraft, resetVimForNextPrompt]
  );

  const repeatedKeySequenceRef = useRef<RepeatedKeyResolution | undefined>(
    undefined
  );
  const repeatedKeySequenceTimerRef = useRef<NodeJS.Timeout | undefined>(
    undefined
  );

  // Log hook initialization only once
  const isInitializedRef = useRef(false);
  if (!isInitializedRef.current) {
    isInitializedRef.current = true;
  }

  // Check if KeypressProvider is available
  let keypressProvider: ReturnType<typeof useKeypressProvider> | null = null;
  try {
    keypressProvider = useKeypressProvider();
  } catch {
    // KeypressProvider not available
  }

  // Refs to track the latest input and cursor position
  // Dedupe moved to KeypressProvider
  const keyHandlerRef = useRef<(event: KeyPress) => boolean>(() => false);
  const pendingCommitMetricRef = useRef<
    Array<{ startedAtMs: number; inputKind: string }>
  >([]);
  const pendingCommitClearTimerRef = useRef<NodeJS.Timeout | undefined>(
    undefined
  );
  const pendingEditorRef = useRef<PendingEditorState | null>(null);
  const [pendingEditorState, setPendingEditorState] =
    useState<PendingEditorState | null>(null);
  const [isOpeningEditor, setIsOpeningEditor] = useState(false);
  const isOpeningEditorRef = useRef(false);
  const [editorGuidance, setEditorGuidance] = useState<string | null>(null);

  const setPendingEditor = useCallback((next: PendingEditorState | null) => {
    pendingEditorRef.current = next;
    setPendingEditorState(next);
  }, []);

  const canNavigateFromEmpty = useCallback((): boolean => {
    const autocomplete = getAutocompleteState();
    return (
      inputRef.current.length === 0 &&
      !isBashModeRef.current &&
      !autocomplete.showCommands &&
      !autocomplete.showSuggestions &&
      !pendingEditorRef.current &&
      !isOpeningEditorRef.current &&
      pastedBlocksRef.current.size === 0 &&
      !(draftAttachments && hasChatDraftAttachments(draftAttachments))
    );
  }, [draftAttachments, getAutocompleteState]);

  const markPasteInProgress = useCallback((framed: boolean) => {
    // One unframed chunk taints the whole window: a deferred Enter could be
    // that chunk's trailing newline, so the window falls back to dropping.
    pasteWindowFramedRef.current = isPastingRef.current
      ? pasteWindowFramedRef.current && framed
      : framed;
    isPastingRef.current = true;
    if (pasteResetTimeoutRef.current) {
      clearTimeout(pasteResetTimeoutRef.current);
    }
    pasteResetTimeoutRef.current = setTimeout(() => {
      isPastingRef.current = false;
      pasteResetTimeoutRef.current = undefined;
      const pendingEnter = pendingPasteEnterRef.current;
      pendingPasteEnterRef.current = undefined;
      // Replayed through the full dispatch so a menu the paste opened gets
      // to select, exactly as if the key had arrived after the window.
      if (pendingEnter && pasteWindowFramedRef.current) {
        keyHandlerRef.current(pendingEnter);
      }
    }, PASTE_KEY_GUARD_WINDOW_MS);
  }, []);

  useMountEffect(() => () => {
    if (pasteResetTimeoutRef.current) {
      clearTimeout(pasteResetTimeoutRef.current);
    }
    pendingPasteEnterRef.current = undefined;
    if (pendingCommitClearTimerRef.current) {
      clearTimeout(pendingCommitClearTimerRef.current);
    }
    const pendingEditor = pendingEditorRef.current;
    pendingEditorRef.current = null;
    if (pendingEditor) {
      void pendingEditor.cleanup().catch((error) => {
        logWarn(
          '[useChatKeyboardInput] Failed to clean up pending editor on unmount',
          {
            error,
          }
        );
      });
    }
    flushInputLatencyMetrics();
  });

  // ===== UTILITY FUNCTIONS =====

  /**
   * Jump to previous word
   * Uses CJK-aware word boundary detection: CJK characters are navigated
   * one at a time since CJK languages don't use space-separated words.
   */
  const jumpToPreviousWord = useCallback((): void => {
    const currentInput = inputRef.current;
    const currentCursorPos = cursorPositionRef.current;
    if (currentCursorPos === 0) {
      return;
    }

    const newPos = findPreviousWordBoundary(currentInput, currentCursorPos);
    setCursorPosition(Math.max(0, newPos));
  }, [setCursorPosition]);

  /**
   * Jump to next word
   * Uses CJK-aware word boundary detection: CJK characters are navigated
   * one at a time since CJK languages don't use space-separated words.
   */
  const jumpToNextWord = useCallback((): void => {
    const currentInput = inputRef.current;
    const currentCursorPos = cursorPositionRef.current;
    if (currentCursorPos >= currentInput.length) {
      return;
    }

    const newPos = findNextWordBoundary(currentInput, currentCursorPos);
    setCursorPosition(Math.min(currentInput.length, newPos));
  }, [setCursorPosition]);

  /**
   * Jump to start of current line
   */
  const jumpToLineStart = useCallback((): void => {
    const currentInput = inputRef.current;
    const currentCursorPos = cursorPositionRef.current;
    const lines = currentInput.split('\n');
    let currentLine = 0;
    let charCount = 0;

    for (let i = 0; i < lines.length; i++) {
      if (charCount + lines[i].length >= currentCursorPos) {
        currentLine = i;
        break;
      }
      charCount += lines[i].length + 1;
    }

    let newPosition = 0;
    for (let i = 0; i < currentLine; i++) {
      newPosition += lines[i].length + 1;
    }
    setCursorPosition(newPosition);
    void updateSuggestions(currentInput, newPosition);
  }, [setCursorPosition, updateSuggestions]);

  /**
   * Jump to end of current line
   */
  const jumpToLineEnd = useCallback((): void => {
    const currentInput = inputRef.current;
    const currentCursorPos = cursorPositionRef.current;
    const lines = currentInput.split('\n');
    let currentLine = 0;
    let charCount = 0;

    for (let i = 0; i < lines.length; i++) {
      if (charCount + lines[i].length >= currentCursorPos) {
        currentLine = i;
        break;
      }
      charCount += lines[i].length + 1;
    }

    let newPosition = 0;
    for (let i = 0; i <= currentLine; i++) {
      newPosition += lines[i].length;
      if (i < currentLine) {
        newPosition += 1;
      }
    }
    setCursorPosition(newPosition);
    void updateSuggestions(currentInput, newPosition);
  }, [setCursorPosition, updateSuggestions]);

  const jumpToInputEnd = useCallback((): void => {
    const currentInput = inputRef.current;
    if (cursorPositionRef.current === currentInput.length) {
      return;
    }

    const newPosition = currentInput.length;
    setCursorPosition(newPosition);
    void updateSuggestions(currentInput, newPosition);
  }, [setCursorPosition, updateSuggestions]);

  const wrappedLayout = useMemo(
    () =>
      buildTextInputWrappedLayout({
        value: input,
        maxLineWidth: calculateChatInputMaxLineWidth(width),
        firstLineInset,
      }),
    [firstLineInset, input, width]
  );

  const layout = useMemo(
    () =>
      locateTextInputCursor({ wrappedLayout, cursorOffset: cursorPosition }),
    [cursorPosition, wrappedLayout]
  );

  const viewport = useMemo(
    () => getTextInputViewport({ layout, maxVisibleRows }),
    [layout, maxVisibleRows]
  );

  // The memoized layout describes the last render. An earlier key event in
  // the same turn may already have moved the refs past it, so up/down
  // navigation lays out the live buffer when they disagree.
  const resolveLiveLayout = useCallback(() => {
    const liveInput = inputRef.current;
    const liveCursor = cursorPositionRef.current;
    if (liveInput === input && liveCursor === cursorPosition) {
      return layout;
    }
    return locateTextInputCursor({
      wrappedLayout: buildTextInputWrappedLayout({
        value: liveInput,
        maxLineWidth: calculateChatInputMaxLineWidth(width),
        firstLineInset,
      }),
      cursorOffset: liveCursor,
    });
  }, [cursorPosition, firstLineInset, input, layout, width]);

  useLayoutEffect(() => {
    const pending = pendingCommitMetricRef.current;
    if (pending.length === 0) return;
    pendingCommitMetricRef.current = [];
    if (pendingCommitClearTimerRef.current) {
      clearTimeout(pendingCommitClearTimerRef.current);
      pendingCommitClearTimerRef.current = undefined;
    }
    const committedAtMs = performance.now();
    const committedSamples = pending.filter(
      (sample) =>
        committedAtMs - sample.startedAtMs <= INPUT_COMMIT_METRIC_STALE_MS
    );
    if (committedSamples.length === 0) {
      return;
    }
    for (const sample of committedSamples) {
      recordInputLatency(
        Metric.CLI_TUI_INPUT_COMMIT_LATENCY,
        committedAtMs - sample.startedAtMs,
        { inputKind: sample.inputKind }
      );
    }
    const commitSample = committedSamples[committedSamples.length - 1]!;
    recordInputPerformanceSample(
      Metric.CLI_TUI_INPUT_LAYOUT_ROWS,
      layout.displayLines.length,
      {
        inputKind: commitSample.inputKind,
        viewported: String(viewport.isViewported),
        renderedRowsBucket: getRowCountBucket(viewport.rowCount),
        layoutRowsBucket: getRowCountBucket(layout.displayLines.length),
      }
    );
    recordInputPerformanceSample(
      Metric.CLI_TUI_INPUT_HIDDEN_ROWS,
      viewport.hiddenAbove + viewport.hiddenBelow,
      {
        inputKind: commitSample.inputKind,
        viewported: String(viewport.isViewported),
        renderedRowsBucket: getRowCountBucket(viewport.rowCount),
        hiddenRowsBucket: getRowCountBucket(
          viewport.hiddenAbove + viewport.hiddenBelow
        ),
      }
    );
    const timer = setTimeout(() => {
      recordInputLatency(
        Metric.CLI_TUI_INPUT_FRAME_LATENCY,
        performance.now() - committedAtMs,
        { inputKind: commitSample.inputKind }
      );
    }, 0);
    timer.unref?.();
  }, [input, cursorPosition, layout, showCommands, showSuggestions, viewport]);

  /**
   * Delete the buffer range [start, end), widened to whole pasted-block
   * placeholders so a deletion never leaves a partial label behind.
   */
  const deleteRange = useCallback(
    (start: number, end: number): void => {
      if (start < 0 || start >= end) {
        return;
      }
      const currentInput = inputRef.current;
      const range = expandRangeToSpans(
        findPastedBlockSpans(pastedBlocksRef.current, currentInput),
        { start, end }
      );
      const newInput =
        currentInput.slice(0, range.start) + currentInput.slice(range.end);
      setInput(newInput);
      setCursorPosition(range.start);
      void updateSuggestions(newInput, range.start);
    },
    [setInput, setCursorPosition, updateSuggestions]
  );

  const deleteCharBeforeCursor = useCallback((): void => {
    const currentCursorPos = cursorPositionRef.current;
    deleteRange(currentCursorPos - 1, currentCursorPos);
  }, [deleteRange]);

  const deleteCharAfterCursor = useCallback((): void => {
    const currentCursorPos = cursorPositionRef.current;
    deleteRange(
      currentCursorPos,
      Math.min(currentCursorPos + 1, inputRef.current.length)
    );
  }, [deleteRange]);

  /**
   * Delete word before cursor
   * Uses CJK-aware word deletion: CJK characters are deleted one at a time
   * since CJK languages don't use space-separated words.
   */
  const deleteWordBeforeCursor = useCallback((): void => {
    const currentCursorPos = cursorPositionRef.current;
    const { cursorOffset } = deleteWordBeforeCursorUtil(
      inputRef.current,
      currentCursorPos
    );
    deleteRange(cursorOffset, currentCursorPos);
  }, [deleteRange]);

  /**
   * Delete word after cursor (Option+D / ESC d)
   * Uses CJK-aware word deletion: CJK characters are deleted one at a time
   * since CJK languages don't use space-separated words.
   */
  const deleteWordAfterCursor = useCallback((): void => {
    const currentInput = inputRef.current;
    const currentCursorPos = cursorPositionRef.current;
    const { value } = deleteWordAfterCursorUtil(currentInput, currentCursorPos);
    deleteRange(
      currentCursorPos,
      currentCursorPos + currentInput.length - value.length
    );
  }, [deleteRange]);

  /**
   * Delete to start of current line (Cmd/Ctrl+Backspace/Delete semantics)
   * - Deletes only content to the left of the cursor
   * - If cursor is at start of the line, remove the preceding newline (join with previous line)
   */
  const deleteCurrentLine = useCallback((): void => {
    const currentCursorPos = cursorPositionRef.current;
    const lineStart =
      inputRef.current.slice(0, currentCursorPos).lastIndexOf('\n') + 1;
    if (currentCursorPos === lineStart) {
      deleteRange(lineStart - 1, lineStart);
      return;
    }
    deleteRange(lineStart, currentCursorPos);
  }, [deleteRange]);

  /**
   * Delete from cursor to end of line
   */
  const deleteToEndOfLine = useCallback((): void => {
    const currentInput = inputRef.current;
    const currentCursorPos = cursorPositionRef.current;
    const nextNewline = currentInput.indexOf('\n', currentCursorPos);
    deleteRange(
      currentCursorPos,
      nextNewline === -1 ? currentInput.length : nextNewline
    );
  }, [deleteRange]);

  /**
   * Helper function to insert text at cursor position
   */
  const insertTextAtCursor = useCallback(
    (
      textToInsert: string,
      isPasted: boolean = false,
      framedPaste: boolean = false
    ) => {
      const currentInput = inputRef.current;
      const currentCursorPos = cursorPositionRef.current;
      const safeCurrentPosition = Math.max(
        0,
        Math.min(currentCursorPos, currentInput.length)
      );
      const before = currentInput.substring(0, safeCurrentPosition);
      const after = currentInput.substring(safeCurrentPosition);

      let displayText = textToInsert;

      // If this is pasted text, check if it should be shortened
      if (isPasted) {
        // Keep the original text for storage (before any sanitization)
        const originalText = textToInsert;

        // Sanitize pasted text to prevent control sequences in display
        displayText = sanitizePastedTextForDisplay(textToInsert);

        // Open the paste key-guard window: an Enter inside it is deferred
        // (framed paste) or dropped (unframed).
        markPasteInProgress(framedPaste);

        // Check if text should be wrapped with [...] format
        const charCount = originalText.length;
        const rawLineCount = originalText.split('\n').length;

        // Only wrap if text is > 400 characters OR > 8 lines
        const shouldWrap = charCount > 400 || rawLineCount > 8;

        if (shouldWrap) {
          let lineCount = 0;

          if (width) {
            // Calculate how many visual lines the text would occupy
            // Use display width to handle wide characters (CJK, emoji, etc.)
            const allLines = originalText
              .split('\n')
              .flatMap((line) =>
                getDisplayWidth(line) > width ? wrapText(line, width) : [line]
              );
            lineCount = allLines.length;
          } else {
            // Use raw line count when width not available
            lineCount = rawLineCount;
          }

          // Get first 50 characters for preview (from sanitized text for clean display)
          // Convert tabs to spaces in preview to avoid display issues
          const preview = displayText
            .substring(0, 50)
            .replace(/\n/g, ' ')
            .replace(/\t/g, ' ')
            .trim();
          const wrappedText = createPastedBlockPlaceholder(preview, lineCount);

          // CRITICAL: Store the ORIGINAL FULL TEXT in the map, not the sanitized version
          // This ensures the full content is sent to the LLM when expanded
          setPastedBlocks((prev) => {
            const newMap = new Map(prev);
            newMap.set(wrappedText, originalText);
            return newMap;
          });

          displayText = wrappedText;
        }
      }

      const newInput = before + displayText + after;
      const newCursorPosition = before.length + displayText.length;

      // Apply the changes
      setInput(newInput);
      setCursorPosition(newCursorPosition);
      void updateSuggestions(newInput, newCursorPosition);
    },
    [
      width,
      setInput,
      setCursorPosition,
      updateSuggestions,
      setPastedBlocks,
      markPasteInProgress,
      createPastedBlockPlaceholder,
    ]
  );

  const tryPasteImageFromClipboard = useCallback(async (): Promise<boolean> => {
    if (!handleImagePaste) {
      return false;
    }

    return await handleImagePaste();
  }, [handleImagePaste]);

  const handlePastedTextOrImage = useCallback(
    async (
      paste: PreparedPastedTextOrImage,
      {
        allowClipboardImage = true,
        allowTextInsert = true,
        framedPaste = false,
      }: PastedTextOrImageOptions = {}
    ): Promise<boolean> => {
      pendingAsyncPasteCountRef.current += 1;
      try {
        if (paste.normalizedText.length === 0) {
          if (!allowClipboardImage) {
            return false;
          }
          return await tryPasteImageFromClipboard();
        }

        if (paste.imageFilePathText && handleImageFilePathPaste) {
          const handled = await handleImageFilePathPaste(
            paste.imageFilePathText
          );
          if (handled) {
            return true;
          }
        }

        if (!allowTextInsert) {
          return false;
        }

        insertTextAtCursor(paste.normalizedText, true, framedPaste);
        return true;
      } finally {
        pendingAsyncPasteCountRef.current -= 1;
      }
    },
    [handleImageFilePathPaste, insertTextAtCursor, tryPasteImageFromClipboard]
  );

  const pasteFromClipboardTextOrImage = useCallback(async (): Promise<void> => {
    pendingAsyncPasteCountRef.current += 1;
    try {
      await handlePastedTextOrImage(
        preparePastedTextOrImage(await readFromClipboard()),
        { framedPaste: true }
      );
    } finally {
      pendingAsyncPasteCountRef.current -= 1;
    }
  }, [handlePastedTextOrImage]);

  // ===== HANDLER IMPLEMENTATIONS =====

  const clearRepeatedKeySequenceTimer = useCallback((): void => {
    if (repeatedKeySequenceTimerRef.current) {
      clearTimeout(repeatedKeySequenceTimerRef.current);
      repeatedKeySequenceTimerRef.current = undefined;
    }
  }, []);

  const resetRepeatedKeySequence = useCallback((): void => {
    repeatedKeySequenceRef.current = undefined;
    clearedDraftBeforeDoubleEscapeRef.current = undefined;
    prunePastedBlocks();
    clearRepeatedKeySequenceTimer();
  }, [clearRepeatedKeySequenceTimer, prunePastedBlocks]);

  const resolveEscapeSequence = useCallback(
    (count: number): void => {
      if (count === 1) {
        return;
      }

      if (count === 2) {
        if (inputRef.current.length === 0) {
          return;
        }

        clearedDraftBeforeDoubleEscapeRef.current = {
          input: inputRef.current,
          cursorPosition: cursorPositionRef.current,
        };
        setInput('');
        setCursorPosition(0);
        void updateSuggestions('', 0);
        return;
      }

      if (count >= 3) {
        const clearedDraft = clearedDraftBeforeDoubleEscapeRef.current;
        if (clearedDraft) {
          ignoredInputChangeValueRef.current = '';
          setInput(clearedDraft.input);
          setCursorPosition(clearedDraft.cursorPosition);
          reportInputChange(clearedDraft.input);
          void updateSuggestions(
            clearedDraft.input,
            clearedDraft.cursorPosition
          );
        }
        void onRewindShortcut?.({ keyId: 'escape', count });
      }
    },
    [
      reportInputChange,
      onRewindShortcut,
      setInput,
      setCursorPosition,
      updateSuggestions,
    ]
  );

  const resolveRepeatedKeySequence = useCallback(
    ({ keyId, count }: RepeatedKeyResolution): void => {
      switch (keyId) {
        case 'escape':
          resolveEscapeSequence(count);
          return;
        default: {
          const exhaustiveKeyId: never = keyId;
          return exhaustiveKeyId;
        }
      }
    },
    [resolveEscapeSequence]
  );

  const handleRepeatedKeyPress = useCallback(
    (keyId: RepeatedKeyId, onFirstPress?: () => void): boolean => {
      const activeSequence = repeatedKeySequenceRef.current;
      const nextSequence: RepeatedKeyResolution =
        activeSequence?.keyId === keyId
          ? { keyId, count: activeSequence.count + 1 }
          : { keyId, count: 1 };

      repeatedKeySequenceRef.current = nextSequence;
      clearRepeatedKeySequenceTimer();

      if (nextSequence.count === 1) {
        onFirstPress?.();
      }

      const repeatedKeySequenceTimeoutMs = getRepeatedKeySequenceTimeoutMs();
      if (repeatedKeySequenceTimeoutMs === undefined) {
        resolveRepeatedKeySequence(nextSequence);
        if (nextSequence.count >= 3) {
          resetRepeatedKeySequence();
        } else {
          repeatedKeySequenceTimerRef.current = setTimeout(
            resetRepeatedKeySequence,
            getNonTmuxRepeatedKeySequenceResetMs()
          );
        }
        return nextSequence.count > 1;
      }

      repeatedKeySequenceTimerRef.current = setTimeout(() => {
        const pendingSequence = repeatedKeySequenceRef.current;
        repeatedKeySequenceRef.current = undefined;
        repeatedKeySequenceTimerRef.current = undefined;

        if (pendingSequence) {
          resolveRepeatedKeySequence(pendingSequence);
        }
        clearedDraftBeforeDoubleEscapeRef.current = undefined;
        prunePastedBlocks();
      }, repeatedKeySequenceTimeoutMs);

      return nextSequence.count > 1;
    },
    [
      clearRepeatedKeySequenceTimer,
      prunePastedBlocks,
      resetRepeatedKeySequence,
      resolveRepeatedKeySequence,
    ]
  );

  const handleEscSequencePress = useCallback(
    (): boolean => handleRepeatedKeyPress('escape', onEscape),
    [handleRepeatedKeyPress, onEscape]
  );

  useEffect(
    () => () => {
      clearRepeatedKeySequenceTimer();
    },
    [clearRepeatedKeySequenceTimer]
  );

  /**
   * Handle navigation in suggestions list
   */
  const handleSuggestionsNavigation = useCallback(
    (event: KeyPress): boolean => {
      const {
        showSuggestions: liveShowSuggestions,
        suggestions: liveSuggestions,
      } = getAutocompleteState();
      if (liveShowSuggestions && liveSuggestions.length > 0) {
        if (isKey(event, NamedKey.UpArrow)) {
          setSelectedSuggestionIndex((prev) =>
            prev <= 0 ? liveSuggestions.length - 1 : prev - 1
          );
          return true;
        }
        if (isKey(event, NamedKey.DownArrow)) {
          setSelectedSuggestionIndex((prev) =>
            prev >= liveSuggestions.length - 1 ? 0 : prev + 1
          );
          return true;
        }
        if (
          isKey(event, NamedKey.Tab) ||
          isKey(event, NamedKey.Return, { shift: false, ctrl: false })
        ) {
          selectSuggestion({
            suggestion: liveSuggestions[selectedSuggestionIndexRef.current],
            input: inputRef.current,
            cursorPosition: cursorPositionRef.current,
          });
          return true;
        }
        if (isKey(event, NamedKey.Escape)) {
          closeAutocompleteMenus();
          return true;
        }
      }
      return false;
    },
    [
      getAutocompleteState,
      setSelectedSuggestionIndex,
      selectSuggestion,
      closeAutocompleteMenus,
    ]
  );

  /**
   * Handle navigation in commands list
   */
  const completeCommandToken = useCallback(
    (name: string) => {
      const currentInput = inputRef.current;
      const token = extractSlashCommandToken(
        currentInput,
        cursorPositionRef.current
      );
      if (!token) return;
      const completion = completeSlashCommandToken(currentInput, token, name);
      setInput(completion.input);
      setCursorPosition(completion.cursorPosition);
      setShowCommands(false);
      void updateSuggestions(completion.input, completion.cursorPosition);
    },
    [setInput, setCursorPosition, setShowCommands, updateSuggestions]
  );

  const handleCommandsNavigation = useCallback(
    (event: KeyPress): boolean => {
      const {
        showCommands: liveShowCommands,
        filteredCommands: liveFilteredCommands,
      } = getAutocompleteState();
      if (liveShowCommands && liveFilteredCommands.length > 0) {
        if (isKey(event, NamedKey.UpArrow)) {
          setSelectedSuggestionIndex((prev) =>
            prev <= 0 ? liveFilteredCommands.length - 1 : prev - 1
          );
          commandHighlightChosenAtRef.current = {
            input: inputRef.current,
            cursorPosition: cursorPositionRef.current,
          };
          return true;
        }
        if (isKey(event, NamedKey.DownArrow)) {
          setSelectedSuggestionIndex((prev) =>
            prev >= liveFilteredCommands.length - 1 ? 0 : prev + 1
          );
          commandHighlightChosenAtRef.current = {
            input: inputRef.current,
            cursorPosition: cursorPositionRef.current,
          };
          return true;
        }
        if (isKey(event, NamedKey.Tab)) {
          // Tab: Auto-complete the command name without submitting
          const selectedCommand = selectSlashCommandForCompletion({
            input: inputRef.current,
            cursorPosition: cursorPositionRef.current,
            availableCommands,
            displayedCommands: liveFilteredCommands,
            selectedIndex: selectedSuggestionIndexRef.current,
          });
          if (!selectedCommand) {
            return true;
          }
          completeCommandToken(selectedCommand.name);
          return true;
        }
        if (isKey(event, NamedKey.Return, { shift: false, ctrl: false })) {
          // Mid-prompt, Enter inserts the highlighted skill instead of
          // submitting, so the rest of the prompt can still be written.
          const token = extractSlashCommandToken(
            inputRef.current,
            cursorPositionRef.current
          );
          if (token?.kind === 'skill') {
            const selectedSkill = selectSlashCommandForCompletion({
              input: inputRef.current,
              cursorPosition: cursorPositionRef.current,
              availableCommands,
              displayedCommands: liveFilteredCommands,
              selectedIndex: selectedSuggestionIndexRef.current,
            });
            // With nothing left to complete (a skill typed out in full, or a
            // menu that no longer matches the token), Enter submits the
            // prompt as it does for a leading command.
            if (
              !selectedSkill ||
              selectedSkill.name.toLowerCase() === token.query.toLowerCase()
            ) {
              return false;
            }
            completeCommandToken(selectedSkill.name);
            return true;
          }
          const highlightWasChosen =
            commandHighlightChosenAtRef.current?.input === inputRef.current &&
            commandHighlightChosenAtRef.current.cursorPosition ===
              cursorPositionRef.current;
          // The menu never lists a hidden command, yet stays open on one typed
          // out in full while the cursor sits inside it, matching only the
          // text before the cursor. Submit what was typed so the command's
          // refusal runs instead of the highlighted match.
          if (
            !highlightWasChosen &&
            namesHiddenCommand(inputRef.current.trim(), hiddenCommands)
          ) {
            return false;
          }
          // Enter: Select the command and execute it immediately.
          // If the input already contains an exact slash command, submit it
          // instead of the highlighted item; command filtering can lag behind
          // fast terminal input by a render frame. A row picked with the
          // arrow keys still wins, e.g. /linear-lint highlighted under /linear.
          // Preserve the full input text when it contains the selected
          // command followed by arguments (e.g. "/fast off"), otherwise
          // fall back to the highlighted suggestion name.
          const submittedInput = inputRef.current;
          const exactCommandText = highlightWasChosen
            ? null
            : getExactCommandTextFromInput(
                expandPastedText(submittedInput).trim(),
                liveFilteredCommands
              );
          let commandText: string;
          if (exactCommandText !== null) {
            // No fuzzy match: it rebuilds its index over every command and
            // skill, delaying the command the user typed out in full.
            takeDraftForSubmit(submittedInput);
            commandText = exactCommandText;
          } else {
            const selectedCommand = selectSlashCommandForCompletion({
              input: submittedInput,
              cursorPosition: cursorPositionRef.current,
              availableCommands,
              displayedCommands: liveFilteredCommands,
              selectedIndex: selectedSuggestionIndexRef.current,
            });
            if (!selectedCommand) {
              return true;
            }
            // Like Tab, Enter on a skill whose name is not yet typed in full
            // expands it so the prompt can still be written.
            if (
              token !== null &&
              isSkillSlashCommand(selectedCommand) &&
              selectedCommand.name.toLowerCase() !== token.query.toLowerCase()
            ) {
              completeCommandToken(selectedCommand.name);
              return true;
            }
            // Only now is the draft submitted; completing a skill above keeps
            // the draft and its pastes.
            const inputText = takeDraftForSubmit(submittedInput).trim();
            const prefix = `/${selectedCommand.name} `;
            commandText = inputText
              .toLowerCase()
              .startsWith(prefix.toLowerCase())
              ? `/${selectedCommand.name} ${inputText.slice(prefix.length)}`
              : `/${selectedCommand.name}`;
          }
          ignoreSubmittedInputChangeEffects(submittedInput);
          setInput('');
          setCursorPosition(0);
          setShowCommands(false);
          reportInputChange('');

          // Execute the command immediately
          if (onSubmit) {
            void onSubmit(commandText);
          }
          return true;
        }
        if (isKey(event, NamedKey.Escape)) {
          closeAutocompleteMenus();
          return true;
        }
      }
      return false;
    },
    [
      getAutocompleteState,
      availableCommands,
      hiddenCommands,
      setSelectedSuggestionIndex,
      setInput,
      setCursorPosition,
      closeAutocompleteMenus,
      onSubmit,
      reportInputChange,
      ignoreSubmittedInputChangeEffects,
      expandPastedText,
      takeDraftForSubmit,
      updateSuggestions,
      completeCommandToken,
    ]
  );

  /**
   * Exit bash mode if it is currently active. Returns whether it exited.
   */
  const exitBashModeIfActive = useCallback(
    (): boolean => isBashModeRef.current && toggleBashMode(),
    [toggleBashMode]
  );

  const deleteCharBeforeCursorOrExitBashMode = useCallback((): void => {
    if (inputRef.current.length === 0) {
      exitBashModeIfActive();
      return;
    }
    deleteCharBeforeCursor();
  }, [deleteCharBeforeCursor, exitBashModeIfActive]);

  const applyVimKeyResult = useCallback(
    (result: VimKeyResult): void => {
      vimStateRef.current = result.state;
      setVimInputMode(result.state.mode);
      if (result.text !== undefined && result.text !== inputRef.current) {
        inputRef.current = result.text;
        setInput(result.text);
        historyService?.resetPosition();
      }
      if (
        result.cursor !== undefined &&
        result.cursor !== cursorPositionRef.current
      ) {
        setCursorPosition(result.cursor);
      }
    },
    [setInput, setCursorPosition, historyService]
  );

  const handleVimEscape = useCallback((): boolean => {
    if (!getSettingsService().getVimMode()) {
      return false;
    }
    const state = vimStateRef.current;
    if (state.mode !== VimMode.Normal) {
      applyVimKeyResult(
        enterVimNormalMode(state, {
          text: inputRef.current,
          cursor: cursorPositionRef.current,
        })
      );
      return true;
    }
    if (hasPendingVimInput(state)) {
      vimStateRef.current = clearPendingVimInput(state);
      return true;
    }
    // Already in normal mode with nothing pending: fall through so ESC keeps
    // its default behavior (double-ESC rewind and friends).
    return false;
  }, [applyVimKeyResult]);

  /**
   * Handle meta/command key combinations that are not text editing
   * (editing chords are consumed by the canonical keymap beforehand).
   */
  const handleMetaKeyCombinations = useCallback(
    (event: KeyPress): boolean => {
      if (isKey(event, NamedKey.Return)) {
        return false;
      }

      if (hasAltFamily(event.modifiers) && !event.modifiers.shift) {
        // Handle Cmd+V paste on Unix systems (Mac, Linux, etc.)
        if (!isWindows && isChar(event, 'v', { fold: true })) {
          void pasteFromClipboardTextOrImage();
          return true;
        }

        // Swallow any other meta+key combo (e.g. Cmd+C, Cmd+X, Cmd+A).
        // With Kitty protocol, Cmd+key sends CSI-u with super modifier
        // mapped to meta. The terminal handles these at the OS level
        // (copy, cut, select-all); we must not let them fall through
        // to regular character insertion.
        return true;
      }
      return false;
    },
    [pasteFromClipboardTextOrImage]
  );

  /**
   * Handle basic arrow key navigation
   */
  const handleArrowKeyNavigation = useCallback(
    (event: KeyPress): boolean => {
      const currentInput = inputRef.current;
      const currentCursorPos = cursorPositionRef.current;
      // Modified left/right arrows (word/line jumps) are consumed by the
      // canonical text-editing keymap before this handler runs.
      if (isKey(event, NamedKey.LeftArrow)) {
        const newPos = Math.max(0, currentCursorPos - 1);
        setCursorPosition(newPos);
        void updateSuggestions(currentInput, newPos);
        return true;
      }
      if (isKey(event, NamedKey.RightArrow)) {
        const newPos = Math.min(currentInput.length, currentCursorPos + 1);
        setCursorPosition(newPos);
        void updateSuggestions(currentInput, newPos);
        return true;
      }
      if (isKey(event, NamedKey.UpArrow) || isKey(event, NamedKey.DownArrow)) {
        const liveLayout = resolveLiveLayout();
        const rowOffset = moveTextInputCursorRow(
          liveLayout,
          isKey(event, NamedKey.UpArrow) ? -1 : 1
        );
        if (rowOffset !== undefined) {
          setCursorPosition(rowOffset);
          void updateSuggestions(currentInput, rowOffset);
          return true;
        }
        const isAtLastVisualLine =
          liveLayout.cursorLine >= liveLayout.displayLines.length - 1;

        if (isKey(event, NamedKey.UpArrow) && onUpArrowAtTop) {
          onUpArrowAtTop();
          return true;
        }

        // If not multiline or at boundaries, try history navigation
        if (historyService && isKey(event, NamedKey.UpArrow)) {
          const previousEntry = historyService.navigatePrevious(currentInput);
          if (previousEntry !== null) {
            setInput(previousEntry.command);
            setCursorPosition(0);
            void updateSuggestions(previousEntry.command, 0);

            // Switch to the appropriate mode if needed
            if (previousEntry.mode === 'bash' && !isBashModeRef.current) {
              toggleBashMode();
            } else if (previousEntry.mode === 'chat' && isBashModeRef.current) {
              toggleBashMode();
            }

            return true;
          }
        }
        if (
          historyService &&
          isKey(event, NamedKey.DownArrow) &&
          isAtLastVisualLine
        ) {
          const nextEntry = historyService.navigateNext();

          if (nextEntry !== null) {
            setInput(nextEntry.command);
            setCursorPosition(0);
            void updateSuggestions(nextEntry.command, 0);

            // Switch to the appropriate mode if needed
            if (nextEntry.mode === 'bash' && !isBashModeRef.current) {
              toggleBashMode();
            } else if (nextEntry.mode === 'chat' && isBashModeRef.current) {
              toggleBashMode();
            }

            return true;
          }
        }

        if (
          isKey(event, NamedKey.DownArrow) &&
          isAtLastVisualLine &&
          onDownArrowAtBottom
        ) {
          onDownArrowAtBottom();
          return true;
        }

        return false;
      }
      return false;
    },
    [
      setCursorPosition,
      resolveLiveLayout,
      updateSuggestions,
      setInput,
      historyService,
      onDownArrowAtBottom,
      onUpArrowAtTop,
      toggleBashMode,
    ]
  );

  const copyInput = useCallback(async (): Promise<void> => {
    const currentInput = inputRef.current;
    if (!currentInput) {
      return;
    }

    const text = expandPastedText(currentInput);
    if (await copyToClipboard(text)) {
      onCopied?.(text);
    } else {
      onWarning?.(getI18n().t('common:chatInput.copyError'));
    }
  }, [expandPastedText, onCopied, onWarning]);

  /**
   * Expand any pasted-block placeholders currently present in the input back
   * into their original content, in-place. Used by Alt+Shift+V so users can
   * inspect/edit a truncated paste without leaving the CLI.
   */
  const expandPastedBlocksInline = useCallback((): boolean => {
    const pastedBlocks = pastedBlocksRef.current;
    if (pastedBlocks.size === 0) {
      return false;
    }

    const currentInput = inputRef.current;
    const currentCursorPos = cursorPositionRef.current;

    let newInput = currentInput;
    let newCursor = currentCursorPos;
    const expandedPlaceholders: string[] = [];

    for (const [placeholder, actualText] of pastedBlocks) {
      let searchFrom = 0;
      while (true) {
        const idx = newInput.indexOf(placeholder, searchFrom);
        if (idx === -1) break;
        const displayText = sanitizePastedTextForDisplay(actualText);
        newInput =
          newInput.slice(0, idx) +
          displayText +
          newInput.slice(idx + placeholder.length);
        const delta = displayText.length - placeholder.length;
        if (idx < newCursor) {
          if (idx + placeholder.length <= newCursor) {
            newCursor += delta;
          } else {
            newCursor = idx + displayText.length;
          }
        }
        searchFrom = idx + displayText.length;
        expandedPlaceholders.push(placeholder);
      }
    }

    if (expandedPlaceholders.length === 0) {
      return false;
    }

    setPastedBlocks((prev) => {
      const next = new Map(prev);
      for (const placeholder of expandedPlaceholders) {
        next.delete(placeholder);
      }
      return next;
    });

    setInput(newInput);
    setCursorPosition(newCursor);
    void updateSuggestions(newInput, newCursor);
    return true;
  }, [setPastedBlocks, setInput, setCursorPosition, updateSuggestions]);

  const applyEditedInput = useCallback(
    (editedInput: string): void => {
      const normalizedInput = editedInput.replace(/\r?\n$/, '');
      setInput(normalizedInput);
      setCursorPosition(normalizedInput.length);
      historyService?.resetPosition();
      void onEditorInputApplied?.(normalizedInput);
      void updateSuggestions(normalizedInput, normalizedInput.length);
    },
    [
      historyService,
      onEditorInputApplied,
      setInput,
      setCursorPosition,
      setPastedBlocks,
      updateSuggestions,
    ]
  );

  const cleanupPendingEditor = useCallback(async (): Promise<void> => {
    const pendingEditor = pendingEditorRef.current;
    setPendingEditor(null);
    setEditorGuidance(null);
    if (pendingEditor) {
      try {
        await pendingEditor.cleanup();
      } catch (error) {
        logWarn('[useChatKeyboardInput] Failed to clean up pending editor', {
          error,
        });
      }
    }
  }, [setPendingEditor]);

  const confirmPendingEditor = useCallback(async (): Promise<void> => {
    const pendingEditor = pendingEditorRef.current;
    if (!pendingEditor) {
      return;
    }

    try {
      const editedInput = await pendingEditor.readContent();
      await cleanupPendingEditor();
      applyEditedInput(editedInput);
    } catch (error) {
      await cleanupPendingEditor();
      onWarning?.(
        getI18n().t('common:chatInput.editorOpenError', {
          error: error instanceof Error ? error.message : String(error),
        })
      );
    }
  }, [applyEditedInput, cleanupPendingEditor, onWarning]);

  const openInputInEditor = useCallback(async (): Promise<void> => {
    if (isOpeningEditorRef.current || pendingEditorRef.current) {
      return;
    }

    isOpeningEditorRef.current = true;
    setIsOpeningEditor(true);
    closeAutocompleteMenus();
    const editorInfo = detectEditor();
    const editorName = editorInfo.editor;
    setEditorGuidance(getI18n().t('common:chatInput.editorOpening'));

    try {
      if (editorInfo.isSync && !onEditorInputApplied) {
        setEditorGuidance(null);
        onWarning?.(
          getI18n().t('common:chatInput.editorOpenError', {
            error: getI18n().t('common:chatInput.editorUnavailable'),
          })
        );
        return;
      }

      const editorResult = await getEditorService().openTextAndWait({
        content: expandPastedText(inputRef.current),
        fileName: isBashModeRef.current ? 'command.sh' : 'prompt.md',
        tempDirPrefix: 'factory-input-edit-',
      });

      if (!editorResult.success) {
        setEditorGuidance(null);
        onWarning?.(
          getI18n().t('common:chatInput.editorOpenError', {
            error: editorResult.error,
          })
        );
        return;
      }

      if (editorResult.isAsyncEditor) {
        setPendingEditor(editorResult);
        setEditorGuidance(
          getI18n().t('common:chatInput.editorOpenGuidance', {
            editor: editorName,
            filePath: editorResult.filePath,
          })
        );
        return;
      }

      setEditorGuidance(null);
      applyEditedInput(editorResult.content);
    } catch (error) {
      setEditorGuidance(null);
      onWarning?.(
        getI18n().t('common:chatInput.editorOpenError', {
          error: error instanceof Error ? error.message : String(error),
        })
      );
    } finally {
      isOpeningEditorRef.current = false;
      setIsOpeningEditor(false);
    }
  }, [
    applyEditedInput,
    closeAutocompleteMenus,
    expandPastedText,
    onEditorInputApplied,
    onWarning,
    setPendingEditor,
  ]);

  const handlePendingEditorConfirmation = useCallback(
    (event: KeyPress): boolean => {
      if (!pendingEditorRef.current) {
        return false;
      }

      if (isKey(event, NamedKey.Return)) {
        void confirmPendingEditor();
        return true;
      }

      if (matchKeyboardChord(event, 'escape')) {
        void cleanupPendingEditor();
        return true;
      }

      return true;
    },
    [cleanupPendingEditor, confirmPendingEditor]
  );

  /**
   * Handle Enter key
   */
  const handleEnterKey = useCallback(
    (event: KeyPress): boolean => {
      const { showSuggestions: liveShowSuggestions } = getAutocompleteState();
      if (isKey(event, NamedKey.Return)) {
        // Open suggestions own a plain Enter, so only Shift+Enter edits then.
        const newline =
          event.modifiers.shift || !liveShowSuggestions
            ? applyEnterNewline(
                inputRef.current,
                cursorPositionRef.current,
                event
              )
            : undefined;
        if (newline) {
          setInput(newline.value);
          setCursorPosition(newline.cursorOffset);
          void updateSuggestions(newline.value, newline.cursorOffset);
        } else if (!liveShowSuggestions) {
          const isEndOfLoopSubmit = matchKeyboardChord(event, 'ctrl-enter');
          const currentInputValue = inputRef.current;
          const trimmed = currentInputValue.trim();
          const hasAttachmentsToSubmit =
            draftAttachments !== undefined &&
            hasChatDraftAttachments(draftAttachments);
          if (trimmed || hasAttachmentsToSubmit) {
            const expandedText = takeDraftForSubmit(trimmed);

            // Add to history before submitting (use expanded text)
            if (historyService && expandedText) {
              const liveIsBashMode = isBashModeRef.current;
              const commandType = expandedText.startsWith('/')
                ? 'slash_command'
                : liveIsBashMode
                  ? 'bash_command'
                  : 'message';
              const mode = liveIsBashMode ? 'bash' : 'chat';
              historyService.addCommand(expandedText, commandType, mode);
            }

            // Queue submits (Ctrl+Enter) bypass the menu navigation handlers,
            // so close the autocomplete menus here or their stale state would
            // execute the highlighted command on the next plain Enter.
            closeAutocompleteMenus();

            // Update refs before submit because slash commands can unmount the
            // input synchronously when opening an overlay.
            ignoreSubmittedInputChangeEffects(currentInputValue);
            setInput('');
            setCursorPosition(0);
            reportInputChange('');

            // If in bash mode, use bash submit handler
            if (isBashModeRef.current && onBashSubmit) {
              onBashSubmit(expandedText);
            } else if (onSubmit) {
              if (isEndOfLoopSubmit) {
                void onSubmit(expandedText, {
                  queuePlacement: QueuePlacement.EndOfLoop,
                });
              } else {
                void onSubmit(expandedText);
              }
            }

            // Reset history position after submission
            if (historyService) {
              historyService.resetPosition();
            }
          }
        }
        return true;
      }
      return false;
    },
    [
      getAutocompleteState,
      onSubmit,
      onBashSubmit,
      setInput,
      setCursorPosition,
      updateSuggestions,
      historyService,
      takeDraftForSubmit,
      reportInputChange,
      ignoreSubmittedInputChangeEffects,
      closeAutocompleteMenus,
      draftAttachments,
    ]
  );

  /**
   * Route printable keys to the vim engine while in NORMAL mode. Control
   * chords, arrows, Enter, and open menus keep their default behavior.
   */
  const handleVimNormalModeInput = useCallback(
    (event: KeyPress): boolean => {
      const {
        showSuggestions: liveShowSuggestions,
        showCommands: liveShowCommands,
      } = getAutocompleteState();
      if (
        !getSettingsService().getVimMode() ||
        vimStateRef.current.mode !== VimMode.Normal ||
        liveShowSuggestions ||
        liveShowCommands ||
        event.modifiers.ctrl ||
        hasAltFamily(event.modifiers)
      ) {
        return false;
      }
      const snapshot = {
        text: inputRef.current,
        cursor: cursorPositionRef.current,
        atomicSpans: findPastedBlockSpans(
          pastedBlocksRef.current,
          inputRef.current
        ),
      };
      // Backspace only moves left in normal mode; it never deletes.
      if (isKey(event, NamedKey.Backspace) || isKey(event, NamedKey.Delete)) {
        // Like vim, Backspace cancels an r/f/t waiting for its character
        // instead of being taken as one.
        if (vimStateRef.current.pending?.kind === 'char') {
          vimStateRef.current = clearPendingVimInput(vimStateRef.current);
          return true;
        }
        applyVimKeyResult(
          handleVimNormalModeKey(vimStateRef.current, snapshot, 'h')
        );
        return true;
      }
      if (event.kind !== KeyEventKind.Character) {
        return false;
      }
      applyVimKeyResult(
        handleVimNormalModeKey(vimStateRef.current, snapshot, event.char)
      );
      return true;
    },
    [getAutocompleteState, applyVimKeyResult]
  );

  /**
   * Handle ESC key (including ESC sequences for cancel/clear/rewind)
   */
  const handleEscapeKey = useCallback(
    (event: KeyPress): boolean => {
      const {
        showSuggestions: liveShowSuggestions,
        showCommands: liveShowCommands,
      } = getAutocompleteState();
      if (
        isKey(event, NamedKey.Escape) &&
        !liveShowSuggestions &&
        !liveShowCommands
      ) {
        closeAutocompleteMenus();
        // If in bash mode, exit bash mode
        if (exitBashModeIfActive()) {
          return true;
        }

        if (handleVimEscape()) {
          return true;
        }

        return handleEscSequencePress();
      }
      return false;
    },
    [
      getAutocompleteState,
      closeAutocompleteMenus,
      exitBashModeIfActive,
      handleVimEscape,
      handleEscSequencePress,
    ]
  );

  /**
   * Handle Tab key (including Shift+Tab for mode toggle)
   */
  const handleTabKey = useCallback(
    (event: KeyPress): boolean => {
      const {
        showSuggestions: liveShowSuggestions,
        showCommands: liveShowCommands,
      } = getAutocompleteState();
      // Shift+Tab: Toggle interaction mode (Auto -> Spec -> Mission -> Auto)
      if (
        matchKeyboardChord(event, 'mode-toggle') &&
        !liveShowSuggestions &&
        !liveShowCommands
      ) {
        if (onModeToggle) {
          onModeToggle();
        }
        return true;
      }

      // Regular Tab: Cycle reasoning level
      if (
        matchKeyboardChord(event, 'reasoning-cycle') &&
        !liveShowSuggestions &&
        !liveShowCommands
      ) {
        if (onReasoningCycle) {
          onReasoningCycle();
          return true;
        }
      }

      // Regular Tab is handled elsewhere for suggestions
      return false;
    },
    [getAutocompleteState, onModeToggle, onReasoningCycle]
  );

  /**
   * Handle Ctrl key combinations that are not text editing
   * (editing chords are consumed by the canonical keymap beforehand).
   */
  const handleCtrlKeyCombinations = useCallback(
    (event: KeyPress): boolean => {
      const {
        showSuggestions: liveShowSuggestions,
        showCommands: liveShowCommands,
      } = getAutocompleteState();
      if (
        matchKeyboardChord(event, 'ctrl-r') &&
        onQueuedMessagesReviewShortcut &&
        !liveShowSuggestions &&
        !liveShowCommands
      ) {
        onQueuedMessagesReviewShortcut();
        return true;
      }

      if (
        matchKeyboardChord(event, 'ctrl-g') &&
        onPullQueuedMessageShortcut &&
        !liveShowSuggestions &&
        !liveShowCommands
      ) {
        onPullQueuedMessageShortcut();
        return true;
      }

      if (
        matchKeyboardChord(event, 'ctrl-p') &&
        !liveShowSuggestions &&
        !liveShowCommands
      ) {
        void openInputInEditor();
        return true;
      }

      if (matchKeyboardChord(event, 'copy-input')) {
        void copyInput();
        return true;
      }

      // Closing is owned by the app-level help subscriber, so this only opens.
      if (matchKeyboardChord(event, 'ctrl-slash')) {
        onOpenHelp?.();
        return true;
      }

      if (event.modifiers.ctrl) {
        if (isCtrlLetter(event, 'v')) {
          void pasteFromClipboardTextOrImage();
          return true;
        }

        // Ctrl+N - cycle through available models
        if (matchKeyboardChord(event, 'model-cycle')) {
          if (onModelCycle && !liveShowSuggestions && !liveShowCommands) {
            onModelCycle();
            return true;
          }
        }

        // Ctrl+L - cycle autonomy level
        if (matchKeyboardChord(event, 'autonomy-cycle')) {
          if (
            onAutonomyLevelCycle &&
            !liveShowSuggestions &&
            !liveShowCommands
          ) {
            onAutonomyLevelCycle();
            return true;
          }
        }
      }
      return false;
    },
    [
      openInputInEditor,
      copyInput,
      getAutocompleteState,
      pasteFromClipboardTextOrImage,
      onQueuedMessagesReviewShortcut,
      onPullQueuedMessageShortcut,
      onModelCycle,
      onAutonomyLevelCycle,
      onOpenHelp,
    ]
  );

  const handleDroidsViewShortcut = useCallback(
    (event: KeyPress): boolean => {
      const {
        showSuggestions: liveShowSuggestions,
        showCommands: liveShowCommands,
      } = getAutocompleteState();
      if (
        !onDroidsViewShortcut ||
        liveShowSuggestions ||
        liveShowCommands ||
        // A paste that lands after this input unmounts would be lost.
        pendingAsyncPasteCountRef.current > 0 ||
        pendingEditorRef.current ||
        isOpeningEditorRef.current ||
        !matchKeyboardChord(event, 'droids-view-toggle')
      ) {
        return false;
      }
      // Leaving unmounts this input before the input-change effect runs, and
      // pasted blocks live only here, so expand them and hand the parent the
      // live draft now; keys batched with the shortcut are otherwise lost.
      expandPastedBlocksInline();
      reportInputChange(inputRef.current);
      onDroidsViewShortcut();
      return true;
    },
    [
      getAutocompleteState,
      onDroidsViewShortcut,
      expandPastedBlocksInline,
      reportInputChange,
    ]
  );

  /**
   * Decode and apply canonical text-editing chords (shared with the small
   * TextInput surfaces via the keyboard/textEditingIntents keymap), mapping
   * each intent onto this hook's multiline editing operations.
   */
  const handleTextEditingIntent = useCallback(
    (event: KeyPress): boolean => {
      const intent = resolveTextEditingIntent(event);
      if (intent === undefined) {
        return false;
      }

      switch (intent) {
        case TextEditingIntent.MoveLineStart:
          jumpToLineStart();
          return true;
        case TextEditingIntent.MoveLineEnd:
          jumpToLineEnd();
          return true;
        case TextEditingIntent.MoveInputEnd:
          jumpToInputEnd();
          return true;
        case TextEditingIntent.MoveCharLeft: {
          const currentCursorPos = cursorPositionRef.current;
          const currentInput = inputRef.current;
          if (currentCursorPos > 0) {
            const newPos = currentCursorPos - 1;
            setCursorPosition(newPos);
            void updateSuggestions(currentInput, newPos);
          }
          return true;
        }
        case TextEditingIntent.MoveCharRight: {
          const currentCursorPos = cursorPositionRef.current;
          const currentInput = inputRef.current;
          if (currentCursorPos < currentInput.length) {
            const newPos = currentCursorPos + 1;
            setCursorPosition(newPos);
            void updateSuggestions(currentInput, newPos);
          }
          return true;
        }
        case TextEditingIntent.MoveWordLeft:
          jumpToPreviousWord();
          return true;
        case TextEditingIntent.MoveWordRight:
          jumpToNextWord();
          return true;
        case TextEditingIntent.DeleteCharBefore:
          deleteCharBeforeCursorOrExitBashMode();
          return true;
        case TextEditingIntent.DeleteCharAfter:
          deleteCharAfterCursor();
          return true;
        case TextEditingIntent.DeleteWordBefore:
          deleteWordBeforeCursor();
          return true;
        case TextEditingIntent.DeleteWordAfter:
          deleteWordAfterCursor();
          return true;
        case TextEditingIntent.DeleteToLineStart:
          deleteCurrentLine();
          return true;
        case TextEditingIntent.DeleteToLineEnd:
          deleteToEndOfLine();
          return true;
        default: {
          const exhaustiveCheck: never = intent;
          return exhaustiveCheck;
        }
      }
    },
    [
      jumpToLineStart,
      jumpToLineEnd,
      jumpToInputEnd,
      jumpToPreviousWord,
      jumpToNextWord,
      deleteCharBeforeCursorOrExitBashMode,
      deleteCharAfterCursor,
      deleteWordBeforeCursor,
      deleteWordAfterCursor,
      deleteCurrentLine,
      deleteToEndOfLine,
      setCursorPosition,
      updateSuggestions,
    ]
  );

  /**
   * Handle regular character input
   */
  const handleRegularCharacterInput = useCallback(
    (event: KeyPress): void => {
      const char = plainChar(event);
      if (char === undefined) {
        return;
      }
      // Special handling for '?' key when input is empty
      if (char === '?' && inputRef.current.length === 0) {
        onOpenHelp?.();
        return;
      }

      // '!' on an empty input toggles bash mode instead of being typed;
      // inputs without bash mode type it like any other character.
      if (char === '!' && inputRef.current.length === 0 && toggleBashMode()) {
        return;
      }

      // Get current values from refs to ensure we have the latest state
      const currentInput = inputRef.current;
      const currentCursorPos = cursorPositionRef.current;

      const before = currentInput.substring(0, currentCursorPos);
      const after = currentInput.substring(currentCursorPos);
      const newInput = before + char + after;
      const newCursorPos = currentCursorPos + char.length;

      // Typing discards the draft history navigation saved; reset first so
      // setInput stops keeping that draft's pastes alive.
      historyService?.resetPosition();

      setInput(newInput);
      setCursorPosition(newCursorPos);

      // Update suggestions after character input
      void updateSuggestions(newInput, newCursorPos);
    },
    [
      setInput,
      setCursorPosition,
      updateSuggestions,
      onOpenHelp,
      historyService,
      toggleBashMode,
    ]
  );

  // Main keyboard input handler
  const handleKeyboardInput = useCallback(
    (event: KeyPress): boolean => {
      // Only process input if this component is focused
      if (!isFocusedRef.current) {
        return false;
      }

      // Transcript scroll shortcuts (Alt+Up/Down/PgUp/PgDn) are handled by a
      // global keypress subscriber at the app level. Ignore them here so they
      // do not accidentally trigger prompt-history navigation (Up/Down) or
      // other text-input behavior in the chat input.
      if (matchKeyboardChord(event, 'transcript-scroll-any')) {
        return false;
      }

      if (handlePendingEditorConfirmation(event)) {
        return true;
      }

      // Alt+Shift+V - expand the truncated [preview... N lines] paste
      // placeholders currently in the input back into their full content,
      // so users can inspect/edit pasted text without leaving the CLI.
      if (matchKeyboardChord(event, 'paste-expansion')) {
        if (expandPastedBlocksInline()) {
          return true;
        }
      }

      const isEscape = isKey(event, NamedKey.Escape);

      if (repeatedKeySequenceRef.current && !isEscape) {
        resetRepeatedKeySequence();
      }

      // A raw LF inserts a newline ahead of the paste and vim handlers below,
      // which would otherwise claim it.
      const rawNewline = isKey(event, NamedKey.LineFeed)
        ? applyEnterNewline(inputRef.current, cursorPositionRef.current, event)
        : undefined;
      if (rawNewline) {
        setInput(rawNewline.value);
        setCursorPosition(rawNewline.cursorOffset);
        void updateSuggestions(rawNewline.value, rawNewline.cursorOffset);
        return true;
      }

      // An astral character (emoji, rare CJK) takes the paste path and its
      // Enter guard window, except in vim NORMAL mode, where it is a command
      // key for the handler below.
      const typedChar = plainChar(event);
      if (
        typedChar !== undefined &&
        typedChar.length === 2 &&
        vimStateRef.current.mode !== VimMode.Normal
      ) {
        void handlePastedTextOrImage(preparePastedTextOrImage(typedChar));
        return true;
      }

      // In the paste window, Enter is the paste's trailing newline (unframed:
      // drop) or a keypress racing the conversion (framed: replay at close).
      // Before the menus: a pasted "/cmd" or "@path" opens one in this batch.
      if (isKey(event, NamedKey.Return) && isPastingRef.current) {
        if (pasteWindowFramedRef.current) {
          pendingPasteEnterRef.current = event;
        }
        return true;
      }

      // ===== SUGGESTIONS AND COMMANDS NAVIGATION =====
      if (handleSuggestionsNavigation(event)) {
        return true;
      }

      if (handleCommandsNavigation(event)) {
        return true;
      }

      if (
        onEmptyLeft &&
        isKey(event, NamedKey.LeftArrow, {
          ctrl: false,
          shift: false,
          altFamily: false,
        }) &&
        canNavigateFromEmpty()
      ) {
        onEmptyLeft();
        return true;
      }

      if (handleDroidsViewShortcut(event)) {
        return true;
      }

      // ===== VIM NORMAL MODE =====
      // Position matters: the menu handlers above keep owning navigation keys
      // while a menu is open, and the text-editing handlers below (canonical
      // chords, default character insertion) must never see a NORMAL-mode
      // key, or commands like x/d/w would be typed into the buffer as text.
      if (handleVimNormalModeInput(event)) {
        return true;
      }

      // ===== CANONICAL TEXT EDITING =====
      // Ctrl+D clears draft attachments before canonical forward-delete.
      if (
        matchKeyboardChord(event, 'ctrl-d') &&
        clearDraftAttachments &&
        draftAttachments &&
        hasChatDraftAttachments(draftAttachments)
      ) {
        void (async () => {
          await clearDraftAttachments();
        })();
        return true;
      }

      // Shared keymap with the small TextInput surfaces (CLI-1167); runs
      // regardless of suggestion state so editing chords keep working while
      // menus are open, mirroring cursor-movement behavior.
      if (handleTextEditingIntent(event)) {
        return true;
      }

      // ===== CURSOR NAVIGATION =====
      const {
        showSuggestions: liveShowSuggestions,
        showCommands: liveShowCommands,
      } = getAutocompleteState();
      // Left/right arrow navigation should work even when suggestions are visible
      // to allow cursor movement within the input text (e.g., editing @path queries)
      // Only up/down arrows are blocked here since they navigate the suggestion list
      if (!liveShowSuggestions && !liveShowCommands) {
        // Handle meta/command key combinations
        if (handleMetaKeyCombinations(event)) {
          return true;
        }

        // Handle basic arrow key navigation (all directions)
        if (handleArrowKeyNavigation(event)) {
          return true;
        }
      } else if (
        isKey(event, NamedKey.LeftArrow) ||
        isKey(event, NamedKey.RightArrow)
      ) {
        // When suggestions/commands are visible, still allow left/right arrow navigation
        // for cursor movement within the input text
        if (handleArrowKeyNavigation(event)) {
          return true;
        }
      }

      // ===== TEXT EDITING =====

      // Handle Enter key
      if (handleEnterKey(event)) {
        return true;
      }

      // Handle ESC key
      const didHandleEscape = handleEscapeKey(event);
      if (didHandleEscape) {
        return true;
      }
      if (isEscape) {
        return false;
      }

      // Handle Tab key (including Shift+Tab for mode toggle)
      if (handleTabKey(event)) {
        return true;
      }

      // The app owns the plan screen; consume its chord so Option+P does not
      // insert π into the input.
      if (matchKeyboardChord(event, 'plan-screen')) {
        return true;
      }

      // Handle Ctrl key combinations
      if (handleCtrlKeyCombinations(event)) {
        return true;
      }
      // Ctrl+C bubbles up to the app-level exit handler.
      if (matchKeyboardChord(event, 'ctrl-c')) {
        return false;
      }

      // ===== REGULAR CHARACTER INPUT =====
      handleRegularCharacterInput(event);
      return true;
    },
    [
      getAutocompleteState,
      setInput,
      setCursorPosition,
      updateSuggestions,
      resetRepeatedKeySequence,
      handleSuggestionsNavigation,
      handleCommandsNavigation,
      handleVimNormalModeInput,
      handleTextEditingIntent,
      handleMetaKeyCombinations,
      handleArrowKeyNavigation,
      handleEnterKey,
      handleEscapeKey,
      handleTabKey,
      handleCtrlKeyCombinations,
      clearDraftAttachments,
      handlePendingEditorConfirmation,
      expandPastedBlocksInline,
      handleRegularCharacterInput,
      handlePastedTextOrImage,
      draftAttachments,
      onEmptyLeft,
      canNavigateFromEmpty,
      handleDroidsViewShortcut,
    ]
  );

  // Keep latest handlers/helpers in refs without effects (render-time assignment)
  keyHandlerRef.current = handleKeyboardInput;

  // Provide a stable input-layer handler to the KeypressProvider.
  const providerEventHandler = useCallback(
    (event: KeyEvent): boolean => {
      const handlerStartedAtMs = performance.now();
      const inputKind = classifyKeyEvent(event);
      const markPendingCommit = () => {
        const isFirstPendingCommit =
          pendingCommitMetricRef.current.length === 0;
        pendingCommitMetricRef.current.push({
          startedAtMs: handlerStartedAtMs,
          inputKind,
        });
        if (!isFirstPendingCommit) {
          return;
        }
        pendingCommitClearTimerRef.current = setTimeout(() => {
          pendingCommitMetricRef.current = [];
          pendingCommitClearTimerRef.current = undefined;
        }, INPUT_COMMIT_METRIC_STALE_MS);
        pendingCommitClearTimerRef.current.unref?.();
      };
      const recordHandlerLatency = () => {
        recordInputLatency(
          Metric.CLI_TUI_INPUT_HANDLER_LATENCY,
          performance.now() - handlerStartedAtMs,
          { inputKind }
        );
      };

      if (event.kind === KeyEventKind.Paste) {
        try {
          const paste = preparePastedTextOrImage(event.text);
          const liveIsFocused = isFocusedRef.current;
          if (!liveIsFocused && !paste.imageFilePathText) {
            return false;
          }
          void handlePastedTextOrImage(paste, {
            allowClipboardImage: liveIsFocused,
            allowTextInsert: liveIsFocused,
            framedPaste: true,
          });
          markPendingCommit();
          return true;
        } finally {
          recordHandlerLatency();
        }
      }
      try {
        const handled = keyHandlerRef.current(event);
        if (handled) {
          markPendingCommit();
        }
        return handled;
      } finally {
        recordHandlerLatency();
      }
    },
    [handlePastedTextOrImage]
  );

  // Manage input-layer registration with proper cleanup.
  useLayoutEffect(() => {
    if (!keypressProvider) return undefined;

    // Every key branch above reads live refs or `getAutocompleteState()`, so a
    // burst consumed here needs no commit between events and React batches it
    // into one render.
    keypressProvider.subscribe(providerEventHandler, {
      layer: KeypressLayer.Input,
      renderBetweenEvents: false,
    });
    return () => {
      keypressProvider.unsubscribe(providerEventHandler);
    };
  }, [keypressProvider, providerEventHandler]);

  // Return the input state and setters for the component to use
  return {
    input,
    cursorPosition,
    layout,
    viewport,
    setInput,
    setCursorPosition,
    isAwaitingEditorConfirm: pendingEditorState !== null,
    isOpeningEditor,
    editorGuidance,
    focusInput,
    ...(isVimModeEnabled && { vimMode: vimInputMode }),
  };
}
