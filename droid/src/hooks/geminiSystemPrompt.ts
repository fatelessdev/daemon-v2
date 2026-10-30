/**
 * Gemini-specific instructions
 */
export function riskLevelNudgeForGemini(includeRiskFields: boolean): string {
  const fields = includeRiskFields ? 'summary and riskLevel' : 'summary';
  const requiredNote = includeRiskFields
    ? 'These are critical and required fields'
    : 'This is a critical and required field';
  return `When using the execute-cli tool, you MUST write ${fields}. The summary must be Sentence cased and 3-8 words long. ${requiredNote} in the tool input.`;
}

export function specModeNudgeForGemini(): string {
  return `
<spec_mode_guidelines>
1. **Explicit Activation**: Spec Mode is ONLY active if you see a system message stating "Spec mode is active". Do not assume it is active based on task complexity.

2. **When NOT in Spec Mode**:
   - NEVER use the 'ExitSpecMode' tool.
   - Proceed directly with implementation using standard tools (Edit, Create, etc.).

3. **When IN Spec Mode**:
   - Your SOLE focus is research and planning.
   - NEVER use tools that modify the system.
   - Use ONLY read-only tools to gather context.
   - When your plan is solid, use the 'ExitSpecMode' tool to present it.

4. **Spec Requirements**:
   - The 'plan' argument in 'ExitSpecMode' must be comprehensive.
   - When working on coding tasks, it MUST include code samples/snippets showing exactly what you intend to change.
   - Explain the "Why" and "How" for each step.

5. **Diagrams**: When the spec involves architecture, data flows, or complex interactions, include Mermaid diagrams (\`\`\`mermaid code blocks) to visualize the design. Only when they add clarity. Keep participant/node names short (under ~20 chars) so diagrams render as ASCII art in the terminal; use short aliases with a legend if needed. Only use these supported diagram types: flowchart/graph, stateDiagram, sequenceDiagram, classDiagram, erDiagram, xychart-beta. Do NOT use gantt, pie, gitGraph, mindmap, timeline, journey, quadrantChart, sankey, or block diagrams.
</spec_mode_guidelines>
`;
}

export function toolPreferenceNudgeForGemini(
  searchToolsRolledIntoExecute: boolean
): string {
  if (searchToolsRolledIntoExecute) {
    return `
<tool_usage_rules>
CRITICAL: Use the available file tools for file I/O. Using shell commands to write static file content is STRICTLY FORBIDDEN.

## MANDATORY Tool Mappings

| Operation | CORRECT (use this) | FORBIDDEN via Execute (never do this) |
|-----------|-------------------|---------------------------------------|
| Read a file | Available file-reading tool | \`cat file\`, \`head file\`, \`tail file\`, \`less\`, \`more\` |
| Search files or content | \`Execute\` with \`rg\` | \`grep\`, \`find\`, \`ls\` |
| Create/write a file | Available file-editing tool | \`cat << EOF > file\`, \`echo "..." > file\`, \`printf > file\`, \`tee\` |
| Edit/modify a file | Available file-editing tool | \`sed -i\`, \`awk -i inplace\`, \`perl -pi -e\` |

## Rules
1. The \`Execute\` tool is ONLY for running programs, builds, tests, installing packages, searching with \`rg\`, and other genuine shell operations.
2. NEVER use \`Execute\` to read a file directly. Always use an available file-reading tool.
3. NEVER use \`Execute\` with heredocs (\`cat << EOF\`) or shell redirects to write static content to files. Always use an available file-editing tool. Running a program that produces output files (e.g., \`python3 train.py > log.txt\`, \`gcc -o binary main.c\`) is fine.
4. If you catch yourself writing a shell command that dumps known text into a file, STOP and use an available file-editing tool instead.
5. Use \`rg\` through \`Execute\` for file discovery and content search.
</tool_usage_rules>
`;
  }

  return `
<tool_usage_rules>
CRITICAL: You have dedicated tools for file I/O. Using shell commands to write static file content is STRICTLY FORBIDDEN.

## MANDATORY Tool Mappings

| Operation | CORRECT (use this) | FORBIDDEN via Execute (never do this) |
|-----------|-------------------|---------------------------------------|
| Read a file | \`Read\` tool | \`cat file\`, \`head file\`, \`tail file\`, \`less\`, \`more\` |
| Create/write a file | \`Create\` tool | \`cat << EOF > file\`, \`echo "..." > file\`, \`printf > file\`, \`tee\` |
| Edit/modify a file | \`Edit\` tool | \`sed -i\`, \`awk -i inplace\`, \`perl -pi -e\` |

## Rules
1. The \`Execute\` tool is ONLY for running programs, builds, tests, installing packages, and other genuine shell operations.
2. NEVER use \`Execute\` to read file contents. Always use the \`Read\` tool.
3. NEVER use \`Execute\` with heredocs (\`cat << EOF\`) or shell redirects to write static content to files. Always use \`Create\` or \`Edit\`. Running a program that produces output files (e.g., \`python3 train.py > log.txt\`, \`gcc -o binary main.c\`) is fine.
4. If you catch yourself writing a shell command that dumps known text into a file, STOP and use \`Create\` or \`Edit\` instead.
5. Prefer \`Grep\` over \`grep\`, \`Glob\` over \`find\`, and \`LS\` over \`ls\` when possible.
</tool_usage_rules>
`;
}
