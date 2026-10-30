import { Command } from 'commander';

import { EXIT_COURIER_COMMAND } from '@/services/exitCourier/constants';

export function makeCommand(): Command {
  return new Command(EXIT_COURIER_COMMAND)
    .description(
      'Deliver the network work exited sessions handed off, then exit'
    )
    .hook('preAction', async () => {
      const [{ bootstrapLightweight }, { CliTelemetryClient }] =
        await Promise.all([
          import('@/entrypoints/bootstrap/lightweight'),
          import('@/utils/cliTelemetryClient'),
        ]);
      // Each destination's credentials are read from storage; the auth
      // bootstrap would only add a whoami and a feature-flag fetch per exit.
      await bootstrapLightweight({ skipAuth: true });
      // The courier's own events stay in its log: sent, they would count as
      // CLI usage once per exit. Its report reaches the next session instead.
      CliTelemetryClient.getInstance().divertWebEvents(() => undefined);
    })
    .action(async () => {
      const { run } = await import('./run.js');
      await run();
    });
}
