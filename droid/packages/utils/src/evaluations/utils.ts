import {
  FACTORY_DATASET_REF_PREFIX,
  FactoryDatasetRefSchema,
} from '@factory/common/api/datasets';
import {
  EvaluationDatasetScope,
  PublicEvaluationDatasetParamsSchema,
  PublicEvaluationDatasetSource,
} from '@factory/common/api/v0/evaluations';
import { ExperimentLedgerOperationOutcome } from '@factory/common/api/v0/experiments';
import { HttpStatusCode } from '@factory/common/http';

import type { DatasetVersionParams } from '@factory/common/api/datasets';
import type {
  EvaluationArtifact,
  EvaluationDatasetRef,
  EvaluationTrial,
} from '@factory/common/api/v0/evaluations';

/** How an Experiment Ledger call ended, from the HTTP status it answered with. */
export function getExperimentLedgerOperationOutcome(
  statusCode: number
): ExperimentLedgerOperationOutcome {
  if (statusCode < 400) return ExperimentLedgerOperationOutcome.Ok;
  if (
    statusCode === HttpStatusCode.Unauthorized ||
    statusCode === HttpStatusCode.Forbidden
  ) {
    return ExperimentLedgerOperationOutcome.Denied;
  }
  if (statusCode === HttpStatusCode.NotFound) {
    return ExperimentLedgerOperationOutcome.NotFound;
  }
  return statusCode < 500
    ? ExperimentLedgerOperationOutcome.Rejected
    : ExperimentLedgerOperationOutcome.Failed;
}

/** Parse an explicit-version dataset reference in the form run submission accepts. */
export function parseEvaluationDatasetRef(
  reference: string
): EvaluationDatasetRef | undefined {
  if (reference.startsWith(FACTORY_DATASET_REF_PREFIX)) {
    const parsed = FactoryDatasetRefSchema.safeParse(reference);
    return parsed.success
      ? { scope: EvaluationDatasetScope.Organization, params: parsed.data }
      : undefined;
  }
  const [name, version, ...extra] = reference.split('@');
  if (name === undefined) return undefined;
  const parsed = PublicEvaluationDatasetParamsSchema.safeParse({
    name,
    version,
    source: name.includes('/')
      ? PublicEvaluationDatasetSource.HarborHub
      : PublicEvaluationDatasetSource.HarborRegistry,
  });
  return parsed.success && !extra.length
    ? { scope: EvaluationDatasetScope.Public, params: parsed.data }
    : undefined;
}

export function formatFactoryDatasetRef({
  name,
  version,
}: DatasetVersionParams): string {
  return `${FACTORY_DATASET_REF_PREFIX}${name}@${version}`;
}

export function isEvaluationTrialFinished(trial: EvaluationTrial): boolean {
  return trial.reward !== null || trial.finishedAt !== null;
}

export function getEvaluationTrialKey({
  taskId,
  trialName,
}: Pick<EvaluationArtifact | EvaluationTrial, 'taskId' | 'trialName'>) {
  return `${taskId}/${trialName}`;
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
