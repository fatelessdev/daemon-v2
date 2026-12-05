import { fromHtml } from 'hast-util-from-html';
import katex from 'katex';

import { MetaError } from '@factory/logging/errors';
import { KATEX_SAFETY_OPTIONS } from '@factory/utils/text';

import { displayWidth as getDisplayWidth } from '@/utils/displayWidth';
import {
  createStaticRenderFingerprint,
  getOrComputeStaticRenderCache,
} from '@/utils/staticRenderCache';
import { MAX_STATIC_RENDER_ENTRY_CHARACTERS } from '@/utils/staticRenderCache/constants';

import type { LiteElement } from '@mathjax/src/js/adaptors/lite/Element.js';
import type { Element, ElementContent, Root } from 'hast';

const SUBSCRIPT_CHARS: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '−': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
  a: 'ₐ',
  e: 'ₑ',
  h: 'ₕ',
  i: 'ᵢ',
  j: 'ⱼ',
  k: 'ₖ',
  l: 'ₗ',
  m: 'ₘ',
  n: 'ₙ',
  o: 'ₒ',
  p: 'ₚ',
  r: 'ᵣ',
  s: 'ₛ',
  t: 'ₜ',
  u: 'ᵤ',
  v: 'ᵥ',
  x: 'ₓ',
};

const SUPERSCRIPT_CHARS: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '−': '⁻',
  '=': '⁼',
  '(': '⁽',
  ')': '⁾',
  i: 'ⁱ',
  n: 'ⁿ',
};

/** KaTeX accent glyphs mapped to the combining mark placed after the base. */
const COMBINING_ACCENTS: Record<string, string> = {
  '^': '\u0302',
  ˆ: '\u0302',
  '~': '\u0303',
  '˜': '\u0303',
  '¯': '\u0304',
  ˉ: '\u0304',
  '‾': '\u0305',
  '˘': '\u0306',
  '˙': '\u0307',
  '¨': '\u0308',
  '˚': '\u030a',
  ˇ: '\u030c',
  '´': '\u0301',
  '`': '\u0300',
  '→': '\u20d7',
  '⃗': '\u20d7',
};
/** KaTeX under-accent glyphs with a combining mark placed below the base. */
const COMBINING_UNDER_ACCENTS: Record<string, string> = {
  '‾': '\u0332',
  '~': '\u0330',
};

/**
 * First code point of each run (A–Z, a–z, 0–9, Α–Ω, α–ω) in the Unicode
 * Mathematical Alphanumeric Symbols block for the alphabets KaTeX emits as
 * `mathvariant`. Runs the block lacks (script digits, double-struck Greek)
 * are absent, so formulas using them fall back to their source.
 */
const MATH_ALPHABETS: Record<
  string,
  Partial<
    Record<'upper' | 'lower' | 'digit' | 'greekUpper' | 'greekLower', number>
  >
> = {
  bold: {
    upper: 0x1d400,
    lower: 0x1d41a,
    digit: 0x1d7ce,
    greekUpper: 0x1d6a8,
    greekLower: 0x1d6c2,
  },
  'bold-italic': {
    upper: 0x1d468,
    lower: 0x1d482,
    digit: 0x1d7ce,
    greekUpper: 0x1d71c,
    greekLower: 0x1d736,
  },
  script: { upper: 0x1d49c, lower: 0x1d4b6 },
  fraktur: { upper: 0x1d504, lower: 0x1d51e },
  'double-struck': { upper: 0x1d538, lower: 0x1d552, digit: 0x1d7d8 },
  'sans-serif': { upper: 0x1d5a0, lower: 0x1d5ba, digit: 0x1d7e2 },
  monospace: { upper: 0x1d670, lower: 0x1d68a, digit: 0x1d7f6 },
};
const ALPHABET_RUNS: ReadonlyArray<
  [first: number, last: number, run: keyof (typeof MATH_ALPHABETS)[string]]
> = [
  [0x41, 0x5a, 'upper'],
  [0x61, 0x7a, 'lower'],
  [0x30, 0x39, 'digit'],
  [0x391, 0x3a9, 'greekUpper'],
  [0x3b1, 0x3c9, 'greekLower'],
];
/** Letters the block leaves reserved because Letterlike Symbols predate it. */
const MATH_ALPHABET_HOLES: Record<string, Record<string, string>> = {
  script: {
    B: 'ℬ',
    E: 'ℰ',
    F: 'ℱ',
    H: 'ℋ',
    I: 'ℐ',
    L: 'ℒ',
    M: 'ℳ',
    R: 'ℛ',
    e: 'ℯ',
    g: 'ℊ',
    o: 'ℴ',
  },
  fraktur: { C: 'ℭ', H: 'ℌ', I: 'ℑ', R: 'ℜ', Z: 'ℨ' },
  'double-struck': {
    C: 'ℂ',
    H: 'ℍ',
    N: 'ℕ',
    P: 'ℙ',
    Q: 'ℚ',
    R: 'ℝ',
    Z: 'ℤ',
  },
};

const INFIX_OPERATORS = new Set(
  '=+−±∓×⋅∗∘÷<>≤≥≠≈≡∼≃≅≪≫∝←→↔⇐⇒⇔↦∈∉∋⊂⊃⊆⊇∪∩∖∧∨⊕⊗⊙∣∥⊥≺≻⊢⊨:'
);
const BIG_OPERATORS = new Set('∑∏∐∫∬∭∮⋃⋂⋁⋀⨁⨂⨀');
const OPENING_FENCES = new Set('([{⟨⌊⌈');
const CLOSING_FENCES = new Set(')]}⟩⌋⌉');
const BAR_FENCES = new Set('|‖∣∥');
const PUNCTUATION = new Set(',;');
/** Function application and other invisible layout operators. */
const INVISIBLE_OPERATORS = /[\u2061-\u2064\u200b]/g;
const ROOT_SYMBOLS: Record<string, string> = { '3': '∛', '4': '∜' };

const TALL_FENCES: Record<string, [string, string, string]> = {
  '(': ['⎛', '⎜', '⎝'],
  ')': ['⎞', '⎟', '⎠'],
  '[': ['⎡', '⎢', '⎣'],
  ']': ['⎤', '⎥', '⎦'],
  '{': ['⎧', '⎪', '⎩'],
  '}': ['⎫', '⎪', '⎭'],
};
const BRACE_MIDDLE: Record<string, string> = { '{': '⎨', '}': '⎬' };

/**
 * How a rendered fragment interacts with its neighbours: atoms and words are
 * identifiers or text, scripted fragments carry sub/superscripts, compounds
 * are fractions, roots, and tables that need breathing room.
 */
type PieceKind =
  | 'atom'
  | 'word'
  | 'infix'
  | 'prefix'
  | 'open'
  | 'close'
  | 'punct'
  | 'space'
  | 'scripted'
  | 'compound';

interface Piece {
  kind: PieceKind;
  text: string;
}

const EMPTY: Piece = { kind: 'space', text: '' };

const KATEX_MATHML_OPTIONS = {
  ...KATEX_SAFETY_OPTIONS,
  output: 'mathml',
  throwOnError: true,
} as const;

/**
 * CSS px per em of typeset math. The vector grid draws 16px text at the
 * terminal's text size; TeX's x-height (0.442 em) is shorter than a terminal
 * font's (about 0.53 em), so a 20px em gives formulas the terminal's
 * lowercase height, the ex matching MathJax does against a page's text.
 */
const MATH_EM_PX = 20;
/** MathJax lays out SVG in thousandths of an em. */
const MATHJAX_UNITS_PER_EM = 1000;
/**
 * Negative kerns up to TeX's named ones (`\!`, `\negthickspace`) stay
 * within a glyph's side bearing; wider ones paint past the SVG's edge.
 */
const MAX_NEGATIVE_KERN_EM = 0.5;

class UnsupportedMathError extends MetaError {
  constructor(reason: string) {
    super('Unsupported MathML', { reason });
    Object.setPrototypeOf(this, UnsupportedMathError.prototype);
  }
}

/** Aborts formatting: the whole formula has no faithful text form. */
function unsupported(reason: string): UnsupportedMathError {
  return new UnsupportedMathError(reason);
}

function elementChildren(node: Element, tagName?: string): Element[] {
  return node.children.filter(
    (child): child is Element =>
      child.type === 'element' &&
      (tagName === undefined || child.tagName === tagName)
  );
}

function textOf(node: ElementContent): string {
  if (node.type === 'text') return node.value;
  if (node.type === 'element') return node.children.map(textOf).join('');
  return '';
}

function attribute(node: Element, name: string): string | undefined {
  const value = node.properties[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Identifier or number text in the alphabet its `mathvariant` names, so
 * `\mathbb{R}` and `\mathbf{v}` keep the meaning the font carried.
 */
function alphabetText(node: Element): string {
  const text = textOf(node);
  const variant = attribute(node, 'mathvariant');
  if (variant === undefined || variant === 'normal') return text;
  const alphabet = MATH_ALPHABETS[variant];
  if (!alphabet) throw unsupported(`mathvariant ${variant}`);
  return Array.from(text, (char) => {
    const hole = MATH_ALPHABET_HOLES[variant]?.[char];
    if (hole) return hole;
    const code = char.codePointAt(0)!;
    const run = ALPHABET_RUNS.find(
      ([first, last]) => code >= first && code <= last
    );
    const base = run && alphabet[run[2]];
    if (!run || base === undefined) throw unsupported(`${variant} ${char}`);
    return String.fromCodePoint(base + code - run[0]);
  }).join('');
}

/**
 * Maps a script to Unicode sub/superscript glyphs; scripts with characters
 * that have no glyph stay in TeX-style notation, grouped when compound so
 * `^(Attn)` keeps its extent unambiguous.
 */
function scriptText(
  value: string,
  marker: '_' | '^',
  chars: Record<string, string>
): string {
  if (!value) return '';
  const characters = Array.from(value);
  const mapped = characters.map((char) => chars[char]);
  if (mapped.every((char) => char !== undefined)) return mapped.join('');
  return `${marker}${characters.length > 1 ? `(${value})` : value}`;
}

function isParenthesized(text: string): boolean {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  const characters = Array.from(text);
  for (let index = 0; index < characters.length; index++) {
    if (characters[index] === '(') depth++;
    if (characters[index] === ')') depth--;
    if (depth === 0 && index < characters.length - 1) return false;
  }
  return depth === 0;
}

/**
 * Text of a piece used as an operand. Only a compound has inner structure to
 * group; every other kind is one token, including the closing fence TeX
 * attaches a script to in `(x+1)^n`.
 */
function operand(piece: Piece): string {
  return piece.kind === 'compound' && !isParenthesized(piece.text)
    ? `(${piece.text})`
    : piece.text;
}

function separator(previous: Piece, next: Piece): string {
  if (previous.kind === 'space' || next.kind === 'space') return ' ';
  if (previous.kind === 'open' || next.kind === 'close') return '';
  if (previous.kind === 'prefix' || next.kind === 'punct') return '';
  if (previous.kind === 'punct') return ' ';
  if (previous.kind === 'infix' || next.kind === 'infix') return ' ';
  if (next.kind === 'open') return '';
  if (previous.kind === 'word' || next.kind === 'word') return ' ';
  if (previous.kind === 'compound' || next.kind === 'compound') return ' ';
  if (previous.kind === 'scripted') return ' ';
  return '';
}

/** Appends text, aligning continuation rows of a multi-row right side. */
function append(left: string, gap: string, right: string): string {
  const leftLines = left.split('\n');
  const rightLines = right.split('\n');
  const lastLeft = leftLines[leftLines.length - 1]!;
  const spacing =
    gap && !lastLeft.endsWith(' ') && !rightLines[0]!.startsWith(' ')
      ? gap
      : '';
  const prefix = `${lastLeft}${spacing}`;
  const indent = ' '.repeat(getDisplayWidth(prefix));
  return [
    ...leftLines.slice(0, -1),
    `${prefix}${rightLines[0]}`,
    ...rightLines.slice(1).map((line) => `${indent}${line}`),
  ].join('\n');
}

function joinPieces(pieces: Piece[]): Piece {
  const present = pieces.filter(
    (piece) => piece.text || piece.kind === 'space'
  );
  const nonSpace = present.filter((piece) => piece.kind !== 'space');
  if (nonSpace.length === 0) return EMPTY;
  if (nonSpace.length === 1) return nonSpace[0]!;

  let text = '';
  let previous: Piece | undefined;
  for (const piece of present) {
    if (piece.kind === 'space') {
      if (previous) previous = piece;
      continue;
    }
    // A binary operator with nothing to its left is a sign, not an infix.
    const current: Piece =
      piece.kind === 'infix' &&
      (previous === undefined ||
        previous.kind === 'open' ||
        previous.kind === 'infix' ||
        previous.kind === 'prefix' ||
        previous.kind === 'punct')
        ? { kind: 'prefix', text: piece.text }
        : piece;
    text = previous
      ? append(text, separator(previous, current), current.text)
      : current.text;
    previous = current;
  }
  return { kind: 'compound', text };
}

function classifyOperator(text: string): PieceKind {
  if (OPENING_FENCES.has(text)) return 'open';
  if (CLOSING_FENCES.has(text)) return 'close';
  if (PUNCTUATION.has(text)) return 'punct';
  if (INFIX_OPERATORS.has(text)) return 'infix';
  if (BIG_OPERATORS.has(text) || Array.from(text).length > 1) return 'word';
  return 'atom';
}

function accented(base: string, mark: string): string {
  return Array.from(base)
    .map((char) => (/\s/.test(char) ? char : `${char}${mark}`))
    .join('');
}

function fenceGlyph(fence: string, rowCount: number, rowIndex: number): string {
  const tall = TALL_FENCES[fence];
  if (!tall || rowCount === 1) return fence;
  if (rowIndex === 0) return tall[0];
  if (rowIndex === rowCount - 1) return tall[2];
  const middle = BRACE_MIDDLE[fence];
  return middle && rowIndex === Math.floor((rowCount - 1) / 2)
    ? middle
    : tall[1];
}

function isFence(node: Element | undefined, fences: Set<string>): boolean {
  return (
    node?.tagName === 'mo' &&
    (fences.has(textOf(node)) || BAR_FENCES.has(textOf(node)))
  );
}

/** Lays out rendered cells as aligned columns between multi-row fences. */
function layoutTable(
  rows: string[][],
  alignments: string[],
  open: string,
  close: string
): Piece {
  if (rows.length === 0) return EMPTY;

  const columnCount = Math.max(...rows.map((row) => row.length));
  const widths = Array.from({ length: columnCount }, (_, column) =>
    Math.max(...rows.map((row) => getDisplayWidth(row[column] ?? '')))
  );
  const lines = rows.map((row, rowIndex) => {
    const cells = widths.map((width, column) => {
      const text = row[column] ?? '';
      const padding = width - getDisplayWidth(text);
      const alignment = alignments[column] ?? alignments[0] ?? 'center';
      if (alignment === 'left') return `${text}${' '.repeat(padding)}`;
      if (alignment === 'right') return `${' '.repeat(padding)}${text}`;
      const leading = Math.floor(padding / 2);
      return `${' '.repeat(leading)}${text}${' '.repeat(padding - leading)}`;
    });
    const body = cells.join('  ');
    const openGlyph = fenceGlyph(open, rows.length, rowIndex);
    const closeGlyph = fenceGlyph(close, rows.length, rowIndex);
    return `${openGlyph}${close ? body : body.trimEnd()}${closeGlyph}`;
  });
  return { kind: 'compound', text: lines.join('\n') };
}

/** Renders siblings, attaching fences around tables and binomials. */
function renderChildren(
  children: Element[],
  compact: boolean,
  displayMode = false
): Piece {
  const pieces: Piece[] = [];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    const before = children[index - 1];
    const after = children[index + 1];
    const previous = pieces[pieces.length - 1];
    if (
      child.tagName === 'mfrac' &&
      attribute(child, 'linethickness') === '0px' &&
      previous &&
      isFence(before, OPENING_FENCES) &&
      textOf(before!) === '(' &&
      isFence(after, CLOSING_FENCES) &&
      textOf(after!) === ')'
    ) {
      const [top, bottom] = elementChildren(child);
      if (!top || !bottom) throw unsupported('empty binomial');
      pieces.pop();
      pieces.push({
        kind: 'compound',
        text: `C(${renderChildren([top], true, displayMode).text}, ${renderChildren([bottom], true, displayMode).text})`,
      });
      index++;
      continue;
    }
    if (child.tagName !== 'mtable') {
      // eslint-disable-next-line no-use-before-define -- grouping elements recurse into the element formatter that groups them
      pieces.push(renderElement(child, compact, displayMode));
      continue;
    }
    const open =
      previous && isFence(before, OPENING_FENCES) ? textOf(before!) : '';
    const close = isFence(after, CLOSING_FENCES) ? textOf(after!) : '';
    if (open) pieces.pop();
    if (close) index++;
    const rows = elementChildren(child, 'mtr').map((row) =>
      elementChildren(row, 'mtd').map(
        (cell) =>
          renderChildren(elementChildren(cell), compact, displayMode).text
      )
    );
    const alignments = (attribute(child, 'columnalign') ?? '').split(/\s+/);
    pieces.push(layoutTable(rows, alignments, open, close));
  }
  return joinPieces(pieces);
}

function scripted(base: Piece, sub?: Piece, sup?: Piece): Piece {
  const subText = sub ? scriptText(sub.text, '_', SUBSCRIPT_CHARS) : '';
  const supText = sup ? scriptText(sup.text, '^', SUPERSCRIPT_CHARS) : '';
  return { kind: 'scripted', text: `${operand(base)}${subText}${supText}` };
}

function boxed(content: string): string {
  const lines = content.split('\n');
  const width = Math.max(...lines.map(getDisplayWidth));
  const border = '─'.repeat(width + 2);
  return [
    `┌${border}┐`,
    ...lines.map(
      (line) => `│ ${line}${' '.repeat(width - getDisplayWidth(line))} │`
    ),
    `└${border}┘`,
  ].join('\n');
}

/**
 * Formats one MathML element. `compact` drops operator spacing inside
 * scripts so `n→∞` stays a single token.
 */
function renderElement(
  node: Element,
  compact: boolean,
  displayMode = false
): Piece {
  const children = elementChildren(node);
  const script = (child: Element | undefined) =>
    child && renderElement(child, true);
  switch (node.tagName) {
    case 'mi': {
      const text = alphabetText(node);
      return { kind: Array.from(text).length > 1 ? 'word' : 'atom', text };
    }
    case 'mn':
      return { kind: 'atom', text: alphabetText(node) };
    case 'mo': {
      if (children.length > 0)
        return renderChildren(children, compact, displayMode);
      const text = textOf(node).replace(INVISIBLE_OPERATORS, '');
      if (!text) return EMPTY;
      const isBarFence =
        BAR_FENCES.has(text) && attribute(node, 'fence') === 'true';
      const kind = isBarFence ? 'atom' : classifyOperator(text);
      return { kind: compact && kind === 'infix' ? 'atom' : kind, text };
    }
    case 'mtext': {
      const text = textOf(node).replace(/\s/g, ' ');
      return text.trim() ? { kind: 'word', text } : { kind: 'space', text: '' };
    }
    case 'mspace':
      return (attribute(node, 'width') ?? '').startsWith('-')
        ? EMPTY
        : { kind: 'space', text: '' };
    // A phantom is a blank box as wide as its content: an atom whose text is
    // that many spaces, so neighbours sit exactly where the content would.
    case 'mphantom':
      return {
        kind: 'atom',
        text: ' '.repeat(
          getDisplayWidth(renderChildren(children, compact).text)
        ),
      };
    case 'msub':
      return scripted(
        renderElement(children[0]!, compact, displayMode),
        script(children[1])
      );
    case 'msup':
      return scripted(
        renderElement(children[0]!, compact, displayMode),
        undefined,
        script(children[1])
      );
    case 'msubsup':
      return scripted(
        renderElement(children[0]!, compact, displayMode),
        script(children[1]),
        script(children[2])
      );
    case 'munder':
    case 'mover':
    case 'munderover': {
      const [base, first, second] = children;
      if (!base) return EMPTY;
      const basePiece = renderElement(base, compact, displayMode);
      const accents =
        node.tagName === 'mover' && attribute(node, 'accent') === 'true'
          ? COMBINING_ACCENTS
          : node.tagName === 'munder' &&
              attribute(node, 'accentunder') === 'true'
            ? COMBINING_UNDER_ACCENTS
            : undefined;
      if (accents) {
        const glyph = first ? textOf(first) : '';
        const mark = accents[glyph];
        if (!mark) throw unsupported(`accent ${glyph}`);
        return { kind: 'atom', text: accented(basePiece.text, mark) };
      }
      // The brace glyph carries the grouping direction; the outer script
      // walker attaches the annotation to that same group.
      for (const decoration of [first, second]) {
        if (
          decoration?.tagName === 'mo' &&
          attribute(decoration, 'stretchy') === 'true'
        ) {
          const glyph = textOf(decoration);
          if (
            (node.tagName === 'munder' && glyph === '⏟') ||
            (node.tagName === 'mover' && glyph === '⏞')
          ) {
            return { kind: 'atom', text: `${glyph}(${basePiece.text})` };
          }
          throw unsupported(`decoration ${glyph}`);
        }
      }
      if (node.tagName === 'munder') return scripted(basePiece, script(first));
      if (node.tagName === 'mover') {
        return scripted(basePiece, undefined, script(first));
      }
      return scripted(basePiece, script(first), script(second));
    }
    case 'mfrac': {
      const [numerator, denominator] = children;
      if (!numerator || !denominator) return EMPTY;
      // A zero-thickness rule is a binomial or generalized fraction, which
      // `a/b` would misstate as a quotient.
      if (attribute(node, 'linethickness') === '0px') {
        throw unsupported('ruleless fraction');
      }
      return {
        kind: 'compound',
        text: `${operand(renderElement(numerator, compact, displayMode))}/${operand(
          renderElement(denominator, compact, displayMode)
        )}`,
      };
    }
    case 'msqrt':
      return {
        kind: 'compound',
        text: `√${operand(renderChildren(children, compact, displayMode))}`,
      };
    case 'mroot': {
      const [radicand, index] = children;
      if (!radicand) return EMPTY;
      const degree = index ? renderElement(index, true).text : '';
      const symbol =
        ROOT_SYMBOLS[degree] ??
        `${scriptText(degree, '^', SUPERSCRIPT_CHARS)}√`;
      return {
        kind: 'compound',
        text: `${symbol}${operand(renderElement(radicand, compact, displayMode))}`,
      };
    }
    case 'mtable':
      return renderChildren([node], compact, displayMode);
    case 'menclose': {
      if (attribute(node, 'notation') !== 'box') {
        throw unsupported(`menclose ${attribute(node, 'notation')}`);
      }
      const content = renderChildren(children, compact).text;
      return {
        kind: 'compound',
        text: displayMode ? boxed(content) : `⟦${content}⟧`,
      };
    }
    case 'annotation':
      return EMPTY;
    case 'mrow':
    case 'mstyle':
    case 'mpadded':
    case 'semantics':
      return renderChildren(children, compact, displayMode);
    default:
      // Other enclosures, mmultiscripts, and anything newer carry
      // meaning the terminal cannot show; flattening them would misstate it.
      throw unsupported(node.tagName);
  }
}

function findMath(node: Root | Element): Element | undefined {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if (child.tagName === 'math') return child;
    const nested = findMath(child);
    if (nested) return nested;
  }
  return undefined;
}

function katexMathml(tex: string, displayMode: boolean): string {
  return katex.renderToString(tex, { ...KATEX_MATHML_OPTIONS, displayMode });
}

/**
 * Formats TeX as terminal text by walking KaTeX's MathML output. Fractions,
 * roots, scripts, accents, and matrix rows keep their structure. Formulas
 * KaTeX rejects or that exceed its expansion and nesting bounds come back as
 * their source; notation without a faithful terminal form comes back
 * `undefined`.
 */
export function renderTexToPlainText(
  tex: string,
  displayMode = false
): string | undefined {
  try {
    const html = katexMathml(tex, displayMode);
    const math = findMath(fromHtml(html, { fragment: true }));
    if (!math) return tex;
    const rendered = renderChildren(elementChildren(math), false, displayMode)
      .text.replace(/[^\S\n]/g, ' ')
      .replaceAll('\u2223', '|')
      .split('\n')
      .map((line) => line.trimEnd())
      .join('\n')
      .trim();
    return rendered || tex;
  } catch (error) {
    return error instanceof UnsupportedMathError ? undefined : tex;
  }
}

/**
 * Runs `load` with `window` hidden. MathJax decides once, as it loads,
 * whether it runs in a browser, and Ink's development build aliases
 * `window` to globalThis for React DevTools; read as a browser, Bun's
 * navigator, which has no appVersion, throws.
 */
function withoutWindow<T>(load: () => T): T {
  const window = Object.getOwnPropertyDescriptor(globalThis, 'window');
  if (!window?.configurable) return load();
  Reflect.deleteProperty(globalThis, 'window');
  try {
    return load();
  } finally {
    Object.defineProperty(globalThis, 'window', window);
  }
}

/**
 * Typesets MathML as SVG whose glyphs are all paths, sized in CSS px and
 * painted `color`. MathJax loads on the first call.
 */
function loadMathTypesetter(): (mathml: string, color: string) => string {
  const {
    mathjax,
    MathML,
    SVG,
    liteAdaptor,
    RegisterHTMLHandler,
    MathJaxTexFont,
  } = withoutWindow(() => ({
    ...(require('@mathjax/src/js/mathjax.js') as typeof import('@mathjax/src/js/mathjax.js')),
    ...(require('@mathjax/src/js/input/mathml.js') as typeof import('@mathjax/src/js/input/mathml.js')),
    ...(require('@mathjax/src/js/output/svg.js') as typeof import('@mathjax/src/js/output/svg.js')),
    ...(require('@mathjax/src/js/adaptors/liteAdaptor.js') as typeof import('@mathjax/src/js/adaptors/liteAdaptor.js')),
    ...(require('@mathjax/src/js/handlers/html.js') as typeof import('@mathjax/src/js/handlers/html.js')),
    ...(require('@mathjax/mathjax-tex-font/js/svg.js') as typeof import('@mathjax/mathjax-tex-font/js/svg.js')),
  }));
  const adaptor = liteAdaptor();
  RegisterHTMLHandler(adaptor);
  const document = mathjax.document('', {
    InputJax: new MathML(),
    // The TeX font's glyph tables are static; the default font loads glyphs
    // asynchronously, which a synchronous convert cannot wait for.
    OutputJax: new SVG({ fontCache: 'none', fontData: new MathJaxTexFont() }),
  });
  return (mathml, color) => {
    const svg = adaptor.firstChild(
      document.convert(mathml, { em: MATH_EM_PX })
    ) as LiteElement;
    const [, , width, height] = adaptor
      .getAttribute(svg, 'viewBox')
      .split(' ')
      .map(
        (value: string) => (Number(value) * MATH_EM_PX) / MATHJAX_UNITS_PER_EM
      );
    adaptor.setAttribute(svg, 'width', String(width));
    adaptor.setAttribute(svg, 'height', String(height));
    adaptor.setAttribute(svg, 'color', color);
    return adaptor.outerHTML(svg);
  };
}

let typesetMathml: ReturnType<typeof loadMathTypesetter> | undefined;

/**
 * Whether MathJax draws `mathml` as written: KaTeX names a decoration it
 * lacks `undefined`, and boxes it shrinks (`\smash`, `\rlap`) or wide
 * negative kerns paint outside the bounds MathJax sizes the SVG to.
 */
function typesetsFaithfully(mathml: string): boolean {
  if (/<mo\b[^>]*>undefined<\/mo>|<mpadded\b/.test(mathml)) return false;
  for (const [, em] of mathml.matchAll(
    /<mspace\b[^>]*\swidth="-([\d.]+)em"/g
  )) {
    if (Number(em) >= MAX_NEGATIVE_KERN_EM) return false;
  }
  return true;
}

/**
 * Display TeX as SVG painted `color`, typeset once per formula and color
 * because layout measures every frame; `undefined`, remembered too, when
 * KaTeX rejects it, MathJax cannot typeset it faithfully, or it is too large
 * for the cache to remember.
 */
export function renderTexToSvg(tex: string, color: string): string | undefined {
  return getOrComputeStaticRenderCache(
    `math-svg|${color}|${createStaticRenderFingerprint(tex)}`,
    (svg: string | undefined) => svg?.length ?? 0,
    () => {
      try {
        const html = katexMathml(tex, true);
        const close = '</math>';
        const mathml = html.slice(
          html.indexOf('<math'),
          html.lastIndexOf(close) + close.length
        );
        if (!typesetsFaithfully(mathml)) return undefined;
        typesetMathml ??= loadMathTypesetter();
        const svg = typesetMathml(mathml, color);
        return svg.length <= MAX_STATIC_RENDER_ENTRY_CHARACTERS
          ? svg
          : undefined;
      } catch {
        return undefined;
      }
    }
  );
}
