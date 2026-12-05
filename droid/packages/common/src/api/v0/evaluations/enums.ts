/** How a reported, and therefore finished, trial ended. */
export enum EvaluationTrialOutcome {
  Passed = 'passed',
  Failed = 'failed',
  Errored = 'errored',
  Unscored = 'unscored',
}

export enum EvaluationSortDirection {
  Asc = 'asc',
  Desc = 'desc',
}

export enum EvaluationRunSortField {
  StartedAt = 'startedAt',
  FinishedAt = 'finishedAt',
  Dataset = 'dataset',
  Model = 'model',
  Status = 'status',
  Accuracy = 'accuracy',
}
