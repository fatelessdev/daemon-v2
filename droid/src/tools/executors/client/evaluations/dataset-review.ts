import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { appendFile, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { parse as parseToml } from 'smol-toml';

import {
  CreateDatasetUploadRequestSchema,
  DATASET_BUNDLE_MAX_BYTES,
  DATASET_FORMAT,
  DATASET_GIT_COMMIT_SHA1_PATTERN,
  DatasetTaskMetadataSchema,
} from '@factory/common/api/datasets';

import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { readGitBlobs } from '@/services/git-operations';
import {
  PUBLISHED_REF,
  TASK_MARKER,
} from '@/tools/executors/client/evaluations/constants';
import { EvaluationToolError } from '@/tools/executors/client/evaluations/errors';
import type {
  DatasetReview,
  FrozenArtifact,
} from '@/tools/executors/client/evaluations/types';

import type {
  DatasetTaskMetadata,
  DatasetVisibility,
} from '@factory/common/api/datasets';

const gzipAsync = promisify(gzip);
/** The datasets backend serves a bundle from this ref only. */
const SERVED_REF = 'refs/heads/main';
const GITLINK_MODE = '160000';
const ARCHIVE_CONCURRENCY = 8;

interface DatasetReviewInput {
  repo: string;
  commit: string;
  name: string;
  version: string;
  description: string;
  visibility: DatasetVisibility;
  tasksDir: string;
}

interface DatasetTask {
  name: string;
  path: string;
  metadata?: DatasetTaskMetadata;
}

interface GitResult {
  ok: boolean;
  stdout: Buffer;
  stderr: string;
}

function reviewFailed(problems: string[]): never {
  throw new EvaluationToolError({
    llmError: `Review failed and nothing was uploaded:\n${problems
      .map((problem) => `- ${problem}`)
      .join('\n')}\nFix the repository, commit, and run review again.`,
  });
}

function runGit(
  repo: string,
  args: string[],
  signal: AbortSignal | undefined,
  { input, env }: { input?: string; env?: Record<string, string> } = {}
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repo, ...args], {
      signal,
      env: env && { ...getAgentProcessHost().env(), ...env },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'ENOENT'
          ? new EvaluationToolError({
              llmError:
                'Git is required to review a dataset but was not found on PATH.',
            })
          : error
      )
    );
    child.on('close', (code) =>
      resolve({
        ok: code === 0,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString('utf8').trim(),
      })
    );
    child.stdin.end(input);
  });
}

export async function gitText(
  repo: string,
  args: string[],
  signal: AbortSignal | undefined
): Promise<string | undefined> {
  const result = await runGit(repo, args, signal);
  return result.ok ? result.stdout.toString('utf8').trim() : undefined;
}

export async function gitOutput(
  repo: string,
  args: string[],
  signal: AbortSignal | undefined,
  options?: { input?: string; env?: Record<string, string> }
): Promise<string> {
  const result = await runGit(repo, args, signal, options);
  if (!result.ok)
    throw new EvaluationToolError({
      llmError: `git ${args[0]} failed: ${result.stderr}`,
    });
  return result.stdout.toString('utf8').trim();
}

/** Path to mode for every blob and gitlink in the pinned tree. */
export async function listTree(
  repo: string,
  commit: string,
  signal: AbortSignal | undefined
): Promise<Map<string, string>> {
  const result = await runGit(repo, ['ls-tree', '-r', '-z', commit], signal);
  if (!result.ok) reviewFailed([`git ls-tree failed: ${result.stderr}`]);
  const modes = new Map<string, string>();
  for (const entry of result.stdout.toString('utf8').split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab > 0)
      modes.set(entry.slice(tab + 1), entry.slice(0, entry.indexOf(' ')));
  }
  return modes;
}

function discoverTasks(
  modes: Map<string, string>,
  tasksDir: string,
  warnings: string[]
): DatasetTask[] {
  const prefix =
    tasksDir === '.' ? '' : `${tasksDir.replace(/^\/+|\/+$/g, '')}/`;
  const children = new Map<string, boolean>();
  for (const entryPath of modes.keys()) {
    if (!entryPath.startsWith(prefix)) continue;
    const [child, ...rest] = entryPath.slice(prefix.length).split('/');
    if (!rest.length) continue;
    const isTask = rest.length === 1 && rest[0] === TASK_MARKER;
    children.set(child, isTask || (children.get(child) ?? false));
  }
  const tasks: DatasetTask[] = [];
  for (const [child, isTask] of children) {
    if (isTask) tasks.push({ name: child, path: `${prefix}${child}` });
    else warnings.push(`Skipped ${prefix}${child}: it has no ${TASK_MARKER}`);
  }
  return tasks;
}

function isTable(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([, entry]) => entry !== undefined && entry !== ''
    )
  );
}

/** Projects the display fields of a Harbor task.toml onto the publisher metadata schema. */
function projectTaskMetadata(
  config: Record<string, unknown>
): Record<string, unknown> {
  const table = (key: string) => {
    const value = config[key];
    return isTable(value) ? value : {};
  };
  const metadata = table('metadata');
  const environment = table('environment');
  const source =
    typeof config.source === 'string' && /^https?:\/\//.test(config.source)
      ? config.source
      : undefined;
  const limits = compact({
    agentTimeoutSeconds: table('agent').timeout_sec,
    verifierTimeoutSeconds: table('verifier').timeout_sec,
    buildTimeoutSeconds: environment.build_timeout_sec,
    cpus: environment.cpus,
    memoryMb: environment.memory_mb,
    storageMb: environment.storage_mb,
    gpus: environment.gpus,
  });
  return compact({
    title: metadata.title,
    category: metadata.category,
    difficulty: metadata.difficulty,
    tags: metadata.tags,
    sourceUrl: metadata.source_url ?? source,
    limits: Object.keys(limits).length ? limits : undefined,
  });
}

/** Parses a task.toml the way publishing reads it, reporting the first problem against `label`. */
export function parseTaskConfig(
  text: string,
  label: string
): { metadata?: DatasetTaskMetadata } | { problem: string } {
  let config: Record<string, unknown>;
  try {
    config = parseToml(text);
  } catch (error) {
    return {
      problem: `${label} is not valid TOML: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const metadata = DatasetTaskMetadataSchema.safeParse(
    projectTaskMetadata(config)
  );
  if (!metadata.success)
    return {
      problem: `${label} has invalid display metadata: ${metadata.error.issues
        .map((issue) => `${issue.path.join('.')} ${issue.message}`)
        .join('; ')}`,
    };
  return Object.keys(metadata.data).length ? { metadata: metadata.data } : {};
}

async function readTaskMetadata(
  repo: string,
  commit: string,
  tasks: DatasetTask[],
  signal: AbortSignal | undefined,
  problems: string[]
): Promise<void> {
  const spec = (task: DatasetTask) => `${commit}:${task.path}/${TASK_MARKER}`;
  const blobs = await readGitBlobs(tasks.map(spec), { cwd: repo, signal });
  for (const task of tasks) {
    const parsed = parseTaskConfig(
      blobs.get(spec(task))?.toString('utf8') ?? '',
      `${task.path}/${TASK_MARKER}`
    );
    if ('problem' in parsed) problems.push(parsed.problem);
    else if (parsed.metadata) task.metadata = parsed.metadata;
  }
}

/** The `factory-cli-benchmark-*` directory that holds everything for one dataset. */
function findBenchmarkWorkspace(dir: string): string | undefined {
  for (
    let at = path.resolve(dir);
    at !== path.dirname(at);
    at = path.dirname(at)
  )
    if (path.basename(at).startsWith('factory-cli-benchmark-')) return at;
  return undefined;
}

export function requireBenchmarkWorkspace(dir: string): string {
  const workspace = findBenchmarkWorkspace(dir);
  if (workspace) return workspace;
  throw new EvaluationToolError({
    llmError: `${path.resolve(dir)} is not inside a workspace from mktemp -d /tmp/factory-cli-benchmark-XXXXXX.`,
  });
}

/** Outside the repository, so never published; keyed by tree id, so any edit invalidates it. */
export function verificationRecordPath(
  workspace: string,
  tree: string
): string {
  return path.join(workspace, 'verified', `${tree}.json`);
}

async function findUnverifiedTasks(
  repo: string,
  commit: string,
  tasks: DatasetTask[],
  signal: AbortSignal | undefined
): Promise<string[]> {
  const [trees, published] = await Promise.all([
    gitOutput(
      repo,
      ['rev-parse', ...tasks.map((task) => `${commit}:${task.path}`)],
      signal
    ),
    gitText(repo, ['rev-parse', '--verify', '--quiet', PUBLISHED_REF], signal),
  ]);
  const ids = trees.split('\n');
  const changedFiles = published
    ? (
        await gitOutput(
          repo,
          ['diff', '--name-only', PUBLISHED_REF, commit],
          signal
        )
      ).split('\n')
    : undefined;
  const workspace = findBenchmarkWorkspace(repo);
  return tasks
    .filter(
      (task, index) =>
        (!changedFiles ||
          changedFiles.some((file) => file.startsWith(`${task.path}/`))) &&
        !(
          workspace && existsSync(verificationRecordPath(workspace, ids[index]))
        )
    )
    .map((task) => task.name);
}

export async function checkTree(
  repo: string,
  commit: string,
  modes: Map<string, string>,
  signal: AbortSignal | undefined,
  problems: string[]
): Promise<void> {
  const gitlinks = [...modes].filter(([, mode]) => mode === GITLINK_MODE);
  if (gitlinks.length)
    problems.push(
      `Submodules are not supported because bundles do not include their contents: ${gitlinks
        .slice(0, 5)
        .map(([entryPath]) => entryPath)
        .join(', ')}`
    );
  const attributes = [...modes.keys()]
    .filter((entryPath) => path.posix.basename(entryPath) === '.gitattributes')
    .map((entryPath) => `${commit}:${entryPath}`);
  for (const [spec, blob] of await readGitBlobs(attributes, {
    cwd: repo,
    signal,
  })) {
    if (blob?.toString('utf8').includes('filter=lfs'))
      problems.push(
        `${spec.slice(commit.length + 1)} uses Git LFS, which bundles do not include. Commit the real files instead.`
      );
  }
}

export async function freezeArtifact(
  filePath: string
): Promise<FrozenArtifact> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  const { size } = await stat(filePath);
  return { path: filePath, size, digest: `sha256:${hash.digest('hex')}` };
}

/** Bundles `repo`'s served ref into `dir`. */
export async function createBundle(
  repo: string,
  dir: string,
  signal: AbortSignal | undefined
): Promise<FrozenArtifact> {
  const bundlePath = path.join(dir, 'dataset.bundle');
  const created = await runGit(
    repo,
    ['bundle', 'create', bundlePath, SERVED_REF],
    signal
  );
  if (!created.ok)
    reviewFailed([`git bundle create failed: ${created.stderr}`]);
  const bundle = await freezeArtifact(bundlePath);
  if (bundle.size > DATASET_BUNDLE_MAX_BYTES)
    reviewFailed([
      `The bundle is ${bundle.size} bytes, over the ${DATASET_BUNDLE_MAX_BYTES}-byte limit.`,
    ]);
  return bundle;
}

/**
 * One gzip member per task, in task order, each a tar of the task directory,
 * so the backend can serve one task's files with a byte-range read.
 */
async function createTaskArchive(
  repo: string,
  commit: string,
  tasks: DatasetTask[],
  dir: string,
  signal: AbortSignal | undefined
): Promise<FrozenArtifact & { lengths: number[] }> {
  const archivePath = path.join(dir, 'tasks.tar.gz');
  const commitTime = await gitText(
    repo,
    ['show', '-s', '--format=%ct', commit],
    signal
  );
  const lengths: number[] = [];
  for (let start = 0; start < tasks.length; start += ARCHIVE_CONCURRENCY) {
    const batch = tasks.slice(start, start + ARCHIVE_CONCURRENCY);
    const members = await Promise.all(
      batch.map(async (task) => {
        const tar = await runGit(
          repo,
          [
            'archive',
            '--format=tar',
            `--mtime=@${commitTime}`,
            `${commit}:${task.path}`,
          ],
          signal
        );
        if (!tar.ok)
          reviewFailed([`git archive failed for ${task.path}: ${tar.stderr}`]);
        return gzipAsync(tar.stdout);
      })
    );
    await appendFile(archivePath, Buffer.concat(members));
    lengths.push(...members.map((member) => member.length));
  }
  return { ...(await freezeArtifact(archivePath)), lengths };
}

async function readHistory(
  repo: string,
  commit: string,
  signal: AbortSignal | undefined
): Promise<DatasetReview['history']> {
  const [count, roots] = await Promise.all([
    gitText(repo, ['rev-list', '--count', commit], signal),
    gitText(repo, ['rev-list', '--max-parents=0', commit], signal),
  ]);
  const root = roots?.split('\n').at(-1);
  const firstCommitDate =
    root && (await gitText(repo, ['show', '-s', '--format=%cs', root], signal));
  return {
    commitCount: Number(count),
    firstCommitDate: firstCommitDate || 'unknown',
  };
}

async function resolvePinnedCommit(
  repo: string,
  requested: string,
  signal: AbortSignal | undefined
): Promise<string> {
  if ((await gitText(repo, ['rev-parse', '--git-dir'], signal)) === undefined)
    reviewFailed([`${repo} is not a Git repository.`]);
  if (
    (await gitText(repo, ['rev-parse', '--is-shallow-repository'], signal)) !==
    'false'
  )
    reviewFailed([
      `${repo} is a shallow clone, so its bundle could miss parent commits. Fetch the full history first.`,
    ]);
  const commit = await gitText(
    repo,
    ['rev-parse', '--verify', '--quiet', `${requested}^{commit}`],
    signal
  );
  if (!commit)
    reviewFailed([`Cannot resolve commit "${requested}" in ${repo}.`]);
  if (!DATASET_GIT_COMMIT_SHA1_PATTERN.test(commit))
    reviewFailed([
      'Repositories using SHA-256 object names are not supported.',
    ]);
  const served = await gitText(
    repo,
    ['rev-parse', '--verify', '--quiet', SERVED_REF],
    signal
  );
  if (served !== commit)
    reviewFailed([
      `${SERVED_REF} is ${served?.slice(0, 12) ?? 'missing'}, but it must point at ${commit.slice(0, 12)} because datasets are served from it. Commit the tasks on main, or review a scratch clone: git clone ${repo} <dir> && git -C <dir> checkout -B main ${commit}`,
    ]);
  return commit;
}

/**
 * Validates the tasks committed at `input.commit` and freezes the bundle and
 * task archive with their publication identity for the user to approve. The
 * working tree is never read or changed.
 */
export async function reviewDataset(
  input: DatasetReviewInput,
  signal: AbortSignal | undefined
): Promise<DatasetReview> {
  const repo = path.resolve(input.repo);
  const commit = await resolvePinnedCommit(repo, input.commit, signal);
  const problems: string[] = [];
  const warnings: string[] = [];

  const modes = await listTree(repo, commit, signal);
  await checkTree(repo, commit, modes, signal, problems);
  const tasks = discoverTasks(modes, input.tasksDir, warnings);
  if (!tasks.length)
    problems.push(
      `No directory under "${input.tasksDir}" has a ${TASK_MARKER} at ${commit.slice(0, 12)}.`
    );
  await readTaskMetadata(repo, commit, tasks, signal, problems);
  if (problems.length) reviewFailed(problems);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-dataset-review-'));
  try {
    const bundle = await createBundle(repo, dir, signal);
    const verified = await runGit(
      repo,
      ['bundle', 'verify', bundle.path],
      signal
    );
    if (!verified.ok)
      reviewFailed([`git bundle verify failed: ${verified.stderr}`]);
    const heads = await gitText(
      repo,
      ['bundle', 'list-heads', bundle.path],
      signal
    );
    if (heads !== `${commit} ${SERVED_REF}`)
      reviewFailed([
        `${SERVED_REF} moved while the bundle was created; review again.`,
      ]);
    const { lengths, ...taskArchive } = await createTaskArchive(
      repo,
      commit,
      tasks,
      dir,
      signal
    );
    const [unverifiedTasks, uncommitted, history] = await Promise.all([
      findUnverifiedTasks(repo, commit, tasks, signal),
      gitText(repo, ['status', '--porcelain'], signal),
      readHistory(repo, commit, signal),
    ]);
    if (unverifiedTasks.length)
      warnings.push(
        `${unverifiedTasks.length} of ${tasks.length} task(s) have no passing \`droid dataset verify\` result for their committed content: ${unverifiedTasks
          .slice(0, 10)
          .join(
            ', '
          )}${unverifiedTasks.length > 10 ? ', …' : ''}. The publish approval tells the user.`
      );

    if (uncommitted)
      warnings.push(
        `${uncommitted.split('\n').length} uncommitted or untracked entries are not included; only commit ${commit.slice(0, 12)} is published.`
      );

    const request = CreateDatasetUploadRequestSchema.safeParse({
      format: DATASET_FORMAT,
      name: input.name,
      version: input.version,
      description: input.description,
      git_commit_id: commit,
      bundle_digest: bundle.digest,
      bundle_size: bundle.size,
      tasks,
      task_archive: { digest: taskArchive.digest, lengths },
      metrics: [],
      visibility: input.visibility,
    });
    if (!request.success)
      reviewFailed(
        request.error.issues.map(
          (issue) => `${issue.path.join('.')}: ${issue.message}`
        )
      );
    return {
      dir,
      request: request.data,
      bundle,
      taskArchive,
      history,
      warnings,
      unverifiedTasks,
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
