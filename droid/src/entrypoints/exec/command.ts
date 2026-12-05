import {
  Command,
  CommanderError,
  InvalidArgumentError,
  Option,
} from 'commander';

import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import { StartupPhase } from '@factory/logging/tracing/startup';

import { makeTuiOptions } from '@/entrypoints/tui/options';
import {
  inheritedSettingsPath,
  makeSettingsOption,
  markLaunchPath,
  readHomePath,
} from '@/utils/commanderParsers';
import { runBlockingStartupPhase } from '@/utils/startupTrace';

const TOOL_EXECUTION_MODE_BY_FLAG = {
  'direct-only': ToolExecutionMode.DirectOnly,
  'script-only': ToolExecutionMode.ScriptOnly,
} as const;

function parseToolExecutionMode(value: string): ToolExecutionMode {
  const mode =
    TOOL_EXECUTION_MODE_BY_FLAG[
      value as keyof typeof TOOL_EXECUTION_MODE_BY_FLAG
    ];
  if (mode === undefined) {
    throw new InvalidArgumentError('Expected direct-only or script-only');
  }
  return mode;
}

function parseToolList(value: string, previous: string[] = []): string[] {
  const parts = value
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  // An empty list is indistinguishable from the flag being omitted, so
  // `--only-tools "$UNSET"` would silently run with every default tool.
  if (parts.length === 0) {
    throw new InvalidArgumentError('Expected at least one tool ID');
  }
  return [...previous, ...parts];
}

function collectTagStrings(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function makeCommand(): Command {
  return new Command('exec')
    .description('Run non-interactively (for scripts/automation)')
    .helpOption(false)
    .option('-h, --help', 'display help for command')
    .argument('[prompt]', 'The prompt to execute')
    .option('-o, --output-format <format>', 'Output format', 'text')
    .option(
      '--input-format <format>',
      'Input format: stream-json for multi-turn sessions; stream-jsonrpc is controlled via JSON-RPC requests'
    )
    .addOption(
      markLaunchPath(new Option('-f, --file <path>', 'Read prompt from file'))
    )
    .option('--auto <level>', 'Autonomy level: low|medium|high')
    .option(
      '--skip-permissions-unsafe',
      'Skip ALL permission checks - allows all permissions (unsafe)'
    )
    .addOption(
      new Option(
        '--tool-execution-mode <mode>',
        'Tool execution mode: direct-only|script-only'
      )
        .argParser(parseToolExecutionMode)
        .hideHelp()
    )
    .addOption(
      new Option(
        '--allow-subagents-in-scripts',
        'Allow Task calls from Script for this new session'
      ).hideHelp()
    )
    .addOption(
      new Option(
        '--no-allow-subagents-in-scripts',
        'Disallow Task calls from Script for this new session'
      )
        .default(undefined)
        .hideHelp()
    )
    .addOption(
      new Option('--fusion', 'Start the new session in Fusion').hideHelp()
    )
    .option(
      '--disable-builtin-skills',
      'Disable Factory-provided builtin skills (not supported in ACP modes)'
    )
    .option(
      '-s, --session-id <id>',
      'Existing session to continue (requires a prompt)'
    )
    .option(
      '--fork <id>',
      'Fork an existing session into a new session (requires a prompt)'
    )
    .option('-m, --model <id>', 'Model ID to use')
    .option(
      '-r, --reasoning-effort <level>',
      'Reasoning effort: one of low, medium, high (defaults per model)'
    )
    .option(
      '--spec-model <id>',
      'Model ID to use for spec mode (optional, defaults to main model)'
    )
    .option(
      '--spec-reasoning-effort <level>',
      'Reasoning effort for spec mode (defaults per spec model)'
    )
    .option('--use-spec', 'Start in spec mode')
    .option(
      '--only-tools <ids>',
      'Use only tool IDs or MCP:<server>[/<tool>] selectors (comma or space separated list)',
      parseToolList,
      []
    )
    .option(
      '--add-tools <ids>',
      'Add tool IDs or MCP:<server>[/<tool>] selectors to the selected set (comma or space separated list)',
      parseToolList,
      []
    )
    .option(
      '--remove-tools <ids>',
      'Remove tool IDs or MCP:<server>[/<tool>] selectors from the allowed set (comma or space separated list)',
      parseToolList,
      []
    )
    .addOption(
      new Option('--enabled-tools <ids>')
        .argParser(parseToolList)
        .default([])
        .hideHelp()
    )
    .addOption(
      new Option('--additional-tools <ids>')
        .argParser(parseToolList)
        .default([])
        .hideHelp()
    )
    .addOption(
      new Option('--disabled-tools <ids>')
        .argParser(parseToolList)
        .default([])
        .hideHelp()
    )
    .addOption(
      new Option('--restrict-tools <ids>')
        .argParser(parseToolList)
        .default([])
        .hideHelp()
    )
    .addOption(
      markLaunchPath(
        new Option('--cwd <path>', 'Working directory path'),
        readHomePath
      )
    )
    .option('-w, --worktree [name]', 'Run in a git worktree')
    .option(
      '--worktree-dir <path>',
      'Deprecated: set the worktree directory in the Factory desktop app instead'
    )
    .option('--log-group-id <id>', 'Log group ID for filtering logs')
    .option(
      '--list-tools',
      'List available tools for the selected model and exit'
    )
    .option('--request-id <id>')
    .option(
      '--depth <number>',
      'Recursion depth for subagent spawning (internal use)',
      (value: string) => parseInt(value, 10)
    )
    .option(
      '--init-session-id <id>',
      'Create a new session with this specific ID (internal use, for subagent pre-generation)'
    )
    .option(
      '--calling-session-id <id>',
      'Parent session ID for linking child/subagent sessions (internal use)'
    )
    .option(
      '--calling-tool-use-id <id>',
      'Parent tool use ID that spawned this subagent session (internal use)'
    )
    .option('--session-title <title>', 'Session title override (internal use)')
    .option(
      '--tag <spec>',
      'Session tag (name or JSON object, repeatable)',
      collectTagStrings,
      []
    )
    .option(
      '--mission',
      'Run in mission mode (orchestrate a multi-agent mission)'
    )
    .option(
      '--worker-model <id>',
      'Model ID used by mission workers (only valid with --mission)'
    )
    .option(
      '--worker-reasoning-effort <level>',
      'Reasoning effort for mission workers (only valid with --mission)'
    )
    .option(
      '--validator-model <id>',
      'Model ID used by mission validation workers (only valid with --mission)'
    )
    .option(
      '--validator-reasoning-effort <level>',
      'Reasoning effort for mission validation workers (only valid with --mission)'
    )
    .addOption(
      new Option(
        '--workstream',
        'Run as a workstream: an orchestrator that starts agents on this computer. Exits once it and every agent are idle'
      ).hideHelp()
    )
    .option(
      '--append-system-prompt <text>',
      'Append custom text to the end of the system prompt'
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--append-system-prompt-file <path>',
          'Append file contents to the end of the system prompt'
        )
      )
    )
    .addOption(makeSettingsOption())
    .action(async (prompt, options, command) => {
      // Root --settings and --cwd apply to the run when exec was given neither;
      // dispatch has already entered the root --cwd and made it absolute.
      options.settings = inheritedSettingsPath(command);
      if (!options.cwd) {
        const root = command.parent?.opts()?.cwd;
        if (root) options.cwd = root;
      }
      // `--help` is an ordinary option here (Commander's own would print a
      // static page) so the model list can come from local state; it must
      // still never reach the exec runtime, whose module evaluation and
      // bootstrap side effects are what make a launch cost seconds.
      if (options.help) {
        const [{ bootstrapLightweight }, { printExecHelp }] = await Promise.all(
          [import('@/entrypoints/bootstrap/lightweight'), import('./help.js')]
        );
        await bootstrapLightweight({ skipAuth: true });
        await printExecHelp();
        return;
      }
      // The bootstrap request goes out before the run module evaluates, so
      // its round trip overlaps that import instead of following it.
      const { beginStartupBootstrap } = await runBlockingStartupPhase(
        StartupPhase.BootstrapImport,
        () => import('@/entrypoints/bootstrap/startupBootstrap')
      );
      const bootstrap = await beginStartupBootstrap();
      const { run } = await runBlockingStartupPhase(
        StartupPhase.RunModuleImport,
        () => import('./run.js')
      );
      await run(prompt, options, bootstrap);
    });
}

/**
 * Whether dispatch would run `argv` as exec speaking JSON-RPC on stdin and
 * stdout, for a start refused before dispatch. Commander dispatches it here
 * as it does there, on exec's own declaration and the root's TUI options
 * (cli.ts), with an action that only records what exec's would be handed. So
 * a command line Commander rejects (an unknown option, an excess argument,
 * an option whose value is missing or refused) is no worker here either, nor
 * is one it routes to another command, nor one that only prints exec's help.
 *
 * Dispatch refuses more than Commander does, and those command lines still
 * read as a worker here: a `--cwd` that cannot be entered or a sandbox that
 * cannot be applied (the root's dispatch hook), and whatever else exec's own
 * validation rejects once its action runs (`assertValidOptions`: a prompt
 * argument, conflicting flags). Deciding those takes the locale, settings or
 * the sandbox, none of which a refused start may load.
 */
export function isStreamJsonRpcWorkerArgv(argv: readonly string[]): boolean {
  let worker = false;
  const exec = makeCommand().action((_prompt, options) => {
    worker =
      !options.help &&
      options.inputFormat === 'stream-jsonrpc' &&
      options.outputFormat === 'stream-jsonrpc';
  });
  const root = new Command().enablePositionalOptions().addCommand(exec);
  for (const option of makeTuiOptions()) root.addOption(option);
  for (const command of [root, exec]) {
    command
      .exitOverride()
      .configureOutput({ writeOut: () => {}, writeErr: () => {} });
  }
  try {
    root.parse(argv.slice(2), { from: 'user' });
  } catch (error) {
    // Dispatch ends on the same usage error or help text, before exec runs.
    if (!(error instanceof CommanderError)) throw error;
  }
  return worker;
}
