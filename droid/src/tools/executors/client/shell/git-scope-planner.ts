import { execFile } from 'child_process';
import { stat } from 'fs/promises';
// Bare `util` resolves to the npm polyfill under Vitest, whose promisify
// resolves execFile to stdout alone rather than `{ stdout, stderr }`.
import { promisify } from 'node:util';
import path from 'path';

import { GIT_GLOBAL_VALUE_OPTIONS } from '@factory/utils/git';
import {
  dequoteShellWord,
  extractExecutableInvocationsWithContext,
  findCommandWordIndex,
  maskHeredocBodies,
  normalizeExecutableToken,
  splitCommandsWithOperators,
  stripShellWrapper,
  tokenizeRespectingQuotes,
  wordHasUnprovenSpelling,
} from '@factory/utils/shell';

import type {
  GitRepository,
  ScopedGitPush,
} from '@/tools/executors/client/shell/types';

// A POSIX shell deletes a backslash-newline outside single quotes before it
// splits words or commands, so a continuation is neither an argument nor a
// command boundary. The shared tokenizer keeps it as text, so join it here.
// PowerShell has no such continuation: there the backslash is literal.
function joinLineContinuations(script: string): string {
  let joined = '';
  let quote = '';
  for (let index = 0; index < script.length; index++) {
    const char = script[index];
    if (char === '\\' && quote !== "'") {
      const next = script[++index] ?? '';
      if (next !== '\n') joined += char + next;
      continue;
    }
    if ((char === "'" || char === '"') && (!quote || quote === char))
      quote = quote ? '' : char;
    joined += char;
  }
  return joined;
}

const execFileAsync = promisify(execFile);

/** Git's output in `repository`, or empty when it fails or exits non-zero. */
export async function git(
  args: string[],
  { cwd, gitArgs = [] }: GitRepository
): Promise<string> {
  const result = await execFileAsync('git', [...gitArgs, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 64 * 1024,
  }).catch(() => undefined);
  return result?.stdout.replace(/\r?\n$/, '') ?? '';
}

interface GitInvocation {
  /** Repository selectors, kept so Git resolves the repository itself. */
  selectors: string[];
  /** `-c` and `--config-env` settings, as written: `key=value` or `key=VAR`. */
  config: string[];
  subcommand: string;
  args: string[];
}

/**
 * Split one `git` argv into its global options, subcommand, and subcommand
 * arguments. Returns `undefined` for anything that is not a git invocation.
 */
export function parseGitInvocation(words: string[]): GitInvocation | undefined {
  let index = findCommandWordIndex(words);
  const name = normalizeExecutableToken(words[index++] ?? '').toLowerCase();
  if (name !== 'git' && name !== 'git.exe') return undefined;
  const selectors: string[] = [];
  const config: string[] = [];
  while (dequoteShellWord(words[index] ?? '').startsWith('-')) {
    const word = words[index++] ?? '';
    const option = dequoteShellWord(word);
    if (option === '-c' || option === '--config-env')
      config.push(words[index] ?? '');
    else if (option.startsWith('--config-env='))
      config.push(option.slice('--config-env='.length));
    else if (['-C', '--git-dir', '--work-tree'].includes(option))
      selectors.push(word, words[index] ?? '');
    else if (
      option.startsWith('-C') ||
      option.startsWith('--git-dir=') ||
      option.startsWith('--work-tree=')
    )
      selectors.push(word);
    if (GIT_GLOBAL_VALUE_OPTIONS.has(option)) index++;
  }
  return {
    selectors,
    config,
    subcommand: dequoteShellWord(words[index] ?? '').toLowerCase(),
    args: words.slice(index + 1),
  };
}

function resolvedWord(
  word: string | undefined,
  changedVariables: ReadonlySet<string>
): string | undefined {
  // A quoted environment variable stays one argument. Resolve only this
  // common form from the current environment, never execute substitutions.
  const variable =
    process.platform === 'win32'
      ? /^"\$env:([A-Za-z_][A-Za-z0-9_]*)"$/i.exec(word ?? '')
      : /^"\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})"$/.exec(
          word ?? ''
        );
  if (variable) {
    const name = variable[1] ?? variable[2];
    const key = process.platform === 'win32' ? name.toUpperCase() : name;
    if (key === 'PWD' || key === 'OLDPWD' || changedVariables.has(key))
      return undefined;
    return process.env[name];
  }
  if (!word || wordHasUnprovenSpelling(word)) return undefined;
  if (process.platform !== 'win32') return dequoteShellWord(word);
  // PowerShell treats backslashes literally, unlike the POSIX dequoter.
  const value = /^["']/.test(word) ? word.slice(1, -1) : word;
  return /["'$\x60]/.test(value) ? undefined : value;
}

function resolvedWords(
  words: string[],
  changedVariables: ReadonlySet<string>
): string[] | undefined {
  const values = words.map((word) => resolvedWord(word, changedVariables));
  return values.every((value) => value !== undefined) ? values : undefined;
}

// The directory a resolved `cd` moves to, or undefined when it cannot be
// resolved (in which case the current directory is kept).
async function changeDirectory(
  words: string[],
  currentCwd: string,
  changedVariables: ReadonlySet<string>
): Promise<string | undefined> {
  const powerShell = process.platform === 'win32';
  const args = words.filter((word) => word !== '--');
  if (powerShell && /^-(?:literal)?path$/i.test(args[0] ?? '')) args.shift();
  const directory =
    args.length === 1 ? resolvedWord(args[0], changedVariables) : undefined;
  if (!directory) return undefined;
  // Drive-relative (`C:src`) and provider (`HKLM:\`) paths depend on
  // PowerShell session state.
  if (
    powerShell &&
    /^[A-Za-z]+:/.test(directory) &&
    !/^[A-Za-z]:[\\/]/.test(directory)
  ) {
    return undefined;
  }
  const target = path.resolve(currentCwd, directory);
  return (await stat(target).catch(() => undefined))?.isDirectory()
    ? target
    : undefined;
}

async function repositoryScope(
  cwd: string,
  selectors: string[] | undefined
): Promise<GitRepository> {
  if (!selectors?.length) return { cwd };
  const selected = { cwd, gitArgs: selectors };
  const root = await git(['rev-parse', '--show-toplevel'], selected);
  if (!root) return { cwd };
  const prefix = await git(['rev-parse', '--show-prefix'], selected);
  const overrides = selectors.some((arg) =>
    /^--(?:git-dir|work-tree)(?:=|$)/.test(arg)
  );
  const gitDir = overrides
    ? await git(['rev-parse', '--absolute-git-dir'], selected)
    : '';
  return {
    cwd: path.resolve(root, prefix),
    ...(gitDir
      ? { gitArgs: [`--git-dir=${gitDir}`, `--work-tree=${root}`] }
      : {}),
  };
}

interface GitInvocationVisit {
  invocation: GitInvocation;
  /** The directory the shell is in when the invocation runs. */
  cwd: string;
  /** Variables the command changed before it, which are not resolved. */
  changedVariables: ReadonlySet<string>;
}

/**
 * Calls `onInvocation` with each git invocation a command runs, in order,
 * following `cd`s and shell wrappers from raw segments. This is not a shell
 * interpreter; a directory change it cannot resolve keeps the current one.
 */
async function walkGitInvocations(
  command: string,
  cwd: string,
  onInvocation: (found: GitInvocationVisit) => Promise<void>
): Promise<void> {
  // A child shell's working directory does not survive it.
  async function visit(
    script: string,
    initialCwd: string,
    inheritedVariables: ReadonlySet<string>
  ): Promise<void> {
    let currentCwd = initialCwd;
    const changedVariables = new Set(inheritedVariables);
    const posix = process.platform !== 'win32';
    for (const { raw, separator } of splitCommandsWithOperators(
      posix ? joinLineContinuations(maskHeredocBodies(script)) : script,
      !posix
    )) {
      const words = tokenizeRespectingQuotes(raw);
      const executable = dequoteShellWord(words[0] ?? '').toLowerCase();
      if (process.platform === 'win32') {
        const assignment =
          /^\s*\$env:([A-Za-z_][A-Za-z0-9_]*)\s*(?:\+?=)/i.exec(raw);
        if (assignment) changedVariables.add(assignment[1].toUpperCase());
      } else {
        const assignments = words.filter((word) =>
          /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)
        );
        if (
          assignments.length === words.length ||
          ['export', 'readonly'].includes(executable)
        ) {
          for (const word of assignments)
            changedVariables.add(word.slice(0, word.indexOf('=')));
        }
        if (executable === 'unset') {
          for (const word of words.slice(1)) changedVariables.add(word);
        }
      }
      const changesDirectory =
        process.platform === 'win32'
          ? ['cd', 'chdir', 'sl', 'set-location'].includes(executable)
          : ['cd', 'pushd'].includes(executable);
      if (changesDirectory) {
        // A directory change inside a pipeline runs in a subshell.
        if (separator !== '|') {
          currentCwd =
            (await changeDirectory(
              words.slice(1),
              currentCwd,
              changedVariables
            )) ?? currentCwd;
        }
        continue;
      }
      const wrapped = stripShellWrapper(raw);
      if (wrapped !== raw.trim()) {
        await visit(wrapped, currentCwd, changedVariables);
        continue;
      }
      const invocation = parseGitInvocation(words);
      if (invocation) {
        await onInvocation({ invocation, cwd: currentCwd, changedVariables });
      }
    }
  }
  await visit(command, cwd, new Set());
}

/**
 * The `git <subcommand>`s a command runs, in order, each where it runs and with
 * its arguments as written.
 */
export async function scopeGitSubcommand(
  subcommand: string,
  command: string,
  cwd: string
): Promise<ScopedGitPush[]> {
  const invocations: ScopedGitPush[] = [];
  await walkGitInvocations(
    command,
    cwd,
    async ({ invocation, cwd: currentCwd, changedVariables }) => {
      if (invocation.subcommand !== subcommand) return;
      const scope = await repositoryScope(
        currentCwd,
        resolvedWords(invocation.selectors, changedVariables)
      );
      invocations.push({ ...scope, args: invocation.args });
    }
  );
  return invocations;
}

/** Whether a push's arguments skip its pre-push hook. */
function skipsPushHook(args: readonly string[]): boolean {
  for (const word of args) {
    const arg = dequoteShellWord(word);
    if (arg === '--') return false;
    // Git takes any unambiguous prefix of a long option, such as `--no-verif`.
    if (arg.length >= '--no-v'.length && '--no-verify'.startsWith(arg)) {
      return true;
    }
  }
  return false;
}

// A redirection, glued to the word before it or apart from it, after any
// descriptor number: `--no-verify>log`, `2>&1`, `>`, `&>log`.
const REDIRECTION = /^(.*?)(?:\d*|&)[<>][<>&|]*(.*)$/s;

/**
 * A command's words without its redirections, which the shell takes out
 * wherever they stand: `git push --no-verify>log`, `git >log commit -n`.
 * Quoting is not read, so a quoted `>` cuts its word short, and a word that
 * starts like an option is never dropped as a redirection's target. Both err
 * toward reading an option that Git does not get.
 */
function withoutRedirections(words: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? '';
    const redirection = REDIRECTION.exec(word);
    if (!redirection) {
      kept.push(word);
      continue;
    }
    const [, lead, target] = redirection;
    if (lead) kept.push(lead);
    if (!target && !words[index + 1]?.startsWith('-')) index += 1;
  }
  return kept;
}

/**
 * How a command, as written, would skip Droid-Shield's Git hooks: a push that
 * skips its hook, or a hooks path of its own. A commit cannot skip them:
 * `--no-verify` leaves prepare-commit-msg, where Droid-Shield reviews it. It
 * reads every command the shell would run, inside subshells, groups,
 * compound commands and substitutions too.
 */
export function findShieldBypass(command: string): string | undefined {
  const { invocations } = extractExecutableInvocationsWithContext(command, {
    dequoteArguments: false,
  });
  for (const { argv } of invocations) {
    const invocation = parseGitInvocation(withoutRedirections(argv));
    if (!invocation) continue;
    const { subcommand, args } = invocation;
    if (
      invocation.config.some(
        (setting) =>
          dequoteShellWord(setting).split('=', 1)[0]?.toLowerCase() ===
          'core.hookspath'
      )
    ) {
      return 'a `core.hooksPath` set on the command line';
    }
    if (subcommand === 'push' && skipsPushHook(args)) {
      return '`git push --no-verify`';
    }
  }
  return undefined;
}
