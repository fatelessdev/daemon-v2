import { logException } from '@factory/logging';
import {
  isDiagnosticIssue,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';

import type {
  SlashCommand,
  CommandContext,
  CommandResult,
} from '@/commands/types';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';
import { getDiagnosticsService } from '@/services/diagnostics/DiagnosticsService';
import {
  renderWrappedTerminalRows,
  textSegment,
} from '@/utils/terminalSegments';

const MAX_DISPLAYED_ISSUES = 10;

/** Title for the DiagnosticsPane (pluralized on the issue count). */
export function buildDiagnosticsTitle(count: number): string {
  const t = getI18n().t;
  return count !== 1
    ? t('common:diagnostics.title_other', { count })
    : t('common:diagnostics.title', { count });
}

/**
 * Pure builder for the DiagnosticsPane body, capped at
 * {@link MAX_DISPLAYED_ISSUES} with a localized "+N more" trailer. When a
 * width is provided, each logical line expands into as many display rows as
 * needed so paths and errors remain readable.
 */
function getDiagnosticIssues(
  results: readonly DiagnosticResult[]
): DiagnosticResult[] {
  return results.filter(isDiagnosticIssue);
}

export function buildDiagnosticsLines(
  results: DiagnosticResult[],
  maxWidth?: number
): string[] {
  const t = getI18n().t;
  const lines: string[] = [];

  if (results.length === 0) {
    lines.push(t('common:diagnostics.noFailures'));
  } else {
    const displayed = results.slice(0, MAX_DISPLAYED_ISSUES);
    const remaining = results.length - displayed.length;
    lines.push(
      ...displayed.map(
        (result, index) =>
          `${index + 1}. ${result.label} | ${result.detail ?? result.status}`
      )
    );

    if (remaining > 0) {
      lines.push(
        '',
        remaining !== 1
          ? t('common:diagnostics.moreIssues_other', { count: remaining })
          : t('common:diagnostics.moreIssues_one', { count: remaining })
      );
    }
  }

  return maxWidth === undefined
    ? lines
    : lines.flatMap((line) =>
        renderWrappedTerminalRows([textSegment(line)], maxWidth)
      );
}

/**
 * Row count {@link buildDiagnosticsLines} produces for `results`. When
 * `maxWidth` is set, this includes the display rows created by wrapping.
 */
export function countDiagnosticsLines(
  results: DiagnosticResult[],
  maxWidth?: number
): number {
  if (maxWidth !== undefined) {
    return buildDiagnosticsLines(results, maxWidth).length;
  }
  if (results.length === 0) {
    return 1;
  }
  const displayed = Math.min(results.length, MAX_DISPLAYED_ISSUES);
  const remaining = results.length - displayed;
  return displayed + (remaining > 0 ? 2 : 0);
}

// eslint-disable-next-line factory/constants-file-organization
export const diagnosticsCommand: SlashCommand = {
  name: 'diagnostics',
  description: 'Show configuration diagnostic issues',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    try {
      const service = getDiagnosticsService();
      await service.refresh();

      const { results } = service.getState();
      context.openPane?.(PaneKind.Diagnostics, {
        results: getDiagnosticIssues(results),
      });

      return { handled: true, shouldRunAgent: false };
    } catch (error) {
      logException(error, 'Error executing diagnostics command');
      context.receipt?.(
        getI18n().t('commands:slashMessages.diagnostics.failed')
      );
      return { handled: true, shouldRunAgent: false };
    }
  },
};
