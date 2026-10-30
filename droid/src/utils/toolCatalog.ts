import { z } from 'zod';
import zodToJsonSchema from 'zod-to-json-schema';

import type { ToolSelectionResult } from '@/commands/types';
import { buildToolGroups } from '@/exec/tool-groups';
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

export function buildIdentifierMap(
  tools: FactoryTool[]
): Map<string, FactoryTool> {
  const map = new Map<string, FactoryTool>();
  for (const tool of tools) {
    map.set(tool.id.toLowerCase(), tool);
    const llmId = tool.llmId ?? tool.id;
    map.set(llmId.toLowerCase(), tool);
  }
  return map;
}

function toJsonSchema(schema: z.ZodType): ToolJsonSchema {
  return zodToJsonSchema(schema, {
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
        options.toolIds.flatMap((id) => {
          const tool = identifierMap.get(id.toLowerCase());
          return tool ? [tool] : [];
        })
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
