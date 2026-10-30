import fs from 'fs';
import { execFile } from 'node:child_process';
import os from 'os';
import path from 'path';

import { logWarn } from '@factory/logging';
import { getProcessEnvironment } from '@factory/runtime/environment';

import type { GitDiffRefs } from './types';
import type {
  DaemonGetGitDiffData,
  DaemonGetGitDiffFile,
} from '@factory/droid-sdk-core/protocol/daemon';

type GitCommandRunner = (
  args: string[],
  cwd: string,
  maxOutputSize?: number,
  options?: { preserveWhitespace?: boolean }
) => Promise<string | null>;

type GitCommandWithStderrRunner = (
  args: string[],
  cwd: string,
  maxOutputSize?: number,
  options?: {
    env?: Record<string, string>;
    preserveWhitespace?: boolean;
  }
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

type GitDiffFileStatus =
  | 'added'
  | 'binary'
  | 'copied'
  | 'deleted'
  | 'modified'
  | 'renamed';

interface GitDiffFileStat {
  additions: number;
  deletions: number;
  status: GitDiffFileStatus;
  oldPath?: string;
}

type GitDiffStatMap = Map<string, GitDiffFileStat>;

interface CollectUntrackedDiffsResult {
  diff: string;
  stats: GitDiffStatMap;
}

/** Why the scratch-index path gave up and left the caller to fall back. */
type ScratchIndexDeclineReason =
  | 'describe-failed'
  | 'git-unsupported'
  | 'patch-failed'
  | 'relist-failed'
  | 'retry-staging-rejected'
  | 'scratch-index-error'
  | 'staging-rejected';

type ScratchIndexStagingOutcome = 'rejected' | 'staged' | 'unsupported';

const MAX_UNTRACKED_FILES_TO_INSPECT = 1000;

/** git's exit code for a command it could not parse, as opposed to one it ran. */
const GIT_USAGE_ERROR_EXIT_CODE = 129;

const HUNK_HEADER_PATTERN = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

interface GitDiffDataBuilderParams {
  baseBranch: string;
  cwd: string;
  maxDiffSize: number;
  runGitCommand: GitCommandRunner;
  runGitCommandWithStderr: GitCommandWithStderrRunner;
  statsOnly: boolean;
}

type GitDiffData = Pick<
  DaemonGetGitDiffData,
  | 'committedDiff'
  | 'committedFiles'
  | 'committedTotalAdditions'
  | 'committedTotalDeletions'
  | 'commits'
  | 'diff'
  | 'files'
  | 'localDiff'
  | 'localFiles'
  | 'localTotalAdditions'
  | 'localTotalDeletions'
  | 'totalAdditions'
  | 'totalDeletions'
  | 'unstagedDiff'
  | 'unstagedFiles'
  | 'unstagedTotalAdditions'
  | 'unstagedTotalDeletions'
>;

function countAddedLinesInDiff(diff: string): number {
  return diff
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++')).length;
}

/**
 * Drops the trailing hunk when the size cap cut a patch in half.
 *
 * The cap slices raw git stdout at a byte offset, so the last hunk header can
 * promise more lines than the payload carries. Renderers reject the whole
 * patch for that one bad hunk, which leaves the viewer blank even though every
 * earlier file arrived intact. Rewinding to the last closed hunk keeps a patch
 * that still parses. Returns the input unchanged when nothing was cut, so a
 * complete patch never loses its last file.
 */
function truncateDiffAtHunkBoundary(diff: string): string {
  if (!diff) {
    return diff;
  }

  const endsWithNewline = diff.endsWith('\n');
  const lines = diff.split('\n');
  if (endsWithNewline) {
    lines.pop();
  }
  const lastIndex = lines.length - 1;

  let oldRemaining = 0;
  let newRemaining = 0;
  // Line count that forms a patch every hunk header still describes.
  let safeLineCount = 0;
  let truncated = false;
  let sawHunkHeader = false;

  for (const [index, line] of lines.entries()) {
    // Without a terminating newline the cap stopped mid-line, so whatever the
    // fragment claims to be cannot be trusted.
    if (index === lastIndex && !endsWithNewline) {
      truncated = true;
      break;
    }

    const hunkHeader = line.match(HUNK_HEADER_PATTERN);
    if (hunkHeader) {
      sawHunkHeader = true;
      // A count-less range is git shorthand for a single line.
      oldRemaining =
        hunkHeader[1] === undefined ? 1 : parseInt(hunkHeader[1], 10);
      newRemaining =
        hunkHeader[2] === undefined ? 1 : parseInt(hunkHeader[2], 10);
      if (oldRemaining === 0 && newRemaining === 0) {
        safeLineCount = index + 1;
      }
      continue;
    }

    if (oldRemaining > 0 || newRemaining > 0) {
      if (line.startsWith('+')) {
        newRemaining--;
      } else if (line.startsWith('-')) {
        oldRemaining--;
      } else if (!line.startsWith('\\')) {
        // "\ No newline at end of file" annotates the line above it rather
        // than counting against either side of the range.
        oldRemaining--;
        newRemaining--;
      }
      if (oldRemaining <= 0 && newRemaining <= 0) {
        safeLineCount = index + 1;
      }
      continue;
    }

    // Between hunks: the file section that starts here is only complete once a
    // later hunk closes or the patch ends, so hold the mark where it is.
    if (line.startsWith('diff --git ')) {
      safeLineCount = index;
    }
  }

  // Text carrying no hunk at all has no line counts to contradict, so there is
  // nothing to rewind to and no reason to discard it.
  if (!sawHunkHeader) {
    return diff;
  }

  if (!truncated && oldRemaining <= 0 && newRemaining <= 0) {
    return diff;
  }

  if (safeLineCount === 0) {
    return '';
  }

  return `${lines.slice(0, safeLineCount).join('\n')}\n`;
}

function parseLogOutput(logOutput: string): DaemonGetGitDiffData['commits'] {
  const commits: DaemonGetGitDiffData['commits'] = [];
  const lines = logOutput.split('\n').filter((line) => line.trim());
  for (const line of lines) {
    const match = line.match(/^([a-f0-9]+)\s+(.*)$/);
    if (match && match[1] !== undefined && match[2] !== undefined) {
      commits.push({ hash: match[1], message: match[2] });
    }
  }
  return commits;
}

function parseUntrackedNumstat(numstatOutput: string): GitDiffFileStat {
  const line = numstatOutput.split('\n').find((entry) => entry.trim());
  if (!line) {
    return { additions: 0, deletions: 0, status: 'added' };
  }

  const [added, deleted] = line.split('\t');
  if (
    added === undefined ||
    deleted === undefined ||
    (added === '-' && deleted === '-')
  ) {
    return { additions: 0, deletions: 0, status: 'added' };
  }

  return {
    additions: parseInt(added, 10) || 0,
    deletions: 0,
    status: 'added',
  };
}

/**
 * Reads a whole `git diff --numstat -z` block. `-z` keeps paths verbatim, so a
 * name containing a tab or a quote survives; git would otherwise C-quote it.
 */
function parseUntrackedNumstatBatch(numstatOutput: string): GitDiffStatMap {
  const stats: GitDiffStatMap = new Map();

  for (const record of numstatOutput.split('\0')) {
    if (!record.trim()) {
      continue;
    }
    const [added, deleted, ...pathParts] = record.split('\t');
    if (
      added === undefined ||
      deleted === undefined ||
      pathParts.length === 0
    ) {
      continue;
    }
    // A path may itself contain tabs, so everything past the two counts is path.
    const filePath = pathParts.join('\t');
    const isBinary = added === '-' && deleted === '-';
    stats.set(filePath, {
      additions: isBinary ? 0 : parseInt(added, 10) || 0,
      deletions: 0,
      status: 'added',
    });
  }

  return stats;
}

/**
 * Empties the scratch index and records `paths` in it as intent-to-add entries.
 *
 * `unsupported` means git cannot drive this path at all, so no retry can help:
 * either `read-tree` failed, or `git add` refused the flags themselves, which is
 * how a git older than 2.25 answers `--pathspec-from-file`. `rejected` means git
 * refused this particular set -- a pathspec matching nothing is fatal and stages
 * none of the batch -- so the set has to be re-derived before retrying.
 */
async function stageUntrackedIntoScratchIndex({
  cwd,
  options,
  paths,
  pathspecFile,
  runGitCommandWithStderr,
  seedIndexPath,
}: {
  cwd: string;
  options: { env: { GIT_INDEX_FILE: string } };
  paths: string[];
  pathspecFile: string;
  runGitCommandWithStderr: GitCommandWithStderrRunner;
  seedIndexPath?: string;
}): Promise<ScratchIndexStagingOutcome> {
  // Emptying again on a retry discards whatever a rejected attempt left behind.
  if (seedIndexPath) {
    await fs.promises.copyFile(seedIndexPath, options.env.GIT_INDEX_FILE);
  } else {
    const emptied = await runGitCommandWithStderr(
      ['read-tree', '--empty'],
      cwd,
      undefined,
      options
    );
    if (emptied.exitCode !== 0) return 'unsupported';
  }
  if (paths.length === 0) return 'staged';

  // :(literal), because a bare entry is a glob: a name containing fnmatch
  // metacharacters (a Next.js route like "app/[id]/page.tsx") would stage
  // whatever the pattern matches as well -- including tracked files, which
  // the diff would then misreport as whole new files.
  await fs.promises.writeFile(
    pathspecFile,
    paths.map((file) => `:(literal)${file}\0`).join('')
  );

  // --intent-to-add records the paths without their content, which is what
  // makes the worktree-vs-index diff report them as whole new files.
  const staged = await runGitCommandWithStderr(
    [
      'add',
      '--intent-to-add',
      `--pathspec-from-file=${pathspecFile}`,
      '--pathspec-file-nul',
    ],
    cwd,
    undefined,
    options
  );

  if (staged.exitCode === 0) {
    return 'staged';
  }

  // Which failure it was decides whether re-deriving the path set is worth a
  // second attempt. A pathspec that no longer matches is fatal with 128; git
  // reserves 129 for being handed flags it does not know, and no set of paths
  // makes an unknown flag known.
  return staged.exitCode === GIT_USAGE_ERROR_EXIT_CODE
    ? 'unsupported'
    : 'rejected';
}

/**
 * The untracked set as git sees it now, or null when it cannot be listed.
 *
 * Deliberately not passed the scratch index: this has to reproduce the listing
 * the caller started from, which is the one the repository's own index implies.
 */
async function relistUntrackedFiles({
  cwd,
  runGitCommandWithStderr,
}: {
  cwd: string;
  runGitCommandWithStderr: GitCommandWithStderrRunner;
}): Promise<Set<string> | null> {
  const relisted = await runGitCommandWithStderr(
    ['ls-files', '--others', '--exclude-standard', '-z'],
    cwd
  );
  if (relisted.exitCode !== 0) {
    return null;
  }

  return new Set(relisted.stdout.split('\0').filter((file) => file.trim()));
}

/**
 * Describes every untracked file in a fixed number of git invocations.
 *
 * `git diff --no-index` compares exactly two paths, so asking it about N files
 * costs N processes; at the inspection cap that was over a thousand spawns in
 * series, and it is what pushed this request past the client's own timeout.
 * Staging the set into a throwaway index instead lets one `git diff` describe
 * all of them, and keeps git the authority on line counts, binary detection and
 * symlink modes rather than reimplementing those heuristics here.
 *
 * The scratch index starts empty rather than seeded from HEAD. A HEAD-seeded
 * index carries no valid stat cache, so git would re-hash every tracked file in
 * the worktree to answer the diff -- on a repository of a few thousand files
 * that costs seconds, which is the very thing this is here to avoid.
 *
 * Returns null for every reason this path can fail -- an unusable tmpdir
 * included -- leaving the caller to fall back, and logs which reason it was.
 * The scratch directory is removed before returning, even on those paths.
 */
async function collectUntrackedViaScratchIndex({
  cwd,
  maxDiffSize,
  runGitCommandWithStderr,
  statsOnly,
  untrackedFiles,
  branchSnapshot,
}: {
  cwd: string;
  maxDiffSize: number;
  runGitCommandWithStderr: GitCommandWithStderrRunner;
  statsOnly: boolean;
  untrackedFiles: string[];
  branchSnapshot?: { baseRef: string; indexPath: string };
}): Promise<CollectUntrackedDiffsResult | null> {
  // ls-files reports an untracked nested repository as a bare directory entry
  // ("sub/"), which `git add` refuses with a hard error that would abort the
  // whole batch. The per-file walk recorded such an entry as an empty
  // addition, which the caller's zero-stat default already reproduces, so it
  // is simply not staged.
  const stageable = untrackedFiles.filter((file) => !file.endsWith('/'));
  if (stageable.length === 0 && !branchSnapshot) {
    return { diff: '', stats: new Map() };
  }

  // The fallback is correct but costs a process per file, so a request that
  // silently takes it is the shape of the timeout this path exists to avoid.
  const decline = (reason: ScratchIndexDeclineReason): null => {
    if (branchSnapshot) return null;
    logWarn('[Daemon] Untracked diff fell back to per-file inspection', {
      count: stageable.length,
      reason,
    });
    return null;
  };

  let scratchDir: string | undefined;
  try {
    scratchDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'factory-git-diff-')
    );
    // GIT_INDEX_FILE keeps the staging out of the repository's index, so this
    // neither disturbs the user's staged work nor contends for their index.lock.
    const options = {
      env: { GIT_INDEX_FILE: path.join(scratchDir, 'index') },
    };
    const pathspecFile = path.join(scratchDir, 'pathspec');

    const staged = await stageUntrackedIntoScratchIndex({
      cwd,
      options,
      paths: stageable,
      pathspecFile,
      runGitCommandWithStderr,
      seedIndexPath: branchSnapshot?.indexPath,
    });
    if (staged === 'unsupported') {
      return decline('git-unsupported');
    }

    if (staged === 'rejected') {
      // A racing file change must not silently omit part of a complete snapshot.
      if (branchSnapshot) return null;
      // The caller listed these paths before the rest of its git batch ran, so
      // by now a file may have been deleted or newly ignored -- either makes
      // `git add` fatal for the whole set. Re-deriving the set costs one
      // listing, where conceding to the fallback costs a process per file.
      const current = await relistUntrackedFiles({
        cwd,
        runGitCommandWithStderr,
      });
      if (!current) {
        return decline('relist-failed');
      }

      const survivors = stageable.filter((file) => current.has(file));
      // An unchanged set means the rejection was something other than a path
      // git can no longer see, so staging it again would fail the same way.
      if (survivors.length === stageable.length) {
        return decline('staging-rejected');
      }
      if (survivors.length === 0) {
        return { diff: '', stats: new Map() };
      }

      // Only survivors are described from here on; the caller's zero-stat
      // default already covers a path that has gone.
      const restaged = await stageUntrackedIntoScratchIndex({
        cwd,
        options,
        paths: survivors,
        pathspecFile,
        runGitCommandWithStderr,
      });
      if (restaged !== 'staged') {
        return decline('retry-staging-rejected');
      }
    }

    if (branchSnapshot) {
      const patch = await runGitCommandWithStderr(
        ['diff', branchSnapshot.baseRef, '--'],
        cwd,
        maxDiffSize,
        { ...options, preserveWhitespace: true }
      );
      return patch.exitCode === 0
        ? { diff: patch.stdout, stats: new Map() }
        : null;
    }

    // --relative, because ls-files emits cwd-relative paths while diff prints
    // repository-root-relative ones, and the caller matches the two by string.
    // From a subdirectory the un-prefixed forms never meet; at the root the
    // flag is a no-op. The patch below carries the same prefix in its headers.
    const numstat = await runGitCommandWithStderr(
      ['diff', '--relative', '--numstat', '-z'],
      cwd,
      undefined,
      options
    );
    if (numstat.exitCode !== 0) {
      return decline('describe-failed');
    }
    const stats = parseUntrackedNumstatBatch(numstat.stdout);

    if (statsOnly) {
      return { diff: '', stats };
    }

    const patch = await runGitCommandWithStderr(
      ['diff', '--relative'],
      cwd,
      maxDiffSize,
      { ...options, preserveWhitespace: true }
    );
    // The runner kills git once stdout reaches the cap, so a capped patch exits
    // nonzero with usable output. Any other failure would leave the caller
    // reporting every numstat file above with no patch text to go with them.
    const hitSizeCap = Buffer.byteLength(patch.stdout) >= maxDiffSize;
    if (patch.exitCode !== 0 && !hitSizeCap) {
      return decline('patch-failed');
    }
    return { diff: truncateDiffAtHunkBoundary(patch.stdout), stats };
  } catch (err) {
    // A tmpdir that cannot be written to, or a pathspec file that cannot be
    // created, is a reason to fall back rather than to fail the whole diff.
    // `decline` cannot carry this one: require-catch-handling wants the log
    // call in the catch clause itself, and check:unique-messages wants each
    // message string to name exactly one site.
    const reason: ScratchIndexDeclineReason = 'scratch-index-error';
    logWarn('[Daemon] Untracked diff fell back after a scratch-index error', {
      errorName: err instanceof Error ? err.name : 'unknown',
      count: stageable.length,
      reason,
    });
    return null;
  } finally {
    if (scratchDir !== undefined) {
      try {
        await fs.promises.rm(scratchDir, { force: true, recursive: true });
      } catch (err) {
        // An already-computed diff must not be lost to its own cleanup. What
        // stays behind is an index and a path list, both a few hundred bytes.
        logWarn('[Daemon] Failed to remove the git diff scratch index', {
          cause: err,
        });
      }
    }
  }
}

/**
 * Complete PR-target snapshot for external publication. Unlike the web viewer's
 * partial, multi-tab data, this path fails closed on limits and never uses upstream.
 */
export async function buildGitBranchSnapshot({
  cwd,
  baseBranch,
  maxBytes,
  signal,
}: {
  cwd: string;
  baseBranch?: string;
  maxBytes: number;
  signal?: AbortSignal;
}): Promise<
  | {
      status: 'ready';
      content: string;
      baseBranch: string;
      headBranch?: string;
    }
  | { status: 'empty' | 'unavailable' | 'incomplete' | 'stale' }
> {
  const deadline = Date.now() + 8_000;
  let failure: 'incomplete' | 'stale' = 'stale';
  const run: GitCommandWithStderrRunner = async (
    args,
    directory,
    maxOutputSize,
    options
  ) => {
    if (Date.now() >= deadline || signal?.aborted) {
      return { stdout: '', stderr: '', exitCode: -1 };
    }
    return await new Promise((resolve) => {
      const diffArgs =
        args[0] === 'diff'
          ? [
              'diff',
              '--no-ext-diff',
              '--no-textconv',
              '--no-color',
              '--no-renames',
              '--submodule=short',
              ...args.slice(1),
            ]
          : args;
      execFile(
        'git',
        [
          '--no-optional-locks',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'diff.external=',
          ...diffArgs,
        ],
        {
          cwd: directory,
          timeout: Math.max(1, deadline - Date.now()),
          killSignal: 'SIGKILL',
          signal,
          maxBuffer: maxOutputSize ?? 256_000,
          encoding: 'buffer',
          env: {
            ...getProcessEnvironment(),
            LC_ALL: 'C',
            GIT_DIR: undefined,
            GIT_WORK_TREE: undefined,
            GIT_COMMON_DIR: undefined,
            GIT_INDEX_FILE: undefined,
            GIT_EXTERNAL_DIFF: undefined,
            ...options?.env,
          },
        },
        (error, stdout) => {
          if (error) {
            if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
              failure = 'incomplete';
            resolve({
              stdout: '',
              stderr: '',
              exitCode: typeof error.code === 'number' ? error.code : -1,
            });
            return;
          }
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(
              stdout
            );
            resolve({
              stdout: options?.preserveWhitespace ? text : text.trim(),
              stderr: '',
              exitCode: 0,
            });
          } catch (decodeError) {
            logWarn('[Daemon] Branch snapshot is not UTF-8', {
              errorName:
                decodeError instanceof Error ? decodeError.name : 'unknown',
            });
            failure = 'incomplete';
            resolve({ stdout: '', stderr: '', exitCode: -1 });
          }
        }
      );
    });
  };
  try {
    let target = baseBranch;
    if (!target) {
      const result = await run(
        ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
        cwd
      );
      if (
        result.exitCode !== 0 ||
        !result.stdout.startsWith('refs/remotes/origin/')
      ) {
        return { status: result.exitCode === -1 ? failure : 'unavailable' };
      }
      target = result.stdout;
    }
    // Resolve only branch refs. A missing explicit target never falls back to default.
    const candidates = target.startsWith('refs/')
      ? [target]
      : [
          `refs/remotes/${target}`,
          `refs/remotes/${target.startsWith('origin/') ? target : `origin/${target}`}`,
          `refs/heads/${target}`,
        ];
    let targetCommit: string | undefined;
    for (const candidate of candidates) {
      const result = await run(
        ['rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`],
        cwd
      );
      if (result.exitCode === -1) return { status: failure };
      if (result.exitCode === 0) {
        targetCommit = result.stdout;
        break;
      }
    }
    if (!targetCommit) return { status: 'unavailable' };
    const mergeBase = await run(['merge-base', targetCommit, 'HEAD'], cwd);
    if (mergeBase.exitCode !== 0)
      return { status: mergeBase.exitCode === -1 ? failure : 'unavailable' };
    const untracked = await run(
      ['ls-files', '--others', '--exclude-standard', '-z'],
      cwd,
      undefined,
      { preserveWhitespace: true }
    );
    if (untracked.exitCode !== 0) return { status: failure };
    const files = untracked.stdout.split('\0').filter(Boolean);
    if (
      files.length > MAX_UNTRACKED_FILES_TO_INSPECT ||
      files.some((file) => file.endsWith('/'))
    ) {
      return { status: 'incomplete' };
    }
    let inspectedBytes = 0;
    for (const file of files) {
      if (Date.now() >= deadline || signal?.aborted) return { status: 'stale' };
      const stat = await fs.promises.lstat(path.join(cwd, file));
      inspectedBytes += stat.size;
      if (
        (!stat.isFile() && !stat.isSymbolicLink()) ||
        inspectedBytes > 16_000_000
      ) {
        return { status: 'incomplete' };
      }
    }
    const index = await run(['rev-parse', '--git-path', 'index'], cwd);
    if (index.exitCode !== 0) return { status: failure };
    const indexPath = path.resolve(cwd, index.stdout);
    if ((await fs.promises.stat(indexPath)).size > 32_000_000)
      return { status: 'incomplete' };
    const patch = await collectUntrackedViaScratchIndex({
      cwd,
      maxDiffSize: maxBytes,
      runGitCommandWithStderr: run,
      statsOnly: false,
      untrackedFiles: files,
      branchSnapshot: { baseRef: mergeBase.stdout, indexPath },
    });
    if (!patch) return { status: failure };
    if (
      Buffer.byteLength(patch.diff, 'utf8') > maxBytes ||
      patch.diff.includes('\0') ||
      /^GIT binary patch$/m.test(patch.diff)
    ) {
      return { status: 'incomplete' };
    }
    if (!patch.diff) return { status: 'empty' };
    const head = await run(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd);
    if (head.exitCode === -1) return { status: failure };
    return {
      status: 'ready',
      content: patch.diff,
      baseBranch: target
        .replace(/^refs\/(remotes\/|heads\/)/, '')
        .slice(0, 255),
      ...(head.stdout ? { headBranch: head.stdout.slice(0, 255) } : {}),
    };
  } catch (error) {
    logWarn('[Daemon] Branch snapshot unavailable', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return { status: failure };
  }
}

async function getUntrackedFileStat({
  cwd,
  filePath,
  runGitCommandWithStderr,
}: {
  cwd: string;
  filePath: string;
  runGitCommandWithStderr: GitCommandWithStderrRunner;
}): Promise<GitDiffFileStat> {
  const { stdout } = await runGitCommandWithStderr(
    ['diff', '--no-index', '--numstat', '--', '/dev/null', filePath],
    cwd
  );

  return parseUntrackedNumstat(stdout);
}

async function collectUntrackedDiffs({
  cwd,
  maxDiffSize,
  runGitCommandWithStderr,
  untrackedFiles,
}: {
  cwd: string;
  maxDiffSize: number;
  runGitCommandWithStderr: GitCommandWithStderrRunner;
  untrackedFiles: string[];
}): Promise<CollectUntrackedDiffsResult> {
  const stats: GitDiffStatMap = new Map();
  let diff = '';
  let diffSize = 0;

  for (const filePath of untrackedFiles.slice(
    0,
    MAX_UNTRACKED_FILES_TO_INSPECT
  )) {
    const stat = await getUntrackedFileStat({
      cwd,
      filePath,
      runGitCommandWithStderr,
    });
    stats.set(filePath, stat);

    if (diffSize >= maxDiffSize) {
      continue;
    }

    const separator = diff && !diff.endsWith('\n') ? '\n' : '';
    const remaining = maxDiffSize - diffSize - separator.length;
    if (remaining <= 0) {
      continue;
    }

    const { stdout } = await runGitCommandWithStderr(
      ['diff', '--no-index', '--', '/dev/null', filePath],
      cwd,
      remaining,
      { preserveWhitespace: true }
    );
    const singleDiff = stdout;
    const additions = singleDiff ? countAddedLinesInDiff(singleDiff) : 0;
    if (stat.additions === 0 && additions > 0) {
      stat.additions = additions;
    }

    if (!singleDiff) {
      continue;
    }

    // A file cut short here would sit in the middle of the combined patch, so
    // it has to be rewound before the next file is appended behind it.
    const nextChunk = truncateDiffAtHunkBoundary(
      singleDiff.slice(0, remaining)
    );
    if (nextChunk) {
      diff += separator + nextChunk;
      diffSize += separator.length + nextChunk.length;
    }

    // The rewind leaves room under the cap, but every later file would be cut
    // just as short, so the budget is spent: they only get stats from here on,
    // instead of one more git process each.
    if (Buffer.byteLength(singleDiff) >= remaining) {
      diffSize = maxDiffSize;
    }
  }

  return { diff, stats };
}

async function collectUntrackedStats({
  cwd,
  runGitCommandWithStderr,
  untrackedFiles,
}: {
  cwd: string;
  runGitCommandWithStderr: GitCommandWithStderrRunner;
  untrackedFiles: string[];
}): Promise<GitDiffStatMap> {
  const stats: GitDiffStatMap = new Map();

  for (const filePath of untrackedFiles.slice(
    0,
    MAX_UNTRACKED_FILES_TO_INSPECT
  )) {
    stats.set(
      filePath,
      await getUntrackedFileStat({
        cwd,
        filePath,
        runGitCommandWithStderr,
      })
    );
  }

  return stats;
}

/**
 * Untracked stats, and the patch text unless only stats were asked for.
 *
 * Prefers the scratch-index path, whose cost is flat in the number of untracked
 * files, and falls back to the per-file walk if git declines it -- the pathspec
 * file options it relies on need git 2.25.
 */
async function collectUntracked({
  cwd,
  maxDiffSize,
  runGitCommandWithStderr,
  statsOnly,
  untrackedFiles,
}: {
  cwd: string;
  maxDiffSize: number;
  runGitCommandWithStderr: GitCommandWithStderrRunner;
  statsOnly: boolean;
  untrackedFiles: string[];
}): Promise<CollectUntrackedDiffsResult> {
  // Nothing untracked is the common case, and it needs no git at all.
  if (untrackedFiles.length === 0) {
    return { diff: '', stats: new Map() };
  }

  const inspected = untrackedFiles.slice(0, MAX_UNTRACKED_FILES_TO_INSPECT);
  const batched = await collectUntrackedViaScratchIndex({
    cwd,
    maxDiffSize,
    runGitCommandWithStderr,
    statsOnly,
    untrackedFiles: inspected,
  });
  if (batched) {
    return batched;
  }

  return statsOnly
    ? {
        diff: '',
        stats: await collectUntrackedStats({
          cwd,
          runGitCommandWithStderr,
          untrackedFiles,
        }),
      }
    : collectUntrackedDiffs({
        cwd,
        maxDiffSize,
        runGitCommandWithStderr,
        untrackedFiles,
      });
}

async function getFileStats({
  cwd,
  diffRef,
  runGitCommand,
}: {
  cwd: string;
  diffRef: string;
  runGitCommand: GitCommandRunner;
}): Promise<GitDiffStatMap> {
  const stats: GitDiffStatMap = new Map();

  // --raw and --numstat in one invocation: git emits the raw block first and the
  // numstat block after it, so a single process yields both the status codes and
  // the line counts this used to spend two processes collecting. Raw lines are
  // the ones that start with ':'.
  const output = await runGitCommand(
    ['diff', diffRef, '--no-renames', '--raw', '--numstat'],
    cwd
  );

  if (!output) {
    return stats;
  }

  for (const line of output.split('\n')) {
    if (!line.trim()) {
      continue;
    }

    if (line.startsWith(':')) {
      const tabIndex = line.indexOf('\t');
      if (tabIndex === -1) {
        continue;
      }
      // ":<srcmode> <dstmode> <srcsha> <dstsha> <status>\t<path>[\t<path>]"
      const fields = line.slice(1, tabIndex).split(' ');
      const statusCode = fields.at(-1);
      if (statusCode === undefined) continue;
      const [sourcePath, destinationPath] = line
        .slice(tabIndex + 1)
        .split('\t');
      let filePath = sourcePath;
      if (filePath === undefined) continue;
      let oldPath: string | undefined;
      let status: GitDiffFileStatus = 'modified';

      if (statusCode === 'A') {
        status = 'added';
      } else if (statusCode === 'D') {
        status = 'deleted';
      } else if (statusCode.startsWith('R')) {
        status = 'renamed';
        if (destinationPath !== undefined) {
          oldPath = sourcePath;
          filePath = destinationPath;
        }
      } else if (statusCode.startsWith('C')) {
        status = 'copied';
        if (destinationPath !== undefined) {
          oldPath = sourcePath;
          filePath = destinationPath;
        }
      }

      const existing = stats.get(filePath);
      if (existing) {
        existing.status = status;
        if (oldPath) {
          existing.oldPath = oldPath;
        }
      } else {
        stats.set(filePath, {
          additions: 0,
          deletions: 0,
          status,
          ...(oldPath ? { oldPath } : {}),
        });
      }
      continue;
    }

    const [added, deleted, ...pathParts] = line.split('\t');
    if (
      added === undefined ||
      deleted === undefined ||
      pathParts.length === 0
    ) {
      continue;
    }
    const filePath = pathParts.join('\t');
    const isBinary = added === '-' && deleted === '-';
    const additions = added === '-' ? 0 : parseInt(added, 10) || 0;
    const deletions = deleted === '-' ? 0 : parseInt(deleted, 10) || 0;
    const existing = stats.get(filePath);
    if (existing) {
      existing.additions = additions;
      existing.deletions = deletions;
    } else {
      // A path the raw block did not describe keeps the status the counts imply,
      // matching what the separate --numstat pass used to record.
      stats.set(filePath, {
        additions,
        deletions,
        status: isBinary ? 'binary' : 'modified',
      });
    }
  }

  return stats;
}

function combineDiffsWithLimit({
  primaryDiff,
  appendedDiff,
  maxDiffSize,
}: {
  primaryDiff: string;
  appendedDiff: string;
  maxDiffSize: number;
}): string {
  if (!primaryDiff) {
    return appendedDiff.length > maxDiffSize
      ? truncateDiffAtHunkBoundary(appendedDiff.slice(0, maxDiffSize))
      : appendedDiff;
  }

  if (!appendedDiff || primaryDiff.length >= maxDiffSize) {
    return primaryDiff;
  }

  const separator = primaryDiff.endsWith('\n') ? '' : '\n';
  const remaining = maxDiffSize - primaryDiff.length - separator.length;
  if (remaining <= 0) {
    return primaryDiff;
  }

  const appended =
    appendedDiff.length > remaining
      ? truncateDiffAtHunkBoundary(appendedDiff.slice(0, remaining))
      : appendedDiff;

  return `${primaryDiff}${separator}${appended}`;
}

function addFilesFromStats(
  stats: GitDiffStatMap,
  files: DaemonGetGitDiffFile[]
): { totalAdditions: number; totalDeletions: number } {
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const [filePath, stat] of stats.entries()) {
    files.push({
      path: filePath,
      additions: stat.additions,
      deletions: stat.deletions,
      status: stat.status,
    });
    totalAdditions += stat.additions;
    totalDeletions += stat.deletions;
  }

  return { totalAdditions, totalDeletions };
}

function appendUntrackedFiles({
  files,
  stats,
  untrackedFiles,
}: {
  files: DaemonGetGitDiffFile[];
  stats: GitDiffStatMap;
  untrackedFiles: string[];
}): number {
  let totalAdditions = 0;

  for (const filePath of untrackedFiles) {
    const stat = stats.get(filePath) ?? {
      additions: 0,
      deletions: 0,
      status: 'added' as const,
    };
    files.push({
      path: filePath,
      additions: stat.additions,
      deletions: stat.deletions,
      status: stat.status,
    });
    totalAdditions += stat.additions;
  }

  return totalAdditions;
}

/**
 * The revisions each of a session's diffs is taken against. Exported because
 * hunk expansion has to read a file's old side from the same revision the
 * patch was cut from, and re-resolves it per request rather than letting a
 * client name a ref.
 */
export async function resolveGitDiffRefs(params: {
  baseBranch: string;
  cwd: string;
  runGitCommand: GitCommandRunner;
}): Promise<GitDiffRefs> {
  const { baseBranch, cwd, runGitCommand } = params;
  // The merge base and the upstream name do not depend on each other.
  const [mergeBase, upstreamBranch] = await Promise.all([
    runGitCommand(['merge-base', baseBranch, 'HEAD'], cwd),
    runGitCommand(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      cwd
    ),
  ]);
  const branchMergeBase =
    mergeBase ||
    (await runGitCommand(['rev-parse', '--verify', baseBranch], cwd)) ||
    baseBranch;
  const localDiffRef = upstreamBranch
    ? (await runGitCommand(['merge-base', upstreamBranch, 'HEAD'], cwd)) ||
      (await runGitCommand(['rev-parse', '--verify', upstreamBranch], cwd)) ||
      upstreamBranch
    : branchMergeBase;
  return { branchMergeBase, upstreamBranch, localDiffRef };
}

export async function buildGitDiffData({
  baseBranch,
  cwd,
  maxDiffSize,
  runGitCommand,
  runGitCommandWithStderr,
  statsOnly,
}: GitDiffDataBuilderParams): Promise<GitDiffData & { refs: GitDiffRefs }> {
  const { branchMergeBase, upstreamBranch, localDiffRef } =
    await resolveGitDiffRefs({ baseBranch, cwd, runGitCommand });
  const committedDiffRef = `${branchMergeBase}..HEAD`;

  // The runner stops reading at maxDiffSize, so a large patch arrives cut at an
  // arbitrary byte and has to be rewound to a hunk a renderer can still parse.
  const readDiff = async (ref: string): Promise<string> =>
    statsOnly
      ? ''
      : truncateDiffAtHunkBoundary(
          (await runGitCommand(['diff', ref], cwd, maxDiffSize, {
            preserveWhitespace: true,
          })) || ''
        );

  // Everything below depends only on the refs resolved above, so it goes out at
  // once rather than in series. The batch is a fixed nine commands, so there is
  // no unbounded fan-out to throttle.
  const [
    committedDiff,
    committedStats,
    trackedBranchDiff,
    branchStats,
    trackedLocalDiff,
    localStats,
    logOutput,
    trackedUnstagedDiff,
    unstagedStats,
    untrackedOutput,
  ] = await Promise.all([
    readDiff(committedDiffRef),
    getFileStats({ cwd, diffRef: committedDiffRef, runGitCommand }),
    readDiff(branchMergeBase),
    getFileStats({ cwd, diffRef: branchMergeBase, runGitCommand }),
    readDiff(localDiffRef),
    getFileStats({ cwd, diffRef: localDiffRef, runGitCommand }),
    statsOnly
      ? Promise.resolve('')
      : runGitCommand(['log', '--oneline', `${baseBranch}..HEAD`], cwd).then(
          (value) => value || ''
        ),
    readDiff('HEAD'),
    getFileStats({ cwd, diffRef: 'HEAD', runGitCommand }),
    // -z keeps paths verbatim; git C-quotes anything unusual otherwise, and a
    // quoted path would not match the file it names.
    runGitCommand(
      ['ls-files', '--others', '--exclude-standard', '-z'],
      cwd
    ).then((value) => value || ''),
  ]);

  const committedFiles: DaemonGetGitDiffFile[] = [];
  const committedTotals = addFilesFromStats(committedStats, committedFiles);

  const files: DaemonGetGitDiffFile[] = [];
  const branchTotals = addFilesFromStats(branchStats, files);
  let totalAdditions = branchTotals.totalAdditions;
  const totalDeletions = branchTotals.totalDeletions;

  const localFiles: DaemonGetGitDiffFile[] = [];
  const localTotals = addFilesFromStats(localStats, localFiles);
  let localTotalAdditions = localTotals.totalAdditions;

  const commits = parseLogOutput(logOutput);

  const untrackedFiles = untrackedOutput
    .split('\0')
    .filter((file) => file.trim());

  const untrackedDiffResult = await collectUntracked({
    cwd,
    maxDiffSize: Math.max(
      Math.max(0, maxDiffSize - trackedBranchDiff.length),
      Math.max(0, maxDiffSize - trackedLocalDiff.length),
      Math.max(0, maxDiffSize - trackedUnstagedDiff.length)
    ),
    runGitCommandWithStderr,
    statsOnly,
    untrackedFiles,
  });

  totalAdditions += appendUntrackedFiles({
    files,
    stats: untrackedDiffResult.stats,
    untrackedFiles,
  });
  localTotalAdditions += appendUntrackedFiles({
    files: localFiles,
    stats: untrackedDiffResult.stats,
    untrackedFiles,
  });

  const unstagedFiles: DaemonGetGitDiffFile[] = [];
  let unstagedTotalAdditions = 0;
  let unstagedTotalDeletions = 0;

  if (statsOnly || trackedUnstagedDiff) {
    const unstagedTotals = addFilesFromStats(unstagedStats, unstagedFiles);
    unstagedTotalAdditions += unstagedTotals.totalAdditions;
    unstagedTotalDeletions += unstagedTotals.totalDeletions;
  }

  unstagedTotalAdditions += appendUntrackedFiles({
    files: unstagedFiles,
    stats: untrackedDiffResult.stats,
    untrackedFiles,
  });

  return {
    committedDiff,
    committedFiles,
    committedTotalAdditions: committedTotals.totalAdditions,
    committedTotalDeletions: committedTotals.totalDeletions,
    commits,
    diff: combineDiffsWithLimit({
      primaryDiff: trackedBranchDiff,
      appendedDiff: untrackedDiffResult.diff,
      maxDiffSize,
    }),
    files,
    localDiff: combineDiffsWithLimit({
      primaryDiff: trackedLocalDiff,
      appendedDiff: untrackedDiffResult.diff,
      maxDiffSize,
    }),
    localFiles,
    localTotalAdditions,
    localTotalDeletions: localTotals.totalDeletions,
    totalAdditions,
    totalDeletions,
    unstagedDiff: combineDiffsWithLimit({
      primaryDiff: trackedUnstagedDiff,
      appendedDiff: untrackedDiffResult.diff,
      maxDiffSize,
    }),
    unstagedFiles,
    unstagedTotalAdditions,
    unstagedTotalDeletions,
    refs: { branchMergeBase, upstreamBranch, localDiffRef },
  };
}
