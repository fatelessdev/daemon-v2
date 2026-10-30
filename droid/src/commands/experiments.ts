import {
  ExperimentLedgerCaller,
  ExperimentLedgerOperation,
} from '@factory/common/api/v0/experiments';
import { MetaError } from '@factory/logging/errors';

import { searchExperiments, trackExperimentOperation } from '@/api/experiments';
import { defineCommand } from '@/commands/defineCommand';
import type { SlashCommand } from '@/commands/types';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';
import { displayWidth, padEndByDisplayWidth } from '@/utils/displayWidth';
import { sanitizeInlineText } from '@/utils/sanitizeInlineText';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { Experiment } from '@factory/common/api/v0/experiments';

function emptyStateLines(): string[] {
  const { t } = getI18n();
  return [
    t('common:experiments.emptyHeading'),
    '',
    t('common:experiments.emptyWhat'),
    t('common:experiments.emptyRecord'),
    t('common:experiments.emptyDifference'),
    '',
    t('common:experiments.emptyExamplesHeading'),
    `  • ${t('common:experiments.emptyExampleSkill')}`,
    `  • ${t('common:experiments.emptyExamplePrompt')}`,
    `  • ${t('common:experiments.emptyExamplePerformance')}`,
    '',
    t('common:experiments.emptyStart'),
    t('common:experiments.emptyFree'),
    t('common:experiments.emptyBudget'),
  ];
}

function experimentRows(experiments: Experiment[]): string[] {
  const { t } = getI18n();
  const open = t('common:experiments.open');
  const concluded = t('common:experiments.concluded');
  const statusWidth = Math.max(displayWidth(open), displayWidth(concluded));
  return experiments.map((experiment) => {
    const status = experiment.resultsText === null ? open : concluded;
    // Escape sequences go whole first so their printable parameters do not
    // survive the inline control-character strip.
    const title = sanitizeInlineText(
      sanitizeTerminalDisplayText(experiment.title, { stripSgr: true })
    );
    return `${experiment.createdAt.slice(0, 10)}  ${padEndByDisplayWidth(status, statusWidth)}  ${title}`;
  });
}

/**
 * Body of the /experiments pane: the user's own experiments, newest first,
 * or an explainer when there are none. Throws when the list cannot load.
 */
export async function loadExperimentsLines(): Promise<string[]> {
  const result = await trackExperimentOperation(
    ExperimentLedgerCaller.SlashCommand,
    ExperimentLedgerOperation.Search,
    () =>
      searchExperiments(
        { scope: 'mine' },
        { surface: ExperimentLedgerCaller.SlashCommand }
      )
  );
  if (!result.ok) {
    throw new MetaError('Could not list experiments', {
      code: result.code,
      statusCode: result.status,
    });
  }
  const { experiments, nextCursor } = result.data;
  if (experiments.length === 0) {
    return emptyStateLines();
  }
  const rows = experimentRows(experiments);
  if (nextCursor === null) {
    return rows;
  }
  return [
    ...rows,
    '',
    getI18n().t('common:experiments.more', { shown: experiments.length }),
  ];
}

/**
 * Lists the user's own experiments. Registered only after tool hydration
 * confirms the experiment_ledger flag.
 */
export const experimentsCommand: SlashCommand = defineCommand({
  name: 'experiments',
  description: 'List your experiments',
  execute: (_args, context) => {
    context.openPane?.(PaneKind.Experiments, undefined);
    return { handled: true, shouldRunAgent: false };
  },
});
