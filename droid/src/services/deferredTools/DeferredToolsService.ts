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
 * Session-scoped service tracking which deferred tools have been "loaded"
 * via ToolSearch. Once loaded, a tool stays available for the rest of the session.
 */
export class DeferredToolsService {
  private loadedBySessionId = new Map<string, Set<string>>();

  markLoaded(sessionId: string | null | undefined, name: string): void {
    this.getOrCreateLoadedSet(sessionId).add(name);
  }

  markLoadedBatch(sessionId: string | null | undefined, names: string[]): void {
    const loaded = this.getOrCreateLoadedSet(sessionId);
    for (const name of names) {
      loaded.add(name);
    }
  }

  isLoaded(sessionId: string | null | undefined, name: string): boolean {
    return this.getLoaded(sessionId).has(name);
  }

  getLoaded(sessionId: string | null | undefined): ReadonlySet<string> {
    return (
      this.loadedBySessionId.get(sessionKeyOf(sessionId)) ??
      DeferredToolsService.EMPTY_LOADED_SET
    );
  }

  resetSession(sessionId: string | null | undefined): void {
    this.loadedBySessionId.delete(sessionKeyOf(sessionId));
  }

  reset(): void {
    this.loadedBySessionId.clear();
  }

  private getOrCreateLoadedSet(
    sessionId: string | null | undefined
  ): Set<string> {
    const sessionKey = sessionKeyOf(sessionId);
    const existing = this.loadedBySessionId.get(sessionKey);
    if (existing) {
      return existing;
    }

    const loaded = new Set<string>();
    this.loadedBySessionId.set(sessionKey, loaded);
    return loaded;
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
