import {
  clampRgb,
  converter,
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

import { DIAGRAM_STYLESHEET, INK_SHARE } from './constants';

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

function paletteDeclarations(palette: DiagramPalette): string {
  const variables: [string, string][] = [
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
  ];
  return variables.map(([name, value]) => `${name}:${value};`).join('');
}

const NODE_GROUP = /<g class="pele-node\b[^>]*>/g;
// The inline styles of the shapes in a node group whose diagram-authored
// style changes what they paint, in paint order; shapes like `docs` stack
// several copies and nest them in wrapper groups.
const PAINT_LAYERS =
  /<(?:rect|circle|ellipse|polygon|path)\b[^>]*\sstyle="((?:[^"]*;)?(?:fill|fill-opacity|opacity):[^"]*)"/gi;
const TEXT_TAG = /<text\b[^>]*>/g;
const ALPHA_VALUE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(%?)$/i;
const UNPAINTED: Required<Rgb> = { mode: 'rgb', r: 0, g: 0, b: 0, alpha: 0 };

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

/** The value of a property's declaration in an inline style, if any. */
function declaration(style: string, property: string): string | undefined {
  return style
    .match(new RegExp(`(?:^|;)${property}:([^;]*)`, 'i'))?.[1]
    ?.trim();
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
 * Stamps the palette on a Pele SVG's root and embeds the stylesheet, so the
 * result looks identical inline, in a lightbox, and opened on its own.
 */
export function themeDiagramSvg(svg: string, palette: DiagramPalette): string {
  const root = svg.match(/^<svg\b([^>]*?)\sstyle="([^"]*)"([^>]*)>/);
  if (!root) throw new MetaError('Pele SVG root has no style attribute');
  const [tag, before, style, after] = root;
  return `<svg${before} style="${paletteDeclarations(palette)}${style}"${after}><style>${DIAGRAM_STYLESHEET}</style>${contrastAuthoredFills(svg.slice(tag.length), palette)}`;
}
