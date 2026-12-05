import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';

/**
 * Canonical map key for session-scoped tool state: the sessionId, or a shared
 * fallback when none exists yet. All session-keyed tool stores (the loaded
 * set here, the ToolSearch registry, the connector catalog) must key
 * identically so writes and reads agree even before a session id is assigned.
 */
export function sessionKeyOf(sessionId: string | null | undefined): string {
  return sessionId ?? '__no_session__';
}

/**
 * Which deferred tools each session has loaded, by selector, in load order.
 * `SessionService.loadDeferredTools` adds a tool after it appends the load's
 * record, or without one where there is no transcript to write, and opening
 * a session to run replaces its entry with the file's records. Nothing else
 * removes a tool, so a load the file records lasts as long as the file.
 */
export class DeferredToolsService {
  private loadedBySessionId = new Map<string, Set<string>>();

  isLoaded(sessionId: string | null | undefined, selector: string): boolean {
    return this.getLoaded(sessionId).has(selector);
  }

  getLoaded(sessionId: string | null | undefined): ReadonlySet<string> {
    return (
      this.loadedBySessionId.get(sessionKeyOf(sessionId)) ??
      DeferredToolsService.EMPTY_LOADED_SET
    );
  }

  /** For `SessionService.loadDeferredTools` alone. */
  add(
    sessionId: string | null | undefined,
    selectors: readonly string[]
  ): void {
    const sessionKey = sessionKeyOf(sessionId);
    const loaded = this.loadedBySessionId.get(sessionKey) ?? new Set<string>();
    for (const selector of selectors) {
      loaded.add(selector);
    }
    this.loadedBySessionId.set(sessionKey, loaded);
  }

  /** Replace a session's entry with the loads its file records. */
  restore(
    sessionId: string | null | undefined,
    recorded: readonly string[]
  ): void {
    this.loadedBySessionId.set(sessionKeyOf(sessionId), new Set(recorded));
  }

  reset(): void {
    this.loadedBySessionId.clear();
  }

  private static readonly EMPTY_LOADED_SET = new Set<string>();
}

let instance: DeferredToolsService | null = null;
const deferredToolsServiceDescriptor = createAgentServiceDescriptor({
  name: 'DeferredToolsService',
  lifecycle: 'agent',
  create: () => new DeferredToolsService(),
});

export function getDeferredToolsService(): DeferredToolsService {
  const scoped = getAgentScopedService(deferredToolsServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!instance) {
    instance = new DeferredToolsService();
  }
  return instance;
}
