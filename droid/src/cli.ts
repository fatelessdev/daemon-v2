/**
 * Command router for the Factory CLI.
 *
 * Uses Commander as a lightweight router to handle --version and --help
 * natively, then delegates to self-contained entrypoints via dynamic import.
 *
 * Each subcommand defines its own options in its command.ts file via the
 * makeCommand() factory pattern — options live close to their implementation.
 * The process entrypoint (`@/index`) loads this module inside the
 * `entrypoint_import` startup observation.
 */
import path from 'node:path';

import { Command, type Option } from 'commander';

import { MetaError } from '@factory/logging/errors';
import {
  SpanName,
  StartupOperationOutcome,
  StartupPhase,
  getStartupTraceRecorder,
} from '@factory/logging/tracing/startup';

import { registerDroidCommandGroups } from '@/droid-commands/groups';
import { registerCommand as registerAutomationCmd } from '@/entrypoints/automation/command';
import { makeCommand as makeComputerCmd } from '@/entrypoints/computer/command';
import { makeCommand as makeDaemonCmd } from '@/entrypoints/daemon/command';
import { registerCommand as registerDatasetCmd } from '@/entrypoints/dataset/command';
import { makeCommand as makeDoctorCmd } from '@/entrypoints/doctor/command';
import { makeCommand as makeExecCmd } from '@/entrypoints/exec/command';
import { makeCommand as makeExitCourierCmd } from '@/entrypoints/exit-courier/command';
import { registerCommand as registerImportCmd } from '@/entrypoints/import/command';
import { makeCommand as makeMcpCmd } from '@/entrypoints/mcp/command';
import { makeCommand as makePluginCmd } from '@/entrypoints/plugin/command';
import { makeCommand as makePullRequestCmd } from '@/entrypoints/pull-request/command';
import { makeCommand as makeRecordTriageInputCmd } from '@/entrypoints/record-triage-input/command';
import { makeCommand as makeRulesCmd } from '@/entrypoints/rules/command';
import { makeCommand as makeSearchCmd } from '@/entrypoints/search/command';
import { makeCommand as makeSessionIndexRefreshCmd } from '@/entrypoints/session-index-refresh/command';
import { registerCommand as registerSpaceCmd } from '@/entrypoints/space/command';
import { makeCommand as makeStatuslineProbeCmd } from '@/entrypoints/statusline-probe/command';
import {
  makeCommand as makeTuiCmd,
  makeResumeCommand as makeResumeCmd,
} from '@/entrypoints/tui/command';
import { makeTuiOptions } from '@/entrypoints/tui/options';
import { makeCommand as makeUpdateCmd } from '@/entrypoints/update/command';
import { makeCommand as makeWikiReadCmd } from '@/entrypoints/wiki-read/command';
import { makeCommand as makeWikiSearchCmd } from '@/entrypoints/wiki-search/command';
import { makeCommand as makeWikiUploadCmd } from '@/entrypoints/wiki-upload/command';
import { loadCliDotenv } from '@/utils/cliDotenv';
import {
  inheritedSettingsPath,
  launchPathReader,
} from '@/utils/commanderParsers';
import { setLaunchArgv, setResolvedSubcommand } from '@/utils/startupProcess';
import { drainStdio, trackStdioWrites } from '@/utils/stdioDrain';
import type { LaunchPathReader } from '@/utils/types';

const program = new Command();

/**
 * `launchArgv` is the command line as the run is launched from the current
 * directory, which the sealed child is re-executed with.
 * `runtimeSettingsPathInput` is the `--settings` dispatch parsed: the scan
 * reads with it now, and the supervisor is handed it and reads with it again
 * each time it refreshes the policy.
 */
async function ensureWholeProcessSandboxBeforeEntrypoint(
  launchArgv: string[],
  runtimeSettingsPathInput: string | undefined
): Promise<void> {
  loadCliDotenv();
  await import('@/api/init');
  const {
    isWholeProcessSandboxRequested,
    loadWholeProcessSandboxBootstrapSettings,
  } = await import('@/sandbox/wholeProcessSandboxSettings');
  const { UnreadableSettingsFileError } = await import('@/utils/errors');
  const sandboxSettings = await loadWholeProcessSandboxBootstrapSettings({
    runtimeSettingsPathInput,
  }).catch(async (error: unknown) => {
    if (!(error instanceof UnreadableSettingsFileError)) throw error;
    process.stderr.write(
      `${error.message}: ${error.settingsPath}. Fix the file or its permissions, then run droid again.\n`
    );
    await drainStdio();
    return process.exit(1);
  });
  if (!isWholeProcessSandboxRequested(sandboxSettings)) return;

  // The supervisor and the sealed child both resolve credentials and org
  // settings here, before any entrypoint installs the file-backed log sink.
  // Without it @factory/logging falls back to pino on stdout, which the
  // sandboxed child shares with the command's own output.
  const { CliTelemetryClient } = await import('@/utils/cliTelemetryClient');
  CliTelemetryClient.initializeSync();

  const { ensureWholeProcessSandbox } =
    await import('@/sandbox/wholeProcessSandbox');
  await ensureWholeProcessSandbox(sandboxSettings, {
    argv: launchArgv,
    runtimeSettingsPathInput,
  });
}

/** The dispatch chain, root first. */
function dispatchChain(actionCommand: Command): Command[] {
  const chain: Command[] = [];
  for (
    let command: Command | null = actionCommand;
    command;
    command = command.parent
  ) {
    chain.unshift(command);
  }
  return chain;
}

/** A value Commander read from the command line for an option, and where. */
interface CommandLineValue {
  option: Option;
  /**
   * The argv index of the token Commander took the value from: the value
   * token of `--x v`, or the one token of `--x=v` and `-xv`.
   */
  index: number;
  /** The value as typed in that token. */
  typed: string;
}

/** A command-line token and the argv index it was typed at. */
interface ArgvToken {
  token: string;
  index: number;
}

/**
 * The positions in `typed` that `option` took when Commander announced it
 * with `value` after last reading position `read`: the value token of
 * `--x v` and the flag before it; the one token of `--x=v` and `-xv`; or
 * the flag of a boolean, or of an optional option whose look-ahead read the
 * token after it. A boolean taken from a group like `-ab` takes no whole
 * token: the rest of the group is parsed on.
 */
function optionTokenPositions(
  option: Option,
  typed: readonly string[],
  read: number,
  value: unknown
): number[] {
  const isFlag = (position: number): boolean =>
    position >= 0 &&
    (typed[position] === option.long || typed[position] === option.short);
  if (typeof value === 'string') {
    if (typed[read] !== value) return [read];
    return isFlag(read - 1) ? [read - 1, read] : [read];
  }
  if (isFlag(read)) return [read];
  return isFlag(read - 1) ? [read - 1] : [];
}

/**
 * Whether Commander's `token` is `source` as typed, or the rest of a short
 * option group (`-bc` of `-abc`) whose leading option it took.
 */
function isTokenFrom(source: string, token: string): boolean {
  return (
    source === token ||
    (token.length >= 2 &&
      token[0] === '-' &&
      source[0] === '-' &&
      source[1] !== '-' &&
      source.length > token.length &&
      source.endsWith(token.slice(1)))
  );
}

/**
 * The values `command` read from `tokens` for its options, in the order it
 * read them, each with the argv index of the token it came from, and its
 * operands and the tokens it left unread, each with its own argv index.
 * Commander's own `parseOptions` does the walk, so arity, `--`, option-like
 * values, and the hand-off to the subcommand are decided by the parser that
 * decided them at dispatch. It reads the tokens by index from the array it
 * is handed and announces each option as `option:<name>` as soon as it has
 * read the value, so the index it read last at that moment is the value's.
 * The probe observes only that: the command's own listeners never see the
 * replay. What it leaves keeps argv order, after its operands, among the
 * tokens no option took, so each is located in that order.
 */
function readCommandLineOptions(
  command: Command,
  tokens: readonly ArgvToken[]
): {
  values: CommandLineValue[];
  operands: ArgvToken[];
  unknown: ArgvToken[];
} {
  const values: CommandLineValue[] = [];
  const typed = tokens.map(({ token }) => token);
  const taken = new Set<number>();
  let lastRead = -1;
  const observed = new Proxy([...typed], {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) {
        lastRead = Number(property);
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const probe: Command = Object.create(command, {
    emit: {
      value: (event: string, value?: unknown) => {
        const name = event.startsWith('option:') ? event.slice(7) : undefined;
        const option = command.options.find((each) => each.name() === name);
        if (!name || !option) return true;
        if (typeof value === 'string') {
          values.push({ option, index: tokens[lastRead]!.index, typed: value });
        }
        for (const position of optionTokenPositions(
          option,
          typed,
          lastRead,
          value
        )) {
          taken.add(position);
        }
        return true;
      },
    },
  });
  const { operands, unknown } = probe.parseOptions(observed);
  const located: ArgvToken[] = [];
  let position = 0;
  for (const token of [...operands, ...unknown]) {
    while (
      position < typed.length &&
      (taken.has(position) || !isTokenFrom(typed[position]!, token))
    ) {
      position += 1;
    }
    const source = tokens[position];
    if (!source) {
      throw new MetaError('Dispatch token not found on the command line');
    }
    located.push({ token, index: source.index });
    position += 1;
  }
  return {
    values,
    operands: located.slice(0, operands.length),
    unknown: located.slice(operands.length),
  };
}

/**
 * The option values of every command on the dispatch chain, as Commander
 * read them from `argv`, and the tokens the dispatched command takes its
 * arguments from. Each command parses only the tokens its parent left
 * unread, which are not a contiguous tail of argv: a command reads its own
 * options wherever they sit, so `space` takes `--base-url` from after the
 * `--file` its `doc create` reads. Every token therefore carries the argv
 * index it was typed at. Operands are handed down as Commander hands them: a
 * subcommand named on the command line gets its parent's operands after its
 * name, the default command, named nowhere, gets them all, and a command's
 * arguments are its operands followed by what it left unread.
 */
function readDispatchCommandLine(
  chain: readonly Command[],
  argv: readonly string[]
): { values: Map<Command, CommandLineValue[]>; args: ArgvToken[] } {
  const values = new Map<Command, CommandLineValue[]>();
  let tokens: ArgvToken[] = argv
    .slice(2)
    .map((token, offset) => ({ token, index: offset + 2 }));
  let handed: ArgvToken[] = [];
  let args: ArgvToken[] = [];
  for (const [depth, command] of chain.entries()) {
    const read = readCommandLineOptions(command, tokens);
    values.set(command, read.values);
    const operands = [...handed, ...read.operands];
    args = [...operands, ...read.unknown];
    const next = chain[depth + 1];
    const named =
      next !== undefined &&
      operands[0] !== undefined &&
      (operands[0].token === next.name() ||
        next.aliases().includes(operands[0].token));
    handed = named ? operands.slice(1) : operands;
    tokens = read.unknown;
  }
  return { values, args };
}

/**
 * `parsed`, a value read from argv token `index` where it was typed as
 * `typed`, made absolute at the launch directory as `read` reads it, and
 * written back into that token in the spelling it was typed in (`--x v`,
 * `--x=v`, `-x v`, `-xv`, or an operand): the typed value is the whole token
 * or its tail after the flag. A value `read` takes as no path is returned
 * as it is and its token left alone.
 */
function anchorLaunchValue(
  argv: string[],
  read: LaunchPathReader,
  parsed: unknown,
  { index, typed }: { index: number; typed: string }
): unknown {
  if (typeof parsed !== 'string') return parsed;
  const launchPath = read(parsed);
  if (launchPath === undefined) return parsed;
  const resolved =
    typeof launchPath === 'string'
      ? path.resolve(launchPath)
      : launchPath.prefix + path.resolve(launchPath.path);
  const token = argv[index]!;
  argv[index] = token.slice(0, token.length - typed.length) + resolved;
  return resolved;
}

/**
 * Anchors every path `command` read for one of its options marked with
 * `markLaunchPath`, in the parsed option and in its argv token. Anchor the
 * last occurrence of the value Commander kept, or every value of a variadic
 * option or of a repeatable one, whose parser collects each occurrence into
 * the array it keeps.
 */
function anchorLaunchPaths(
  argv: string[],
  command: Command,
  values: readonly CommandLineValue[]
): void {
  for (const option of command.options) {
    const reader = launchPathReader(option);
    if (reader === undefined) continue;
    const parsed: unknown = command.getOptionValue(option.attributeName());
    const many = option.variadic || Array.isArray(parsed);
    const read = values.filter(
      (value) => value.option === option && (many || value.typed === parsed)
    );
    const kept = many ? read : read.slice(-1);
    if (kept.length === 0) continue;
    const collected: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
    // A collected array ends with the values typed, after any default.
    const paths = many
      ? collected.slice(Math.max(0, collected.length - kept.length))
      : [parsed];
    const anchored = kept.map((value, position) =>
      anchorLaunchValue(argv, reader, paths[position], value)
    );
    command.setOptionValueWithSource(
      option.attributeName(),
      many
        ? [...collected.slice(0, collected.length - paths.length), ...anchored]
        : anchored[0],
      'cli'
    );
  }
}

/**
 * Anchors every path the dispatched `command` takes for one of its
 * arguments marked with `markLaunchPath`, in the argument its action is
 * handed and in its argv token. Commander hands each argument the operand at
 * its position in `args`, and a variadic last argument every operand from
 * there on.
 */
function anchorLaunchArguments(
  argv: string[],
  command: Command,
  args: readonly ArgvToken[]
): void {
  for (const [position, argument] of command.registeredArguments.entries()) {
    const reader = launchPathReader(argument);
    if (reader === undefined) continue;
    const taken = argument.variadic
      ? args.slice(position)
      : args.slice(position, position + 1);
    if (taken.length === 0) continue;
    const parsed: unknown = command.processedArgs[position];
    const paths: unknown[] =
      argument.variadic && Array.isArray(parsed) ? parsed : [parsed];
    const anchored = taken.map(({ token, index }, offset) =>
      anchorLaunchValue(argv, reader, paths[offset], {
        index,
        typed: token,
      })
    );
    command.processedArgs[position] = argument.variadic
      ? anchored
      : anchored[0];
  }
}

/**
 * The command line dispatch parses. Commander answers `help <command>`
 * itself, skipping the dispatch hooks that gate a flagged command and mount
 * a droid command group, so it takes the `<command> --help` path instead.
 */
function dispatchArgv(): string[] {
  return process.argv[2] === 'help'
    ? [...process.argv.slice(0, 2), ...process.argv.slice(3), '--help']
    : [...process.argv];
}

/** The `--cwd` dispatch could not enter, as resolved, and why. */
interface RequestedWorkingDirectoryFailure {
  path: string;
  cause: unknown;
}

/**
 * Enters `--cwd` and returns the argv the run is launched with from there.
 *
 * `--cwd` names the directory the run settles in. The sandbox scan reads
 * that directory's settings and the whole-process seal anchors its
 * filesystem policy at the process cwd, so the process enters it here,
 * before either. Paths typed at launch keep meaning the launch directory:
 * when the run moves (`--cwd`, or `--worktree` later in its entrypoint),
 * they are made absolute first, in the parsed options and arguments and in
 * the returned argv alike, because the sealed child and an update restart
 * are both re-executed with that argv from this cwd, where a relative value
 * would resolve a second time. The paths a parent CLI hands down in the
 * environment were anchored the same way by the process entrypoint, before
 * its first configuration read. A `--cwd` that cannot be entered is returned
 * as the `failure` the dispatch hook refuses; `process.argv` is never
 * changed.
 */
function enterRequestedWorkingDirectory(actionCommand: Command): {
  argv: string[];
  failure?: RequestedWorkingDirectoryFailure;
} {
  const argv = dispatchArgv();
  const chain = dispatchChain(actionCommand);
  const given = (name: string): boolean =>
    chain.some((command) => command.getOptionValueSource(name) === 'cli');
  if (!given('cwd') && !given('worktree')) return { argv };
  const { values, args } = readDispatchCommandLine(chain, argv);
  for (const [command, read] of values) anchorLaunchPaths(argv, command, read);
  anchorLaunchArguments(argv, actionCommand, args);
  // `--cwd` is itself a launch path, anchored above. The run settles in the
  // deepest command's; an empty one names no directory, so its entrypoint
  // falls back to its parent's.
  const cwd = chain
    .map((command): unknown => command.getOptionValue('cwd'))
    .findLast(
      (value): value is string => typeof value === 'string' && value !== ''
    );
  if (cwd === undefined) return { argv };
  try {
    process.chdir(cwd);
  } catch (cause) {
    return { argv, failure: { path: cwd, cause } };
  }
  return { argv };
}

program
  .name('droid')
  .description("Droid - Factory's AI coding agent in your terminal")

  .version(process.env.CLI_VERSION || 'unknown', '-v, --version')
  .enablePositionalOptions()
  .arguments('[prompt...]')
  .helpOption('-h, --help', 'display help for command')
  .addHelpText(
    'after',
    `
Examples:
  droid "review app.tsx"              Start with an initial prompt
  droid                               Start interactive mode (default)
  droid resume                        Pick a previous session to resume
  droid exec "analyze this file"      Run non-interactively (for scripts/automation)
  droid exec -f prompt.txt            Execute from file (non-interactive)
  droid update                        Check for and install updates manually

For more details, see: https://docs.factory.ai/cli/getting-started/overview`
  );

// Surface TUI options on root program for --help display
for (const opt of makeTuiOptions()) {
  program.addOption(opt);
}

// Visible commands
program.addCommand(makeResumeCmd());
program.addCommand(makeExecCmd());
program.addCommand(makeDaemonCmd());
program.addCommand(makeSearchCmd());
program.addCommand(makeUpdateCmd());
program.addCommand(makeMcpCmd());
program.addCommand(makePluginCmd());
program.addCommand(makeComputerCmd());
program.addCommand(makeDoctorCmd());

// Hidden commands
registerDroidCommandGroups(program);
registerDatasetCmd(program);
registerSpaceCmd(program);
registerImportCmd(program);
registerAutomationCmd(program);
program.addCommand(makePullRequestCmd(), { hidden: true });
program.addCommand(makeWikiReadCmd(), { hidden: true });
program.addCommand(makeWikiSearchCmd(), { hidden: true });
program.addCommand(makeWikiUploadCmd(), { hidden: true });
program.addCommand(makeRecordTriageInputCmd(), { hidden: true });
program.addCommand(makeStatuslineProbeCmd(), { hidden: true });
program.addCommand(makeSessionIndexRefreshCmd(), { hidden: true });
program.addCommand(makeExitCourierCmd(), { hidden: true });
program.addCommand(makeRulesCmd(), { hidden: true });

// Default command: TUI (interactive mode + inline prompts)
program.addCommand(makeTuiCmd(), { isDefault: true, hidden: true });

program.exitOverride();

/** Parses argv and routes to the selected entrypoint. */
export async function runCli(): Promise<void> {
  // Exits that go through the shutdown coordinator (`exitWithCode`, the
  // owned process host, this router's own fall-through below) wait for tracked
  // stdio writes before `process.exit()`. Emergency exits (startup crashes,
  // Ctrl-C before the TUI mounts, helper and supervisor processes) call
  // `process.exit` directly and do not. Entrypoints load the coordinator
  // lazily, so the router arms tracking ahead of any command output.
  trackStdioWrites();

  const recorder = getStartupTraceRecorder();
  const dispatchId = recorder.beginOperation({
    name: SpanName.CLI_STARTUP_PHASE,
    phase: StartupPhase.Dispatch,
  });

  // Root preAction hooks run before every subcommand's action (and before the
  // subcommands' own preAction hooks), so whole-process sandbox re-exec is
  // guaranteed to happen before any entrypoint code executes.
  program.hook('preAction', async (_thisCommand, actionCommand) => {
    // Dispatch is the authority on which command runs; argv heuristics
    // misread separate-token option values like `--cwd daemon`.
    setResolvedSubcommand(actionCommand.name());
    recorder.endOperation(dispatchId, {
      outcome: StartupOperationOutcome.Success,
    });
    const sandboxId = recorder.beginOperation({
      name: SpanName.CLI_STARTUP_PHASE,
      phase: StartupPhase.SandboxEnsure,
    });
    try {
      // Before the sandbox, so its unsandboxed supervisor gives back what the
      // sealed child created.
      if (process.geteuid?.() === 0) {
        const { chownToSudoUserOnExit } =
          await import('@/utils/filePermissions');
        chownToSudoUserOnExit();
      }
      const { argv: launchArgv, failure: cwdFailure } =
        enterRequestedWorkingDirectory(actionCommand);
      setLaunchArgv(launchArgv);
      // A run whose `--cwd` could not be entered would go on from the launch
      // directory: the scan and seal would read the wrong one, and exec would
      // initialize its settings and warm its default model, whose credential
      // helper may run, before its own validation. Every command is refused
      // here instead, with exec's message and the operating system's reason,
      // through the exit Commander's own usage errors take; nothing is
      // initialized yet for the shutdown coordinator. The locale is loaded
      // on this path alone: every dispatch that goes on initializes it in
      // its own entrypoint.
      if (cwdFailure) {
        recorder.closeRoot(undefined, StartupOperationOutcome.Error);
        const { initI18n } = await import('@/i18n');
        const message = initI18n().t('commands:exec.errorChangingDirectory', {
          path: cwdFailure.path,
        });
        const reason =
          cwdFailure.cause instanceof Error
            ? cwdFailure.cause.message
            : String(cwdFailure.cause);
        program.error(`${message}\n${reason}`);
      }
      await ensureWholeProcessSandboxBeforeEntrypoint(
        launchArgv,
        inheritedSettingsPath(actionCommand)
      );
      recorder.endOperation(sandboxId, {
        outcome: StartupOperationOutcome.Success,
      });
    } catch (error) {
      recorder.endOperation(sandboxId, {
        outcome: StartupOperationOutcome.Error,
      });
      throw error;
    }
  });

  try {
    await program.parseAsync(dispatchArgv());
    // Route the natural-exit path through the shutdown coordinator so pending
    // telemetry/customer-metrics flushes complete and the event loop drains.
    // TUI/exec/daemon either never resolve parseAsync or call exitWithCode
    // themselves; lightweight subcommands fall through to here.
    // Lightweight subcommands report failure by setting process.exitCode;
    // the shutdown coordinator would otherwise overwrite it with 0.
    const { exitWithCode } = await import('@/utils/exitWithCode');
    await exitWithCode(
      typeof process.exitCode === 'number' ? process.exitCode : 0
    );
  } catch (err) {
    // Commander throws on --version/--help with exitOverride; preserve its
    // exit code, and let the text it just wrote reach a slow pipe. Nothing is
    // initialized before that text prints, so the coordinator's cleanup steps
    // (environment, telemetry) would only log failures after the help output.
    if (typeof err === 'object' && err !== null && 'exitCode' in err) {
      await drainStdio();
      process.exit((err as { exitCode?: number }).exitCode ?? 1);
    }
    // Close the startup root as failed directly on the recorder: importing
    // the projection layer here would add module weight to every dispatch.
    recorder.closeRoot(undefined, StartupOperationOutcome.Error);
    throw err;
  }
}
