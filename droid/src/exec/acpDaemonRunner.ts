import { agentProtocolRouter } from '@agentclientprotocol/sdk/experimental/v2';
import {
  agent as createAcpApp,
  ndJsonStream,
} from '@agentclientprotocol/sdk/unstable';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { DroidMode, DroidSubMode } from '@factory/common/shared';
import { ListModelsOptionsSchema } from '@factory/droid-sdk-core/protocol/models';
import { logInfo, logWarn } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';

import { AcpAgent, createV1AcpWire } from '@/acp/AcpAgent';
import {
  AuthStatusRequestSchema,
  SetSessionModelRequestSchema,
} from '@/acp/protocol/schemas';
import { nodeToWebReadable, nodeToWebWritable } from '@/acp/utils/nodeStreams';
import { createAcpV2App } from '@/acp/v2/AcpV2Adapter';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { ShutdownPhase, ShutdownTrigger } from '@/utils/enums';
import { exitWithCode } from '@/utils/exitWithCode';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

// The SDK caps each incoming line at 32 MiB by default (since 1.5.1); a longer
// line errors the stream, which closes the connection and exits this agent.
// Large multi-attachment prompts need more room, but the cap stays bounded so
// one line cannot exhaust memory.
const ACP_MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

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
  // Read the rollout gate once synchronously from the hydrated cache before
  // building the protocol router; never wait on a remote fetch before
  // serving `initialize`.
  const acpV2Enabled = getFlag(FactoryFeatureFlags.AcpV2);
  logInfo('[Daemon] Starting ACP daemon runner', {
    featureFlag: FactoryFeatureFlags.AcpV2.statsigName,
    isEnabled: acpV2Enabled,
  });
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
    nodeToWebReadable(process.stdin),
    { maxMessageBytes: ACP_MAX_MESSAGE_BYTES }
  );

  let v1Agent: AcpAgent | undefined;
  const v1App = createAcpApp()
    .onConnect(({ client }) => {
      v1Agent = new AcpAgent(createV1AcpWire(client));
    })
    .onRequest('initialize', ({ params }) => v1Agent!.initialize(params))
    .onRequest('authenticate', async (context) => {
      await v1Agent!.authenticate(context.params, context);
      return {};
    })
    .onRequest('session/new', (context) =>
      v1Agent!.newSession(context.params, context)
    )
    .onRequest('session/load', (context) =>
      v1Agent!.loadSession(context.params, context)
    )
    .onRequest('session/resume', (context) =>
      v1Agent!.resumeSession(context.params, context)
    )
    .onRequest('session/fork', (context) =>
      v1Agent!.unstable_forkSession(context.params, context)
    )
    .onRequest('session/list', ({ params }) => v1Agent!.listSessions(params))
    .onRequest('session/close', ({ params }) => v1Agent!.closeSession(params))
    .onRequest('logout', ({ params }) => v1Agent!.logout(params))
    .onRequest('auth/status', AuthStatusRequestSchema, () =>
      v1Agent!.authStatus()
    )
    .onRequest(
      '_factory/models/list',
      ListModelsOptionsSchema.default({}),
      (context) => v1Agent!.listModels(context.params, context)
    )
    .onRequest('session/prompt', (context) =>
      v1Agent!.prompt(context.params, context)
    )
    .onNotification('session/cancel', ({ params }) => v1Agent!.cancel(params))
    .onRequest('session/set_mode', ({ params }) =>
      v1Agent!.setSessionMode(params)
    )
    .onRequest('session/set_config_option', ({ params }) =>
      v1Agent!.setSessionConfigOption(params)
    )
    // Older editors still send this method instead of the model config option.
    .onRequest(
      'session/set_model',
      SetSessionModelRequestSchema,
      ({ params }) => v1Agent!.setSessionModel(params)
    );

  const v2 = acpV2Enabled ? createAcpV2App() : undefined;
  const connection = v2
    ? agentProtocolRouter().withV1(v1App).withV2(v2.app).connect(stream)
    : v1App.connect(stream);

  let shuttingDown = false;
  const shutdown = async (trigger: ShutdownTrigger) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logInfo('[Daemon] Shutting down ACP daemon runner');
    const coordinator = getShutdownCoordinator();
    coordinator.markExitTriggered(trigger);

    // Stops the in-process daemon and the session workers it started. A
    // signal also reaches the exec command wrapper, which requests the
    // coordinated exit at once; held, that exit waits for the disposal, whose
    // worker closes are bounded by the daemon's own close grace.
    const disposal = Promise.all([v1Agent?.dispose(), v2?.dispose()])
      .then(() => undefined)
      .catch((error: unknown) => {
        logWarn('[Daemon] ACP error disposing agent', { cause: error });
      });
    coordinator.deferExit(disposal);
    await disposal;
    coordinator.endExitPhase(ShutdownPhase.ExitCleanup);

    await exitWithCode(0);
  };

  process.on('SIGINT', () => {
    shutdown(ShutdownTrigger.Signal).catch(() => {});
  });
  process.on('SIGTERM', () => {
    shutdown(ShutdownTrigger.Signal).catch(() => {});
  });

  process.stdin.resume();

  try {
    await connection.closed;
  } catch (error) {
    logWarn('[Daemon] ACP connection closed with error', {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    // The client that owns this process closed its end of the stream.
    await shutdown(ShutdownTrigger.OwnerLoss);
  }
}
