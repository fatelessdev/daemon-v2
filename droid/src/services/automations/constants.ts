import { SLACK_INCIDENT_RESPONSE_PROMPT } from '@factory/common/integrations';

import type {
  AutomationScheduleChip,
  AutomationTemplateInput,
  AutomationTemplatePreset,
} from '@/services/automations/types';

/**
 * Templates `CreateAutomation` can apply via `templateId`, mirroring the
 * web's template cards (`CreateAutomationCoreV2` prefills) so a CLI create
 * persists the same doc the web would. Every value is a default the caller
 * can override. `ListAutomationTemplates` renders this registry for the agent.
 */
export const AUTOMATION_TEMPLATE_PRESETS: Readonly<
  Record<AutomationTemplateInput, AutomationTemplatePreset>
> = {
  'incident-response': {
    id: 'incident-response',
    name: 'Incident Response',
    trigger: 'slack',
    description:
      'Watch a Slack incident or alert channel and run a root-cause analysis on each alert posted there, replying in the thread.',
    prompt: SLACK_INCIDENT_RESPONSE_PROMPT,
    // Incident channels are typically alert feeds; triggering on bot posts
    // only avoids spawning a session for every human chat message.
    messageSource: 'bots',
    // Incident RCAs are team-facing: anyone in the channel should be able to
    // open the resulting session.
    sessionPrivacy: 'team',
  },
};

export const AUTOMATION_SCHEDULE_CHIPS: readonly AutomationScheduleChip[] = [
  { label: 'daily', value: 'daily' },
  { label: 'weekly', value: 'weekly' },
  { label: 'monthly', value: 'monthly' },
  { label: 'hourly', value: '0 * * * *' },
  { label: 'custom', value: null },
];

/**
 * Tool note on a local create. Only a standalone `droid daemon` (the desktop
 * app starts one) runs local schedules; a terminal session's in-process daemon
 * does not.
 */
export const LOCAL_AUTOMATION_SCHEDULER_NOTE =
  'It runs on schedule only while the Factory desktop app or `droid daemon` is running on this machine; a droid terminal session alone does not run it. Runs missed while neither is running are caught up with a single run once one starts.';

/** Tool note on a local create on a machine whose daemon skips local schedules. */
export const LOCAL_AUTOMATION_NO_SCHEDULER_NOTE =
  "This machine's daemon does not run local automations, so this one will never run on schedule here.";

/** Model-only guidance that accompanies LOCAL_AUTOMATION_NO_SCHEDULER_NOTE. */
export const LOCAL_AUTOMATION_NO_SCHEDULER_REMINDER =
  'Tell the user this automation will never run on schedule here, and offer to delete it and set up a remote automation (executionLocation="remote") instead.';

/** Tool note when model or reasoningEffort is dropped from a shared-session automation. */
export const SHARED_SESSION_MODEL_IGNORED_NOTE =
  "model and reasoningEffort were ignored: runs use the target session's own model.";
