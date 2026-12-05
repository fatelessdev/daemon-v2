import { assertNever } from '@factory/utils/errors';

import {
  CSI_TIMEOUT_MS,
  ESCAPE_RUN_GRACE_FLUSH_MS,
  ESCAPE_RUN_GRACE_MS,
  ESCAPE_RUN_TIMEOUT_MS,
  LONE_ESCAPE_TIMEOUT_MS,
  NO_MODIFIERS,
} from '@/keyboard/constants';
import {
  AltModifier,
  KeyEventKind,
  MouseAction,
  MouseButton,
  NamedKey,
  TerminalInputOutputKind,
} from '@/keyboard/enums';
import { isCharacterScalar } from '@/keyboard/keyEventMatcher';
import type {
  KeyEvent,
  KeyModifiers,
  KeyPress,
  MouseEvent,
  TerminalInputDecoder,
  TerminalInputDriver,
  TerminalInputOutput,
  TerminalInputStep,
} from '@/keyboard/types';
import { TERMINAL_CLIPBOARD_MAX_INCOMPLETE_PACKET_CHARS } from '@/utils/constants';
import { appearanceFromOsc11Body } from '@/utils/terminalAppearanceDetector/backgroundColor';
import { parseTerminalClipboardBody } from '@/utils/terminalClipboardProtocol';
import { inspectUtf8Sequence } from '@/utils/text-utils';

const STRING_TIMEOUT_MS = 250;
const BACKSLASH_TIMEOUT_MS = 5;
/** Scalars from the `[` on that a CSI may hold; the next parameter closes it as one opaque key. */
const CSI_MAX_LENGTH = 256;

const BEL = 0x07;
const BACKSPACE = 0x08;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const ESC = 0x1b;
const DOLLAR = 0x24;
const UPPER_I = 0x49;
const UPPER_O = 0x4f;
const LEFT_BRACKET = 0x5b;
const BACKSLASH = 0x5c;
const RIGHT_BRACKET = 0x5d;
const LOWER_N = 0x6e;
const TILDE = 0x7e;
const DEL = 0x7f;
const UPPER_M = 0x4d;
const LOWER_M = 0x6d;
const ESC_TEXT = '\x1b';
const BEL_TEXT = '\x07';
const PASTE_START = `${ESC_TEXT}[200~`;
const PASTE_END = `${ESC_TEXT}[201~`;
const CLIPBOARD_SELECTOR = '5522;';
const CLIPBOARD_INTRODUCER = `${ESC_TEXT}]${CLIPBOARD_SELECTOR}`;
const PASTE_SENTINELS = [PASTE_START, PASTE_END, CLIPBOARD_INTRODUCER];
/** Bodies a held `ESC ]` may continue into on the next read: a clipboard packet or a background color reply. */
const OSC_11_SELECTOR = '11;';
const HELD_OSC_SELECTORS = [CLIPBOARD_SELECTOR, OSC_11_SELECTOR];
/** DEC mode 2031 reports: `CSI ? 997 ; 1 n` (dark) and `CSI ? 997 ; 2 n` (light). */
const COLOR_SCHEME_REPORTS: ReadonlySet<string> = new Set(['?997;1', '?997;2']);
/** DCS, SOS, PM, APC and OSC. */
const STRING_INTRODUCERS = new Set([0x50, 0x58, 0x5e, 0x5f, RIGHT_BRACKET]);
const KITTY_FUNCTIONAL_RANGE = [57344, 63743] as const;
const NO_READ = new Uint8Array(0);

const SHIFT: KeyModifiers = Object.freeze({ ...NO_MODIFIERS, shift: true });
const CTRL: KeyModifiers = Object.freeze({ ...NO_MODIFIERS, ctrl: true });
const ALT: KeyModifiers = Object.freeze({
  ...NO_MODIFIERS,
  alt: AltModifier.Alt,
});
const XTERM_SYSTEM_BITS = [8];
const KITTY_SYSTEM_BITS = [8, 32];

const CURSOR_KEYS: Readonly<Record<string, NamedKey>> = {
  A: NamedKey.UpArrow,
  B: NamedKey.DownArrow,
  C: NamedKey.RightArrow,
  D: NamedKey.LeftArrow,
  H: NamedKey.Home,
  F: NamedKey.End,
};
const RXVT_CURSOR_KEYS: Readonly<Record<string, NamedKey>> = {
  a: NamedKey.UpArrow,
  b: NamedKey.DownArrow,
  c: NamedKey.RightArrow,
  d: NamedKey.LeftArrow,
};
const TILDE_KEYS: Readonly<Record<number, NamedKey>> = {
  1: NamedKey.Home,
  7: NamedKey.Home,
  4: NamedKey.End,
  8: NamedKey.End,
  3: NamedKey.Delete,
  5: NamedKey.PageUp,
  6: NamedKey.PageDown,
};
const RXVT_KEYS: Readonly<Record<number, NamedKey>> = {
  2: NamedKey.Other,
  3: NamedKey.Delete,
  5: NamedKey.PageUp,
  6: NamedKey.PageDown,
  7: NamedKey.Home,
  8: NamedKey.End,
};
const CONTROL_KEYS: Readonly<Record<number, NamedKey>> = {
  [CR]: NamedKey.Return,
  [LF]: NamedKey.LineFeed,
  [TAB]: NamedKey.Tab,
  [BACKSPACE]: NamedKey.Backspace,
  [DEL]: NamedKey.Backspace,
};
/** CSI-u and modifyOtherKeys codes that name a key (Kitty keypad codes included). */
const ENHANCED_KEYS: Readonly<Record<number, NamedKey>> = {
  13: NamedKey.Return,
  57414: NamedKey.Return,
  9: NamedKey.Tab,
  27: NamedKey.Escape,
  127: NamedKey.Backspace,
  8: NamedKey.Backspace,
  57417: NamedKey.LeftArrow,
  57418: NamedKey.RightArrow,
  57419: NamedKey.UpArrow,
  57420: NamedKey.DownArrow,
  57421: NamedKey.PageUp,
  57422: NamedKey.PageDown,
  57423: NamedKey.Home,
  57424: NamedKey.End,
  57425: NamedKey.Other,
  57426: NamedKey.Delete,
};
/** Kitty keypad digit and operator codes, typed as their text under CSI-u only. */
const KITTY_KEYPAD_CHARS: Readonly<Record<number, string>> = {
  57399: '0',
  57400: '1',
  57401: '2',
  57402: '3',
  57403: '4',
  57404: '5',
  57405: '6',
  57406: '7',
  57407: '8',
  57408: '9',
  57409: '.',
  57410: '/',
  57411: '*',
  57412: '-',
  57413: '+',
  57415: '=',
  57416: ',',
};

const named = (key: NamedKey, modifiers = NO_MODIFIERS): KeyPress => ({
  kind: KeyEventKind.Named,
  key,
  modifiers,
});
const character = (char: string, modifiers = NO_MODIFIERS): KeyPress => ({
  kind: KeyEventKind.Character,
  char,
  modifiers,
});
const ESCAPE = named(NamedKey.Escape);

const isUpperAscii = (scalar: number): boolean =>
  scalar >= 0x41 && scalar <= 0x5a;
const isDigit = (scalar: number): boolean => scalar >= 0x30 && scalar <= 0x39;
const isCsiParameter = (scalar: number): boolean =>
  scalar >= 0x30 && scalar <= 0x3f;
const isCsiIntermediate = (scalar: number): boolean =>
  scalar >= 0x20 && scalar <= 0x2f;
const isCsiFinal = (scalar: number): boolean =>
  scalar >= 0x40 && scalar <= 0x7e;

const isEscapeRun = (text: string): boolean =>
  text.length > 0 && text === ESC_TEXT.repeat(text.length);
const isBareEscape = (event: KeyEvent): boolean =>
  event.kind === KeyEventKind.Named &&
  event.key === NamedKey.Escape &&
  !event.modifiers.ctrl &&
  !event.modifiers.shift &&
  event.modifiers.alt === AltModifier.None;

function plainKey(scalar: number): KeyPress {
  const control = CONTROL_KEYS[scalar];
  if (control !== undefined) return named(control);
  if (scalar === 0x00) return named(NamedKey.Other, CTRL);
  if (scalar === 0x1f) return character('/', CTRL);
  if (scalar >= 0x01 && scalar <= 0x1a) {
    return character(String.fromCharCode(0x60 + scalar), CTRL);
  }
  if (scalar < 0x20) return named(NamedKey.Other);
  return character(
    String.fromCodePoint(scalar),
    isUpperAscii(scalar) ? SHIFT : NO_MODIFIERS
  );
}

/** `ESC` + one scalar: readline's meta form. Control bytes other than CR, LF, TAB, BS and DEL stay opaque. */
function altKey(scalar: number): KeyPress {
  const control = CONTROL_KEYS[scalar];
  if (control !== undefined) return named(control, ALT);
  if (scalar < 0x20) return named(NamedKey.Other, ALT);
  return character(
    String.fromCodePoint(scalar),
    isUpperAscii(scalar) ? { ...ALT, shift: true } : ALT
  );
}

const DECIMAL_FIELD = /^\d{1,7}$/;
const DIGITS = /^\d+$/;
const ONE_DIGIT = /^\d$/;
const LETTER = /^[A-Za-z]$/;

/** A decimal parameter: undefined when absent, NaN when it is not a plain decimal of at most seven digits. */
function parameter(field: string | undefined): number | undefined {
  if (field === undefined || field === '') return undefined;
  return DECIMAL_FIELD.test(field) ? Number(field) : Number.NaN;
}

/** CSI-u `mods[:event]`: the modifier parameter; NaN when the field is malformed or reports a release. */
function kittyModifierParameter(field: string | undefined): number | undefined {
  const [value, event] = (field ?? '').split(':');
  const eventType = parameter(event);
  if (eventType === 3 || Number.isNaN(eventType)) return Number.NaN;
  return parameter(value);
}

function decodeModifiers(
  param: number | undefined,
  systemBits: readonly number[]
): KeyModifiers {
  const bits = Math.max(0, (param ?? 1) - 1);
  if (bits === 0) return NO_MODIFIERS;
  const has = (bit: number): boolean => Math.floor(bits / bit) % 2 === 1;
  const alt = has(2)
    ? AltModifier.Alt
    : systemBits.some(has)
      ? AltModifier.System
      : AltModifier.None;
  return { ctrl: has(4), shift: has(1), alt };
}
const xtermModifiers = (param: number | undefined): KeyModifiers =>
  decodeModifiers(param, XTERM_SYSTEM_BITS);
const kittyModifiers = (param: number | undefined): KeyModifiers =>
  decodeModifiers(param, KITTY_SYSTEM_BITS);

/** A letter, `~`, `$` or `^` CSI of no known shape: Other with the second field's xterm modifiers; a field that is not a plain decimal leaves it unmodified. */
function mapGenericCsi(fields: readonly string[]): KeyPress {
  const modifier = parameter(fields[1]);
  return named(
    NamedKey.Other,
    Number.isNaN(modifier) ? NO_MODIFIERS : xtermModifiers(modifier)
  );
}

function mapModifyOtherKeys(fields: readonly string[]): KeyPress | undefined {
  const modifier = parameter(fields[1]);
  const code = parameter(fields[2]);
  if (Number.isNaN(modifier) || code === undefined || Number.isNaN(code)) {
    return undefined;
  }
  const modifiers = xtermModifiers(modifier);
  const key = ENHANCED_KEYS[code];
  if (key !== undefined) return named(key, modifiers);
  if (code < 0x20) return named(NamedKey.Other, modifiers);
  return isCharacterScalar(code)
    ? character(String.fromCodePoint(code), modifiers)
    : undefined;
}

/** The key a letter final names and whether the key itself carries Shift (rxvt `a`-`d`, `Z`). */
function letterKey(finalChar: string): readonly [NamedKey, boolean] {
  const cursorKey = CURSOR_KEYS[finalChar];
  if (cursorKey !== undefined) return [cursorKey, false];
  const rxvtCursorKey = RXVT_CURSOR_KEYS[finalChar];
  if (rxvtCursorKey !== undefined) return [rxvtCursorKey, true];
  return finalChar === 'Z' ? [NamedKey.Tab, true] : [NamedKey.Other, false];
}

/**
 * The xterm modifier of a letter-final CSI: absent, readline's one digit, or
 * the second of two decimal fields (the first is ignored); NaN for any other
 * parameter shape.
 */
function letterModifier(
  params: string,
  fields: readonly string[]
): number | undefined {
  if (params === '') return undefined;
  if (ONE_DIGIT.test(params)) return Number(params);
  if (fields.length === 2 && DIGITS.test(fields[0]!)) {
    return parameter(fields[1]) ?? Number.NaN;
  }
  return Number.NaN;
}

/** `CSI X`, readline's one-digit `CSI mX`, or `CSI n;mX`, for every letter final; every other shape is the generic CSI. */
function mapLetterCsi(
  params: string,
  fields: readonly string[],
  finalChar: string
): KeyPress {
  const modifier = letterModifier(params, fields);
  if (Number.isNaN(modifier)) return mapGenericCsi(fields);
  const [key, shift] = letterKey(finalChar);
  if (
    params === '1;9' &&
    (key === NamedKey.RightArrow || key === NamedKey.LeftArrow)
  ) {
    return named(key, ALT);
  }
  const modifiers = xtermModifiers(modifier);
  return named(key, shift ? { ...modifiers, shift: true } : modifiers);
}

function mapTildeKey(fields: readonly string[]): KeyPress | undefined {
  if (fields.length === 3 && fields[0] === '27')
    return mapModifyOtherKeys(fields);
  const n = parameter(fields[0]);
  const modifier = parameter(fields[1]);
  const key = fields.length <= 2 && n !== undefined ? TILDE_KEYS[n] : undefined;
  return key === undefined || Number.isNaN(modifier)
    ? mapGenericCsi(fields)
    : named(key, xtermModifiers(modifier));
}

/** rxvt's `CSI n$` (Shift) and `CSI n^` (Ctrl), with an optional xterm modifier field; unknown n is the generic CSI. */
function mapRxvtKey(fields: readonly string[], finalChar: string): KeyPress {
  const n = parameter(fields[0]);
  const modifier = parameter(fields[1]);
  const key = fields.length <= 2 && n !== undefined ? RXVT_KEYS[n] : undefined;
  if (key === undefined || Number.isNaN(modifier)) return mapGenericCsi(fields);
  const modifiers = xtermModifiers(modifier);
  return named(
    key,
    finalChar === '$'
      ? { ...modifiers, shift: true }
      : { ...modifiers, ctrl: true }
  );
}

function mapCsiU(
  params: string,
  fields: readonly string[]
): KeyPress | undefined {
  const code = parameter(fields[0]?.split(':')[0]);
  const modifier = kittyModifierParameter(fields[1]);
  if (code === undefined || Number.isNaN(code) || Number.isNaN(modifier)) {
    return undefined;
  }
  if (params === '3;1') return named(NamedKey.Delete);
  const modifiers = kittyModifiers(modifier);
  const key = ENHANCED_KEYS[code];
  if (key !== undefined) return named(key, modifiers);
  const keypad = KITTY_KEYPAD_CHARS[code];
  if (keypad !== undefined) return character(keypad, modifiers);
  const functional =
    code >= KITTY_FUNCTIONAL_RANGE[0] && code <= KITTY_FUNCTIONAL_RANGE[1];
  return isCharacterScalar(code) && !functional
    ? character(String.fromCodePoint(code), modifiers)
    : undefined;
}

function mapCsi(params: string, final: number): KeyPress | undefined {
  if (/[<=>?]/.test(params)) return undefined;
  const fields = params === '' ? [] : params.split(';');
  const finalChar = String.fromCharCode(final);
  switch (finalChar) {
    case '~':
      return mapTildeKey(fields);
    case '$':
    case '^':
      return mapRxvtKey(fields, finalChar);
    case '@':
      return named(NamedKey.Other);
    case 'u':
      return mapCsiU(params, fields);
    default:
      // Readline names no key for the remaining finals and reads no modifier before them.
      return LETTER.test(finalChar)
        ? mapLetterCsi(params, fields, finalChar)
        : named(NamedKey.Other);
  }
}

function mapSs3(digit: number | undefined, final: number): KeyPress {
  const modifiers =
    digit === undefined ? NO_MODIFIERS : xtermModifiers(digit - 0x30);
  const finalChar = String.fromCodePoint(final);
  const cursorKey = CURSOR_KEYS[finalChar];
  if (cursorKey !== undefined) return named(cursorKey, modifiers);
  const rxvtCursorKey = RXVT_CURSOR_KEYS[finalChar];
  if (rxvtCursorKey !== undefined) {
    return named(rxvtCursorKey, { ...modifiers, ctrl: true });
  }
  return named(NamedKey.Other, modifiers);
}

const SGR_MOUSE_BUTTONS = [
  MouseButton.Left,
  MouseButton.Middle,
  MouseButton.Right,
] as const;
const SGR_MOUSE_SHIFT = 4;
const SGR_MOUSE_ALT = 8;
const SGR_MOUSE_CTRL = 16;
const SGR_MOUSE_MOTION = 32;
const SGR_MOUSE_WHEEL = 64;
/** Buttons 8-11 and beyond. */
const SGR_MOUSE_EXTRA = 128;
const SGR_MOUSE_SGR = /^<(\d{1,5});(\d{1,5});(\d{1,5})$/;

/**
 * An SGR (mode 1006) mouse report, `CSI < Cb ; Cx ; Cy M` for a press,
 * a drag (motion with a button held, mode 1002), a move (motion with none,
 * mode 1003) or a wheel notch and `m` for a release, with one-based cells.
 * Horizontal wheels and extra buttons are never asked for, so they decode
 * to nothing rather than a key.
 */
function mapSgrMouse(params: string, final: number): MouseEvent | undefined {
  const match = SGR_MOUSE_SGR.exec(params);
  if (!match) return undefined;
  const code = Number(match[1]);
  const column = Number(match[2]);
  const row = Number(match[3]);
  const has = (bit: number): boolean => Math.floor(code / bit) % 2 === 1;
  if (column < 1 || row < 1 || code >= SGR_MOUSE_EXTRA) {
    return undefined;
  }
  const low = code % 4;
  const motion = has(SGR_MOUSE_MOTION);
  // Motion is a drag with a button held and a move with none (low 3), never
  // a wheel or a release.
  if (motion && (has(SGR_MOUSE_WHEEL) || final !== UPPER_M)) {
    return undefined;
  }
  const shift = has(SGR_MOUSE_SHIFT);
  const alt = has(SGR_MOUSE_ALT);
  const ctrl = has(SGR_MOUSE_CTRL);
  const modifiers: KeyModifiers =
    shift || alt || ctrl
      ? {
          ...NO_MODIFIERS,
          shift,
          alt: alt ? AltModifier.Alt : AltModifier.None,
          ctrl,
        }
      : NO_MODIFIERS;
  const base = {
    kind: KeyEventKind.Mouse,
    column: column - 1,
    row: row - 1,
    modifiers,
  } as const;
  if (has(SGR_MOUSE_WHEEL)) {
    // Buttons 6 and 7 scroll sideways; a notch has no release.
    if (low > 1 || final !== UPPER_M) return undefined;
    return {
      ...base,
      action: low === 0 ? MouseAction.WheelUp : MouseAction.WheelDown,
      button: MouseButton.None,
    };
  }
  return {
    ...base,
    action: motion
      ? low === 3
        ? MouseAction.Move
        : MouseAction.Drag
      : final === UPPER_M
        ? MouseAction.Press
        : MouseAction.Release,
    button: SGR_MOUSE_BUTTONS[low] ?? MouseButton.None,
  };
}

/** The six `ESC ESC` forms readline's successors split into Alt + key. */
const isLegacyAltForm = (params: string, final: number): boolean =>
  (params === '' &&
    CURSOR_KEYS[String.fromCharCode(final)] !== undefined &&
    final !== 0x48 &&
    final !== 0x46) ||
  ((params === '5' || params === '6') && final === TILDE);

enum HeldKind {
  Ground,
  EscapeRun,
  Csi,
  Ss3,
  String,
  Backslash,
}

interface EscapeRunHeld {
  readonly kind: HeldKind.EscapeRun;
  /** The read each ESC arrived in; a further ESC is added in place. */
  readonly escapes: number[];
  readonly startedAt: number;
  /** Set when the run arrived inside the post-run grace window; replaces the run's own deadline. */
  readonly graceFlushAt?: number;
}

interface CsiHeld {
  readonly kind: HeldKind.Csi;
  /** The read each ESC opening the sequence arrived in, the token's own included. */
  readonly escapes: readonly number[];
  readonly params: string;
  readonly intermediate: boolean;
  readonly linux: boolean;
  readonly touchedAt: number;
}

interface Ss3Held {
  readonly kind: HeldKind.Ss3;
  readonly escapes: readonly number[];
  readonly digit?: number;
}

interface StringHeld {
  readonly kind: HeldKind.String;
  /** The read each ESC opening the string arrived in; folds to the string's own once the body starts (the rest became Escapes). */
  readonly escapes: readonly number[];
  readonly introducer: number;
  readonly body: string;
  /**
   * The reads that carried the introducer and what follows it, each with the
   * body's length when its first scalar arrived: an aborted body decodes as
   * keys, and each belongs to the read that carried it. Added to in place.
   * A string inside a paste keeps none, and no ESC's read: aborted, its body
   * is paste text.
   */
  readonly arrivals: { readonly read: number; readonly from: number }[];
  readonly pendingEsc: boolean;
  readonly touchedAt: number;
}

type Held =
  | { readonly kind: HeldKind.Ground }
  | EscapeRunHeld
  | CsiHeld
  | Ss3Held
  | StringHeld
  | { readonly kind: HeldKind.Backslash; readonly startedAt: number };

interface PasteTransaction {
  readonly text: string;
  /** A proper prefix of a paste marker or the clipboard introducer at the end of the payload. */
  readonly hold: string;
}

const GROUND: Held = Object.freeze({ kind: HeldKind.Ground });

const isClipboardBody = (held: StringHeld): boolean =>
  held.introducer === RIGHT_BRACKET && held.body.startsWith(CLIPBOARD_SELECTOR);

/** `ESC ]` plus a proper prefix of `5522;` at the end of a read: held until the next read decides. */
const isClipboardPrefix = (held: StringHeld): boolean =>
  held.introducer === RIGHT_BRACKET &&
  !held.pendingEsc &&
  held.body.length < CLIPBOARD_SELECTOR.length &&
  CLIPBOARD_SELECTOR.startsWith(held.body);

const heldPacketLength = (held: StringHeld): number =>
  2 + held.body.length + (held.pendingEsc ? 1 : 0);

function deadlineOf(held: Held): number | null {
  switch (held.kind) {
    case HeldKind.Ground:
    case HeldKind.Ss3:
      return null;
    case HeldKind.EscapeRun:
      return (
        held.graceFlushAt ??
        held.startedAt +
          (held.escapes.length === 1
            ? LONE_ESCAPE_TIMEOUT_MS
            : ESCAPE_RUN_TIMEOUT_MS)
      );
    case HeldKind.Csi:
      return held.touchedAt + CSI_TIMEOUT_MS;
    case HeldKind.String:
      return isClipboardBody(held) || isClipboardPrefix(held)
        ? null
        : held.touchedAt + STRING_TIMEOUT_MS;
    case HeldKind.Backslash:
      return held.startedAt + BACKSLASH_TIMEOUT_MS;
    default:
      return assertNever(held);
  }
}

const indexOrEnd = (text: string, needle: string, from: number): number => {
  const index = text.indexOf(needle, from);
  return index === -1 ? text.length : index;
};

class Tokenizer implements TerminalInputDecoder {
  private readonly utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

  /** The incomplete UTF-8 sequence the TextDecoder is holding, if any. */
  private utf8Tail = new Uint8Array(0);

  private held: Held = GROUND;

  private paste: PasteTransaction | undefined;

  private now = 0;

  private outputs: TerminalInputOutput[] = [];

  private escapeRunEmittedAt: number | null = null;

  /** How many reads have been fed: the number of the latest. */
  private read = 0;

  /** The read that carried the scalar being consumed: set while `consumeText` runs, 0 outside it. */
  private at = 0;

  /** The read that carried the first scalar of the key being decoded: a sequence's own ESC, whatever ESCs came before it. */
  private began = 0;

  /** The read that carried the first byte of `utf8Tail`. */
  private utf8TailRead = 0;

  private readsAgo: number[] = [];

  get idle(): boolean {
    return (
      this.held.kind === HeldKind.Ground &&
      this.paste === undefined &&
      this.utf8Tail.length === 0
    );
  }

  get holdsReport(): boolean {
    const { held } = this;
    if (held.kind === HeldKind.Csi) return held.params.startsWith('?');
    return (
      held.kind === HeldKind.String &&
      held.introducer === RIGHT_BRACKET &&
      held.body.length > 0 &&
      (OSC_11_SELECTOR.startsWith(held.body) ||
        held.body.startsWith(OSC_11_SELECTOR))
    );
  }

  get mayHoldMouseReport(): boolean {
    const { held } = this;
    if (held.kind === HeldKind.EscapeRun) return held.escapes.length === 1;
    return (
      held.kind === HeldKind.Csi &&
      held.escapes.length === 1 &&
      !held.linux &&
      (held.params === '' || held.params.startsWith('<'))
    );
  }

  feed(bytes: Uint8Array, nowMs: number): TerminalInputStep {
    if (bytes.length > 0) this.read += 1;
    this.begin(nowMs);
    const text = this.utf8.decode(bytes, { stream: true });
    const resumesScalar = this.utf8Tail.length > 0;
    this.trackUtf8Tail(bytes);
    if (text.length > 0) {
      const graceRunEmittedAt =
        this.idle &&
        this.escapeRunEmittedAt !== null &&
        nowMs - this.escapeRunEmittedAt < ESCAPE_RUN_GRACE_MS &&
        isEscapeRun(text)
          ? this.escapeRunEmittedAt
          : null;
      this.beginRead(text, resumesScalar);
      // The scalar a split UTF-8 sequence completes into arrived with the
      // sequence's first byte.
      const resumed = !resumesScalar
        ? 0
        : text.codePointAt(0)! > 0xffff
          ? 2
          : 1;
      this.consumeText(text.slice(0, resumed), this.utf8TailRead);
      this.consumeText(text.slice(resumed), this.read);
      this.endRead(graceRunEmittedAt);
    }
    // Bytes that only continued a sequence leave it where it started.
    if (text.length > 0 || !resumesScalar) this.utf8TailRead = this.read;
    return this.finish();
  }

  expire(nowMs: number): TerminalInputStep {
    this.begin(nowMs);
    return this.finish();
  }

  private begin(nowMs: number): void {
    this.now = nowMs;
    this.outputs = [];
    this.readsAgo = [];
    this.drainOverdue();
  }

  private finish(): TerminalInputStep {
    this.drainOverdue();
    return {
      outputs: this.outputs,
      readsAgo: this.readsAgo,
      deadlineAt: deadlineOf(this.held),
      pasteOpen: this.paste !== undefined,
      idle: this.idle,
    };
  }

  /** One expiry can leave another overdue state (a string's pending ESC becomes a lone ESC timed from its arrival), so a read must never see a deadline that has already passed. */
  private drainOverdue(): void {
    for (
      let deadline = deadlineOf(this.held);
      deadline !== null && deadline <= this.now;
      deadline = deadlineOf(this.held)
    ) {
      this.expireHeld();
    }
  }

  /** The last up to three bytes decide whether the stream ends inside a sequence. */
  private trackUtf8Tail(bytes: Uint8Array): void {
    const window = Buffer.concat([this.utf8Tail, bytes.subarray(-3)]);
    const start = Array.from(window.keys()).find(
      (offset) => inspectUtf8Sequence(window, offset).kind === 'incomplete'
    );
    this.utf8Tail =
      start === undefined ? new Uint8Array(0) : window.subarray(start);
  }

  /** `resumesScalar`: the previous read ended inside a UTF-8 scalar, so its last bytes were not the held prefix. */
  private beginRead(text: string, resumesScalar: boolean): void {
    if (
      this.held.kind === HeldKind.String &&
      this.held.pendingEsc &&
      !text.startsWith('\\')
    ) {
      this.abortPendingEsc(this.held);
    }
    const { held } = this;
    if (held.kind === HeldKind.EscapeRun) {
      const first = text.codePointAt(0);
      if (first !== LEFT_BRACKET && first !== CR && !isEscapeRun(text)) {
        this.flushRun(held);
      }
    } else if (
      held.kind === HeldKind.String &&
      isClipboardPrefix(held) &&
      !resumesScalar
    ) {
      const continues = HELD_OSC_SELECTORS.some((selector) => {
        if (!selector.startsWith(held.body)) return false;
        const rest = selector.slice(held.body.length);
        return text.startsWith(rest) || rest.startsWith(text);
      });
      if (!continues) this.abortString(held);
    }
  }

  private endRead(graceRunEmittedAt: number | null): void {
    const { held } = this;
    if (held.kind === HeldKind.EscapeRun && graceRunEmittedAt !== null) {
      this.held = {
        ...held,
        graceFlushAt: Math.max(
          this.now,
          Math.min(
            this.now + ESCAPE_RUN_GRACE_FLUSH_MS,
            graceRunEmittedAt + ESCAPE_RUN_GRACE_MS - 1
          )
        ),
      };
    } else if (held.kind === HeldKind.String) {
      const endsAtIntroducer =
        held.body === '' && !held.pendingEsc && this.utf8Tail.length === 0;
      if (endsAtIntroducer && held.introducer !== RIGHT_BRACKET) {
        this.characterToken(
          held.escapes,
          held.introducer,
          held.arrivals[0]!.read
        );
      } else if (
        heldPacketLength(held) > TERMINAL_CLIPBOARD_MAX_INCOMPLETE_PACKET_CHARS
      ) {
        this.held = GROUND;
      }
    }
  }

  /** Decodes `text`, which `read` carried. */
  private consumeText(text: string, read: number): void {
    const outer = this.at;
    this.at = read;
    let index = 0;
    while (index < text.length) {
      const resumed = this.consumePayload(text, index);
      if (resumed > index) {
        index = resumed;
        continue;
      }
      const scalar = text.codePointAt(index)!;
      index += scalar > 0xffff ? 2 : 1;
      this.consume(scalar);
    }
    this.at = outer;
  }

  /** Appends the run from `index` that is plain paste or string body and returns where scalar-level decisions resume. */
  private consumePayload(text: string, index: number): number {
    const { held, paste } = this;
    if (held.kind === HeldKind.String && !held.pendingEsc) {
      const end =
        held.introducer === RIGHT_BRACKET
          ? Math.min(
              indexOrEnd(text, ESC_TEXT, index),
              indexOrEnd(text, BEL_TEXT, index)
            )
          : indexOrEnd(text, ESC_TEXT, index);
      if (end > index) {
        this.held = {
          ...this.openedString(held),
          body: held.body + text.slice(index, end),
        };
      }
      return end;
    }
    if (
      held.kind === HeldKind.Ground &&
      paste !== undefined &&
      paste.hold === ''
    ) {
      const end = indexOrEnd(text, ESC_TEXT, index);
      if (end > index) {
        this.paste = { text: paste.text + text.slice(index, end), hold: '' };
      }
      return end;
    }
    return index;
  }

  private consume(scalar: number): void {
    const { held } = this;
    switch (held.kind) {
      case HeldKind.Ground:
        if (this.paste === undefined) this.consumeGround(scalar);
        else this.consumePaste(this.paste, scalar);
        break;
      case HeldKind.Backslash:
        this.held = GROUND;
        if (scalar === CR) {
          this.emitKey(named(NamedKey.Return, SHIFT));
        } else {
          this.emitKey(character('\\'));
          this.consumeGround(scalar);
        }
        break;
      case HeldKind.EscapeRun:
        this.consumeEscapeRun(held, scalar);
        break;
      case HeldKind.Csi:
        this.consumeCsi(held, scalar);
        break;
      case HeldKind.Ss3:
        this.consumeSs3(held, scalar);
        break;
      case HeldKind.String:
        this.consumeString(held, scalar);
        break;
      default:
        assertNever(held);
    }
  }

  private consumeGround(scalar: number): void {
    this.began = this.at;
    if (scalar === ESC) {
      this.held = {
        kind: HeldKind.EscapeRun,
        escapes: [this.at],
        startedAt: this.now,
      };
    } else if (scalar === BACKSLASH) {
      this.held = { kind: HeldKind.Backslash, startedAt: this.now };
    } else {
      this.emitKey(plainKey(scalar));
    }
  }

  private consumeEscapeRun(held: EscapeRunHeld, scalar: number): void {
    const { escapes, startedAt } = held;
    if (scalar === ESC) {
      escapes.push(this.at);
      this.began = this.at;
      this.held = { kind: HeldKind.EscapeRun, escapes, startedAt };
    } else if (scalar === LEFT_BRACKET) {
      this.held = {
        kind: HeldKind.Csi,
        escapes,
        params: '',
        intermediate: false,
        linux: false,
        touchedAt: this.now,
      };
    } else if (scalar === UPPER_O) {
      this.held = { kind: HeldKind.Ss3, escapes };
    } else if (STRING_INTRODUCERS.has(scalar)) {
      const string: StringHeld = {
        kind: HeldKind.String,
        escapes,
        introducer: scalar,
        body: '',
        arrivals: [{ read: this.at, from: 0 }],
        pendingEsc: false,
        touchedAt: this.now,
      };
      // `ESC ]` may be held across reads as a clipboard prefix, so its extra
      // ESCs flush now; another introducer at a read end is a character token
      // and keeps its count.
      this.held = scalar === RIGHT_BRACKET ? this.openedString(string) : string;
    } else {
      this.characterToken(escapes, scalar, this.at);
    }
  }

  private consumeCsi(held: CsiHeld, scalar: number): void {
    if (held.linux) {
      this.closeCsi(held, scalar);
    } else if (scalar === LEFT_BRACKET && held.params === '') {
      this.held = { ...held, linux: true, touchedAt: this.now };
    } else if (scalar === DOLLAR && !held.intermediate) {
      this.completeCsi(held, scalar);
    } else if (isCsiParameter(scalar) || isCsiIntermediate(scalar)) {
      if (held.params.length + 1 < CSI_MAX_LENGTH) {
        this.held = {
          ...held,
          params: held.params + String.fromCharCode(scalar),
          intermediate: held.intermediate || isCsiIntermediate(scalar),
          touchedAt: this.now,
        };
      } else {
        this.closeCsi(held);
        this.consume(scalar);
      }
    } else if (isCsiFinal(scalar)) {
      this.completeCsi(held, scalar);
    } else {
      this.closeCsi(held, scalar);
    }
  }

  /** After `ESC O` and its optional digit, any scalar but ESC is the final; ESC closes the prefix as one opaque key and starts the next sequence. */
  private consumeSs3(held: Ss3Held, scalar: number): void {
    const { escapes, digit } = held;
    if (digit === undefined && isDigit(scalar)) {
      this.held = { kind: HeldKind.Ss3, escapes, digit: scalar };
      return;
    }
    this.held = GROUND;
    if (escapes.length >= 3) this.shedEscapes(escapes);
    if (scalar === ESC) {
      this.emitKey(named(NamedKey.Other));
      this.consume(scalar);
    } else {
      this.emitKey(mapSs3(digit, scalar));
    }
  }

  private consumeString(held: StringHeld, scalar: number): void {
    if (held.pendingEsc) {
      if (scalar === BACKSLASH) {
        this.terminateString(held);
      } else {
        this.abortPendingEsc(held);
        this.consume(scalar);
      }
      return;
    }
    const string = this.openedString(held);
    if (scalar === ESC) {
      this.held = { ...string, pendingEsc: true };
    } else if (scalar === BEL && string.introducer === RIGHT_BRACKET) {
      this.terminateString(string);
    } else {
      this.held = {
        ...string,
        body: string.body + String.fromCodePoint(scalar),
      };
    }
  }

  /** The string once a scalar follows its introducer: the ESCs before the string's own become Escapes. */
  private openedString(held: StringHeld): StringHeld {
    const { escapes, arrivals, body } = held;
    if (escapes.length > 1) this.shedEscapes(escapes);
    const last = arrivals.at(-1);
    if (last !== undefined && last.read !== this.at) {
      arrivals.push({ read: this.at, from: body.length });
    }
    return { ...held, escapes: escapes.slice(-1), touchedAt: this.now };
  }

  private consumePaste(paste: PasteTransaction, scalar: number): void {
    const candidate = paste.hold + String.fromCodePoint(scalar);
    if (candidate === PASTE_START) {
      this.paste = { text: paste.text, hold: '' };
    } else if (candidate === PASTE_END) {
      this.closePaste(paste.text);
    } else if (candidate === CLIPBOARD_INTRODUCER) {
      this.paste = { text: paste.text, hold: '' };
      this.held = {
        kind: HeldKind.String,
        escapes: [],
        introducer: RIGHT_BRACKET,
        body: CLIPBOARD_SELECTOR,
        arrivals: [],
        pendingEsc: false,
        touchedAt: this.now,
      };
    } else if (
      PASTE_SENTINELS.some((sentinel) => sentinel.startsWith(candidate))
    ) {
      this.paste = { text: paste.text, hold: candidate };
    } else if (scalar === ESC) {
      this.paste = { text: paste.text + paste.hold, hold: ESC_TEXT };
    } else {
      this.paste = { text: paste.text + candidate, hold: '' };
    }
  }

  private completeCsi(held: CsiHeld, final: number): void {
    const { escapes, params, intermediate } = held;
    this.held = GROUND;
    if (escapes.length >= 3) this.shedEscapes(escapes);
    if (intermediate) return;
    if (final === TILDE && params === '200') {
      this.paste = { text: '', hold: '' };
      return;
    }
    if (final === TILDE && params === '201') {
      this.emitKey({ kind: KeyEventKind.Paste, text: '' });
      return;
    }
    if (params === '' && (final === UPPER_I || final === UPPER_O)) {
      this.outputs.push({
        kind: TerminalInputOutputKind.Focus,
        focused: final === UPPER_I,
      });
      return;
    }
    if (final === LOWER_N && COLOR_SCHEME_REPORTS.has(params)) {
      this.outputs.push({ kind: TerminalInputOutputKind.ColorScheme });
      return;
    }
    if (params.startsWith('<') && (final === UPPER_M || final === LOWER_M)) {
      const mouse = mapSgrMouse(params, final);
      if (mouse) this.emitKey(mouse);
      return;
    }
    const key = mapCsi(params, final);
    if (key === undefined) return;
    if (escapes.length === 2 && isLegacyAltForm(params, final)) {
      // The ESC before the sequence's own is the key's Alt.
      this.emitKey({ ...key, modifiers: ALT }, escapes[0]);
    } else {
      this.emitKey(key);
    }
  }

  /** A CSI closed without a mappable final (Linux console final, out-of-class scalar, overflow, expiry) is one opaque key; the closing scalar is swallowed as its final, except ESC, which starts the next sequence. */
  private closeCsi({ escapes }: CsiHeld, closer?: number): void {
    this.held = GROUND;
    if (escapes.length >= 3) this.shedEscapes(escapes);
    this.emitKey(named(NamedKey.Other));
    if (closer === ESC) this.consume(closer);
  }

  private terminateString(held: StringHeld): void {
    this.held = GROUND;
    if (isClipboardBody(held)) {
      this.outputs.push({
        kind: TerminalInputOutputKind.Clipboard,
        packet: parseTerminalClipboardBody(
          held.body.slice(CLIPBOARD_SELECTOR.length)
        ),
      });
      return;
    }
    const background =
      held.introducer === RIGHT_BRACKET
        ? appearanceFromOsc11Body(held.body)
        : undefined;
    if (background !== undefined) {
      this.outputs.push({
        kind: TerminalInputOutputKind.BackgroundColor,
        appearance: background,
      });
    }
  }

  /** A string that cannot continue: Alt + introducer and the body decode as fresh input (paste payload inside a paste). */
  private abortString(held: StringHeld): void {
    this.held = GROUND;
    if (this.paste !== undefined) {
      this.paste = {
        text: this.paste.text + ESC_TEXT + String.fromCharCode(held.introducer),
        hold: '',
      };
      // Paste payload begins no key, so any read serves.
      this.consumeText(held.body, this.read);
      return;
    }
    const { arrivals, body } = held;
    this.characterToken(held.escapes, held.introducer, arrivals[0]!.read);
    arrivals.forEach(({ read, from }, index) =>
      this.consumeText(body.slice(from, arrivals[index + 1]?.from), read)
    );
  }

  /** The ESC after a string body was not an ST: the string aborts with it after the body, a lone ESC from the moment it arrived. */
  private abortPendingEsc(held: StringHeld): void {
    this.abortString({ ...held, body: held.body + ESC_TEXT });
    if (this.held.kind === HeldKind.EscapeRun) {
      this.held = { ...this.held, startedAt: held.touchedAt };
    }
  }

  private closePaste(text: string): void {
    this.paste = undefined;
    this.held = GROUND;
    this.emitKey({ kind: KeyEventKind.Paste, text });
  }

  /** The scalar ending an ESC run as a character token; `read` carried it. */
  private characterToken(
    escapes: readonly number[],
    scalar: number,
    read: number
  ): void {
    this.held = GROUND;
    if (escapes.length >= 3) {
      this.emitEscapes(escapes);
      this.consumeText(String.fromCodePoint(scalar), read);
    } else {
      this.emitKey(altKey(scalar));
    }
  }

  private flushRun({ escapes }: EscapeRunHeld): void {
    this.held = GROUND;
    this.emitEscapes(escapes);
  }

  private expireHeld(): void {
    const { held } = this;
    switch (held.kind) {
      case HeldKind.EscapeRun:
        this.flushRun(held);
        break;
      case HeldKind.Csi:
        this.closeCsi(held);
        break;
      case HeldKind.String:
        if (held.pendingEsc) this.abortPendingEsc(held);
        else this.abortString(held);
        break;
      case HeldKind.Backslash:
        this.held = GROUND;
        this.emitKey(character('\\'));
        break;
      case HeldKind.Ground:
      case HeldKind.Ss3:
        break;
      default:
        assertNever(held);
    }
  }

  private emitKey(event: KeyEvent, read = this.began): void {
    this.outputs.push({ kind: TerminalInputOutputKind.Key, event });
    this.readsAgo.push(this.read - read);
    if (!isBareEscape(event)) this.escapeRunEmittedAt = null;
  }

  /** One Escape for each ESC, given the read that carried it. */
  private emitEscapes(escapes: readonly number[]): void {
    for (const read of escapes) this.emitKey(ESCAPE, read);
    this.escapeRunEmittedAt = this.now;
  }

  /** The ESCs before a sequence's own become Escapes. */
  private shedEscapes(escapes: readonly number[]): void {
    this.emitEscapes(escapes.slice(0, -1));
  }
}

export function createTerminalInputDecoder(): TerminalInputDecoder {
  return new Tokenizer();
}

/**
 * The one way a decoder is run: each read is fed at the monotonic clock, the
 * step reaches `apply`, and one unref'd timer waits for the step's deadline.
 * A read that arrives while `apply` runs (a subscriber writing to stdin
 * synchronously) waits until it returns, so steps apply in decode order and
 * an older step never overwrites state a newer one set.
 */
export function createTerminalInputDriver(
  decoder: TerminalInputDecoder,
  apply: (step: TerminalInputStep, read: Uint8Array) => void
): TerminalInputDriver {
  let timer: NodeJS.Timeout | undefined;
  let applying = false;
  const reads: Uint8Array[] = [];
  const disarm = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  const feedStep =
    (read: Uint8Array) =>
    (now: number): TerminalInputStep =>
      decoder.feed(read, now);
  const expireStep = (now: number): TerminalInputStep => decoder.expire(now);
  const run = (
    produce: (now: number) => TerminalInputStep,
    read: Uint8Array
  ): void => {
    disarm();
    const step = produce(performance.now());
    if (step.deadlineAt !== null) {
      timer = setTimeout(
        () => run(expireStep, NO_READ),
        Math.max(0, step.deadlineAt - performance.now())
      );
      timer.unref?.();
    }
    applying = true;
    try {
      apply(step, read);
    } finally {
      applying = false;
    }
    const next = reads.shift();
    if (next) run(feedStep(next), next);
  };
  return {
    feed: (read) => {
      if (applying) reads.push(read);
      else run(feedStep(read), read);
    },
    resume: () => run(expireStep, NO_READ),
    pause: disarm,
  };
}
