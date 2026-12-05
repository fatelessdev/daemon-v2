import { TERMINAL_METHODS } from './methods';

import type { DaemonCapability } from '../../server/core/types';
import type { TerminalCapabilityDeps } from './types';

export function createTerminalCapability(): DaemonCapability<TerminalCapabilityDeps> {
  return {
    methods: TERMINAL_METHODS,
    buildDeps: (toolbox) => ({
      env: toolbox.env,
      setConnectionCleanup: toolbox.setConnectionCleanup,
      getSessionCwd: (sessionId) =>
        toolbox.registry.getSessionState(sessionId)?.cwd,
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
      const handler = new TerminalRequestHandler(manager, {
        getSessionCwd: deps.getSessionCwd,
      });
      deps.setConnectionCleanup(handler.buildConnectionCleanup());
      return handler;
    },
  };
}
