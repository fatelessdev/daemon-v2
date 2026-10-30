export const CONNECTOR_TOOL_CALL_SUMMARY_KEY = '__summary';

export const TOOL_CALL_SUMMARY_PATTERN = /^[A-Z]\S*(?:\s+\S+){2,7}$/;

const TOOL_CALL_SUMMARY_DESCRIPTION = `REQUIRED: A Sentence cased summary of what the tool call is doing, 3-8 words long.

Examples:
- "Query recent deployment failures"
- "List open pull requests"
- "Create the tracking issue"
- "Update the project status"`;

export const TOOL_CALL_SUMMARY_JSON_SCHEMA = {
  type: 'string',
  pattern: TOOL_CALL_SUMMARY_PATTERN.source,
  description: TOOL_CALL_SUMMARY_DESCRIPTION,
} as const;
