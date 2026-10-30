import { Text, Box } from 'ink';
import React from 'react';

import { COLORS } from '@/components/chat/themedColors';
import { wrapStyledTextToPhysicalRows } from '@/components/chat/wrapText';
import { generateStableKey } from '@/utils/generateStableKey';
import {
  defaultSyntaxConfig,
  SYNTAX_GUTTER_WIDTH,
} from '@/utils/syntaxHighlighter/constants';
import {
  convertHtmlToAnsi,
  detectLanguage,
  getThemedSyntaxConfig,
  highlightCodeString,
} from '@/utils/syntaxHighlighter/highlight';
import type { SyntaxHighlighterConfig } from '@/utils/syntaxHighlighter/types';

function renderLineWithGutter(
  lineNum: number,
  content: string,
  key: string,
  italic?: boolean,
  wrapWidth?: number
): React.ReactElement {
  return (
    <Box key={key} flexDirection="row">
      <Box width={SYNTAX_GUTTER_WIDTH} flexShrink={0}>
        <Text color={COLORS.text.muted} italic={italic}>
          {`${lineNum.toString().padStart(3, ' ')} │ `}
        </Text>
      </Box>
      {wrapWidth === undefined ? (
        <Text wrap="truncate-end" italic={italic}>
          {content}
        </Text>
      ) : (
        <Box flexDirection="column">
          {wrapStyledTextToPhysicalRows(content, wrapWidth).map((row, i) => (
            <Text key={i} wrap="truncate-end" italic={italic}>
              {row}
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}

interface SyntaxHighlighterProps {
  code: string;
  language?: string;
  config?: SyntaxHighlighterConfig;
  italic?: boolean;
  // When set, long gutter lines wrap onto continuation rows of this many
  // columns (gutter excluded) instead of truncating.
  wrapWidth?: number;
}

/**
 * Parse highlighted HTML and render as ANSI-colored single Text lines
 */
function parseHighlightedHtml(
  html: string,
  config: SyntaxHighlighterConfig,
  italic?: boolean,
  wrapWidth?: number
): React.ReactNode {
  const processed = convertHtmlToAnsi(html);
  const lines = processed.split('\n');
  return (
    <Box flexDirection="column">
      {lines.map((line, idx) => {
        const content = line === '' ? ' ' : line;
        if (config.showLineNumbers) {
          return renderLineWithGutter(
            idx + 1,
            content,
            generateStableKey(line || ' ', idx, 'ansi-line'),
            italic,
            wrapWidth
          );
        }
        return (
          <Text
            key={generateStableKey(line || ' ', idx, 'ansi-line')}
            italic={italic}
          >
            {content}
          </Text>
        );
      })}
    </Box>
  );
}

/**
 * Syntax Highlighter React Component
 */
export function SyntaxHighlighter({
  code,
  language,
  config = defaultSyntaxConfig,
  italic,
  wrapWidth,
}: SyntaxHighlighterProps): React.ReactElement {
  // Handle empty code
  if (!code.trim()) {
    return <Text color={COLORS.text.muted}> </Text>;
  }

  // Detect and normalize language
  const detectedLanguage = detectLanguage(language);

  // If no language or unsupported language, return plain text
  if (!detectedLanguage) {
    const lines = code.split('\n');
    return (
      <Box flexDirection="column">
        {lines.map((line, index) => {
          const content = line || ' ';
          if (config.showLineNumbers) {
            return renderLineWithGutter(
              index + 1,
              content,
              generateStableKey(content, index, 'plain-one'),
              italic,
              wrapWidth
            );
          }
          return (
            <Text
              key={generateStableKey(content, index, 'plain-one')}
              italic={italic}
            >
              {content}
            </Text>
          );
        })}
      </Box>
    );
  }

  // Perform syntax highlighting
  const highlightedHtml = highlightCodeString(code, detectedLanguage);

  if (highlightedHtml === code) {
    // Highlighting failed, fall back to plain text
    const lines = code.split('\n');
    return (
      <Box flexDirection="column">
        {lines.map((line, index) => {
          const content = line || ' ';
          if (config.showLineNumbers) {
            return renderLineWithGutter(
              index + 1,
              content,
              generateStableKey(line || ' ', index, 'fallback-one'),
              italic,
              wrapWidth
            );
          }
          return (
            <Text
              key={generateStableKey(line || ' ', index, 'fallback-one')}
              italic={italic}
            >
              {content}
            </Text>
          );
        })}
      </Box>
    );
  }

  return (
    <>{parseHighlightedHtml(highlightedHtml, config, italic, wrapWidth)}</>
  );
}

/**
 * React component wrapper for syntax highlighting
 */
export function highlightCode(
  code: string,
  language?: string,
  config?: SyntaxHighlighterConfig,
  italic?: boolean
): React.ReactNode {
  const effectiveConfig = config ?? getThemedSyntaxConfig();
  return React.createElement(SyntaxHighlighter, {
    code,
    language,
    config: effectiveConfig,
    italic,
  });
}
