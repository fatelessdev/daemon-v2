import {
  AltModifier,
  KeyEventKind,
  NamedKey,
  TextEditingIntent,
} from '@/keyboard/enums';
import { hasAltFamily, isChar, isCtrlLetter } from '@/keyboard/keyEventMatcher';
import type {
  CharacterKeyEvent,
  KeyEvent,
  NamedKeyEvent,
} from '@/keyboard/types';

// Emulates Option+B/F/D on macOS terminals where Option is not configured as
// Meta: those terminals emit the composed character instead of an escape
// sequence. Only glyphs absent from common keyboard layouts may live here;
// characters like å/Å/´ are typed directly on Nordic/European layouts and
// aliasing them swallows legitimate text input (CLI-875).
const MACOS_TERMINAL_OPTION_TEXT_ALIAS_INTENTS: Readonly<
  Record<string, TextEditingIntent>
> = {
  '∫': TextEditingIntent.MoveWordLeft,
  ƒ: TextEditingIntent.MoveWordRight,
  '∂': TextEditingIntent.DeleteWordAfter,
};

const ALT_LETTER_INTENTS: Readonly<Record<string, TextEditingIntent>> = {
  b: TextEditingIntent.MoveWordLeft,
  f: TextEditingIntent.MoveWordRight,
  d: TextEditingIntent.DeleteWordAfter,
  a: TextEditingIntent.MoveLineStart,
  e: TextEditingIntent.MoveLineEnd,
};

const CTRL_LETTER_INTENTS: Readonly<Record<string, TextEditingIntent>> = {
  a: TextEditingIntent.MoveLineStart,
  e: TextEditingIntent.MoveLineEnd,
  b: TextEditingIntent.MoveCharLeft,
  f: TextEditingIntent.MoveCharRight,
  h: TextEditingIntent.DeleteCharBefore,
  d: TextEditingIntent.DeleteCharAfter,
  w: TextEditingIntent.DeleteWordBefore,
  u: TextEditingIntent.DeleteToLineStart,
  k: TextEditingIntent.DeleteToLineEnd,
};

interface HorizontalIntents {
  word: TextEditingIntent;
  /** Line start / input end: the Cmd+Arrow jump. */
  jump: TextEditingIntent;
  lineEdge: TextEditingIntent;
}

const LEFT_INTENTS: HorizontalIntents = {
  word: TextEditingIntent.MoveWordLeft,
  jump: TextEditingIntent.MoveLineStart,
  lineEdge: TextEditingIntent.MoveLineStart,
};

const RIGHT_INTENTS: HorizontalIntents = {
  word: TextEditingIntent.MoveWordRight,
  jump: TextEditingIntent.MoveInputEnd,
  lineEdge: TextEditingIntent.MoveLineEnd,
};

function resolveHorizontalArrow(
  { modifiers }: NamedKeyEvent,
  intents: HorizontalIntents
): TextEditingIntent | undefined {
  // Exact Alt (Option) word-jumps; any other Alt-family combination without
  // Shift is the Cmd+Arrow line jump, which outranks Ctrl.
  if (
    modifiers.alt === AltModifier.Alt &&
    !modifiers.ctrl &&
    !modifiers.shift
  ) {
    return intents.word;
  }
  if (hasAltFamily(modifiers) && !modifiers.shift) {
    return intents.jump;
  }
  if (modifiers.shift) {
    return intents.lineEdge;
  }
  return modifiers.ctrl ? intents.word : undefined;
}

function resolveDelete({ modifiers }: NamedKeyEvent): TextEditingIntent {
  if (hasAltFamily(modifiers)) {
    return TextEditingIntent.DeleteWordBefore;
  }
  if (modifiers.ctrl) {
    return modifiers.shift
      ? TextEditingIntent.DeleteToLineStart
      : TextEditingIntent.DeleteWordAfter;
  }
  return TextEditingIntent.DeleteCharAfter;
}

function resolveNamedKey(event: NamedKeyEvent): TextEditingIntent | undefined {
  switch (event.key) {
    case NamedKey.LeftArrow:
      return resolveHorizontalArrow(event, LEFT_INTENTS);
    case NamedKey.RightArrow:
      return resolveHorizontalArrow(event, RIGHT_INTENTS);
    case NamedKey.Home:
      return event.modifiers.ctrl
        ? TextEditingIntent.MoveInputStart
        : TextEditingIntent.MoveLineStart;
    case NamedKey.End:
      return TextEditingIntent.MoveInputEnd;
    case NamedKey.Backspace:
      return event.modifiers.ctrl || hasAltFamily(event.modifiers)
        ? TextEditingIntent.DeleteWordBefore
        : TextEditingIntent.DeleteCharBefore;
    case NamedKey.Delete:
      return resolveDelete(event);
    default:
      return undefined;
  }
}

function resolveCharacter(
  event: CharacterKeyEvent
): TextEditingIntent | undefined {
  for (const [letter, intent] of Object.entries(CTRL_LETTER_INTENTS)) {
    if (isCtrlLetter(event, letter)) {
      return intent;
    }
  }
  // Shift is tolerated so Alt+Shift+letter edits like its lowercase letter.
  for (const [letter, intent] of Object.entries(ALT_LETTER_INTENTS)) {
    if (isChar(event, letter, { ctrl: false, altFamily: true, fold: true })) {
      return intent;
    }
  }
  const aliasIntent = MACOS_TERMINAL_OPTION_TEXT_ALIAS_INTENTS[event.char];
  return aliasIntent !== undefined &&
    isChar(event, event.char, { ctrl: false, altFamily: false })
    ? aliasIntent
    : undefined;
}

/**
 * Resolve a key event to a canonical text-editing intent, or undefined when
 * the event is not a text-editing chord (printable input, surface-owned keys
 * like Enter/Tab/Escape/plain arrows, chat-specific chords, ...).
 */
export function resolveTextEditingIntent(
  event: KeyEvent
): TextEditingIntent | undefined {
  if (event.kind === KeyEventKind.Named) return resolveNamedKey(event);
  if (event.kind === KeyEventKind.Character) return resolveCharacter(event);
  return undefined;
}
