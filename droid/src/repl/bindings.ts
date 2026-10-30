import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';

import { resolveEffectiveToolContext } from '@/agent/deferredTools';
import { generateToolsFromRegistry } from '@/agent/tools';
import { UNSAFE_SCRIPT_BINDING_PATH_SEGMENTS } from '@/repl/protocol/constants';
import type { ReplToolBinding } from '@/repl/protocol/types';
import {
  getEffectiveToolExecutionMode,
  getToolExecutionSurfacePolicy,
} from '@/repl/settings';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import {
  CONNECTOR_TOOL_NAME_SEPARATOR,
  MCP_TOOL_NAME_SEPARATOR,
} from '@/tools/executors/client/connectors/constants';
import { isToolNameAvailableOnExecutionSurface } from '@/utils/toolAvailability';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';
import type { ToolExecutionSurfacePolicy } from '@/utils/toolAvailability/types';

import type { LLMToolDescriptor } from '@factory/droid-core/tools/types';

const UNSAFE_BINDING_PATH_SEGMENTS = new Set(
  UNSAFE_SCRIPT_BINDING_PATH_SEGMENTS
);

function sanitizeBindingName(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9_$]/g, '_');
  return /^[a-zA-Z_$]/.test(sanitized) ? sanitized : `_${sanitized}`;
}

function generatedBindingName(
  toolName: string,
  usedNames: Set<string>
): string {
  const baseName = sanitizeBindingName(toolName);
  let candidate = baseName;
  let suffix = 2;
  while (usedNames.has(candidate)) {
    candidate = `${baseName}_${suffix}`;
    suffix += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

function generatedBindingPath(toolName: string): string[] {
  const separator = toolName.includes(MCP_TOOL_NAME_SEPARATOR)
    ? MCP_TOOL_NAME_SEPARATOR
    : toolName.includes(CONNECTOR_TOOL_NAME_SEPARATOR)
      ? CONNECTOR_TOOL_NAME_SEPARATOR
      : null;
  if (!separator) {
    return [sanitizeBindingName(toolName)];
  }
  const separatorIndex = toolName.indexOf(separator);
  return [
    sanitizeBindingName(toolName.slice(0, separatorIndex)),
    sanitizeBindingName(toolName.slice(separatorIndex + separator.length)),
  ];
}

function hasUnsafeBindingPath(path: readonly string[]): boolean {
  return path.some((segment) => UNSAFE_BINDING_PATH_SEGMENTS.has(segment));
}

function bindingPathsCollide(
  left: readonly string[],
  right: readonly string[]
): boolean {
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Binding path per tool admitted to the Script surface, in tool-name order.
 * Path assignment is quadratic in the catalog (every candidate path is
 * checked against every earlier one) and reads nothing but the tool names
 * and the surface policy, so the table is shared by every send, Script
 * evaluation and session that presents the same catalog. Path arrays are
 * shared with the returned bindings and must not be mutated.
 */
type ScriptBindingTable = ReadonlyMap<string, ReplToolBinding['path']>;

const SCRIPT_BINDING_TABLE_LIMIT = 8;
const scriptBindingTables = new Map<string, ScriptBindingTable>();

function buildScriptBindingTable(
  sortedToolNames: readonly string[],
  policy: ToolExecutionSurfacePolicy
): ScriptBindingTable {
  const table = new Map<string, ReplToolBinding['path']>();
  const usedNames = new Set(UNSAFE_BINDING_PATH_SEGMENTS);
  const usedPaths: string[][] = [];

  for (const toolName of sortedToolNames) {
    if (
      !isToolNameAvailableOnExecutionSurface({
        toolName,
        surface: ToolExecutionSurface.Script,
        policy,
      })
    ) {
      continue;
    }
    const name = generatedBindingName(toolName, usedNames);
    const generatedPath = generatedBindingPath(toolName);
    const path =
      hasUnsafeBindingPath(generatedPath) ||
      usedPaths.some((usedPath) => bindingPathsCollide(generatedPath, usedPath))
        ? [name]
        : generatedPath;
    usedPaths.push(path);
    usedNames.add(path[0]!);
    table.set(toolName, path);
  }
  return table;
}

function getScriptBindingTable(
  toolNames: readonly string[],
  policy: ToolExecutionSurfacePolicy
): ScriptBindingTable {
  const sortedToolNames = [...new Set(toolNames)].sort();
  const key = [
    policy.mode,
    String(policy.allowSubagentsInScripts),
    ...sortedToolNames,
  ].join('\u0000');
  const cached = scriptBindingTables.get(key);
  if (cached) return cached;

  const table = buildScriptBindingTable(sortedToolNames, policy);
  if (scriptBindingTables.size >= SCRIPT_BINDING_TABLE_LIMIT) {
    const oldest = scriptBindingTables.keys().next().value;
    if (oldest !== undefined) scriptBindingTables.delete(oldest);
  }
  scriptBindingTables.set(key, table);
  return table;
}

/**
 * The session's turn catalog and the names it currently resolves. The turn
 * catalog is the same memoized build the send path consumed, so a Script
 * evaluation never rebuilds it; Script-surface topology is applied when the
 * bindings are built, exactly as {@link applyToolExecutionMode} does.
 */
async function getBindingCatalog(sessionId: string): Promise<{
  descriptors: LLMToolDescriptor[];
  resolvedNames: Set<string>;
}> {
  const descriptors = await generateToolsFromRegistry({ sessionId });
  const resolvedNames = new Set(
    resolveEffectiveToolContext({
      allTools: descriptors,
      loaded: getDeferredToolsService().getLoaded(sessionId),
      toolExecutionMode: getEffectiveToolExecutionMode(),
    }).tools.map(({ name }) => name)
  );
  return { descriptors, resolvedNames };
}

/** Return the tool bindings available inside a script evaluation. */
export function buildReplToolBindings(
  toolNames: readonly string[],
  policy: ToolExecutionSurfacePolicy,
  availableToolNames: ReadonlySet<string>,
  includedToolNames: ReadonlySet<string> = availableToolNames
): ReplToolBinding[] {
  const bindings: ReplToolBinding[] = [];
  for (const [toolName, path] of getScriptBindingTable(toolNames, policy)) {
    if (availableToolNames.has(toolName) && includedToolNames.has(toolName)) {
      bindings.push({ path, toolName });
    }
  }
  return bindings;
}

/**
 * Bindings for every tool a Script could reach, including deferred tools the
 * session has not loaded yet. Permission analysis uses this wider set so a
 * tool loaded between approval and evaluation still resolves to its name.
 * Like {@link getReplBindingSnapshot}, it reads the memoized turn catalog and
 * applies the Script surface policy while building the bindings.
 */
export async function getScriptPermissionBindings(
  sessionId: string
): Promise<ReplToolBinding[]> {
  const descriptors = await generateToolsFromRegistry({ sessionId });
  const toolNames = descriptors.map(({ spec }) => spec.name);
  return buildReplToolBindings(
    toolNames,
    getToolExecutionSurfacePolicy(),
    new Set(toolNames)
  );
}

/** Resolve the currently authorized bindings for one fresh evaluation. */
export async function getReplBindingSnapshot(
  sessionId: string
): Promise<ReplToolBinding[]> {
  if (getEffectiveToolExecutionMode() === ToolExecutionMode.DirectOnly) {
    throw new MetaError('Script execution is unavailable in this session');
  }
  const { descriptors, resolvedNames } = await getBindingCatalog(sessionId);
  const toolNames = descriptors.map(({ spec }) => spec.name);
  const policy = getToolExecutionSurfacePolicy();
  return buildReplToolBindings(toolNames, policy, resolvedNames);
}
