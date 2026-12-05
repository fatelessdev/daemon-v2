import { realpathSync } from 'node:fs';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { isTestEnvironment } from '@factory/environment';
import { logInfo, logWarnOnce } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  CommandPolicyEngine,
  CommandPolicyMode,
  getLegacyAllowedPatterns,
  HandWrittenLowering,
  isCommandPolicySourceSkipped,
  LegacyAllowlist,
  type PolicyDecision,
  type ReadonlyLegacyAllowlist,
} from '@factory/utils/rules';
import {
  dequoteShellWord,
  extractCommandSegments,
  extractNormalizedCommands,
  hasUnprovenCommandPrefix,
  NON_SHELL_WHITESPACE,
  normalizeExecutableToken,
  segmentHasUnsafeOutputRedirect,
  stripShellWrapper,
  tokenizeRespectingQuotes,
  wordHasUnprovenSpelling,
} from '@factory/utils/shell';

import { getI18n } from '@/i18n';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  createCommandPolicyEngine,
  getCommandPolicyComparisonLogMetadata,
} from '@/services/commandPolicy';
import {
  DEFAULT_COMMAND_ALLOWLIST,
  DEFAULT_COMMAND_BLOCKLIST,
  DEFAULT_COMMAND_DENYLIST,
  NEUTRAL_FILTER_COMMANDS,
} from '@/services/constants';
import { getSettingsService } from '@/services/SettingsService';
import type {
  CommandPolicyComparison,
  CommandPolicySettings,
} from '@/services/types';

// Stateless and deterministic, so one instance serves every evaluator.
const shellLowering = new HandWrittenLowering();

/**
 * Bound on the decision memo. A transcript re-render asks about every Execute
 * row in the same order, so a memo smaller than the transcript's distinct
 * commands evicts each entry before it is asked about again and misses every
 * time. The bound sits far above that count and still keeps the map from
 * growing with session length.
 */
const DECISION_MEMO_LIMIT = 4096;

type CommandPolicySettingsSource = () => CommandPolicySettings;

const BUILT_IN_ALLOWED_COMMANDS: ReadonlyLegacyAllowlist = new LegacyAllowlist(
  DEFAULT_COMMAND_ALLOWLIST
);

/** The git subcommands the built-in allowlist approves. */
const GIT_READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set(
  DEFAULT_COMMAND_ALLOWLIST.filter((command) => command.startsWith('git ')).map(
    (command) => command.slice('git '.length)
  )
);

/**
 * Git global flags that change neither the subcommand nor what it runs. Any
 * other global option may inject configuration (`-c`), pick the programs git
 * runs (`--exec-path`), take the subcommand as its value (`--namespace status
 * push`), or point git at a repository whose config the workspace controls,
 * such as a committed bare repository (`-C`, `--git-dir`).
 */
const GIT_GLOBAL_SAFE_FLAGS: ReadonlySet<string> = new Set([
  '--no-pager',
  '-P',
  '--no-optional-locks',
  '--literal-pathspecs',
  '--no-replace-objects',
]);

/**
 * The operator of a redirection the output redirect check has already proven
 * harmless. The rest of the word is still checked: an input redirection can
 * follow a duplication (`2>&1<${BASH_CMDS[ls]:=./evil}`).
 */
const OUTPUT_REDIRECT_OPERATOR = /^[0-9]*&?>[>|]?(?:&(?:[0-9]+-?|-)?)?/;

/** Wrapper shells whose `-c` payload the read-only check can prove. */
const POSIX_SHELL_WRAPPERS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
]);

const SHELL_WRAPPER_COMMAND_FLAG = /^-l?c$/;

/**
 * Glob syntax zsh adds under EXTENDED_GLOB, which a startup file can turn on.
 * `^x` matches every file except x, so `zsh -lc 'git diff ^none'` hands git
 * a workspace file named `--output=victim.txt`. The other extended operators
 * need syntax the read-only check already rejects (`#`), or a pattern before
 * them (`~`).
 */
const ZSH_EXTENDED_GLOB_CHARS: ReadonlySet<string> = new Set(['^']);

/**
 * Long options of the allowlisted git reads that write files, turn on
 * external diff and text-conversion programs, hand the read to git's help
 * viewer (`--help`), which runs the program `man.<viewer>.cmd` names, or
 * re-merge a merge's parents (`--remerge-diff`), which runs any merge driver
 * the repository configures.
 */
const UNSAFE_GIT_LONG_OPTIONS = [
  'output',
  'ext-diff',
  'textconv',
  'help',
  'remerge-diff',
] as const;

/** `--diff-merges` values that select `--remerge-diff`. */
const GIT_REMERGE_DIFF_MERGES_VALUES: ReadonlySet<string> = new Set([
  'remerge',
  'r',
]);

/** A real option that git matches exactly, though it prefixes `--textconv`. */
const GIT_TEXT_OPTION = 'text';

/**
 * The parsers behind these reads take long options only in full today, but
 * git's parse-options accepts any unambiguous prefix, so prefixes such as
 * `--outp=file` are rejected too.
 */
function isUnsafeGitSubcommandOption(word: string): boolean {
  if (!word.startsWith('--')) return false;
  const name = word.slice(2).split('=', 1)[0]!;
  return (
    name.length > 0 &&
    name !== GIT_TEXT_OPTION &&
    UNSAFE_GIT_LONG_OPTIONS.some((option) => option.startsWith(name))
  );
}

/**
 * The command a wrapper such as `bash -c '...'` hands its shell, or undefined
 * when the outer shell may expand or split it differently than
 * `stripShellWrapper` reads it. Inner quotes do not make the outer shell's
 * expansions inert: in `bash -c "ls '${BASH_CMDS[bash]:=./evil}'"` the outer
 * Bash expands the parameter before the wrapper runs.
 */
function provenShellWrapperPayload(command: string): string | undefined {
  const [shell, flag, payload, ...rest] = tokenizeRespectingQuotes(command);
  if (
    shell === undefined ||
    flag === undefined ||
    payload === undefined ||
    rest.length > 0 ||
    !POSIX_SHELL_WRAPPERS.has(shell) ||
    !SHELL_WRAPPER_COMMAND_FLAG.test(flag) ||
    wordHasUnprovenSpelling(payload)
  ) {
    return undefined;
  }
  const inner = dequoteShellWord(payload);
  if (
    shell === 'zsh' &&
    tokenizeRespectingQuotes(inner).some((word) =>
      wordHasUnprovenSpelling(word, ZSH_EXTENDED_GLOB_CHARS)
    )
  ) {
    return undefined;
  }
  return inner;
}

/**
 * The `cmd /c` prefix `stripShellWrapper` unwraps, and the characters that
 * make CMD run a payload differently than the parsers read it: it splits on
 * `&` and `|` and honors redirections, escapes, expansions, and groups even
 * inside single quotes, and its quote rules are not POSIX ones.
 */
const CMD_WRAPPER_PREFIX = /^cmd(?:\.exe)?\s+\/c\s+/;
const CMD_PAYLOAD_SPECIAL_CHARS = /["'&|<>^%!()\r\n]/;

/** A `cmd /c` payload CMD runs as the single command the parsers read. */
function isProvenCmdWrapper(command: string): boolean {
  const match = CMD_WRAPPER_PREFIX.exec(command);
  return (
    match !== null &&
    !CMD_PAYLOAD_SPECIAL_CHARS.test(command.slice(match[0].length))
  );
}

/** `--diff-merges=remerge`, or `--diff-merges` with `remerge` as the next word. */
function selectsRemergeDiff(word: string, next: string | undefined): boolean {
  const value = word.startsWith('--diff-merges=')
    ? word.slice('--diff-merges='.length)
    : word === '--diff-merges'
      ? next
      : undefined;
  return value !== undefined && GIT_REMERGE_DIFF_MERGES_VALUES.has(value);
}

/** A POSIX path without trailing slashes, keeping the root as `/`. */
function trimTrailingSlashes(directory: string): string {
  return directory.replace(/\/+$/, '') || '/';
}

/**
 * Whether `target`, a dequoted `cd` or `git -C` argument, spells the
 * directory the command already runs in, as given or fully resolved. Moving
 * there cannot point git at a repository other than the one it would
 * discover anyway.
 *
 * The match is on spelling, never on resolving `target`: Node and `cd`
 * resolve `..` before symlinks and `git -C` after them, so `/repo/jump/..`
 * with a committed `jump -> evil.git/objects` resolves to `/repo` here but
 * runs git in `/repo/evil.git`.
 */
function isWorkingDirectory(
  target: string | undefined,
  workingDirectory: string | undefined
): boolean {
  if (target === undefined || workingDirectory === undefined) return false;
  const spelled = trimTrailingSlashes(target);
  if (
    !spelled.startsWith('/') ||
    spelled.split('/').some((part) => part === '.' || part === '..')
  ) {
    return false;
  }
  if (spelled === trimTrailingSlashes(workingDirectory)) return true;
  try {
    // A resolved path has no symlinks or dot segments, so `cd`, `git -C`
    // and the working directory all land on the same directory.
    return spelled === realpathSync(workingDirectory);
  } catch {
    // A working directory that no longer resolves has no other spelling.
    return false;
  }
}

/**
 * Index of git's subcommand in its dequoted arguments: the first word past
 * the global flags a read may carry, or -1 when there is none. `-C` counts
 * only when `isAllowedDirectory` accepts its value.
 */
function gitSubcommandIndex(
  args: readonly string[],
  isAllowedDirectory: (directory: string) => boolean
): number {
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!;
    if (GIT_GLOBAL_SAFE_FLAGS.has(word)) continue;
    const directory = args[index + 1];
    if (
      word === '-C' &&
      directory !== undefined &&
      isAllowedDirectory(directory)
    ) {
      index++;
      continue;
    }
    return index;
  }
  return -1;
}

function gitSegmentIsReadOnly(
  words: readonly string[],
  workingDirectory: string | undefined
): boolean {
  const args = words.slice(1).map(dequoteShellWord);
  const index = gitSubcommandIndex(args, (directory) =>
    isWorkingDirectory(directory, workingDirectory)
  );
  // The allowlist match skips quoted words, so it may have approved a
  // different subcommand than the one git runs (`git "stash" -m show`).
  // Every later word is checked, `--` included: an option that takes a value
  // can consume `--`, leaving the next word an option (`--decorate-refs --`).
  const options = args.slice(index + 1);
  return (
    index !== -1 &&
    GIT_READ_ONLY_SUBCOMMANDS.has(args[index]!) &&
    !options.some(
      (word, i) =>
        isUnsafeGitSubcommandOption(word) ||
        selectsRemergeDiff(word, options[i + 1])
    )
  );
}

/**
 * The checks the legacy allowlist leaves to its callers: the segment starts
 * with its executable (no environment assignment or wrapper such as `sudo`
 * or `env`), names it without a path, writes no file through a redirect,
 * spells every word literally, and passes git no option that loads
 * configuration, runs an external program, or writes output.
 */
function segmentIsReadOnly(
  rawSegment: string,
  words: readonly string[],
  workingDirectory: string | undefined
): boolean {
  const executable = words[0];
  if (
    executable === undefined ||
    hasUnprovenCommandPrefix(words) ||
    segmentHasUnsafeOutputRedirect(rawSegment)
  ) {
    return false;
  }
  // The allowlist matches the executable's base name, which proves nothing
  // about a path such as `./ls` that the workspace may control.
  if (/[/\\]/.test(executable) || wordHasUnprovenSpelling(executable)) {
    return false;
  }
  // An expanding argument can run a command or rebind one (`ls
  // ${BASH_CMDS[ls]:=./evil}`), and a glob or brace can expand into an
  // option this check never saw.
  if (
    words
      .slice(1)
      .some((word) =>
        wordHasUnprovenSpelling(word.replace(OUTPUT_REDIRECT_OPERATOR, ''))
      )
  ) {
    return false;
  }
  return normalizeExecutableToken(executable) === 'git'
    ? gitSegmentIsReadOnly(words, workingDirectory)
    : true;
}

/**
 * Global options that run a git read the way the daemon runs its own
 * (`git-diff-data-builder.ts`): no optional index writes, no fsmonitor, no
 * external diff. Repository config can also point the pager and signature
 * verification at a program, so those are off too, and hooks are off because
 * diff's index refresh fires `post-index-change`. No transport is allowed, so
 * a partial clone cannot lazily fetch a missing object, which would contact
 * the remote, run its configured programs, and write to the object store.
 * `-m` and `--diff-merges=on` take their format from `log.diffMerges`,
 * which repository config can set to `remerge`, running its merge drivers.
 */
const SAFE_GIT_READ_GLOBAL_OPTIONS = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'diff.external=',
  '-c',
  'log.showSignature=false',
  '-c',
  'gpg.program=false',
  '-c',
  'gpg.ssh.program=false',
  '-c',
  'gpg.x509.program=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'protocol.allow=never',
  '-c',
  'log.diffMerges=separate',
] as const;

/** Per-subcommand options that turn off configured diff and textconv drivers. */
const SAFE_GIT_READ_SUBCOMMAND_OPTIONS: ReadonlyMap<string, readonly string[]> =
  new Map([
    ['diff', ['--no-ext-diff', '--no-textconv']],
    ['log', ['--no-ext-diff', '--no-textconv']],
    ['show', ['--no-ext-diff', '--no-textconv']],
    ['blame', ['--no-textconv']],
  ]);

function isGitSegment(words: readonly string[]): boolean {
  return normalizeExecutableToken(words[0] ?? '') === 'git';
}

/**
 * What a shell wrapper may hand its shell, both as `stripShellWrapper` reads
 * it and as the shell dequotes it (`sh -c "bash -c 'x \"y\"'"`). Empty when
 * the command is not a wrapper.
 */
function shellWrapperPayloads(command: string): string[] {
  const stripped = stripShellWrapper(command);
  if (stripped === command.trim()) return [];
  const payload = tokenizeRespectingQuotes(command)[2];
  return payload === undefined
    ? [stripped]
    : [stripped, dequoteShellWord(payload)];
}

/**
 * Whether git runs anywhere in a command, through every layer of shell
 * wrappers, including a wrapper in a later segment (`ls && bash -c '...'`).
 */
function runsGitAtAnyDepth(command: string): boolean {
  const payloads = shellWrapperPayloads(command);
  if (payloads.length > 0) return payloads.some(runsGitAtAnyDepth);
  return extractCommandSegments(command).some(
    ({ raw }) =>
      isGitSegment(tokenizeRespectingQuotes(raw)) ||
      (shellWrapperPayloads(raw).length > 0 && runsGitAtAnyDepth(raw))
  );
}

function safeGitReadSegment(words: readonly string[]): string {
  const [git, ...args] = words;
  // The read-only proof already limited `-C` to the working directory.
  const index = gitSubcommandIndex(args.map(dequoteShellWord), () => true);
  const head = index === -1 ? args : args.slice(0, index + 1);
  const subcommand = index === -1 ? '' : dequoteShellWord(args[index]!);
  return [
    git,
    ...SAFE_GIT_READ_GLOBAL_OPTIONS,
    ...head,
    ...(SAFE_GIT_READ_SUBCOMMAND_OPTIONS.get(subcommand) ?? []),
    ...(index === -1 ? [] : args.slice(index + 1)),
  ].join(' ');
}

interface CommandPolicyEvaluation {
  decision: PolicyDecision;
  comparison?: CommandPolicyComparison;
}

// Hermetic under test so a developer's settings.json never leaks into unit
// runs; tests that want the user-rule wiring inject their own source.
const defaultCommandPolicySettingsSource: CommandPolicySettingsSource = () =>
  isTestEnvironment()
    ? {
        revision: 0,
        permissionRuleSources: { ordered: [], diagnostics: [] },
        legacyLists: {
          allowlist: DEFAULT_COMMAND_ALLOWLIST,
          denylist: DEFAULT_COMMAND_DENYLIST,
          blocklist: DEFAULT_COMMAND_BLOCKLIST,
        },
      }
    : getSettingsService().getCommandPolicySettings();

export class SessionConfigService {
  /**
   * Session-scoped "always allow" approvals, kept separate from the compiled
   * settings policy so the rules engine can honor them without re-granting
   * the whole legacy default allowlist.
   */
  private sessionApprovals = new LegacyAllowlist();

  private engineCache: {
    revision: number;
    mode: CommandPolicyMode;
    engine: CommandPolicyEngine;
    legacyEngine: CommandPolicyEngine | undefined;
  } | null = null;

  /**
   * One confirmation pass asks about the same command several times (gate,
   * prompt copy, executor re-check), and transcript re-renders repeat the
   * question per Execute row, so decisions are memoized per command. Each
   * memo is dropped whenever the engine or session approvals change.
   */
  private decisionMemo = new Map<string, CommandPolicyEvaluation>();

  private readonly commandPolicySettingsSource: CommandPolicySettingsSource;

  constructor(
    commandPolicySettingsSource: CommandPolicySettingsSource = defaultCommandPolicySettingsSource
  ) {
    this.commandPolicySettingsSource = commandPolicySettingsSource;
  }

  private isRulesEngineEnabled(): boolean {
    return getFlag(FactoryFeatureFlags.CliRulesEngine);
  }

  private getEngine(): CommandPolicyEngine {
    const mode = this.isRulesEngineEnabled()
      ? CommandPolicyMode.Rules
      : CommandPolicyMode.Legacy;
    const settings = this.commandPolicySettingsSource();
    if (
      this.engineCache?.revision === settings.revision &&
      this.engineCache.mode === mode
    ) {
      return this.engineCache.engine;
    }

    const engine = createCommandPolicyEngine({
      mode,
      settings,
      lowering: shellLowering,
    });
    if (mode === CommandPolicyMode.Rules) {
      const report = engine.getCompilationReport();
      const skippedSources = report.sources.filter(({ status }) =>
        isCommandPolicySourceSkipped(status)
      ).length;
      const failureCount =
        settings.permissionRuleSources.diagnostics.length +
        skippedSources +
        report.invalid.length +
        report.failedTests.length;
      if (failureCount > 0) {
        // Count only. Rule ids, definitions, source paths, and test commands
        // are user-authored and must not reach logs or telemetry.
        logWarnOnce(
          'permission-rules-compile',
          'some permission rule sources or rules were skipped',
          { count: failureCount }
        );
      }
    }

    const legacyEngine =
      mode === CommandPolicyMode.Rules
        ? createCommandPolicyEngine({
            mode: CommandPolicyMode.Legacy,
            settings,
            lowering: shellLowering,
          })
        : undefined;
    this.engineCache = {
      revision: settings.revision,
      mode,
      engine,
      legacyEngine,
    };
    this.decisionMemo.clear();
    return engine;
  }

  /**
   * Single policy decision for an Execute command: block/ask/allow/no-match.
   * Routes through the legacy allow/deny/block lists or, behind the
   * CliRulesEngine flag, the structured rules engine with value-based
   * replacement of recognized defaults and unchanged custom legacy prefixes.
   * `no-match` means the caller's autonomy/risk gate decides.
   */
  public evaluateCommandPolicy(fullCommand: string): PolicyDecision {
    const engine = this.getEngine();

    const memo = this.decisionMemo.get(fullCommand);
    if (memo !== undefined) return memo.decision;

    let decision = engine.evaluate(fullCommand);
    const legacy = this.engineCache?.legacyEngine?.evaluate(fullCommand);
    // Compare settings policy only, before session approvals or the caller's
    // hook/autonomy/confirmation gates. The baseline never controls execution.
    const comparison =
      legacy === undefined ? undefined : { legacy, rules: decision };
    if (comparison !== undefined) {
      logInfo(
        '[CommandPolicy] Legacy/rules comparison',
        getCommandPolicyComparisonLogMetadata(comparison)
      );
    }
    // An allow matched on a wrapper's payload counts only when the shell runs
    // that payload as parsed; otherwise the caller's gates decide. Confirmation
    // evaluates raw model input, where the command may be missing.
    const wrapperProven =
      typeof fullCommand !== 'string' || this.isShellWrapperProven(fullCommand);
    if (decision.decision === 'allow' && !wrapperProven) {
      decision = { decision: 'no-match' };
    }
    if (decision.decision === 'no-match' && wrapperProven) {
      const patterns = getLegacyAllowedPatterns(
        stripShellWrapper(fullCommand),
        this.sessionApprovals,
        NEUTRAL_FILTER_COMMANDS
      );
      if (patterns !== undefined) {
        decision = {
          decision: 'allow',
          source: 'legacy-allowlist',
          patterns,
        };
      }
    }

    if (memo === undefined && this.decisionMemo.size >= DECISION_MEMO_LIMIT) {
      const oldest = this.decisionMemo.keys().next().value;
      if (oldest !== undefined) this.decisionMemo.delete(oldest);
    }
    this.decisionMemo.set(fullCommand, { decision, comparison });
    return decision;
  }

  /**
   * Whether a parser that unwraps one shell wrapper reads the command the way
   * the shell runs it: there is no wrapper, a POSIX shell wrapper with a
   * proven payload, or a `cmd /c` payload free of quotes and CMD special
   * characters, unless `acceptCmd` is false. A command with whitespace the
   * shell does not split on never qualifies.
   */
  public isShellWrapperProven(
    fullCommand: unknown,
    { acceptCmd = true }: { acceptCmd?: boolean } = {}
  ): boolean {
    if (typeof fullCommand !== 'string') return false;
    if (NON_SHELL_WHITESPACE.test(fullCommand)) return false;
    const command = fullCommand.trim();
    return (
      stripShellWrapper(command) === command ||
      provenShellWrapperPayload(command) !== undefined ||
      (acceptCmd && isProvenCmdWrapper(command))
    );
  }

  /**
   * Whether a command is provably read-only for a session that must never
   * widen beyond reads, such as a /btw side chat. Only the built-in default
   * allowlist and neutral filters count; user allow entries, allow rules, and
   * session approvals do not, because they record what the user accepts in a
   * session that can write.
   *
   * `workingDirectory` is where the command runs. Git may follow `cd` or
   * `-C` only to that directory, which models name to be explicit about the
   * repository they read.
   */
  public isBuiltInReadOnlyCommand(
    fullCommand: string,
    options: { workingDirectory?: string } = {}
  ): boolean {
    if (NON_SHELL_WHITESPACE.test(fullCommand)) return false;
    const command = fullCommand.trim();
    if (stripShellWrapper(command) !== command) {
      const payload = provenShellWrapperPayload(command);
      // A nested wrapper's payload is proven the same way, layer by layer.
      return (
        payload !== undefined && this.isBuiltInReadOnlyCommand(payload, options)
      );
    }
    if (
      getLegacyAllowedPatterns(
        command,
        BUILT_IN_ALLOWED_COMMANDS,
        NEUTRAL_FILTER_COMMANDS
      ) === undefined
    ) {
      return false;
    }
    const segments = extractCommandSegments(command).map(({ raw }) => ({
      raw,
      words: tokenizeRespectingQuotes(raw),
    }));
    if (
      !segments.every(({ raw, words }) =>
        segmentIsReadOnly(raw, words, options.workingDirectory)
      )
    ) {
      return false;
    }
    // The allowlist skips `cd`, which can move git into a repository the
    // workspace controls, such as a committed bare repository whose config
    // sets core.fsmonitor. A `cd` to the working directory moves nowhere.
    const segmentWords = segments.map(({ words }) => words);
    return (
      !segmentWords.some(isGitSegment) ||
      segmentWords.every(
        (words) =>
          normalizeExecutableToken(words[0] ?? '') !== 'cd' ||
          (words.length === 2 &&
            isWorkingDirectory(
              dequoteShellWord(words[1]!),
              options.workingDirectory
            ))
      )
    );
  }

  /**
   * The command with every git segment rewritten to run with config-driven
   * programs and optional locks off, for a session whose git reads must not
   * run anything the repository's config names. Undefined when git runs
   * inside a shell wrapper at any depth, since no wrapper's payload is
   * rewritten. Expects a command {@link isBuiltInReadOnlyCommand} proved,
   * whose words are spelled literally.
   */
  public forceSafeGitReads(fullCommand: string): string | undefined {
    const command = fullCommand.trim();
    if (stripShellWrapper(command) !== command) {
      return runsGitAtAnyDepth(command) ? undefined : fullCommand;
    }
    const segments = extractCommandSegments(command).map(({ raw }) => ({
      raw,
      words: tokenizeRespectingQuotes(raw),
    }));
    if (
      segments.some(
        ({ raw }) =>
          shellWrapperPayloads(raw).length > 0 && runsGitAtAnyDepth(raw)
      )
    ) {
      return undefined;
    }
    if (!segments.some(({ words }) => isGitSegment(words))) {
      return fullCommand;
    }
    let rewritten = '';
    let cursor = 0;
    for (const { raw, words } of segments) {
      const start = command.indexOf(raw, cursor);
      if (start === -1) return undefined;
      rewritten +=
        command.slice(cursor, start) +
        (isGitSegment(words) ? safeGitReadSegment(words) : raw);
      cursor = start + raw.length;
    }
    return rewritten + command.slice(cursor);
  }

  public getCommandPolicyComparison(
    fullCommand: string
  ): CommandPolicyEvaluation['comparison'] {
    this.evaluateCommandPolicy(fullCommand);
    return this.decisionMemo.get(fullCommand)?.comparison;
  }

  /**
   * Get the extracted command(s) from a full command string.
   * Uses a simple approach: finds command words and handles git/npm subcommands specially.
   */
  public getExtractedCommands(fullCommand: string): string[] {
    return extractNormalizedCommands(fullCommand);
  }

  public addAllowedCommand(fullCommand: string): void {
    this.sessionApprovals.addEntry(fullCommand);
    this.decisionMemo.clear();
  }

  public isCommandAllowed(fullCommand: string): boolean {
    return this.evaluateCommandPolicy(fullCommand).decision === 'allow';
  }

  /**
   * Whether the command policy decides `ask` for a command, from a deny-list
   * entry, an `ask` rule, or a built-in safeguard.
   */
  public isAlwaysAskCommand(fullCommand: string): boolean {
    return this.evaluateCommandPolicy(fullCommand).decision === 'ask';
  }

  /**
   * Whether a command is hard-blocked. Unlike an always-ask command (which can
   * be manually approved), a blocked command can never run and can never be
   * approved, and does not honor the denylist's excluded-path carve-out.
   */
  public isCommandBlocked(fullCommand: string): boolean {
    return this.evaluateCommandPolicy(fullCommand).decision === 'block';
  }

  /**
   * The rejection the model receives for a hard-blocked command, naming the
   * matched blocklist entry or rule and, when the rule carries one, its
   * author's reason. Null when the command is not blocked.
   */
  public getBlockedCommandMessage(fullCommand: string): string | null {
    const decision = this.evaluateCommandPolicy(fullCommand);
    if (decision.decision !== 'block') {
      return null;
    }
    const pattern =
      decision.source === 'legacy-blocklist'
        ? decision.pattern
        : decision.ruleId;
    const reason = decision.source === 'rule' ? decision.reason : undefined;
    return reason === undefined
      ? getI18n().t('common:toolExecution.blockedCommand', { pattern })
      : getI18n().t('common:toolExecution.blockedCommandWithReason', {
          pattern,
          reason,
        });
  }

  // Reset the config (useful for testing or new sessions)
  public reset(): void {
    this.sessionApprovals = new LegacyAllowlist();
    this.engineCache = null;
    this.decisionMemo.clear();
  }
}

const sessionConfigDescriptor = createAgentServiceDescriptor({
  name: 'SessionConfigService',
  lifecycle: 'cwd',
  create: () => new SessionConfigService(),
});
const processSessionConfig = new SessionConfigService();

// Preserve existing callers while isolating approvals and policy caches.
export const sessionConfigService = new Proxy(processSessionConfig, {
  get: (_target, property) => {
    const target =
      getAgentScopedService(sessionConfigDescriptor) ?? processSessionConfig;
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
