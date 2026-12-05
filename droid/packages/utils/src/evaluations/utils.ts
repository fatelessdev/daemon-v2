import { parse as parseToml, TomlError } from 'smol-toml';

import {
  DATASET_LATEST_TAG,
  DatasetTaskMetadataSchema,
  FACTORY_DATASET_REF_PREFIX,
  FactoryDatasetRefSchema,
  FactoryTaskMetadataSchema,
} from '@factory/common/api/datasets';
import { TERMINAL_EVAL_RUN_STATUSES } from '@factory/common/api/evaluations';
import { EvaluationTrialOutcome } from '@factory/common/api/v0/evaluations';

import {
  HARNESS_CONFIG_ERROR_TYPES,
  UNMEASURED_TRIAL_FAILURE_MODES,
} from './constants';

import type {
  DatasetRepositorySources,
  DatasetTaskMetadata,
  DatasetVersionRef,
} from '@factory/common/api/datasets';
import type {
  EvaluationArtifact,
  EvaluationTrial,
} from '@factory/common/api/v0/evaluations';

/** The tag or digest `ref` selects, as `@<ref>` names it. */
export function formatDatasetVersionRef(ref: DatasetVersionRef): string {
  return 'digest' in ref ? ref.digest : ref.tag;
}

/** The reference `FactoryDatasetRefSchema` parses back; `latest` stays implicit. */
export function formatFactoryDatasetRef({
  name,
  ref,
}: {
  name: string;
  ref: DatasetVersionRef;
}): string {
  const version = formatDatasetVersionRef(ref);
  return version === DATASET_LATEST_TAG
    ? `${FACTORY_DATASET_REF_PREFIX}${name}`
    : `${FACTORY_DATASET_REF_PREFIX}${name}@${version}`;
}

export function datasetRefName(ref: string): string {
  return FactoryDatasetRefSchema.parse(ref).name;
}

/** Reported trials are finished; an exception outranks any reward it produced. */
export function getEvaluationTrialOutcome(
  trial: Pick<EvaluationTrial, 'exceptionType' | 'passed'>
): EvaluationTrialOutcome {
  if (trial.exceptionType !== null) return EvaluationTrialOutcome.Errored;
  if (trial.passed === null) return EvaluationTrialOutcome.Unscored;
  return trial.passed
    ? EvaluationTrialOutcome.Passed
    : EvaluationTrialOutcome.Failed;
}

/**
 * A trial measured nothing when the runner reports it so (an attempt Harbor
 * retried, or a reward Harbor's error policy calls invalid), it raised before
 * its agent started, or it raised a harness configuration error. Every other
 * trial is its agent's result, scored on its reward, a missing reward
 * counting as 0.
 */
export function isUnmeasuredEvalTrial({
  failureMode,
  exceptionType,
  agentExecutionStartedAt,
}: {
  failureMode?: string;
  exceptionType?: string;
  agentExecutionStartedAt?: string;
}): boolean {
  return (
    UNMEASURED_TRIAL_FAILURE_MODES.includes(failureMode ?? '') ||
    (exceptionType !== undefined &&
      (agentExecutionStartedAt === undefined ||
        HARNESS_CONFIG_ERROR_TYPES.includes(exceptionType)))
  );
}

/** A run has ended once it records a finish time or a terminal status. */
export function isTerminalEvalRun(run: {
  status?: string | null;
  finishedAt?: string | null;
}): boolean {
  return (
    run.finishedAt != null ||
    TERMINAL_EVAL_RUN_STATUSES.includes(run.status ?? '')
  );
}

export function getEvaluationTrialKey({
  taskId,
  trialName,
}: Pick<EvaluationArtifact | EvaluationTrial, 'taskId' | 'trialName'>) {
  return `${taskId}/${trialName}`;
}

interface EvalArtifactObjectRef {
  firestoreOrgId: string;
  evalRunId: string;
  taskId: string;
  sha256: string;
  relativePath: string;
}

/** Org-scoped, content-addressed object name for one run artifact. */
export function evalArtifactObjectName({
  firestoreOrgId,
  evalRunId,
  taskId,
  sha256,
  relativePath,
}: EvalArtifactObjectRef): string {
  // Match Python's urllib.parse.quote(value, safe='') used by the writer.
  const encodeSegment = (value: string) =>
    encodeURIComponent(value).replace(
      /[!'()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
    );
  const basename = relativePath.split('/').at(-1) ?? '';
  return `orgs/${encodeSegment(firestoreOrgId)}/${evalRunId}/${encodeSegment(taskId)}/${sha256}/${basename}`;
}

const TASK_SEGMENT = 3;

/**
 * Whether `objectName` stores the artifact: the name `evalArtifactObjectName`
 * gives it or, for a task renamed from `<prefix>/<folder>` to its folder
 * after upload, the same name under the prefixed task.
 */
export function isEvalArtifactObjectName(
  objectName: string,
  artifact: EvalArtifactObjectRef
): boolean {
  if (objectName === evalArtifactObjectName(artifact)) return true;
  if (!artifact.taskId || artifact.taskId.includes('/')) return false;
  const storedTask = objectName.split('/')[TASK_SEGMENT];
  if (!storedTask) return false;
  let decodedTask: string;
  try {
    decodedTask = decodeURIComponent(storedTask);
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
  const suffix = `/${artifact.taskId}`;
  if (decodedTask.length <= suffix.length || !decodedTask.endsWith(suffix)) {
    return false;
  }
  return (
    objectName === evalArtifactObjectName({ ...artifact, taskId: decodedTask })
  );
}

/** Files that belong to no reported trial, such as the runner log. */
export function getEvaluationRunLevelArtifacts(
  artifacts: EvaluationArtifact[],
  trials: EvaluationTrial[]
) {
  const trialKeys = new Set(trials.map(getEvaluationTrialKey));
  return artifacts.filter(
    (artifact) => !trialKeys.has(getEvaluationTrialKey(artifact))
  );
}

/** The verifier requires `--model`; every launcher selects model and effort this way. */
export function buildEvaluationDroidCliFlags(
  model: string,
  reasoningEffort: string
): string[] {
  return ['--model', model, '--reasoning-effort', reasoningEffort];
}
/** Shares one task-concurrency budget across runs: 5 across 2 is 3 and 2. */
export function splitEvaluationTaskConcurrency(
  total: number,
  runs: number
): number[] {
  return Array.from(
    { length: runs },
    (_, index) => Math.floor(total / runs) + (index < total % runs ? 1 : 0)
  );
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
):
  | {
      metadata?: DatasetTaskMetadata;
      repositories?: DatasetRepositorySources;
    }
  | { problem: string } {
  let config: Record<string, unknown>;
  try {
    config = parseToml(text);
  } catch (error) {
    if (error instanceof TomlError) {
      return { problem: `${label} is not valid TOML: ${error.message}` };
    }
    throw error;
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
  const declared = isTable(config.metadata)
    ? config.metadata.repositories
    : undefined;
  const repositories =
    FactoryTaskMetadataSchema.shape.repositories.safeParse(declared);
  if (!repositories.success)
    return {
      problem: `${label} has invalid [metadata] repositories: ${repositories.error.issues
        .map((issue) => `${issue.path.join('.')} ${issue.message}`)
        .join('; ')}`,
    };
  return {
    ...(Object.keys(metadata.data).length && { metadata: metadata.data }),
    ...(repositories.data && { repositories: repositories.data }),
  };
}

/** One key per task content version; task names never contain `@`. */
export function taskVersionKey({
  name,
  digest,
}: {
  name: string;
  digest: string;
}): string {
  return `${name}@${digest}`;
}
