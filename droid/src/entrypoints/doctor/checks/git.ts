/**
 * Checks of git and the repository doctor runs in. While the folder still
 * needs a trust decision, no git command runs at all: repository config can
 * start programs (fsmonitor, filters, hooks), and the git on PATH may itself
 * be a file in the project.
 */
import path from 'path';

import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import { logWarn } from '@factory/logging';
import {
  DiagnosticStatus,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import {
  isFactoryManagedWorktreePath,
  normalizeWorktreePath,
} from '@factory/runtime/git';

import {
  commandFailureReason,
  commandPathCandidates,
  formatDuration,
  untrustedFolderReason,
  versionFromOutput,
} from '@/entrypoints/doctor/checks/installation';
import {
  GIT_STATUS_SLOW_MS,
  GIT_UNTRACKED_FILES_WARN,
} from '@/entrypoints/doctor/constants';
import { DoctorCategory } from '@/entrypoints/doctor/enums';
import type { ProbeTimeout } from '@/entrypoints/doctor/errors';
import { failAfter, toMillis, withDuration } from '@/entrypoints/doctor/probe';
import {
  DoctorHost,
  GitProbe,
  InstallationProbe,
} from '@/entrypoints/doctor/services';
import type {
  CommandOutputFold,
  StatusCounts,
  WorktreeListing,
} from '@/entrypoints/doctor/types';

const BINARY = { id: 'git.binary', label: 'Git' } as const;
const REPO = { id: 'git.repo', label: 'Git repo' } as const;
const STATUS = { id: 'git.status', label: 'Git status' } as const;

type GitCheck = typeof BINARY | typeof REPO | typeof STATUS;

function row(
  check: GitCheck,
  status: DiagnosticStatus,
  detail: string,
  data?: DiagnosticResult['data']
): DiagnosticResult {
  return {
    category: DoctorCategory.Git,
    id: check.id,
    label: check.label,
    status,
    detail,
    data,
  };
}

/** What the repository rows show when they don't run. */
function notChecked(reason: string): DiagnosticResult[] {
  return [REPO, STATUS].map((check) =>
    row(check, DiagnosticStatus.Skip, reason)
  );
}

/** `git version 2.43.0` becomes `git 2.43.0`; other output is kept as is. */
function gitVersion(output: string): string | undefined {
  const line = versionFromOutput(output);
  return line?.replace(/^git version /, 'git ');
}

/**
 * The first `git` on PATH. Only absolute PATH entries count: a relative one
 * resolves inside the current folder, which may not be trusted.
 */
const locateGit = Effect.fn('locateGit')(function* () {
  const host = yield* DoctorHost;
  const { platform } = yield* host.info;
  const env = yield* host.env;
  const probe = yield* InstallationProbe;
  const paths = platform === 'win32' ? path.win32 : path.posix;

  // Without a shell, Node starts only `git.exe` on Windows, never `git.cmd`.
  const candidates = commandPathCandidates(env.PATH, platform, [
    platform === 'win32' ? 'git.exe' : 'git',
  ]).filter((candidate) => paths.isAbsolute(candidate));

  for (const candidate of candidates) {
    const lookup = yield* probe
      .executableRealPath(candidate)
      .pipe(Effect.result);
    if (Result.isFailure(lookup)) {
      logWarn('[doctor] Could not check a git on PATH', {
        code: lookup.failure.code,
      });
      continue;
    }
    if (lookup.success !== undefined) return candidate;
  }
  return undefined;
});

/** `git --version` from the file system root; never from the project. */
const checkGitBinary = Effect.fn('checkGitBinary')(function* (
  git: string,
  ctx: DiagnosticContext
) {
  const { platform, factoryDir } = yield* (yield* DoctorHost).info;
  const neutralDir = (platform === 'win32' ? path.win32 : path.posix).parse(
    factoryDir
  ).root;
  const broken = (reason: string) =>
    row(BINARY, DiagnosticStatus.Warn, `${git}: ${reason}`, { path: git });

  return yield* (yield* GitProbe)
    .run(git, ['--version'], { cwd: neutralDir, timeoutMs: ctx.timeoutMs })
    .pipe(
      failAfter(ctx.timeoutMs, BINARY.label),
      Effect.map((output) => {
        const version = gitVersion(output);
        return version === undefined
          ? broken('no version in output')
          : row(BINARY, DiagnosticStatus.Pass, `${version} (${git})`, {
              path: git,
              version,
            });
      }),
      Effect.catchTags({
        GitCommandError: ({ cause }) =>
          Effect.succeed(broken(commandFailureReason(cause, ctx.timeoutMs))),
        ProbeTimeout: (timeout) =>
          Effect.succeed(broken(commandFailureReason(timeout, ctx.timeoutMs))),
      })
    );
});

/** Folds `git worktree list --porcelain -z` into counts and the current worktree. */
export function worktreeListingFold(
  toplevel: string,
  factoryRoot: string
): CommandOutputFold<WorktreeListing> {
  const currentKey = normalizeWorktreePath(toplevel);
  return {
    // NUL, since a worktree path may hold a newline.
    separator: '\0',
    initial: { total: 0, factory: 0, inCurrent: false },
    step: (state, line) => {
      if (line.startsWith('worktree ')) {
        const worktree = line.slice('worktree '.length);
        const factory = isFactoryManagedWorktreePath(worktree, factoryRoot);
        const inCurrent = normalizeWorktreePath(worktree) === currentKey;
        return {
          total: state.total + 1,
          factory: state.factory + (factory ? 1 : 0),
          inCurrent,
          current: inCurrent
            ? { main: state.total === 0, factory }
            : state.current,
        };
      }
      if (!state.inCurrent || state.current === undefined) return state;
      if (line.startsWith('branch '))
        return {
          ...state,
          current: {
            ...state.current,
            branch: line.slice('branch '.length).replace(/^refs\/heads\//, ''),
          },
        };
      if (line === 'detached')
        return { ...state, current: { ...state.current, detached: true } };
      return state;
    },
  };
}

function countLabel(count: number, noun: string): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
}

function describeWorktree(current: WorktreeListing['current']): string {
  if (current === undefined) return 'worktree not listed';
  const kind = current.main
    ? 'main worktree'
    : current.factory
      ? 'Factory worktree'
      : 'linked worktree';
  if (current.branch !== undefined) return `${kind} on ${current.branch}`;
  return current.detached ? `${kind}, detached HEAD` : kind;
}

/**
 * A path git prints on its own line, kept exactly: a folder name may end in
 * spaces, which collected (trimmed) output would drop.
 */
const printedPathFold: CommandOutputFold<string> = {
  // No path holds a NUL, so the whole output is one record.
  separator: '\0',
  initial: '',
  step: (_, output) => output.replace(/\r?\n$/, ''),
};

/** The current worktree, and how many of the repository's worktrees Factory made. */
const checkRepo = Effect.fn('checkRepo')(function* (
  git: string,
  cwd: string,
  ctx: DiagnosticContext
) {
  const probe = yield* GitProbe;
  const options = { cwd, timeoutMs: ctx.timeoutMs };
  const toplevel = yield* probe.fold(
    git,
    ['rev-parse', '--show-toplevel'],
    printedPathFold,
    options
  );
  const factoryRoot = yield* probe.factoryWorktreesRoot;
  const listing = yield* probe.fold(
    git,
    ['worktree', 'list', '--porcelain', '-z'],
    worktreeListingFold(toplevel, factoryRoot),
    options
  );

  return row(
    REPO,
    DiagnosticStatus.Pass,
    `${describeWorktree(listing.current)}; ${countLabel(listing.factory, 'Factory worktree')}`,
    {
      root: toplevel,
      worktree: describeWorktree(listing.current),
      worktrees: listing.total,
      'Factory worktrees': listing.factory,
      'Factory worktree folder': factoryRoot,
    }
  );
});

/** Counts `git status --porcelain -z` records; renames are off, so one path each. */
export function statusCountFold(): CommandOutputFold<StatusCounts> {
  return {
    separator: '\0',
    initial: { changed: 0, untracked: 0 },
    step: (counts, record) => {
      if (record === '') return counts;
      return record.startsWith('??')
        ? { ...counts, untracked: counts.untracked + 1 }
        : { ...counts, changed: counts.changed + 1 };
    },
  };
}

/** How long `git status` takes, as a session's tools see it, and what it finds. */
const checkStatus = Effect.fn('checkStatus')(function* (
  git: string,
  cwd: string,
  ctx: DiagnosticContext
) {
  const [elapsed, counts] = yield* (yield* GitProbe)
    .fold(
      git,
      [
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--no-renames',
      ],
      statusCountFold(),
      { cwd, timeoutMs: ctx.timeoutMs }
    )
    .pipe(failAfter(ctx.timeoutMs, STATUS.label), Effect.timed);
  const ms = toMillis(elapsed);
  const slow = ms > GIT_STATUS_SLOW_MS;
  const untrackedFiles = countLabel(counts.untracked, 'untracked file');
  const data = { ms, changed: counts.changed, untracked: counts.untracked };

  if (!slow && counts.untracked <= GIT_UNTRACKED_FILES_WARN) {
    return row(
      STATUS,
      DiagnosticStatus.Pass,
      `${formatDuration(ms)}, ${counts.changed.toLocaleString('en-US')} changed, ${untrackedFiles}`,
      data
    );
  }

  const causes: string[] = [];
  if (slow) causes.push(formatDuration(ms));
  if (counts.untracked > GIT_UNTRACKED_FILES_WARN) causes.push(untrackedFiles);

  return row(STATUS, DiagnosticStatus.Warn, causes.join(', '), data);
});

export const runGitChecks = Effect.fn('runGitChecks')(function* (
  ctx: DiagnosticContext
) {
  const warn = (check: GitCheck, detail: string) =>
    Effect.succeed(row(check, DiagnosticStatus.Warn, detail));
  const timedOut = (check: GitCheck) => (timeout: ProbeTimeout) =>
    warn(check, commandFailureReason(timeout, ctx.timeoutMs));

  const located = yield* locateGit().pipe(
    failAfter(ctx.timeoutMs, BINARY.label),
    Effect.result
  );
  if (Result.isFailure(located))
    return [
      row(
        BINARY,
        DiagnosticStatus.Warn,
        commandFailureReason(located.failure, ctx.timeoutMs)
      ),
      ...notChecked('not checked: git not found'),
    ];
  const git = located.success;
  if (git === undefined)
    return [
      row(BINARY, DiagnosticStatus.Skip, 'not found'),
      ...notChecked('not checked: git not found'),
    ];

  // Settings can stall on a slow disk; fail closed rather than wait.
  const untrusted = yield* untrustedFolderReason().pipe(
    failAfter(ctx.timeoutMs, BINARY.label),
    Effect.catchTag('ProbeTimeout', () =>
      Effect.succeed('folder trust unknown')
    )
  );
  if (untrusted !== undefined)
    return [
      row(
        BINARY,
        DiagnosticStatus.Pass,
        `${git} (version not checked: ${untrusted})`,
        { path: git }
      ),
      ...notChecked(`not checked: ${untrusted}`),
    ];

  const binary = yield* withDuration(checkGitBinary(git, ctx));
  if (binary.status !== DiagnosticStatus.Pass)
    return [binary, ...notChecked('not checked: git not working')];

  const { cwd } = yield* (yield* DoctorHost).info;
  const root = yield* (yield* GitProbe).repoRoot(cwd).pipe(
    failAfter(ctx.timeoutMs, REPO.label),
    Effect.catchTags({
      FileReadError: ({ code }) => Effect.fail(code ?? 'unknown error'),
      ProbeTimeout: (timeout) =>
        Effect.fail(commandFailureReason(timeout, ctx.timeoutMs)),
    }),
    Effect.result
  );
  if (Result.isFailure(root))
    return [binary, ...notChecked(`couldn't check: ${root.failure}`)];
  if (root.success === undefined) return [binary, ...notChecked('not a repo')];

  const rows = yield* Effect.all(
    [
      checkRepo(git, cwd, ctx).pipe(
        failAfter(ctx.timeoutMs, REPO.label),
        Effect.catchTags({
          GitCommandError: ({ command, cause }) =>
            warn(
              REPO,
              `git ${command}: ${commandFailureReason(cause, ctx.timeoutMs)}`
            ),
          ProbeTimeout: timedOut(REPO),
          FileReadError: ({ path: file, code }) =>
            warn(REPO, `couldn't read ${file} (${code ?? 'unknown error'})`),
          SettingsInitializationError: ({ cause }) =>
            Effect.sync(() =>
              logWarn('[doctor] Settings did not load for the git check', {
                cause,
              })
            ).pipe(Effect.andThen(warn(REPO, "couldn't load settings"))),
        }),
        withDuration
      ),
      checkStatus(git, cwd, ctx).pipe(
        Effect.catchTags({
          GitCommandError: ({ cause }) =>
            warn(STATUS, commandFailureReason(cause, ctx.timeoutMs)),
          ProbeTimeout: timedOut(STATUS),
        }),
        withDuration
      ),
    ],
    { concurrency: 'unbounded' }
  );
  return [binary, ...rows];
});
