import { PR_AUTOFIX_BRANCH_BASE_REPOSITORY_LIMIT } from '@factory/common/api/pr-autofix';
import {
  SessionArtifactAction,
  SessionArtifactSource,
} from '@factory/droid-sdk-core/protocol/session';
import { logWarn } from '@factory/logging';
import { GitProvider, parsePullRequestRemote } from '@factory/utils/git';
import { createSessionArtifact } from '@factory/utils/sessionArtifacts';
import { dequoteShellWord } from '@factory/utils/shell';

import { getCloudSyncService } from '@/services/CloudSyncService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  git,
  scopeGitSubcommand,
} from '@/tools/executors/client/shell/git-scope-planner';
import type { ScopedGitPush } from '@/tools/executors/client/shell/types';
import { recordSessionGitBranch } from '@/tools/executors/client/trackGitOperations';

import type { SessionArtifact } from '@factory/droid-sdk-core/protocol/session';

const WEB_PROTOCOLS: ReadonlySet<string> = new Set(['https:', 'http:']);
// `origin\thttps://github.com/acme/widgets.git (push)`
const GIT_REMOTE_LINE_PATTERN = /^\S+\t(\S+) \((?:fetch|push)\)$/;
// A branch's PR can open, close, or be replaced, so its answer is asked
// again once this long has passed.
const BRANCH_LOOKUP_RECHECK_MS = 5 * 60 * 1000;
const GIT_PUSH_DRY_RUN_OPTION = '--dry-run';
// Git accepts any unambiguous prefix of a long option; `--d` is ambiguous.
const GIT_PUSH_DRY_RUN_MIN_PREFIX = 4;
// Git starts its report of each remote a push reached with `To <url>`, then
// prints one line per ref.
const GIT_PUSH_DESTINATION_PATTERN = /^To (\S+)\s*$/;
const GIT_PUSH_REF_LINE_PATTERN = /^(?: [*+ !=-] |[*+ !=-]\t)/;
// A branch it updated: ` * [new branch]  a -> a`, `   1a2b3c4..5d6e7f8  a -> a`,
// ` + 1a2b3c4...5d6e7f8 a -> a (forced update)`. Git shortens `refs/heads/`
// away and spells out any other namespace.
const GIT_PUSH_UPDATED_BRANCH_PATTERN =
  /^ [*+ ] (?:\[new branch\]|[0-9a-f]{4,}\.\.\.?[0-9a-f]{4,}) +\S+ -> (\S+)/;
// The same with `--porcelain`: `*\trefs/heads/a:refs/heads/a\t[new branch]`.
const GIT_PUSH_PORCELAIN_UPDATED_BRANCH_PATTERN =
  /^[*+ ]\t[^\t]*:refs\/heads\/([^\t]+)\t/;

interface BranchLookup {
  prUrls: Promise<string[]>;
  startedAt: number;
}

/** Recent lookups by session, repository, and branch, so repeated pushes ask once. */
const branchLookups = new Map<string, BranchLookup>();

/** One remote's report in a push's output. */
interface GitPushReport {
  /** The remote's URL, as git printed it after `To`. */
  remoteUrl: string;
  /** The remote branches git reported updating, without `refs/heads/`. */
  branches: string[];
}

/**
 * Each remote report in a command's output, in order. Read from git's own
 * report rather than the command line, so the remote, branch, and outcome
 * are git's: deleted, rejected, up-to-date, and tag refs count for none.
 */
function parseGitPushReports(text: string): GitPushReport[] {
  const reports: GitPushReport[] = [];
  let remoteUrl: string | undefined;
  let report: GitPushReport | undefined;
  for (const line of text.split('\n')) {
    const destination = GIT_PUSH_DESTINATION_PATTERN.exec(line);
    if (destination) {
      remoteUrl = destination[1];
      report = undefined;
      continue;
    }
    if (remoteUrl === undefined) continue;
    // Git prints a remote's ref lines together, right after its `To`.
    if (!GIT_PUSH_REF_LINE_PATTERN.test(line)) {
      remoteUrl = undefined;
      continue;
    }
    if (!report) {
      report = { remoteUrl, branches: [] };
      reports.push(report);
    }
    const porcelain = GIT_PUSH_PORCELAIN_UPDATED_BRANCH_PATTERN.exec(line);
    const human = GIT_PUSH_UPDATED_BRANCH_PATTERN.exec(line)?.[1];
    const branch =
      porcelain?.[1] ?? (human?.startsWith('refs/') ? undefined : human);
    if (branch) report.branches.push(branch);
  }
  return reports;
}

/** Whether a push only rehearses: `--dry-run`, a prefix of it, or `-n`. */
function isGitPushDryRun({ args }: ScopedGitPush): boolean {
  for (const arg of args.map(dequoteShellWord)) {
    if (arg === '--') return false;
    if (arg.startsWith('--')) {
      const [name] = arg.split('=', 1);
      if (
        name.length >= GIT_PUSH_DRY_RUN_MIN_PREFIX &&
        GIT_PUSH_DRY_RUN_OPTION.startsWith(name)
      ) {
        return true;
      }
    } else if (arg.startsWith('-')) {
      // `-o` takes the rest of its word as its value.
      const flags = arg.slice(1);
      const valueAt = flags.indexOf('o');
      if ((valueAt === -1 ? flags : flags.slice(0, valueAt)).includes('n')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The reports that name updates a push made, each with the push that printed
 * it when that is known. Git prints one report per push that reached its
 * remote, in the order the pushes ran, so with as many reports as pushes the
 * n-th report is the n-th push's, and a dry run's is dropped. Otherwise some
 * push printed none, as one that failed first or ran quietly does, and the
 * reports cannot be told apart: they count only when no push was a dry run,
 * whose report names updates it never made.
 */
function attributeReports(
  reports: readonly GitPushReport[],
  pushes: readonly ScopedGitPush[]
): { report: GitPushReport; push?: ScopedGitPush }[] {
  if (pushes.length === 0) return [];
  if (reports.length === pushes.length) {
    return reports.flatMap((report, index) =>
      isGitPushDryRun(pushes[index]) ? [] : [{ report, push: pushes[index] }]
    );
  }
  return pushes.some(isGitPushDryRun)
    ? []
    : reports.map((report) => ({ report }));
}

/**
 * The web URL of the repository a remote URL points at. A host that does not
 * name its provider is read as GitLab, whose instances the backend matches
 * against the org's own; github.com always reads as GitHub. An HTTP(S)
 * remote keeps its scheme and port, which are the web server's, and drops
 * its credentials; an SSH remote's port is not the web server's.
 */
function repositoryWebUrl(remoteUrl: string): string | undefined {
  const remote = parsePullRequestRemote(remoteUrl, GitProvider.GitLab);
  if (!remote) return undefined;
  const url = URL.canParse(remoteUrl) ? new URL(remoteUrl) : undefined;
  const origin =
    url && WEB_PROTOCOLS.has(url.protocol)
      ? url.origin.toLowerCase()
      : `https://${remote.host}`;
  return `${origin}/${remote.repositoryPath}`;
}

/** The web URLs of the remotes of the repository a push ran against, in git's order. */
async function readRemoteWebUrls(push: ScopedGitPush): Promise<string[]> {
  const lines = (await git(['remote', '-v'], push)).split('\n');
  const urls = lines.flatMap((line) => {
    const remoteUrl = GIT_REMOTE_LINE_PATTERN.exec(line)?.[1];
    const webUrl = remoteUrl && repositoryWebUrl(remoteUrl);
    return webUrl ? [webUrl] : [];
  });
  return [...new Set(urls)];
}

/** The open PRs a pushed branch heads, asking the backend at most once per branch per recheck interval. */
function findBranchPullRequests(
  sessionId: string,
  repositoryUrl: string,
  branch: string,
  readBaseRepositoryUrls: () => Promise<string[]>
): Promise<string[]> {
  const now = Date.now();
  for (const [key, lookup] of branchLookups) {
    if (now - lookup.startedAt >= BRANCH_LOOKUP_RECHECK_MS) {
      branchLookups.delete(key);
    }
  }
  const key = JSON.stringify([sessionId, repositoryUrl, branch]);
  const previous = branchLookups.get(key);
  if (previous) return previous.prUrls;
  // Held from the moment it starts, so a push reported while it is asked
  // shares the answer rather than asking again.
  const lookup: BranchLookup = {
    startedAt: now,
    prUrls: readBaseRepositoryUrls().then((baseRepositoryUrls) =>
      getCloudSyncService().findPrAutofixBranchPullRequests(
        { sessionId, repositoryUrl, branch, baseRepositoryUrls },
        { consent: getSettingsService().getCloudSessionSyncConsent() }
      )
    ),
  };
  branchLookups.set(key, lookup);
  return lookup.prUrls;
}

/**
 * Records branches pushed by any session for telemetry and, for mission agents
 * eligible for PR auto-fix, looks up and subscribes the open PRs those pushes
 * updated. The branches are read from git's report in the command's output. A
 * PR from a fork's branch is opened in another repository, which the backend
 * also searches: the other remotes of the repository the push ran against.
 * Never rejects: artifact tracking must not affect the tool result.
 */
export async function recordGitPushes({
  sessionId,
  command,
  text,
  cwd,
  toolCallId,
}: {
  sessionId: string;
  command: string;
  /** The command's output. */
  text: string;
  /** The directory the command started in. */
  cwd: string;
  toolCallId?: string;
}): Promise<void> {
  try {
    if (!command.includes('push')) return;
    const reports = parseGitPushReports(text);
    if (!reports.some((report) => report.branches.length > 0)) {
      return;
    }
    const pushes = await scopeGitSubcommand('push', command, cwd);
    const attributed = attributeReports(reports, pushes);
    for (const { report } of attributed) {
      const remote = parsePullRequestRemote(
        report.remoteUrl,
        GitProvider.GitLab
      );
      if (!remote) continue;
      for (const branch of report.branches) {
        void recordSessionGitBranch(sessionId, {
          host: remote.host,
          repo: remote.repositoryPath,
          branch,
        });
      }
    }
    if (!getSessionService().canSubscribeWrittenPullRequests(sessionId)) {
      return;
    }
    const remoteWebUrls = new Map<string, Promise<string[]>>();
    const readBaseRepositoryUrls = async (
      repositoryUrl: string,
      candidates: readonly ScopedGitPush[]
    ) => {
      for (const push of candidates) {
        const key = JSON.stringify([push.cwd, push.gitArgs ?? []]);
        let urls = remoteWebUrls.get(key);
        if (!urls) {
          urls = readRemoteWebUrls(push);
          remoteWebUrls.set(key, urls);
        }
        const remotes = await urls;
        if (remotes.includes(repositoryUrl)) {
          return remotes
            .filter((url) => url !== repositoryUrl)
            .slice(0, PR_AUTOFIX_BRANCH_BASE_REPOSITORY_LIMIT);
        }
      }
      return [];
    };
    const lookups = attributed.flatMap(({ report, push }) => {
      const repositoryUrl = repositoryWebUrl(report.remoteUrl);
      if (!repositoryUrl) return [];
      return report.branches.map((branch) =>
        findBranchPullRequests(sessionId, repositoryUrl, branch, () =>
          readBaseRepositoryUrls(repositoryUrl, push ? [push] : pushes)
        )
      );
    });
    const prUrls = new Set((await Promise.all(lookups)).flat());
    const createdAt = new Date().toISOString();
    const artifacts = [...prUrls].flatMap((url): SessionArtifact[] => {
      const artifact = createSessionArtifact({
        url,
        action: SessionArtifactAction.Update,
        source: SessionArtifactSource.Tool,
        toolCallId,
        createdAt,
      });
      return artifact ? [artifact] : [];
    });
    if (artifacts.length === 0) return;
    getSessionService().recordSessionArtifacts(sessionId, artifacts, {
      subscribePullRequests: true,
    });
  } catch (error) {
    logWarn('Failed to record pull requests a push updated', {
      cause: error,
      sessionId,
    });
  }
}
