import { Box, Text } from 'ink';
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import { InlineImageRows, planSvgPlacement } from '@/components/InlineImages';
import { getI18n } from '@/i18n';
import { getThemeEngine } from '@/theme/ThemeEngine';
import {
  displayWidth as getDisplayWidth,
  sliceByDisplayWidth,
} from '@/utils/displayWidth';
import { sanitizeHyperlinkUrl } from '@/utils/hyperlinks';
import {
  detectMermaidDiagramType,
  isTerminalSupportedMermaidType,
} from '@/utils/mermaid/detectDiagramType';
import {
  buildMermaidViewerUrl,
  renderMermaidSvg,
  sanitizeMermaidSource,
} from '@/utils/mermaid/encodeMermaidUrl';
import { DetectedMermaidType } from '@/utils/mermaid/enums';
import { shouldSkipTerminalMermaidRender } from '@/utils/mermaid/shouldSkipTerminalMermaidRender';
import {
  linkSegment,
  renderTerminalLine,
  textSegment,
} from '@/utils/terminalSegments';
import type { GraphicsCapability, InlineImagePlacement } from '@/utils/types';

interface MermaidCodeBlockProps {
  source: string;
  maxWidth?: number;
  showCodeLanguage?: boolean;
  italic?: boolean;
  /** The terminal cell size when the block may draw as an image. */
  imageCells?: GraphicsCapability['cellPixels'];
}

type FallbackReason = 'tooWide' | 'unsupported' | 'renderError';

interface MermaidRenderResult {
  kind: 'ascii' | 'fallback';
  ascii?: string;
  reason?: FallbackReason;
  type: DetectedMermaidType;
}

interface MermaidImage {
  kind: 'image';
  placement: InlineImagePlacement;
  cellPixels: GraphicsCapability['cellPixels'];
}

const ELLIPSIS = '...';

/** Under each diagram: the link to its image, then the image's path. */
const FILE_LINK_ROWS = 2;

function truncateToDisplayWidth(text: string, maxWidth?: number): string {
  if (!maxWidth || maxWidth <= 0 || getDisplayWidth(text) <= maxWidth) {
    return text;
  }

  if (maxWidth <= ELLIPSIS.length) {
    return ELLIPSIS.slice(0, maxWidth);
  }

  const { slice } = sliceByDisplayWidth(text, maxWidth - ELLIPSIS.length);
  return `${slice}${ELLIPSIS}`;
}

function sliceEndByDisplayWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) {
    return '';
  }

  let width = 0;
  let result = '';
  for (const char of Array.from(text).reverse()) {
    const charWidth = getDisplayWidth(char);
    if (width + charWidth > maxWidth) {
      break;
    }

    result = `${char}${result}`;
    width += charWidth;
  }

  return result;
}

function truncatePathToDisplayWidth(text: string, maxWidth?: number): string {
  if (!maxWidth || maxWidth <= 0 || getDisplayWidth(text) <= maxWidth) {
    return text;
  }

  if (maxWidth <= ELLIPSIS.length) {
    return ELLIPSIS.slice(0, maxWidth);
  }

  const separator = text.includes('\\') ? '\\' : '/';
  const basename = text.split(/[\\/]/).at(-1) || text;
  const prefixedBasename = `${ELLIPSIS}${separator}${basename}`;
  if (getDisplayWidth(prefixedBasename) <= maxWidth) {
    return prefixedBasename;
  }

  return `${ELLIPSIS}${sliceEndByDisplayWidth(
    basename,
    maxWidth - ELLIPSIS.length
  )}`;
}

function measureDiagramWidth(diagram: string): number {
  const lines = diagram.split('\n');
  if (lines.length === 0) return 0;
  return Math.max(...lines.map((line) => getDisplayWidth(line)));
}

function renderAsciiOrFallback(
  source: string,
  terminalWidth: number
): MermaidRenderResult {
  const type = detectMermaidDiagramType(source);

  if (!isTerminalSupportedMermaidType(type)) {
    return { kind: 'fallback', reason: 'unsupported', type };
  }

  if (shouldSkipTerminalMermaidRender(source)) {
    return { kind: 'fallback', reason: 'renderError', type };
  }

  const m = COLORS.mermaid;
  try {
    const {
      renderMermaidAscii,
    }: typeof import('beautiful-mermaid') = require('beautiful-mermaid');
    const rendered = renderMermaidAscii(source, {
      useAscii: true,
      paddingX: 1,
      paddingY: 1,
      boxBorderPadding: 0,
      colorMode: 'truecolor',
      theme: {
        fg: m.text,
        border: m.border,
        line: m.line,
        arrow: m.arrow,
        corner: m.corner,
        junction: m.junction,
      },
    });

    if (!rendered) {
      return { kind: 'fallback', reason: 'renderError', type };
    }

    if (measureDiagramWidth(rendered) > terminalWidth) {
      return { kind: 'fallback', reason: 'tooWide', type };
    }

    return { kind: 'ascii', ascii: rendered, type };
  } catch {
    return { kind: 'fallback', reason: 'renderError', type };
  }
}

function getFallbackHelperText(
  reason: FallbackReason,
  type: DetectedMermaidType
): string {
  const t = getI18n().t;
  const modifier = process.platform === 'darwin' ? 'cmd' : 'ctrl';
  return reason === 'tooWide'
    ? t('common:toolDisplay.mermaidFallback.tooWide', { modifier })
    : reason === 'unsupported'
      ? t('common:toolDisplay.mermaidFallback.unsupported', { type, modifier })
      : t('common:toolDisplay.mermaidFallback.renderError', { modifier });
}

/**
 * The image a sanitized Mermaid `source` draws as, fitted to `maxWidth`
 * columns; `undefined` when it draws as text instead: no image cells, a
 * diagram Pele cannot lay out, or one too large to draw readably.
 */
function planMermaidImage({
  source,
  maxWidth,
  imageCells,
}: Pick<MermaidCodeBlockProps, 'source' | 'maxWidth' | 'imageCells'>):
  | MermaidImage
  | undefined {
  if (!imageCells || maxWidth === undefined) return undefined;
  const svg = renderMermaidSvg(source);
  const placement =
    svg === undefined ? undefined : planSvgPlacement(svg, imageCells, maxWidth);
  return placement && { kind: 'image', placement, cellPixels: imageCells };
}

/**
 * The rows {@link MermaidCodeBlock} draws for `rawSource`. Drawn as text, it
 * writes the diagram's image, as drawing the block does, to know whether a
 * link shows.
 */
export function measureMermaidCodeBlockRows({
  source: rawSource,
  maxWidth,
  showCodeLanguage,
  imageCells,
}: Pick<
  MermaidCodeBlockProps,
  'source' | 'maxWidth' | 'showCodeLanguage' | 'imageCells'
>): number {
  const source = sanitizeMermaidSource(rawSource);
  const image = planMermaidImage({ source, maxWidth, imageCells });
  if (image) return (showCodeLanguage ? 1 : 0) + image.placement.rows;
  const result = renderAsciiOrFallback(source, maxWidth || 100);
  const linkRows = buildMermaidViewerUrl(source) ? FILE_LINK_ROWS : 0;
  if (result.kind === 'ascii' && result.ascii) {
    // The diagram fits the width, so its lines never wrap.
    return (
      (showCodeLanguage ? 1 : 0) + result.ascii.split('\n').length + linkRows
    );
  }
  const typeLabel = getI18n().t(
    'common:toolDisplay.mermaidFallback.typeLabel',
    {
      type: result.type,
    }
  );
  const helperText = getFallbackHelperText(
    result.reason ?? 'renderError',
    result.type
  );
  const wrappedRows = (text: string) =>
    maxWidth ? wrapTextToPhysicalRows(text, maxWidth).length : 1;
  // The type label, the helper text, then the image link.
  return wrappedRows(typeLabel) + wrappedRows(helperText) + linkRows;
}

function MermaidFileLink({
  source,
  maxWidth,
  italic,
}: {
  source: string;
  maxWidth?: number;
  italic?: boolean;
}): React.ReactElement | null {
  const { t } = useTranslation('common');
  // Not memoized: the writer already serves a finished image from disk and
  // remembers unrenderable sources, and a memo would also pin a transient
  // write failure for as long as the block stays mounted.
  const url = buildMermaidViewerUrl(source);

  if (!url) return null;

  const localPath = url.startsWith('file://') ? url.slice(7) : null;

  const modifier = process.platform === 'darwin' ? 'cmd' : 'ctrl';
  const sanitizedUrl = sanitizeHyperlinkUrl(url);
  const linkLabel = t('toolDisplay.mermaidFallback.linkLabel', { modifier });
  const link = sanitizedUrl
    ? linkSegment(sanitizedUrl, [textSegment(linkLabel)])
    : null;
  const linkDisplay = link
    ? renderTerminalLine([link], maxWidth ?? getDisplayWidth(linkLabel))
    : truncateToDisplayWidth(sanitizedUrl || url, maxWidth);
  const boundedLocalPath = localPath
    ? truncatePathToDisplayWidth(localPath, maxWidth)
    : null;

  return (
    <Box flexDirection="column">
      <Text color={COLORS.text.info} italic={italic}>
        {linkDisplay}
      </Text>
      {boundedLocalPath ? (
        <Text color={COLORS.text.muted} italic={italic}>
          {boundedLocalPath}
        </Text>
      ) : null}
    </Box>
  );
}

function MermaidFallback({
  source,
  reason,
  type,
  maxWidth,
  italic,
}: {
  source: string;
  reason: FallbackReason;
  type: DetectedMermaidType;
  maxWidth?: number;
  italic?: boolean;
}): React.ReactElement {
  const { t } = useTranslation('common');

  const typeLabel = t('toolDisplay.mermaidFallback.typeLabel', { type });
  const helperText = getFallbackHelperText(reason, type);

  return (
    <Box flexDirection="column" marginTop={0} marginBottom={0} width={maxWidth}>
      <Text color={COLORS.text.muted} italic>
        {typeLabel}
      </Text>
      <Text color={COLORS.text.muted} italic={italic}>
        {helperText}
      </Text>
      <MermaidFileLink source={source} maxWidth={maxWidth} italic={italic} />
    </Box>
  );
}

function MermaidLabel() {
  return (
    <Box>
      {/* eslint-disable-next-line factory/no-untranslated-strings */}
      <Text color={COLORS.text.muted} italic wrap="truncate-end">
        mermaid
      </Text>
    </Box>
  );
}

export function MermaidCodeBlock({
  source: rawSource,
  maxWidth,
  showCodeLanguage,
  italic,
  imageCells,
}: MermaidCodeBlockProps): React.ReactElement {
  const source = useMemo(() => sanitizeMermaidSource(rawSource), [rawSource]);
  const terminalWidth = maxWidth || 100;
  const activeThemeName = getThemeEngine().getActiveThemeName();
  const result = useMemo(
    () =>
      planMermaidImage({ source, maxWidth, imageCells }) ??
      renderAsciiOrFallback(source, terminalWidth),
    [activeThemeName, source, maxWidth, imageCells, terminalWidth]
  );

  if (result.kind === 'image') {
    return (
      <Box flexDirection="column" width={maxWidth}>
        {showCodeLanguage ? <MermaidLabel /> : null}
        <InlineImageRows
          placement={result.placement}
          cellPixels={result.cellPixels}
        />
      </Box>
    );
  }

  if (result.kind === 'ascii' && result.ascii) {
    return (
      <Box
        flexDirection="column"
        marginTop={0}
        marginBottom={0}
        width={maxWidth}
      >
        {showCodeLanguage ? <MermaidLabel /> : null}
        <Box flexDirection="column" width="100%">
          {result.ascii.split('\n').map((line, lineIdx) => {
            // Mermaid's foreground colors use full resets, which would clear inherited italics.
            const displayLine = italic
              ? line.replaceAll('\u001b[0m', '\u001b[39m')
              : line;
            return (
              <Text key={`mermaid-line-${lineIdx}`} italic={italic}>
                {displayLine || ' '}
              </Text>
            );
          })}
        </Box>
        <MermaidFileLink source={source} maxWidth={maxWidth} italic={italic} />
      </Box>
    );
  }

  return (
    <MermaidFallback
      source={source}
      reason={result.reason ?? 'renderError'}
      type={result.type}
      maxWidth={maxWidth}
      italic={italic}
    />
  );
}
