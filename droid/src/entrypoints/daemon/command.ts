import { Command, InvalidArgumentError, Option } from 'commander';
import { z } from 'zod';

import { StartupPhase } from '@factory/logging/tracing/startup';

import {
  configureDaemonBootstrapProgress,
  daemonBootstrapProgress,
} from '@/entrypoints/daemon/bootstrapProgress';
import {
  DAEMON_BOOTSTRAP_TIMEOUT_MS,
  DAEMON_LISTEN_MODE_VALUES,
} from '@/entrypoints/daemon/constants';
import { DaemonListenMode } from '@/entrypoints/daemon/enums';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { withBootstrapTimeout } from '@/utils/bootstrapTimeout';
import { markLaunchPath, readTrimmedHomePath } from '@/utils/commanderParsers';
import { runBlockingStartupPhase } from '@/utils/startupTrace';

export function makeCommand(): Command {
  return new Command('daemon')
    .description('Run the Factory daemon server')
    .addOption(
      new Option('-p, --port <number>', 'TCP port to listen on').argParser(
        parseInt
      )
    )
    .addOption(
      new Option('--host <address>', 'Host address to bind to').default(
        '127.0.0.1'
      )
    )
    .addOption(
      markLaunchPath(
        new Option('--unix <path>', 'Unix socket path (alternative to TCP)')
      )
    )
    .addOption(new Option('-d, --debug', 'Enable debug logging').default(false))
    .addOption(
      new Option('--listen <transport>', 'Daemon transport to listen on')
        .choices(DAEMON_LISTEN_MODE_VALUES)
        .default(DaemonListenMode.WebSocket)
    )
    .addOption(
      // Existing systemd units include this flag. Keep it as a hidden no-op
      // because child IPC is now always active.
      new Option('--enable-child-ipc').hideHelp()
    )
    .addOption(
      new Option(
        '--droid-path <path>',
        'Path to droid executable for spawning sessions'
      )
    )
    .addOption(
      new Option(
        '--liveness-fd <fd>',
        'Monitor parent process liveness via inherited pipe'
      ).argParser((v: string) => Number.parseInt(v, 10))
    )
    .addOption(
      new Option('--parent-pid <pid>', 'Monitor parent process').argParser(
        (v: string) => Number.parseInt(v, 10)
      )
    )
    .addOption(
      new Option('--remote-control', 'Enable Remote Control').implies({
        remoteAccess: true,
      })
    )
    .addOption(
      // Existing services and older callers use this spelling. Keep the alias
      // silent so supervisor restarts do not repeat a warning.
      new Option('--remote-access', 'Alias for --remote-control').default(false)
    )
    .addOption(
      new Option(
        '--software-factory-workstream <id>',
        'Restrict the Software Factory worker pool to one owned workstream UUID'
      ).argParser((value: string) => {
        const result = z.string().uuid().safeParse(value);
        if (!result.success) {
          throw new InvalidArgumentError('Expected a workstream UUID');
        }
        return result.data.toLowerCase();
      })
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--settings <path>',
          'Path to runtime settings file merged for this process only'
        ),
        readTrimmedHomePath
      )
    )
    .action(async (options, command: Command) => {
      // Forward root --settings if not specified on daemon directly
      if (!options.settings) {
        const rootSettings = command.parent?.opts()?.settings;
        if (rootSettings) options.settings = rootSettings;
      }
      if (typeof options.settings === 'string' && options.settings.trim()) {
        getOwnedProcessHost().setEnv(
          'FACTORY_RUNTIME_SETTINGS_PATH',
          options.settings
        );
      }
      configureDaemonBootstrapProgress(options);
      // The bootstrap request goes out before the run module evaluates, so
      // its round trip overlaps that import instead of following it. Its
      // waits run ahead of the run module's own daemon timeouts, so they are
      // bounded here with the same budget and continue on expiry:
      // certificate extraction shells out and the credential refresh is a
      // bare fetch, and neither may strand daemon readiness.
      // A bootstrap that throws still reaches run(), whose auto-update is how
      // a daemon on a bad release recovers; run() fails startup on it after
      // updating. The import is not guarded: the run module imports the same
      // module statically, so one that cannot load leaves no run() to reach.
      const { beginStartupBootstrap, failedStartupBootstrap } =
        await runBlockingStartupPhase(
          StartupPhase.BootstrapImport,
          () => import('@/entrypoints/bootstrap/startupBootstrap')
        );
      const bootstrap = await beginStartupBootstrap({
        wrapStep: (stepName, step) =>
          withBootstrapTimeout(step, {
            stepName,
            timeoutMs: DAEMON_BOOTSTRAP_TIMEOUT_MS,
            fallback: undefined,
            onProgress: daemonBootstrapProgress,
          }),
      }).catch(failedStartupBootstrap);
      const { run } = await runBlockingStartupPhase(
        StartupPhase.RunModuleImport,
        () => import('./run.js')
      );
      await run(options, bootstrap);
    });
}
