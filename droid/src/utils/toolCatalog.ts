import { z } from 'zod';
import zodToJsonSchema from 'zod-to-json-schema';

import { withoutCatch } from '@factory/utils/schema-docs';

import type { ToolSelectionResult } from '@/commands/types';
import { buildToolGroups } from '@/exec/tool-groups';
import { formatToolId, isMcpSelector, resolveMcpSelector } from '@/mcp/utils';
import { getTUIToolRegistry } from '@/tools/registry';
import { ToolCategory } from '@/utils/toolCatalog/enums';

import type { FactoryTool } from '@factory/droid-core/tools/types';
import type {
  ListToolsResult,
  ToolJsonSchema,
  ToolSchemas,
} from '@factory/droid-sdk-core/protocol/droid';

// Tools that are always hidden in exec mode (none currently)
const HIDDEN_TOOL_IDS = new Set<string>([]);

interface ToolCategorySets {
  readOnly: Set<string>;
  edit: Set<string>;
  execute: Set<string>;
}

interface BuildToolCatalogResponseOptions {
  includeSchemas?: boolean;
  toolIds?: string[];
}

function getCategorySets(): ToolCategorySets {
  const { readOnlyToolIds, editToolIds, executeToolIds } = buildToolGroups();
  return {
    readOnly: new Set(readOnlyToolIds),
    edit: new Set(editToolIds),
    execute: new Set(executeToolIds),
  };
}

function getToolCategoryFromSets(
  toolId: string,
  categorySets: ToolCategorySets
): ToolCategory {
  if (categorySets.readOnly.has(toolId)) return ToolCategory.Read;
  if (categorySets.edit.has(toolId)) return ToolCategory.Edit;
  if (categorySets.execute.has(toolId)) return ToolCategory.Execute;
  return ToolCategory.Other;
}

export function getRegisteredTools(): FactoryTool[] {
  const registry = getTUIToolRegistry();
  return registry.getAllTools();
}

export function getToolCategory(toolId: string): ToolCategory {
  return getToolCategoryFromSets(toolId, getCategorySets());
}

/**
 * The tools each identifier names, by lower-cased id and llmId. An MCP tool is
 * also named by the registry id its server and tool names spell, which is its
 * id unless another live pair spells the same one; then each carries its
 * `mcp:` selector as its id and the bare spelling names them all.
 */
export function buildIdentifierMap(
  tools: readonly FactoryTool[]
): Map<string, FactoryTool[]> {
  const map = new Map<string, FactoryTool[]>();
  const name = (identifier: string, tool: FactoryTool) => {
    const key = identifier.toLowerCase();
    const named = map.get(key);
    if (!named) {
      map.set(key, [tool]);
    } else if (!named.includes(tool)) {
      named.push(tool);
    }
  };
  for (const tool of tools) {
    name(tool.id, tool);
    name(tool.llmId, tool);
    if (tool.mcpIdentity) {
      name(
        formatToolId(tool.mcpIdentity.serverName, tool.mcpIdentity.toolName),
        tool
      );
    }
  }
  return map;
}

/**
 * The tools `raw` names: the tools an `mcp:<server>[/<tool>]` selector
 * names by identity ({@link resolveMcpSelector}, which `foldCase` reaches), else
 * the one tool whose registry id it is, else every tool it names by folded
 * id, llmId, or the registry id an MCP pair spells, which several live tools
 * can share. A tool's own id names it alone even where another tool's
 * provider name folds to the same string.
 */
export function resolveToolsByIdentifier(
  raw: string,
  identifierMap: ReadonlyMap<string, FactoryTool[]>,
  tools: readonly FactoryTool[],
  { foldCase = false }: { foldCase?: boolean } = {}
): FactoryTool[] {
  if (isMcpSelector(raw)) {
    return resolveMcpSelector(raw, tools, { foldCase });
  }
  const own = tools.find((tool) => tool.id === raw);
  if (own) {
    return [own];
  }
  return identifierMap.get(raw.trim().toLowerCase()) ?? [];
}

function toJsonSchema(schema: z.ZodType): ToolJsonSchema {
  return zodToJsonSchema(withoutCatch(schema), {
    $refStrategy: 'none',
    target: 'jsonSchema7',
  });
}

function getToolSchemas(tool: FactoryTool): ToolSchemas {
  const result = tool.streamingSchemas?.result;
  const progress = tool.streamingSchemas?.progress;

  return {
    input: tool.inputSchema,
    ...(result
      ? {
          result: {
            content: toJsonSchema(result.content),
            ...(result.parsedContent
              ? { parsedContent: toJsonSchema(result.parsedContent) }
              : {}),
          },
        }
      : {}),
    ...(progress
      ? {
          progress: toJsonSchema(progress),
        }
      : {}),
  };
}

export function isHiddenTool(toolId: string): boolean {
  return HIDDEN_TOOL_IDS.has(toolId);
}

export function buildToolCatalogEntries(
  selection: ToolSelectionResult,
  tools: FactoryTool[] = selection.tools
): Array<{
  tool: FactoryTool;
  llmId: string;
  displayName: string;
  description: string;
  category: ToolCategory;
  defaultAllowed: boolean;
  enabledForModel: boolean;
  currentlyAllowed: boolean;
}> {
  const categorySets = getCategorySets();

  return tools
    .map((tool) => {
      const llmId = tool.llmId ?? tool.id;
      return {
        tool,
        llmId,
        displayName: tool.displayName ?? llmId,
        description: tool.description ?? '',
        category: getToolCategoryFromSets(tool.id, categorySets),
        defaultAllowed: selection.defaultAllowedToolIds.has(tool.id),
        enabledForModel: selection.availability.get(tool.id) ?? false,
        currentlyAllowed: selection.allowed.has(tool.id),
      };
    })
    .filter((entry) => entry.enabledForModel && !isHiddenTool(entry.tool.id))
    .sort((a, b) => a.llmId.localeCompare(b.llmId));
}

export function buildToolCatalogResponse(
  selection: ToolSelectionResult,
  options: BuildToolCatalogResponseOptions = {}
): ListToolsResult['tools'] {
  let tools = selection.tools;
  if (options.toolIds !== undefined) {
    const identifierMap = buildIdentifierMap(selection.tools);
    tools = [
      ...new Set(
        options.toolIds.flatMap((id) =>
          resolveToolsByIdentifier(id, identifierMap, selection.tools)
        )
      ),
    ];
  }

  return buildToolCatalogEntries(selection, tools).map((entry) => ({
    id: entry.tool.id,
    llmId: entry.llmId,
    displayName: entry.displayName,
    description: entry.description,
    category: entry.category,
    defaultAllowed: entry.defaultAllowed,
    currentlyAllowed: entry.currentlyAllowed,
    ...(options.includeSchemas
      ? {
          source: entry.tool.source,
          schemas: getToolSchemas(entry.tool),
        }
      : {}),
  }));
}
