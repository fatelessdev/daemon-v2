import { logException } from '@factory/logging';
import { isDiagnosticIssue } from '@factory/runtime/diagnostics';

import {
  bindAgentRuntimeScope,
  getAgentScopedService,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { collectDiagnostics } from '@/services/diagnostics/DiagnosticsCollector';
import type { DiagnosticsState } from '@/services/diagnostics/types';
import { getSettingsService } from '@/services/SettingsService';

class DiagnosticsService {
  private state: DiagnosticsState = {
    results: [],
    hasIssues: false,
    lastChecked: null,
  };

  private subscribers = new Set<() => void>();

  private settingsListenerAttached = false;

  getState(): DiagnosticsState {
    return this.state;
  }

  subscribe(callback: () => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async refresh(): Promise<void> {
    try {
      const results = await collectDiagnostics();
      this.setState({
        results,
        hasIssues: results.some(isDiagnosticIssue),
        lastChecked: Date.now(),
      });
    } catch (error) {
      logException(error, '[DiagnosticsService] Failed to refresh');
    }
  }

  attachSettingsListener(): void {
    if (this.settingsListenerAttached) return;
    this.settingsListenerAttached = true;

    getSettingsService()
      .getManager()
      .on(
        'settings-changed',
        bindAgentRuntimeScope(() => {
          void this.refresh().catch(() => {});
        })
      );
  }

  private setState(state: DiagnosticsState): void {
    this.state = state;
    for (const callback of this.subscribers) {
      try {
        callback();
      } catch (error) {
        logException(error, '[DiagnosticsService] Subscriber callback failed');
      }
    }
  }
}

let instance: DiagnosticsService | null = null;
const diagnosticsServiceDescriptor = createAgentServiceDescriptor({
  name: 'DiagnosticsService',
  lifecycle: 'cwd',
  create: () => new DiagnosticsService(),
});

export function getDiagnosticsService(): DiagnosticsService {
  const scoped = getAgentScopedService(diagnosticsServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!instance) {
    instance = new DiagnosticsService();
  }
  return instance;
}
