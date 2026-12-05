import { isDroidCommandTool } from '@factory/droid-core/tools/definitions/cli';
import {
  TOOL_DISPLAY_NAMES,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';
import { parseMcpToolName } from '@factory/utils/toolCallGrouping';

import type { FileChangeDisplayInput } from '@/components/tools/file-change/types';
import { getFileChangeToolLabel } from '@/components/tools/file-change/utils';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import { getTUIToolRegistry } from '@/tools/registry';
import { TOOL_NAMESPACE_ARROW } from '@/utils/constants';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import type { ExternalToolName, NamespacedToolName } from '@/utils/types';

import type {
  ApplyPatchFileConfirmation,
  ApplyPatchToolConfirmationDetails,
  McpToolConfirmationDetails,
} from '@factory/droid-sdk-core/protocol/droid';

export function getBuiltInNetworkToolInputPreview(
  toolLlmId: string,
  input: Record<string, unknown>
): string | undefined {
  if (toolLlmId === TOOL_LLM_ID_WEB_SEARCH) {
    const query =
      typeof input.query === 'string'
        ? sanitizeTerminalDisplayText(input.query, { stripSgr: true }).trim()
        : '';
    if (query.length > 0) return query;

    const objective =
      typeof input.objective === 'string'
        ? sanitizeTerminalDisplayText(input.objective, {
            stripSgr: true,
          }).trim()
        : '';
    return objective.length > 0 ? objective : undefined;
  }

  const url =
    typeof input.url === 'string'
      ? sanitizeTerminalDisplayText(input.url, { stripSgr: true }).trim()
      : '';
  return toolLlmId === TOOL_LLM_ID_FETCH_URL && url.length > 0
    ? url
    : undefined;
}

/**
 * Normalizes ApplyPatch confirmation details into a per-file list. Details
 * emitted before multi-file support carry only the top-level fields.
 */
export function getApplyPatchConfirmationFiles(
  details: Omit<ApplyPatchToolConfirmationDetails, 'onConfirm'>
): ApplyPatchFileConfirmation[] {
  if (details.files && details.files.length > 0) {
    return details.files;
  }
  return [
    {
      filePath: details.filePath,
      fileName: details.fileName,
      operation: 'update',
      oldContent: details.oldContent,
      newContent: details.newContent,
    },
  ];
}

/** Joins the words of a droid command's capability ("service-accounts:list"). */
const TOOL_NAME_SEGMENT_SEPARATOR = ':';

/**
 * The MCP server or connected app that serves a tool, and the tool's name
 * there, read from the id's spelling: "app__capability" is a connector's id
 * and "server___tool" an MCP server's, read at its first separator. The id is
 * the provider-safe name the allocator gave the pair, so it reads back as the
 * pair only while the server's name holds no separator and the tool's name is
 * provider-safe (a tool named "list.files" is spelled "list_files"). An
 * approval carries the pair itself; see {@link getMcpConfirmationDisplayName}.
 */
export function getExternalToolName(
  toolLlmId: string
): ExternalToolName | undefined {
  const connectorName = parseConnectorToolName(toolLlmId);
  if (connectorName) {
    return {
      source: 'connector',
      server: connectorName.app,
      tool: connectorName.capability,
    };
  }
  // The connector parser takes every id that holds "__" and no "___", so the
  // legacy "server__tool" spelling the MCP parser also reads never reaches it.
  const mcpName = parseMcpToolName(toolLlmId);
  return mcpName
    ? { source: 'mcp', server: mcpName.serverName, tool: mcpName.toolName }
    : undefined;
}

/**
 * A provider's tool under the server or app that serves it. Whether that is
 * an MCP server or a connected app is not shown. Either name can come from an
 * external catalog or an id the model wrote, so none of its control sequences
 * or styling reaches the terminal.
 */
function namespaceExternalToolName({
  server,
  tool,
}: Pick<ExternalToolName, 'server' | 'tool'>): NamespacedToolName {
  return {
    namespace: sanitizeTerminalDisplayText(server, { stripSgr: true }),
    capability: sanitizeTerminalDisplayText(tool, { stripSgr: true }),
  };
}

function formatNamespacedToolName({
  namespace,
  capability,
}: NamespacedToolName): string {
  return `${namespace} ${TOOL_NAMESPACE_ARROW} ${capability}`;
}

/**
 * A tool's name as either its namespaced parts or a plain display name. A
 * droid command is named by its registered group and words, since Script
 * binds it under its group ("tools.evals.runs_read") and its
 * llmId flattens kebab-case words past splitting back. An MCP tool is named
 * by its server and tool (see {@link getExternalToolName}). Any other tool's
 * registry or protocol display name outranks the connector shape, so a
 * built-in whose id happens to hold "__" keeps its name.
 */
function resolveToolName(toolLlmId: string): NamespacedToolName | string {
  const tool = getTUIToolRegistry().getToolByLlmId(toolLlmId);
  if (isDroidCommandTool(tool)) {
    const [group, ...words] = tool.droidCommand.name.split(' ');
    return {
      namespace: group,
      capability: words.join(TOOL_NAME_SEGMENT_SEPARATOR),
    };
  }
  const externalName = getExternalToolName(toolLlmId);
  if (externalName?.source === 'mcp') {
    return namespaceExternalToolName(externalName);
  }
  if (tool?.displayName) {
    return tool.displayName;
  }
  // Tool names come from the model, so names like "constructor" must not
  // resolve to inherited object properties.
  const builtInDisplayName = Object.hasOwn(TOOL_DISPLAY_NAMES, toolLlmId)
    ? TOOL_DISPLAY_NAMES[toolLlmId]
    : undefined;
  if (builtInDisplayName) {
    return builtInDisplayName;
  }
  return externalName ? namespaceExternalToolName(externalName) : toolLlmId;
}

/** The namespaced parts of a droid command, MCP, or connector tool's name. */
export function getNamespacedToolName(
  toolLlmId: string
): NamespacedToolName | null {
  const name = resolveToolName(toolLlmId);
  return typeof name === 'string' ? null : name;
}

/**
 * Resolves the display name for a tool given its llmId.
 * File mutation tools use their operation-based TUI presentation. Namespaced
 * tools (droid commands, MCP, connectors) share the "namespace -> capability"
 * shape. For other tools the hydrated registry is authoritative so runtime
 * registrations can override protocol defaults. Before hydration, built-in
 * names come from the protocol catalog so startup rendering does not depend on
 * executor-registry readiness.
 */
export function getDisplayNameForTool(
  toolLlmId: string,
  context?: Omit<FileChangeDisplayInput, 'toolName'>
): string {
  const fileChangeLabel = getFileChangeToolLabel({
    toolName: toolLlmId,
    input: context?.input ?? {},
    result: context?.result,
    isError: context?.isError,
  });
  if (fileChangeLabel) return fileChangeLabel;

  const name = resolveToolName(toolLlmId);
  return typeof name === 'string' ? name : formatNamespacedToolName(name);
}

/**
 * The name an approval shows for a call the agent files as an MCP tool's. An
 * MCP server's call carries the server and tool it resolved to, the pair
 * "Always allow" keys on, which its llmId need not spell. A connector's call,
 * like any other filed this way, carries its llmId alone.
 */
export function getMcpConfirmationDisplayName({
  toolName,
  serverName,
  actualToolName,
}: Pick<
  McpToolConfirmationDetails,
  'toolName' | 'serverName' | 'actualToolName'
>): string {
  return serverName && actualToolName
    ? formatNamespacedToolName(
        namespaceExternalToolName({
          server: serverName,
          tool: actualToolName,
        })
      )
    : getDisplayNameForTool(toolName);
}
