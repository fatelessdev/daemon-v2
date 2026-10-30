import { ToolExecutionErrorType } from '@factory/common/session';

/** Carries a model-ready tool error that bypasses HTTP status mapping. */
export class EvaluationToolError extends Error {
  readonly llmError: string;

  readonly errorType:
    | ToolExecutionErrorType.ExternalAPIError
    | ToolExecutionErrorType.InvalidParameterLLMError;

  constructor({
    llmError,
    errorType = ToolExecutionErrorType.InvalidParameterLLMError,
  }: {
    llmError: string;
    errorType?: EvaluationToolError['errorType'];
  }) {
    super('Evaluation tool request failed');
    this.name = 'EvaluationToolError';
    this.llmError = llmError;
    this.errorType = errorType;
  }
}
