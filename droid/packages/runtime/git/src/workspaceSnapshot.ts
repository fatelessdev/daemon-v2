import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getRepositoryIdentity } from '@factory/utils/computers';

import { SESSION_CODE_MAX_BYTES, SESSION_CODE_MAX_FILES } from './constants';
import {
  WorkspaceSnapshotAdmissionRefusal,
  WorkspaceSnapshotRefusal,
} from './enums';
import { WorktreeSetupError } from './errors';
import {
  canonicalizePathForComparison,
  normalizeWorktreePath,
  runStoppableGitCommand,
} from './worktree';
import { hasOperationState } from './worktreeUserWork';

import type { WorkspaceCapture, WorkspaceSnapshot } from './types';

const GIT_TIMEOUT_MS = 2 * 60 * 1000;
const GIT_SMALL_OUTPUT_BYTES = 16 * 1024 * 1024;
const SUBMODULE_MODE = '160000';
/**
 * Who the commit holding a working tree is by, and when: no one, at no time.
 * A working tree on a HEAD is then the same commit whenever it is captured,
 * so two captures of an unchanged workspace give the same snapshot.
 */
const WORKING_TREE_COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'Factory',
  GIT_AUTHOR_EMAIL: 'session-code@factory.invalid',
  GIT_AUTHOR_DATE: '@0 +0000',
  GIT_COMMITTER_NAME: 'Factory',
  GIT_COMMITTER_EMAIL: 'session-code@factory.invalid',
  GIT_COMMITTER_DATE: '@0 +0000',
};

interface GitResult {
  exitCode: number;
  stdout: Buffer;
  /** The output passed `maxBytes`, so the command was stopped. */
  overflow: boolean;
}

/**
 * Runs git without a shell. Its stderr is never surfaced: it quotes paths and
 * remote URLs, which are user content. A command that outlives
 * `GIT_TIMEOUT_MS` is stopped and fails. Rejects only when git cannot be
 * started or `signal` stops it.
 */
async function runGit(
  args: string[],
  cwd: string,
  {
    env,
    input,
    maxBytes = GIT_SMALL_OUTPUT_BYTES,
    signal,
  }: {
    env?: Record<string, string>;
    input?: Buffer;
    maxBytes?: number;
    signal?: AbortSignal;
  } = {}
): Promise<GitResult> {
  const timeout = AbortSignal.timeout(GIT_TIMEOUT_MS);
  try {
    const result = await runStoppableGitCommand(
      ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=true', ...args],
      cwd,
      {
        env: {
          GIT_TERMINAL_PROMPT: '0',
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_COMMON_DIR: undefined,
          GIT_INDEX_FILE: undefined,
          GIT_OBJECT_DIRECTORY: undefined,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
          ...env,
        },
        input,
        maxBytes,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }
    );
    return {
      exitCode: result.overflow ? -1 : (result.exitCode ?? -1),
      stdout: result.stdout,
      overflow: result.overflow,
    };
  } catch (error) {
    if (timeout.aborted && !signal?.aborted) {
      return { exitCode: -1, stdout: Buffer.alloc(0), overflow: false };
    }
    throw error;
  }
}

function gitText(result: GitResult): string {
  return result.stdout.toString('utf8').trim();
}

/** A filesystem path git printed, which may begin or end in spaces. */
function gitPath(result: GitResult): string {
  return result.stdout.toString('utf8').replace(/\n$/, '');
}

async function mustGit(
  args: string[],
  cwd: string,
  options?: Parameters<typeof runGit>[2]
): Promise<GitResult> {
  const result = await runGit(args, cwd, options);
  if (result.exitCode !== 0) {
    throw new MetaError('A git command failed while copying a workspace', {
      command: args[0],
      exitCode: result.exitCode,
    });
  }
  return result;
}

/** The commits among `shas` that `repoRoot` does not hold, in one git call. */
async function missingCommits(
  repoRoot: string,
  shas: string[],
  signal?: AbortSignal
): Promise<string[]> {
  if (shas.length === 0) return [];
  const result = await mustGit(
    ['cat-file', '--batch-check=%(objecttype)'],
    repoRoot,
    { input: Buffer.from(shas.map((sha) => `${sha}\n`).join('')), signal }
  );
  const types = result.stdout.toString('utf8').split('\n');
  return shas.filter((_, index) => types[index] !== 'commit');
}

/**
 * `url` without a password, and without the user of an http(s) URL, where it
 * is a token. An ssh user (`git@`, `ssh://git@`) names the account the host
 * expects and stays; scp-like and path remotes carry no credentials.
 */
function withoutCredentials(url: string): string {
  if (!URL.canParse(url)) return url;
  const parsed = new URL(url);
  if (!parsed.username && !parsed.password) return url;
  parsed.password = '';
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    parsed.username = '';
  }
  return parsed.toString();
}

/**
 * Who a repository URL names, without credentials, by the rule provisioning
 * dedupes clones with (`https://github.com/acme/app` for any URL of it).
 */
function repositoryIdentity(url: string): string {
  return getRepositoryIdentity(withoutCredentials(url), {
    allowCloneSuffixAlias: true,
  });
}

/**
 * One path `git diff --raw -z` reports, with its modes and object ids: each
 * parent's, then the result's.
 */
interface RawDiffEntry {
  modes: string[];
  shas: string[];
  path: string;
}

/**
 * Entries of `git diff --raw -z` or `git log --raw -z --format=` output. A
 * combined entry for a merge starts with one colon per parent.
 */
function parseRawDiff(output: Buffer): RawDiffEntry[] {
  const fields = output.toString('utf8').split('\0');
  const entries: RawDiffEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i++) {
    const field = fields[i] ?? '';
    const parents = /^:+/.exec(field)?.[0].length ?? 0;
    if (parents === 0) continue;
    const columns = field.slice(parents).split(' ');
    entries.push({
      modes: columns.slice(0, parents + 1),
      shas: columns.slice(parents + 1, 2 * (parents + 1)),
      path: fields[i + 1] ?? '',
    });
    i++;
  }
  return entries;
}

/**
 * Whether any of `paths` goes through a `filter`, such as Git LFS or
 * git-crypt, whose content in the repository is not the file itself and
 * which the other machine may lack.
 */
async function anyFiltered(
  repoRoot: string,
  paths: string[]
): Promise<boolean> {
  if (paths.length === 0) return false;
  const result = await mustGit(
    ['check-attr', '-z', '--stdin', 'filter'],
    repoRoot,
    { input: Buffer.from(paths.map((file) => `${file}\0`).join('')) }
  );
  const fields = result.stdout.toString('utf8').split('\0');
  for (let i = 2; i < fields.length; i += 3) {
    const filter = fields[i] ?? '';
    if (filter !== 'unspecified' && filter !== 'unset') return true;
  }
  return false;
}

/**
 * Environment that sends the objects git writes to a scratch store under
 * `scratchDir`, which reads those of `repoRoot` through an alternate.
 */
async function scratchObjectEnv(
  repoRoot: string,
  scratchDir: string
): Promise<{ objectEnv: Record<string, string>; repoObjects: string }> {
  const repoObjects = path.resolve(
    repoRoot,
    gitPath(await mustGit(['rev-parse', '--git-path', 'objects'], repoRoot))
  );
  const scratchObjects = path.join(scratchDir, 'objects');
  await fs.promises.mkdir(path.join(scratchObjects, 'pack'), {
    recursive: true,
  });
  return {
    repoObjects,
    objectEnv: {
      GIT_OBJECT_DIRECTORY: scratchObjects,
      // Quoted, so a path holding the list separator stays one entry.
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(repoObjects),
    },
  };
}

/** The objects `revisions` list, and the bytes of the blobs among them. */
async function listObjects(
  repoRoot: string,
  revisions: string[],
  { env, signal }: { env?: Record<string, string>; signal?: AbortSignal } = {}
): Promise<{ objects: Buffer; blobBytes: number }> {
  const { stdout: objects } = await mustGit(
    ['rev-list', '--objects', '--no-object-names', ...revisions],
    repoRoot,
    { env, signal }
  );
  const sizes = await mustGit(
    ['cat-file', '--batch-check=%(objecttype) %(objectsize)'],
    repoRoot,
    { env, input: objects, signal }
  );
  let blobBytes = 0;
  for (const line of sizes.stdout.toString('utf8').split('\n')) {
    const [type, size] = line.split(' ');
    if (type === 'blob') blobBytes += Number(size);
  }
  return { objects, blobBytes };
}

/**
 * Whether checking `workingTreeSha` out over `headSha` writes more than
 * `maxBytes` or `maxFiles`. Unlike the size of the objects sent, this counts
 * a blob once for every path it is written to, so a small pack whose trees
 * name one blob many times cannot fill the disk.
 */
async function checkoutTooLarge(
  repoRoot: string,
  {
    headSha,
    workingTreeSha,
  }: Pick<WorkspaceSnapshot, 'headSha' | 'workingTreeSha'>,
  {
    env,
    maxBytes,
    maxFiles,
    signal,
  }: {
    env: Record<string, string>;
    maxBytes: number;
    maxFiles: number;
    signal?: AbortSignal;
  }
): Promise<boolean> {
  const diff = await runGit(
    ['diff-tree', '-r', '-z', '--raw', '--no-renames', headSha, workingTreeSha],
    repoRoot,
    { env, maxBytes, signal }
  );
  if (diff.overflow) return true;
  if (diff.exitCode !== 0) {
    throw new MetaError('A git command failed while copying a workspace', {
      command: 'diff-tree',
      exitCode: diff.exitCode,
    });
  }
  const written = parseRawDiff(diff.stdout).filter(({ modes }) => {
    const mode = modes.at(-1);
    return mode !== '000000' && mode !== SUBMODULE_MODE;
  });
  if (written.length > maxFiles) return true;
  if (written.length === 0) return false;
  const sizes = await mustGit(
    ['cat-file', '--batch-check=%(objectsize)'],
    repoRoot,
    {
      env,
      input: Buffer.from(
        written.map(({ shas }) => `${shas.at(-1) ?? ''}\n`).join('')
      ),
      signal,
    }
  );
  let bytes = 0;
  for (const line of sizes.stdout.toString('utf8').split('\n')) {
    if (line) bytes += Number(line);
  }
  return bytes > maxBytes;
}

/** The entries of `git diff` or `git log` run with `args`, in raw form. */
async function rawDiff(
  args: string[],
  repoRoot: string,
  maxBytes: number,
  env?: Record<string, string>
): Promise<RawDiffEntry[]> {
  return parseRawDiff(
    (
      await mustGit([...args, '--raw', '-z', '--no-renames'], repoRoot, {
        env,
        maxBytes,
      })
    ).stdout
  );
}

/**
 * The entries the commits `revisions` list change. `-c` reports what a merge
 * changes against every parent, which plain `log` leaves out, and submodule
 * changes are listed even where the repository's config says to ignore them.
 */
function committedChanges(
  revisions: string[],
  repoRoot: string,
  maxBytes: number,
  env?: Record<string, string>
): Promise<RawDiffEntry[]> {
  return rawDiff(
    ['log', '-c', '--format=', '--ignore-submodules=none', ...revisions],
    repoRoot,
    maxBytes,
    env
  );
}

async function isDirectory(dir: string): Promise<boolean> {
  return (
    (await fs.promises.stat(dir).catch(() => undefined))?.isDirectory() === true
  );
}

/**
 * Whether the repository holds conflicts, which a snapshot would turn into
 * plain edits, or is partway through an operation: a rebase's remaining
 * commits are reachable only from its own state, so a snapshot of HEAD
 * would leave them out.
 */
async function hasOperationInProgress(
  repoRoot: string,
  maxBytes: number
): Promise<boolean> {
  const unmerged = await mustGit(['ls-files', '-u', '-z'], repoRoot, {
    maxBytes,
  });
  if (unmerged.stdout.length > 0) return true;
  return hasOperationState(
    gitPath(await mustGit(['rev-parse', '--absolute-git-dir'], repoRoot))
  );
}

/**
 * The submodules recorded in the index whose folders hold a checkout. A copy
 * carries only their recorded commit, so they arrive empty.
 */
async function checkedOutSubmodules(
  repoRoot: string,
  maxBytes: number
): Promise<string[]> {
  const submodules = (
    await mustGit(['ls-files', '--stage', '-z'], repoRoot, { maxBytes })
  ).stdout
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry.startsWith(`${SUBMODULE_MODE} `))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1));
  const checkedOut: string[] = [];
  for (const submodule of submodules) {
    const hasCheckout = await fs.promises
      .lstat(path.join(repoRoot, submodule, '.git'))
      .then(() => true)
      .catch(() => false);
    if (hasCheckout) checkedOut.push(submodule);
  }
  return checkedOut;
}

async function captureRepository({
  cwd,
  headSha,
  repository,
  remote,
  maxBytes,
  scratchDir,
  manifestOnly,
}: {
  cwd: string;
  headSha: string;
  repository: string;
  remote: string;
  maxBytes: number;
  scratchDir: string;
  manifestOnly: boolean;
}): Promise<WorkspaceCapture> {
  const repoRoot = gitPath(
    await mustGit(['rev-parse', '--show-toplevel'], cwd)
  );
  const relativeCwd = gitPath(
    await mustGit(['rev-parse', '--show-prefix'], cwd)
  ).replace(/\/$/, '');
  const symbolicHead = await runGit(
    ['symbolic-ref', '--quiet', '--short', 'HEAD'],
    repoRoot
  );
  const branch =
    symbolicHead.exitCode === 0 ? gitText(symbolicHead) || null : null;
  if (await hasOperationInProgress(repoRoot, maxBytes)) {
    return { refusal: WorkspaceSnapshotRefusal.OperationInProgress };
  }
  const remoteRefs = `--remotes=${remote}`;
  // Every object capture writes goes to a scratch store, leaving the user's
  // repository as it was.
  const { objectEnv } = await scratchObjectEnv(repoRoot, scratchDir);

  // Untracked files are hashed by `add`, so ones too large to copy are
  // refused before it runs.
  const untracked = (
    await mustGit(
      ['ls-files', '-z', '--others', '--exclude-standard'],
      repoRoot
    )
  ).stdout
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
  let untrackedBytes = 0;
  for (const file of untracked) {
    untrackedBytes +=
      (
        await fs.promises
          .lstat(path.join(repoRoot, file))
          .catch(() => undefined)
      )?.size ?? 0;
    if (untrackedBytes > maxBytes) {
      return { refusal: WorkspaceSnapshotRefusal.TooLarge };
    }
  }

  // Every change is staged into a copy of the user's index, which leaves
  // theirs untouched. The copy keeps its cached file stats, so `add` rehashes
  // only changed files.
  const scratchIndex = path.join(scratchDir, 'index');
  const indexEnv = { ...objectEnv, GIT_INDEX_FILE: scratchIndex };
  const userIndex = path.resolve(
    repoRoot,
    gitPath(await mustGit(['rev-parse', '--git-path', 'index'], repoRoot))
  );
  const copied = await fs.promises
    .copyFile(userIndex, scratchIndex)
    .then(() => true)
    .catch(() => false);
  if (!copied) {
    await mustGit(['read-tree', '--end-of-options', headSha], repoRoot, {
      env: indexEnv,
    });
  }
  // Unmerged entries were refused above, so the index is a tree.
  const indexTreeSha = gitText(
    await mustGit(['write-tree'], repoRoot, { env: indexEnv })
  );
  // The copy also keeps assume-unchanged and skip-worktree flags, which hide
  // edits from `add`. A skip-worktree file missing from disk is left out by
  // sparse checkout rather than deleted, so its flag stays.
  const flagged = (
    await mustGit(['ls-files', '-v', '-z'], repoRoot, {
      env: indexEnv,
      maxBytes,
    })
  ).stdout
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((entry) => ({ tag: entry[0] ?? '', file: entry.slice(2) }));
  const assumedUnchanged = flagged
    .filter(({ tag }) => /^[a-z]$/.test(tag))
    .map(({ file }) => file);
  const skippedOnDisk: string[] = [];
  for (const { tag, file } of flagged) {
    if (tag.toUpperCase() !== 'S') continue;
    const onDisk = await fs.promises
      .lstat(path.join(repoRoot, file))
      .then(() => true)
      .catch(() => false);
    if (onDisk) skippedOnDisk.push(file);
  }
  for (const [flag, files] of [
    ['--no-assume-unchanged', assumedUnchanged],
    ['--no-skip-worktree', skippedOnDisk],
  ] as const) {
    if (files.length === 0) continue;
    await mustGit(['update-index', flag, '-z', '--stdin'], repoRoot, {
      env: indexEnv,
      input: Buffer.from(files.map((file) => `${file}\0`).join('')),
    });
  }
  // `add` runs the clean filter of each file it hashes, and a filter such as
  // Git LFS writes the file's content into the repository, so files a filter
  // stores are refused before it runs. `diff-files` lists files whose cached
  // stats differ without reading them.
  const toHash = [
    ...untracked,
    ...(
      await mustGit(['diff-files', '--name-only', '-z'], repoRoot, {
        env: indexEnv,
        maxBytes,
      })
    ).stdout
      .toString('utf8')
      .split('\0')
      .filter(Boolean),
  ];
  if (await anyFiltered(repoRoot, [...new Set(toHash)])) {
    return { refusal: WorkspaceSnapshotRefusal.LfsChanges };
  }
  await mustGit(['add', '-A'], repoRoot, { env: indexEnv });
  const uncommitted = await rawDiff(
    ['diff', '--cached', '--ignore-submodules=none', headSha],
    repoRoot,
    maxBytes,
    indexEnv
  );
  const travelling = [
    ...(await committedChanges(
      [headSha, '--not', remoteRefs],
      repoRoot,
      maxBytes,
      objectEnv
    )),
    ...uncommitted,
    // A submodule's uncommitted edits leave its recorded commit as it was,
    // so only its working tree shows them.
    ...(
      await rawDiff(
        ['diff-files', '--ignore-submodules=none'],
        repoRoot,
        maxBytes,
        indexEnv
      )
    ).filter((entry) => entry.modes.includes(SUBMODULE_MODE)),
  ];
  if (travelling.some((entry) => entry.modes.includes(SUBMODULE_MODE))) {
    return { refusal: WorkspaceSnapshotRefusal.SubmoduleChanges };
  }
  if (
    await anyFiltered(repoRoot, [
      ...new Set(travelling.map((entry) => entry.path)),
    ])
  ) {
    return { refusal: WorkspaceSnapshotRefusal.LfsChanges };
  }

  // The working tree travels as a commit on HEAD, so it reaches the other
  // machine in the same pack as the commits the remote lacks. An encoding
  // the repository configures for commits would be written into this one,
  // and change its id.
  const tree = gitText(
    await mustGit(['write-tree'], repoRoot, { env: indexEnv })
  );
  const workingTreeSha = gitText(
    await mustGit(
      [
        '-c',
        'i18n.commitEncoding=UTF-8',
        'commit-tree',
        '--no-gpg-sign',
        '-p',
        headSha,
        '-m',
        'Session code working tree',
        tree,
      ],
      repoRoot,
      { env: { ...objectEnv, ...WORKING_TREE_COMMIT_ENV } }
    )
  );
  const unpushed = [workingTreeSha, '--not', remoteRefs];
  const { objects, blobBytes } = await listObjects(
    repoRoot,
    [indexTreeSha, ...unpushed],
    { env: objectEnv }
  );
  if (blobBytes > maxBytes) {
    return { refusal: WorkspaceSnapshotRefusal.TooLarge };
  }
  const prerequisiteShas = gitText(
    await mustGit(['rev-list', '--boundary', ...unpushed], repoRoot, {
      env: objectEnv,
    })
  )
    .split('\n')
    .filter((line) => line.startsWith('-'))
    .map((line) => line.slice(1));
  const snapshot: WorkspaceSnapshot = {
    repository,
    branch,
    headSha,
    workingTreeSha,
    indexTreeSha,
    prerequisiteShas,
    relativeCwd,
    changedFileCount: uncommitted.length,
    unpushedCommitCount: Number(
      gitText(
        await mustGit(
          ['rev-list', '--count', headSha, '--not', remoteRefs],
          repoRoot
        )
      )
    ),
    emptySubmodules: await checkedOutSubmodules(repoRoot, maxBytes),
  };
  if (manifestOnly) {
    return { snapshot };
  }

  const pack = await runGit(['pack-objects', '-q', '--stdout'], repoRoot, {
    env: objectEnv,
    input: objects,
    maxBytes,
  });
  if (pack.overflow) {
    return { refusal: WorkspaceSnapshotRefusal.TooLarge };
  }
  if (pack.exitCode !== 0) {
    throw new MetaError('A git command failed while copying a workspace', {
      command: 'pack-objects',
      exitCode: pack.exitCode,
    });
  }
  return { snapshot, pack: pack.stdout };
}

/**
 * The code in `cwd` as another machine would rebuild it from `remote`: HEAD,
 * and one pack holding the commits `remote` does not have plus a commit on
 * HEAD of the working tree, untracked files included. Refuses code that
 * cannot be copied whole, or that inflates past `maxBytes`. With
 * `manifestOnly`, it runs every check but builds no pack.
 */
export async function captureWorkspace({
  cwd,
  remote,
  maxBytes = SESSION_CODE_MAX_BYTES,
  manifestOnly = false,
}: {
  cwd: string | undefined;
  /** The remote the receiving machine fetches the rest of the code from. */
  remote: string;
  maxBytes?: number;
  manifestOnly?: boolean;
}): Promise<WorkspaceCapture> {
  if (!cwd || !(await isDirectory(cwd))) {
    return { refusal: WorkspaceSnapshotRefusal.MissingDirectory };
  }
  try {
    await runGit(['--version'], cwd);
  } catch (error) {
    logWarn('[Daemon] Git could not be started to copy a workspace', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { refusal: WorkspaceSnapshotRefusal.GitNotAvailable };
  }
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], cwd);
  if (inside.exitCode !== 0 || gitText(inside) !== 'true') {
    return { refusal: WorkspaceSnapshotRefusal.NotRepository };
  }
  // With nothing committed there is no commit for another clone to start at.
  const head = await runGit(
    ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    cwd
  );
  if (head.exitCode !== 0) {
    return { refusal: WorkspaceSnapshotRefusal.NotRepository };
  }
  const remoteUrl = await runGit(
    ['remote', 'get-url', '--end-of-options', remote],
    cwd
  );
  const repository =
    remoteUrl.exitCode === 0 ? repositoryIdentity(gitText(remoteUrl)) : '';
  if (!repository) {
    return { refusal: WorkspaceSnapshotRefusal.NoRemote };
  }
  const scratchDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'factory-workspace-snapshot-')
  );
  try {
    return await captureRepository({
      cwd,
      headSha: gitText(head),
      repository,
      remote,
      maxBytes,
      scratchDir,
      manifestOnly,
    });
  } finally {
    await fs.promises.rm(scratchDir, { recursive: true, force: true });
  }
}

function comparablePath(dir: string): string {
  return normalizeWorktreePath(canonicalizePathForComparison(dir));
}

/**
 * The direct child of `reposDir` that is a clone of `repository`, judged by
 * its `remote`'s URL.
 */
export async function findRepositoryClone({
  reposDir,
  repository,
  remote,
}: {
  reposDir: string;
  repository: string;
  remote: string;
}): Promise<string | undefined> {
  const entries = await fs.promises
    .readdir(reposDir, { withFileTypes: true })
    .catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(reposDir, entry.name);
    // A directory that is not a clone itself would report the remote of a
    // repository around it, such as a home directory under version control.
    // Git prints the toplevel with forward slashes on Windows.
    const toplevel = await runGit(['rev-parse', '--show-toplevel'], dir);
    if (
      toplevel.exitCode !== 0 ||
      comparablePath(gitPath(toplevel)) !== comparablePath(dir)
    ) {
      continue;
    }
    const remoteUrl = await runGit(
      ['remote', 'get-url', '--end-of-options', remote],
      dir
    );
    if (
      remoteUrl.exitCode === 0 &&
      repositoryIdentity(gitText(remoteUrl)) === repository
    ) {
      // Native and symlink-free, as the paths it is later compared with are.
      return canonicalizePathForComparison(dir);
    }
  }
  return undefined;
}

/**
 * Puts a snapshot's commits in the object store of `repoRoot`, a clone of its
 * repository, fetching the prerequisites it lacks from `remote`. Returns why
 * it refused code that does not build on its HEAD, or that inflates past
 * `maxBytes` or checks out more than `maxFiles`; a refused snapshot leaves
 * nothing in the clone. Aborting `signal` stops it, rejecting with the
 * signal's reason.
 */
export async function admitWorkspaceSnapshot({
  repoRoot,
  snapshot,
  pack,
  remote,
  fetchEnv,
  maxBytes = SESSION_CODE_MAX_BYTES,
  maxFiles = SESSION_CODE_MAX_FILES,
  signal,
}: {
  repoRoot: string;
  snapshot: Pick<
    WorkspaceSnapshot,
    'headSha' | 'workingTreeSha' | 'indexTreeSha' | 'prerequisiteShas'
  >;
  pack: Buffer;
  remote: string;
  /** Environment that keeps `git fetch` from prompting. */
  fetchEnv: Record<string, string>;
  maxBytes?: number;
  maxFiles?: number;
  signal?: AbortSignal;
}): Promise<WorkspaceSnapshotAdmissionRefusal | undefined> {
  const missing = await missingCommits(
    repoRoot,
    snapshot.prerequisiteShas,
    signal
  );
  if (missing.length > 0) {
    // A shallow clone would otherwise fetch each commit's whole history.
    const shallow = await mustGit(
      ['rev-parse', '--is-shallow-repository'],
      repoRoot,
      { signal }
    );
    const fetched = await runGit(
      [
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        ...(gitText(shallow) === 'true' ? ['--depth=1'] : []),
        '--end-of-options',
        remote,
        ...missing,
      ],
      repoRoot,
      { env: fetchEnv, signal }
    );
    if (fetched.exitCode !== 0) {
      return WorkspaceSnapshotAdmissionRefusal.FetchFailed;
    }
  }

  const scratchDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'factory-workspace-snapshot-')
  );
  try {
    // The snapshot's objects go to a scratch store that reads the clone's
    // through an alternate. Only commits that pass the checks below reach
    // the clone, so a later snapshot cannot build on refused ones.
    const { objectEnv, repoObjects: cloneObjects } = await scratchObjectEnv(
      repoRoot,
      scratchDir
    );
    signal?.throwIfAborted();
    // `--strict` refuses malformed objects and any the pack references but
    // neither it nor the clone holds.
    const indexed = await runGit(
      ['index-pack', '--strict', '--stdin'],
      repoRoot,
      { env: objectEnv, input: pack, signal }
    );
    if (indexed.exitCode !== 0) {
      return WorkspaceSnapshotAdmissionRefusal.UnreadablePack;
    }
    const parents = await runGit(
      ['rev-list', '--parents', '-n', '1', snapshot.workingTreeSha],
      repoRoot,
      { env: objectEnv, signal }
    );
    if (
      parents.exitCode !== 0 ||
      gitText(parents) !== `${snapshot.workingTreeSha} ${snapshot.headSha}`
    ) {
      return WorkspaceSnapshotAdmissionRefusal.NotOnHead;
    }
    const type = await runGit(
      ['cat-file', '-t', snapshot.indexTreeSha],
      repoRoot,
      { env: objectEnv, signal }
    );
    if (type.exitCode !== 0 || gitText(type) !== 'tree') {
      return WorkspaceSnapshotAdmissionRefusal.UnreadablePack;
    }
    const { objects, blobBytes } = await listObjects(
      repoRoot,
      [
        snapshot.indexTreeSha,
        snapshot.workingTreeSha,
        '--not',
        ...snapshot.prerequisiteShas,
      ],
      { env: objectEnv, signal }
    );
    if (
      blobBytes > maxBytes ||
      (await checkoutTooLarge(repoRoot, snapshot, {
        env: objectEnv,
        maxBytes,
        maxFiles,
        signal,
      }))
    ) {
      return WorkspaceSnapshotAdmissionRefusal.TooLarge;
    }
    await mustGit(
      ['pack-objects', '-q', path.join(cloneObjects, 'pack', 'pack')],
      repoRoot,
      { env: objectEnv, input: objects, signal }
    );
  } finally {
    await fs.promises.rm(scratchDir, { recursive: true, force: true });
  }
  return undefined;
}

/**
 * Checks a snapshot's working tree out in `worktreePath`, a new checkout of
 * its HEAD, leaving its changes uncommitted with its index restored, then
 * creates the directory it was taken in. Refuses that directory when it is
 * reached through a symlink, which the snapshot could point outside the
 * checkout.
 */
export async function checkOutWorkspaceSnapshot(
  worktreePath: string,
  {
    workingTreeSha,
    indexTreeSha,
    relativeCwd,
  }: Pick<WorkspaceSnapshot, 'workingTreeSha' | 'indexTreeSha' | 'relativeCwd'>,
  signal?: AbortSignal
): Promise<void> {
  for (const args of [
    ['read-tree', '-m', '-u', 'HEAD', workingTreeSha],
    ['read-tree', '--end-of-options', indexTreeSha],
  ]) {
    const result = await runGit(args, worktreePath, { signal });
    if (result.exitCode !== 0) {
      throw new MetaError('A workspace snapshot could not be checked out', {
        command: args[0],
        exitCode: result.exitCode,
      });
    }
  }
  let dir = worktreePath;
  // Split as git names the path; on Linux and macOS a `\` is part of a
  // name, as it is to the `mkdir` below.
  for (const part of relativeCwd.split('/').filter(Boolean)) {
    dir = path.join(dir, part);
    const stat = await fs.promises.lstat(dir).catch(() => undefined);
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      throw new WorktreeSetupError(
        "The copied code's working directory is reached through a symlink",
        { reason: 'workspace_snapshot_cwd_symlink' }
      );
    }
  }
  await fs.promises.mkdir(path.join(worktreePath, relativeCwd), {
    recursive: true,
  });
}
