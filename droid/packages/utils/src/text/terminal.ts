import type { SanitizeTerminalTextOptions } from './types';

const ESC = '\u001b';
const BEL = '\u0007';
const ST = '\u009c';
const TAB_REPLACEMENT = '    ';

function isParamByte(code: number): boolean {
  return code >= 0x30 && code <= 0x3f;
}

function isIntermediateByte(code: number): boolean {
  return code >= 0x20 && code <= 0x2f;
}

function isFinalByte(code: number): boolean {
  return code >= 0x40 && code <= 0x7e;
}

function isControlByte(code: number): boolean {
  return code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
}

interface EscapeScan {
  /** Index just past the sequence, or past the bytes skipped when malformed. */
  end: number;
  /** False when the input ended before the sequence did. */
  terminated: boolean;
  /** Parameters of an SGR sequence, which a caller may keep. */
  sgrParams?: string;
}

/** CSI from its parameter bytes; a malformed one skips only its introducer. */
function scanCsi(input: string, start: number): EscapeScan {
  let index = start;
  while (index < input.length && isParamByte(input.charCodeAt(index))) {
    index++;
  }
  while (index < input.length && isIntermediateByte(input.charCodeAt(index))) {
    index++;
  }
  if (index >= input.length) return { end: start, terminated: false };
  if (!isFinalByte(input.charCodeAt(index))) {
    return { end: start, terminated: true };
  }
  return {
    end: index + 1,
    terminated: true,
    ...(input[index] === 'm' ? { sgrParams: input.slice(start, index) } : {}),
  };
}

/** nF escape (e.g. ESC ( B charset selection): intermediates, then a final byte. */
function scanNfEscape(input: string, start: number): EscapeScan {
  let index = start;
  while (index < input.length && isIntermediateByte(input.charCodeAt(index))) {
    index++;
  }
  const code = input.charCodeAt(index);
  if (code >= 0x30 && code <= 0x7e) return { end: index + 1, terminated: true };
  return { end: index, terminated: index < input.length };
}

/** OSC, DCS, SOS, PM, or APC payload up to its BEL, ST, or ESC \ terminator. */
function scanControlString(input: string, start: number): EscapeScan {
  let index = start;
  while (index < input.length) {
    const char = input[index];
    if (char === BEL || char === ST) {
      return { end: index + 1, terminated: true };
    }
    if (char === ESC && input[index + 1] === '\\') {
      return { end: index + 2, terminated: true };
    }
    index++;
  }
  return { end: input.length, terminated: false };
}

/** The escape sequence introduced at `index`, or undefined for other bytes. */
function scanEscape(text: string, index: number): EscapeScan | undefined {
  const code = text.charCodeAt(index);
  if (code === 0x1b) {
    const next = text[index + 1];
    if (next === undefined) return { end: text.length, terminated: false };
    if (next === '[') return scanCsi(text, index + 2);
    if (
      next === ']' ||
      next === 'P' ||
      next === 'X' ||
      next === '^' ||
      next === '_'
    ) {
      return scanControlString(text, index + 2);
    }
    if (isIntermediateByte(next.charCodeAt(0))) {
      return scanNfEscape(text, index + 1);
    }
    // The sequence takes the whole character after ESC, astral ones included.
    const width = (text.codePointAt(index + 1) ?? 0) > 0xffff ? 2 : 1;
    return { end: index + 1 + width, terminated: true };
  }
  if (code === 0x9b) return scanCsi(text, index + 1);
  if (
    code === 0x9d ||
    code === 0x90 ||
    code === 0x98 ||
    code === 0x9e ||
    code === 0x9f
  ) {
    return scanControlString(text, index + 1);
  }
  return undefined;
}

interface LineEditor {
  write: (text: string) => void;
  /** A kept SGR sequence: zero width, styling the cells written after it. */
  style: (sgr: string) => void;
  carriageReturn: () => void;
  backspace: () => void;
  finish: () => string;
}

/**
 * The current line as a terminal holds it, one cell per code point: a
 * carriage return moves the cursor to column 0 and later text overwrites
 * from there, and a backspace deletes the cell before the cursor. Kept SGR
 * sequences ride on the next cell written and survive when that cell is
 * overwritten or deleted, so styling state carries forward.
 */
function createLineEditor(): LineEditor {
  let finished = '';
  let cells: Array<{ style: string; glyph: string }> = [];
  let column = 0;
  let pendingStyle = '';
  const flushLine = () => {
    let line = '';
    for (const cell of cells) line += cell.style + cell.glyph;
    line += pendingStyle;
    cells = [];
    column = 0;
    pendingStyle = '';
    return line;
  };
  const put = (glyph: string) => {
    const overwritten = cells[column];
    if (overwritten) {
      overwritten.style += pendingStyle;
      overwritten.glyph = glyph;
    } else {
      cells.push({ style: pendingStyle, glyph });
    }
    pendingStyle = '';
    column++;
  };
  return {
    write(text) {
      for (const glyph of text) {
        if (glyph === '\n') finished += `${flushLine()}\n`;
        else put(glyph);
      }
    },
    style(sgr) {
      pendingStyle += sgr;
    },
    carriageReturn() {
      column = 0;
    },
    backspace() {
      if (column === 0) return;
      column--;
      const [deleted] = cells.splice(column, 1);
      pendingStyle = (deleted?.style ?? '') + pendingStyle;
    },
    finish() {
      return finished + flushLine();
    },
  };
}

/** Options only `stripEscapeSequences` sets on top of the public ones. */
interface TerminalScanOptions extends SanitizeTerminalTextOptions {
  /** Keeps every control character outside an escape sequence verbatim. */
  preserveControlCharacters?: boolean;
  /**
   * Drops only the introducer of a sequence the text ends before finishing
   * and keeps what follows, instead of consuming the rest of the text.
   */
  keepUnterminated?: boolean;
}

/** ESC plus the byte after it, or a lone ESC or 8-bit introducer. */
function introducerLength(text: string, index: number): number {
  return text.charCodeAt(index) === 0x1b && index + 1 < text.length ? 2 : 1;
}

function scanTerminalText(text: string, options: TerminalScanOptions): string {
  if (!text) {
    return text;
  }
  const stripSgr = options.stripSgr === true;
  const preserveTabs = options.preserveTabs === true;
  const preserveControlCharacters = options.preserveControlCharacters === true;
  // Text without line controls renders the same with or without an editor.
  const editor =
    options.applyLineControls && /[\r\b]/.test(text)
      ? createLineEditor()
      : undefined;
  let sanitized = '';
  const emit = (chunk: string) => {
    if (editor) editor.write(chunk);
    else sanitized += chunk;
  };
  const emitSgr = (raw: string, params: string) => {
    if (stripSgr) return;
    const sgr = options.normalizeSgr ? `${ESC}[${params}m` : raw;
    if (editor) editor.style(sgr);
    else sanitized += sgr;
  };
  // Plain text is copied a run at a time: per-character concatenation over a
  // multi-megabyte record creates costly intermediate strings.
  let runStart = 0;
  let index = 0;

  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === 0x0a || !isControlByte(code)) {
      index++;
      continue;
    }
    emit(text.slice(runStart, index));

    const escape = scanEscape(text, index);
    if (escape && !escape.terminated && options.keepUnterminated) {
      index += introducerLength(text, index);
    } else if (escape) {
      if (escape.sgrParams !== undefined) {
        emitSgr(text.slice(index, escape.end), escape.sgrParams);
      }
      index = escape.end;
    } else {
      const char = text.charAt(index);
      if (char === '\r' && editor) {
        editor.carriageReturn();
      } else if (char === '\b' && editor) {
        editor.backspace();
      } else if (preserveControlCharacters) {
        emit(char);
      } else if (char === '\t') {
        emit(preserveTabs ? '\t' : TAB_REPLACEMENT);
      }
      index++;
    }
    runStart = index;
  }

  emit(text.slice(runStart));
  return editor ? editor.finish() : sanitized;
}

/**
 * Removes terminal control sequences while preserving newlines and expanding
 * tabs. SGR color and styling sequences are preserved unless explicitly
 * stripped for security-sensitive surfaces.
 */
export function sanitizeTerminalText(
  text: string,
  options: SanitizeTerminalTextOptions = {}
): string {
  return scanTerminalText(text, options);
}

/**
 * Removes escape sequences and nothing else: tabs, newlines, and other
 * control characters stay for the caller to handle. For text a person typed
 * or pasted, pass `unterminated: 'keep'`: a sequence the text ends inside of
 * then loses only its introducer, so a stray `ESC ]` cannot swallow the rest
 * of a command. Terminal output keeps the default, which consumes it.
 */
export function stripEscapeSequences(
  text: string,
  {
    keepSgr = false,
    unterminated = 'consume',
  }: { keepSgr?: boolean; unterminated?: 'consume' | 'keep' } = {}
): string {
  return scanTerminalText(text, {
    stripSgr: !keepSgr,
    preserveControlCharacters: true,
    keepUnterminated: unterminated === 'keep',
  });
}

/**
 * Whether text holds anything besides printable characters, tabs, and
 * newlines, and so needs terminal-aware rendering or conversion.
 */
export function hasTerminalControls(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code !== 0x09 && code !== 0x0a && isControlByte(code)) return true;
  }
  return false;
}

/**
 * Terminal output ready for an SGR-only renderer such as `ansi-to-react`:
 * carriage returns and backspaces already applied, every escape sequence
 * other than SGR removed, and tabs kept. Its text content is exactly what
 * `toPlainTerminalText` returns for the same input.
 */
export function toRenderableTerminalText(text: string): string {
  return sanitizeTerminalText(text, {
    preserveTabs: true,
    applyLineControls: true,
    normalizeSgr: true,
  });
}

/**
 * Plain text matching what terminal output renders as, for copying: escape
 * sequences removed, carriage returns and backspaces applied in the same
 * scan, so a control string next to a `\r` is still consumed whole. Tabs are
 * kept and CRLF line endings become LF.
 */
export function toPlainTerminalText(text: string): string {
  return sanitizeTerminalText(text, {
    stripSgr: true,
    preserveTabs: true,
    applyLineControls: true,
  });
}
