import { agent as createAcpApp, ndJsonStream } from '@agentclientprotocol/sdk';
import { z } from 'zod';

import { DroidMode, DroidSubMode } from '@factory/common/shared';
import { logInfo, logWarn } from '@factory/logging';

import { AcpAgent } from '@/acp/AcpAgent';
import { nodeToWebReadable, nodeToWebWritable } from '@/acp/utils/nodeStreams';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { exitWithCode } from '@/utils/exitWithCode';

/* eslint-disable no-console */
function redirectConsoleOutput(): void {
  const redirect = (...args: unknown[]): void => {
    const formatted = args
      .map((value) =>
        typeof value === 'string' ? value : JSON.stringify(value)
      )
      .join(' ');
    process.stderr.write(`${formatted}\n`);
  };

  console.log = redirect;
  console.info = redirect;
  console.warn = redirect;
  console.debug = redirect;
}
/* eslint-enable no-console */

export async function runAcpDaemon(): Promise<void> {
  redirectConsoleOutput();
  logInfo('[Daemon] Starting ACP daemon runner');
  getDroidRuntimeService().setDroidMode(
    DroidMode.InteractiveCLI,
    DroidSubMode.ACP
  );

  CliTelemetryClient.getInstance().setDroidMode(
    DroidMode.InteractiveCLI,
    `${DroidSubMode.ACP}-daemon`
  );

  const stream = ndJsonStream(
    nodeToWebWritable(process.stdout),
    nodeToWebReadable(process.stdin)
  );

  let agent: AcpAgent;
  const connection = createAcpApp()
    .onConnect(({ client }) => {
      agent = new AcpAgent(client);
    })
    .onRequest('initialize', ({ params }) => agent.initialize(params))
    .onRequest('authenticate', async (context) => {
      await agent.authenticate(context.params, context);
      return {};
    })
    .onRequest('session/new', (context) =>
      agent.newSession(context.params, context)
    )
    .onRequest('session/load', (context) =>
      agent.loadSession(context.params, context)
    )
    .onRequest('session/resume', (context) =>
      agent.resumeSession(context.params, context)
    )
    .onRequest('session/fork', (context) =>
      agent.unstable_forkSession(context.params, context)
    )
    .onRequest('session/list', ({ params }) => agent.listSessions(params))
    .onRequest('session/close', ({ params }) => agent.closeSession(params))
    .onRequest('logout', ({ params }) => agent.logout(params))
    .onRequest('session/prompt', (context) =>
      agent.prompt(context.params, context)
    )
    // Keep these handlers adjacent: SDK dispatch awaits each preceding
    // handler, so a later cancel handler can overtake the next prompt.
    .onNotification('session/cancel', ({ params }) => agent.cancel(params))
    .onRequest('session/set_mode', ({ params }) => agent.setSessionMode(params))
    .onRequest('session/set_config_option', ({ params }) =>
      agent.setSessionConfigOption(params)
    )
    // Older editors still send this method instead of the model config option.
    .onRequest(
      'session/set_model',
      z.object({ sessionId: z.string(), modelId: z.string() }),
      ({ params }) => agent.setSessionModel(params)
    )
    .connect(stream);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logInfo('[Daemon] Shutting down ACP daemon runner');

    // Stops the in-process daemon and the session workers it started.
    if (agent) {
      try {
        await agent.dispose();
      } catch (error) {
        logWarn('[Daemon] ACP error disposing agent', { cause: error });
      }
    }

    await exitWithCode(0);
  };

  process.on('SIGINT', () => {
    shutdown().catch(() => {});
  });
  process.on('SIGTERM', () => {
    shutdown().catch(() => {});
  });

  process.stdin.resume();

  try {
    await connection.closed;
  } catch (error) {
    logWarn('[Daemon] ACP connection closed with error', {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    await shutdown();
  }
}
