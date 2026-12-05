import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { z } from 'zod';

import {
  DatasetTaskNameSchema,
  TaskVerificationUploadResponseSchema,
} from '@factory/common/api/datasets';
import {
  DEFAULT_EVAL_RUN_TASK_CONCURRENCY_LIMIT,
  TaskVerificationStatusSchema,
} from '@factory/common/api/evaluations';
import { toError } from '@factory/utils/errors';
import { parseTaskConfig } from '@factory/utils/evaluations';
import { promisePool } from '@factory/utils/promise';
import { sleep } from '@factory/utils/time';

import { getHttpStatus, getRejectionReason } from '@/api/schemas';
import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import { readGitBlobs } from '@/services/git-operations';
import { TASK_MARKER } from '@/tools/executors/client/evaluations/constants';
import { upload } from '@/tools/executors/client/evaluations/create-dataset';
import {
  checkTree,
  createBundle,
  gitOutput,
  gitText,
  listTree,
  requireBenchmarkWorkspace,
  verificationRecordPath,
} from '@/tools/executors/client/evaluations/dataset-review';
import {
  isTransient,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';
import type {
  FrozenArtifact,
  SolutionScripts,
  TaskSelection,
} from '@/tools/executors/client/evaluations/types';

import type {
  DatasetRepositorySources,
  TaskVerificationUploadRequest,
} from '@factory/common/api/datasets';
import type { TaskVerificationStatus } from '@factory/common/api/evaluations';

interface TaskCheck {
  task: string;
  problems: string[];
  warnings: string[];
}

interface TrialOutcome {
  trial: string;
  reward: number | null;
  error?: string;
  seconds?: number;
  verifierSeconds?: number;
  ctrf: boolean;
}

interface TaskVerification extends TaskCheck {
  verified: boolean;
  oracle?: TrialOutcome;
  nop?: TrialOutcome;
  solutions: ({ solution: string } & Partial<TrialOutcome>)[];
  logs?: string;
}

const VERIFICATIONS_PATH = '/api/internal/evaluations/task-verifications';
const RUNNER_LOG = 'verifiers-runner.log';
const CTRF_PATHS = ['verifier/ctrf.json', 'verifier/verifier/ctrf.json'];
const execFileAsync = promisify(execFile);

const VerificationSpanSchema = z.object({ start: z.number(), end: z.number() });

/** The fields of a verifiers trace, one episode per traces.jsonl line, that judge a task. */
const VerificationEpisodeSchema = z.object({
  traces: z.array(
    z.object({
      id: z.string(),
      task: z.object({ data: z.object({ task_dir: z.string() }) }),
      rewards: z.record(
        z.object({ score: z.number(), weight: z.number() }).nullable()
      ),
      errors: z.array(z.object({ type: z.string(), message: z.string() })),
      timing: z.object({
        agent: VerificationSpanSchema,
        scoring: VerificationSpanSchema,
      }),
    })
  ),
});

type VerificationTrace = z.infer<
  typeof VerificationEpisodeSchema
>['traces'][number];
const POLL_MS = 2_000;
const POLL_MAX_MS = 15_000;
const POLL_FAILURES = 5;
/** How long after its start a runner may be missing from E2B's listing. */
const RUNNER_LISTING_GRACE_MS = 2 * 60 * 1000;
/** Two full runners leave a third of a user's 90 eval task slots for their eval runs. */
const PARALLEL_VERIFICATIONS = 2;
const SLOT_WAIT_MS = 5_000;
const SLOT_WAIT_MAX_MS = 30_000;
const CHECK_CONCURRENCY = 8;
/** An oracle run that uses more than this share of the agent timeout leaves too little room for agents. */
const ORACLE_TIMEOUT_SHARE = 0.5;
const MAX_TEXT_BYTES = 1024 * 1024;
const REQUIRED_FILES = [
  'instruction.md',
  TASK_MARKER,
  'solution/solve.sh',
  'tests/test.sh',
];
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Factory',
  GIT_AUTHOR_EMAIL: 'dataset-verify@factory.invalid',
  GIT_COMMITTER_NAME: 'Factory',
  GIT_COMMITTER_EMAIL: 'dataset-verify@factory.invalid',
};
const VERIFIER_INSTALL =
  /\b(pip3? install|uv (?:pip|add|tool)|uvx|apt(?:-get)? install|apk add|npm (?:install|ci))\b/;
const PIP_VALUE_FLAGS = new Set([
  '-r',
  '-c',
  '-e',
  '-i',
  '-f',
  '-t',
  '--requirement',
  '--constraint',
  '--editable',
  '--index-url',
  '--extra-index-url',
  '--find-links',
  '--target',
  '--prefix',
  '--root',
]);

/**
 * The tree id the task directory would have if the working tree were
 * committed now. Seeding from HEAD keeps the modes and tracked-but-ignored
 * files a commit would keep.
 */
async function workingTreeId(repo: string, taskPath: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-dataset-index-'));
  const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
  try {
    if (
      await gitText(
        repo,
        ['rev-parse', '--verify', '--quiet', 'HEAD'],
        undefined
      )
    )
      await gitOutput(repo, ['read-tree', 'HEAD'], undefined, { env });
    await gitOutput(repo, ['add', '-A', '--', taskPath], undefined, { env });
    return await gitOutput(
      repo,
      ['write-tree', `--prefix=${taskPath}/`],
      undefined,
      { env }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function repositoryRoot(repo: string): Promise<string> {
  const root = path.resolve(repo);
  const prefix = await gitText(root, ['rev-parse', '--show-prefix'], undefined);
  if (prefix === undefined)
    throw new DroidCommandError(
      DroidCommandFailureCode.InvalidInput,
      `${root} is not a Git repository. Run git init -b main there first.`
    );
  if (prefix)
    throw new DroidCommandError(
      DroidCommandFailureCode.InvalidInput,
      `${root} is inside a Git repository but is not its root; pass the repository root.`
    );
  return root;
}

/** Dockerfile instructions with continuations joined and comments and heredoc bodies dropped. */
function dockerInstructions(dockerfile: string): string[] {
  const instructions: string[] = [];
  let heredoc: string | undefined;
  for (const raw of dockerfile.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const line = raw.trim();
    if (heredoc) {
      if (line === heredoc) heredoc = undefined;
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    instructions.push(line);
    heredoc = /<<-?\s*["']?(\w+)["']?/.exec(line)?.[1];
  }
  return instructions;
}

/** Drift warnings only: whether eval runs can build the environment is the hosted validator's call. */
function checkDockerfile(dockerfile: string, warnings: string[]): void {
  const instructions = dockerInstructions(dockerfile);
  for (const line of instructions) {
    const [keyword, ...words] = line.split(/\s+/);
    if (keyword.toUpperCase() !== 'FROM') continue;
    const image = words.find((word) => !word.startsWith('--'));
    if (!image || image.startsWith('$')) continue;
    const tag = image.includes('@')
      ? 'digest'
      : image.slice(image.lastIndexOf('/') + 1).split(':')[1];
    if (!tag || tag === 'latest')
      warnings.push(
        `environment/Dockerfile uses ${image} without a fixed tag; pin it so the environment cannot drift.`
      );
  }
  const unpinned = instructions.flatMap((line) =>
    line.split(/&&|\|\||;|\|/).flatMap((command) => {
      const install = /\bpip3?\s+install\s+(.*)$/.exec(command);
      if (!install) return [];
      const tokens = install[1].trim().split(/\s+/);
      return tokens.filter(
        (token, index) =>
          token &&
          !PIP_VALUE_FLAGS.has(tokens[index - 1]) &&
          !/^[-.]|[/@]|==|\.whl$/.test(token)
      );
    })
  );
  if (unpinned.length)
    warnings.push(
      `environment/Dockerfile installs unpinned pip packages (${unpinned.join(', ')}); pin each with == so the environment cannot drift.`
    );
}

/** Text of every regular file in `tree` that is small enough to check. */
async function readTexts(
  repo: string,
  tree: string
): Promise<Map<string, string>> {
  const files = (
    await gitOutput(repo, ['ls-tree', '-r', '-l', '-z', tree], undefined)
  )
    .split('\0')
    .filter(Boolean)
    .flatMap((entry) => {
      const tab = entry.indexOf('\t');
      const [mode, , , size] = entry.slice(0, tab).split(/\s+/);
      return (mode === '100644' || mode === '100755') &&
        Number(size) <= MAX_TEXT_BYTES
        ? [entry.slice(tab + 1)]
        : [];
    });
  const spec = (file: string) => `${tree}:${file}`;
  const blobs = await readGitBlobs(files.map(spec), { cwd: repo });
  const texts = new Map<string, string>();
  for (const file of files) {
    const content = blobs.get(spec(file));
    if (content && !content.includes(0))
      texts.set(file, content.toString('utf8'));
  }
  return texts;
}

function checkTaskFiles(
  modes: Map<string, string>,
  texts: Map<string, string>,
  problems: string[],
  warnings: string[]
): { agentTimeout?: number; repositories?: DatasetRepositorySources } {
  const present = (file: string) =>
    modes.has(file) && Boolean(texts.get(file)?.trim());
  const steps = new Set(
    [...modes.keys()].flatMap(
      (file) => /^steps\/([^/]+)\//.exec(file)?.[1] ?? []
    )
  );
  for (const file of REQUIRED_FILES)
    if (
      !present(file) &&
      !(
        steps.size &&
        [...steps].every((step) => present(`steps/${step}/${file}`))
      )
    )
      problems.push(`${file} is missing or empty.`);

  const toml = texts.get(TASK_MARKER);
  const parsed =
    toml === undefined ? undefined : parseTaskConfig(toml, TASK_MARKER);
  if (parsed && 'problem' in parsed) problems.push(parsed.problem);

  const dockerfile = texts.get('environment/Dockerfile');
  if (dockerfile !== undefined) checkDockerfile(dockerfile, warnings);

  const solutions = new Map<string, string>();
  for (const [file, text] of texts)
    if (file.startsWith('solution/') && text.trim())
      solutions.set(createHash('sha256').update(text).digest('hex'), file);
  for (const [file, text] of texts) {
    const copy =
      file.startsWith('environment/') &&
      solutions.get(createHash('sha256').update(text).digest('hex'));
    if (copy)
      problems.push(
        `${file} is a copy of ${copy}, so the agent can read the answer from the environment.`
      );
  }

  for (const [file, text] of texts) {
    if (!file.startsWith('tests/') || !file.endsWith('.sh')) continue;
    const install = text
      .split('\n')
      .map((line) => VERIFIER_INSTALL.exec(line.replace(/(^|\s)#.*$/, ''))?.[1])
      .find(Boolean);
    if (install)
      warnings.push(
        `${file} runs \`${install}\` at verification time; install it in environment/Dockerfile so verification needs no network and cannot drift.`
      );
  }
  return parsed && !('problem' in parsed)
    ? {
        agentTimeout: parsed.metadata?.limits?.agentTimeoutSeconds,
        repositories: parsed.repositories,
      }
    : {};
}

type SharedFile =
  | { size: number; sha256: string; blob: string }
  | { problem: string };

/** What a commit would publish at a dataset-relative path, read once per run however many tasks share it. */
type SharedFileCache = Map<string, Promise<SharedFile>>;

async function readSharedFile(root: string, file: string): Promise<SharedFile> {
  const absolute = path.join(root, file);
  const info = await lstat(absolute).catch(() => undefined);
  if (!info)
    return {
      problem: `${file} does not exist; commit the repository pack there or fix its path in [metadata] repositories.`,
    };
  // A symlink would be committed as a link, not as the pack it points to.
  if (!info.isFile()) return { problem: `${file} is not a regular file.` };
  const relative = path.relative(
    await realpath(root),
    await realpath(absolute)
  );
  if (relative.startsWith('..') || path.isAbsolute(relative))
    return { problem: `${file} resolves outside the repository.` };
  if (
    !(await gitOutput(root, ['ls-files', '--', file], undefined)) &&
    (await gitText(root, ['check-ignore', '--', file], undefined)) !== undefined
  )
    return {
      problem: `${file} is ignored by Git, so a commit would not publish it.`,
    };
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(absolute)) hash.update(chunk);
  return {
    size: info.size,
    sha256: hash.digest('hex'),
    blob: await gitOutput(root, ['hash-object', '-w', '--', file], undefined),
  };
}

/**
 * The repository packs a task declares, by dataset-relative path to blob id,
 * after checking each against its declaration as the hosted runner will.
 */
async function resolveSharedFiles(
  root: string,
  repositories: DatasetRepositorySources,
  cache: SharedFileCache,
  problems: string[]
): Promise<Map<string, string>> {
  const shared = new Map<string, string>();
  for (const source of repositories) {
    let read = cache.get(source.path);
    if (!read) {
      read = readSharedFile(root, source.path);
      cache.set(source.path, read);
    }
    const file = await read;
    const label = `Repository "${source.name}"`;
    if ('problem' in file) problems.push(`${label}: ${file.problem}`);
    else if (file.size !== source.bytes)
      problems.push(
        `${label}: ${source.path} is ${file.size} bytes, but task.toml declares ${source.bytes}.`
      );
    else if (file.sha256 !== source.sha256)
      problems.push(
        `${label}: ${source.path} has sha256 ${file.sha256}, but task.toml declares ${source.sha256}.`
      );
    else shared.set(source.path, file.blob);
  }
  return shared;
}

async function inspectTask(
  root: string,
  tasksDir: string,
  task: string,
  sharedFiles: SharedFileCache
): Promise<{
  check: TaskCheck;
  tree?: string;
  agentTimeout?: number;
  shared?: Map<string, string>;
}> {
  const check: TaskCheck = { task, problems: [], warnings: [] };
  const { problems, warnings } = check;
  const taskPath = path.posix.join(tasksDir, task);
  if (!DatasetTaskNameSchema.safeParse(task).success) {
    problems.push(
      `"${task}" is not a task name: use letters, digits, ., _, and -, starting with a letter or digit.`
    );
    return { check };
  }
  if (!existsSync(path.join(root, taskPath, TASK_MARKER))) {
    problems.push(`${taskPath} has no ${TASK_MARKER}.`);
    return { check };
  }
  const tree = await workingTreeId(root, taskPath);
  const [modes, texts] = await Promise.all([
    listTree(root, tree, undefined),
    readTexts(root, tree),
  ]);
  await checkTree(root, tree, modes, undefined, problems);
  const { agentTimeout, repositories } = checkTaskFiles(
    modes,
    texts,
    problems,
    warnings
  );
  const shared = repositories
    ? await resolveSharedFiles(root, repositories, sharedFiles, problems)
    : undefined;
  return { check, tree, agentTimeout, shared };
}

async function listTasks(tasksRoot: string): Promise<string[]> {
  const entries = await readdir(tasksRoot, { withFileTypes: true }).catch(
    () => []
  );
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(path.join(tasksRoot, entry.name, TASK_MARKER))
    )
    .map((entry) => entry.name)
    .sort();
}

/** Statically checks tasks as they would be committed now. */
export async function checkTasks({
  repo,
  tasksDir,
  tasks,
}: {
  repo: string;
  tasksDir: string;
  tasks: string[];
}): Promise<TaskCheck[]> {
  const root = await repositoryRoot(repo);
  const names = tasks.length
    ? tasks
    : await listTasks(path.join(root, tasksDir));
  if (!names.length)
    throw new DroidCommandError(
      DroidCommandFailureCode.InvalidInput,
      `No directory under ${path.join(root, tasksDir)} has a ${TASK_MARKER}.`
    );
  const sharedFiles: SharedFileCache = new Map();
  const { results } = await promisePool(
    names.map(
      (task) => () =>
        inspectTask(root, tasksDir, task, sharedFiles).then(
          ({ check }) => check,
          (error: unknown): TaskCheck => ({
            task,
            problems: [toError(error).message],
            warnings: [],
          })
        )
    ),
    CHECK_CONCURRENCY
  );
  return results.filter((check) => check !== undefined);
}

/** A copy of a task in the verification snapshot; `solve` replaces its solve.sh. */
interface TaskCopy {
  tree: string;
  solve?: string;
}

/**
 * Commits each copy as its own task of a one-commit repository at `dir`, so
 * copies of one task share its environment template in the eval run. A copy
 * with a script runs that script as its solve.sh, in every step. `shared`
 * blobs, the repository packs tasks declare, sit once at their own paths
 * however many copies use them. The repository borrows `repo`'s objects,
 * which its bundle still includes.
 */
async function commitCopies(
  repo: string,
  copies: Map<string, TaskCopy>,
  shared: Map<string, string>,
  dir: string
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const trees = [...new Set([...copies.values()].map(({ tree }) => tree))];
  const scripts = [
    ...new Set(
      [...copies.values()].flatMap(({ solve }) =>
        solve === undefined ? [] : [solve]
      )
    ),
  ];
  const [objects, listings, blobs] = await Promise.all([
    gitOutput(repo, ['rev-parse', '--git-path', 'objects'], undefined),
    Promise.all(
      trees.map((tree) =>
        gitOutput(repo, ['ls-tree', '-r', '-z', tree], undefined)
      )
    ),
    Promise.all(
      scripts.map((solve) =>
        gitOutput(repo, ['hash-object', '-w', '--stdin'], undefined, {
          input: solve,
        })
      )
    ),
    gitOutput(dir, ['init', '-q', '-b', 'main'], undefined),
  ]);

  await writeFile(
    path.join(dir, '.git', 'objects', 'info', 'alternates'),
    path.resolve(repo, objects)
  );
  const index = [...copies].flatMap(([name, { tree, solve }]) => {
    const files = listings[trees.indexOf(tree)].split('\0').filter(Boolean);
    return (
      solve === undefined
        ? files
        : [
            // Harbor's oracle prefers a step's own solution over the task's.
            ...files.filter(
              (entry) =>
                !/^(?:steps\/[^/]+\/)?solution\//.test(
                  entry.slice(entry.indexOf('\t') + 1)
                )
            ),
            `100755 blob ${blobs[scripts.indexOf(solve)]}\tsolution/solve.sh`,
          ]
    ).map((entry) => entry.replace('\t', `\ttasks/${name}/`));
  });
  for (const [file, blob] of shared) index.push(`100644 blob ${blob}\t${file}`);
  await gitOutput(dir, ['update-index', '-z', '--index-info'], undefined, {
    input: `${index.join('\0')}\0`,
  });
  const commit = await gitOutput(
    dir,
    [
      'commit-tree',
      await gitOutput(dir, ['write-tree'], undefined),
      '-m',
      'droid dataset verify',
    ],
    undefined,
    { env: SNAPSHOT_IDENTITY }
  );
  await gitOutput(dir, ['update-ref', 'refs/heads/main', commit], undefined);
  return commit;
}

/** Uploads the snapshot and starts its verification, waiting while the user's eval task slots are full. */
async function startVerification(
  request: TaskVerificationUploadRequest,
  bundle: FrozenArtifact
): Promise<string> {
  const reservation = await requestEvaluationsApi(
    VERIFICATIONS_PATH,
    TaskVerificationUploadResponseSchema,
    undefined,
    { body: request }
  );
  await upload(
    'bundle',
    reservation.upload_url,
    reservation.upload_headers,
    bundle,
    undefined,
    'Nothing ran.'
  );
  for (
    let delay = SLOT_WAIT_MS;
    ;
    delay = Math.min(delay * 2, SLOT_WAIT_MAX_MS)
  ) {
    try {
      await requestEvaluationsApi(
        `${VERIFICATIONS_PATH}/${reservation.upload_id}`,
        TaskVerificationStatusSchema,
        undefined,
        { body: {} }
      );
      return reservation.upload_id;
    } catch (error) {
      if (getHttpStatus(error) !== 429) throw error;
      await sleep(delay);
    }
  }
}

/** Resolves with the verification's outputs once its runner exits. */
async function waitForVerification(statusPath: string): Promise<string> {
  const started = Date.now();
  let failures = 0;
  for (let delay = POLL_MS; ; delay = Math.min(delay * 2, POLL_MAX_MS)) {
    let status: TaskVerificationStatus | undefined;
    try {
      status = await requestEvaluationsApi(
        statusPath,
        TaskVerificationStatusSchema,
        undefined
      );
      failures = 0;
    } catch (error) {
      const httpStatus = getHttpStatus(error);
      // E2B lists a new runner only after a moment, so its status reads 404 until then.
      const unlisted =
        httpStatus === 404 && Date.now() - started < RUNNER_LISTING_GRACE_MS;
      // The runner keeps going whether or not one status read fails.
      if (
        !unlisted &&
        (!isTransient(httpStatus) || ++failures >= POLL_FAILURES)
      )
        throw error;
    }
    if (status?.finished) return status.archive;
    await sleep(delay);
  }
}

function traceOutcome(trace: VerificationTrace, trial: string): TrialOutcome {
  // Scoring seeds each expected reward as null before it runs.
  const rewards = Object.values(trace.rewards).flatMap((reward) =>
    reward ? [reward.score * reward.weight] : []
  );
  const error = trace.errors.at(-1);
  const { agent, scoring } = trace.timing;
  return {
    trial,
    reward: rewards.length ? rewards.reduce((a, b) => a + b, 0) : null,
    ...(error && { error: `${error.type}: ${error.message}` }),
    ...(agent.end > 0 && { seconds: agent.end - agent.start }),
    ...(scoring.end > 0 && { verifierSeconds: scoring.end - scoring.start }),
    ctrf: CTRF_PATHS.some((file) => existsSync(path.join(trial, file))),
  };
}

/**
 * Unpacks the runner's outputs and judges each copy from its verifiers
 * trace, moving the copy's Harbor trial directory to `logs/<copies' value>`,
 * where builders and reviewers read it.
 */
async function unpackVerification(
  archive: string,
  scratch: string,
  copies: Map<string, string>
): Promise<{ logs: string; outcomes: Map<string, TrialOutcome> }> {
  const run = path.join(scratch, 'run');
  const logs = path.join(scratch, 'trials');
  await mkdir(run, { recursive: true });
  await mkdir(logs, { recursive: true });
  const tarball = path.join(scratch, 'run.tgz');
  await writeFile(tarball, Buffer.from(archive, 'base64'));
  await execFileAsync('tar', ['-xzf', tarball, '-C', run]);
  const outcomes = new Map<string, TrialOutcome>();
  const tracesFile = path.join(run, 'traces.jsonl');
  const lines = existsSync(tracesFile)
    ? (await readFile(tracesFile, 'utf8')).split('\n').filter(Boolean)
    : [];
  for (const line of lines) {
    for (const trace of VerificationEpisodeSchema.parse(JSON.parse(line))
      .traces) {
      // `[task] name` is shared by every copy, so traces are matched by copy directory.
      const copy = path.basename(trace.task.data.task_dir);
      const target = copies.get(copy);
      if (target === undefined) continue;
      const trial = path.join(logs, target);
      const source = path.join(run, 'trials', path.basename(trace.id));
      await mkdir(path.dirname(trial), { recursive: true });
      if (existsSync(source)) await rename(source, trial);
      outcomes.set(copy, traceOutcome(trace, trial));
    }
  }
  const runnerLog = path.join(run, RUNNER_LOG);
  if (existsSync(runnerLog))
    await rename(runnerLog, path.join(logs, RUNNER_LOG));
  await Promise.all(
    [run, tarball].map((target) => rm(target, { recursive: true, force: true }))
  );
  return { logs, outcomes };
}

function startFailure(error: unknown): DroidCommandError {
  if (error instanceof DroidCommandError) return error;
  const status = getHttpStatus(error);
  const reason =
    status === 401
      ? 'sign in to Factory and try again'
      : status === 403
        ? 'evaluations are not enabled for this organization'
        : status === undefined
          ? toError(error).message
          : `HTTP ${status}`;
  return new DroidCommandError(
    DroidCommandFailureCode.InvalidInput,
    `Could not start the verification run: ${reason}. Nothing was verified.`
  );
}

function judgeTrial(
  label: string,
  trial: TrialOutcome | undefined,
  reward: number,
  problems: string[]
): TrialOutcome | undefined {
  if (!trial) problems.push(`The verification run reported no ${label} trial.`);
  else if (trial.error)
    problems.push(`${label} trial ${trial.trial} errored: ${trial.error}`);
  else if (trial.reward === null)
    problems.push(
      `${label} trial ${trial.trial} wrote no reward: tests/test.sh must write /logs/verifier/reward.txt, or reward.json with a "reward" key, whatever the outcome.`
    );
  else if (trial.reward !== reward)
    problems.push(
      `${label} trial ${trial.trial} scored ${trial.reward}, expected ${reward}.`
    );
  return trial;
}

interface Script {
  file: string;
  text: string;
  expected?: 0 | 1;
}

/** A script runs for every task; a directory runs its `<task>.sh` for each task that has one. */
async function taskScripts(
  { solutions, expectPass, expectFail }: SolutionScripts,
  task: string
): Promise<Script[]> {
  const groups: [string[], 0 | 1 | undefined][] = [
    [solutions, undefined],
    [expectPass, 1],
    [expectFail, 0],
  ];
  const scripts = await Promise.all(
    groups.flatMap(([paths, expected]) =>
      paths.map(async (entry): Promise<Script | undefined> => {
        let file = path.resolve(entry);
        if ((await stat(file)).isDirectory()) {
          file = path.join(file, `${task}.sh`);
          if (!existsSync(file)) return undefined;
        }
        return { file, text: await readFile(file, 'utf8'), expected };
      })
    )
  );
  return scripts.filter((script) => script !== undefined);
}

/** `size` of `names`, chosen by `seed` alone, so the same seed picks the same tasks. */
function sampleTasks(names: string[], size: number, seed: string): string[] {
  const rank = (name: string) =>
    createHash('sha256').update(`${seed}\0${name}`).digest('hex');
  return names
    .map((name) => ({ name, rank: rank(name) }))
    .sort((a, b) => a.rank.localeCompare(b.rank))
    .slice(0, size)
    .map(({ name }) => name)
    .sort();
}

async function selectTasks(
  root: string,
  tasksDir: string,
  { tasks, all, sample, seed = '0' }: TaskSelection
): Promise<string[]> {
  if (all && tasks.length)
    throw new DroidCommandError(
      DroidCommandFailureCode.InvalidInput,
      'Pass --task or --all, not both.'
    );
  if (!tasks.length && !all && sample === undefined)
    throw new DroidCommandError(
      DroidCommandFailureCode.InvalidInput,
      'Name the tasks to verify with --task, or pass --all or --sample.'
    );
  const names = tasks.length
    ? [...new Set(tasks)]
    : await listTasks(path.join(root, tasksDir));
  if (!names.length)
    throw new DroidCommandError(
      DroidCommandFailureCode.InvalidInput,
      `No directory under ${path.join(root, tasksDir)} has a ${TASK_MARKER}.`
    );
  return sample === undefined ? names : sampleTasks(names, sample, seed);
}

/** One task's part of a verification: its copies, named as uploaded, and where each trial lands. */
interface TaskPlan {
  result: TaskVerification;
  tree: string;
  agentTimeout?: number;
  runReference: boolean;
  scripts: Script[];
  copies: Map<string, TaskCopy & { kind: string }>;
  shared: Map<string, string>;
}

/**
 * Groups plans into runs of at most `DEFAULT_EVAL_RUN_TASK_CONCURRENCY_LIMIT`
 * copies, the most one runner starts at once unless the org changed its
 * per-run limit, keeping each task's copies together.
 */
function chunkPlans(plans: TaskPlan[]): TaskPlan[][] {
  const chunks: TaskPlan[][] = [];
  let size = Infinity;
  for (const plan of plans) {
    if (size + plan.copies.size > DEFAULT_EVAL_RUN_TASK_CONCURRENCY_LIMIT) {
      chunks.push([]);
      size = 0;
    }
    chunks[chunks.length - 1].push(plan);
    size += plan.copies.size;
  }
  return chunks;
}

function judgePlan(
  { result, runReference, scripts, copies, agentTimeout }: TaskPlan,
  outcomes: Map<string, TrialOutcome>,
  logs: string
): void {
  const { problems, warnings } = result;
  const outcome = (kind: string) =>
    outcomes.get(
      [...copies].find(([, copy]) => copy.kind === kind)?.[0] ?? kind
    );
  const ran = [...copies.keys()].some((name) => outcomes.has(name));
  if (!ran)
    problems.push(
      `The verification ended before any trial ran; read ${path.join(logs, RUNNER_LOG)}.`
    );
  else if (runReference) {
    result.oracle = judgeTrial('oracle', outcome('oracle'), 1, problems);
    result.nop = judgeTrial('nop', outcome('nop'), 0, problems);
  }
  result.solutions = scripts.map(({ file, expected }, index) => {
    const label = `solution-${index + 1}`;
    const trial = outcome(label);
    if (expected !== undefined && ran)
      judgeTrial(label, trial, expected, problems);
    return {
      solution: file,
      ...(expected !== undefined && { expected }),
      ...trial,
    };
  });

  const { oracle } = result;
  const { seconds: agentSeconds = 0 } = oracle ?? {};
  if (oracle && !oracle.ctrf)
    warnings.push(
      'The verifier wrote no /logs/verifier/ctrf.json, so eval runs cannot show how many checks each trial passed.'
    );
  if (agentTimeout && agentSeconds > agentTimeout * ORACLE_TIMEOUT_SHARE)
    warnings.push(
      `The reference solution took ${Math.round(agentSeconds)}s of the ${agentTimeout}s agent timeout; raise [agent].timeout_sec or the resources so a valid agent solution has room.`
    );
  result.logs = logs;
}

/** Runs one chunk in one hosted eval run, filling in each task's outcomes. */
async function runChunk(
  root: string,
  workspace: string,
  plans: TaskPlan[],
  label: string
): Promise<void> {
  const copies = new Map(plans.flatMap((plan) => [...plan.copies]));
  const shared = new Map(plans.flatMap((plan) => [...plan.shared]));
  const staging = await mkdtemp(
    path.join(os.tmpdir(), 'factory-dataset-verify-')
  );
  let verificationId: string;
  try {
    const snapshotRepo = path.join(staging, 'snapshot');
    const commit = await commitCopies(root, copies, shared, snapshotRepo);
    const bundle = await createBundle(snapshotRepo, staging, undefined);
    verificationId = await startVerification(
      {
        git_commit_id: commit,
        bundle_digest: bundle.digest,
        bundle_size: bundle.size,
        tasks: [...copies.keys()].map((name) => ({
          name,
          path: `tasks/${name}`,
        })),
      },
      bundle
    );
  } catch (error) {
    const problem =
      getHttpStatus(error) === 400
        ? `Eval runs cannot run this task: ${getRejectionReason(error) ?? 'the upload was rejected'}`
        : toError(startFailure(error)).message;
    for (const { result } of plans) result.problems.push(problem);
    return;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }

  let archive: string;
  try {
    archive = await waitForVerification(
      `${VERIFICATIONS_PATH}/${verificationId}`
    );
  } catch (error) {
    const problem = `Could not read the verification run's result: ${toError(error).message}`;
    for (const { result } of plans) result.problems.push(problem);
    return;
  }
  await mkdir(path.join(workspace, 'verify'), { recursive: true });
  const scratch = await mkdtemp(path.join(workspace, 'verify', `${label}-`));
  const { logs, outcomes } = await unpackVerification(
    archive,
    scratch,
    new Map(
      plans.flatMap(({ result, copies: own }) =>
        [...own].map(([name, { kind }]): [string, string] => [
          name,
          plans.length === 1 ? kind : path.join(result.task, kind),
        ])
      )
    )
  );
  for (const plan of plans) judgePlan(plan, outcomes, logs);
}

/**
 * Runs the selected tasks, in the sandboxes eval runs use, on exactly the
 * content a commit would publish: each task's reference solution and an
 * empty attempt, unless that content already passed, plus each solution
 * script in place of the reference. Tasks share hosted eval runs of at most
 * `DEFAULT_EVAL_RUN_TASK_CONCURRENCY_LIMIT` copies each. Records each pass under the
 * task's tree id.
 */
export async function verifyTasks({
  repo,
  tasksDir,
  selection,
  scripts,
}: {
  repo: string;
  tasksDir: string;
  selection: TaskSelection;
  scripts: SolutionScripts;
}): Promise<TaskVerification[]> {
  const root = await repositoryRoot(repo);
  const workspace = requireBenchmarkWorkspace(root);
  const names = await selectTasks(root, tasksDir, selection);
  const single = names.length === 1;
  const planned: (TaskPlan | undefined)[] = [];
  const sharedFiles: SharedFileCache = new Map();
  const { results } = await promisePool(
    names.map((task, index) => async (): Promise<TaskVerification> => {
      const [{ check, tree, agentTimeout, shared }, own] = await Promise.all([
        inspectTask(root, tasksDir, task, sharedFiles),
        taskScripts(scripts, task),
      ]);
      const result: TaskVerification = {
        ...check,
        verified: false,
        solutions: [],
      };
      if (result.problems.length || !tree) return result;
      const runReference = !existsSync(verificationRecordPath(workspace, tree));
      if (!runReference && !own.length) {
        result.verified = true;
        return result;
      }
      // Every copy runs the oracle agent, so an empty solve.sh is the empty attempt.
      // Copy names are fixed so they fit the task name limit whatever the task is called.
      const prefix = single ? '' : `t${index + 1}-`;
      const copies: TaskPlan['copies'] = new Map();
      const add = (kind: string, solve?: string) =>
        copies.set(`${prefix}${kind}`, { tree, solve, kind });
      if (runReference) {
        add('oracle');
        add('nop', '');
      }
      own.forEach(({ text }, at) => add(`solution-${at + 1}`, text));
      planned[index] = {
        result,
        tree,
        agentTimeout,
        runReference,
        scripts: own,
        copies,
        shared: shared ?? new Map(),
      };
      return result;
    }),
    CHECK_CONCURRENCY
  );
  const plans = planned.filter((plan) => plan !== undefined);

  await promisePool(
    chunkPlans(plans).map(
      (chunk) => () =>
        runChunk(
          root,
          workspace,
          chunk,
          chunk.length === 1 ? chunk[0].result.task : 'batch'
        )
    ),
    PARALLEL_VERIFICATIONS
  );

  for (const { result, tree, runReference } of plans) {
    result.verified = !result.problems.length;
    if (result.verified && runReference) {
      const record = verificationRecordPath(workspace, tree);
      await mkdir(path.dirname(record), { recursive: true });
      await writeFile(
        record,
        JSON.stringify({
          task: result.task,
          verifiedAt: new Date().toISOString(),
        })
      );
    }
  }
  return results.filter((result) => result !== undefined);
}
