import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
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
import { TaskVerificationStatusSchema } from '@factory/common/api/evaluations';
import { promisePool } from '@factory/utils/promise';
import { sleep } from '@factory/utils/time';

import { readGitBlobs } from '@/services/git-operations';
import { TASK_MARKER } from '@/tools/executors/client/evaluations/constants';
import { upload } from '@/tools/executors/client/evaluations/create-dataset';
import {
  checkTree,
  createBundle,
  gitOutput,
  gitText,
  listTree,
  parseTaskConfig,
  requireBenchmarkWorkspace,
  verificationRecordPath,
} from '@/tools/executors/client/evaluations/dataset-review';
import { EvaluationToolError } from '@/tools/executors/client/evaluations/errors';
import {
  evaluationErrorMessage,
  getHttpStatus,
  getRejectionReason,
  isTransient,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';
import type { FrozenArtifact } from '@/tools/executors/client/evaluations/types';

import type { TaskVerificationUploadRequest } from '@factory/common/api/datasets';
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
const SLOT_WAIT_MS = 5_000;
const SLOT_WAIT_MAX_MS = 30_000;
const CHECK_CONCURRENCY = 8;
/** An oracle run that uses more than this share of the agent timeout leaves too little room for agents. */
const ORACLE_TIMEOUT_SHARE = 0.5;
const VERIFIER_BUDGET_SECONDS = 300;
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
    throw new EvaluationToolError({
      llmError: `${root} is not a Git repository. Run git init -b main there first.`,
    });
  if (prefix)
    throw new EvaluationToolError({
      llmError: `${root} is inside a Git repository but is not its root; pass the repository root.`,
    });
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
): number | undefined {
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
    ? parsed.metadata?.limits?.agentTimeoutSeconds
    : undefined;
}

async function inspectTask(
  root: string,
  tasksDir: string,
  task: string
): Promise<{ check: TaskCheck; tree?: string; agentTimeout?: number }> {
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
  const agentTimeout = checkTaskFiles(modes, texts, problems, warnings);
  return { check, tree, agentTimeout };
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
    throw new EvaluationToolError({
      llmError: `No directory under ${path.join(root, tasksDir)} has a ${TASK_MARKER}.`,
    });
  const { results } = await promisePool(
    names.map(
      (task) => () =>
        inspectTask(root, tasksDir, task).then(
          ({ check }) => check,
          (error: unknown): TaskCheck => ({
            task,
            problems: [evaluationErrorMessage(error)],
            warnings: [],
          })
        )
    ),
    CHECK_CONCURRENCY
  );
  return results.filter((check) => check !== undefined);
}

/**
 * Commits each copy of `tree` as its own task of a one-commit repository at
 * `dir`, so the copies share one environment template in the eval run. A
 * copy with a script runs that script as its solve.sh, in every step. The
 * repository borrows `repo`'s objects, which its bundle still includes.
 */
async function commitCopies(
  repo: string,
  tree: string,
  copies: Map<string, string | undefined>,
  dir: string
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const scripts = [
    ...new Set([...copies.values()].filter((solve) => solve !== undefined)),
  ];
  const [objects, entries, blobs] = await Promise.all([
    gitOutput(repo, ['rev-parse', '--git-path', 'objects'], undefined),
    gitOutput(repo, ['ls-tree', '-r', '-z', tree], undefined),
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
  const files = entries.split('\0').filter(Boolean);
  const index = [...copies].flatMap(([name, solve]) =>
    (solve === undefined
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
    ).map((entry) => entry.replace('\t', `\ttasks/${name}/`))
  );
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
    request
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
        {}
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
      // The runner keeps going whether or not one status read fails.
      if (!isTransient(getHttpStatus(error)) || ++failures >= POLL_FAILURES)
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
 * Unpacks the runner's outputs and judges each task from its verifiers
 * trace, moving the task's Harbor trial directory to `logs/<task>/`, where
 * builders and reviewers read it.
 */
async function unpackVerification(
  archive: string,
  scratch: string,
  tasks: string[]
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
      const task = path.basename(trace.task.data.task_dir);
      if (!tasks.includes(task)) continue;
      const trial = path.join(logs, task);
      const source = path.join(run, 'trials', path.basename(trace.id));
      if (existsSync(source)) await rename(source, trial);
      outcomes.set(task, traceOutcome(trace, trial));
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

function startFailure(error: unknown): EvaluationToolError {
  if (error instanceof EvaluationToolError) return error;
  const status = getHttpStatus(error);
  const reason =
    status === 401
      ? 'sign in to Factory and try again'
      : status === 403
        ? 'evaluations are not enabled for this organization'
        : status === undefined
          ? evaluationErrorMessage(error)
          : `HTTP ${status}`;
  return new EvaluationToolError({
    llmError: `Could not start the verification run: ${reason}. Nothing was verified.`,
  });
}

function judgeTrial(
  label: 'oracle' | 'nop',
  trial: TrialOutcome | undefined,
  problems: string[]
): TrialOutcome | undefined {
  const reward = label === 'oracle' ? 1 : 0;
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

/**
 * Runs one hosted eval run, in the sandboxes eval runs use, on exactly the
 * content a commit would publish: the reference solution and an empty
 * attempt, unless that content already passed, plus each of `solutions` in
 * place of the reference. Records a pass under the content's tree id.
 */
export async function verifyTask({
  repo,
  tasksDir,
  task,
  solutions,
}: {
  repo: string;
  tasksDir: string;
  task: string;
  solutions: string[];
}): Promise<TaskVerification> {
  const root = await repositoryRoot(repo);
  const workspace = requireBenchmarkWorkspace(root);
  const scripts = await Promise.all(
    solutions.map(async (file) => ({
      file: path.resolve(file),
      text: await readFile(file, 'utf8'),
    }))
  );
  const { check, tree, agentTimeout } = await inspectTask(root, tasksDir, task);
  const result: TaskVerification = { ...check, verified: false, solutions: [] };
  const { problems, warnings } = result;
  if (problems.length || !tree) return result;
  const runReference = !existsSync(verificationRecordPath(workspace, tree));
  if (!runReference && !scripts.length) {
    result.verified = true;
    return result;
  }

  // Every copy runs the oracle agent, so an empty solve.sh is the empty attempt.
  // Copy names are fixed so they fit the task name limit whatever the task is called.
  const copies = new Map<string, string | undefined>();
  if (runReference) copies.set('oracle', undefined).set('nop', '');
  scripts.forEach(({ text }, index) =>
    copies.set(`solution-${index + 1}`, text)
  );
  const staging = await mkdtemp(
    path.join(os.tmpdir(), 'factory-dataset-verify-')
  );
  let verificationId: string;
  try {
    const snapshotRepo = path.join(staging, 'snapshot');
    const commit = await commitCopies(root, tree, copies, snapshotRepo);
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
    if (getHttpStatus(error) !== 400) throw startFailure(error);
    problems.push(
      `Eval runs cannot run this task: ${getRejectionReason(error) ?? 'the upload was rejected'}`
    );
    return result;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }

  const archive = await waitForVerification(
    `${VERIFICATIONS_PATH}/${verificationId}`
  );
  await mkdir(path.join(workspace, 'verify'), { recursive: true });
  const scratch = await mkdtemp(path.join(workspace, 'verify', `${task}-`));
  const { logs, outcomes } = await unpackVerification(archive, scratch, [
    ...copies.keys(),
  ]);

  if (!outcomes.size)
    problems.push(
      `The verification ended before any trial ran; read ${path.join(logs, RUNNER_LOG)}.`
    );
  else if (runReference) {
    result.oracle = judgeTrial('oracle', outcomes.get('oracle'), problems);
    result.nop = judgeTrial('nop', outcomes.get('nop'), problems);
  }
  result.solutions = scripts.map(({ file }, index) => ({
    solution: file,
    ...outcomes.get(`solution-${index + 1}`),
  }));

  const { oracle } = result;
  const { seconds: agentSeconds = 0, verifierSeconds = 0 } = oracle ?? {};
  if (oracle && !oracle.ctrf)
    warnings.push(
      'The verifier wrote no /logs/verifier/ctrf.json, so eval runs cannot show how many checks each trial passed.'
    );
  if (verifierSeconds > VERIFIER_BUDGET_SECONDS)
    problems.push(
      `The reference solution's verifier took ${Math.round(verifierSeconds)}s, over the ${VERIFIER_BUDGET_SECONDS}s budget that every eval trial and pilot run pays; make it cheaper as the Check and verify section of dataset-create describes.`
    );
  if (agentTimeout && agentSeconds > agentTimeout * ORACLE_TIMEOUT_SHARE)
    warnings.push(
      `The reference solution took ${Math.round(agentSeconds)}s of the ${agentTimeout}s agent timeout; raise [agent].timeout_sec or the resources so a valid agent solution has room.`
    );

  result.verified = !problems.length;
  if (result.verified && runReference) {
    const record = verificationRecordPath(workspace, tree);
    await mkdir(path.dirname(record), { recursive: true });
    await writeFile(
      record,
      JSON.stringify({ task, verifiedAt: new Date().toISOString() })
    );
  }
  result.logs = logs;
  return result;
}
