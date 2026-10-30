import { DaemonSettingsMethod } from '@factory/droid-sdk-core/protocol/daemon';

import type { SettingsCapabilityOptions } from './types';
import type { DaemonCapability } from '../../server/core/types';

export function createSettingsCapability(
  options: SettingsCapabilityOptions
): DaemonCapability {
  return {
    methods: Object.values(DaemonSettingsMethod),
    buildDeps: (toolbox) => ({ env: toolbox.env }),
    load: async ({ env }) => {
      const { SettingsHandler } =
        await import('../../server/handlers/settings-request-handler');
      return new SettingsHandler(env.runtimeAuthConfig, options);
    },
  };
}
