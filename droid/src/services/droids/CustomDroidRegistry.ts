import path from 'path';

import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { DroidStorageService } from '@/services/droids/DroidStorageService';
import { getSettingsService } from '@/services/SettingsService';

let singletonService: DroidStorageService | null = null;
const droidStorageServiceDescriptor = createAgentServiceDescriptor({
  name: 'DroidStorageService',
  lifecycle: 'cwd',
  create: () => new DroidStorageService(getSettingsService().getManager()),
});

/**
 * Get singleton DroidStorageService instance.
 * For backward compatibility, this is used where DroidLoader was previously used.
 */
export function getDroidLoaderSingleton(): DroidStorageService {
  const scoped = getAgentScopedService(droidStorageServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!singletonService) {
    singletonService = new DroidStorageService();
  }
  return singletonService;
}

export function getCustomDroidPaths(): {
  project: string;
  personal: string;
} {
  const manager = getSettingsService().getManager();
  return {
    project: path.join(
      manager.getProjectPath() ??
        path.resolve(getAgentWorkingDirectory(), '.factory'),
      'droids'
    ),
    personal: path.join(manager.getUserPath(), 'droids'),
  };
}
