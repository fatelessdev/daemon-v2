import { taskCliTool } from '@factory/droid-core/tools/definitions';

import { normalizeToSingleLine } from '@/components/mission-control/utils/compactResultSummary';

/**
 * Get a compact parameter summary for a tool.
 * Returns key information like file paths, commands, patterns, etc.
 */
export function getCompactToolParams(
  _toolName: string,
  input: Record<string, unknown>
): string {
  const filePath =
    (input as { file_path?: unknown }).file_path ||
    (input as { filePath?: unknown }).filePath ||
    (input as { path?: unknown }).path ||
    (input as { folder?: unknown }).folder;
  if (typeof filePath === 'string') {
    const parts = filePath.split('/');
    return parts[parts.length - 1] || filePath;
  }

  const command = (input as { command?: unknown }).command;
  if (typeof command === 'string') {
    return normalizeToSingleLine(command);
  }

  const pattern = (input as { pattern?: unknown }).pattern;
  if (typeof pattern === 'string') {
    return `"${pattern}"`;
  }

  const url = (input as { url?: unknown }).url;
  if (typeof url === 'string') {
    return url;
  }

  const prompt = (input as { prompt?: unknown }).prompt;
  if (typeof prompt === 'string') {
    return normalizeToSingleLine(prompt);
  }

  const query = (input as { query?: unknown }).query;
  if (typeof query === 'string') {
    return normalizeToSingleLine(query);
  }

  // Fallback: stringify first non-empty value
  const firstValue = Object.values(input).find(
    (v) => v !== undefined && v !== null && v !== ''
  );
  if (typeof firstValue === 'string') {
    return normalizeToSingleLine(firstValue);
  }

  return '';
}

/**
 * Check if a tool_use content block is a Task tool invocation (subagent spawn).
 *
 * @param toolName - The `name` field from the tool_use content block
 * @returns true if the tool is the Task tool, false otherwise
 */
export function isTaskToolUse(toolName: string): boolean {
  return toolName === taskCliTool.llmId;
}

/**
 * Format a Task tool_use input as 'subagent_type: description'.
 *
 * @param input — the Task tool_use input params
 * @returns Formatted summary string (e.g., 'worker: build feature')
 */
export function getTaskParamSummary(input: Record<string, unknown>): string {
  const subagentType =
    typeof input.subagent_type === 'string' ? input.subagent_type : '';
  const description =
    typeof input.description === 'string' ? input.description : '';

  if (subagentType && description) {
    return `${subagentType}: ${description}`;
  }
  if (subagentType) {
    return subagentType;
  }
  if (description) {
    return description;
  }
  return '';
}
