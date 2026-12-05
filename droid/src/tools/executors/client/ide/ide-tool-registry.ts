import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { sanitizeToolNameForProvider } from '@factory/droid-core/llms/client/tool-call-ids';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import { allocateScriptPathSegments } from '@factory/droid-core/tools/utils';
import { IDE_SCRIPT_PATH_ROOT } from '@factory/droid-core/tools/utils/constants';
import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarnOnce } from '@factory/logging';

import type { McpTool } from '@/mcp/schema';
import { toInputJsonSchema } from '@/mcp/utils';
import { IDE_TOOL_ID_PREFIX } from '@/tools/executors/client/ide/constants';
import { IdeToolExecutor } from '@/tools/executors/client/ide/IdeToolExecutor';
import { getTUIToolRegistry } from '@/tools/registry';

import type { FactoryTool, ScriptPath } from '@factory/droid-core/tools/types';

/**
 * Editor tools that edit through the editor's own diff UI rather than the
 * catalog, so they are never registered.
 */
const IDE_DIFF_TOOL_NAMES: ReadonlySet<string> = new Set([
  'openDiff',
  'closeDiff',
]);

function ideToolId(toolName: string): string {
  return `${IDE_TOOL_ID_PREFIX}${toolName}`;
}

/**
 * Whether the editor tool can be advertised under the name the editor serves
 * it by. The catalog, a Script's bindings, and dispatch all name a tool by
 * that name, and the registry lets one tool hold it:
 * - a name a provider would rewrite belongs to whichever editor tool claims
 *   the rewritten form, so a clean sibling the editor advertised later would
 *   take it over, and a call or a running Script bound by that name would
 *   reach the sibling;
 * - a name another tool holds stays that tool's, so the editor cannot stand
 *   in for `Read`; a tool that registers a name after the editor took it
 *   replaces the editor's, so the editor yields whichever registers first;
 * - a name with `__` is in the connector (`app__capability`) or MCP
 *   (`server___tool`) namespace, and every surface that reads a tool's
 *   source from its name would take the editor's tool for one of theirs.
 */
function isRegistrableIdeTool({ name }: McpTool): boolean {
  if (IDE_DIFF_TOOL_NAMES.has(name)) {
    return false;
  }
  // The keys only dedupe in memory; the name is the editor's, so it stays out
  // of the record.
  if (sanitizeToolNameForProvider(name) !== name) {
    logWarnOnce(
      `ideToolName:${name}`,
      '[Tool] editor tool name is not provider-safe; left unregistered'
    );
    return false;
  }
  const holder = getTUIToolRegistry().getToolByLlmId(name);
  if (
    name.includes('__') ||
    (holder !== undefined && holder.id !== ideToolId(name))
  ) {
    logWarnOnce(
      `ideToolOwner:${name}`,
      '[Tool] editor tool name belongs to another tool source; left unregistered'
    );
    return false;
  }
  return true;
}

/**
 * Convert one editor-protocol tool into a `FactoryTool` under the editor's own
 * name, at its allocated Script path. The editor serves its catalog over the
 * MCP tool protocol, so the source is `mcp` with `isMcpTool: true`, but no
 * configured server serves it, so it has no `mcpIdentity`. That keeps it out
 * of MCP server selectors and of what a droid can name, where a tool that only
 * exists while an editor is attached does not belong.
 */
function createIdeFactoryTool(
  tool: McpTool,
  scriptPath: ScriptPath
): FactoryTool {
  return {
    id: ideToolId(tool.name),
    llmId: tool.name,
    scriptPath,
    displayName: `[IDE] ${tool.name}`,
    description: tool.description ?? '',
    inputSchema: toInputJsonSchema(tool.inputSchema),
    toolkit: 'IDE',
    executionLocation: ToolExecutionLocation.Client,
    isMcpTool: true,
    source: 'mcp',
    isVisibleToUser: true,
    isTopLevelTool: true,
    requiresConfirmation: true,
    // An editor tool reaches the editor's own process over its loopback
    // transport, which can touch an open document or the user's workspace, so
    // it is an external service like any MCP tool and fails closed under a
    // sandbox that has no handler for it.
    sideEffects: [SandboxSideEffect.ExternalService],
    outputSchemas: { result: z.string() },
    isToolEnabled: true,
  };
}

/**
 * Whether the registered tool still matches what the editor's tool would
 * register now. Like a connector tool's, it derives only from the name (equal
 * by id), description, input schema, and allocated Script path. The schema is
 * compared by value: each discovery parses the editor's catalog into fresh
 * objects, so identity would say nothing.
 */
function ideToolIsCurrent(previous: FactoryTool, next: FactoryTool): boolean {
  return (
    previous.description === next.description &&
    isDeepStrictEqual(previous.scriptPath, next.scriptPath) &&
    isDeepStrictEqual(previous.inputSchema, next.inputSchema)
  );
}

/**
 * Register the connected editor's tools, replace those whose definition or
 * Script path changed, and drop those it no longer advertises. Called wherever
 * the session's tool catalog is assembled, so the editor's tools reach the
 * model through the same registry every other tool does.
 *
 * `undefined` means no editor is attached, which unregisters everything. A
 * registration is only as good as the transport behind it: the executor
 * resolves the client per call, so a reconnect needs no re-registration, but a
 * disconnect must not leave a tool the model can call and nothing can serve.
 */
export function reconcileIdeTools(
  client: { getAvailableTools(): McpTool[] } | undefined
): void {
  const registry = getTUIToolRegistry();
  const tools = (client?.getAvailableTools() ?? []).filter(
    isRegistrableIdeTool
  );
  // Segments are allocated across the whole catalog, so adding one tool can
  // move another whose name sanitizes to the same segment. A running Script
  // still reaches the moved tool: its bindings name each tool by id, which
  // follows from the editor's name alone.
  const segments = allocateScriptPathSegments(tools.map(({ name }) => name));

  const desired = new Set<string>();
  for (const tool of tools) {
    const next = createIdeFactoryTool(tool, [
      IDE_SCRIPT_PATH_ROOT,
      segments.get(tool.name)!,
    ]);
    const previous = registry.getTool(next.id);
    desired.add(next.id);
    if (previous !== undefined && ideToolIsCurrent(previous, next)) {
      continue;
    }
    registry.register({
      tool: next,
      executorFactory: () => new IdeToolExecutor(tool.name),
    });
    logInfo('[Tool] Registered IDE tool', { toolId: next.id, seeded: false });
  }

  // Read the removals from the registry rather than from a module-level list:
  // a registry can be agent-scoped, so what this process registered is not the
  // same set as what this scope holds, and a list here would leave a
  // subagent's stale editor tools behind after a disconnect.
  for (const tool of registry.getAllTools()) {
    if (tool.id.startsWith(IDE_TOOL_ID_PREFIX) && !desired.has(tool.id)) {
      registry.unregisterTool(tool.id);
    }
  }
}
