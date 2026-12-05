import { readFileSync } from 'node:fs';

import { initWasm, Resvg } from '@resvg/resvg-wasm';
import resvgWasmPath from '@resvg/resvg-wasm/index_bg.wasm' with { type: 'file' };

import { MetaError } from '@factory/logging/errors';

import arimoBoldPath from '@/fonts/Arimo-Bold.ttf' with { type: 'file' };
import arimoRegularPath from '@/fonts/Arimo-Regular.ttf' with { type: 'file' };
import { encodePng } from '@/utils/images/compressForLLM';
import {
  MAX_INLINE_SVG_BYTES,
  MAX_LLM_IMAGE_DIMENSION_PX,
} from '@/utils/images/constants';
import type { RgbaImage } from '@/utils/images/types';

interface SvgSize {
  width: number;
  height: number;
}

/** Content of a `<text>` element; CDATA is literal, other text has references. */
interface TextRun {
  value: string;
  literal: boolean;
}

interface SvgParts {
  markup: string;
  text: TextRun[];
}

/** CSS px per absolute unit, as SVG lengths define them. */
const CSS_PX_PER_UNIT: Record<string, number> = {
  '': 1,
  px: 1,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  pt: 96 / 72,
  pc: 16,
};

const ROOT_TAG =
  /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:(?:<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)\s*)*<svg\b([^>]*)>/;
const LENGTH = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z]*|%)\s*$/i;
const UNFAITHFUL = /<!DOCTYPE|<foreignObject\b|\bvar\(|\bcolor-mix\(/i;
const HREF = /\bhref\s*=\s*(["'])\s*(.*?)\1/gi;
const URL_OPEN = /\burl\(/gi;
const URL_TARGET_PREFIX = /^\s*["']?\s*/;
const STYLE_OPEN = /^<style\b/i;
const STYLE_CLOSE = /<\/style\s*>/gi;
// Static SVG validation resolves prefixes; preview glyph checks must see them too.
const TEXT_TAG = /^<(\/?)(?:[a-z_][\w.-]*:)?text(?=[\s/>])/i;
const DECLARATION_BLOCK = /\sstyle\s*=\s*(["'])([\s\S]*?)\1|\{([^{}]*)\}/gi;
const PROPERTY = /^\s*([\w-]+)\s*:/;
const TEXT_TOKENS =
  /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));|[\s\S]/gu;
/** Whitespace the default `xml:space` turns into spaces before shaping. */
const COLLAPSED_WHITESPACE = new Set([0x09, 0x0a, 0x0d]);
const NAMED_ENTITIES: Record<string, number> = {
  amp: 0x26,
  lt: 0x3c,
  gt: 0x3e,
  quot: 0x22,
  apos: 0x27,
};

let arimoCodePoints: Set<number> | undefined;
let wasmReady: Promise<void> | undefined;
let fontBuffers: Uint8Array[] | undefined;

/**
 * Code points the font's Unicode cmap subtables (formats 4 and 12) map to a
 * glyph. Arimo's bold cut covers exactly the regular cut's code points.
 */
function cmapCodePoints(font: Buffer): Set<number> {
  const codePoints = new Set<number>();
  let cmap = 0;
  for (let record = 12; record < 12 + font.readUInt16BE(4) * 16; record += 16) {
    if (font.toString('latin1', record, record + 4) === 'cmap') {
      cmap = font.readUInt32BE(record + 8);
    }
  }
  for (let index = 0; index < font.readUInt16BE(cmap + 2); index += 1) {
    const record = cmap + 4 + index * 8;
    const platform = font.readUInt16BE(record);
    const encoding = font.readUInt16BE(record + 2);
    if (
      platform !== 0 &&
      !(platform === 3 && (encoding === 1 || encoding === 10))
    ) {
      continue;
    }
    const table = cmap + font.readUInt32BE(record + 4);
    const format = font.readUInt16BE(table);
    if (format === 4) {
      const segments = font.readUInt16BE(table + 6) / 2;
      const ends = table + 14;
      const starts = ends + segments * 2 + 2;
      const deltas = starts + segments * 2;
      const rangeOffsets = deltas + segments * 2;
      for (let segment = 0; segment < segments; segment += 1) {
        const start = font.readUInt16BE(starts + segment * 2);
        const end = font.readUInt16BE(ends + segment * 2);
        const delta = font.readUInt16BE(deltas + segment * 2);
        const rangeOffsetAt = rangeOffsets + segment * 2;
        const rangeOffset = font.readUInt16BE(rangeOffsetAt);
        for (
          let codePoint = start;
          codePoint <= end && codePoint !== 0xffff;
          codePoint += 1
        ) {
          const glyph =
            rangeOffset === 0
              ? codePoint
              : font.readUInt16BE(
                  rangeOffsetAt + rangeOffset + (codePoint - start) * 2
                );
          if (rangeOffset !== 0 && glyph === 0) continue;
          if ((glyph + delta) % 0x10000 !== 0) codePoints.add(codePoint);
        }
      }
    } else if (format === 12) {
      for (let group = 0; group < font.readUInt32BE(table + 12); group += 1) {
        const at = table + 16 + group * 12;
        const start = font.readUInt32BE(at);
        const firstGlyph = font.readUInt32BE(at + 8);
        for (
          let codePoint = start;
          codePoint <= font.readUInt32BE(at + 4);
          codePoint += 1
        ) {
          if (firstGlyph + codePoint - start !== 0) codePoints.add(codePoint);
        }
      }
    }
  }
  return codePoints;
}

/** The code points a run of `<text>` content draws. */
function* textCodePoints({ value, literal }: TextRun): Generator<number> {
  if (literal) {
    for (const character of value) yield character.codePointAt(0) ?? 0;
    return;
  }
  for (const [token, decimal, hex, named] of value.matchAll(TEXT_TOKENS)) {
    if (decimal) {
      yield Number.parseInt(decimal, 10);
    } else if (hex) {
      yield Number.parseInt(hex, 16);
    } else if (named) {
      yield NAMED_ENTITIES[named];
    } else {
      yield token.codePointAt(0) ?? 0;
    }
  }
}

/** Whether Arimo has a glyph for every character the SVG's text draws. */
function textCovered(text: TextRun[]): boolean {
  arimoCodePoints ??= cmapCodePoints(readFileSync(arimoRegularPath));
  for (const run of text) {
    for (const codePoint of textCodePoints(run)) {
      if (
        !COLLAPSED_WHITESPACE.has(codePoint) &&
        !arimoCodePoints.has(codePoint)
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Where the tag opened just before `from` ends: its first `>` outside a
 * quoted attribute value; `undefined` if another `<` or the end comes first.
 */
function tagEnd(svg: string, from: number): number | undefined {
  let quote: string | undefined;
  for (let at = from; at < svg.length; at += 1) {
    const character = svg[at];
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return at;
    } else if (character === '<') {
      return undefined;
    }
  }
  return undefined;
}

/**
 * `svg` in one forward pass: the tags and stylesheets resvg reads as markup
 * or CSS, so label text never reads as CSS, and the runs of text its `<text>`
 * elements draw. `undefined` when markup is left unterminated.
 */
function scanSvg(svg: string): SvgParts | undefined {
  const markup: string[] = [];
  const text: TextRun[] = [];
  let inText = false;
  let at = 0;
  while (at < svg.length) {
    const open = svg.indexOf('<', at);
    if (inText) {
      text.push({
        value: svg.slice(at, open === -1 ? svg.length : open),
        literal: false,
      });
    }
    if (open === -1) break;
    if (svg.startsWith('<!--', open)) {
      const end = svg.indexOf('-->', open + 4);
      if (end === -1) return undefined;
      at = end + 3;
    } else if (svg.startsWith('<![CDATA[', open)) {
      const end = svg.indexOf(']]>', open + 9);
      if (end === -1) return undefined;
      if (inText) text.push({ value: svg.slice(open + 9, end), literal: true });
      at = end + 3;
    } else {
      const end = tagEnd(svg, open + 1);
      if (end === undefined) return undefined;
      const tag = svg.slice(open, end + 1);
      const selfClosing = svg[end - 1] === '/';
      at = end + 1;
      if (STYLE_OPEN.test(tag) && !selfClosing) {
        STYLE_CLOSE.lastIndex = at;
        if (!STYLE_CLOSE.exec(svg)) return undefined;
        at = STYLE_CLOSE.lastIndex;
      }
      const textTag = TEXT_TAG.exec(tag);
      if (textTag) inText = !textTag[1] && !selfClosing;
      markup.push(svg.slice(open, at));
    }
  }
  return { markup: markup.join(''), text };
}

/**
 * resvg reads no `font` shorthand, so its text would draw at the default
 * size unless a `font-size` longhand follows it in the same declarations.
 */
function fontSized(markup: string): boolean {
  for (const [, , inline, rule] of markup.matchAll(DECLARATION_BLOCK)) {
    let unsized = false;
    for (const declaration of (inline ?? rule).split(';')) {
      const property = PROPERTY.exec(declaration)?.[1].toLowerCase();
      if (property === 'font') unsized = true;
      if (property === 'font-size') unsized = false;
    }
    if (unsized) return false;
  }
  return true;
}

function isInDocument(target: string): boolean {
  return target.startsWith('#') || target.startsWith('data:');
}

/** Every reference resolves inside the document: resvg-wasm fetches nothing. */
function selfContained(markup: string): boolean {
  for (const [, , href] of markup.matchAll(HREF)) {
    if (!isInDocument(href.trim())) return false;
  }
  URL_OPEN.lastIndex = 0;
  while (URL_OPEN.exec(markup)) {
    const close = markup.indexOf(')', URL_OPEN.lastIndex);
    // Nothing after an unclosed `url(` closes either: stop rather than rescan.
    if (close === -1) return false;
    const target = markup.slice(URL_OPEN.lastIndex, close);
    if (!isInDocument(target.replace(URL_TARGET_PREFIX, ''))) return false;
    URL_OPEN.lastIndex = close + 1;
  }
  return true;
}

function attribute(tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`).exec(tag)?.[2];
}

/**
 * The size resvg gives the root, in CSS px: `width`/`height` in absolute
 * units, percentages of the `viewBox`, and a missing one as 100%.
 */
function svgSize(svg: string): SvgSize | undefined {
  const tag = ROOT_TAG.exec(svg)?.[1];
  if (tag === undefined) return undefined;
  const viewBox = attribute(tag, 'viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const box =
    viewBox?.length === 4 && viewBox[2] > 0 && viewBox[3] > 0
      ? { width: viewBox[2], height: viewBox[3] }
      : undefined;
  const length = (name: keyof SvgSize): number | undefined => {
    const match = LENGTH.exec(attribute(tag, name) ?? '100%');
    if (!match) return undefined;
    const value = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (unit === '%') return box && (box[name] * value) / 100;
    const scale = CSS_PX_PER_UNIT[unit];
    return scale === undefined ? undefined : value * scale;
  };
  const width = length('width');
  const height = length('height');
  if (width === undefined || height === undefined) return undefined;
  return width > 0 && height > 0 && Number.isFinite(width * height)
    ? { width, height }
    : undefined;
}

/**
 * The CSS-px size `svg` draws at, or `undefined` when the rasterizer cannot
 * draw it faithfully: too large, not an SVG root, a DTD or `foreignObject`
 * content, references outside the document, CSS resvg leaves unresolved or
 * ignores (a `font` shorthand with no `font-size` after it), or text Arimo
 * has no glyph for.
 */
export function measureSvg(svg: string): SvgSize | undefined {
  if (Buffer.byteLength(svg) > MAX_INLINE_SVG_BYTES) return undefined;
  const parts = scanSvg(svg);
  if (
    parts === undefined ||
    UNFAITHFUL.test(parts.markup) ||
    !selfContained(parts.markup) ||
    !fontSized(parts.markup)
  ) {
    return undefined;
  }
  const size = svgSize(svg);
  return size && textCovered(parts.text) ? size : undefined;
}

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink';
/**
 * Elements that only draw, group, or define paint. Everything else is
 * refused: scripts, links, animation (which can rewrite a link's target),
 * embedded documents, and elements this list does not know.
 */
const STATIC_SVG_ELEMENTS = new Set([
  'svg',
  'g',
  'defs',
  'symbol',
  'use',
  'switch',
  'title',
  'desc',
  'style',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'textPath',
  'image',
  'linearGradient',
  'radialGradient',
  'stop',
  'pattern',
  'clipPath',
  'mask',
  'marker',
  'filter',
  'feBlend',
  'feColorMatrix',
  'feComponentTransfer',
  'feComposite',
  'feConvolveMatrix',
  'feDiffuseLighting',
  'feDisplacementMap',
  'feDistantLight',
  'feDropShadow',
  'feFlood',
  'feFuncA',
  'feFuncB',
  'feFuncG',
  'feFuncR',
  'feGaussianBlur',
  'feImage',
  'feMerge',
  'feMergeNode',
  'feMorphology',
  'feOffset',
  'fePointLight',
  'feSpecularLighting',
  'feSpotLight',
  'feTile',
  'feTurbulence',
]);
const XML_DECLARATION =
  /<\?xml\s+version\s*=\s*(["'])1\.\d+\1(?:\s+encoding\s*=\s*(["'])([A-Za-z][\w.-]*)\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\4)?\s*\?>/y;
const XML_NAME = '[A-Za-z_][\\w.-]*(?::[A-Za-z_][\\w.-]*)?';
const START_TAG_NAME = new RegExp(XML_NAME, 'y');
const END_TAG = new RegExp(`</(${XML_NAME})\\s*>`, 'y');
const TAG_ATTRIBUTE = new RegExp(
  `\\s+(${XML_NAME})\\s*=\\s*(?:"([^"<]*)"|'([^'<]*)')`,
  'y'
);
const TAG_CLOSE = /\s*(\/?)>/y;
const REFERENCE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));|&/g;
/**
 * CSS that can fetch, run code, or hide either behind an escape. Backslashes
 * are refused outright: `u\72l(` is still `url(`.
 */
const CSS_ACTIVE =
  /\\|@import|@font-face|expression\s*\(|-moz-binding|behavior\s*:|(?:^|[^\w-])(?:image|image-set|-webkit-image-set|cross-fade|element|src)\s*\(/i;
const CSS_URL = /url\s*\(\s*["']?\s*/gi;
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp)[;,]/i;

interface OpenElement {
  name: string;
  local: string;
  namespaces: Map<string, string>;
  /** Decoded stylesheet text, collected only for `<style>`. */
  css?: string[];
}

/** XML character and predefined entity references decoded; undefined when malformed. */
function decodeReferences(value: string): string | undefined {
  let malformed = false;
  const decoded = value.replace(
    REFERENCE,
    (token, decimal: string, hex: string, named: string) => {
      const codePoint = decimal
        ? Number.parseInt(decimal, 10)
        : hex
          ? Number.parseInt(hex, 16)
          : named
            ? NAMED_ENTITIES[named]
            : undefined;
      if (!codePoint || codePoint > 0x10ffff) {
        malformed = true;
        return token;
      }
      return String.fromCodePoint(codePoint);
    }
  );
  return malformed ? undefined : decoded;
}

/** CSS that only refers to fragments or inline raster images in this document. */
function isStaticCss(css: string): boolean {
  // Comment delimiters inside strings can conceal active rules from a
  // comment-stripping regex. Refuse them instead of tokenizing CSS.
  if (css.includes('/*') || CSS_ACTIVE.test(css)) return false;
  for (const match of css.matchAll(CSS_URL)) {
    const target = css.slice((match.index ?? 0) + match[0].length);
    if (!target.startsWith('#') && !DATA_IMAGE.test(target)) return false;
  }
  return true;
}

function resolveNamespace(
  stack: readonly OpenElement[],
  namespaces: Map<string, string>,
  prefix: string
): string | undefined {
  if (namespaces.has(prefix)) return namespaces.get(prefix);
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    if (stack[index].namespaces.has(prefix)) {
      return stack[index].namespaces.get(prefix);
    }
  }
  return undefined;
}

function splitName(name: string): { prefix: string; local: string } {
  const colon = name.indexOf(':');
  return colon === -1
    ? { prefix: '', local: name }
    : { prefix: name.slice(0, colon), local: name.slice(colon + 1) };
}

/**
 * Reads the start tag at `open` and pushes its element when it has content;
 * the offset after the tag, or undefined when it is malformed or not static.
 */
function readStartTag(
  svg: string,
  open: number,
  stack: OpenElement[]
): number | undefined {
  START_TAG_NAME.lastIndex = open + 1;
  const name = START_TAG_NAME.exec(svg)?.[0];
  if (!name) return undefined;
  let at = START_TAG_NAME.lastIndex;
  const attributes = new Map<string, string>();
  let selfClosing = false;
  for (;;) {
    TAG_CLOSE.lastIndex = at;
    const close = TAG_CLOSE.exec(svg);
    if (close) {
      selfClosing = close[1] === '/';
      at = TAG_CLOSE.lastIndex;
      break;
    }
    TAG_ATTRIBUTE.lastIndex = at;
    const match = TAG_ATTRIBUTE.exec(svg);
    if (!match || attributes.has(match[1])) return undefined;
    const value = decodeReferences(match[2] ?? match[3]);
    if (value === undefined) return undefined;
    attributes.set(match[1], value);
    at = TAG_ATTRIBUTE.lastIndex;
  }

  const namespaces = new Map<string, string>();
  for (const [attributeName, value] of attributes) {
    if (attributeName === 'xmlns') {
      if (value !== SVG_NAMESPACE) return undefined;
      namespaces.set('', value);
    } else if (attributeName.startsWith('xmlns:')) {
      if (value !== SVG_NAMESPACE && value !== XLINK_NAMESPACE) {
        return undefined;
      }
      namespaces.set(attributeName.slice(6), value);
    }
  }
  const element = splitName(name);
  const parent = stack.at(-1);
  if (
    resolveNamespace(stack, namespaces, element.prefix) !== SVG_NAMESPACE ||
    !STATIC_SVG_ELEMENTS.has(element.local) ||
    (parent ? parent.css !== undefined : element.local !== 'svg')
  ) {
    return undefined;
  }

  for (const [attributeName, value] of attributes) {
    if (attributeName === 'xmlns' || attributeName.startsWith('xmlns:')) {
      continue;
    }
    const { prefix, local } = splitName(attributeName);
    const namespace = !prefix
      ? ''
      : prefix === 'xml'
        ? 'xml'
        : resolveNamespace(stack, namespaces, prefix);
    if (
      local === 'href' &&
      (namespace === '' || namespace === XLINK_NAMESPACE)
    ) {
      const target = value.trim();
      const rasterSource =
        (element.local === 'image' || element.local === 'feImage') &&
        DATA_IMAGE.test(target);
      if (!target.startsWith('#') && !rasterSource) return undefined;
    } else if (
      (namespace === 'xml'
        ? local !== 'space' && local !== 'lang'
        : namespace !== '') ||
      /^on/i.test(local) ||
      !isStaticCss(value)
    ) {
      return undefined;
    }
  }

  if (!selfClosing) {
    stack.push({
      name,
      local: element.local,
      namespaces,
      css: element.local === 'style' ? [] : undefined,
    });
  }
  return at;
}

/** Whether `svg`, read as XML, is one static SVG root element. */
function readStaticSvg(svg: string): boolean {
  let at = svg.startsWith('\uFEFF') ? 1 : 0;
  if (svg.startsWith('<?xml', at)) {
    XML_DECLARATION.lastIndex = at;
    const declaration = XML_DECLARATION.exec(svg);
    // A browser decodes the file by this label; only UTF-8 reads as checked.
    if (!declaration || (declaration[3] && !/^utf-?8$/i.test(declaration[3]))) {
      return false;
    }
    at = XML_DECLARATION.lastIndex;
  }
  const stack: OpenElement[] = [];
  let sawRoot = false;
  while (at < svg.length) {
    const open = svg.indexOf('<', at);
    const text = svg.slice(at, open === -1 ? svg.length : open);
    if (text) {
      const decoded = decodeReferences(text);
      if (decoded === undefined || (stack.length === 0 && decoded.trim())) {
        return false;
      }
      stack.at(-1)?.css?.push(decoded);
    }
    if (open === -1) break;
    if (svg.startsWith('<!--', open)) {
      const close = svg.indexOf('-->', open + 4);
      if (close === -1) return false;
      at = close + 3;
    } else if (svg.startsWith('<![CDATA[', open)) {
      const close = svg.indexOf(']]>', open + 9);
      if (close === -1 || stack.length === 0) return false;
      stack.at(-1)?.css?.push(svg.slice(open + 9, close));
      at = close + 3;
    } else if (svg.startsWith('</', open)) {
      END_TAG.lastIndex = open;
      const name = END_TAG.exec(svg)?.[1];
      const element = stack.pop();
      if (!name || name !== element?.name) {
        return false;
      }
      if (element.css && !isStaticCss(element.css.join(''))) return false;
      at = END_TAG.lastIndex;
    } else {
      // DTDs, entity declarations, processing instructions, and a second root.
      if (svg[open + 1] === '!' || svg[open + 1] === '?') return false;
      if (sawRoot && stack.length === 0) return false;
      const end = readStartTag(svg, open, stack);
      if (end === undefined) return false;
      sawRoot = true;
      at = end;
    }
  }
  return sawRoot && stack.length === 0;
}

/**
 * Whether `svg` is safe to save where a browser may open it: UTF-8 XML whose
 * elements, after namespace resolution, are all static SVG drawing elements,
 * with no event handlers, and whose links and CSS, after decoding character
 * references, refer only to fragments or inline raster images in the
 * document. Anything this reader does not understand is refused.
 */
export function isStaticSvg(svg: string | Uint8Array): boolean {
  if (typeof svg === 'string') return readStaticSvg(svg);
  try {
    return readStaticSvg(new TextDecoder('utf-8', { fatal: true }).decode(svg));
  } catch {
    return false;
  }
}
/** resvg's pixels are premultiplied; the Kitty protocol's RGBA is straight. */
function demultiplyAlpha(data: Uint8Array): void {
  for (let offset = 0; offset < data.length; offset += 4) {
    const alpha = data[offset + 3];
    if (alpha === 0 || alpha === 255) continue;
    for (let channel = offset; channel < offset + 3; channel += 1) {
      data[channel] = Math.round((data[channel] * 255) / alpha);
    }
  }
}

/**
 * `svg` fitted inside `width` x `height` device px, keeping its aspect, as
 * straight (non-premultiplied) RGBA.
 */
export async function rasterizeSvg(
  svg: string,
  width: number,
  height: number
): Promise<RgbaImage> {
  const size = svgSize(svg);
  if (!size) throw new MetaError('SVG has no size to fit');
  wasmReady ??= initWasm(readFileSync(resvgWasmPath));
  await wasmReady;
  // The wasm build cannot read files or system fonts: text draws only with
  // fonts handed over as bytes.
  fontBuffers ??= [readFileSync(arimoRegularPath), readFileSync(arimoBoldPath)];
  const resvg = new Resvg(svg, {
    // Always fitted: an SVG's own size may be astronomically large.
    fitTo:
      width / height <= size.width / size.height
        ? { mode: 'width', value: width }
        : { mode: 'height', value: height },
    font: { fontBuffers },
  });
  try {
    const rendered = resvg.render();
    try {
      const image = {
        data: rendered.pixels,
        width: rendered.width,
        height: rendered.height,
      };
      demultiplyAlpha(image.data);
      return image;
    } finally {
      rendered.free();
    }
  } finally {
    resvg.free();
  }
}

/**
 * `svg` drawn at the LLM context image size, as PNG bytes;
 * `undefined` when {@link measureSvg} says the rasterizer cannot draw it
 * faithfully.
 */
export async function renderSvgToPng(svg: string): Promise<Buffer | undefined> {
  const size = measureSvg(svg);
  if (!size) return undefined;
  const scale = MAX_LLM_IMAGE_DIMENSION_PX / Math.max(size.width, size.height);
  return encodePng(
    await rasterizeSvg(
      svg,
      Math.max(1, Math.round(size.width * scale)),
      Math.max(1, Math.round(size.height * scale))
    )
  );
}
