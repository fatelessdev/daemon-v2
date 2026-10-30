import { execFile } from 'child_process';
import { realpathSync } from 'fs';
import { promisify } from 'util';

import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { findChildGitRepos, findGitRoot } from '@factory/runtime/shell';
import { sanitizeGitRemoteUrl } from '@factory/utils/agentReadiness';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { CommandContext } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { prepareToolChildProcessEnv } from '@/sandbox/env';

const execFileAsync = promisify(execFile);

// A cold git start on Windows (antivirus scanning, slow disks) can take
// several seconds.
const GIT_REMOTE_TIMEOUT_MS = 15_000;

function buildGitEnv(): NodeJS.ProcessEnv {
  const env = prepareToolChildProcessEnv({ ...process.env });
  if (process.platform !== 'win32') {
    return env;
  }
  // Windows env names are case-insensitive, but Node picks one of duplicate
  // PATH/Path keys when spawning, which can hide git. Keep a single entry.
  const pathKeys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH');
  const pathValue = pathKeys.map((k) => env[k]).find((v) => v);
  for (const key of pathKeys) delete env[key];
  if (pathValue) env.Path = pathValue;
  return env;
}

// git discovers the repository from the physical working directory, so a
// symlinked directory must be resolved before walking up to find `.git`.
function resolvePhysicalWorkingDirectory(): string {
  const cwd = getAgentWorkingDirectory();
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

function classifyGitRemoteError(
  error: unknown
): 'gitNotFound' | 'gitTimedOut' | 'noGitRemote' {
  if (getErrorCode(error) === 'ENOENT') {
    return 'gitNotFound';
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'killed' in error &&
    error.killed === true
  ) {
    return 'gitTimedOut';
  }
  return 'noGitRemote';
}

interface ResolvedGitRepo {
  repoUrl: string;
  repoRoot: string;
  /**
   * The session's working directory is not inside the repository; it was
   * the only one found in the folders below it.
   */
  isBelowWorkingDirectory: boolean;
}

export async function resolveGitRepoUrlOrNotify(
  addEphemeralSystemMessage: CommandContext['addEphemeralSystemMessage']
): Promise<ResolvedGitRepo | null> {
  const t = getI18n().t;
  const notify = (key: string, options?: Record<string, string>) => {
    addEphemeralSystemMessage(t(key, options), {
      messageType: MessageType.SystemNotification,
      visibility: MessageVisibility.UserOnly,
    });
  };

  // Filesystem discovery instead of `git rev-parse`, so a git binary that the
  // host process cannot spawn is not misreported as "not a repository".
  const workingDirectory = resolvePhysicalWorkingDirectory();
  let gitRoot = findGitRoot(workingDirectory);
  let isBelowWorkingDirectory = false;
  if (!gitRoot) {
    const childRepos = findChildGitRepos(workingDirectory);
    const [childRepo] = childRepos;
    if (!childRepo) {
      notify('commands:readiness.notInGitRepo');
      return null;
    }
    if (childRepos.length > 1) {
      notify('commands:readiness.multipleChildRepos', {
        paths: childRepos.map((repo) => `- ${repo}`).join('\n'),
      });
      return null;
    }
    gitRoot = childRepo;
    isBelowWorkingDirectory = true;
    notify('commands:readiness.usingChildRepo', { path: gitRoot });
  }

  let repoUrl: string;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['remote', 'get-url', 'origin'],
      {
        cwd: gitRoot,
        env: buildGitEnv(),
        timeout: GIT_REMOTE_TIMEOUT_MS,
        windowsHide: true,
      }
    );
    repoUrl = sanitizeGitRemoteUrl(stdout.trim());
  } catch (error) {
    const reason = classifyGitRemoteError(error);
    // The thrown value carries git stderr and paths, so only a bounded
    // category of the failure is logged.
    logWarn('[readiness] Failed to resolve git remote URL', {
      reason,
      errnoCode: getErrorCode(error),
      exitCode:
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        typeof error.code === 'number'
          ? error.code
          : undefined,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    notify(`commands:readiness.${reason}`);
    return null;
  }

  if (!repoUrl) {
    notify('commands:readiness.emptyRemoteUrl');
    return null;
  }

  return { repoUrl, repoRoot: gitRoot, isBelowWorkingDirectory };
}
