import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { z } from 'zod';

import { logException, logWarn } from '@factory/logging';
import { assertNever } from '@factory/utils/errors';
import { canonicalizeGitlabMergeRequestUrl } from '@factory/utils/git';

import { getRuntimeAuthConfig } from '@/environment';
import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { prepareToolChildProcessEnv } from '@/sandbox/env';
import { PrProvider, PrStatus } from '@/services/enums';
import type { PrState } from '@/services/types';
import { sanitizeHyperlinkUrl } from '@/utils/hyperlinks';

const execFileAsync = promisify(execFile);

/**
 * `gh`/`glab` answer over the network: process spawn, TLS setup and a GraphQL
 * round trip, possibly through a VPN or proxy. Measured warm at ~0.5s, but
 * cold starts on a slow link legitimately take several seconds, and every
 * timeout used to park the indicator in the error state for a full poll
 * cycle (CLI-1498). Local git commands keep the tighter budget.
 */
const COMMAND_TIMEOUT_MS = 3000;
const PROVIDER_COMMAND_TIMEOUT_MS = 10_000;
const COMMAND_MAX_BUFFER = 1024 * 1024;

type PrStateCallback = (state: PrState) => void;

interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /**
   * True when the CLI itself could not be run. Every command here is spawned
   * directly, so `ENOENT` means the binary is absent. Exit 127 (POSIX shell)
   * and 9009 (cmd.exe, locale-independent unlike its localized stderr) mean
   * the same thing one level down: the installed `gh`/`glab` may be a shim
   * whose own target is missing. This is not a lookup failure: a machine
   * without `glab` installed simply has no GitLab answer.
   */
  missingBinary: boolean;
}

function normalizeOutput(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Buffer.isBuffer(value)) return value.toString('utf8').trim();
  return '';
}

const COMMAND_OPTIONS = {
  timeout: COMMAND_TIMEOUT_MS,
  maxBuffer: COMMAND_MAX_BUFFER,
  windowsHide: true,
};

const PROVIDER_COMMAND_OPTIONS = {
  timeout: PROVIDER_COMMAND_TIMEOUT_MS,
  maxBuffer: COMMAND_MAX_BUFFER,
  windowsHide: true,
};

/** Reads one property off an unknown value without asserting its shape. */
function readProperty(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return Reflect.get(value, key);
}

function toCommandResult(error: unknown): CommandResult {
  // A rejected spawn is not guaranteed to be an `ExecException`: it can be any
  // thrown value, so each field is read defensively rather than asserted.
  // `code` is typed as a number upstream, but a spawn that never reached the
  // binary reports the string form instead.
  const code = readProperty(error, 'code');
  return {
    ok: false,
    stdout: normalizeOutput(readProperty(error, 'stdout')),
    stderr: normalizeOutput(readProperty(error, 'stderr')),
    missingBinary: code === 127 || code === 9009 || code === 'ENOENT',
  };
}

/**
 * Runs a binary directly, with no shell. Required wherever an argument comes
 * from outside this process: shell metacharacters in an argv entry are inert,
 * whereas the same characters in a command string are executed.
 */
async function executeArgv(
  cwd: string,
  file: string,
  args: readonly string[],
  options: typeof COMMAND_OPTIONS = COMMAND_OPTIONS
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(file, [...args], {
      cwd,
      env: prepareToolChildProcessEnv({ ...process.env }),
      ...options,
    });
    return {
      ok: true,
      stdout: normalizeOutput(stdout),
      stderr: normalizeOutput(stderr),
      missingBinary: false,
    };
  } catch (error) {
    return toCommandResult(error);
  }
}

/**
 * The fields each provider CLI is asked for. The URL and the identifier are
 * required: a payload missing either cannot describe a PR, and accepting one
 * would surface a hyperlink with no target. The identifier is taken as string
 * or number because both CLIs emit it as a JSON number, and `String()` on an
 * unvalidated value will happily turn `{}` into `"[object Object]"` and report
 * it as the PR number.
 */
const GithubPrSchema = z.object({
  url: z.string(),
  number: z.union([z.string(), z.number()]),
  baseRefName: z.string().optional(),
});

const GitlabMrSchema = z.object({
  web_url: z.string(),
  iid: z.union([z.string(), z.number()]),
  target_branch: z.string().optional(),
});

/**
 * Parses and validates provider CLI stdout. Returns null on malformed JSON or
 * a payload that does not match, both of which mean the lookup could not be
 * answered rather than that no PR exists. Logging is centralized in
 * `runDetection`, where repeated polling failures can be deduplicated.
 */
function parseProviderJson<T>(raw: string, schema: z.ZodType<T>): T | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    return null;
  }
  return result.data;
}

/**
 * Detection re-runs on a timer, so a persistent failure must not emit a line
 * on every poll. Only the transition into the error state is worth logging.
 */
export function shouldLogLookupFailure(previous: PrStatus): boolean {
  return previous !== PrStatus.Error;
}

/**
 * Outcome of asking one provider CLI about the current branch. `absent` means
 * the CLI answered and there is no PR (or the repo is not on that provider);
 * `error` means it could not answer at all.
 */
type PrLookup =
  | { status: 'found'; prUrl: string; prNumber: string; baseBranch: string }
  | { status: 'absent' }
  | { status: 'error' };

/**
 * Messages that mean "asked and answered, there is nothing here". Anything
 * else from a failing lookup is an error: reporting an authentication or
 * connectivity failure as "no PR" hides broken SCM credentials behind a state
 * that looks completely normal.
 *
 * Both providers are always consulted, so the common case is asking one about
 * a repository belonging to the other. Those refusals must read as "absent",
 * otherwise every GitHub-only checkout parks the indicator in an error state
 * and a genuine credential failure becomes indistinguishable from the norm.
 * Verbatim from the pinned CLIs:
 *
 *   glab 1.89.0, GitHub remote: "None of the git remotes configured for this
 *     repository point to a known GitLab host."
 *   glab 1.89.0, no repository: "Fatal: not a git repository (or any of the
 *     parent directories): .git git: exit status 128."
 *   gh 2.95.0, GitLab remote:   "none of the git remotes configured for this
 *     repository point to a known GitHub host."
 *   gh 2.95.0, no repository:   "failed to run git: fatal: not a git
 *     repository (or any of the parent directories): .git"
 *   gh 2.96.0, detached HEAD:   "could not determine current branch: failed
 *     to run git: not on any branch"
 *
 * A detached HEAD has no current branch, so there is no branch PR to find:
 * that is a truthful "absent", not a lookup failure.
 * These match on "known <provider> host" rather than the shared "none of the
 * git remotes" prefix, because `gh` opens a genuine misconfiguration the same
 * way: "none of the git remotes configured for this repository correspond to
 * the GH_HOST environment variable". That one must surface as an error — it is
 * precisely the failure mode a mispinned `GH_HOST` produces.
 */
const NO_PR_PATTERNS: Record<PrProvider, RegExp> = {
  [PrProvider.GitHub]:
    /no pull requests found|no git remotes found|known github host|not a git repository|could not determine current branch|not on any branch/i,
  [PrProvider.GitLab]:
    /no (?:open )?merge request|no git remotes found|not a gitlab repository|known gitlab host|not a git repository|could not determine current branch|not on any branch/i,
};

function classifyFailure(
  provider: PrProvider,
  result: CommandResult
): PrLookup {
  // A CLI that is not installed cannot report on its provider, and on a
  // developer machine without `glab` that is the normal state, not a fault.
  if (result.missingBinary) return { status: 'absent' };
  return NO_PR_PATTERNS[provider].test(result.stderr)
    ? { status: 'absent' }
    : { status: 'error' };
}

async function detectGithubPr(cwd: string): Promise<PrLookup> {
  const result = await executeArgv(
    cwd,
    'gh',
    ['pr', 'view', '--json', 'url,number,baseRefName'],
    PROVIDER_COMMAND_OPTIONS
  );
  if (!result.ok) {
    return classifyFailure(PrProvider.GitHub, result);
  }
  if (!result.stdout) {
    return { status: 'error' };
  }

  const data = parseProviderJson(result.stdout, GithubPrSchema);
  if (!data) {
    return { status: 'error' };
  }

  const sanitizedUrl = sanitizeHyperlinkUrl(data.url);
  if (!sanitizedUrl) {
    return { status: 'error' };
  }

  return {
    status: 'found',
    prUrl: sanitizedUrl,
    prNumber: String(data.number),
    baseBranch: data.baseRefName ?? 'main',
  };
}

async function detectGitlabPr(cwd: string): Promise<PrLookup> {
  // `glab` has no `--json` flag; JSON comes from `--output json`, which emits
  // the full merge request object.
  const result = await executeArgv(
    cwd,
    'glab',
    ['mr', 'view', '--output', 'json'],
    PROVIDER_COMMAND_OPTIONS
  );
  if (!result.ok) {
    return classifyFailure(PrProvider.GitLab, result);
  }
  if (!result.stdout) {
    return { status: 'error' };
  }

  const data = parseProviderJson(result.stdout, GitlabMrSchema);
  if (!data) {
    return { status: 'error' };
  }

  const sanitizedUrl = sanitizeHyperlinkUrl(data.web_url);
  if (!sanitizedUrl) {
    return { status: 'error' };
  }

  const remote = await executeArgv(cwd, 'git', ['remote', 'get-url', 'origin']);

  return {
    status: 'found',
    prUrl: canonicalizeGitlabMergeRequestUrl(
      sanitizedUrl,
      remote.ok ? remote.stdout : null
    ),
    prNumber: String(data.iid),
    baseBranch: data.target_branch ?? 'main',
  };
}

async function getLocalDiffStats(
  cwd: string,
  baseBranch: string
): Promise<{ additions: number; deletions: number }> {
  // `baseBranch` comes from the provider CLI's JSON, and git ref names may
  // legally contain `;`, `|`, `&`, backticks and `$(...)`. Interpolating one
  // into a shell string turns a branch name chosen by whoever opened the pull
  // request into arbitrary command execution, so these run without a shell.
  const mergeBase = await executeArgv(cwd, 'git', [
    'merge-base',
    `origin/${baseBranch}`,
    'HEAD',
  ]);
  const base =
    mergeBase.ok && mergeBase.stdout
      ? mergeBase.stdout
      : `origin/${baseBranch}`;

  const result = await executeArgv(cwd, 'git', ['diff', '--shortstat', base]);
  if (!result.ok || !result.stdout) {
    return { additions: 0, deletions: 0 };
  }

  const insertions = result.stdout.match(/(\d+) insertion/);
  const deletionsMatch = result.stdout.match(/(\d+) deletion/);
  return {
    additions: insertions ? parseInt(insertions[1], 10) : 0,
    deletions: deletionsMatch ? parseInt(deletionsMatch[1], 10) : 0,
  };
}

/**
 * What one detection learned about a directory's branch, before it is
 * published. Kept apart from the service so a detection that has been
 * superseded can be dropped without touching any state.
 */
type PrOutcome =
  | { status: 'found'; state: PrState }
  | { status: 'absent' }
  | { status: 'error'; failed: PrProvider[] };

async function describeFound(
  cwd: string,
  lookup: Extract<PrLookup, { status: 'found' }>,
  provider: PrProvider
): Promise<PrOutcome> {
  const diffStats = await getLocalDiffStats(cwd, lookup.baseBranch);
  return {
    status: 'found',
    state: {
      status: PrStatus.Found,
      prUrl: lookup.prUrl,
      prNumber: lookup.prNumber,
      provider,
      additions: diffStats.additions,
      deletions: diffStats.deletions,
    },
  };
}

async function lookUpPr(cwd: string): Promise<PrOutcome> {
  const github = await detectGithubPr(cwd);
  if (github.status === 'found') {
    return await describeFound(cwd, github, PrProvider.GitHub);
  }

  const gitlab = await detectGitlabPr(cwd);
  if (gitlab.status === 'found') {
    return await describeFound(cwd, gitlab, PrProvider.GitLab);
  }

  // A provider that could not answer must not be reported as "no PR": that
  // is how broken SCM credentials stay invisible.
  const failed = [
    ...(github.status === 'error' ? [PrProvider.GitHub] : []),
    ...(gitlab.status === 'error' ? [PrProvider.GitLab] : []),
  ];
  return failed.length > 0 ? { status: 'error', failed } : { status: 'absent' };
}

/**
 * How long a successful detection remains usable as a stand-in when the
 * provider CLIs stop answering (CLI-1498). A lookup failure used to blank the
 * footer indicator instantly, so a single slow poll hid a PR that had not
 * changed; the failure is still logged, and an authoritative "no PR" answer
 * or a working-directory change still replaces the cached state immediately.
 */
const STALE_FOUND_GRACE_MS = 10 * 60 * 1000;

interface StaleFoundEntry {
  cwd: string;
  foundAt: number;
  state: PrState;
}

class PrService {
  private subscribers = new Set<PrStateCallback>();

  private state: PrState = { status: PrStatus.Idle };

  /** The directory whose branch the published state describes. */
  private stateCwd: string | null = null;

  private pendingDetection: Promise<PrState> | null = null;

  private lastFound: StaleFoundEntry | null = null;

  /**
   * Dedupes the failure log across polls. The published state no longer
   * flips to Error while stale data is shown, so the transition cannot be
   * read off the state anymore.
   */
  private lookupFailing = false;

  getState(): PrState {
    return this.state;
  }

  subscribe(callback: PrStateCallback): () => void {
    this.subscribers.add(callback);
    callback(this.state);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async detect(): Promise<PrState> {
    const cwd = getAgentWorkingDirectory();
    // `gh pr view` hits api.github.com, which is forbidden under airgap.
    if (getRuntimeAuthConfig().airgapEnabled) {
      this.lastFound = null;
      return this.publish({ status: PrStatus.NotFound }, cwd);
    }

    if (this.pendingDetection) {
      return this.pendingDetection;
    }

    // Another directory is another checkout: until detection answers there,
    // the state still describes the previous directory's branch.
    if (cwd !== this.stateCwd) {
      this.publish({ status: PrStatus.Loading }, cwd);
    }
    // Only the newest detection may publish: once `refresh` has superseded
    // it, an answer for a directory the TUI has since left must not land over
    // the one it is in.
    const detection: Promise<PrState> = lookUpPr(cwd)
      .then((outcome) =>
        detection === this.pendingDetection
          ? this.applyOutcome(cwd, outcome)
          : this.state
      )
      .finally(() => {
        if (detection === this.pendingDetection) {
          this.pendingDetection = null;
        }
      });
    this.pendingDetection = detection;
    return detection;
  }

  async refresh(): Promise<PrState> {
    this.pendingDetection = null;
    return await this.detect();
  }

  resetForTesting(): void {
    this.pendingDetection = null;
    this.state = { status: PrStatus.Idle };
    this.stateCwd = null;
    this.lastFound = null;
    this.lookupFailing = false;
    this.subscribers.clear();
  }

  private applyOutcome(cwd: string, outcome: PrOutcome): PrState {
    switch (outcome.status) {
      case 'found':
        this.lastFound = { cwd, foundAt: Date.now(), state: outcome.state };
        this.lookupFailing = false;
        return this.publish(outcome.state, cwd);
      case 'error':
        if (!this.lookupFailing && shouldLogLookupFailure(this.state.status)) {
          logWarn('[PrService] PR lookup failed', {
            // Provider names only. Command output can carry repository and
            // branch names, which must not reach telemetry.
            scmProvider: outcome.failed.join(','),
          });
        }
        this.lookupFailing = true;
        return this.publish(
          this.takeStaleFound(cwd) ?? { status: PrStatus.Error },
          cwd
        );
      case 'absent':
        this.lookupFailing = false;
        // Both providers answered and neither has a PR for this branch: an
        // authoritative absence, so any cached found state is dropped.
        this.lastFound = null;
        return this.publish({ status: PrStatus.NotFound }, cwd);
      default:
        return assertNever(outcome);
    }
  }

  /**
   * Returns the last successful detection when it still describes `cwd` and
   * is within the grace window, else null.
   */
  private takeStaleFound(cwd: string): PrState | null {
    const lastFound = this.lastFound;
    if (!lastFound) return null;
    if (lastFound.cwd !== cwd) return null;
    if (Date.now() - lastFound.foundAt > STALE_FOUND_GRACE_MS) return null;
    return lastFound.state;
  }

  private publish(state: PrState, cwd: string): PrState {
    this.state = state;
    this.stateCwd = cwd;
    this.emitStateChange();
    return state;
  }

  private emitStateChange(): void {
    this.subscribers.forEach((callback) => {
      try {
        callback(this.state);
      } catch (error) {
        logException(error, '[PrService] Subscriber callback failed');
      }
    });
  }
}

let prServiceInstance: PrService | null = null;
const prServiceDescriptor = createAgentServiceDescriptor({
  name: 'PrService',
  lifecycle: 'cwd',
  create: () => {
    const service = new PrService();
    void service.detect();
    return service;
  },
  dispose: (service: PrService) => {
    service.resetForTesting();
  },
});

/**
 * Re-detects after the process changes directory. Scoped services need no
 * call: their `cwd` lifecycle recreates them. A service nothing has asked for
 * stays unstarted, so no provider CLI is spawned for it.
 */
export function refreshPrServiceIfStarted(): void {
  void prServiceInstance?.refresh();
}

export function getPrService(): PrService {
  const scoped = getAgentScopedService(prServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!prServiceInstance) {
    prServiceInstance = new PrService();
    void prServiceInstance.detect();
  }
  return prServiceInstance;
}
