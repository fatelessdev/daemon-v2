import * as path from 'path';

import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_STATE_FILE,
  AUTOMATIONS_DIR_NAME,
} from '@factory/common/automations';
import { expandTilde, resolveWriteTarget } from '@factory/runtime/shell';
import { extractExecutableInvocationsWithContext } from '@factory/utils/shell';

import { parseGitInvocation } from '@/tools/executors/client/shell/git-scope-planner';

const escapeRegExp = (segment: string): string =>
  segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Path separator on any platform, absolute or relative paths. */
const SEP = String.raw`[/\\]`;

/** `<...>/.factory[-dev]/automations/<name>`: one automation's scaffold. */
const AUTOMATION_DIR_PREFIX =
  `(^|${SEP})\\.factory(-dev)?${SEP}${escapeRegExp(AUTOMATIONS_DIR_NAME)}` +
  `${SEP}[^/\\\\]+`;

/**
 * Matches `<...>/.factory[-dev]/automations/<name>/memory/state.json`,
 * composed from the canonical layout constants so a layout change cannot
 * leave the guard matching a stale path.
 */
const AUTOMATION_STATE_FILE_PATTERN = new RegExp(
  `${AUTOMATION_DIR_PREFIX}${SEP}${escapeRegExp(AUTOMATION_MEMORY_DIR)}` +
    `${SEP}${escapeRegExp(AUTOMATION_STATE_FILE)}$`,
  'i'
);

/**
 * Matches a path strictly beneath an automation directory. The directory
 * itself is deliberately not matched: cloning a scaffold kept in git *as*
 * the automation directory is a legitimate way to install one, and the
 * daemon mirrors only `memory/` and `skills/` beneath it.
 */
const INSIDE_AUTOMATION_DIR_PATTERN = new RegExp(
  `${AUTOMATION_DIR_PREFIX}${SEP}.`,
  'i'
);

/**
 * The path a write would land on, or the lexical path when it cannot be
 * resolved; the file tools refuse unresolvable paths before these checks.
 */
function resolveThroughAncestors(filePath: string): string {
  return resolveWriteTarget(filePath) ?? path.resolve(filePath);
}

/**
 * Checks whether a path is an automation's `memory/state.json`.
 *
 * That file is daemon-owned: it carries the automation's identity (the cloud
 * record UUID) plus run bookkeeping, and an agent write that drops the `id`
 * makes the next discovery pass register the folder as a brand-new automation
 * (duplicate cloud records). The file-write tools refuse the path so agent
 * state lands in a sibling file instead (see AUTOMATION_STATE_FILE in
 * `@factory/common/automations`).
 *
 * Resolves symlinks (like the mission-file guard) so a link elsewhere in the
 * path cannot dodge the pattern.
 */
export function isAutomationStateFile(filePath: string): boolean {
  return AUTOMATION_STATE_FILE_PATTERN.test(resolveThroughAncestors(filePath));
}

/** Whether `candidate` (any form) resolves to a path beneath an automation directory. */
function isInsideAutomationDir(candidate: string): boolean {
  return INSIDE_AUTOMATION_DIR_PATTERN.test(resolveThroughAncestors(candidate));
}

/**
 * A dequoted word whose value the shell would still change (variable or
 * command substitution). Such a path cannot be resolved here, so the guard
 * treats the location as unknown rather than refusing on the literal text.
 */
function isUnresolvableWord(word: string): boolean {
  return /[$`]/.test(word);
}

/** `git clone` options that consume the following token when written without `=`. */
const GIT_CLONE_OPTIONS_WITH_VALUE = new Set([
  '-o',
  '--origin',
  '-b',
  '--branch',
  '-u',
  '--upload-pack',
  '--reference',
  '--reference-if-able',
  '--separate-git-dir',
  '--depth',
  '--shallow-since',
  '--shallow-exclude',
  '-j',
  '--jobs',
  '--template',
  '-c',
  '--config',
  '--filter',
  '--bundle-uri',
  '--server-option',
]);

/** `git worktree add` options that consume the following token. */
const GIT_WORKTREE_ADD_OPTIONS_WITH_VALUE = new Set(['-b', '-B', '--reason']);

/**
 * Positional arguments of a git subcommand, with options and their values
 * removed. Best-effort: an unknown option that takes a separate value leaves
 * that value in the positionals, which at worst points the check at the
 * wrong token; it never lets a real target path escape.
 */
function positionalArgs(
  args: readonly string[],
  optionsWithValue: ReadonlySet<string>
): string[] {
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (arg.startsWith('-')) {
      if (optionsWithValue.has(arg)) {
        index += 1;
      }
      continue;
    }
    positionals.push(arg);
  }
  return positionals;
}

/** The directory `git clone <repo>` creates when no target is given. */
function defaultCloneDirectory(repo: string): string {
  const trimmed = repo.replace(/[/\\]+$/, '').replace(/\.git$/, '');
  const lastSegment = trimmed.split(/[/\\:]/).pop() ?? trimmed;
  return lastSegment.replace(/\.git$/, '');
}

/**
 * The cwd git itself would use after applying the invocation's `-C`
 * selectors (each relative to the one before), or `undefined` when a
 * selector cannot be resolved.
 */
function resolveGitCwd(
  selectors: readonly string[],
  cwd: string
): string | undefined {
  let gitCwd = cwd;
  for (let index = 0; index < selectors.length; index += 1) {
    const selector = selectors[index];
    // `-C <dir>` arrives as two entries, `-C<dir>` as one.
    const target = selector === '-C' ? selectors[++index] : selector.slice(2);
    if (target === undefined || isUnresolvableWord(target)) {
      return undefined;
    }
    gitCwd = path.resolve(gitCwd, expandTilde(target));
  }
  return gitCwd;
}

/**
 * The on-disk directory a `git` invocation would create, when it is one of
 * the invocations that create a checkout: `git clone` and `git worktree add`.
 * `undefined` for every other invocation, and for a target the shell would
 * still expand.
 */
function resolveGitCheckoutTarget(
  argv: string[],
  cwd: string
): string | undefined {
  const invocation = parseGitInvocation(argv);
  if (invocation === undefined) {
    return undefined;
  }
  const gitCwd = resolveGitCwd(invocation.selectors, cwd);
  if (gitCwd === undefined) {
    return undefined;
  }

  let target: string | undefined;
  if (invocation.subcommand === 'clone') {
    const [repo, directory] = positionalArgs(
      invocation.args,
      GIT_CLONE_OPTIONS_WITH_VALUE
    );
    if (repo === undefined) return undefined;
    target = directory ?? defaultCloneDirectory(repo);
  } else if (
    invocation.subcommand === 'worktree' &&
    invocation.args[0] === 'add'
  ) {
    [target] = positionalArgs(
      invocation.args.slice(1),
      GIT_WORKTREE_ADD_OPTIONS_WITH_VALUE
    );
  }
  if (target === undefined || isUnresolvableWord(target)) {
    return undefined;
  }
  return path.resolve(gitCwd, expandTilde(target));
}

/**
 * Finds a `git clone` or `git worktree add` in `command` whose target lands
 * inside an automation directory (`~/.factory[-dev]/automations/<name>/`),
 * returning the offending invocation, or `undefined` when there is none.
 *
 * An automation run's cwd is its own scaffold directory, and the run prompt
 * tells the agent to keep persistent state under `memory/`, so a checkout
 * "that should survive between runs" naturally ends up there. The daemon
 * mirrors `memory/` and `skills/` to the cloud on every sync, and a repo
 * checkout (with `node_modules`, build output, `.git`) is orders of magnitude
 * past what that mirror is for. Repos belong in a `workingDirectory`
 * configured in HEARTBEAT.md, never in the scaffold.
 *
 * Follows `cd` invocations earlier in the same command so a relative target
 * after `cd ~/.factory/automations/x` is resolved from there. A `cd` or
 * target the shell would still expand (`cd "$DIR"`) makes the location
 * unknown, and unknown never refuses. Best-effort by design: the prompt rule
 * carries the same instruction, and this guard exists to catch the
 * straightforward case at the moment it is attempted.
 */
export function findAutomationDirCheckout(
  command: string,
  cwd: string
): string | undefined {
  let effectiveCwd: string | undefined = cwd;
  for (const {
    argv,
    hasUnprovenArgs,
  } of extractExecutableInvocationsWithContext(command).invocations) {
    const executable = path.basename(argv[0] ?? '').toLowerCase();
    if (executable === 'cd') {
      const target = argv.slice(1).find((arg) => !arg.startsWith('-')) ?? '~';
      effectiveCwd =
        effectiveCwd === undefined ||
        hasUnprovenArgs ||
        isUnresolvableWord(target)
          ? undefined
          : path.resolve(effectiveCwd, expandTilde(target));
      continue;
    }
    if (effectiveCwd === undefined || hasUnprovenArgs) {
      continue;
    }
    const target = resolveGitCheckoutTarget(argv, effectiveCwd);
    if (target !== undefined && isInsideAutomationDir(target)) {
      return argv.join(' ');
    }
  }
  return undefined;
}
