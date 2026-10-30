import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ToolExecutionErrorType } from '@factory/common/session';
import {
  buildAgentEffectivenessReportMetrics,
  buildDailyAgentEffectivenessTokenEfficiencyTrend,
  renderAgentEffectivenessHtmlReport,
} from '@factory/droid-core/agent-effectiveness-report';
import { renderAgentEffectivenessReportInputSchema } from '@factory/droid-core/tools/definitions/schema';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { SandboxOperationType } from '@factory/droid-sdk-core/protocol/droid';
import { logException } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';

import { enforceSandboxFileAccess } from '@/sandbox/sandboxGuard';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  RenderAgentEffectivenessReportInput,
  RenderAgentEffectivenessReportOutput,
} from '@factory/droid-core/tools/definitions/schema';

const REQUIRED_HTML_MARKERS = [
  '<style>',
  '<script>',
  'metric-grid',
  'summary-grid',
  'distribution-grid',
  'distribution-plot',
  'chart-point',
  'chart-tooltip',
  'table-pagination',
  'repo-list',
  'gap-note',
  'Token spend / net LOC over time',
  'line-chart',
  'Breakdown by user',
];

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function inclusiveDayCount(startDate: string, endDate: string): number {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    throw new MetaError('Invalid report date range', {
      startDate,
      endDate,
    });
  }

  return Math.floor((end - start) / MS_PER_DAY) + 1;
}

function countTrendPoints(html: string): number {
  return (
    html.match(/\sdata-trend-point-date="\d{4}-\d{2}-\d{2}"/g)?.length ?? 0
  );
}

function formatMetaErrorMetadata(error: unknown): string {
  if (!(error instanceof MetaError) || !error.metadata) {
    return '';
  }
  try {
    const entries = Object.entries(error.metadata).filter(
      ([, value]) => value !== undefined
    );
    if (entries.length === 0) {
      return '';
    }
    const serializable = Object.fromEntries(
      entries.map(([key, value]) => [
        key,
        value instanceof Error ? value.message : value,
      ])
    );
    return ` (${JSON.stringify(serializable)})`;
  } catch {
    return '';
  }
}

function validateHtml(html: string, expectedTrendPointCount: number): number {
  const missingMarkers = REQUIRED_HTML_MARKERS.filter(
    (marker) => !html.includes(marker)
  );
  if (!/<(?:polyline|path)\b/.test(html)) {
    missingMarkers.push('SVG polyline/path');
  }

  const trendPointCount = countTrendPoints(html);
  if (trendPointCount !== expectedTrendPointCount) {
    throw new MetaError('Report HTML validation failed', {
      errorMessage: `Expected ${expectedTrendPointCount} trend-points (one per calendar day, parsed from data-trend-point-date attribute), but the rendered HTML contains ${trendPointCount}.`,
      count: expectedTrendPointCount,
      currentCount: trendPointCount,
    });
  }

  if (missingMarkers.length > 0) {
    throw new MetaError('Report HTML validation failed', {
      errorMessage: `Missing HTML markers: ${missingMarkers.join(', ')}`,
    });
  }

  return trendPointCount;
}

function reportFilename(startDate: string, endDate: string): string {
  return `agent-effectiveness-report-${startDate}-to-${endDate}.html`;
}

export class RenderAgentEffectivenessReportCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  RenderAgentEffectivenessReportOutput,
  never,
  RenderAgentEffectivenessReportInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: RenderAgentEffectivenessReportInput
  ): AsyncGenerator<DraftToolFeedback<RenderAgentEffectivenessReportOutput>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    try {
      // Dispatch validates without transforming; parse here to apply the
      // schema's array and option defaults that the report builders rely on.
      const input = renderAgentEffectivenessReportInputSchema.parse(parameters);
      const expectedDayCount = inclusiveDayCount(
        input.request.startDate,
        input.request.endDate
      );
      if (input.dailyUsageRows.length !== expectedDayCount) {
        throw new MetaError('Daily usage row count does not match date range', {
          count: expectedDayCount,
          currentCount: input.dailyUsageRows.length,
        });
      }

      const metrics = buildAgentEffectivenessReportMetrics(
        input.request,
        input.codingUsage,
        input.totalUsage
      );
      const tokenEfficiencyTrend =
        buildDailyAgentEffectivenessTokenEfficiencyTrend({
          startDate: input.request.startDate,
          endDate: input.request.endDate,
          dailyUsageRows: input.dailyUsageRows,
          pullRequests: input.request.pullRequests,
          workItems: input.request.workItems,
          identityAliases: input.request.identityAliases,
        });
      const html = renderAgentEffectivenessHtmlReport(metrics, {
        tokenEfficiencyTrend,
      });
      const trendPointCount = validateHtml(html, expectedDayCount);

      const outputDirectory = join(tmpdir(), 'agent-effectiveness-report');
      const filename = reportFilename(
        parameters.request.startDate,
        parameters.request.endDate
      );
      const path = join(outputDirectory, filename);

      // Gate the exact report file (mirrors ExitSpecMode, whose executor
      // mkdirs the parent ungated). "Allow always" persists dirname(path) =
      // outputDirectory, which already covers the recursive mkdir, so gating
      // the file keeps every grant option tightly scoped and honors deny
      // rules anchored inside the directory.
      const sandboxDenial = await enforceSandboxFileAccess(
        path,
        SandboxOperationType.Write,
        {
          toolCallId:
            dependencies.toolCallId ?? 'render-agent-effectiveness-report',
          toolName: 'render_agent_effectiveness_report',
          toolInput: { request: parameters.request },
          requestPermissionFn: dependencies.requestPermissionFn,
        }
      );
      if (sandboxDenial) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.ToolInternalError,
          llmError: sandboxDenial,
          userError: sandboxDenial,
        };
        return;
      }

      await mkdir(outputDirectory, { recursive: true });
      await writeFile(path, html, 'utf8');

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: {
          filename,
          path,
          fileUrl: pathToFileURL(path).href,
          trendPointCount,
          message: `Saved Agent Effectiveness HTML report to ${path}`,
        },
      };
    } catch (error) {
      logException(error, '[Tool] Failed to render agent effectiveness report');

      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      const metadataSuffix = formatMetaErrorMetadata(error);
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `Failed to render agent effectiveness report: ${errorMessage}${metadataSuffix}`,
        userError: `Failed to render agent effectiveness report: ${errorMessage}${metadataSuffix}`,
      };
    }
  }
}
