import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';

import {
  resolveEffectiveToolContext,
  scriptSurfacePaths,
} from '@/agent/deferredTools';
import { generateToolsFromRegistry } from '@/agent/tools';
import type {
  AdvertisedMcpTools,
  CatalogToolDescriptor,
  ListedTool,
} from '@/agent/types';
import { formatMcpSelector } from '@/mcp/utils';
import type { ReplToolBinding } from '@/repl/protocol/types';
import {
  getEffectiveToolExecutionMode,
  getToolExecutionSurfacePolicy,
} from '@/repl/settings';
import type { ScriptBinding } from '@/repl/types';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import type { ToolExecutionSurfacePolicy } from '@/utils/toolAvailability/types';

import type { LLMToolDescriptor } from '@factory/droid-core/tools/types';

/** A tool a Script can bind: the path it claims and the selector it names. */
interface BindableTool
  extends ListedTool, Pick<LLMToolDescriptor, 'deferred' | 'mcpIdentity'> {
  selector: string;
}

/** The MCP tools of `descriptors`, the catalog a request declared. */
export function advertisedMcpToolsOf(
  descriptors: readonly LLMToolDescriptor[]
): AdvertisedMcpTools {
  return new Map(
    descriptors.flatMap(({ spec, mcpIdentity, scriptPath, deferred }) =>
      mcpIdentity ? [[spec.name, { mcpIdentity, scriptPath, deferred }]] : []
    )
  );
}

/**
 * The tools a Script call can bind, by the request it came from: every
 * non-MCP tool of the registry catalog, which already carries the connected
 * editor's tools, and each MCP tool as that request declared it, while some
 * tool still holds its name. A catalog refresh can hand an MCP name and its
 * path to another server's tool and back, so the declaration says which tool
 * the model meant; an MCP tool the request did not declare under its name is
 * not bindable.
 */
function bindableTools(
  registered: readonly CatalogToolDescriptor[],
  advertisedMcpTools: AdvertisedMcpTools
): BindableTool[] {
  const registeredNames = new Set(registered.map(({ spec }) => spec.name));
  return [
    ...registered.filter(({ mcpIdentity }) => !mcpIdentity),
    ...[...advertisedMcpTools]
      .filter(([name]) => registeredNames.has(name))
      .map(([name, { mcpIdentity, scriptPath, deferred }]) => ({
        spec: { name },
        scriptPath,
        deferred,
        mcpIdentity,
        selector: formatMcpSelector(
          mcpIdentity.serverName,
          mcpIdentity.toolName
        ),
      })),
  ];
}

/**
 * The tools `isAvailable` admits inside a script evaluation, each with the
 * path {@link scriptSurfacePaths} gives it over the whole catalog.
 * Availability is asked of the descriptor, not of its name: two tools can
 * share a name, and loading one of them binds only that one.
 */
export function bindableDescriptors<Descriptor extends ListedTool>(
  descriptors: readonly Descriptor[],
  policy: ToolExecutionSurfacePolicy,
  isAvailable: (descriptor: Descriptor) => boolean
): [Descriptor, ReplToolBinding][] {
  return [...scriptSurfacePaths(descriptors, policy)].flatMap(
    ([descriptor, path]) =>
      isAvailable(descriptor)
        ? [[descriptor, { path, toolName: descriptor.spec.name }]]
        : []
  );
}

/** The bindings of {@link bindableDescriptors}, each naming its tool. */
function scriptBindings<Descriptor extends BindableTool>(
  descriptors: readonly Descriptor[],
  policy: ToolExecutionSurfacePolicy,
  isAvailable: (descriptor: Descriptor) => boolean
): ScriptBinding[] {
  return bindableDescriptors(descriptors, policy, isAvailable).map(
    ([{ selector }, binding]) => ({ ...binding, selector })
  );
}

/** The bindings of {@link bindableDescriptors}. */
export function buildReplToolBindings<Descriptor extends ListedTool>(
  descriptors: readonly Descriptor[],
  policy: ToolExecutionSurfacePolicy,
  isAvailable: (descriptor: Descriptor) => boolean
): ReplToolBinding[] {
  return bindableDescriptors(descriptors, policy, isAvailable).map(
    ([, binding]) => binding
  );
}

/**
 * The binding each deferred tool this session has not loaded would get: what
 * tells a read of such a tool from a typo. Like {@link getReplBindingSnapshot},
 * it reads the memoized turn catalog and applies the Script surface policy
 * while building the bindings.
 */
export async function getScriptCatalogBindings(
  sessionId: string
): Promise<ScriptBinding[]> {
  const loaded = getDeferredToolsService().getLoaded(sessionId);
  return scriptBindings(
    await generateToolsFromRegistry({ sessionId }),
    getToolExecutionSurfacePolicy(),
    ({ deferred, selector }) => deferred === true && !loaded.has(selector)
  );
}

/**
 * The bindings a Script call gets, read once when the call is admitted: its
 * dry run, its approval prompt and its run all judge this one set, so a tool
 * a sibling call binds meanwhile reaches only a later Script. They are the
 * tools the turn resolved, with each MCP tool as `advertisedMcpTools`, the
 * request the call came from, declared it: a deferred tool the session
 * loaded, by its selector, and every other tool the turn offers. The turn
 * catalog is the same memoized build the send path consumed, so a Script
 * evaluation never rebuilds it; Script-surface topology is applied when the
 * bindings are built, exactly as {@link applyToolExecutionMode} does.
 */
export async function getReplBindingSnapshot(
  sessionId: string,
  advertisedMcpTools: AdvertisedMcpTools
): Promise<ScriptBinding[]> {
  if (getEffectiveToolExecutionMode() === ToolExecutionMode.DirectOnly) {
    throw new MetaError('Script execution is unavailable in this session');
  }
  const registered = await generateToolsFromRegistry({ sessionId });
  const loaded = getDeferredToolsService().getLoaded(sessionId);
  const surfacePolicy = getToolExecutionSurfacePolicy();
  const resolvedNames = new Set(
    resolveEffectiveToolContext({
      allTools: registered,
      loaded,
      surfacePolicy,
    }).tools.map(({ name }) => name)
  );
  return scriptBindings(
    bindableTools(registered, advertisedMcpTools),
    surfacePolicy,
    ({ deferred, mcpIdentity, selector, spec }) =>
      deferred
        ? loaded.has(selector)
        : mcpIdentity !== undefined || resolvedNames.has(spec.name)
  );
}
