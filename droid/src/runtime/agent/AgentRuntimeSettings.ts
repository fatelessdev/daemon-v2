import { getProcessEnvironment } from '@factory/runtime/environment';
import { McpSettingsManager, SettingsManager } from '@factory/runtime/settings';

import {
  getAgentRuntimeScope,
  getAgentScopedService,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';

const settingsManagerDescriptor = createAgentServiceDescriptor({
  name: 'AgentSettingsManager',
  lifecycle: 'cwd',
  create: () => {
    const scope = getAgentRuntimeScope();
    if (!scope) {
      throw new Error('Agent settings manager requires a runtime scope');
    }
    return new SettingsManager({
      workingDirectory: scope.cwd,
      runtimeSettingsPath: scope.runtimeSettingsPath,
      runtimeSettingsOverlay: {
        runtimeSettingsAuthority: scope.runtimeSettingsAuthority,
      },
      environment: {
        getAll: () => scope.applyEnvironmentOverrides(getProcessEnvironment()),
        set: (name, value) => {
          if (scope.isActive) scope.setOrgEnvironmentVariable(name, value);
        },
      },
    });
  },
  dispose: (manager: SettingsManager) => manager.dispose(),
});

export function getAgentSettingsManager(): SettingsManager {
  return (
    getAgentScopedService(settingsManagerDescriptor) ??
    SettingsManager.getInstance()
  );
}

const mcpSettingsManagerDescriptor = createAgentServiceDescriptor({
  name: 'AgentMcpSettingsManager',
  lifecycle: 'cwd',
  create: () => new McpSettingsManager(getAgentSettingsManager()),
});

export function getAgentMcpSettingsManager(): McpSettingsManager {
  return (
    getAgentScopedService(mcpSettingsManagerDescriptor) ??
    McpSettingsManager.getInstance()
  );
}
