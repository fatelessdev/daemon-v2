import { AltModifier, KeyEventKind, NamedKey } from '@/keyboard/enums';
import type {
  KeyEvent,
  KeyModifiers,
  ModifierPattern,
  NamedKeyEvent,
} from '@/keyboard/types';

export function hasAltFamily(modifiers: KeyModifiers): boolean {
  return modifiers.alt !== AltModifier.None;
}

function matchesModifierPattern(
  modifiers: KeyModifiers,
  pattern: ModifierPattern = {}
): boolean {
  return (
    (pattern.ctrl === undefined || modifiers.ctrl === pattern.ctrl) &&
    (pattern.shift === undefined || modifiers.shift === pattern.shift) &&
    (pattern.altFamily === undefined ||
      hasAltFamily(modifiers) === pattern.altFamily)
  );
}

// Narrowing to the matched key, not to every NamedKeyEvent, keeps a false
// result from erasing NamedKeyEvent in the caller's else branch.
export function isKey<K extends NamedKey>(
  event: KeyEvent,
  key: K,
  pattern?: ModifierPattern
): event is NamedKeyEvent & { readonly key: K } {
  return (
    event.kind === KeyEventKind.Named &&
    event.key === key &&
    matchesModifierPattern(event.modifiers, pattern)
  );
}

// Not a type predicate: with folding and modifier patterns, a false result says
// nothing about the event's kind, so narrowing the else branch would be unsound.
export function isChar(
  event: KeyEvent,
  char: string,
  pattern?: ModifierPattern & { readonly fold?: boolean }
): boolean {
  if (event.kind !== KeyEventKind.Character) {
    return false;
  }
  const sameChar = pattern?.fold
    ? event.char.toLowerCase() === char.toLowerCase()
    : event.char === char;
  return sameChar && matchesModifierPattern(event.modifiers, pattern);
}

/** The scalars a Character event may carry: any Unicode scalar value from U+0020 on except DEL. C0 bytes are named keys or Ctrl letters, and a surrogate is not a scalar. */
export function isCharacterScalar(codePoint: number): boolean {
  return (
    codePoint >= 0x20 &&
    codePoint !== 0x7f &&
    codePoint <= 0x10ffff &&
    (codePoint < 0xd800 || codePoint > 0xdfff)
  );
}

/** `text` is exactly one Character scalar. */
export function isCharacterText(text: string): boolean {
  const codePoint = text.codePointAt(0);
  return (
    codePoint !== undefined &&
    isCharacterScalar(codePoint) &&
    String.fromCodePoint(codePoint) === text
  );
}

/** Text a press inserts: Character with no Ctrl and no Alt family (Shift allowed). */
export function plainChar(event: KeyEvent): string | undefined {
  return event.kind === KeyEventKind.Character &&
    !event.modifiers.ctrl &&
    !hasAltFamily(event.modifiers)
    ? event.char
    : undefined;
}

/** Ctrl+letter, case-folded, tolerating Shift and the Alt family. */
export function isCtrlLetter(event: KeyEvent, letter: string): boolean {
  return isChar(event, letter, { ctrl: true, fold: true });
}

/**
 * A paste, or a chord a composer answers by reading the clipboard (Ctrl+V,
 * Cmd+V), so a surface showing a composer it hasn't focused can hand it on.
 */
export function isPasteKeyEvent(event: KeyEvent): boolean {
  return (
    event.kind === KeyEventKind.Paste ||
    (event.kind === KeyEventKind.Character &&
      (event.modifiers.ctrl || hasAltFamily(event.modifiers)) &&
      isChar(event, 'v', { fold: true }))
  );
}

/** Alt family + letter, case-folded, no Ctrl, no Shift. Global chords only. */
export function isAltLetter(event: KeyEvent, letter: string): boolean {
  return isChar(event, letter, {
    ctrl: false,
    shift: false,
    altFamily: true,
    fold: true,
  });
}
