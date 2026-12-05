import { GitProvider, parsePullRequestRemote } from '@factory/utils/git';
import { dequoteShellWord } from '@factory/utils/shell';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  getConfiguredRemoteUrl,
  getCurrentBranch,
} from '@/services/git-operations';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import {
  git,
  scopeGitCommits,
} from '@/tools/executors/client/shell/git-scope-planner';
import type { ScopedGitPush } from '@/tools/executors/client/shell/types';

const MAX_RECORDED_BRANCHES = 2000;
const recordedBranches = new Set<string>();

// Standard git commit summary line:
// "[branch abc1234] message", "[branch (root-commit) abc1234] message",
// "[detached HEAD abc1234] message", "[detached HEAD (root-commit) abc1234] message".
const GIT_COMMIT_REPORT_PATTERN =
  /^\[(detached HEAD|[^\s\]]+)(?:\s+\(root-commit\))?\s+([a-f0-9]{7,40})\]/gim;

interface GitRepoContext {
  host?: string;
  repo?: string;
  branch?: string;
}

interface GitCommitReport {
  hash: string;
  branch?: string;
}

function rememberBranch(key: string): boolean {
  if (recordedBranches.has(key)) return false;
  if (recordedBranches.size >= MAX_RECORDED_BRANCHES) {
    const oldest = recordedBranches.values().next().value;
    if (oldest !== undefined) recordedBranches.delete(oldest);
  }
  recordedBranches.add(key);
  return true;
}

function parseGitCommitReports(output: string): GitCommitReport[] {
  const reports: GitCommitReport[] = [];
  for (const match of output.matchAll(GIT_COMMIT_REPORT_PATTERN)) {
    const rawBranch = match[1];
    const hash = match[2];
    const branch =
      rawBranch.toLowerCase() === 'detached head' || rawBranch === 'HEAD'
        ? undefined
        : rawBranch;
    reports.push({ hash, ...(branch && { branch }) });
  }
  return reports;
}

function isGitCommitDryRun(args: readonly string[]): boolean {
  for (const arg of args.map(dequoteShellWord)) {
    if (arg === '--') return false;
    if (arg === '--dry-run') return true;
  }
  return false;
}

async function resolveGitRepoContext(): Promise<GitRepoContext> {
  const [remoteResult, branchResult] = await Promise.allSettled([
    getConfiguredRemoteUrl(),
    getCurrentBranch(),
  ]);
  const parsedRemote =
    remoteResult.status === 'fulfilled'
      ? parsePullRequestRemote(remoteResult.value, GitProvider.GitLab)
      : null;
  const rawBranch =
    branchResult.status === 'fulfilled' ? branchResult.value.trim() : '';
  const branch = rawBranch && rawBranch !== 'HEAD' ? rawBranch : undefined;

  return {
    ...(parsedRemote && {
      host: parsedRemote.host,
      repo: parsedRemote.repositoryPath,
    }),
    ...(branch && { branch }),
  };
}

async function resolveRemoteForScope(
  scope: Pick<ScopedGitPush, 'cwd' | 'gitArgs'> | undefined,
  agentCwd: string
): Promise<{ host: string; repo: string } | null> {
  if (!scope) return null;
  let remoteUrl: string;
  if (scope.cwd !== agentCwd || (scope.gitArgs?.length ?? 0) > 0) {
    remoteUrl = await git(['config', '--get', 'remote.origin.url'], scope);
  } else {
    try {
      remoteUrl = await getConfiguredRemoteUrl();
    } catch {
      return null;
    }
  }
  if (!remoteUrl) return null;
  const parsed = parsePullRequestRemote(remoteUrl, GitProvider.GitLab);
  return parsed ? { host: parsed.host, repo: parsed.repositoryPath } : null;
}

function attributeCommitReports(
  reports: readonly GitCommitReport[],
  commits: readonly ScopedGitPush[]
): Array<{ report: GitCommitReport; commit?: ScopedGitPush }> {
  const boundedReports = reports.slice(0, commits.length);
  if (boundedReports.length === commits.length) {
    return boundedReports.map((report, index) => ({
      report,
      commit: commits[index],
    }));
  }
  const uniqueScopes = new Set(
    commits.map(({ cwd, gitArgs }) => JSON.stringify([cwd, gitArgs ?? []]))
  );
  const sharedCommit = uniqueScopes.size === 1 ? commits[0] : undefined;
  return boundedReports.map((report) => ({ report, commit: sharedCommit }));
}

/**
 * Emit a deduplicated `droid.git.branch` datapoint once per
 * `(sessionId, host, repo, branch)` so sessions editing or pushing a branch
 * can be deterministically joined to its PR/MR.
 */
export async function recordSessionGitBranch(
  sessionId: string | undefined,
  explicit?: { host: string; repo: string; branch: string }
): Promise<void> {
  if (!sessionId) return;
  const { host, repo, branch } = explicit ?? (await resolveGitRepoContext());
  if (!host || !repo || !branch || branch === 'HEAD') return;

  if (!rememberBranch(`${sessionId}\0${host}\0${repo}\0${branch}`)) return;

  CustomerMetrics.addToCounter(MetricName.GIT_BRANCH, 1, {
    [AttributeName.SESSION_ID]: sessionId,
    [AttributeName.REPO_HOST]: host,
    [AttributeName.REPO_NAME]: repo,
    [AttributeName.GIT_BRANCH]: branch,
  });
}

/**
 * Track git commit operations for customer telemetry.
 * Resolves each commit's repository from the invocation scope (`-C`, `cd`) and
 * its branch from git's commit summary line so dry runs, skipped commands, and
 * subsequent branch switches are not misattributed.
 */
export async function trackGitOperations(
  command: string,
  output: string,
  exitCode: number,
  sessionId?: string,
  cwd?: string
): Promise<void> {
  if (exitCode !== 0) return;
  if (!/\bcommit\b/i.test(command)) return;

  const reports = parseGitCommitReports(output);
  if (reports.length === 0) return;

  const agentCwd = getAgentWorkingDirectory();
  const commits = (await scopeGitCommits(command, cwd ?? agentCwd)).filter(
    (commit) => !isGitCommitDryRun(commit.args)
  );
  if (commits.length === 0) return;

  for (const { report, commit } of attributeCommitReports(reports, commits)) {
    const remote = await resolveRemoteForScope(commit, agentCwd);
    const branch = report.branch;

    CustomerMetrics.addToCounter(MetricName.GIT_COMMITS, 1, {
      ...(sessionId && { [AttributeName.SESSION_ID]: sessionId }),
      [AttributeName.COMMIT_HASH]: report.hash,
      ...(remote && {
        [AttributeName.REPO_HOST]: remote.host,
        [AttributeName.REPO_NAME]: remote.repo,
      }),
      ...(branch && { [AttributeName.GIT_BRANCH]: branch }),
    });

    if (remote && branch) {
      await recordSessionGitBranch(sessionId, {
        host: remote.host,
        repo: remote.repo,
        branch,
      });
    }
  }
}
