import { DaemonSoftwareFactoryMethod } from '@factory/droid-sdk-core/protocol/daemon';

import type { DaemonCapability } from '../../server/core/types';

export function createSoftwareFactoryCapability(): DaemonCapability {
  return {
    methods: Object.values(DaemonSoftwareFactoryMethod),
    buildDeps: (toolbox) => ({ env: toolbox.env }),
    load: async (deps) => {
      const { SoftwareFactoryRequestHandler } =
        await import('../../server/handlers/software-factory-request-handler');
      return new SoftwareFactoryRequestHandler({
        apiBaseUrl: deps.env.apiBaseUrl,
        runtimeAuthConfig: deps.env.runtimeAuthConfig,
        machineId: deps.env.machineId,
      });
    },
  };
}
