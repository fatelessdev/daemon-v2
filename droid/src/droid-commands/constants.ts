import { CompressTrigger } from '@/core/enums';
import type { DroidCommandGroup } from '@/droid-commands/types';

/**
 * The flag that asks for a command's result as JSON. Reserved on every
 * command, so no input field can collide with it.
 */
export const JSON_OPTION = 'json';

/** The most choices an unanswered ask lists for the caller. */
export const INPUT_REQUIRED_ROW_LIMIT = 100;

export const DROID_COMMAND_GROUPS: readonly DroidCommandGroup[] = [
  {
    name: 'evals',
    description: 'Run evaluations and manage their datasets and presets',
    flag: (flags) => flags.AutoEvalPipeline,
    subgroups: {
      runs: 'List, read, and submit evaluation runs',
      datasets:
        'List, read, check out, review, import, and publish evaluation dataset versions',
      presets: 'List and save evaluation presets',
    },
    load: async () => (await import('@/droid-commands/evals')).EVAL_COMMANDS,
  },
  {
    name: 'computer',
    subgroups: {
      'service-accounts': "List the organization's service accounts",
    },
    load: async () =>
      (await import('@/droid-commands/computers')).COMPUTER_COMMANDS,
  },
  {
    name: 'work-item',
    description: 'Link this session to the work item it contributes to',
    flag: (flags) => flags.LinkWork,
    load: async () =>
      (await import('@/droid-commands/work-item')).WORK_ITEM_COMMANDS,
  },
  {
    name: 'loop',
    description: "Schedule and manage a session's recurring prompts",
    load: async () => (await import('@/droid-commands/loop')).LOOP_COMMANDS,
  },
  {
    name: 'session',
    description: "Manage this session's context",
    arm: CompressTrigger.Model,
    load: async () =>
      (await import('@/droid-commands/session')).SESSION_COMMANDS,
  },
  {
    name: 'analytics',
    description: 'Agent Effectiveness and Agent Readiness reports',
    subgroups: {
      effectiveness:
        'Fetch Factory usage and render the Agent Effectiveness report',
      readiness: 'Store an Agent Readiness report',
    },
    load: async () =>
      (await import('@/droid-commands/analytics')).ANALYTICS_COMMANDS,
  },
];
