import { EventEmitter } from 'node:events';

import { z } from 'zod';

import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';
import { logInfo } from '@factory/logging';
import {
  CONNECTOR_TOOL_CALL_SUMMARY_KEY,
  TOOL_CALL_SUMMARY_JSON_SCHEMA,
} from '@factory/utils/toolCallSummary';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  connectorCatalogDigest,
  connectorOf,
  friendlyToolName,
  parseConnectorToolName,
} from '@/tools/executors/client/connectors/connector-name';
import { resolveConnectorSessionId } from '@/tools/executors/client/connectors/connector-session';
import { ConnectorToolExecutor } from '@/tools/executors/client/connectors/ConnectorToolExecutor';
import {
  CONNECTOR_CATALOG_COMPILED_MESSAGE,
  CONNECTOR_CATALOG_VISIBLE_ATTRIBUTES,
  CONNECTOR_CATALOG_VISIBLE_MESSAGE,
  CONNECTOR_TOOLS_CHANGED,
} from '@/tools/executors/client/connectors/constants';
import { isAuthenticateTool } from '@/tools/executors/client/connectors/format';
import { getTUIToolRegistry } from '@/tools/registry';
import { CliClientToolDependencies } from '@/tools/types';

import type { ConnectorTool } from '@factory/common/api/connectors';
import type {
  FactoryTool,
  InputJSONSchema,
  ToolImplementation,
} from '@factory/droid-core/tools/types';

const CONNECTOR_TOOL_ID_PREFIX = 'connectors_';

interface ConnectorRegistryState {
  events: EventEmitter;
  /** Connector tools currently registered, keyed by connector tool name. */
  registered: ReadonlyMap<string, ConnectorTool>;
  /** The visible catalog last announced for this registry, and to which session. */
  visible?: { sessionId: string | undefined; digest: string };
}

const sharedConnectorRegistryState: ConnectorRegistryState = {
  events: new EventEmitter(),
  registered: new Map(),
};
const connectorRegistryStateDescriptor = createAgentServiceDescriptor({
  name: 'ConnectorRegistryState',
  lifecycle: 'agent',
  create: (): ConnectorRegistryState => ({
    events: new EventEmitter(),
    registered: new Map(),
  }),
});

function getConnectorRegistryState(): ConnectorRegistryState {
  return (
    getAgentScopedService(connectorRegistryStateDescriptor) ??
    sharedConnectorRegistryState
  );
}

class ConnectorToolRegistryEvents {
  on(event: string, listener: (...args: unknown[]) => void): this {
    getConnectorRegistryState().events.on(event, listener);
    return this;
  }

  off(event: string, listener: (...args: unknown[]) => void): this {
    getConnectorRegistryState().events.off(event, listener);
    return this;
  }

  emit(event: string, ...args: unknown[]): boolean {
    return getConnectorRegistryState().events.emit(event, ...args);
  }

  removeAllListeners(event?: string): this {
    getConnectorRegistryState().events.removeAllListeners(event);
    return this;
  }
}

export const connectorToolRegistryEvents = new ConnectorToolRegistryEvents();

/** Stable registry tool id for a connector tool name, e.g. `connectors_github__list_pull_requests`. */
export function connectorToolId(name: string): string {
  return `${CONNECTOR_TOOL_ID_PREFIX}${name}`;
}

/** Whether a registry tool id belongs to a registered connector tool (`connectors_`-prefixed). */
export function isConnectorRegistryToolId(id: string): boolean {
  return id.startsWith(CONNECTOR_TOOL_ID_PREFIX);
}

/** Inverse of {@link connectorToolId}: the `app__capability` name, or null for a non-connector id. */
export function connectorToolNameFromId(id: string): string | null {
  return isConnectorRegistryToolId(id)
    ? id.slice(CONNECTOR_TOOL_ID_PREFIX.length)
    : null;
}

/**
 * Whether a raw tool-selection identifier could resolve to a connector tool
 * once one is registered: a `connectors_`-prefixed registry id or a bare
 * `app__capability` connector tool name (llmId form). Restricted exec turns
 * use this to skip the connector fetch when their restrict list can never
 * admit a connector tool.
 */
export function mayReferenceConnectorTool(identifier: string): boolean {
  const normalized = identifier.trim().toLowerCase();
  return (
    isConnectorRegistryToolId(normalized) ||
    parseConnectorToolName(normalized) !== null
  );
}

/**
 * The connector tool metadata (including `readOnly`) currently registered under
 * a connector tool name (`app__capability`), or undefined when no such
 * connector tool is registered. Used by the confirmation layer to derive a
 * connector call's impact level, keeping connector metadata in one place now
 * that connector tools live in the registry.
 */
export function getRegisteredConnectorTool(
  name: string
): ConnectorTool | undefined {
  return getConnectorRegistryState().registered.get(name);
}

/**
 * Whether any connector tool is currently registered. A failed connector fetch
 * falls back to these, so an empty registry means the turn's catalog carries no
 * connector information at all.
 */
export function hasRegisteredConnectorTools(): boolean {
  return getConnectorRegistryState().registered.size > 0;
}

// Backend-supplied connector schemas cross a third-party boundary, so validate
// the object shape with Zod instead of hand-rolled narrowing; passthrough keeps
// extra JSON Schema keywords the connector may declare.
const connectorInputJsonSchema = z
  .object({
    type: z.literal('object'),
    properties: z.record(z.unknown()),
    required: z.array(z.string()).optional(),
    additionalProperties: z.unknown().optional(),
    definitions: z.record(z.unknown()).optional(),
  })
  .passthrough();

function coerceInputSchema(
  schema: ConnectorTool['inputSchema']
): InputJSONSchema {
  const parsed = connectorInputJsonSchema.safeParse(schema);
  const inputSchema = parsed.success
    ? parsed.data
    : { type: 'object' as const, properties: {} };

  return {
    ...inputSchema,
    properties: {
      ...inputSchema.properties,
      [CONNECTOR_TOOL_CALL_SUMMARY_KEY]: TOOL_CALL_SUMMARY_JSON_SCHEMA,
    },
    required: [
      CONNECTOR_TOOL_CALL_SUMMARY_KEY,
      ...(inputSchema.required ?? []).filter(
        (field) => field !== CONNECTOR_TOOL_CALL_SUMMARY_KEY
      ),
    ],
  };
}

/**
 * Convert a connected connector tool into a first-class `FactoryTool`. The
 * `llmId` stays the connector tool name (`app__capability`) so the model-facing
 * contract, existing transcripts, display-name parsing, and connector-vs-MCP
 * dedup all keep working, while the registry `id` is `connectors_`-prefixed so
 * connector tools fit the id-based exec allowlist like MCP tools do. Connector
 * dispatch runs remotely, so the side-effect profile is ExternalService and the
 * sandbox pre-check routes it through the same argument checks as MCP tools.
 */
function createConnectorFactoryTool(tool: ConnectorTool): FactoryTool {
  const slug = connectorOf(tool.name, tool.name);
  return {
    id: connectorToolId(tool.name),
    llmId: tool.name,
    displayName: friendlyToolName(tool.name),
    description: tool.description ?? '',
    inputSchema: coerceInputSchema(tool.inputSchema),
    inputZodSchema: z.record(z.unknown()),
    toolkit: `Connector:${slug}`,
    executionLocation: ToolExecutionLocation.Client,
    isMcpTool: false,
    source: 'connector',
    isVisibleToUser: true,
    isTopLevelTool: true,
    requiresConfirmation: true,
    sideEffects: [SandboxSideEffect.ExternalService],
    outputSchemas: {
      result: z.string(),
    },
    isToolEnabled: true,
    deferred: true,
  };
}

/**
 * Compiled definitions keyed by catalog entry, process-wide. The connector
 * catalog owner hands every session the same parsed entry objects until the
 * backend catalog changes, so one compilation (schema validation, summary
 * augmentation) serves every agent that registers the entry. The compiled
 * `FactoryTool` is immutable and carries no executor, so sharing it does not
 * share execution state: each registration wraps it in its own
 * implementation, and executors stay per registry.
 */
const compiledConnectorTools = new WeakMap<ConnectorTool, FactoryTool>();

function compileConnectorTool(tool: ConnectorTool): FactoryTool {
  let compiled = compiledConnectorTools.get(tool);
  if (compiled === undefined) {
    compiled = createConnectorFactoryTool(tool);
    compiledConnectorTools.set(tool, compiled);
  }
  return compiled;
}

function createConnectorToolImplementation(
  tool: ConnectorTool
): ToolImplementation<CliClientToolDependencies> {
  return {
    tool: compileConnectorTool(tool),
    executorFactory: () => new ConnectorToolExecutor(tool.name),
  };
}

/**
 * Whether the registered `FactoryTool` compiled from `previous` is still valid
 * for `next`. The compiled tool derives only from the name (equal here by
 * construction), description, and inputSchema; `readOnly` is read from the
 * connector tool itself at confirmation time. Catalog entries are parsed
 * JSON objects that are never mutated in place: a memory hit hands back the
 * same objects, and any changed backend catalog arrives as fresh objects, so
 * inputSchema reference identity is an exact "unchanged" signal.
 */
function compiledToolIsCurrent(
  previous: ConnectorTool,
  next: ConnectorTool
): boolean {
  return (
    previous.description === next.description &&
    previous.inputSchema === next.inputSchema
  );
}

interface VisibleConnectorCatalog {
  /** Admitted catalog entries keyed by connector tool name. */
  tools: ReadonlyMap<string, ConnectorTool>;
  digest: string;
}

/**
 * Admitted entries and their digest per catalog array, process-wide. The
 * catalog owner hands every session the same array until the backend catalog
 * changes, so admission filtering, the digest, and every admitted entry's
 * compilation run once per catalog rather than once per session turn. Nothing
 * mutates an admitted map, so registries may share it.
 */
const visibleConnectorCatalogs = new WeakMap<
  readonly ConnectorTool[],
  VisibleConnectorCatalog
>();

/**
 * Admit and compile a catalog array without registering anything: filters
 * `authenticate_<app>` connect-actions and any name that is not
 * connector-shaped (`app__capability`, e.g. `___`-shaped names that collide
 * with the MCP tool namespace, or a bare name that could shadow a core/MCP
 * tool like `Read`), digests the admitted ids, and compiles each admitted
 * entry's `FactoryTool`. {@link reconcileConnectorTools} calls this when a
 * session first needs the catalog; an array seen before returns its memoized
 * result. {@link CONNECTOR_CATALOG_COMPILED_MESSAGE} is logged once per array
 * that admits at least one entry, carrying the admitted count and digest on
 * the same `LogMetadata` fields as the visible record
 * ({@link CONNECTOR_CATALOG_VISIBLE_ATTRIBUTES}).
 */
export function compileConnectorCatalog(
  tools: readonly ConnectorTool[]
): VisibleConnectorCatalog {
  let visible = visibleConnectorCatalogs.get(tools);
  if (visible === undefined) {
    const admitted = new Map<string, ConnectorTool>();
    for (const tool of tools) {
      if (
        isAuthenticateTool(tool) ||
        parseConnectorToolName(tool.name) === null
      ) {
        continue;
      }
      admitted.set(tool.name, tool);
      compileConnectorTool(tool);
    }
    visible = {
      tools: admitted,
      digest: connectorCatalogDigest([...admitted.keys()].map(connectorToolId)),
    };
    visibleConnectorCatalogs.set(tools, visible);
    // Airgap mode reconciles a fresh `[]` on every request build; nothing was
    // compiled for it, so it earns no record.
    if (admitted.size > 0) {
      logInfo(CONNECTOR_CATALOG_COMPILED_MESSAGE, {
        [CONNECTOR_CATALOG_VISIBLE_ATTRIBUTES.toolCount]: admitted.size,
        [CONNECTOR_CATALOG_VISIBLE_ATTRIBUTES.catalogDigest]: visible.digest,
      });
    }
  }
  return visible;
}

/**
 * Reconcile the TUI registry so it holds exactly the connector tools in
 * `tools`: register newly connected ones, unregister tools that disappeared,
 * re-register only those whose definition changed, and emit
 * {@link CONNECTOR_TOOLS_CHANGED} when the id set changed. Called with the
 * session's fresh connector tools each request build (and with `[]` in airgap
 * mode) so connector tools flow through the same registry pipeline as core and
 * MCP tools. Admission and compilation come from
 * {@link compileConnectorCatalog}, memoized per catalog array, so a session
 * joining an already compiled catalog only registers;
 * {@link CONNECTOR_CATALOG_VISIBLE_MESSAGE} is logged once per session
 * whenever the visible set it sees is established or changes, and stays
 * silent across turns on an unchanged catalog.
 */
export function reconcileConnectorTools(
  tools: readonly ConnectorTool[],
  sessionId?: string | null
): void {
  const state = getConnectorRegistryState();
  const registry = getTUIToolRegistry();
  const visible = compileConnectorCatalog(tools);
  const desired = visible.tools;

  let changed = false;

  for (const name of state.registered.keys()) {
    if (!desired.has(name)) {
      const id = connectorToolId(name);
      registry.unregisterTool(id);
      logInfo('Unregistered connector tool', { toolId: id });
      changed = true;
    }
  }

  const newlyRegisteredIds: string[] = [];
  for (const [name, tool] of desired) {
    const previous = state.registered.get(name);
    if (previous === undefined || !compiledToolIsCurrent(previous, tool)) {
      registry.register(createConnectorToolImplementation(tool));
    }
    if (previous === undefined) {
      newlyRegisteredIds.push(connectorToolId(name));
      changed = true;
    }
  }
  // One line per reconcile: a session start admits hundreds of connector tools.
  if (newlyRegisteredIds.length > 0) {
    logInfo('Registered connector tools', {
      count: newlyRegisteredIds.length,
      toolIds: newlyRegisteredIds,
    });
  }

  state.registered = desired;

  const visibleSessionId = resolveConnectorSessionId(sessionId);
  if (
    state.visible === undefined ||
    state.visible.digest !== visible.digest ||
    state.visible.sessionId !== visibleSessionId
  ) {
    state.visible = { sessionId: visibleSessionId, digest: visible.digest };
    logInfo(CONNECTOR_CATALOG_VISIBLE_MESSAGE, {
      sessionId: visibleSessionId,
      [CONNECTOR_CATALOG_VISIBLE_ATTRIBUTES.toolCount]: desired.size,
      [CONNECTOR_CATALOG_VISIBLE_ATTRIBUTES.catalogDigest]: visible.digest,
      [CONNECTOR_CATALOG_VISIBLE_ATTRIBUTES.registryGeneration]:
        registry.generation,
    });
  }

  if (changed) {
    connectorToolRegistryEvents.emit(CONNECTOR_TOOLS_CHANGED);
  }
}
