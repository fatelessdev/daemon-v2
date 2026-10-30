import type { OutputFormat } from '@factory/droid-sdk-core/protocol/droid';

const STRUCTURED_OUTPUT_CANDIDATE_MAX_CHARS = 4000;

function truncateCandidate(candidate: string): string {
  return candidate.length > STRUCTURED_OUTPUT_CANDIDATE_MAX_CHARS
    ? `${candidate.slice(0, STRUCTURED_OUTPUT_CANDIDATE_MAX_CHARS)}…`
    : candidate;
}

/** Builds the contract for turns whose final assistant message is structured. */
export function buildFinalMessageStructuredOutputInstruction(
  outputFormat: OutputFormat
): string {
  return [
    'The user requested a structured final response.',
    'You may use available tools as needed during the task.',
    'When you are ready to answer, your final assistant message must be a JSON object only, with no Markdown or explanatory text, matching this JSON Schema:',
    JSON.stringify(outputFormat.schema),
  ].join('\n');
}

/** Builds corrective guidance after a final-message submission is rejected. */
export function buildFinalMessageStructuredOutputCorrection(params: {
  candidate: string;
  errorMessage: string;
  outputFormat: OutputFormat;
}): string {
  return [
    'Your previous final response did not satisfy the requested structured output contract.',
    `Validation error: ${params.errorMessage}`,
    'Previous final response:',
    truncateCandidate(params.candidate),
    'Retry now. You may still use tools if necessary, but your final assistant message must be a JSON object only matching this JSON Schema:',
    JSON.stringify(params.outputFormat.schema),
  ].join('\n');
}

/** Builds the contract for children that submit results through StructuredOutput. */
export function buildStructuredOutputToolInstruction(): string {
  return `Record the structured result of this task. This is the final answer channel: call it when the work is complete, with arguments matching the JSON Schema configured for this session.

The task is not complete until the call succeeds. If validation fails, correct every reported violation and retry. After a successful call, stop without writing a prose final answer. An identical retry is safe; a conflicting result is rejected.`;
}

/** Builds corrective tool feedback for rejected StructuredOutput arguments. */
export function buildStructuredOutputToolCorrection(
  errorMessage: string
): string {
  return `Structured output validation failed: ${errorMessage}\nCorrect the arguments and call StructuredOutput again.`;
}

/** Builds an end-of-turn reminder when a child omitted StructuredOutput. */
export function buildMissingStructuredOutputToolReminder(): string {
  return 'This turn requires a structured result. Finish any remaining work, then call StructuredOutput with arguments matching the configured JSON Schema. The turn is not complete until StructuredOutput succeeds.';
}
