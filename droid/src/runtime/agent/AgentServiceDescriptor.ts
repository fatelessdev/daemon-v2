import { MetaError } from '@factory/logging/errors';

import type {
  AgentServiceDescriptor,
  AgentServiceOptions,
  ScopedServiceEntry,
} from '@/runtime/agent/types';

/** Define once per service: the descriptor's identity is its registry key. */
export function createAgentServiceDescriptor<T>({
  name,
  lifecycle,
  create,
  dispose,
}: AgentServiceOptions<T>): AgentServiceDescriptor<T> {
  // A distinct entry class per descriptor keeps T intact in a heterogeneous
  // registry. A different descriptor cannot read this value, even at runtime.
  class ServiceEntry implements ScopedServiceEntry {
    readonly lifecycle = lifecycle;

    readonly value = create();

    async dispose(): Promise<void> {
      await dispose?.(this.value);
    }
  }

  return Object.freeze({
    create,
    createEntry: () => new ServiceEntry(),
    getValue: (entry: ScopedServiceEntry): T => {
      if (!(entry instanceof ServiceEntry)) {
        throw new MetaError(
          'Agent service entry does not match its descriptor',
          { name }
        );
      }
      return entry.value;
    },
  });
}
