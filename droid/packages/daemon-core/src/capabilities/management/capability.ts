import { DaemonManagementMethod } from '@factory/droid-sdk-core/protocol/daemon';

import type { DaemonCapability } from '../../server/core/types';
import type {
  ManagementCapabilityDeps,
  ManagementCapabilityHostDeps,
} from './types';

export function createManagementCapability(
  host: ManagementCapabilityHostDeps = {}
): DaemonCapability<ManagementCapabilityDeps> {
  return {
    methods: Object.values(DaemonManagementMethod),
    buildDeps: (toolbox) => ({
      env: toolbox.env,
      ...host,
      reverifySharedSession: (sessionId) =>
        toolbox.getConnectionHandler?.().reverifySharedSession(sessionId) ?? 0,
    }),
    load: async (deps) => {
      const { ManagementHandler } =
        await import('../../server/handlers/management-request-handler');
      return new ManagementHandler(deps);
    },
  };
}
