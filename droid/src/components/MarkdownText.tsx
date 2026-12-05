import { Box } from 'ink';
import { useMemo } from 'react';

import { renderMarkdown } from '@/components/renderMarkdown';
import { getThemeEngine } from '@/theme/ThemeEngine';
import { parseMarkdown } from '@/utils/markdown/parser';
import {
  getCurrentDocsRoot,
  getThemedMarkdownConfig,
} from '@/utils/markdown/themedConfig';
import type { MarkdownConfig } from '@/utils/markdown/types';
import {
  createStaticRenderFingerprint,
  getOrComputeStaticRenderCache,
} from '@/utils/staticRenderCache';
import { useStaticRenderCacheScope } from '@/utils/staticRenderCacheContext';

interface MarkdownTextProps {
  children?: string;
  color?: string;
  config?: Partial<MarkdownConfig>;
  maxWidth?: number;
}

export function MarkdownText({
  children,
  color,
  config,
  maxWidth,
}: MarkdownTextProps) {
  const staticCacheScope = useStaticRenderCacheScope();
  const content = children || '';
  const activeThemeName = getThemeEngine().getActiveThemeName();
  const docsRoot = getCurrentDocsRoot();
  const fullConfig = useMemo(
    () => ({
      ...getThemedMarkdownConfig(),
      ...config,
      ...(maxWidth !== undefined && { maxWidth }),
    }),
    [activeThemeName, docsRoot, config, maxWidth]
  );

  const contentFingerprint = useMemo(
    () => createStaticRenderFingerprint(content),
    [content]
  );
  const configFingerprint = useMemo(
    () => createStaticRenderFingerprint({ color, fullConfig }),
    [color, fullConfig]
  );
  const staticScopeKey = staticCacheScope?.scopeKey;

  const parsed = useMemo(() => {
    if (!staticScopeKey) {
      return parseMarkdown(content);
    }
    return getOrComputeStaticRenderCache(
      `${staticScopeKey}|markdown:tree|${contentFingerprint}`,
      content.length,
      () => parseMarkdown(content)
    );
  }, [content, contentFingerprint, staticScopeKey]);
  const renderedElements = useMemo(() => {
    if (!staticScopeKey) {
      return renderMarkdown(parsed, fullConfig, color);
    }
    return getOrComputeStaticRenderCache(
      `${staticScopeKey}|markdown:render|${contentFingerprint}|${configFingerprint}`,
      content.length,
      () => renderMarkdown(parsed, fullConfig, color)
    );
  }, [
    parsed,
    color,
    configFingerprint,
    content.length,
    contentFingerprint,
    fullConfig,
    staticScopeKey,
  ]);

  return <Box flexDirection="column">{renderedElements}</Box>;
}
