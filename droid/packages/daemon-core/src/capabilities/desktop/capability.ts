import { DaemonDesktopMethod } from '@factory/droid-sdk-core/protocol/daemon';

import { RemoteDesktopController } from '../../desktop/remote-desktop';

import type { DaemonCapability } from '../../server/core/types';
import type { DesktopCapabilityDeps } from './types';

export function createDesktopCapability(): DaemonCapability<DesktopCapabilityDeps> {
  return {
    methods: Object.values(DaemonDesktopMethod),
    buildDeps: (toolbox) => ({ env: toolbox.env }),
    load: async (deps) => {
      const { DesktopRequestHandler } =
        await import('../../server/handlers/desktop-request-handler');
      return new DesktopRequestHandler(
        new RemoteDesktopController(deps.env.machineType)
      );
    },
  };
}
