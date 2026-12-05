import { buildAgentEffectivenessReportPrompt } from '@factory/droid-core/prompts';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { getAgentEffectivenessReportEntitlement } from '@/commands/agentEffectivenessReportEntitlement';
import { loadAgentEffectivenessToolsForCurrentSession } from '@/commands/agentEffectivenessTools';
import { getAuthErrorMessage } from '@/commands/authHelpers';
import { AGENT_EFFECTIVENESS_REPORT_COMMAND_NAME } from '@/commands/constants';
import {
  SlashCommand,
  CommandResult,
  DeferredPromptResolveContext,
} from '@/commands/types';
import { getEnv } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

function getEscapedTimeframe(rawArgs?: string): string | undefined {
  const timeframe = rawArgs
    ? escapeUserMessageSystemTags(rawArgs).trim()
    : undefined;

  return timeframe || undefined;
}

const resolveAgentEffectivenessReportPrompt = async (
  args: string[],
  context: DeferredPromptResolveContext,
  rawArgs?: string
): Promise<CommandResult> => {
  const { addEphemeralSystemMessage } = context;

  try {
    const isRemovedFlag = (arg: string) =>
      /^['"]?--aggregate(?:=|['"]?$)/.test(arg);
    if (args.some(isRemovedFlag) || rawArgs?.split(/\s+/).some(isRemovedFlag)) {
      addEphemeralSystemMessage('The --aggregate option is not supported.', {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });
      return { handled: true, shouldRunAgent: false };
    }
    const entitlement = await getAgentEffectivenessReportEntitlement();
    const organizationLabel =
      entitlement.organizationName || entitlement.organizationId;
    addEphemeralSystemMessage(
      `Starting agent effectiveness report for: ${organizationLabel}`,
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );
    const messageText = buildAgentEffectivenessReportPrompt({
      entitlement,
      apiBaseUrl: getEnv().apiBaseUrl,
      timeframe: getEscapedTimeframe(rawArgs),
    });
    loadAgentEffectivenessToolsForCurrentSession();
    return { handled: true, shouldRunAgent: true, messageText };
  } catch (error) {
    const message =
      error instanceof Error && error.message === 'AUTH_REQUIRED'
        ? getAuthErrorMessage()
        : 'Agent Effectiveness Report is only available for enabled organizations and org owners/managers.';
    addEphemeralSystemMessage(message, {
      messageType: MessageType.SystemNotification,
      visibility: MessageVisibility.UserOnly,
    });
    return { handled: true, shouldRunAgent: false };
  }
};

// eslint-disable-next-line factory/constants-file-organization
export const agentEffectivenessReportCommand: SlashCommand = {
  name: AGENT_EFFECTIVENESS_REPORT_COMMAND_NAME,
  description:
    'Generate an org-level agent effectiveness report from Factory usage, PRs, and work items',

  // Steer-or-queue (architecture §6): mid-run the dispatch gate resolves the raw
  // text through resolveDeferredPrompt, so execute and the resolver are one and
  // the same prompt builder.
  resolveDeferredPrompt: resolveAgentEffectivenessReportPrompt,
  execute: resolveAgentEffectivenessReportPrompt,
};
