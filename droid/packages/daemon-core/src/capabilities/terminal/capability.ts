import { TERMINAL_METHODS } from './methods';

import type { TerminalCapabilityDeps } from './types';
import type { DaemonCapability } from '../../server/core/types';

export function createTerminalCapability(): DaemonCapability<TerminalCapabilityDeps> {
  return {
    methods: TERMINAL_METHODS,
    buildDeps: (toolbox) => ({
      env: toolbox.env,
      setConnectionCleanup: toolbox.setConnectionCleanup,
    }),
    load: async (deps) => {
      const { TerminalManager } =
        await import('../../terminal/terminal-manager');
      const { TerminalRequestHandler } =
        await import('../../server/handlers/terminal-request-handler');

      // The host hands the terminal environment over as a promise so the
      // login-shell spawn it resolves stays off daemon readiness; the manager
      // joins it at the first terminal spawn.
      const manager = new TerminalManager({
        shell: deps.env.shell,
        terminalEnv: deps.env.loginShellEnv ?? Promise.resolve({}),
        getChildEnvironment: deps.env.getChildEnvironment,
      });
      const handler = new TerminalRequestHandler(manager);
      deps.setConnectionCleanup(handler.buildConnectionCleanup());
      return handler;
    },
  };
}
