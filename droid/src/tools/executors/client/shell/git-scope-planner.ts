import { execFile } from 'child_process';
import { readdir, stat } from 'fs/promises';
// Bare `util` resolves to the npm polyfill under Vitest, whose promisify
// resolves execFile to stdout alone rather than `{ stdout, stderr }`.
import { promisify } from 'node:util';
import path from 'path';

import picomatch from 'picomatch';

import { GIT_GLOBAL_VALUE_OPTIONS } from '@factory/utils/git';
import {
  dequoteShellWord,
  findCommandWordIndex,
  maskHeredocBodies,
  normalizeExecutableToken,
  splitCommandsWithOperators,
  stripShellWrapper,
  tokenizeRespectingQuotes,
  wordHasUnprovenSpelling,
} from '@factory/utils/shell';

import type {
  ScopedGitCommand,
  ScopedGitPush,
} from '@/tools/executors/client/shell/types';

import type {
  GitScanOperation,
  GitStageStep,
} from '@factory/utils/secretScrubber/types';

// Descriptor duplication changes only output routing, never Git's arguments.
const SHELL_DESCRIPTOR_DUPLICATION = /^[0-9]+>&[0-9]+$/;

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

// Pushes the planner cannot resolve are scanned the way Git's default push
// would publish them: HEAD's history not yet on any remote.
const HEAD_PUSH: GitScanOperation = { kind: 'push', sourceRef: 'HEAD' };

const execFileAsync = promisify(execFile);
type GitRepository = Pick<ScopedGitCommand, 'cwd' | 'gitArgs'>;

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
  while (dequoteShellWord(words[index] ?? '').startsWith('-')) {
    const word = words[index++] ?? '';
    const option = dequoteShellWord(word);
    if (['-C', '--git-dir', '--work-tree'].includes(option))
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

// Expand only simple, unquoted basename globs. POSIX shells expand these
// before Git runs; PowerShell leaves them to Git's pathspec matcher.
async function pathWords(
  words: string[],
  cwd: string,
  changedVariables: ReadonlySet<string>
): Promise<string[] | undefined> {
  const args: string[] = [];
  for (const word of words) {
    const literal = resolvedWord(word, changedVariables);
    if (literal !== undefined) {
      args.push(literal);
      continue;
    }
    if (!/^[A-Za-z0-9_.*?-]+$/.test(word) || !/[*?]/.test(word))
      return undefined;
    if (process.platform === 'win32') {
      args.push(word);
      continue;
    }
    const entries = await readdir(cwd).catch(() => undefined);
    if (!entries) return undefined;
    const matchesPattern = picomatch(word);
    const matches = entries.filter((name) => matchesPattern(name)).sort();
    // Bash leaves an unmatched pattern literal; shells that reject it
    // never reach Git. Do not widen a matching shell glob into a Git glob.
    args.push(
      ...(matches.length > 0
        ? matches.map((name) => `:(literal)${name}`)
        : [word])
    );
  }
  return args;
}

// `git add` options whose effect a replay on a copy of the index reproduces
// exactly. Git reads literal pathspec files itself.
const GIT_ADD_OPTIONS = new Set([
  '--',
  '-A',
  '--all',
  '-u',
  '--update',
  '-N',
  '--intent-to-add',
  '-f',
  '--force',
  '-v',
  '--verbose',
  '--pathspec-file-nul',
]);

// Staging that cannot be replayed exactly is approximated by staging every
// tracked change, which covers anything it could select from tracked files.
async function stagedAddArgs(
  words: string[],
  cwd: string,
  changedVariables: ReadonlySet<string>
): Promise<{ args: string[]; exact: boolean }> {
  const approximate = { args: ['add', '-u'], exact: false };
  const args = await pathWords(
    words.filter((word) => !SHELL_DESCRIPTOR_DUPLICATION.test(word)),
    cwd,
    changedVariables
  );
  if (!args) return approximate;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') break;
    if (
      arg === '--pathspec-from-file' ||
      arg.startsWith('--pathspec-from-file=')
    ) {
      const file =
        arg === '--pathspec-from-file'
          ? args[++index]
          : arg.slice('--pathspec-from-file='.length);
      // Preflight cannot consume the command's stdin.
      if (!file || file === '-') return approximate;
    } else if (arg.startsWith('-') && !GIT_ADD_OPTIONS.has(arg)) {
      return approximate;
    }
  }
  return { args: ['add', ...args], exact: true };
}

// `git rm` options that leave which index entries it removes to its paths.
const GIT_RM_OPTION = /^(?:-[rfq]+|--force|--quiet|--cached|--ignore-unmatch)$/;

// Taking content out of the scan must never take out more than the command
// removes. Literal pathspecs match a subset of what any pathspec mode
// matches. `--force` assumes the removal succeeded, so the caller replays
// this only for a commit that cannot run otherwise.
function removedArgs(
  words: string[],
  changedVariables: ReadonlySet<string>
): string[] | undefined {
  const args = resolvedWords(
    words.filter((word) => !SHELL_DESCRIPTOR_DUPLICATION.test(word)),
    changedVariables
  );
  if (!args) return undefined;
  const paths: string[] = [];
  let recursive = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      paths.push(...args.slice(index + 1));
      break;
    }
    if (!arg.startsWith('-')) paths.push(arg);
    else if (!GIT_RM_OPTION.test(arg)) return undefined;
    else if (/^-[a-z]*r/.test(arg)) recursive = true;
  }
  if (paths.length === 0) return undefined;
  return [
    '--literal-pathspecs',
    'rm',
    '--cached',
    '--force',
    '--quiet',
    ...(recursive ? ['-r'] : []),
    '--',
    ...paths,
  ];
}

// Subcommands that never change the index.
const GIT_READ_ONLY_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show']);
// Shell builtins agents chain around Git that never run Git themselves.
const INDEX_INERT_COMMANDS = new Set(['true', 'false', ':', 'echo', 'pwd']);

interface PendingStage {
  cwd: string;
  selectors: string[];
  args: string[];
  /** Set when the step applies only to commits that depend on it. */
  chain?: object;
  /** Whether the step takes content out of the index. */
  removes?: boolean;
}

// The replay copies the commit repository's index, so only earlier `git add`
// steps that resolve to that repository apply to it.
async function stageForCommit(
  scope: GitRepository,
  allPending: PendingStage[],
  selection: { all: boolean; paths?: string[] },
  chain: object
): Promise<GitStageStep[]> {
  const pending = allPending.filter(
    (step) => !step.chain || step.chain === chain
  );
  const gitDir = (cwd: string, selectors: string[]) =>
    git([...selectors, 'rev-parse', '--absolute-git-dir'], { cwd });
  const [target, ...gitDirs] =
    pending.length > 0
      ? await Promise.all([
          gitDir(scope.cwd, scope.gitArgs ?? []),
          ...pending.map(({ cwd, selectors }) => gitDir(cwd, selectors)),
        ])
      : [''];
  const stage = pending
    .filter((_, index) => target && gitDirs[index] === target)
    .map(({ cwd, selectors, args }) => ({
      cwd,
      args: [...selectors, ...args],
    }));
  if (selection.all || selection.paths?.length) {
    stage.push({
      cwd: scope.cwd,
      args: [
        'add',
        '-u',
        ...(selection.all ? [] : ['--', ...(selection.paths ?? [])]),
      ],
    });
  }
  return stage;
}

// Options that commit content outside the index.
const COMMIT_WORKTREE_OPTIONS = new Set([
  '-a',
  '--all',
  '-i',
  '--include',
  '-o',
  '--only',
  '--interactive',
  '-p',
  '--patch',
  '--pathspec-from-file',
  '--pathspec-file-nul',
]);
const COMMIT_VALUE_OPTIONS = new Set([
  '--message',
  '--file',
  '--reuse-message',
  '--reedit-message',
  '--fixup',
  '--squash',
  '--author',
  '--date',
  '--template',
  '--cleanup',
  '--trailer',
]);
const COMMIT_SHORT_VALUE_FLAGS = 'mFCct';

// A heredoc feeds the message on stdin (read by `-F -`); the splitter masks
// its body. Returns how many words the operator and delimiter span.
function heredocWordCount(words: string[], index: number): number {
  if (/^<<-?(['"]?)\w+\1$/.test(words[index])) return 1;
  return /^<<-?$/.test(words[index]) &&
    /^(['"]?)\w+\1$/.test(words[index + 1] ?? '')
    ? 2
    : 0;
}

// Message options do not select content. Resolve partial-commit paths
// separately; interactive and unresolved selections keep the tracked fallback.
async function commitSelection(
  words: string[],
  cwd: string,
  changedVariables: ReadonlySet<string>
): Promise<{
  all: boolean;
  paths?: string[];
  include?: boolean;
}> {
  let all = false;
  let include = false;
  let only = false;
  const paths: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (SHELL_DESCRIPTOR_DUPLICATION.test(word)) continue;
    const heredocWords = heredocWordCount(words, index);
    if (heredocWords > 0) {
      index += heredocWords - 1;
      continue;
    }
    const arg = dequoteShellWord(word);
    if (arg === '--') {
      paths.push(
        ...words
          .slice(index + 1)
          .filter((value) => !SHELL_DESCRIPTOR_DUPLICATION.test(value))
      );
      break;
    }
    if (!arg.startsWith('-')) {
      paths.push(word);
      continue;
    }
    if (arg.startsWith('--')) {
      const name = arg.split('=', 1)[0];
      if (name === '--untracked-files') continue;
      if (COMMIT_VALUE_OPTIONS.has(name)) {
        if (arg === name) index++;
        continue;
      }
      if (name === '--include') include = true;
      else if (name === '--only') only = true;
      else if (COMMIT_WORKTREE_OPTIONS.has(name)) all = true;
      if (wordHasUnprovenSpelling(word)) all = true;
      continue;
    }
    // Short flags may be clustered (`-am "msg"`); a value flag ends the
    // cluster because the rest of the word, or the next word, is its value.
    if (wordHasUnprovenSpelling(word) && !/^-[A-Za-z]*[mFCct]/.test(word))
      all = true;
    for (let flagIndex = 1; flagIndex < arg.length; flagIndex++) {
      const flag = arg[flagIndex];
      // -u has an optional attached display mode, not more short flags.
      if (flag === 'u') break;
      if (flag === 'i') include = true;
      else if (flag === 'o') only = true;
      else if (COMMIT_WORKTREE_OPTIONS.has(`-${flag}`)) all = true;
      if (COMMIT_SHORT_VALUE_FLAGS.includes(flag)) {
        if (flagIndex === arg.length - 1) index++;
        break;
      }
    }
  }
  const selected = await pathWords(paths, cwd, changedVariables);
  if (!selected) all = true;
  return {
    all: all || ((include || only) && selected?.length === 0),
    ...(selected?.length && !all ? { paths: selected } : {}),
    ...(include ? { include: true } : {}),
  };
}

const PUSH_UNSUPPORTED_OPTIONS = new Set([
  '--mirror',
  '--prune',
  '--repo',
  '--recurse-submodules',
  '--follow-tags',
  '--receive-pack',
  '--exec',
]);
const PUSH_VALUE_OPTIONS = new Set(['-o', '--push-option']);
const PUSH_FLAG_OPTIONS = new Set([
  '-f',
  '--force',
  '--force-with-lease',
  '--force-if-includes',
  '-n',
  '--dry-run',
  '--porcelain',
  '--no-verify',
  '-q',
  '--quiet',
  '-u',
  '--set-upstream',
  '-v',
  '--verbose',
  '--progress',
  '--thin',
  '--no-thin',
  '--no-recurse-submodules',
  '--signed',
  '--no-signed',
  '--atomic',
  '--no-atomic',
  '--ipv4',
  '--ipv6',
]);

async function defaultPushRemote(scope: GitRepository): Promise<string> {
  const [branch, pushDefault] = await Promise.all([
    git(['symbolic-ref', '--quiet', '--short', 'HEAD'], scope),
    git(['config', '--get', 'remote.pushDefault'], scope),
  ]);
  const [branchPush, branchRemote] = branch
    ? await Promise.all([
        git(['config', '--get', `branch.${branch}.pushRemote`], scope),
        git(['config', '--get', `branch.${branch}.remote`], scope),
      ])
    : ['', ''];
  // Git does not require an upstream (or even an attached HEAD) for bulk
  // pushes. Validation below leaves an absent origin unresolved.
  return branchPush || pushDefault || branchRemote || 'origin';
}

// A configured, non-mirror remote whose push URL is its fetch URL, so its
// tracking refs identify what the remote already has.
async function resolvePushRemote(
  remote: string,
  scope: GitRepository
): Promise<string | undefined> {
  const [fetchUrls, mirror, pushUrls] = await Promise.all([
    git(['remote', 'get-url', '--all', remote], scope),
    git(['config', '--bool', '--get', `remote.${remote}.mirror`], scope),
    git(['remote', 'get-url', '--all', '--push', remote], scope),
  ]);
  return fetchUrls &&
    mirror !== 'true' &&
    !fetchUrls.includes('\n') &&
    fetchUrls === pushUrls
    ? remote
    : undefined;
}

async function localPushRefs(
  namespaces: string[],
  { cwd, gitArgs = [] }: GitRepository
): Promise<string[]> {
  const result = await execFileAsync(
    'git',
    [...gitArgs, 'for-each-ref', '--format=%(refname)', ...namespaces],
    { cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024 }
  ).catch(() => undefined);
  // Ref discovery is best-effort. Keep scanning available HEAD content
  // rather than introducing a refusal for optional metadata failures.
  return result ? result.stdout.split(/\r?\n/).filter(Boolean) : ['HEAD'];
}

async function matchingPushOperations(
  scope: GitRepository,
  remoteName: string | undefined
): Promise<GitScanOperation[]> {
  if (!remoteName) return [HEAD_PUSH];
  const prefix = `refs/remotes/${remoteName}/`;
  const refs = await localPushRefs(['refs/heads', prefix], scope);
  const remoteBranches = new Set(
    refs
      .filter((ref) => ref.startsWith(prefix))
      .map((ref) => ref.slice(prefix.length))
  );
  // Matching pushes update branches known on both sides. Stale tracking
  // refs remain a best-effort limitation; discovery never contacts a remote.
  return refs
    .filter(
      (ref) =>
        ref === 'HEAD' ||
        (ref.startsWith('refs/heads/') &&
          remoteBranches.has(ref.slice('refs/heads/'.length)))
    )
    .map((sourceRef) => ({
      kind: 'push',
      sourceRef,
      remoteName,
    }));
}

// Resolve explicit refs, branch/tag groups and single-branch push.default
// modes. Unsupported modes still scan HEAD.
async function pushOperations(
  words: string[],
  scope: GitRepository
): Promise<GitScanOperation[]> {
  const positional: string[] = [];
  const namespaces = new Set<string>();
  let deletesRefs = false;
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (SHELL_DESCRIPTOR_DUPLICATION.test(word)) continue;
    // Quoted wildcard refspecs are valid Git, but expanding them (and mirror
    // pushes) is outside this planner's bounded best-effort support.
    if (wordHasUnprovenSpelling(word)) return [HEAD_PUSH];
    const arg = dequoteShellWord(word);
    if (arg.startsWith('-') && arg !== '--') {
      const name = arg.split('=', 1)[0] ?? arg;
      if (name === '--delete' || name === '-d') {
        deletesRefs = true;
        continue;
      }
      if (name === '--all' || name === '--branches' || name === '--tags') {
        namespaces.add(name === '--tags' ? 'refs/tags' : 'refs/heads');
        continue;
      }
      if (PUSH_UNSUPPORTED_OPTIONS.has(name)) return [HEAD_PUSH];
      if (arg === name && PUSH_VALUE_OPTIONS.has(name)) {
        if (wordHasUnprovenSpelling(words[++index] ?? '')) return [HEAD_PUSH];
      } else if (
        !PUSH_VALUE_OPTIONS.has(name) &&
        !PUSH_FLAG_OPTIONS.has(name)
      ) {
        return [HEAD_PUSH];
      }
      continue;
    }
    if (arg !== '--') positional.push(arg);
  }
  const [remote, ...refspecs] = positional;
  // Deleting a ref publishes no content. A bare ":" is a matching push.
  if (deletesRefs) return [];
  const targetRemote = remote ?? (await defaultPushRemote(scope));
  if (namespaces.size > 0) {
    const [refs, remoteName] = await Promise.all([
      localPushRefs([...namespaces], scope),
      resolvePushRemote(targetRemote, scope),
    ]);
    const operations: GitScanOperation[] = refs.map((sourceRef) => ({
      kind: 'push',
      sourceRef,
      remoteName,
    }));
    if (refspecs.length)
      operations.push(...(await pushOperations(positional, scope)));
    return operations;
  }
  if (remote !== undefined && refspecs.length > 0) {
    const remoteName = await resolvePushRemote(remote, scope);
    const operations: GitScanOperation[] = [];
    for (let index = 0; index < refspecs.length; index++) {
      const refspec = refspecs[index];
      if (refspec === ':' || refspec === '+:') {
        operations.push(...(await matchingPushOperations(scope, remoteName)));
        continue;
      }
      const sourceRef =
        refspec === 'tag' && refspecs[index + 1]
          ? `refs/tags/${refspecs[++index]}`
          : refspec.replace(/^\+/, '').split(':', 1)[0];
      if (!sourceRef && refspec.replace(/^\+/, '').length > 1) continue;
      // Ranges, unsupported refspecs, and refs created later in this command
      // keep the available-HEAD fallback.
      const resolved = /^[-^]/.test(sourceRef)
        ? ''
        : await git(
            ['rev-parse', '--verify', '--quiet', `${sourceRef}^{commit}`],
            scope
          );
      operations.push({
        kind: 'push',
        sourceRef: resolved ? sourceRef : 'HEAD',
        remoteName,
      });
    }
    return operations;
  }

  const pushDefault = await git(['config', '--get', 'push.default'], scope);
  if (pushDefault === 'nothing') return [HEAD_PUSH];
  const [remotePushRefspecs, remoteName] = await Promise.all([
    git(['config', '--get-all', `remote.${targetRemote}.push`], scope),
    resolvePushRemote(targetRemote, scope),
  ]);
  if (
    remotePushRefspecs &&
    remotePushRefspecs.split('\n').every((ref) => ref === ':' || ref === '+:')
  )
    return await matchingPushOperations(scope, remoteName);
  if (pushDefault === 'matching' && !remotePushRefspecs)
    return await matchingPushOperations(scope, remoteName);
  return [
    {
      kind: 'push',
      sourceRef: 'HEAD',
      remoteName: remotePushRefspecs ? undefined : remoteName,
    },
  ];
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
  /**
   * Shared by invocations joined only by `&&`: a later one runs only after
   * each earlier one succeeded, unless `||` precedes the earlier one.
   */
  chain: object;
  /** The operator before the invocation, empty at the start of a script. */
  separator: string;
  /** Whether no `&&` or `||` decides if the invocation runs. */
  unconditional: boolean;
  /** Whether words such as assignments precede the executable. */
  prefixed: boolean;
}

/**
 * Calls `onInvocation` with each git invocation a command runs, in order,
 * following `cd`s and shell wrappers from raw segments. This is not a shell
 * interpreter; a directory change it cannot resolve keeps the current one.
 */
async function walkGitInvocations(
  command: string,
  cwd: string,
  onInvocation: (found: GitInvocationVisit) => Promise<void>,
  /** Called for a command that is not Git and may still change the index. */
  onOtherCommand: () => void = () => {}
): Promise<void> {
  // A child shell's working directory does not survive it.
  async function visit(
    script: string,
    initialCwd: string,
    inheritedVariables: ReadonlySet<string>,
    inheritedChain: object,
    conditional: boolean
  ): Promise<void> {
    let currentCwd = initialCwd;
    let chain = inheritedChain;
    const changedVariables = new Set(inheritedVariables);
    const posix = process.platform !== 'win32';
    for (const { raw, separator } of splitCommandsWithOperators(
      posix ? joinLineContinuations(maskHeredocBodies(script)) : script,
      !posix
    )) {
      if (separator !== '&&' && separator !== '') chain = {};
      const decided = separator === '&&' || separator === '||';
      const words = tokenizeRespectingQuotes(raw);
      let assignsOnly = false;
      const executable = dequoteShellWord(words[0] ?? '').toLowerCase();
      if (process.platform === 'win32') {
        const assignment =
          /^\s*\$env:([A-Za-z_][A-Za-z0-9_]*)\s*(?:\+?=)/i.exec(raw);
        if (assignment) {
          changedVariables.add(assignment[1].toUpperCase());
          assignsOnly = true;
        }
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
          assignsOnly = true;
        }
        if (executable === 'unset') {
          for (const word of words.slice(1)) changedVariables.add(word);
          assignsOnly = true;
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
        await visit(
          wrapped,
          currentCwd,
          changedVariables,
          chain,
          conditional || decided
        );
        // The wrapper's status says nothing about each command inside it.
        chain = {};
        continue;
      }
      const invocation = parseGitInvocation(words);
      if (!invocation) {
        if (!assignsOnly && !INDEX_INERT_COMMANDS.has(executable))
          onOtherCommand();
        continue;
      }
      await onInvocation({
        invocation,
        cwd: currentCwd,
        changedVariables,
        chain,
        separator,
        unconditional: !conditional && !decided,
        prefixed: findCommandWordIndex(words) > 0,
      });
    }
  }
  await visit(command, cwd, new Set(), {}, false);
}

/**
 * Plans protected commit and push operations against their resolved
 * repositories. Permission normalization discards cwd changes, Git selectors
 * and repeated occurrences, so they are resolved from raw segments; this is
 * not a shell interpreter, and anything it cannot resolve is scanned
 * best-effort.
 */
export async function scopeGitCommands(
  command: string,
  cwd: string
): Promise<ScopedGitCommand[]> {
  const scopes: ScopedGitCommand[] = [];
  // Index changes survive a child shell.
  let pendingStages: PendingStage[] = [];
  // A replayed removal hides content from the scan, so it holds only while
  // every later command is one whose effect on the index is replayed too.
  // Anything else, such as `(git add x)` or `git update-index --add x`,
  // may stage the removed content again.
  const forgetRemovals = () => {
    pendingStages = pendingStages.filter((step) => !step.removes);
  };
  await walkGitInvocations(
    command,
    cwd,
    async ({
      invocation,
      cwd: currentCwd,
      changedVariables,
      chain,
      separator,
      unconditional,
      prefixed,
    }) => {
      const { subcommand, args } = invocation;
      const selectors = resolvedWords(invocation.selectors, changedVariables);
      // After `||` the shell may skip the invocation and still reach a commit
      // joined to it by `&&`.
      const dependents = separator === '||' ? undefined : chain;
      if (subcommand === 'add') {
        const added = await stagedAddArgs(args, currentCwd, changedVariables);
        if (!added.exact) forgetRemovals();
        pendingStages.push({
          cwd: currentCwd,
          selectors: selectors ?? [],
          args: added.args,
        });
        return;
      }
      // Replayed only for a commit that runs after the removal succeeded,
      // and only when it provably targets the index that commit reads.
      if (subcommand === 'rm') {
        const removal =
          prefixed || [...changedVariables].some((name) => /^GIT_/i.test(name))
            ? undefined
            : removedArgs(args, changedVariables);
        if (removal && selectors && dependents) {
          pendingStages.push({
            cwd: currentCwd,
            selectors,
            args: removal,
            chain: dependents,
            removes: true,
          });
        }
        return;
      }
      // Only the path form changes the index without moving HEAD or touching
      // the worktree. Translate it to an explicitly index-only Git operation.
      if (subcommand === 'reset') {
        const reset = resolvedWords(args, changedVariables);
        // An unstaging the shell may skip must not take content out of the
        // scan, nor one whose repository is unresolved.
        if (
          reset?.[0] === 'HEAD' &&
          reset[1] === '--' &&
          reset.length > 2 &&
          selectors &&
          (unconditional || dependents)
        ) {
          pendingStages.push({
            cwd: currentCwd,
            selectors,
            ...(unconditional ? {} : { chain: dependents }),
            removes: true,
            args: [
              'restore',
              '--staged',
              '--source=HEAD',
              '--',
              ...reset.slice(2),
            ],
          });
        } else {
          // Other forms can load index entries from another commit.
          forgetRemovals();
        }
        return;
      }
      if (subcommand !== 'commit' && subcommand !== 'push') {
        if (!GIT_READ_ONLY_SUBCOMMANDS.has(subcommand)) forgetRemovals();
        return;
      }
      // Git resolves repeated -C, relative selectors and symlink semantics.
      const scope = await repositoryScope(currentCwd, selectors);
      // Outside any repository there is nothing to scan; an unresolved target
      // elsewhere is left to Git rather than blocked.
      if (!(await git(['rev-parse', '--git-dir'], scope))) return;
      const selection =
        subcommand === 'commit'
          ? await commitSelection(args, currentCwd, changedVariables)
          : undefined;
      const operations: GitScanOperation[] = selection
        ? [
            {
              kind: 'commit',
              stage: await stageForCommit(
                scope,
                pendingStages,
                selection,
                chain
              ),
              ...(selection.paths && !selection.include
                ? { paths: selection.paths }
                : {}),
            },
          ]
        : await pushOperations(args, scope);
      scopes.push(...operations.map((operation) => ({ ...scope, operation })));
    },
    forgetRemovals
  );
  return scopes;
}

async function scopeGitSubcommand(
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

/**
 * The `git push`es a command runs, in order, each where it runs and with its
 * arguments as written.
 */
export function scopeGitPushes(
  command: string,
  cwd: string
): Promise<ScopedGitPush[]> {
  return scopeGitSubcommand('push', command, cwd);
}

/**
 * The `git commit`s a command runs, in order, each where it runs and with its
 * arguments as written.
 */
export function scopeGitCommits(
  command: string,
  cwd: string
): Promise<ScopedGitPush[]> {
  return scopeGitSubcommand('commit', command, cwd);
}
