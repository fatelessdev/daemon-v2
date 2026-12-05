import { Command, Option } from 'commander';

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
import type { DaemonOptions } from '@/entrypoints/daemon/types';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { withBootstrapTimeout } from '@/utils/bootstrapTimeout';
import {
  inheritedSettingsPath,
  makeSettingsOption,
  markLaunchPath,
  parsePositiveInt,
  parseProtocolVersion,
} from '@/utils/commanderParsers';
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
      // Desktop passes this to the daemons it starts between a person's quit
      // and the next daemon that reports ready. It is not a person's to pass.
      new Option('--after-quit').hideHelp()
    )
    .addOption(
      // The starter's oldest usable protocol; an option, so nothing inherits it.
      new Option('--minimum-protocol <version>')
        .argParser(parseProtocolVersion)
        .hideHelp()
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
      new Option(
        '--max-sessions <n>',
        'Most live sessions this daemon hosts (positive integer). Replaces the organization ceiling; the maxDaemonSessions user setting can lower it'
      ).argParser(parsePositiveInt)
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
    .addOption(makeSettingsOption())
    .hook('preAction', (command) => {
      // A start that may refuse to serve is ended by its starter's IPC
      // channel alone, so it takes no other transport or parent monitor.
      const { minimumProtocol, listen, livenessFd, parentPid } =
        command.opts<DaemonOptions>();
      if (
        minimumProtocol !== undefined &&
        (listen !== DaemonListenMode.Ipc ||
          livenessFd !== undefined ||
          parentPid !== undefined)
      ) {
        command.error(
          "error: option '--minimum-protocol <version>' requires '--listen ipc' and cannot be used with option '--liveness-fd <fd>' or option '--parent-pid <pid>'",
          { exitCode: 1 }
        );
      }
    })
    .action(async (options, command: Command) => {
      // The root --settings applies when daemon was given none.
      options.settings = inheritedSettingsPath(command);
      if (options.settings !== undefined) {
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
