import { CONNECTOR_TOOL_CALL_SUMMARY_KEY } from './constants';

export {
  CONNECTOR_TOOL_CALL_SUMMARY_KEY,
  TOOL_CALL_SUMMARY_JSON_SCHEMA,
  TOOL_CALL_SUMMARY_PATTERN,
} from './constants';

export function getConnectorToolCallSummary(
  input: Record<string, unknown>
): string | undefined {
  const summary = input[CONNECTOR_TOOL_CALL_SUMMARY_KEY];
  if (typeof summary !== 'string') {
    return undefined;
  }

  const trimmedSummary = summary.trim();
  return trimmedSummary.length > 0 ? trimmedSummary : undefined;
}

export function omitConnectorToolCallSummary(
  input: Record<string, unknown>
): Record<string, unknown> {
  const { [CONNECTOR_TOOL_CALL_SUMMARY_KEY]: _summary, ...toolInput } = input;
  return toolInput;
}
