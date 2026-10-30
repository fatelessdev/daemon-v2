import { z } from 'zod';

import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { TOOL_SEARCH_QUERY_GUIDANCE } from './constants';
import { toolSearchSchema } from './schema';
import { createTool } from '../../create-tool';
import { Toolkit, ToolUIGroupId } from '../../enums';

export const toolSearchCliTool = createTool({
  id: 'tool-search-cli',
  llmId: 'ToolSearch',
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'ToolSearch',
  description: `${TOOL_SEARCH_QUERY_GUIDANCE} Never call ToolSearch for a tool that already appears in your current tool list, including one you loaded earlier this session; call it directly instead.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: toolSearchSchema,
  outputSchemas: {
    result: z.string().describe('Loaded tool names or error message'),
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

/**
 * Suffix appended to the keyword-query loaded line. Kept as a constant so
 * {@link parseToolSearchLoadedToolNames} strips exactly what the formatter
 * appended and the two cannot drift.
 */
const KEYWORD_LOADED_SUFFIX =
  'These are in your tool list now; call them directly.';

/**
 * Suffix of either loaded line for tools the execution mode exposes only
 * inside Script. The declarations are not repeated here: one system reminder
 * per turn carries them.
 */
const LOADED_SCRIPT_SUFFIX =
  'Call them from a later Script at the `tools.<path>` shown in their declarations, which follow in a system reminder. A path can differ from the listed name; for example, `server__tool` becomes `tools.server.tool`.';

/** Earlier wording of {@link LOADED_SCRIPT_SUFFIX}, still found in persisted transcripts. */
const LEGACY_LOADED_SCRIPT_SUFFIX =
  'Call them inside Script as `tools.<name>(input)`; their declarations follow in a system reminder.';

/**
 * Format one entry of a `Loaded N tool(s)` line. When the model requested the
 * tool under an alias, the canonical name leads and the requested name is
 * echoed so the model learns the exact name.
 */
export function formatToolSearchLoadedEntry(
  requestedName: string,
  canonicalName: string
): string {
  return requestedName === canonicalName
    ? canonicalName
    : `${canonicalName} (requested as ${requestedName})`;
}

/**
 * Format the `select:`-path loaded line of a ToolSearch result.
 * `entries` come from {@link formatToolSearchLoadedEntry}.
 */
export function formatToolSearchLoadedMessage(
  entries: string[],
  { scriptOnly = false }: { scriptOnly?: boolean } = {}
): string {
  const line = `Loaded ${entries.length} tool(s): ${entries.join(', ')}`;
  return scriptOnly ? `${line}. ${LOADED_SCRIPT_SUFFIX}` : line;
}

/**
 * Format the keyword-path loaded line of a ToolSearch result.
 */
export function formatToolSearchKeywordLoadedMessage(
  query: string,
  names: string[],
  { scriptOnly = false }: { scriptOnly?: boolean } = {}
): string {
  // The echoed query must not break the line: the loaded line is parsed back
  // out of tool_result text by the line-anchored pattern below.
  const normalizedQuery = query.replace(/\s+/g, ' ').trim();
  const suffix = scriptOnly ? LOADED_SCRIPT_SUFFIX : KEYWORD_LOADED_SUFFIX;
  return `Loaded ${names.length} tool(s) matching "${normalizedQuery}": ${names.join(', ')}. ${suffix}`;
}

/**
 * One regex per formatter above. The keyword variant's `".*"` is greedy so a
 * quote inside the echoed query cannot end the match early; loaded names
 * contain neither commas nor spaces (provider tool-name charset), so the
 * `, `-joined list and the ` (requested as ...)` suffix parse back
 * unambiguously.
 */
const LOADED_LINE_PATTERN = new RegExp(
  `^Loaded \\d+ tool\\(s\\)(?: matching ".*")?: (.+?)(?:\\. (?:${[KEYWORD_LOADED_SUFFIX, LOADED_SCRIPT_SUFFIX, LEGACY_LOADED_SCRIPT_SUFFIX].map((suffix) => suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))?$`,
  'gm'
);

/**
 * Parse the canonical tool names a ToolSearch result reports as newly loaded
 * (both formats above); the transcript-derived record of when each deferred
 * tool was loaded. Returns `[]` for results that loaded nothing.
 */
export function parseToolSearchLoadedToolNames(resultText: string): string[] {
  const names: string[] = [];
  for (const match of resultText.matchAll(LOADED_LINE_PATTERN)) {
    for (const entry of match[1]!.split(', ')) {
      const canonicalName = entry.split(' (requested as ')[0]?.trim();
      if (canonicalName) {
        names.push(canonicalName);
      }
    }
  }
  return names;
}
