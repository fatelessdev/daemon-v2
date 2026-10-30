import chalk from 'chalk';

import { calculateFactoryTokenUsage } from '@factory/utils/usage';

import { SlashCommand, CommandContext, CommandResult } from '@/commands/types';
import { getI18n } from '@/i18n';
import { getTuiModelConfig } from '@/models/config';
import { PaneKind } from '@/panes/enums';
import { getSessionService } from '@/services/SessionService';
import { getSessionTokenUsage } from '@/utils/getSessionTokenUsage';
import { formatCompactNumber } from '@/utils/tokenFormatting';
import { canViewTokenUsage } from '@/utils/tokenUsageVisibility';

/** Structured input the CostPane body is built from. */
interface CostPaneData {
  /** Whether Factory Standard Credits are visible (enterprise tiers only). */
  canView: boolean;
  /** Pre-formatted credit estimate; present only when {@link canView}. */
  estimateTokens?: string;
}

/**
 * Pure builder for the CostPane body. Non-enterprise users still get a pane,
 * but only the billing-note guidance (the credit figure stays hidden).
 */
export function buildCostLines(data: CostPaneData): string[] {
  const t = getI18n().t;
  if (!data.canView) {
    return [chalk.gray(t('common:cost.billingNote'))];
  }
  return [
    `${chalk.bold(t('common:cost.factoryCreditsLabel'))} ${data.estimateTokens ?? ''} ${t('common:cost.approxSuffix')}`,
    '',
    chalk.gray(t('common:cost.billingNote')),
  ];
}

// eslint-disable-next-line factory/constants-file-organization
export const costCommand: SlashCommand = {
  name: 'cost',
  description: 'Show usage statistics for the current session',

  execute: (_args: string[], context: CommandContext): CommandResult => {
    if (!canViewTokenUsage()) {
      context.openPane?.(PaneKind.Cost, {
        lines: buildCostLines({ canView: false }),
      });
      return { handled: true };
    }

    // Get token usage from SSM (daemon flow) with SessionService fallback
    const tokenUsage = getSessionTokenUsage();

    const modelConfig = getTuiModelConfig(getSessionService().getModel());
    const factoryCreditUsageEstimate =
      tokenUsage.factoryCredits && tokenUsage.factoryCredits > 0
        ? tokenUsage.factoryCredits
        : modelConfig.modelId
          ? calculateFactoryTokenUsage({
              model: modelConfig.modelId,
              inputTokens: tokenUsage.inputTokens,
              cacheCreationInputTokens: tokenUsage.cacheCreationTokens,
              cacheReadInputTokens: tokenUsage.cacheReadTokens,
              outputTokens: tokenUsage.outputTokens,
            })
          : 0;

    const estimateTokens = formatCompactNumber(factoryCreditUsageEstimate);

    context.openPane?.(PaneKind.Cost, {
      lines: buildCostLines({ canView: true, estimateTokens }),
    });

    return { handled: true };
  },
};
