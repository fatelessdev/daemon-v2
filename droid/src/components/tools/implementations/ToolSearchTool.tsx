import { Box, Text } from 'ink';

import { findToolSearchSelectLoadedLines } from '@factory/droid-core/tools/definitions';
import { toolResultDisplayText } from '@factory/utils/messages';

import { COLORS } from '@/components/chat/themedColors';
import { DefaultTool } from '@/components/tools/implementations/DefaultTool';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import type { ToolResultContent } from '@/hooks/types';

interface ToolSearchResultSummary {
  firstLine: string;
  detailLines: string[];
  summaryLine: string;
}

class ToolSearchToolRenderer {
  renderSummary({ result, isError, contentWidth }: ToolComponentProps) {
    const resultString = toolResultDisplayText(result) || '';
    const summary = isError
      ? this.getSummaryFromText(resultString)
      : this.getSummaryFromToolSearchResult(resultString);

    if (!summary) {
      return DefaultTool.renderDetailedView?.({
        result,
        isError,
        contentWidth,
        input: {},
      });
    }

    return (
      <Box flexDirection="column">
        <Text color={isError ? COLORS.error : COLORS.text.muted}>
          ↳ {summary.firstLine}
        </Text>
        {summary.detailLines.map((line, index) => (
          <Text key={`${index}:${line}`} color={COLORS.text.muted}>
            {'  '}
            {line}
          </Text>
        ))}
      </Box>
    );
  }

  getSummaryLine(
    input: Record<string, unknown>,
    result: ToolResultContent,
    isError: boolean
  ): string {
    if (isError) {
      return DefaultTool.getSummaryLine(input, result, isError);
    }

    const resultString = toolResultDisplayText(result) || '';
    return (
      this.getSummaryFromToolSearchResult(resultString)?.summaryLine ||
      DefaultTool.getSummaryLine(input, result, isError)
    );
  }

  private getSummaryFromToolSearchResult(
    result: string
  ): ToolSearchResultSummary | null {
    const loadedLines = findToolSearchSelectLoadedLines(result);
    const toolNames = Array.from(result.matchAll(/^Tool:\s*(.+)$/gm)).map(
      (match) => match[1]?.trim()
    );
    const notFoundMatch = result.match(/^Not found:.*$/m);
    const lines: string[] = [];

    if (loadedLines.length > 0) {
      lines.push(...loadedLines);
      lines.push(...toolNames.filter(Boolean).map((name) => `Tool: ${name}`));
    }

    if (notFoundMatch) {
      lines.push(notFoundMatch[0]);
    }

    return this.getSummaryFromLines(lines);
  }

  private getSummaryFromText(result: string): ToolSearchResultSummary | null {
    return result ? this.getSummaryFromLines(result.split('\n')) : null;
  }

  private getSummaryFromLines(lines: string[]): ToolSearchResultSummary | null {
    if (lines.length === 0) {
      return null;
    }

    return {
      firstLine: lines[0] ?? '',
      detailLines: lines.slice(1),
      summaryLine: lines.join(' '),
    };
  }
}

const renderer = new ToolSearchToolRenderer();

// eslint-disable-next-line factory/constants-file-organization
export const ToolSearchTool: ToolComponent = {
  ...DefaultTool,
  renderResult: (props) => renderer.renderSummary(props),
  renderDetailedView: (props) => renderer.renderSummary(props),
  getSummaryLine: (input, result, isError) =>
    renderer.getSummaryLine(input, result, isError),
};
