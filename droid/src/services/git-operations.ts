import { exec, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { logError } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getRemoteDefaultBranch,
  pickDefaultBranch,
} from '@factory/runtime/git';

import type { BranchInfo, CommitInfo } from '@/components/review/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { prepareToolChildProcessEnv } from '@/sandbox/env';

const execAsync = promisify(exec);

/**
 * Execute a git command and return the output
 */
async function executeGitCommand(command: string): Promise<string> {
  try {
    const { stdout } = await execAsync(command, {
      cwd: getAgentWorkingDirectory(),
      env: prepareToolChildProcessEnv({ ...process.env }),
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer for large outputs
    });
    return stdout.trim();
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new MetaError('Git command failed:', {
      command,
      errorMessage,
      cause: error,
    });
  }
}

/**
 * Get the current branch name
 */
export async function getCurrentBranch(): Promise<string> {
  return executeGitCommand('git rev-parse --abbrev-ref HEAD');
}

/**
 * Get the remote origin URL
 */
export async function getRemoteUrl(): Promise<string> {
  return executeGitCommand('git remote get-url origin');
}

/**
 * The `origin` URL as the repository configures it. `git remote get-url`
 * applies `url.<base>.insteadOf` rewrites, which can swap in a credential or
 * another host, so this is the one that names where the repository is served.
 */
export async function getConfiguredRemoteUrl(): Promise<string> {
  return executeGitCommand('git config --get remote.origin.url');
}

/**
 * Get all local branches
 */
export async function getAllBranches(): Promise<BranchInfo[]> {
  const branches: BranchInfo[] = [];

  // Get current branch
  const currentBranch = await getCurrentBranch();

  // Get local branches only
  try {
    const localOutput = await executeGitCommand(
      'git branch --format="%(refname:short)"'
    );
    const localBranches = localOutput
      .split('\n')
      .filter(Boolean)
      .map((name) => ({
        name: name.trim(),
        isRemote: false,
        isCurrent: name.trim() === currentBranch,
      }));
    branches.push(...localBranches);
  } catch (error) {
    logError('Failed to get local branches', { error });
  }

  return branches;
}

/**
 * Get recent commits with pagination
 */
export async function getRecentCommits(
  limit: number = 50,
  skip: number = 0
): Promise<CommitInfo[]> {
  const format = [
    '%H', // Full hash
    '%h', // Short hash
    '%s', // Subject
    '%an', // Author name
    '%ad', // Author date (respects --date format)
  ].join('%x00'); // Use null character as delimiter

  const command = `git log --format="${format}" --date=relative --skip=${skip} -n ${limit}`;
  const output = await executeGitCommand(command);

  if (!output) {
    return [];
  }

  return output.split('\n').map((line) => {
    const [hash, shortHash, message, author, date] = line.split('\x00');
    return {
      hash,
      shortHash,
      message,
      author,
      date,
    };
  });
}

/**
 * Get the default base branch: the branch `origin/HEAD` points at when it is
 * held locally, else the first conventional trunk that exists locally. The
 * discovery policy is shared with the worktree flows via
 * `@factory/runtime/git`.
 */
export async function getDefaultBaseBranch(): Promise<string | null> {
  const remoteDefault = await getRemoteDefaultBranch(
    getAgentWorkingDirectory()
  );
  const branches = await getAllBranches();
  return (
    pickDefaultBranch(
      branches.map((branch) => branch.name),
      remoteDefault
    ) ?? null
  );
}

const CAT_FILE_OBJECT_HEADER = /^[\da-f]+ (\w+) (\d+)$/;

/** Output of one `git cat-file` batch process, one request line per spec. */
async function runGitCatFileBatch(
  mode: '--batch' | '--batch-check',
  specs: readonly string[],
  { cwd, signal }: { cwd?: string; signal?: AbortSignal }
): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const child = spawn('git', ['--no-pager', 'cat-file', mode], {
      cwd,
      signal,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (exitCode) => {
      if (exitCode === 0) resolve(Buffer.concat(chunks));
      else reject(new MetaError(`git cat-file ${mode} failed`, { exitCode }));
    });
    // Git can exit before reading its input, and the exit code reports why.
    child.stdin.on('error', () => {});
    child.stdin.end(specs.map((spec) => `${spec}\n`).join(''));
  });
}

/**
 * Objects named by `<revision>:<path>` specs, read through one
 * `git cat-file --batch` process. A spec that names no object, or an object
 * other than a blob, maps to undefined.
 */
export async function readGitBlobs(
  specs: readonly string[],
  options: { cwd?: string; signal?: AbortSignal } = {}
): Promise<Map<string, Buffer | undefined>> {
  const blobs = new Map<string, Buffer | undefined>(
    specs.map((spec) => [spec, undefined])
  );
  // A newline would split the batch request line, so such specs read as missing.
  const requested = specs.filter((spec) => !spec.includes('\n'));
  if (requested.length === 0) return blobs;
  const stdout = await runGitCatFileBatch('--batch', requested, options);
  let offset = 0;
  for (const spec of requested) {
    const newline = stdout.indexOf(0x0a, offset);
    if (newline === -1) break;
    // Missing objects answer with one `<spec> missing` line and no content.
    const header = CAT_FILE_OBJECT_HEADER.exec(
      stdout.toString('utf8', offset, newline)
    );
    offset = newline + 1;
    if (!header) continue;
    const size = Number(header[2]);
    if (header[1] === 'blob') {
      blobs.set(spec, stdout.subarray(offset, offset + size));
    }
    offset += size + 1;
  }
  return blobs;
}

/**
 * Sizes in bytes of the blobs named by `<revision>:<path>` specs, read through
 * one `git cat-file --batch-check` process without loading their content. A
 * spec that names no object, or an object other than a blob, maps to
 * undefined.
 */
export async function readGitBlobSizes(
  specs: readonly string[]
): Promise<Map<string, number | undefined>> {
  const sizes = new Map<string, number | undefined>(
    specs.map((spec) => [spec, undefined])
  );
  const requested = specs.filter((spec) => !spec.includes('\n'));
  if (requested.length === 0) return sizes;
  const lines = (await runGitCatFileBatch('--batch-check', requested, {}))
    .toString('utf8')
    .split('\n');
  for (const [index, spec] of requested.entries()) {
    const header = CAT_FILE_OBJECT_HEADER.exec(lines[index] ?? '');
    if (header?.[1] === 'blob') sizes.set(spec, Number(header[2]));
  }
  return sizes;
}
