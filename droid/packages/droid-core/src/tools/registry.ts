import { MetaError } from '@factory/logging/errors';

import { SandboxSideEffect } from './enums';
import {
  ToolExecutor,
  FactoryTool,
  ToolImplementation,
  ToolRegistryInterface,
} from './types';

import type { z } from 'zod';

const VALID_SIDE_EFFECTS = new Set<SandboxSideEffect>(
  Object.values(SandboxSideEffect)
);

function validateToolSandboxSideEffects(tool: FactoryTool): void {
  if (!Object.prototype.hasOwnProperty.call(tool, 'sideEffects')) {
    throw new MetaError('Tool is missing sandbox side-effect metadata', {
      toolId: tool.id,
    });
  }

  if (!Array.isArray(tool.sideEffects)) {
    throw new MetaError('Tool has invalid sandbox side-effect metadata', {
      toolId: tool.id,
    });
  }

  const invalid = tool.sideEffects.filter(
    (sideEffect) => !VALID_SIDE_EFFECTS.has(sideEffect)
  );
  if (invalid.length > 0) {
    throw new MetaError('Tool has invalid sandbox side-effect metadata', {
      toolId: tool.id,
      toolCallArgs: invalid.join(', '),
    });
  }
}

export class ToolRegistry<
  TDependencies,
> implements ToolRegistryInterface<TDependencies> {
  private registry: Map<string, ToolImplementation<TDependencies>> = new Map();

  private toolIdsByLlmId = new Map<string, Set<string>>();

  private mutationCount = 0;

  /**
   * Monotonic count of registrations and removals. Two reads with the same
   * generation saw the same registered definitions, so catalog builders can
   * key derived work on it instead of diffing the registry.
   */
  get generation(): number {
    return this.mutationCount;
  }

  register<TInputSchema extends z.ZodTypeAny>(
    implementation: ToolImplementation<TDependencies, TInputSchema>
  ): void {
    validateToolSandboxSideEffects(implementation.tool);
    const previousTool = this.registry.get(implementation.tool.id)?.tool;
    if (previousTool && previousTool.llmId !== implementation.tool.llmId) {
      this.removeFromLlmIdIndex(previousTool);
    }
    this.mutationCount += 1;
    // Stored with its input type erased; native tools' inputs are validated
    // against `tool.inputZodSchema` before the executor runs.
    const { tool, executorFactory, executorInstance } = implementation;
    this.registry.set(tool.id, { tool, executorFactory, executorInstance });
    let toolIds = this.toolIdsByLlmId.get(implementation.tool.llmId);
    if (!toolIds) {
      toolIds = new Set();
      this.toolIdsByLlmId.set(implementation.tool.llmId, toolIds);
    }
    toolIds.add(implementation.tool.id);
  }

  /**
   * Retrieves (lazily creating, if not already created) the ToolExecutor for the given identifier.
   * Returns undefined if no executor or tool is registered for this identifier.
   */
  getExecutor(toolId: string): ToolExecutor<TDependencies> | undefined {
    const implementation = this.registry.get(toolId);
    if (!implementation) {
      return undefined;
    }
    if (!implementation.executorInstance) {
      // Create the executor lazily using the provided factory
      implementation.executorInstance =
        implementation.executorFactory() ?? undefined;
    }
    return implementation.executorInstance;
  }

  /**
   * Retrieves the Tool definition for the given identifier.
   * Returns undefined if no such tool identifier is registered.
   */
  getTool(toolId: string): FactoryTool | undefined {
    return this.registry.get(toolId)?.tool;
  }

  /**
   * Returns all registered FactoryTool definitions.
   */
  getAllTools(): FactoryTool[] {
    return Array.from(this.registry.values()).map((impl) => impl.tool);
  }

  /**
   * Every registered Tool definition with the given llmId, in registration
   * order. Distinct ids can share an llmId when their provider-facing names
   * sanitize alike.
   */
  getToolsByLlmId(llmId: string): FactoryTool[] {
    const toolIds = this.toolIdsByLlmId.get(llmId);
    if (!toolIds) return [];
    const tools: FactoryTool[] = [];
    for (const toolId of toolIds) {
      const tool = this.registry.get(toolId)?.tool;
      if (tool) tools.push(tool);
    }
    return tools;
  }

  /**
   * Retrieves the first-registered Tool definition for the given llmId.
   * Returns undefined if no such tool llmId is registered.
   */
  getToolByLlmId(llmId: string): FactoryTool | undefined {
    return this.getToolsByLlmId(llmId)[0];
  }

  unregisterTool(toolId: string): void {
    const tool = this.registry.get(toolId)?.tool;
    if (!tool) {
      return;
    }
    this.removeFromLlmIdIndex(tool);
    this.registry.delete(toolId);
    this.mutationCount += 1;
  }

  private removeFromLlmIdIndex(tool: FactoryTool): void {
    const toolIds = this.toolIdsByLlmId.get(tool.llmId);
    if (!toolIds) return;
    toolIds.delete(tool.id);
    if (toolIds.size === 0) {
      this.toolIdsByLlmId.delete(tool.llmId);
    }
  }
}
