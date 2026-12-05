import { z } from 'zod';

import {
  DROID_TOOL_NAMES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { Toolkit, ToolUIGroupId } from '../../enums';
import { TOOL_NAME_LISTING_WORDING } from './constants';
import { toolSearchSchema } from './schema';

import type { ToolListingWording } from './types';

/**
 * What ToolSearch is for and what its query takes, in the words of the
 * listing the model reads. Each surface adds its own rule for a tool already
 * loaded, because the loaded tool is called differently there.
 */
export function toolSearchQueryGuidance({
  one,
  many,
  keywordScope,
}: ToolListingWording): string {
  return `Load schemas for deferred tools so they can be called. Two query forms: "select:<${one}>[,<${one}>...]" loads the exact ${many} from the "Deferred tools:" system reminder; a keyword query (e.g. "linear issue", or "+slack send" to require "slack" in the tool ${one}) matches words in tool ${many} and auto-loads the best matches. Prefer "select:" when you know the exact ${one}; keywords match ${many} only, never descriptions, so a capability no listed ${one} suggests cannot be found by searching.${keywordScope}`;
}

export const toolSearchCliTool = createTool({
  id: 'tool-search-cli',
  llmId: DROID_TOOL_NAMES.ToolSearch,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'ToolSearch',
  description: `${toolSearchQueryGuidance(TOOL_NAME_LISTING_WORDING)} Never call ToolSearch for a tool that already appears in your current tool list, including one you loaded earlier this session; call it directly instead.`,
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
 * Suffixes earlier CLIs wrote after a loaded line of names for tools bound
 * only inside Script, still found in persisted transcripts.
 */
const LEGACY_LOADED_SCRIPT_SUFFIXES = [
  'Call them from a later Script at the `tools.<path>` shown in their declarations, which follow in a system reminder.',
  'Call them from a later Script at the `tools.<path>` shown in their declarations, which follow in a system reminder. A path can differ from the listed name; for example, `server__tool` becomes `tools.server.tool`.',
  'Call them inside Script as `tools.<name>(input)`; their declarations follow in a system reminder.',
];

/**
 * Text the model wrote, as a ToolSearch answer quotes it: on one line, so a
 * quoted line break can never start a line of the answer.
 */
export function toolSearchEcho(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Format one entry of a loaded line. When the model requested the tool under
 * another spelling, the listed one leads and the requested one is echoed so
 * the model learns the exact text.
 */
export function formatToolSearchLoadedEntry(
  requestedName: string,
  canonicalName: string
): string {
  return requestedName === canonicalName
    ? canonicalName
    : `${canonicalName} (requested as ${toolSearchEcho(requestedName)})`;
}

/**
 * Format the `select:`-path loaded line of a ToolSearch result, for tools
 * the model now calls by name. `entries` come from
 * {@link formatToolSearchLoadedEntry}.
 */
export function formatToolSearchLoadedMessage(entries: string[]): string {
  return `Loaded ${entries.length} tool(s): ${entries.join(', ')}`;
}

/**
 * Format the keyword-path loaded line of a ToolSearch result, for tools the
 * model now calls by name.
 */
export function formatToolSearchKeywordLoadedMessage(
  query: string,
  names: string[]
): string {
  return `Loaded ${names.length} tool(s) matching "${toolSearchEcho(query)}": ${names.join(', ')}. ${KEYWORD_LOADED_SUFFIX}`;
}

/**
 * Format the loaded sentence for tools a Script calls at the listed
 * `tools.<path>`, after a `select:` or, with `query`, a keyword search. It
 * is deliberately not a `Loaded N tool(s)` line: those name tools the
 * provider request can offer by name, and a path is not such a name.
 */
export function formatToolSearchScriptLoadedMessage(
  entries: string[],
  query?: string
): string {
  const matching =
    query === undefined ? '' : ` matching "${toolSearchEcho(query)}"`;
  return `Loaded ${entries.length} Script tool(s)${matching}: ${entries.join(', ')}. Call them at these paths from a later Script; their declarations follow in a system reminder.`;
}

/** The lines of a ToolSearch result that report what a `select:` loaded. */
export function findToolSearchSelectLoadedLines(resultText: string): string[] {
  return resultText.match(/^Loaded \d+ (?:Script )?tool\(s\):.*$/gm) ?? [];
}

/**
 * One regex for both loaded lines of names. The keyword variant's `".*"` is
 * greedy so a quote inside the echoed query cannot end the match early;
 * loaded names contain neither commas nor spaces (provider tool-name
 * charset), so the `, `-joined list and the ` (requested as ...)` suffix
 * parse back unambiguously.
 */
const LOADED_LINE_PATTERN = new RegExp(
  `^Loaded \\d+ tool\\(s\\)(?: matching ".*")?: (.+?)(?:\\. (?:${[KEYWORD_LOADED_SUFFIX, ...LEGACY_LOADED_SCRIPT_SUFFIXES].map((suffix) => suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))?$`,
  'gm'
);

/**
 * Parse the tool names a ToolSearch result reports as newly loaded and
 * callable by name; the provider request shapers place schemas from them.
 * Returns `[]` for results that loaded nothing by name.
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
