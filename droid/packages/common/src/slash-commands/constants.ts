import { SlashCommandCategory, SlashCommandName } from './enums';

import type { SharedSlashCommandMetadata } from './types';

export const ALL_SLASH_COMMAND_NAMES: readonly SlashCommandName[] =
  Object.values(SlashCommandName);

/**
 * The canonical metadata table for every first-party slash command.
 *
 * Typing this as `Record<SlashCommandName, SharedSlashCommandMetadata>`
 * is the parity contract: adding a value to `SlashCommandName` without
 * adding a metadata entry here is a compile error in `@factory/common`
 * itself, and callers can read optional fields like `aliasOf` and
 * `envGated` without any per-call widening.
 */
export const SLASH_COMMAND_METADATA: Record<
  SlashCommandName,
  SharedSlashCommandMetadata
> = {
  [SlashCommandName.Account]: {
    name: SlashCommandName.Account,
    description: 'Open account settings',
    category: SlashCommandCategory.Navigation,
  },
  [SlashCommandName.AgentEffectivenessReport]: {
    name: SlashCommandName.AgentEffectivenessReport,
    description:
      'Generate an org-level agent effectiveness report from Factory usage, PRs, and work items',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.Answer]: {
    name: SlashCommandName.Answer,
    description: 'Answer pending questions',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Archive]: {
    name: SlashCommandName.Archive,
    description:
      'Archive the current session (continuing it or restoring from /sessions brings it back)',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Automations]: {
    name: SlashCommandName.Automations,
    description: 'Manage local scheduled automations',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.Billing]: {
    name: SlashCommandName.Billing,
    description: 'Open billing settings',
    category: SlashCommandCategory.Navigation,
  },
  [SlashCommandName.Btw]: {
    name: SlashCommandName.Btw,
    description: 'Ask in Side Chat without polluting the main transcript',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Bug]: {
    name: SlashCommandName.Bug,
    description: 'Report a bug',
    category: SlashCommandCategory.Meta,
  },
  [SlashCommandName.Cd]: {
    name: SlashCommandName.Cd,
    description: 'Alias for /cwd',
    category: SlashCommandCategory.Config,
    aliasOf: SlashCommandName.Cwd,
  },
  [SlashCommandName.Clear]: {
    name: SlashCommandName.Clear,
    description: 'Alias for /new',
    category: SlashCommandCategory.Session,
    aliasOf: SlashCommandName.New,
  },
  [SlashCommandName.Commands]: {
    name: SlashCommandName.Commands,
    description: 'Manage custom slash commands',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Compact]: {
    name: SlashCommandName.Compact,
    description: 'Compact the current session',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Compress]: {
    name: SlashCommandName.Compress,
    description: 'Alias for /compact',
    category: SlashCommandCategory.Session,
    aliasOf: SlashCommandName.Compact,
  },
  [SlashCommandName.Connectors]: {
    name: SlashCommandName.Connectors,
    description: 'Manage connectors and MCP servers',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Context]: {
    name: SlashCommandName.Context,
    description: 'Show context window usage breakdown',
    category: SlashCommandCategory.Diagnostics,
  },
  [SlashCommandName.Copy]: {
    name: SlashCommandName.Copy,
    description: 'Copy the last assistant message to clipboard',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Cost]: {
    name: SlashCommandName.Cost,
    description: 'Show token usage and cost details',
    category: SlashCommandCategory.Diagnostics,
  },
  [SlashCommandName.CreateSkill]: {
    name: SlashCommandName.CreateSkill,
    description: 'Create a new skill from the current conversation',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.Cwd]: {
    name: SlashCommandName.Cwd,
    description: 'Change the working directory',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Diagnostics]: {
    name: SlashCommandName.Diagnostics,
    description: 'Open the diagnostics menu',
    category: SlashCommandCategory.Diagnostics,
  },
  [SlashCommandName.Droids]: {
    name: SlashCommandName.Droids,
    description: 'Open the droids menu',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Exit]: {
    name: SlashCommandName.Exit,
    description: 'Alias for /quit',
    category: SlashCommandCategory.Meta,
    aliasOf: SlashCommandName.Quit,
  },
  [SlashCommandName.Fast]: {
    name: SlashCommandName.Fast,
    description:
      'Enable fast mode for the current model (/fast off to disable)',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Favorite]: {
    name: SlashCommandName.Favorite,
    description: 'Alias for /pin',
    category: SlashCommandCategory.Session,
    aliasOf: SlashCommandName.Pin,
  },
  [SlashCommandName.Fork]: {
    name: SlashCommandName.Fork,
    description: 'Fork this session into a new independent session',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Help]: {
    name: SlashCommandName.Help,
    description: 'Open help modal with keyboard shortcuts and tips',
    category: SlashCommandCategory.Meta,
  },
  [SlashCommandName.Handoff]: {
    name: SlashCommandName.Handoff,
    description: 'Start a new session with a summary of this conversation',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Hooks]: {
    name: SlashCommandName.Hooks,
    description: 'Manage hooks',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Ide]: {
    name: SlashCommandName.Ide,
    description: 'Manage IDE integration',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.InstallSlackApp]: {
    name: SlashCommandName.InstallSlackApp,
    description: 'Install the Factory Slack app',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.Language]: {
    name: SlashCommandName.Language,
    description: 'Choose interface language',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Limits]: {
    name: SlashCommandName.Limits,
    description: 'Show credit rate limits and usage',
    category: SlashCommandCategory.Diagnostics,
  },
  [SlashCommandName.LinkWork]: {
    name: SlashCommandName.LinkWork,
    description:
      'Link this session to a work item for cost tracking (/link-work <url> | clear)',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Login]: {
    name: SlashCommandName.Login,
    description: 'Sign in',
    category: SlashCommandCategory.Meta,
  },
  [SlashCommandName.Logout]: {
    name: SlashCommandName.Logout,
    description: 'Sign out',
    category: SlashCommandCategory.Meta,
  },
  [SlashCommandName.Loop]: {
    name: SlashCommandName.Loop,
    description: 'Configure or run the agent loop',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.Mcp]: {
    name: SlashCommandName.Mcp,
    description: 'Open MCP settings',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Missions]: {
    name: SlashCommandName.Missions,
    description: 'Open the missions picker',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.Model]: {
    name: SlashCommandName.Model,
    description: 'Open model selector',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.New]: {
    name: SlashCommandName.New,
    description: 'Start a new session',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Pin]: {
    name: SlashCommandName.Pin,
    description: 'Toggle pin on the current session',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Plugins]: {
    name: SlashCommandName.Plugins,
    description: 'Open plugins settings',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Quit]: {
    name: SlashCommandName.Quit,
    description: 'Quit the CLI',
    category: SlashCommandCategory.Meta,
  },
  [SlashCommandName.ReadinessFix]: {
    name: SlashCommandName.ReadinessFix,
    description: 'Apply readiness fixes',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.ReadinessReport]: {
    name: SlashCommandName.ReadinessReport,
    description: 'Generate a readiness report',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.Rename]: {
    name: SlashCommandName.Rename,
    description: 'Rename the current session',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Resume]: {
    name: SlashCommandName.Resume,
    description: 'Alias for /sessions',
    category: SlashCommandCategory.Navigation,
    aliasOf: SlashCommandName.Sessions,
  },
  [SlashCommandName.Review]: {
    name: SlashCommandName.Review,
    description: 'Run a code review on the current changes',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.RewindConversation]: {
    name: SlashCommandName.RewindConversation,
    description: 'Rewind the conversation to an earlier point',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Sessions]: {
    name: SlashCommandName.Sessions,
    description: 'List recent sessions, or resume one by id',
    category: SlashCommandCategory.Navigation,
  },
  [SlashCommandName.Settings]: {
    name: SlashCommandName.Settings,
    description: 'Open settings',
    category: SlashCommandCategory.Navigation,
  },
  [SlashCommandName.SettingsDebug]: {
    name: SlashCommandName.SettingsDebug,
    description: 'Open settings debug menu',
    category: SlashCommandCategory.Diagnostics,
    envGated: 'non-production',
  },
  [SlashCommandName.SetupIncidentResponse]: {
    name: SlashCommandName.SetupIncidentResponse,
    description: 'Set up incident response for a Slack channel',
    category: SlashCommandCategory.Tools,
  },
  [SlashCommandName.Share]: {
    name: SlashCommandName.Share,
    description: 'Share this session with your organization',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Side]: {
    name: SlashCommandName.Side,
    description: 'Ask in Side Chat without polluting the main transcript',
    category: SlashCommandCategory.Session,
    aliasOf: SlashCommandName.Btw,
  },
  [SlashCommandName.Skills]: {
    name: SlashCommandName.Skills,
    description: 'Open skills settings',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Stats]: {
    name: SlashCommandName.Stats,
    description: 'Show your Droid usage statistics',
    category: SlashCommandCategory.Diagnostics,
  },
  [SlashCommandName.Status]: {
    name: SlashCommandName.Status,
    description: 'Show session status',
    category: SlashCommandCategory.Diagnostics,
  },
  [SlashCommandName.Statusline]: {
    name: SlashCommandName.Statusline,
    description: 'Configure the status line',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.TerminalSetup]: {
    name: SlashCommandName.TerminalSetup,
    description: 'Configure terminal integration',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Themes]: {
    name: SlashCommandName.Themes,
    description: 'Choose a color theme',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Tree]: {
    name: SlashCommandName.Tree,
    description: 'Navigate the session fork tree',
    category: SlashCommandCategory.Session,
  },
  [SlashCommandName.Tui]: {
    name: SlashCommandName.Tui,
    description: 'Switch between scrollback and fullscreen display',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Vim]: {
    name: SlashCommandName.Vim,
    description: 'Toggle vim keybindings for the chat input',
    category: SlashCommandCategory.Config,
  },
  [SlashCommandName.Workstreams]: {
    name: SlashCommandName.Workstreams,
    description: 'Alias for /missions',
    category: SlashCommandCategory.Tools,
    aliasOf: SlashCommandName.Missions,
  },
};
