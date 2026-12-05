import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';

import { writeFileSync as writeFileAtomicSync } from 'atomically';

import { getFactoryHome } from '@factory/runtime/cli';
import {
  DIAGRAM_RENDER_OPTIONS,
  DIAGRAM_STYLESHEET,
  type DiagramPalette,
  themeDiagramSvg,
} from '@factory/utils/diagram';
import { getFactoryDirName } from '@factory/utils/environment';

import { getThemedColors } from '@/components/chat/themedColors';
import { getOrComputeStaticRenderCache } from '@/utils/staticRenderCache';
import { MAX_STATIC_RENDER_ENTRY_CHARACTERS } from '@/utils/staticRenderCache/constants';

const SVG_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif';

/** The image opens on its own in a browser, painted in the terminal theme. */
function getDiagramPalette(): DiagramPalette {
  const colors = getThemedColors();
  return {
    bg: colors.text.userBg,
    fg: colors.text.primary,
    muted: colors.text.muted,
    line: colors.text.muted,
    surface: colors.text.userBg,
    surfaceAlt: colors.text.userBg,
    border: colors.border,
    accent: colors.primary,
    critical: colors.error,
    series: [
      colors.primary,
      colors.success,
      colors.warning,
      colors.error,
      colors.queuedAccentPurple,
      colors.text.info,
    ],
  };
}

function getMermaidDir(): string {
  return join(getFactoryHome(), getFactoryDirName(), 'mermaid');
}

// Keyed by everything that shapes the image, so theme changes repaint it.
function getHashPrefix(source: string, palette: DiagramPalette): string {
  return createHash('sha256')
    .update(JSON.stringify([palette, DIAGRAM_RENDER_OPTIONS]))
    .update(DIAGRAM_STYLESHEET)
    .update(source)
    .digest('hex')
    .slice(0, 12);
}

const COMMENT_OR_QUOTE = /"|(?<=^|\s)\/\//g;

/** A `---` fence line without its comment, or undefined for any other line. */
function frontmatterFence(line: string): string | undefined {
  const [head] = line.split('//', 1);
  if (head.trim() !== '---') return undefined;
  if (head === line) return line;
  return /\s$/.test(head) ? head.trimEnd() : undefined;
}

/**
 * Mermaid has no `//` comments, but model-written sources carry them, and
 * both renderers reject or mis-parse them. Removes every `//` that starts a
 * token (the reading `source.replace(/\/\//g, '%%')` gave both renderers)
 * from `//` to the end of its line; a whole-line comment leaves an empty line
 * so line numbers hold. Text is never touched: a `//` glued to what precedes
 * it (`https://x`, `a//b`), anything inside a double-quoted string (which may
 * span lines; a `"` with no later `"` outside the opaque lines is literal, not
 * an opener), and the opaque lines: the YAML frontmatter, `%%` lines, and
 * multi-line `%%{ ... }%%` directives. A comment on a frontmatter fence
 * (`--- // note`) is removed so the fence is the same on every pass. The
 * deliberate consequence: label text with whitespace before `//`
 * (`A->>B: a // b`, `A -- a // b --> B`) reads as a comment, as it did
 * before; quote the label to keep it. Removal, not `%%`: Pele rejects inline
 * `%%` (`A --> B %% note`), while removal works in both renderers.
 */
export function sanitizeMermaidSource(source: string): string {
  const lines = source.split('\n');
  let body = 0;
  const open = frontmatterFence(lines[0]);
  if (open !== undefined) {
    lines[0] = open;
    body = lines.length;
    for (let index = 1; index < lines.length; index++) {
      const close = frontmatterFence(lines[index]);
      if (close === undefined) continue;
      lines[index] = close;
      body = index + 1;
      break;
    }
  }

  const scanned: number[] = [];
  let lastQuoteLine = -1;
  let inDirective = false;
  for (let index = body; index < lines.length; index++) {
    const line = lines[index];
    if (inDirective) {
      inDirective = !line.includes('}%%');
    } else if (/^\s*%%/.test(line)) {
      inDirective = /^\s*%%\{/.test(line) && !line.includes('}%%');
    } else {
      scanned.push(index);
      if (line.includes('"')) lastQuoteLine = index;
    }
  }

  const lastQuote =
    lastQuoteLine < 0 ? -1 : lines[lastQuoteLine].lastIndexOf('"');
  let inQuote = false;
  for (const index of scanned) {
    const line = lines[index];
    for (const token of line.matchAll(COMMENT_OR_QUOTE)) {
      if (token[0] === '"') {
        inQuote =
          !inQuote &&
          (index < lastQuoteLine ||
            (index === lastQuoteLine && token.index < lastQuote));
      } else if (!inQuote) {
        lines[index] = line.slice(0, token.index).trimEnd();
        break;
      }
    }
  }
  return lines.join('\n');
}

/** A diagram that draws, but too large for the cache to remember. */
const OVERSIZED_SVG = Symbol('oversized SVG');

/** The diagram in `palette`; `undefined` when Pele or the theme cannot draw it. */
function renderThemedSvg(
  source: string,
  palette: DiagramPalette
): string | undefined {
  try {
    const { render }: typeof import('pele') = require('pele');
    const { svg } = render(sanitizeMermaidSource(source), {
      ...DIAGRAM_RENDER_OPTIONS,
      fontFamily: SVG_FONT_FAMILY,
    });
    return themeDiagramSvg(svg, palette);
  } catch {
    return undefined;
  }
}

/**
 * {@link renderThemedSvg}, once per `hash` because layout measures every
 * frame. A diagram too large to remember is remembered as
 * {@link OVERSIZED_SVG}, so it is neither drawn inline nor rendered again.
 */
function themedSvg(
  source: string,
  palette: DiagramPalette,
  hash: string
): string | typeof OVERSIZED_SVG | undefined {
  return getOrComputeStaticRenderCache(
    `mermaid-svg|${hash}`,
    (svg: string | typeof OVERSIZED_SVG | undefined) =>
      typeof svg === 'string' ? svg.length : 0,
    () => {
      const svg = renderThemedSvg(source, palette);
      return svg !== undefined &&
        svg.length > MAX_STATIC_RENDER_ENTRY_CHARACTERS
        ? OVERSIZED_SVG
        : svg;
    }
  );
}

/** The diagram as literal SVG in the terminal theme, if it draws inline. */
export function renderMermaidSvg(source: string): string | undefined {
  const palette = getDiagramPalette();
  const svg = themedSvg(source, palette, getHashPrefix(source, palette));
  return typeof svg === 'string' ? svg : undefined;
}

export function writeMermaidImage(source: string): string | null {
  const palette = getDiagramPalette();
  const hash = getHashPrefix(source, palette);
  const mermaidDir = getMermaidDir();
  const svgPath = join(mermaidDir, `${hash}.svg`);

  if (fs.existsSync(svgPath) && fs.statSync(svgPath).size > 0) {
    return svgPath;
  }

  const cached = themedSvg(source, palette, hash);
  // Rendered again only on a disk miss: the file then serves every later call.
  const svg =
    cached === OVERSIZED_SVG ? renderThemedSvg(source, palette) : cached;
  if (svg === undefined) return null;

  // A full disk or a missing directory is transient, so the next call retries
  // instead of remembering the failure. The atomic write stages the image
  // beside its final path, so a write that dies part way is never served as a
  // finished image by the size check above.
  try {
    fs.mkdirSync(mermaidDir, { recursive: true });
    // One attempt, no fsync: this runs on the render path, and the writer's
    // default retries busy-wait up to a second on a cache dir that stays
    // unwritable, which would stall every frame instead of the next call.
    writeFileAtomicSync(svgPath, svg, { fsync: false, timeout: 0 });
    return svgPath;
  } catch {
    return null;
  }
}

export function buildMermaidViewerUrl(source: string): string | null {
  const localPath = writeMermaidImage(source);
  if (localPath) return `file://${localPath}`;
  return null;
}
