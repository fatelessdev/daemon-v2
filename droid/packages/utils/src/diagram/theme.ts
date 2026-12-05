import {
  clampRgb,
  converter,
  formatHex,
  modeA98,
  modeHsl,
  modeHwb,
  modeLab,
  modeLch,
  modeLrgb,
  modeOklab,
  modeOklch,
  modeP3,
  modeProphoto,
  modeRec2020,
  modeRgb,
  modeXyz50,
  modeXyz65,
  parse,
  useMode,
  wcagContrast,
  type Rgb,
} from 'culori/fn';

import { MetaError } from '@factory/common/errors';

import { hash32 } from '../session-search/hash32';
import { DIAGRAM_STYLESHEET, EDGE_LABEL_RADIUS, INK_SHARE } from './constants';

import type { DiagramPalette } from './types';

// Every color space CSS can spell a literal in; `wcagContrast` also measures
// through lrgb. Registering only these keeps the rest of culori out of bundles.
for (const mode of [
  modeRgb,
  modeHsl,
  modeHwb,
  modeLab,
  modeLch,
  modeOklab,
  modeOklch,
  modeLrgb,
  modeP3,
  modeRec2020,
  modeA98,
  modeProphoto,
  modeXyz50,
  modeXyz65,
]) {
  useMode(mode);
}
const toRgb = converter('rgb');

const NODE_GROUP = /<g class="pele-node\b[^>]*>/g;
// The inline styles of the shapes in a node group whose diagram-authored
// style changes what they paint, in paint order; shapes like `docs` stack
// several copies and nest them in wrapper groups.
const PAINT_LAYERS =
  /<(?:rect|circle|ellipse|polygon|path)\b[^>]*\sstyle="((?:[^"]*;)?(?:fill|fill-opacity|opacity):[^"]*)"/gi;
const TEXT_TAG = /<text\b[^>]*>/g;
const ALPHA_VALUE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(%?)$/i;
const UNPAINTED: Required<Rgb> = { mode: 'rgb', r: 0, g: 0, b: 0, alpha: 0 };
const DECLARATION_END = /(?<!&(?:[a-z]+|#\d+|#x[\da-f]+));/i;

/**
 * The sRGB color a browser paints for a CSS color literal, or nothing for a
 * value that is not one (`var()`, `currentColor`, `none`, `url()`). A color
 * outside sRGB is clipped to it channel by channel, as browsers paint it.
 *
 * culori parses the CSS Color 4 grammar but skips three of its parsed-value
 * rules, applied here: function, color-space, and keyword names are ASCII
 * case-insensitive; an explicit `/ none` alpha is a missing component that
 * paints as 0, while an omitted alpha is 1 (culori leaves both undefined);
 * and a negative hsl() saturation is clamped to 0 before the conversion to
 * sRGB. It does clamp lab()/lch()/oklab()/oklch() lightness and chroma.
 */
function cssColor(literal: string): Required<Rgb> | undefined {
  const css = literal.trim().toLowerCase();
  const color = parse(css);
  if (!color) return undefined;
  if (color.mode === 'hsl' && color.s !== undefined) {
    color.s = Math.max(0, color.s);
  }
  // culori leaves a `none` channel undefined despite the `Rgb` type; CSS
  // paints it as 0.
  const { r = 0, g = 0, b = 0, alpha } = clampRgb(toRgb(color));
  return {
    mode: 'rgb',
    r,
    g,
    b,
    alpha: alpha ?? (/\/\s*none\s*\)$/.test(css) ? 0 : 1),
  };
}

/**
 * A style's declarations in order. Read from attribute markup, so a
 * semicolon that ends a character reference (the quotes around a font
 * family) separates nothing.
 */
function declarations(style: string): [string, string][] {
  return style.split(DECLARATION_END).flatMap((entry): [string, string][] => {
    const colon = entry.indexOf(':');
    return colon < 0
      ? []
      : [[entry.slice(0, colon).trim(), entry.slice(colon + 1).trim()]];
  });
}

/** The value of a property's declaration in an inline style, if any. */
function declaration(style: string, property: string): string | undefined {
  return declarations(style)
    .filter(([name]) => name === property)
    .at(-1)?.[1];
}

/**
 * A CSS `<alpha-value>` (number or percentage) clamped to [0, 1]; an absent
 * or unparsable one paints opaque.
 */
function alphaValue(value: string | undefined): number {
  const parsed = value?.match(ALPHA_VALUE);
  if (!parsed) return 1;
  const [, number, percent] = parsed;
  return Math.min(1, Math.max(0, Number(number) / (percent ? 100 : 1)));
}

/**
 * `color` painted at `alpha` over `under`, mixed in sRGB as browsers
 * composite and as `color-mix(in srgb)` mixes.
 */
function over(color: Rgb, alpha: number, under: Rgb): Rgb {
  return {
    mode: 'rgb',
    r: color.r * alpha + under.r * (1 - alpha),
    g: color.g * alpha + under.g * (1 - alpha),
    b: color.b * alpha + under.b * (1 - alpha),
  };
}

/**
 * What a shape's inline style paints: its fill at the alpha the color,
 * `fill-opacity`, and `opacity` leave it. An unpainted (`none`) fill is
 * fully transparent; a style without a fill paints `defaultFill`. Nothing
 * when the fill is not a CSS color literal or the default is unknown.
 */
function paintLayer(
  style: string,
  defaultFill: Rgb | undefined
): Required<Rgb> | undefined {
  const fill = declaration(style, 'fill');
  const color =
    fill === undefined
      ? defaultFill
      : /^none$/i.test(fill)
        ? UNPAINTED
        : cssColor(fill);
  if (!color) return undefined;
  return {
    ...color,
    alpha:
      (color.alpha ?? 1) *
      alphaValue(declaration(style, 'fill-opacity')) *
      alphaValue(declaration(style, 'opacity')),
  };
}

/**
 * What a node's authored styles paint under its label: every layer
 * composited in paint order over the palette's paper, so a translucent or
 * unpainted layer shows what lies beneath it. Nothing when no shape carries
 * an authored paint, or when one of them cannot be measured (a non-literal
 * fill, or an opacity on a default fill only the stadium's pill makes known).
 */
function paintedSurface(
  group: string,
  paper: Rgb,
  defaultFill: Rgb | undefined
): Rgb | undefined {
  let surface: Rgb | undefined;
  for (const [, style = ''] of group.matchAll(PAINT_LAYERS)) {
    const layer = paintLayer(style, defaultFill);
    if (!layer) return undefined;
    surface = over(layer, layer.alpha, surface ?? paper);
  }
  return surface;
}

/** Index just past the `</g>` that closes the group opening at `start`. */
function endOfGroup(svg: string, start: number): number {
  const tags = /<g\b|<\/g>/g;
  tags.lastIndex = start;
  let depth = 0;
  for (let tag = tags.exec(svg); tag; tag = tags.exec(svg)) {
    depth += tag[0] === '<g' ? 1 : -1;
    if (depth === 0) return tag.index + tag[0].length;
  }
  return svg.length;
}

/**
 * Node labels take the palette's text color even when a diagram-authored
 * style gives the node a fill that color cannot be read on (light text on a
 * light fill in dark mode, or a `fill:none` that leaves the paper showing);
 * the stylesheet's paper-colored stadium label likewise assumes the ink pill
 * it is painted on, which an authored fill or opacity changes. Gives such
 * labels whichever of the palette's ink (`fg`) or paper (`bg`) reads better
 * on the surface the node's styles paint: any CSS color literal form, faded
 * by `fill-opacity` and `opacity`, stacked when the shape is drawn in
 * layers. Text with an authored color (Pele emits it as an inline fill) and
 * nodes whose surface cannot be measured stay untouched.
 */
function contrastAuthoredFills(svg: string, palette: DiagramPalette): string {
  const ink = toRgb(palette.fg);
  const paper = toRgb(palette.bg);
  if (!ink || !paper) return svg;
  const pill = over(ink, INK_SHARE, paper);

  let themed = '';
  let cursor = 0;
  for (const node of svg.matchAll(NODE_GROUP)) {
    const end = endOfGroup(svg, node.index);
    const group = svg.slice(node.index, end);
    const surface = paintedSurface(
      group,
      paper,
      /\bpele-shape-stadium\b/.test(node[0]) ? pill : undefined
    );
    if (!surface) continue;
    const textFill = `fill:${
      wcagContrast(surface, ink) >= wcagContrast(surface, paper)
        ? palette.fg
        : palette.bg
    };`;
    themed +=
      svg.slice(cursor, node.index) +
      group.replace(TEXT_TAG, (tag) => {
        if (/\sstyle="[^"]*\bfill:/.test(tag)) return tag;
        return tag.includes(' style="')
          ? tag.replace(' style="', ` style="${textFill}`)
          : tag.replace('<text', `<text style="${textFill}"`);
      });
    cursor = end;
  }
  return themed + svg.slice(cursor);
}

/**
 * Pele's theme variables, then the stylesheet's own: tints mixed in sRGB
 * over the paper, as `color-mix(in srgb)` would mix them.
 */
function themeVariables(palette: DiagramPalette): [string, string][] {
  const paper = cssColor(palette.bg);
  const mix = (color: string, share: number) => {
    const top = cssColor(color);
    if (!top || !paper) {
      throw new MetaError('Diagram palette color is not a CSS color literal');
    }
    return formatHex(over(top, share, paper));
  };
  return [
    ['--pele-bg', palette.bg],
    ['--pele-fg', palette.fg],
    ['--pele-muted', palette.muted],
    ['--pele-line', palette.line],
    ['--pele-surface', palette.surface],
    ['--pele-surface-alt', palette.surfaceAlt],
    ['--pele-border', palette.border],
    ['--pele-accent', palette.accent],
    ['--pele-critical', palette.critical],
    ...palette.series.map((color, index): [string, string] => [
      `--pele-series-${index + 1}`,
      color,
    ]),
    ['--pele-radius', '6px'],
    ['--pele-title-weight', '600'],
    ['--pele-heading-weight', '600'],
    ['--diagram-annotation-bg', mix(palette.accent, 0.09)],
    ['--diagram-annotation-border', mix(palette.accent, 0.35)],
    ['--diagram-ink', mix(palette.fg, INK_SHARE)],
  ];
}

const ROOT_TAG = /^<svg\b([^>]*?)\sstyle="([^"]*)"([^>]*)>/;
const ROOT_CLASS = /\sclass="/;
const VIEW_BOX = /\sviewBox="([^"]*)"/;
/** Pele's fallbacks hold no parentheses. */
const VAR = /var\(\s*(--[\w-]+)\s*(?:,([^()]*))?\)/g;
/** Custom properties resolve only against the root's, so none may sit below it. */
const NESTED_CUSTOM_PROPERTY = /[\s";{]--[\w-]+\s*:/;
/** Markup outside text: label text never reads as CSS. */
const TAG = /<[^>]*>/g;
const RADIUS_TAG = /<[\w:-]+\b[^>]*\sstyle="(?:[^"]*[;\s])?r[xy]\s*:[^>]*>/g;
/** A length the `rx`/`ry` attributes take in browsers and in resvg. */
const RADIUS_LENGTH =
  /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:px|em|ex|in|cm|mm|pt|pc|%)?$/i;
const SELECTORS = /([^{}]+)\{/g;
const EDGE_LABEL_RECT = /(<g class="pele-edge-label"[^>]*><rect\b)([^>]*>)/g;
const CLUSTER_RECT = /(<g class="pele-cluster"[^>]*>)(<rect\b[^>]*>)/g;
const CLUSTER_LABEL = /<text class="pele-cluster-label"[^>]*>/g;
const FONT_SIZE = /^(?:\S+\s+)*?((?:\d+\.?\d*|\.\d+)[a-z%]+)(?:\/\S+)?\s/i;

/**
 * `markup` with each `var()` resolved against `declared`, else its
 * fallback; a reference to nothing stays, as a browser leaves it unset.
 * Throws for a property that reads itself.
 */
function substitute(
  markup: string,
  declared: ReadonlyMap<string, string>,
  resolving: ReadonlySet<string> = new Set()
): string {
  return markup.replace(
    VAR,
    (call, name: string, fallback: string | undefined) => {
      const value = declared.get(name);
      if (value === undefined) return fallback?.trim() ?? call;
      if (resolving.has(name)) {
        throw new MetaError('Diagram SVG custom properties form a cycle', {
          key: name,
        });
      }
      return substitute(value, declared, new Set(resolving).add(name));
    }
  );
}

function serialize(entries: readonly [string, string][]): string {
  return entries.map(([property, value]) => `${property}:${value};`).join('');
}

function styleOf(tag: string): string {
  return /\sstyle="([^"]*)"/.exec(tag)?.[1] ?? '';
}

/** A tag with its inline style cut to `keep`, dropped when nothing is left. */
function restyled(
  tag: string,
  keep: (property: string, value: string) => boolean
): string {
  const kept = serialize(
    declarations(styleOf(tag)).filter(([property, value]) =>
      keep(property, value)
    )
  );
  return tag.replace(/\sstyle="[^"]*"/, kept ? ` style="${kept}"` : '');
}

function withAttribute(tag: string, name: string, value: string): string {
  const attribute = new RegExp(`\\s${name}="[^"]*"`);
  return attribute.test(tag)
    ? tag.replace(attribute, ` ${name}="${value}"`)
    : tag.replace(/\s*(\/?>)$/, ` ${name}="${value}"$1`);
}

/**
 * Moves inline corner radii onto attributes, the last length winning; a
 * radius no attribute takes (`auto`, a negative one) stays in the style for
 * browsers to judge.
 */
function hoistRadii(svg: string): string {
  const hoistable = (property: string, value: string) =>
    /^r[xy]$/.test(property) && RADIUS_LENGTH.test(value);
  return svg.replace(RADIUS_TAG, (tag) =>
    declarations(styleOf(tag))
      .filter(([property, value]) => hoistable(property, value))
      .reduce(
        (hoisted, [property, value]) =>
          withAttribute(
            hoisted,
            property,
            value.toLowerCase().replace(/px$/, '')
          ),
        restyled(tag, (property, value) => !hoistable(property, value))
      )
  );
}

/**
 * `stylesheet` with every rule scoped to the diagrams carrying `scope` on
 * their root: inline in an HTML document, a `<style>` is global, and two
 * diagrams in different palettes would repaint each other.
 */
function scopedStylesheet(stylesheet: string, scope: string): string {
  return stylesheet.replace(
    SELECTORS,
    (_, selectors: string) =>
      `${selectors
        .split(',')
        .map((selector) =>
          selector === '.pele' ? `.${scope}` : `.${scope} ${selector}`
        )
        .join(',')}{`
  );
}

/**
 * Subgraphs take the palette whatever their authored paints: resvg has no
 * `!important` to let the stylesheet beat them, so they are dropped.
 */
function dropClusterPaints(svg: string): string {
  const paints = ['fill', 'fill-opacity', 'stroke'];
  return svg
    .replace(
      CLUSTER_RECT,
      (_, group: string, rect: string) =>
        group + restyled(rect, (property) => !paints.includes(property))
    )
    .replace(CLUSTER_LABEL, (tag) =>
      restyled(tag, (property) => property !== 'fill')
    );
}

/**
 * A Pele SVG in the palette, as literal SVG that draws the same in browsers
 * and in resvg, which reads no custom properties, CSS geometry, `font`
 * shorthand, or background; its stylesheet styles only diagrams in the same
 * palette. Throws for markup Pele does not emit.
 */
export function themeDiagramSvg(svg: string, palette: DiagramPalette): string {
  const root = svg.match(ROOT_TAG);
  if (!root) throw new MetaError('Pele SVG root has no style attribute');
  const [tag, before = '', style = '', after = ''] = root;
  if (!ROOT_CLASS.test(tag)) throw new MetaError('Pele SVG root has no class');
  const body = svg.slice(tag.length);
  if (body.match(TAG)?.some((markup) => NESTED_CUSTOM_PROPERTY.test(markup))) {
    throw new MetaError('Pele SVG declares a custom property below its root');
  }
  const viewBox =
    VIEW_BOX.exec(tag)?.[1]
      ?.trim()
      .split(/[\s,]+/) ?? [];
  if (viewBox.length !== 4) throw new MetaError('Pele SVG root has no viewBox');
  const [x, y, width, height] = viewBox;

  const inline = declarations(style);
  const variables = new Map([
    ...themeVariables(palette),
    ...inline.filter(([property]) => property.startsWith('--')),
  ]);
  const literal = (markup: string) => substitute(markup, variables);

  const rootStyle = inline.flatMap(([property, value]): [string, string][] => {
    if (property.startsWith('--')) return [];
    if (property !== 'font') return [[property, literal(value)]];
    const size = FONT_SIZE.exec(literal(value))?.[1];
    if (!size) throw new MetaError('Pele SVG root font has no size');
    return [
      ['font', literal(value)],
      ['font-size', size],
    ];
  });
  const themedBody = dropClusterPaints(
    hoistRadii(contrastAuthoredFills(body, palette).replace(TAG, literal))
  ).replace(
    EDGE_LABEL_RECT,
    (_, open: string, rest: string) =>
      open + withAttribute(rest, 'rx', String(EDGE_LABEL_RADIUS))
  );
  const stylesheet = literal(DIAGRAM_STYLESHEET);
  // Same palette, same rules: diagrams sharing a scope cannot conflict.
  const scope = `factory-diagram-${hash32(stylesheet).toString(36)}`;
  const rootTag = `<svg${literal(before)} style="${serialize(rootStyle)}"${literal(after)}>`;
  const background = `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${palette.bg}"/>`;
  return `${rootTag.replace(ROOT_CLASS, ` class="${scope} `)}${background}<style>${scopedStylesheet(stylesheet, scope)}</style>${themedBody}`;
}
