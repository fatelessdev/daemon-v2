import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SKILLS_DIR,
} from '@factory/common/automations';
import { SLACK_INCIDENT_RESPONSE_PROMPT } from '@factory/common/integrations';

import type {
  AutomationScheduleChip,
  AutomationTemplateInput,
  AutomationTemplatePreset,
} from '@/services/automations/types';

import type { AutomationContentSection } from '@factory/common/automations';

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
    triggerOn: ['bot_messages'],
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

/** ReadAutomation note on an automation whose runs happen on its own machine. */
export const OWN_MACHINE_NOTE =
  'Runs on its own machine: only while that machine is awake and the Factory desktop app or a droid daemon is running there. A run due while the machine is asleep or offline starts late, once it is back, and the machine sleeping or Droid restarting during a run can interrupt it.';

/**
 * Model-only guidance on ReadAutomation of an automation that runs on its own
 * machine, when a recent run failed because that machine slept or Droid
 * restarted on it.
 */
export const MACHINE_INTERRUPTION_REMINDER =
  'Recent runs of this automation failed because its machine went to sleep (host_slept) or Droid shut down or updated on it (daemon_restarted) during the run. When the user asks why runs failed, say so. If it keeps happening, offer to recreate the automation as a remote automation on a Factory Environment (CreateAutomation with environmentName), whose runs do not depend on their machine being awake, and say what that costs: a run there cannot reach files, tools, or state that exist only on their machine.';

/**
 * Environment Execute exports to the child processes of an automation run
 * (the run session and the subagents it spawns), and nothing else exports.
 * `droid automation memory` reads them back to find the automation without
 * an argument and to count a script's write as the run's. The droid that
 * started the run travels beside them as `FACTORY_DROID_BINARY`, the
 * variable every droid child-process spawn already honours
 * (`resolveDroidCommand`), so a script invokes the same build. A variable
 * the run has no value for is exported empty, which every reader takes as
 * absent: the child may itself be a droid serving an older run, and must
 * not inherit this run's identity through it.
 */
export const AUTOMATION_RUN_ENV_RUN_SESSION_ID =
  'FACTORY_AUTOMATION_RUN_SESSION_ID';
export const AUTOMATION_RUN_ENV_AUTOMATION_ID = 'FACTORY_AUTOMATION_ID';
export const AUTOMATION_RUN_ENV_AUTOMATION_UUID = 'FACTORY_AUTOMATION_UUID';
/**
 * The directory of the run's own automation, located by Execute the way the
 * run guard locates it (by the run's uuid, or by slug and run session), so
 * the command finds it from a working directory outside the scaffold's
 * project too. Empty when none could be tied to the run.
 */
export const AUTOMATION_RUN_ENV_AUTOMATION_PATH = 'FACTORY_AUTOMATION_PATH';
/** Every run variable, for a child that must see them all set or all cleared. */
export const AUTOMATION_RUN_ENV_NAMES = [
  AUTOMATION_RUN_ENV_RUN_SESSION_ID,
  AUTOMATION_RUN_ENV_AUTOMATION_ID,
  AUTOMATION_RUN_ENV_AUTOMATION_UUID,
  AUTOMATION_RUN_ENV_AUTOMATION_PATH,
] as const;

/** Tool note when model or reasoningEffort is dropped from a shared-session automation. */
export const SHARED_SESSION_MODEL_IGNORED_NOTE =
  "model and reasoningEffort were ignored: runs use the target session's own model.";

/**
 * `reason` of the error the automation API throws when the backend says a
 * memory edit or a run outcome change landed in part
 * (`AUTOMATION_PARTIAL_CHANGE_ERROR_TYPE`): the edit may have been applied,
 * or one of the two run records changed and the other did not. The memory
 * service passes it on as the partial change it is, worded by the backend,
 * so the caller checks before retrying instead of reading it as nothing
 * changed.
 */
export const AUTOMATION_PARTIAL_CHANGE_REASON = 'automation_partial_change';

/**
 * What a caller is told after a change whose outcome this client cannot
 * know: the backend commits an edit before it answers, so a request that
 * failed without the backend's own word on it (no answer, an answer this
 * client could not read, a failure the backend did not explain) may have
 * landed. A memory edit is on one file; a skill operation can span several.
 * The backend's partial change (`AUTOMATION_PARTIAL_CHANGE_REASON`) says in
 * its own words what to check, and gets no note.
 */
export const UNKNOWN_CHANGE_OUTCOME_NOTE: Readonly<
  Record<AutomationContentSection, string>
> = {
  [AUTOMATION_MEMORY_DIR]:
    'The edit may or may not have been applied: read the file back before retrying it, since repeating an append after it landed duplicates the text.',
  [AUTOMATION_SKILLS_DIR]:
    'The operation may or may not have been applied: list the skill and read its files back before retrying it.',
};
