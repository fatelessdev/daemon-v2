export enum PublicEvaluationDatasetSource {
  HarborRegistry = 'harbor-registry',
  HarborHub = 'harbor-hub',
}

export enum EvaluationDatasetScope {
  Organization = 'organization',
  Public = 'public',
}

export enum EvaluationSortDirection {
  Asc = 'asc',
  Desc = 'desc',
}

export enum EvaluationRunSortField {
  StartedAt = 'startedAt',
  Dataset = 'dataset',
  Model = 'model',
  Status = 'status',
  Accuracy = 'accuracy',
}
