import { SlashCommandName } from '@factory/common/slash-commands';
import {
  analyticsCommandNames,
  droidCommandToolNames,
} from '@factory/droid-core/tools/definitions/cli';

/** CLI-only policy; desktop and web command behavior is unchanged. */
export const CLI_HOSTED_ONLY_COMMANDS = new Set<string>([
  SlashCommandName.Billing,
  SlashCommandName.InstallSlackApp,
  SlashCommandName.SetupIncidentResponse,
]);

export const READINESS_REPORT_COMMAND_NAME = 'readiness-report';
export const AGENT_EFFECTIVENESS_REPORT_COMMAND_NAME =
  'agent-effectiveness-report';

export const READINESS_FIX_COMMAND_NAME = 'readiness-fix';

/**
 * The deferred tools each report run calls, by selector, loaded with the
 * run's prompt so their schemas are sent from the first turn.
 */
export const READINESS_TOOLS = [
  droidCommandToolNames(analyticsCommandNames.readinessStore).id,
];
export const AGENT_EFFECTIVENESS_TOOLS = [
  droidCommandToolNames(analyticsCommandNames.effectivenessUsage).id,
  droidCommandToolNames(analyticsCommandNames.effectivenessRender).id,
];
export const AUTOMATIONS_COMMAND_METRIC = 'automations_command_count';

/**
 * Commands that act only on this machine (its IDE, terminal, configuration,
 * usage and session files) and have no way to reach a droid on another
 * machine. That droid's chat neither suggests nor runs them.
 */
export const REMOTE_DROID_HIDDEN_COMMANDS: readonly string[] = [
  SlashCommandName.Ide,
  SlashCommandName.TerminalSetup,
  SlashCommandName.Statusline,
  SlashCommandName.Hooks,
  SlashCommandName.Droids,
  SlashCommandName.Tree,
  SlashCommandName.Diagnostics,
  SlashCommandName.SettingsDebug,
  SlashCommandName.Stats,
  SlashCommandName.Commands,
  SlashCommandName.Sessions,
  SlashCommandName.Resume,
];

// ---------------------------------------------------------------------------
// Subcommand registry
// ---------------------------------------------------------------------------
// Non-interactive subcommands registered in entrypoints/subcommands.ts.
// `exec` and `daemon` have their own dedicated entrypoints and are routed
// directly by the dispatcher in index.ts — they do not appear here.
// A unit test in index.test.ts verifies this set stays in sync.

export const CLI_SUBCOMMANDS = new Set([
  'computer',
  'doctor',
  'mcp',
  'plugin',
  'search',
  'update',
  'wiki-read',
  'wiki-search',
  'wiki-upload',
]);
