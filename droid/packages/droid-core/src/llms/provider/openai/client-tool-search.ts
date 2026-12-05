/**
 * OpenAI client-executed tool search.
 *
 * Factory persists discovery as ordinary ToolSearch tool calls/results so the
 * executor, session registry, compaction, and provider fallback paths keep one
 * durable representation. This module reconstructs OpenAI's native
 * `tool_search_call` / `tool_search_output` wire items for capable Responses
 * providers on each request.
 */

import {
  toolSearchSchema,
  type ToolSearchParams,
} from '../../../tools/definitions/cli/schema';
import { toolSearchCliTool } from '../../../tools/definitions/cli/toolSearchCli';

import type { OpenAIClientToolSearchCatalog } from './types';
import type OpenAI from 'openai';

function isFunctionTool(
  tool: OpenAI.Responses.Tool
): tool is OpenAI.Responses.FunctionTool {
  return tool.type === 'function';
}

/**
 * Replace Factory's ordinary ToolSearch function with OpenAI's native,
 * client-executed search tool and withhold deferred function schemas.
 *
 * In client execution Droid runs the search itself, so OpenAI never needs the
 * unloaded catalog: a deferred schema reaches the model only once loaded,
 * through `tool_search_output` or `additional_tools`. Declaring the catalog
 * anyway costs no tokens, yet resends every deferred schema on each request,
 * a payload that grows with the deferred catalog, and OpenAI echoes `tools`
 * back three times in each streamed response. Loads never touch `tools`, so
 * it stays byte-stable for the prompt cache.
 */
export function buildOpenAIClientToolSearchCatalog({
  tools,
  originalToolNames,
  deferredToolNames,
}: {
  tools: OpenAI.Responses.Tool[];
  /** Raw Factory names, positionally aligned with `tools`. */
  originalToolNames: readonly string[];
  deferredToolNames: readonly string[];
}): OpenAIClientToolSearchCatalog | undefined {
  const deferredNames = new Set(deferredToolNames);
  const toolSearchIndex = originalToolNames.indexOf(
    toolSearchCliTool.llmId as string
  );
  const toolSearchFunction = tools[toolSearchIndex];
  if (!toolSearchFunction) {
    return undefined;
  }
  if (!isFunctionTool(toolSearchFunction)) {
    return undefined;
  }

  const functionNames = new Set<string>();
  for (const [index, tool] of tools.entries()) {
    if (index === toolSearchIndex || !isFunctionTool(tool)) continue;
    // Loaded deferred schemas share one function namespace with the core
    // tools. A sanitization collision would make a load ambiguous, so retain
    // the legacy subset/loading path instead of risking duplicate names.
    if (functionNames.has(tool.name)) {
      return undefined;
    }
    functionNames.add(tool.name);
  }

  const deferredToolsByName = new Map<string, OpenAI.Responses.FunctionTool>();
  const nativeTools: OpenAI.Responses.Tool[] = [];

  for (const [index, tool] of tools.entries()) {
    const originalName = originalToolNames[index];
    if (index === toolSearchIndex) {
      nativeTools.push({
        type: 'tool_search',
        execution: 'client',
        description: toolSearchFunction.description ?? '',
        parameters: toolSearchFunction.parameters ?? {},
      });
      continue;
    }

    if (originalName !== undefined && deferredNames.has(originalName)) {
      // OpenAI currently permits defer_loading only on function schemas.
      if (!isFunctionTool(tool)) {
        return undefined;
      }
      deferredToolsByName.set(originalName, {
        ...tool,
        defer_loading: true,
      });
      continue;
    }

    nativeTools.push(tool);
  }

  return { tools: nativeTools, deferredToolsByName };
}

/**
 * Lazily materialize one provider-specific native catalog and reuse it across
 * retries. Disabled and missing-catalog paths never perform tool conversion.
 */
export function createOpenAIClientToolSearchCatalogResolver<
  Tool extends { name: string },
>({
  enabled,
  catalog,
  convertTools,
}: {
  enabled: boolean;
  catalog:
    | {
        tools: Tool[];
        deferredToolNames: readonly string[];
      }
    | undefined;
  convertTools: (tools: Tool[]) => OpenAI.Responses.Tool[];
}): () => OpenAIClientToolSearchCatalog | undefined {
  let resolved = false;
  let result: OpenAIClientToolSearchCatalog | undefined;
  return () => {
    if (!resolved) {
      resolved = true;
      result =
        enabled && catalog
          ? buildOpenAIClientToolSearchCatalog({
              tools: convertTools(catalog.tools),
              originalToolNames: catalog.tools.map((tool) => tool.name),
              deferredToolNames: catalog.deferredToolNames,
            })
          : undefined;
    }
    return result;
  };
}

/**
 * The smallest object the ToolSearch schema accepts. Replayed in place of
 * arguments the model's call did not satisfy: the paired output carries no
 * tools for a denied call, so an empty query beside an empty result is the
 * truthful pair, and a garbled object is neither echoed back into the
 * model's context nor sent to a provider that caps property-name length.
 */
const TOOL_SEARCH_REPLAY_PLACEHOLDER: ToolSearchParams = { query: '' };

export function buildOpenAIClientToolSearchCall({
  callId,
  input,
}: {
  callId: string;
  input: unknown;
}): OpenAI.Responses.ResponseInputItem.ToolSearchCall {
  // The parsed object, so keys outside the schema never reach the provider;
  // a well-formed input serializes to the same bytes it arrived with.
  const parsed = toolSearchSchema.safeParse(input);
  return {
    type: 'tool_search_call',
    call_id: callId,
    arguments: parsed.success ? parsed.data : TOOL_SEARCH_REPLAY_PLACEHOLDER,
    execution: 'client',
    status: 'completed',
  };
}

export function buildOpenAIClientToolSearchOutput({
  callId,
  loadedToolNames,
  deferredToolsByName,
}: {
  callId: string;
  loadedToolNames: readonly string[];
  deferredToolsByName: ReadonlyMap<string, OpenAI.Responses.FunctionTool>;
}): OpenAI.Responses.ResponseToolSearchOutputItemParam {
  const tools = loadedToolNames.flatMap((name) => {
    const tool = deferredToolsByName.get(name);
    return tool ? [tool] : [];
  });
  return {
    type: 'tool_search_output',
    call_id: callId,
    execution: 'client',
    status: 'completed',
    tools,
  };
}

/**
 * Seed tools whose load evidence was compacted away or originated outside a
 * ToolSearch transcript (for example, command entrypoint preloads).
 */
export function buildOpenAIAdditionalTools({
  loadedToolNames,
  transcriptLoadedToolNames,
  deferredToolsByName,
}: {
  loadedToolNames: readonly string[];
  transcriptLoadedToolNames: ReadonlySet<string>;
  deferredToolsByName: ReadonlyMap<string, OpenAI.Responses.FunctionTool>;
}): OpenAI.Responses.ResponseInputItem.AdditionalTools | undefined {
  const tools = loadedToolNames.flatMap((name) => {
    if (transcriptLoadedToolNames.has(name)) return [];
    const tool = deferredToolsByName.get(name);
    return tool ? [tool] : [];
  });
  return tools.length > 0
    ? { type: 'additional_tools', role: 'developer', tools }
    : undefined;
}
