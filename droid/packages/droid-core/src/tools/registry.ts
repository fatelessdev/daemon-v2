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

  /**
   * The one tool id each llmId names. The catalog advertises a tool, a Script
   * binds it, and dispatch runs it all by llmId, so a second tool under one
   * llmId would let each of them pick a different one.
   */
  private readonly toolIdByLlmId = new Map<string, string>();

  private mutationCount = 0;

  /**
   * Monotonic count of registrations and removals. Two reads with the same
   * generation saw the same registered definitions, so catalog builders can
   * key derived work on it instead of diffing the registry.
   */
  get generation(): number {
    return this.mutationCount;
  }

  /**
   * Register `implementation` as the one tool under its id and the one under
   * its llmId, replacing whichever tools held either. A source that must
   * yield a name to another source's tool checks what is registered first.
   */
  register<TInputSchema extends z.ZodTypeAny>(
    implementation: ToolImplementation<TDependencies, TInputSchema>
  ): void {
    const { tool, executorFactory, executorInstance } = implementation;
    validateToolSandboxSideEffects(tool);
    const previousTool = this.registry.get(tool.id)?.tool;
    if (previousTool) {
      this.toolIdByLlmId.delete(previousTool.llmId);
    }
    const holder = this.toolIdByLlmId.get(tool.llmId);
    if (holder !== undefined) {
      this.registry.delete(holder);
    }
    this.mutationCount += 1;
    // Stored with its input type erased; native tools' inputs are validated
    // against `tool.inputZodSchema` before the executor runs.
    this.registry.set(tool.id, { tool, executorFactory, executorInstance });
    this.toolIdByLlmId.set(tool.llmId, tool.id);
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
   * The registered Tool definition for the given llmId, or undefined when no
   * tool is registered under it.
   */
  getToolByLlmId(llmId: string): FactoryTool | undefined {
    const toolId = this.toolIdByLlmId.get(llmId);
    return toolId === undefined ? undefined : this.registry.get(toolId)?.tool;
  }

  unregisterTool(toolId: string): void {
    const tool = this.registry.get(toolId)?.tool;
    if (!tool) {
      return;
    }
    this.toolIdByLlmId.delete(tool.llmId);
    this.registry.delete(toolId);
    this.mutationCount += 1;
  }
}
