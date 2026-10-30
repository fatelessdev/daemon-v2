export enum ToolResultSystemErrorType {
  InvalidToolIdLLMError = 'invalidToolIdLLMError',
  DroidFrameworkError = 'droidFrameworkError',
  UserRejection = 'userRejection',
  UserCancellation = 'userCancellation',
  ExecutionTimeoutError = 'executionTimeoutError',
}

export enum ToolExecutionErrorType {
  InvalidParameterLLMError = 'invalidParameterLLMError',
  EnvironmentStateError = 'environmentStateError',
  ExternalAPIError = 'externalAPIError',
  NoResultsFoundError = 'noResultsFoundError',
  ToolInternalError = 'toolInternalError',
}

export enum ScriptFailureCategory {
  ProgramSyntax = 'program_syntax',
  ProgramRuntime = 'program_runtime',
  NestedTool = 'nested_tool',
  OutputLimit = 'output_limit',
  TaskCleanup = 'task_cleanup',
  WorkerStartup = 'worker_startup',
  WorkerRuntime = 'worker_runtime',
  Persistence = 'persistence',
  RunNotFound = 'run_not_found',
  Unknown = 'unknown',
}

export enum ToolCallConfirmationStatus {
  Pending = 'pending',
  NotRequired = 'not_required',
  Confirmed = 'confirmed',
  Rejected = 'rejected',
}

export enum ToolExecutionStatus {
  Pending = 'pending',
  Rejected = 'rejected',
  Loading = 'loading',
  Success = 'success',
  Error = 'error',
  Canceled = 'canceled',
}
