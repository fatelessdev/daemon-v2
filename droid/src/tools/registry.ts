import { once } from 'lodash-es';

import { ToolRegistry } from '@factory/droid-core/tools/registry';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { CliClientToolDependencies, type BuiltinTuiTool } from '@/tools/types';

import type { z } from 'zod';

// Only immutable built-in definitions/factories belong here. Dynamic MCP,
// connector, Task, and StructuredOutput registrations never seed another agent.
const builtins: BuiltinTuiTool[] = [];

export function registerBuiltinTuiTool<TInputSchema extends z.ZodTypeAny>(
  implementation: BuiltinTuiTool<TInputSchema>
): void {
  // Re-packing erases the schema parameter, which the generic object itself
  // cannot be assigned across.
  const { tool, executorFactory } = implementation;
  builtins.push({ tool, executorFactory });
}

function createRegistryState() {
  return {
    registry: new ToolRegistry<CliClientToolDependencies>(),
    builtinCount: 0,
  };
}

const registryDescriptor = createAgentServiceDescriptor({
  name: 'TuiToolRegistry',
  lifecycle: 'agent',
  create: createRegistryState,
});
const getHostRegistryState = once(createRegistryState);

export function getTUIToolRegistry(): ToolRegistry<CliClientToolDependencies> {
  const state =
    getAgentScopedService(registryDescriptor) ?? getHostRegistryState();
  // A registry may be created before tui.ts is imported. Catch up lazily,
  // without restoring tools deliberately unregistered after initialization.
  while (state.builtinCount < builtins.length) {
    const implementation = builtins[state.builtinCount];
    state.registry.register({
      tool: { ...implementation.tool },
      executorFactory: implementation.executorFactory,
    });
    state.builtinCount += 1;
  }
  return state.registry;
}
