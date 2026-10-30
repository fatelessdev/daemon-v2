import { once } from 'lodash-es';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { LocalTerminalService } from '@/services/TerminalService/LocalTerminalService';
import type { ITerminalService } from '@/services/TerminalService/types';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

const createTerminalService = once((): ITerminalService => {
  const service = new LocalTerminalService();

  getShutdownCoordinator().registerHook(
    'terminal-processes',
    async () => {
      await service.releaseAll();
    },
    { priority: SHUTDOWN_HOOK_PRIORITY.ToolProcesses }
  );

  return service;
});
const terminalServiceDescriptor = createAgentServiceDescriptor({
  name: 'TerminalService',
  lifecycle: 'agent',
  create: () => new LocalTerminalService(),
  dispose: async (service: ITerminalService) => {
    await service.releaseAll();
  },
});

export function getTerminalService(): ITerminalService {
  const scoped = getAgentScopedService(terminalServiceDescriptor);
  return scoped ?? createTerminalService();
}
