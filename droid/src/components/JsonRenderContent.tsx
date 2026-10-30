import { Box } from 'ink';
import { useMemo } from 'react';

import {
  parseJsonRenderTags,
  SEGMENT_TYPE,
  VISUALIZATION_TAG_CLOSE,
  VISUALIZATION_TAG_OPEN,
} from '@factory/utils/jsonRender';

import { JsonRenderBlock } from '@/components/JsonRenderBlock';
import { MarkdownText } from '@/components/MarkdownText';

interface JsonRenderContentProps {
  children: string;
  color?: string;
  maxWidth?: number;
}

/**
 * Renders assistant message content that may contain <json-render> tags
 * interleaved with markdown text.
 */
export function JsonRenderContent({
  children,
  color,
  maxWidth,
}: JsonRenderContentProps) {
  const segments = useMemo(() => {
    // The terminal cannot run visualization fragments, so they print as written.
    const raw = parseJsonRenderTags(children).map((seg) => {
      if (seg.type === SEGMENT_TYPE.VISUALIZATION) {
        return {
          type: SEGMENT_TYPE.TEXT,
          content: `${VISUALIZATION_TAG_OPEN}${seg.html}${VISUALIZATION_TAG_CLOSE}`,
        } as const;
      }
      if (seg.type === SEGMENT_TYPE.VISUALIZATION_PENDING) {
        return {
          type: SEGMENT_TYPE.TEXT,
          content: `${VISUALIZATION_TAG_OPEN}${seg.partialHtml}`,
        } as const;
      }
      return seg;
    });
    return raw.map((seg, i) => {
      if (seg.type !== SEGMENT_TYPE.TEXT) return seg;
      let text = seg.content;
      // Trim excess blank lines adjacent to json-render blocks
      if (i > 0) text = text.replace(/^\n{2,}/, '\n');
      if (i < raw.length - 1) text = text.replace(/\n{2,}$/, '\n');
      return { ...seg, content: text };
    });
  }, [children]);

  return (
    <Box flexDirection="column">
      {segments.map((segment, index) => {
        if (segment.type === SEGMENT_TYPE.TEXT) {
          return (
            <MarkdownText
              key={`text-${index}`}
              color={color}
              maxWidth={maxWidth}
            >
              {segment.content}
            </MarkdownText>
          );
        }
        if (segment.type !== SEGMENT_TYPE.JSON_RENDER) {
          return null;
        }
        return (
          <JsonRenderBlock
            key={`chart-${index}`}
            spec={segment.spec}
            maxWidth={maxWidth}
          />
        );
      })}
    </Box>
  );
}
