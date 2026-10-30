import {
  TOOL_DISPLAY_NAMES,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';

import type { FileChangeDisplayInput } from '@/components/tools/file-change/types';
import { getFileChangeToolLabel } from '@/components/tools/file-change/utils';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import { getTUIToolRegistry } from '@/tools/registry';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type {
  ApplyPatchFileConfirmation,
  ApplyPatchToolConfirmationDetails,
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

/**
 * Resolves the display name for a tool given its llmId.
 * File mutation tools use their operation-based TUI presentation. For other
 * tools the hydrated registry is authoritative so runtime registrations can override
 * protocol defaults. Before hydration, built-in names come from the protocol
 * catalog so startup rendering does not depend on executor-registry readiness.
 * For MCP tools (containing "___") and connector tools ("app__capability"),
 * formats as "SERVER: Tool name" / "APP: capability" — one shared shape so the
 * two sources render identically. Names derived from external catalogs are
 * sanitized to prevent terminal control sequence injection.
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
  if (toolLlmId.includes('___')) {
    const [serverName, ...rest] = toolLlmId.split('___');
    const actualToolName = rest.join('___');
    if (serverName && actualToolName) {
      const sanitizedServer = sanitizeTerminalDisplayText(serverName);
      const sanitizedTool = sanitizeTerminalDisplayText(actualToolName);
      return `${sanitizedServer.toUpperCase()}: ${sanitizedTool}`;
    }
  }

  const registry = getTUIToolRegistry();
  const tool = registry.getToolByLlmId(toolLlmId);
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

  const connectorName = parseConnectorToolName(toolLlmId);
  if (connectorName) {
    const sanitizedApp = sanitizeTerminalDisplayText(connectorName.app);
    const sanitizedCapability = sanitizeTerminalDisplayText(
      connectorName.capability
    );
    return `${sanitizedApp.toUpperCase()}: ${sanitizedCapability}`;
  }

  return toolLlmId;
}
