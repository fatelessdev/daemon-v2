import {
  AltModifier,
  KeyEventKind,
  NamedKey,
  TextEditingIntent,
} from '@/keyboard/enums';
import {
  isAltLetter,
  isChar,
  isCtrlLetter,
  isKey,
} from '@/keyboard/keyEventMatcher';
import { resolveTextEditingIntent } from '@/keyboard/textEditingIntents';
import type {
  DocumentaryKeyboardChordDefinition,
  KeyEvent,
  KeyboardChord,
  KeyboardChordDefinition,
  KeyboardChordId,
  KeyboardMatchableChord,
  KeyboardMatchableChordId,
  MatchableKeyboardChordDefinition,
} from '@/keyboard/types';
import { answersOnlyAsVt100 } from '@/utils/terminalCapabilityProbe';
import { getTerminalInfo } from '@/utils/terminalInfo';

const CTRL_LETTER_CHORD_IDS = {
  b: 'ctrl-b',
  c: 'ctrl-c',
  d: 'ctrl-d',
  e: 'ctrl-e',
  f: 'ctrl-f',
  g: 'ctrl-g',
  j: 'ctrl-j',
  k: 'ctrl-k',
  l: 'ctrl-l',
  n: 'ctrl-n',
  o: 'ctrl-o',
  p: 'ctrl-p',
  q: 'ctrl-q',
  r: 'ctrl-r',
  s: 'ctrl-s',
  t: 'ctrl-t',
  x: 'ctrl-x',
  y: 'ctrl-y',
  z: 'ctrl-z',
} as const;

function createCtrlLetterChord<
  const TLetter extends keyof typeof CTRL_LETTER_CHORD_IDS,
>(
  letter: TLetter
): MatchableKeyboardChordDefinition<(typeof CTRL_LETTER_CHORD_IDS)[TLetter]> {
  return {
    id: CTRL_LETTER_CHORD_IDS[letter],
    label: `Ctrl+${letter.toUpperCase()}`,
    matcher: (event: KeyEvent) => isCtrlLetter(event, letter),
  };
}

function createNamedKeyChord<const TId extends string>({
  id,
  label,
  key,
}: {
  id: TId;
  label: string;
  key: NamedKey;
}): MatchableKeyboardChordDefinition<TId> {
  return {
    id,
    label,
    matcher: (event: KeyEvent) => isKey(event, key),
  };
}

function createPrintableChord<const TId extends string>({
  id,
  label,
  char,
  caseSensitive = false,
}: {
  id: TId;
  label: string;
  char: string;
  caseSensitive?: boolean;
}): MatchableKeyboardChordDefinition<TId> {
  return {
    id,
    label,
    matcher: (event: KeyEvent) =>
      isChar(event, char, {
        ctrl: false,
        altFamily: false,
        fold: !caseSensitive,
      }),
  };
}

function createDocumentaryChord<const TId extends string>(
  id: TId,
  label: string,
  aliases?: readonly string[]
): DocumentaryKeyboardChordDefinition<TId> {
  return aliases ? { id, label, aliases } : { id, label };
}

function createTextEditingIntentChord<const TId extends string>({
  id,
  label,
  intents,
  aliases,
}: {
  id: TId;
  label: string;
  intents: readonly TextEditingIntent[];
  aliases?: readonly string[];
}): MatchableKeyboardChordDefinition<TId> {
  const matcher = (event: KeyEvent) => {
    const intent = resolveTextEditingIntent(event);
    return intent !== undefined && intents.includes(intent);
  };
  return aliases ? { id, label, aliases, matcher } : { id, label, matcher };
}

function matchesPlainTab(event: KeyEvent): boolean {
  return isKey(event, NamedKey.Tab, {
    ctrl: false,
    altFamily: false,
    shift: false,
  });
}

function matchesShiftTab(event: KeyEvent): boolean {
  return isKey(event, NamedKey.Tab, {
    ctrl: false,
    altFamily: false,
    shift: true,
  });
}

/**
 * A character macOS types for an Option chord when Option is not configured
 * as Meta, so it arrives with no modifiers.
 */
function isOptionGlyph(event: KeyEvent, glyph: string): boolean {
  return isChar(event, glyph, { ctrl: false, altFamily: false });
}

function matchesAutoCompactionToggle(event: KeyEvent): boolean {
  return isAltLetter(event, 'x');
}

function matchesPlanScreen(event: KeyEvent): boolean {
  return isAltLetter(event, 'p') || isOptionGlyph(event, 'π');
}

// Accepting ß makes Option+S work in default macOS terminals, at the cost of
// German-layout macOS users not being able to type ß into the chat or Droids
// view composer, or into an AskUser free-text answer, while the Droids view is
// enabled. Other platforms send Alt+S as ESC s, so they keep ß as a letter.
function matchesDroidsViewToggle(event: KeyEvent): boolean {
  return (
    isAltLetter(event, 's') ||
    (process.platform === 'darwin' && isOptionGlyph(event, 'ß'))
  );
}

// Only macOS types ∑ for Option+W; elsewhere it is a character to insert.
function matchesWorkstreamSidebarToggle(event: KeyEvent): boolean {
  return (
    isAltLetter(event, 'w') ||
    (process.platform === 'darwin' && isOptionGlyph(event, '∑'))
  );
}

// The Option+E dead key arrives as a bare acute accent, or, in terminals
// with Option configured as Meta, as an Alt-family acute accent (ESC ´).
function matchesApprovalDetailsToggle(event: KeyEvent): boolean {
  return (
    isAltLetter(event, 'e') || isChar(event, '´', { ctrl: false, shift: false })
  );
}

function matchesPasteExpansion(event: KeyEvent): boolean {
  return (
    event.kind === KeyEventKind.Character &&
    event.modifiers.alt === AltModifier.Alt &&
    isChar(event, 'v', { shift: true, ctrl: false, fold: true })
  );
}

function matchesCopyInput(event: KeyEvent): boolean {
  return isChar(event, 'c', {
    ctrl: true,
    shift: true,
    altFamily: false,
    fold: true,
  });
}

type TranscriptScrollKey =
  | NamedKey.UpArrow
  | NamedKey.DownArrow
  | NamedKey.PageUp
  | NamedKey.PageDown;

function isTranscriptScrollKey(
  event: KeyEvent,
  key: TranscriptScrollKey
): boolean {
  return isKey(event, key, { altFamily: true, ctrl: false, shift: false });
}

function isTranscriptJumpKey(
  event: KeyEvent,
  key: NamedKey.UpArrow | NamedKey.DownArrow
): boolean {
  return isKey(event, key, { altFamily: true, ctrl: false, shift: true });
}

function matchesAnyTranscriptScrollKey(event: KeyEvent): boolean {
  return (
    isTranscriptScrollKey(event, NamedKey.UpArrow) ||
    isTranscriptScrollKey(event, NamedKey.DownArrow) ||
    isTranscriptScrollKey(event, NamedKey.PageUp) ||
    isTranscriptScrollKey(event, NamedKey.PageDown)
  );
}
const keyboardChords = {
  ctrlB: createCtrlLetterChord('b'),
  ctrlC: {
    ...createCtrlLetterChord('c'),
    matcher: (event: KeyEvent) =>
      isCtrlLetter(event, 'c') && !matchesCopyInput(event),
  },
  ctrlD: createCtrlLetterChord('d'),
  ctrlE: createCtrlLetterChord('e'),
  ctrlF: createCtrlLetterChord('f'),
  ctrlG: createCtrlLetterChord('g'),
  ctrlJ: createCtrlLetterChord('j'),
  ctrlK: createCtrlLetterChord('k'),
  ctrlL: createCtrlLetterChord('l'),
  ctrlN: createCtrlLetterChord('n'),
  ctrlO: createCtrlLetterChord('o'),
  ctrlP: createCtrlLetterChord('p'),
  ctrlQ: createCtrlLetterChord('q'),
  ctrlR: createCtrlLetterChord('r'),
  ctrlS: createCtrlLetterChord('s'),
  ctrlT: createCtrlLetterChord('t'),
  ctrlX: createCtrlLetterChord('x'),
  ctrlY: createCtrlLetterChord('y'),
  ctrlZ: createCtrlLetterChord('z'),
  ctrlSlash: {
    id: 'ctrl-slash',
    label: 'Ctrl+/',
    matcher: (event: KeyEvent) => isChar(event, '/', { ctrl: true }),
  },
  escape: {
    id: 'escape',
    label: 'Esc',
    matcher: (event: KeyEvent) => isKey(event, NamedKey.Escape),
  },
  enter: {
    id: 'enter',
    label: 'Enter',
    matcher: (event: KeyEvent) =>
      isKey(event, NamedKey.Return, {
        ctrl: false,
        altFamily: false,
        shift: false,
      }),
  },
  shiftEnter: {
    id: 'shift-enter',
    label: 'Shift+Enter',
    aliases: ['kitty modified enter', 'xterm modified enter'],
    matcher: (event: KeyEvent) =>
      isKey(event, NamedKey.Return, {
        ctrl: false,
        altFamily: false,
        shift: true,
      }),
  },
  ctrlEnter: {
    id: 'ctrl-enter',
    label: 'Ctrl+Enter',
    matcher: (event: KeyEvent) =>
      isKey(event, NamedKey.Return, {
        ctrl: true,
        altFamily: false,
        shift: false,
      }),
  },
  tab: {
    id: 'tab',
    label: 'Tab',
    matcher: matchesPlainTab,
  },
  shiftTab: {
    id: 'shift-tab',
    label: 'Shift+Tab',
    aliases: ['kitty shift-tab'],
    matcher: matchesShiftTab,
  },
  upArrow: createNamedKeyChord({
    id: 'up-arrow',
    label: '↑',
    key: NamedKey.UpArrow,
  }),
  downArrow: createNamedKeyChord({
    id: 'down-arrow',
    label: '↓',
    key: NamedKey.DownArrow,
  }),
  leftArrow: createNamedKeyChord({
    id: 'left-arrow',
    label: '←',
    key: NamedKey.LeftArrow,
  }),
  rightArrow: createNamedKeyChord({
    id: 'right-arrow',
    label: '→',
    key: NamedKey.RightArrow,
  }),
  pageUp: createNamedKeyChord({
    id: 'page-up',
    label: 'PageUp',
    key: NamedKey.PageUp,
  }),
  pageDown: createNamedKeyChord({
    id: 'page-down',
    label: 'PageDown',
    key: NamedKey.PageDown,
  }),
  home: createNamedKeyChord({ id: 'home', label: 'Home', key: NamedKey.Home }),
  end: createNamedKeyChord({ id: 'end', label: 'End', key: NamedKey.End }),
  space: createPrintableChord({
    id: 'space',
    label: 'Space',
    char: ' ',
    caseSensitive: true,
  }),
  openBracket: createPrintableChord({
    id: 'open-bracket',
    label: '[',
    char: '[',
    caseSensitive: true,
  }),
  closeBracket: createPrintableChord({
    id: 'close-bracket',
    label: ']',
    char: ']',
    caseSensitive: true,
  }),
  topOfList: createPrintableChord({
    id: 'top-of-list',
    label: 'g',
    char: 'g',
  }),
  bottomOfList: createPrintableChord({
    id: 'bottom-of-list',
    label: 'G',
    char: 'G',
    caseSensitive: true,
  }),
  modeToggle: {
    id: 'mode-toggle',
    label: 'Shift+Tab',
    matcher: matchesShiftTab,
  },
  reasoningCycle: {
    id: 'reasoning-cycle',
    label: 'Tab',
    matcher: matchesPlainTab,
  },
  modelCycle: {
    id: 'model-cycle',
    label: 'Ctrl+N',
    matcher: (event: KeyEvent) => isCtrlLetter(event, 'n'),
  },
  autonomyCycle: {
    id: 'autonomy-cycle',
    label: 'Ctrl+L',
    matcher: (event: KeyEvent) => isCtrlLetter(event, 'l'),
  },
  altArrowUp: {
    id: 'alt-arrow-up',
    label: 'Alt+↑',
    matcher: (event: KeyEvent) =>
      isTranscriptScrollKey(event, NamedKey.UpArrow),
  },
  altArrowDown: {
    id: 'alt-arrow-down',
    label: 'Alt+↓',
    matcher: (event: KeyEvent) =>
      isTranscriptScrollKey(event, NamedKey.DownArrow),
  },
  transcriptPageScrollUp: {
    id: 'transcript-page-scroll-up',
    label: 'Alt+PageUp',
    matcher: (event: KeyEvent) => isTranscriptScrollKey(event, NamedKey.PageUp),
  },
  transcriptPageScrollDown: {
    id: 'transcript-page-scroll-down',
    label: 'Alt+PageDown',
    matcher: (event: KeyEvent) =>
      isTranscriptScrollKey(event, NamedKey.PageDown),
  },
  transcriptJumpOldest: {
    id: 'transcript-jump-oldest',
    label: 'Alt/Option+Shift+↑',
    matcher: (event: KeyEvent) => isTranscriptJumpKey(event, NamedKey.UpArrow),
  },
  transcriptJumpNewest: {
    id: 'transcript-jump-newest',
    label: 'Alt/Option+Shift+↓',
    matcher: (event: KeyEvent) =>
      isTranscriptJumpKey(event, NamedKey.DownArrow),
  },
  transcriptScrollAny: {
    id: 'transcript-scroll-any',
    label: 'Alt+↑ / Alt+↓ / Alt+PageUp / Alt+PageDown',
    matcher: matchesAnyTranscriptScrollKey,
  },
  pasteExpansion: {
    id: 'paste-expansion',
    label: 'Alt+Shift+V',
    matcher: matchesPasteExpansion,
  },
  copyInput: {
    id: 'copy-input',
    label: 'Ctrl+Shift+C',
    matcher: matchesCopyInput,
  },
  planScreen: {
    id: 'plan-screen',
    label: 'Alt/Option+P',
    matcher: matchesPlanScreen,
  },
  droidsViewToggle: {
    id: 'droids-view-toggle',
    label: 'Alt/Option+S',
    matcher: matchesDroidsViewToggle,
  },
  workstreamSidebarToggle: {
    id: 'workstream-sidebar-toggle',
    label: 'Alt/Option+W',
    matcher: matchesWorkstreamSidebarToggle,
  },
  autoCompactionToggle: {
    id: 'auto-compaction-toggle',
    label: 'Alt+X',
    matcher: matchesAutoCompactionToggle,
  },
  approvalDetailsToggle: {
    id: 'approval-details-toggle',
    label: 'Alt/Option+E',
    matcher: matchesApprovalDetailsToggle,
  },
  modelSelectorFavoriteToggle: createPrintableChord({
    id: 'model-selector-favorite-toggle',
    label: 'f',
    char: 'f',
  }),
  modelSelectorSetDefault: createPrintableChord({
    id: 'model-selector-set-default',
    label: 'd',
    char: 'd',
  }),
  killTask: createPrintableChord({ id: 'kill-task', label: 'k', char: 'k' }),
  vimUp: createDocumentaryChord('vim-up', 'k', ['K']),
  vimDown: createDocumentaryChord('vim-down', 'j', ['J']),
  missionControlViewJump: createDocumentaryChord(
    'mission-control-view-jump',
    'F / W / M',
    ['features', 'workers', 'models']
  ),
  missionControlFilter: createDocumentaryChord('mission-control-filter', 'T'),
  missionPause: createDocumentaryChord('mission-pause', 'P'),
  missionResume: createDocumentaryChord('mission-resume', 'R'),
  missionDirectory: createDocumentaryChord('mission-directory', 'D'),
  sessionViewerChat: createDocumentaryChord('session-viewer-chat', 's'),
  sessionViewerHandoff: createDocumentaryChord('session-viewer-handoff', 'h'),
  cancelOrBack: createDocumentaryChord('cancel-or-back', 'Esc / q', [
    'escape',
    'q',
  ]),
  selectCurrent: createDocumentaryChord('select-current', 'Enter'),
  navigateUp: createDocumentaryChord('navigate-up', '↑ / k'),
  navigateDown: createDocumentaryChord('navigate-down', '↓ / j'),
  moveLeft: createDocumentaryChord('move-left', '←'),
  moveRight: createDocumentaryChord('move-right', '→'),
  pageScrollUp: createDocumentaryChord('page-scroll-up', 'PageUp'),
  pageScrollDown: createDocumentaryChord('page-scroll-down', 'PageDown'),
  submitMessage: createDocumentaryChord('submit-message', 'Enter'),
  insertNewline: createDocumentaryChord(
    'insert-newline',
    'Shift+Enter / Ctrl+Enter / \\+Enter'
  ),
  helpToggleEmpty: createDocumentaryChord(
    'help-toggle-empty',
    '? (empty input)'
  ),
  bashToggleEmpty: createDocumentaryChord(
    'bash-toggle-empty',
    '! (empty input)'
  ),
  previousWordNavigation: createTextEditingIntentChord({
    id: 'previous-word-navigation',
    label: 'Option+B / Ctrl+←',
    intents: [TextEditingIntent.MoveWordLeft],
    aliases: ['alt+b', 'option+left', 'ctrl+left'],
  }),
  nextWordNavigation: createTextEditingIntentChord({
    id: 'next-word-navigation',
    label: 'Option+F / Ctrl+→',
    intents: [TextEditingIntent.MoveWordRight],
    aliases: ['alt+f', 'option+right', 'ctrl+right'],
  }),
  lineStartNavigation: createTextEditingIntentChord({
    id: 'line-start-navigation',
    label: 'Shift+← / Cmd+← / Ctrl+A',
    intents: [
      TextEditingIntent.MoveLineStart,
      TextEditingIntent.MoveInputStart,
    ],
  }),
  lineEndNavigation: createTextEditingIntentChord({
    id: 'line-end-navigation',
    label: 'Shift+→ / Cmd+→ / Ctrl+E',
    intents: [TextEditingIntent.MoveLineEnd, TextEditingIntent.MoveInputEnd],
  }),
  deletePreviousCharacter: createTextEditingIntentChord({
    id: 'delete-previous-character',
    label: 'Backspace / Ctrl+H',
    intents: [TextEditingIntent.DeleteCharBefore],
  }),
  deleteNextCharacter: createTextEditingIntentChord({
    id: 'delete-next-character',
    label: 'Delete / Ctrl+D',
    intents: [TextEditingIntent.DeleteCharAfter],
  }),
  deletePreviousWord: createTextEditingIntentChord({
    id: 'delete-previous-word',
    label: 'Ctrl+W / Option+Backspace',
    intents: [TextEditingIntent.DeleteWordBefore],
  }),
  deleteNextWord: createTextEditingIntentChord({
    id: 'delete-next-word',
    label: 'Option+D / Ctrl+Delete',
    intents: [TextEditingIntent.DeleteWordAfter],
  }),
  deleteLinePrefix: createTextEditingIntentChord({
    id: 'delete-line-prefix',
    label: 'Ctrl+U',
    intents: [TextEditingIntent.DeleteToLineStart],
  }),
  deleteLineSuffix: createTextEditingIntentChord({
    id: 'delete-line-suffix',
    label: 'Ctrl+K',
    intents: [TextEditingIntent.DeleteToLineEnd],
  }),
  pasteTextOrImage: createDocumentaryChord(
    'paste-text-or-image',
    'Ctrl+V / Cmd+V'
  ),
  clearDraftAttachmentsOrDeleteForward: createDocumentaryChord(
    'clear-draft-attachments-or-delete-forward',
    'Ctrl+D'
  ),
  rewindShortcut: createDocumentaryChord(
    'rewind-shortcut',
    'Esc Esc (empty input)'
  ),
  numericShortcut: createDocumentaryChord('numeric-shortcut', '1-4'),
  bulkSelect: createDocumentaryChord('bulk-select', 'Space / a / n / s'),
  renameItem: createDocumentaryChord('rename-item', 'r'),
  importItem: createDocumentaryChord('import-item', 'i'),
  createItem: createDocumentaryChord('create-item', 'c'),
  editItem: createDocumentaryChord('edit-item', 'e'),
  deleteItem: createDocumentaryChord('delete-item', 'd'),
  reviewPresetShortcut: createDocumentaryChord('review-preset-shortcut', '1-4'),
} as const satisfies Record<string, KeyboardChordDefinition>;

/** Return the canonical keyboard chord registry. */
export function getKeyboardChords() {
  return keyboardChords;
}

const keyboardChordList = Object.values(keyboardChords);

function createKeyboardChordMap(
  chords: readonly KeyboardChord[]
): ReadonlyMap<KeyboardChordId, KeyboardChord> {
  const chordMap = new Map<KeyboardChordId, KeyboardChord>();
  for (const chord of chords) {
    chordMap.set(chord.id, chord);
  }
  return chordMap;
}

const keyboardChordMap = createKeyboardChordMap(keyboardChordList);

/** Return a lookup map keyed by canonical keyboard chord id. */
export function getKeyboardChordMap(): ReadonlyMap<
  KeyboardChordId,
  KeyboardChord
> {
  return keyboardChordMap;
}

function isMatchableChord(
  chord: KeyboardChord
): chord is KeyboardMatchableChord {
  return 'matcher' in chord;
}

/** Match a key event against a runtime-matchable chord or chord id. */
export function matchKeyboardChord(
  event: KeyEvent,
  chordOrId: KeyboardMatchableChord | KeyboardMatchableChordId
): boolean {
  const chord =
    typeof chordOrId === 'string' ? keyboardChordMap.get(chordOrId) : chordOrId;
  return chord && isMatchableChord(chord) ? chord.matcher(event) : false;
}

/**
 * Terminal.app keeps PgUp, PgDn and End for its own scrollback and sends the
 * app none of them, nor the transcript jump chord. Over SSH, where
 * TERM_PROGRAM doesn't cross, only its probe replies name it.
 */
export function terminalSendsTranscriptPagingKeys(): boolean {
  return getTerminalInfo().name !== 'Apple_Terminal' && !answersOnlyAsVt100();
}

/** `Alt/Option` → `Option` on macOS and `Alt` elsewhere; other parts pass through. */
function pickPlatformKeyName(part: string, platform: NodeJS.Platform): string {
  const alternatives = /^(\w+)\/(\w+)$/.exec(part);
  if (!alternatives) {
    return part;
  }
  return platform === 'darwin' ? alternatives[2] : alternatives[1];
}

/** Help-pane spelling of a single-chord label: `Alt/Option+S` → `Option + S` on macOS. */
export function formatChordLabelForHelp(
  label: string,
  platform: NodeJS.Platform = process.platform
): string {
  return label
    .split('+')
    .map((part) => pickPlatformKeyName(part, platform))
    .join(' + ');
}

/**
 * Help-pane spelling of two chords: `Alt/Option+Shift+↑` and
 * `Alt/Option+Shift+↓` → `Option + Shift + ↑/↓` on macOS when only their last
 * keys differ, else both in full with ` / ` between.
 */
export function formatChordPairLabelForHelp(
  first: string,
  second: string,
  platform: NodeJS.Platform = process.platform
): string {
  const firstLabel = formatChordLabelForHelp(first, platform);
  const secondLabel = formatChordLabelForHelp(second, platform);
  const firstParts = firstLabel.split(' + ');
  const secondParts = secondLabel.split(' + ');
  const modifiers = firstParts.slice(0, -1);
  const sharesModifiers =
    secondParts.length === firstParts.length &&
    modifiers.every((part, index) => part === secondParts[index]);
  return sharesModifiers
    ? [...modifiers, `${firstParts.at(-1)}/${secondParts.at(-1)}`].join(' + ')
    : `${firstLabel} / ${secondLabel}`;
}

const MAC_MODIFIER_GLYPHS: Readonly<Record<string, string>> = {
  Ctrl: '⌃',
  Option: '⌥',
  Shift: '⇧',
};

/** Key-hint spelling of a single-chord label: `Alt/Option+Shift+↓` → `⌥⇧↓` on macOS, `Alt+Shift+↓` elsewhere. */
export function formatChordLabelForKeyHint(
  label: string,
  platform: NodeJS.Platform = process.platform
): string {
  const parts = label
    .split('+')
    .map((part) => pickPlatformKeyName(part, platform));
  return platform === 'darwin'
    ? parts.map((part) => MAC_MODIFIER_GLYPHS[part] ?? part).join('')
    : parts.join('+');
}

/** Footer spelling of a single-chord label: `Alt/Option+S` → `option+s` on macOS. */
export function formatChordLabelForFooter(
  label: string,
  platform: NodeJS.Platform = process.platform
): string {
  return label
    .split('+')
    .map((part) => pickPlatformKeyName(part, platform))
    .join('+')
    .toLowerCase();
}
