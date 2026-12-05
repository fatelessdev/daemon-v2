import { SlashCommandName } from '@factory/common/slash-commands';

import { accountCommand } from '@/commands/account';
import { agentEffectivenessReportCommand } from '@/commands/agent-effectiveness-report';
import { answerCommand } from '@/commands/answer';
import { archiveCommand } from '@/commands/archive';
import { automationsCommand } from '@/commands/automations';
import { billingCommand } from '@/commands/billing';
import { btwCommand, sideCommand } from '@/commands/btw';
import { bugCommand } from '@/commands/bug';
import { clearCommand } from '@/commands/clear';
import { commandsManagerCommand } from '@/commands/commands-manager';
import {
  compactCommand,
  compressCommand,
  handoffCommand,
} from '@/commands/compact';
import { contextCommand } from '@/commands/context';
import { copyCommand } from '@/commands/copy';
import { costCommand } from '@/commands/cost';
import { createSkillCommand } from '@/commands/create-skill';
import { cdCommand, cwdCommand } from '@/commands/cwd';
import { diagnosticsCommand } from '@/commands/diagnostics';
import { droidsCommand } from '@/commands/droids';
import { SlashCommandSessionScope } from '@/commands/enums';
import { fastCommand } from '@/commands/fast';
import { favoriteCommand, pinCommand } from '@/commands/favorite';
import { forkCommand } from '@/commands/fork';
import { helpCommand } from '@/commands/help';
import { hooksCommand } from '@/commands/hooks';
import { ideCommand } from '@/commands/ide';
import { installSlackAppCommand } from '@/commands/install-slack-app';
import { languageCommand } from '@/commands/language';
import { limitsCommand } from '@/commands/limits';
import { linkWorkCommand } from '@/commands/link-work';
import { loginCommand } from '@/commands/loginCommand';
import { logoutCommand } from '@/commands/logoutCommand';
import { loopCommand } from '@/commands/loop';
import { connectorsCommand, mcpCommand } from '@/commands/mcp/mcp';
import { missionsCommand, workstreamsCommand } from '@/commands/missions';
import { modelCommand } from '@/commands/model';
import { newCommand } from '@/commands/new';
import { pluginsCommand } from '@/commands/plugins';
import { exitCommand, quitCommand } from '@/commands/quit';
import { readinessFixCommand } from '@/commands/readiness-fix';
import { readinessReportCommand } from '@/commands/readiness-report';
import { renameCommand } from '@/commands/rename';
import { reviewCommand } from '@/commands/review';
import { rewindCommand } from '@/commands/rewind';
import { resumeCommand, sessionsCommand } from '@/commands/sessions';
import { settingsCommand } from '@/commands/settings';
import { settingsDebugCommand } from '@/commands/settings-debug';
import { setupIncidentResponseCommand } from '@/commands/setup-incident-response';
import { shareCommand } from '@/commands/share';
import { skillsCommand } from '@/commands/skills';
import { statsCommand } from '@/commands/stats';
import { statusCommand } from '@/commands/status';
import { statuslineCommand } from '@/commands/statusline';
import { terminalSetupCommand } from '@/commands/terminal-setup';
import { themeCommand } from '@/commands/theme';
import { treeCommand } from '@/commands/tree';
import { tuiCommand } from '@/commands/tui';
import type { SlashCommand, SlashCommandBusyBehavior } from '@/commands/types';
import { vimCommand } from '@/commands/vim';

/**
 * Exhaustive map of every first-party slash command keyed by the shared
 * `SlashCommandName` enum from `@factory/common/slash-commands`.
 *
 * The `satisfies Record<SlashCommandName, SlashCommand>` clause is the
 * parity contract on the CLI side: adding a value to `SlashCommandName`
 * without registering a handler here is a compile error.
 *
 * The runtime invariant that each entry's `.name` matches its key is
 * enforced by `builtins.invariants.test.ts` — this module deliberately has
 * no side effects so that test can import it without triggering full CLI
 * bootstrap.
 *
 * Exposed as a function (rather than a top-level `const`) so the table can
 * live in a regular module without violating
 * `factory/constants-file-organization`; downstream callers should treat
 * the returned record as effectively static (computed once at import).
 */
const BUILTIN_COMMANDS = {
  // Account / billing / settings nav
  [SlashCommandName.Account]: accountCommand,
  [SlashCommandName.AgentEffectivenessReport]: agentEffectivenessReportCommand,
  [SlashCommandName.Answer]: answerCommand,
  [SlashCommandName.Archive]: archiveCommand,
  [SlashCommandName.Automations]: automationsCommand(),
  [SlashCommandName.Billing]: billingCommand,
  [SlashCommandName.Btw]: btwCommand,
  [SlashCommandName.Bug]: bugCommand,
  [SlashCommandName.Cd]: cdCommand,
  [SlashCommandName.Clear]: clearCommand,
  [SlashCommandName.Copy]: copyCommand,
  [SlashCommandName.Cost]: costCommand,
  [SlashCommandName.Cwd]: cwdCommand,
  [SlashCommandName.Diagnostics]: diagnosticsCommand,
  [SlashCommandName.Droids]: droidsCommand,

  // Fast / skills cluster
  [SlashCommandName.Fast]: fastCommand,
  [SlashCommandName.Skills]: skillsCommand,
  [SlashCommandName.CreateSkill]: createSkillCommand,

  // Help / tools / integrations
  [SlashCommandName.Help]: helpCommand,
  [SlashCommandName.Ide]: ideCommand,
  [SlashCommandName.InstallSlackApp]: installSlackAppCommand,
  [SlashCommandName.SetupIncidentResponse]: setupIncidentResponseCommand,
  [SlashCommandName.Review]: reviewCommand,
  [SlashCommandName.Hooks]: hooksCommand,

  // Locale / limits / auth
  [SlashCommandName.Language]: languageCommand,
  [SlashCommandName.Limits]: limitsCommand,
  [SlashCommandName.LinkWork]: linkWorkCommand,
  [SlashCommandName.Login]: loginCommand,
  [SlashCommandName.Logout]: logoutCommand,
  [SlashCommandName.Loop]: loopCommand,
  [SlashCommandName.Plugins]: pluginsCommand,
  [SlashCommandName.Connectors]: connectorsCommand,
  [SlashCommandName.Mcp]: mcpCommand,
  [SlashCommandName.Missions]: missionsCommand,
  [SlashCommandName.Workstreams]: workstreamsCommand,
  [SlashCommandName.Model]: modelCommand,
  [SlashCommandName.Compact]: compactCommand,
  [SlashCommandName.Compress]: compressCommand,
  [SlashCommandName.Handoff]: handoffCommand,
  [SlashCommandName.Context]: contextCommand,
  [SlashCommandName.New]: newCommand,
  [SlashCommandName.Favorite]: favoriteCommand,
  [SlashCommandName.Pin]: pinCommand,
  [SlashCommandName.Fork]: forkCommand,
  [SlashCommandName.Rename]: renameCommand,
  [SlashCommandName.Quit]: quitCommand,
  [SlashCommandName.Exit]: exitCommand,
  [SlashCommandName.ReadinessReport]: readinessReportCommand,
  [SlashCommandName.ReadinessFix]: readinessFixCommand,
  [SlashCommandName.RewindConversation]: rewindCommand,
  [SlashCommandName.Sessions]: sessionsCommand,
  [SlashCommandName.Resume]: resumeCommand,
  [SlashCommandName.Share]: shareCommand,
  [SlashCommandName.Side]: sideCommand,
  [SlashCommandName.Settings]: settingsCommand,
  [SlashCommandName.Stats]: statsCommand,
  [SlashCommandName.SettingsDebug]: settingsDebugCommand,
  [SlashCommandName.Status]: statusCommand,
  [SlashCommandName.Statusline]: statuslineCommand,
  [SlashCommandName.TerminalSetup]: terminalSetupCommand,
  [SlashCommandName.Themes]: themeCommand,
  [SlashCommandName.Tree]: treeCommand,
  [SlashCommandName.Tui]: tuiCommand,
  [SlashCommandName.Vim]: vimCommand,
  [SlashCommandName.Commands]: commandsManagerCommand(),
} as const satisfies Record<SlashCommandName, SlashCommand>;

/**
 * Busy-policy classification for every builtin (architecture §6). The
 * `Record<SlashCommandName, SlashCommandBusyBehavior>` annotation forces
 * exhaustive classification — omitting a `SlashCommandName` is a compile error,
 * which is what makes `busyBehavior` effectively required for builtins without
 * repeating it in each command module. `builtins.invariants.test.ts` pins both
 * mutator sets.
 *
 * The state/conversation mutators split into two classes mid-run (§4.1):
 * `confirm-interrupt` is the seven conversation-coupled mutators (`new`,
 * `clear`, `compact`, `handoff`, `rewind-conversation`, `cwd`, `logout`) plus `cd`
 * and `compress` (pure aliases of `cwd` and `compact`): submitted mid-run they ask before interrupting the
 * turn, then run on the now-idle agent. `idle-only` covers `fast`, `tree`, and
 * `archive`: `/tree` must snapshot a stable fork family before it offers
 * branch-changing selections. `settings`, `model`, and `limits` are `immediate`
 * (they open over the live stream); a `/model` selection takes the same session
 * switch path as the Ctrl+N model-cycle picker. `/limits` shows
 * a dashboard link or the
 * token-limit prefs chooser. Its "Switch to Droid Core" choice does swap the
 * session model, so that one action is busy-guarded in `handleLimitsSelect`
 * while the run continues (the automatic exhausted-limit chooser is a reserved
 * surface raised by the agent loop, not a slash command, so it is unaffected).
 * The arg-dependent bare forms
 * of `/cwd` and `/cd` resolve to immediate at the dispatch point
 * (`slashBusyPolicy.ts`), not here — the static field cannot express
 * "confirm-interrupt with an arg, immediate when bare".
 */
const BUSY_BEHAVIOR: Record<SlashCommandName, SlashCommandBusyBehavior> = {
  // Conversation/session mutators — ask before interrupting the turn, then run.
  [SlashCommandName.New]: 'confirm-interrupt',
  [SlashCommandName.Clear]: 'confirm-interrupt',
  [SlashCommandName.Compact]: 'confirm-interrupt',
  [SlashCommandName.Compress]: 'confirm-interrupt',
  [SlashCommandName.Handoff]: 'confirm-interrupt',
  [SlashCommandName.RewindConversation]: 'confirm-interrupt',
  [SlashCommandName.Cwd]: 'confirm-interrupt',
  [SlashCommandName.Cd]: 'confirm-interrupt',
  [SlashCommandName.Logout]: 'confirm-interrupt',

  // Commands that require an idle session. `/tree` needs a stable fork-family
  // snapshot before it offers mutations. `/archive` labels a finished session,
  // which contradicts an in-flight run — the shared idle-only receipt doubles
  // as the "can't archive a working session" guardrail.
  [SlashCommandName.Archive]: 'idle-only',
  [SlashCommandName.Fast]: 'idle-only',
  [SlashCommandName.Tree]: 'idle-only',

  // Settings opens over the live stream (its edits are forward-looking config).
  [SlashCommandName.Settings]: 'immediate',

  // §5.7 quit — interrupt the run. /exit is a pure alias of /quit and shares
  // its interrupt policy.
  [SlashCommandName.Quit]: 'interrupt',
  [SlashCommandName.Exit]: 'interrupt',

  // §5.6 prompt-producing commands — regular message semantics (Enter steers,
  // Ctrl+Enter queues) via resolveDeferredPrompt. `/loop` is arg-aware: its
  // bare/subcommand/interval forms fall through to execute (modal / immediate
  // cron) while `/loop <prose>` is steer-or-queue.
  [SlashCommandName.ReadinessReport]: 'steer-or-queue',
  [SlashCommandName.ReadinessFix]: 'steer-or-queue',
  [SlashCommandName.AgentEffectivenessReport]: 'steer-or-queue',
  [SlashCommandName.Statusline]: 'steer-or-queue',
  [SlashCommandName.Loop]: 'steer-or-queue',

  // §5.1–§5.4 read-only views, pickers, managers, tiny side effects — execute
  // now over the live stream (never queued).
  [SlashCommandName.Account]: 'immediate',
  [SlashCommandName.Answer]: 'immediate',
  [SlashCommandName.Automations]: 'immediate',
  [SlashCommandName.Billing]: 'immediate',
  [SlashCommandName.Btw]: 'immediate',
  [SlashCommandName.Bug]: 'immediate',
  [SlashCommandName.Commands]: 'immediate',
  [SlashCommandName.Connectors]: 'immediate',
  [SlashCommandName.Context]: 'immediate',
  [SlashCommandName.Copy]: 'immediate',
  [SlashCommandName.Cost]: 'immediate',
  [SlashCommandName.CreateSkill]: 'immediate',
  [SlashCommandName.Diagnostics]: 'immediate',
  [SlashCommandName.Droids]: 'immediate',
  [SlashCommandName.Favorite]: 'immediate',
  // `/fork` copies the session on disk and stays on the current session, so
  // mid-run it neither interrupts nor steers — it just prints the fork's ID.
  [SlashCommandName.Fork]: 'immediate',
  [SlashCommandName.Help]: 'immediate',
  [SlashCommandName.Hooks]: 'immediate',
  [SlashCommandName.Ide]: 'immediate',
  [SlashCommandName.InstallSlackApp]: 'immediate',
  [SlashCommandName.Language]: 'immediate',
  [SlashCommandName.Limits]: 'immediate',
  [SlashCommandName.LinkWork]: 'immediate',
  [SlashCommandName.Login]: 'immediate',
  [SlashCommandName.Mcp]: 'immediate',
  [SlashCommandName.Missions]: 'immediate',
  [SlashCommandName.Workstreams]: 'immediate',
  // A selection mid-run switches through the same session path as the Ctrl+N
  // model-cycle picker, so the full picker is not gated more strictly.
  [SlashCommandName.Model]: 'immediate',
  [SlashCommandName.Pin]: 'immediate',
  [SlashCommandName.Plugins]: 'immediate',
  [SlashCommandName.Rename]: 'immediate',
  [SlashCommandName.Review]: 'immediate',
  [SlashCommandName.Sessions]: 'immediate',
  [SlashCommandName.Resume]: 'immediate',
  [SlashCommandName.SettingsDebug]: 'immediate',
  [SlashCommandName.SetupIncidentResponse]: 'steer-or-queue',
  [SlashCommandName.Share]: 'immediate',
  [SlashCommandName.Side]: 'immediate',
  [SlashCommandName.Skills]: 'immediate',
  [SlashCommandName.Stats]: 'immediate',
  [SlashCommandName.Status]: 'immediate',
  [SlashCommandName.TerminalSetup]: 'immediate',
  [SlashCommandName.Themes]: 'immediate',
  [SlashCommandName.Tui]: 'immediate',
  [SlashCommandName.Vim]: 'immediate',
};

/**
 * Which session each builtin acts on (`SlashCommandSessionScope`). A host
 * showing a session other than the main chat's, such as a Workstream Control
 * tab, routes a command from it: `Session` runs against that session and
 * `App` runs in the host, both through the chat's own handlers with their
 * panes drawn in the host; `Conversation` closes the host and runs in the
 * main chat; `MainChat` is refused there. Like `BUSY_BEHAVIOR`, leaving a
 * builtin out is a compile error.
 */
const SESSION_SCOPE: Record<SlashCommandName, SlashCommandSessionScope> = {
  // The session the composer belongs to.
  [SlashCommandName.Answer]: SlashCommandSessionScope.Session,
  [SlashCommandName.Archive]: SlashCommandSessionScope.Session,
  [SlashCommandName.Bug]: SlashCommandSessionScope.Session,
  [SlashCommandName.Cd]: SlashCommandSessionScope.Session,
  [SlashCommandName.Compact]: SlashCommandSessionScope.Session,
  [SlashCommandName.Compress]: SlashCommandSessionScope.Session,
  [SlashCommandName.Connectors]: SlashCommandSessionScope.Session,
  [SlashCommandName.Context]: SlashCommandSessionScope.Session,
  [SlashCommandName.Cost]: SlashCommandSessionScope.Session,
  [SlashCommandName.Cwd]: SlashCommandSessionScope.Session,
  [SlashCommandName.Fast]: SlashCommandSessionScope.Session,
  [SlashCommandName.Favorite]: SlashCommandSessionScope.Session,
  [SlashCommandName.Fork]: SlashCommandSessionScope.Session,
  [SlashCommandName.LinkWork]: SlashCommandSessionScope.Session,
  // `/loop <prompt>` is a prompt the session expands; its other forms read
  // or change the session's schedule.
  [SlashCommandName.Loop]: SlashCommandSessionScope.Session,
  [SlashCommandName.Mcp]: SlashCommandSessionScope.Session,
  [SlashCommandName.Model]: SlashCommandSessionScope.Session,
  [SlashCommandName.Pin]: SlashCommandSessionScope.Session,
  [SlashCommandName.Rename]: SlashCommandSessionScope.Session,
  [SlashCommandName.Review]: SlashCommandSessionScope.Session,
  [SlashCommandName.Settings]: SlashCommandSessionScope.Session,
  [SlashCommandName.Share]: SlashCommandSessionScope.Session,
  [SlashCommandName.Status]: SlashCommandSessionScope.Session,
  // The session's transcript, its side chat, its fork family, and a skill
  // forked from it.
  [SlashCommandName.Btw]: SlashCommandSessionScope.Session,
  [SlashCommandName.Copy]: SlashCommandSessionScope.Session,
  [SlashCommandName.CreateSkill]: SlashCommandSessionScope.Session,
  [SlashCommandName.Side]: SlashCommandSessionScope.Session,
  [SlashCommandName.Tree]: SlashCommandSessionScope.Session,

  // This app or account, whichever session shows.
  [SlashCommandName.Account]: SlashCommandSessionScope.App,
  [SlashCommandName.Automations]: SlashCommandSessionScope.App,
  [SlashCommandName.Billing]: SlashCommandSessionScope.App,
  [SlashCommandName.Commands]: SlashCommandSessionScope.App,
  [SlashCommandName.Diagnostics]: SlashCommandSessionScope.App,
  [SlashCommandName.Droids]: SlashCommandSessionScope.App,
  [SlashCommandName.Help]: SlashCommandSessionScope.App,
  [SlashCommandName.Hooks]: SlashCommandSessionScope.App,
  [SlashCommandName.Ide]: SlashCommandSessionScope.App,
  [SlashCommandName.InstallSlackApp]: SlashCommandSessionScope.App,
  [SlashCommandName.Language]: SlashCommandSessionScope.App,
  [SlashCommandName.Limits]: SlashCommandSessionScope.App,
  [SlashCommandName.Login]: SlashCommandSessionScope.App,
  [SlashCommandName.Plugins]: SlashCommandSessionScope.App,
  [SlashCommandName.SettingsDebug]: SlashCommandSessionScope.App,
  [SlashCommandName.Skills]: SlashCommandSessionScope.App,
  [SlashCommandName.Stats]: SlashCommandSessionScope.App,
  [SlashCommandName.TerminalSetup]: SlashCommandSessionScope.App,
  [SlashCommandName.Themes]: SlashCommandSessionScope.App,
  [SlashCommandName.Vim]: SlashCommandSessionScope.App,
  // Pickers whose pick opens in the main chat, which the host gives way to.
  [SlashCommandName.Missions]: SlashCommandSessionScope.App,
  [SlashCommandName.Resume]: SlashCommandSessionScope.App,
  [SlashCommandName.Sessions]: SlashCommandSessionScope.App,
  [SlashCommandName.Workstreams]: SlashCommandSessionScope.App,

  // Starts or replaces the main chat's conversation.
  [SlashCommandName.Clear]: SlashCommandSessionScope.Conversation,
  [SlashCommandName.Logout]: SlashCommandSessionScope.Conversation,
  [SlashCommandName.New]: SlashCommandSessionScope.Conversation,

  // Rewinding a workstream's session would put its tasks and agents out of
  // step with it, and handing it off would close it for a new session the
  // workstream doesn't know.
  [SlashCommandName.Handoff]: SlashCommandSessionScope.MainChat,
  [SlashCommandName.RewindConversation]: SlashCommandSessionScope.MainChat,
  // Workstream Control's screen covers the display, which drops a switch.
  [SlashCommandName.Tui]: SlashCommandSessionScope.MainChat,
  // Exiting prints the main chat's transcript, which leaves out what was
  // sent from Workstream Control's tabs.
  [SlashCommandName.Exit]: SlashCommandSessionScope.MainChat,
  [SlashCommandName.Quit]: SlashCommandSessionScope.MainChat,

  // Resolve to a prompt the session expands itself.
  [SlashCommandName.AgentEffectivenessReport]: SlashCommandSessionScope.Prompt,
  [SlashCommandName.ReadinessFix]: SlashCommandSessionScope.Prompt,
  [SlashCommandName.ReadinessReport]: SlashCommandSessionScope.Prompt,
  [SlashCommandName.SetupIncidentResponse]: SlashCommandSessionScope.Prompt,
  [SlashCommandName.Statusline]: SlashCommandSessionScope.Prompt,
};

export function getBuiltinCommands(): Record<SlashCommandName, SlashCommand> {
  return Object.fromEntries(
    (
      Object.entries(BUILTIN_COMMANDS) as [SlashCommandName, SlashCommand][]
    ).map(([name, command]) => [
      name,
      {
        ...command,
        busyBehavior: BUSY_BEHAVIOR[name],
        sessionScope: SESSION_SCOPE[name],
      },
    ])
  ) as Record<SlashCommandName, SlashCommand>;
}
