import open from 'open';

import { AutomationTemplateId } from '@factory/common/automations';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo } from '@factory/logging';
import { fetchFeatureFlags, getFlag } from '@factory/runtime/feature-flags';

import { defineCommand } from '@/commands/defineCommand';
import {
  CommandResult,
  DeferredPromptResolveContext,
  SlashCommand,
} from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import {
  ensureSlackConnected,
  getSlackOAuthStartUrl,
} from '@/services/slack/connection';
import { SlackConnectionMessageKey } from '@/services/slack/enums';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

const SLACK_CONNECTION_I18N_KEY: Record<SlackConnectionMessageKey, string> = {
  [SlackConnectionMessageKey.Opening]:
    'commands:slashMessages.setupIncidentResponse.connection.opening',
  [SlackConnectionMessageKey.Connected]:
    'commands:slashMessages.setupIncidentResponse.connection.connected',
  [SlackConnectionMessageKey.AlreadyConnected]:
    'commands:slashMessages.setupIncidentResponse.connection.alreadyConnected',
  [SlackConnectionMessageKey.Timeout]:
    'commands:slashMessages.setupIncidentResponse.connection.timeout',
  [SlackConnectionMessageKey.Error]:
    'commands:slashMessages.setupIncidentResponse.connection.error',
  [SlackConnectionMessageKey.BrowserFailed]:
    'commands:slashMessages.setupIncidentResponse.connection.browserFailed',
};

/**
 * The agent-facing handoff. The incident-response preset lives on the
 * `CreateAutomation` tool (`templateId`), so the command only has to steer
 * the agent to it and to a human-confirmed channel choice.
 */
export function buildIncidentResponseHandoffPrompt(
  extraInstructions?: string
): string {
  const lines = [
    'Set up an incident response Slack automation for me.',
    '',
    `Use CreateAutomation with trigger "slack" and templateId "${AutomationTemplateId.IncidentResponse}". The template presets the name, the prompt, triggerOn ["bot_messages"], and sessionPrivacy "team"; do not write a prompt of your own unless I ask for changes. ListAutomationTemplates shows the preset if you need it.`,
    '',
    'Steps:',
    '1. Have me choose the channel(s) to watch: call CreateAutomation with only trigger "slack", executionLocation "remote", and chooseSlackChannels: true. It opens a channel picker in my terminal, or returns the channel list for you to confirm my choice in text before continuing. Never guess a channel. If the channel I want is not listed, tell me to run /invite for the Factory Slack app in that channel, then choose again.',
    '2. Only ask about a computer or a run-as service account if the create fails without one.',
    '3. Before creating, show me exactly what you are about to create: the name, the channels, that it triggers on bot messages, and that its sessions are team-visible.',
    '4. After creating, tell me how to test it (post a bot message in the channel) and that I can edit it under Automations in the web app.',
  ];
  if (extraInstructions) {
    lines.push('', 'Additional instructions from me:', extraInstructions);
  }
  return lines.join('\n');
}

type IncidentResponseHandoff =
  | { status: 'ready'; prompt: string }
  | { status: 'unavailable'; notice: string };

/**
 * Runs the preconditions and either returns the handoff prompt or, after
 * telling the user why nothing will be created, the notice it showed.
 */
async function prepareIncidentResponseHandoff(
  args: string[],
  context: DeferredPromptResolveContext,
  rawArgs?: string
): Promise<IncidentResponseHandoff> {
  const { addEphemeralSystemMessage: addMessage } = context;
  const t = getI18n().t;

  const unavailable = (notice: string): IncidentResponseHandoff => {
    addMessage(notice, {
      messageType: MessageType.SystemNotification,
      visibility: MessageVisibility.UserOnly,
    });
    return { status: 'unavailable', notice };
  };

  // Fail fast in headless contexts BEFORE running the Slack precondition,
  // which would otherwise launch the user's browser + poll OAuth.
  if (getDroidRuntimeService().isNonInteractiveCLIMode()) {
    return unavailable(
      t('commands:slashMessages.setupIncidentResponse.tuiOnly')
    );
  }

  // The TUI warms feature flags in a detached startup phase, so a command run
  // right after launch could otherwise read the compiled default and send a
  // migrated org down the legacy path. Cheap once warm: returns the cache.
  await fetchFeatureFlags();

  // Slack automations are the only model the CLI can create. Orgs still on
  // the legacy listening-channel model configure incident response from the
  // web app's Slack integration settings instead.
  if (!getFlag(FactoryFeatureFlags.SlackAutomationsMigration)) {
    return unavailable(
      t('commands:slashMessages.setupIncidentResponse.notMigrated')
    );
  }

  const emit = (msg: string) =>
    addMessage(msg, {
      messageType: MessageType.SystemNotification,
      visibility: MessageVisibility.UserOnly,
    });
  const result = await ensureSlackConnected({
    onMessage: (key, vars) => emit(t(SLACK_CONNECTION_I18N_KEY[key], vars)),
    onOpenBrowser: async () => {
      await open(getSlackOAuthStartUrl());
    },
  });

  if (!result.ok) {
    logInfo('[SetupIncidentResponse] Slack precondition failed', {
      reason: result.reason,
    });
    return unavailable(
      t('commands:slashMessages.setupIncidentResponse.slackRequired', {
        reason: result.reason,
      })
    );
  }

  const extraInstructions = escapeUserMessageSystemTags(
    (rawArgs ?? args.join(' ')).trim()
  );
  return {
    status: 'ready',
    prompt: buildIncidentResponseHandoffPrompt(extraInstructions || undefined),
  };
}

export const setupIncidentResponseCommand: SlashCommand = defineCommand({
  name: 'setup-incident-response',
  description: 'Set up incident response for a Slack channel',

  // Steer-or-queue (architecture §6): mid-run the dispatch gate resolves the
  // raw text through resolveDeferredPrompt. Both entry points share the
  // precondition runner; they differ only in how a state-only exit is shaped.
  resolveDeferredPrompt: async (
    args: string[],
    context: DeferredPromptResolveContext,
    rawArgs?: string
  ): Promise<CommandResult> => {
    const handoff = await prepareIncidentResponseHandoff(
      args,
      context,
      rawArgs
    );
    if (handoff.status === 'ready') {
      return {
        handled: true,
        shouldRunAgent: true,
        messageText: handoff.prompt,
      };
    }
    // Deferred hosts treat a handled result without messageText as a failed
    // queued prompt. With shouldRunAgent false the TUI worker stores the
    // command without starting a turn; a host that cannot skip the turn
    // sends the notice instead (same shape as a bare /migrate).
    return {
      handled: true,
      shouldRunAgent: false,
      messageText: handoff.notice,
    };
  },
  execute: async (
    args: string[],
    context: DeferredPromptResolveContext,
    rawArgs?: string
  ): Promise<CommandResult> => {
    const handoff = await prepareIncidentResponseHandoff(
      args,
      context,
      rawArgs
    );
    // The direct path runs the agent on any messageText, so a state-only
    // exit must stay bare here.
    return handoff.status === 'ready'
      ? { handled: true, shouldRunAgent: true, messageText: handoff.prompt }
      : { handled: true, shouldRunAgent: false };
  },
});
