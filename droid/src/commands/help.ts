import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { fetchFeatureFlags } from '@factory/runtime/feature-flags';

import { getCommandSession } from '@/commands/_helpers/commandSession';
import { getAgentEffectivenessReportVisibility } from '@/commands/agentEffectivenessReportVisibility';
import { getLocalizedCommandDescription } from '@/commands/commandDescriptions';
import { commandRegistry } from '@/commands/registry';
import { SlashCommand, CommandContext, CommandResult } from '@/commands/types';
import { filterVisibleSlashCommands } from '@/commands/visibility';
import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n/index';
import { PaneKind } from '@/panes/enums';
import { getQueuedAskUserPromptsForSession } from '@/services/AskUserAnswerStore';
import { canViewTokenUsage } from '@/utils/tokenUsageVisibility';

/** A single command row for the Help info pane. */
interface HelpCommandEntry {
  name: string;
  description: string;
}

/**
 * Pure builder: turns the visible, localized command list into the Help pane
 * body rows (one string per visual row, descriptions aligned). Side-effect free
 * so it is unit-testable; the pane border supplies the title/frame.
 */
export function buildHelpLines(commands: HelpCommandEntry[]): string[] {
  const t = getI18n().t;
  const maxLength =
    commands.length > 0
      ? Math.max(...commands.map((cmd) => cmd.name.length))
      : 0;
  const rows = commands.map((cmd) => {
    const padding = ' '.repeat(maxLength - cmd.name.length);
    return `/${cmd.name}${padding} - ${cmd.description}`;
  });
  return [...rows, '', t('commands:help.otherCommands')].flatMap((row) =>
    row.split('\n')
  );
}

// eslint-disable-next-line factory/constants-file-organization
export const helpCommand: SlashCommand = {
  name: 'help',
  description: 'Show available slash commands',

  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const featureFlags = await fetchFeatureFlags();
    const isLinkWorkEnabled =
      featureFlags[FactoryFeatureFlags.LinkWork.statsigName] ??
      FactoryFeatureFlags.LinkWork.defaultValue;
    const isAgentEffectivenessReportFeatureEnabled =
      featureFlags[FactoryFeatureFlags.AdvancedAnalytics.statsigName] ??
      FactoryFeatureFlags.AdvancedAnalytics.defaultValue;
    const isAgentEffectivenessReportVisible =
      isAgentEffectivenessReportFeatureEnabled
        ? await getAgentEffectivenessReportVisibility()
        : false;
    const session = getCommandSession(context);
    const isMissionActive = session.getOrchestratedMissionId() !== null;

    const { deployment, airgapEnabled } = getRuntimeAuthConfig();
    // Get all registered commands, filter by deployment and feature flags, and sort alphabetically
    const commands = filterVisibleSlashCommands(
      commandRegistry.getCommands().map(({ command }) => command),
      {
        deployment,
        airgapEnabled,
        factoryEnv: process.env.FACTORY_ENV,
        isLinkWorkEnabled,
        isAgentEffectivenessReportVisible,
        isMissionActive,
        isTokenUsageVisible: canViewTokenUsage(),
        hasPendingQueuedQuestions: getQueuedAskUserPromptsForSession(
          session.sessionId ?? undefined
        ).some(({ answers }) => !answers),
        isRemoteDroid: context.remoteDroid !== undefined,
      }
    ).sort((a, b) => a.name.localeCompare(b.name));

    const entries: HelpCommandEntry[] = commands.map((cmd) => ({
      name: cmd.name,
      description: getLocalizedCommandDescription(cmd.name, cmd.description),
    }));

    context.openPane?.(PaneKind.Help, { lines: buildHelpLines(entries) });

    return { handled: true, shouldRunAgent: false };
  },
};
