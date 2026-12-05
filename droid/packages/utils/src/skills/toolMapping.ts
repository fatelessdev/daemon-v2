/**
 * Mapping from Claude Code tool names to Droid tool names.
 * Based on: https://docs.anthropic.com/en/docs/build-with-claude/claude-code/tools
 */
const CLAUDE_CODE_TO_DROID_TOOL_MAP: Record<string, string> = {
  // Claude Code renamed Task to Agent and still accepts Task.
  Agent: 'Task',
  Bash: 'Execute',
  Edit: 'Edit',
  Glob: 'Glob',
  Grep: 'Grep',
  NotebookEdit: 'NotebookEdit',
  NotebookRead: 'NotebookRead',
  Read: 'Read',
  SlashCommand: 'SlashCommand',
  Task: 'Task',
  TodoWrite: 'TodoWrite',
  WebFetch: 'FetchUrl',
  WebSearch: 'WebSearch',
  Write: 'Create',
};

const DROID_TO_CLAUDE_CODE_TOOL_NAMES = new Map<string, string[]>();
for (const [claudeTool, droidTool] of Object.entries(
  CLAUDE_CODE_TO_DROID_TOOL_MAP
)) {
  if (claudeTool === droidTool) continue;
  const names = DROID_TO_CLAUDE_CODE_TOOL_NAMES.get(droidTool);
  if (names) names.push(claudeTool);
  else DROID_TO_CLAUDE_CODE_TOOL_NAMES.set(droidTool, [claudeTool]);
}

/**
 * Claude Code's names for a Droid tool, other than the Droid name itself.
 */
export function getClaudeCodeToolNames(droidTool: string): readonly string[] {
  return DROID_TO_CLAUDE_CODE_TOOL_NAMES.get(droidTool) ?? [];
}

/**
 * Map a single Claude Code tool name to Droid tool name.
 * Returns the original name if no mapping exists.
 */
function mapClaudeCodeTool(claudeTool: string): string {
  return CLAUDE_CODE_TO_DROID_TOOL_MAP[claudeTool] || claudeTool;
}

/**
 * Map an array of Claude Code tool names to Droid tool names.
 */
export function mapClaudeCodeTools(claudeTools: string[]): string[] {
  return claudeTools.map(mapClaudeCodeTool);
}

/**
 * Map tools from a comma-separated string (Claude Code format).
 * Returns mapped tools as array.
 */
export function mapClaudeCodeToolsString(toolsString: string): string[] {
  const tools = toolsString
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  return mapClaudeCodeTools(tools);
}
