import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs/promises';
import path from 'path';

import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import treeKill from 'tree-kill';

import { MetaError } from '@factory/logging/errors';
import { isBunVirtualFilesystemPath } from '@factory/runtime/cli';
import { SettingsManager } from '@factory/runtime/settings';
import {
  extractExecutableInvocationArgvs,
  wordHasUnprovenSpelling,
} from '@factory/utils/shell';

import {
  DIAGNOSTIC_COMMAND_MAX_OUTPUT_BYTES,
  WORKER_CLEANUP_TIMEOUT_MS,
} from '@/entrypoints/doctor/constants';
import { WorkerCleanup } from '@/entrypoints/doctor/enums';
import {
  AutoUpdateStatusError,
  DiagnosticCommandError,
  SettingsInitializationError,
} from '@/entrypoints/doctor/errors';
import { errorCode } from '@/entrypoints/doctor/probe';
import {
  InstallationProbe,
  CustomModelProbe,
  UpdatePolicyProbe,
} from '@/entrypoints/doctor/services';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { getSettingsService } from '@/services/SettingsService';
import { getAutoUpdateStatus } from '@/services/update/status';
import { getCriticalErrorBreadcrumbPath } from '@/utils/criticalErrorBreadcrumb';
import { WindowsFamilySweepOutcome } from '@/utils/enums';
import type { WindowsProcessIdentity } from '@/utils/types';
import { sweepWindowsProcessFamily } from '@/utils/windowsShell';

/**
 * SIGKILLs a doctor-started process and everything it started. POSIX group
 * signals require fresh ownership proof; Windows sweeps the process family.
 */
export async function killProcessFamily(
  child: ChildProcess,
  identity: WindowsProcessIdentity & { startedAtMs: number }
): Promise<WorkerCleanup> {
  const terminal =
    process.platform !== 'win32'
      ? await import('@/services/TerminalService/LocalTerminalService')
      : undefined;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onPosixExit: (() => void) | undefined;
    let hasFinished = false;
    const finish = (cleanup: WorkerCleanup): void => {
      if (hasFinished) return;
      hasFinished = true;
      clearTimeout(timer);
      if (onPosixExit) child.removeListener('exit', onPosixExit);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(cleanup);
    };
    const pid = child.pid;
    if (pid === undefined) {
      child.kill('SIGKILL');
      finish(WorkerCleanup.Confirmed);
      return;
    }
    if (process.platform !== 'win32') {
      const reapGroup = () => {
        // Inspect only after the original child exits. A live leader with
        // this PID is then recycled ownership, not our diagnostic worker.
        const ownership =
          terminal?.LocalTerminalService.inspectOwnedProcessGroup(
            pid,
            identity.startedAtMs,
            WORKER_CLEANUP_TIMEOUT_MS
          );
        if (ownership?.status !== 'owned') {
          finish(WorkerCleanup.Unconfirmed);
          return;
        }
        try {
          if (ownership.members.length > 0) process.kill(-pid, 'SIGKILL');
          finish(WorkerCleanup.Confirmed);
        } catch (error) {
          finish(
            errorCode(error) === 'ESRCH'
              ? WorkerCleanup.Confirmed
              : WorkerCleanup.Unconfirmed
          );
        }
      };
      if (identity.rootExited) {
        reapGroup();
        return;
      }
      onPosixExit = reapGroup;
      child.once('exit', onPosixExit);
      timer = setTimeout(
        () => finish(WorkerCleanup.TimedOut),
        WORKER_CLEANUP_TIMEOUT_MS
      );
      try {
        if (!child.kill('SIGKILL')) finish(WorkerCleanup.Unconfirmed);
      } catch {
        finish(WorkerCleanup.Unconfirmed);
      }
      return;
    }
    const sweep = (): void => {
      void sweepWindowsProcessFamily(pid, identity).then((outcome) => {
        finish(
          outcome === WindowsFamilySweepOutcome.Verified
            ? WorkerCleanup.Confirmed
            : WorkerCleanup.Unconfirmed
        );
      });
    };
    if (identity.rootExited) {
      sweep();
      return;
    }
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(WorkerCleanup.TimedOut);
    }, WORKER_CLEANUP_TIMEOUT_MS);
    treeKill(pid, 'SIGKILL', (error) => {
      if (error) {
        child.kill('SIGKILL');
        finish(WorkerCleanup.Unconfirmed);
        return;
      }
      sweep();
    });
  });
}

/**
 * Bounded output, no shell interpolation, and no profile or BASH_ENV execution.
 * A run that times out or is interrupted is stopped with everything it started,
 * so a wrapper's children cannot outlive doctor.
 */
export function runDiagnosticCommand(
  file: string,
  args: string[],
  { timeoutMs = 10_000 }: { timeoutMs?: number } = {}
): Effect.Effect<string, unknown> {
  return Effect.callback<string, unknown>((resume) => {
    const identity: WindowsProcessIdentity & { startedAtMs: number } = {
      startedAtMs: Date.now(),
      rootExited: false,
    };
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so cleanup can reach what a wrapper started.
        detached: process.platform !== 'win32',
        windowsHide: true,
        env: { ...process.env, BASH_ENV: '', ENV: '' },
      });
    } catch (cause) {
      resume(Effect.fail(cause));
      return;
    }

    let hasSettled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopping: Promise<WorkerCleanup> | undefined;
    const stop = (): Promise<WorkerCleanup> => {
      stopping ??= killProcessFamily(child, identity);
      return stopping;
    };
    const settle = (
      outcome: Effect.Effect<string, unknown>,
      { kill }: { kill: boolean }
    ): void => {
      if (hasSettled) return;
      hasSettled = true;
      clearTimeout(timer);
      if (!kill) {
        resume(outcome);
        return;
      }
      void stop().then(() => resume(outcome));
    };

    timer = setTimeout(() => {
      settle(Effect.fail(new DiagnosticCommandError({ killed: true })), {
        kill: true,
      });
    }, timeoutMs);

    const failOnOverflow = (): void => {
      settle(
        Effect.fail(
          new DiagnosticCommandError({
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            killed: false,
          })
        ),
        { kill: true }
      );
    };
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > DIAGNOSTIC_COMMAND_MAX_OUTPUT_BYTES) {
        failOnOverflow();
        return;
      }
      chunks.push(chunk);
    });
    // stderr is never kept, but it has the same limit as stdout.
    let stderrBytes = 0;
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > DIAGNOSTIC_COMMAND_MAX_OUTPUT_BYTES) failOnOverflow();
    });
    child.once('exit', () => {
      identity.rootExited = true;
      identity.rootExitedAtMs = Date.now();
    });
    child.once('error', (cause) => {
      settle(Effect.fail(cause), { kill: child.pid !== undefined });
    });
    child.once('close', (code, signal) => {
      settle(
        code === 0
          ? Effect.succeed(Buffer.concat(chunks).toString('utf8').trim())
          : Effect.fail(
              new DiagnosticCommandError({
                code: code ?? undefined,
                signal: signal ?? undefined,
                killed: false,
              })
            ),
        { kill: false }
      );
    });

    return Effect.promise(() => {
      hasSettled = true;
      clearTimeout(timer);
      return stop();
    }).pipe(Effect.asVoid);
  });
}

/** A static check of a simple command. It never evaluates the hook text. */
export function checkHookExecutable(
  command: string
): Effect.Effect<boolean | undefined, unknown> {
  // POSIX parsing cannot prove cmd.exe spelling. Compound commands, expansion,
  // and directory/PATH changes also require execution, so leave those unknown.
  if (process.platform === 'win32' || wordHasUnprovenSpelling(command)) {
    return Effect.succeed(undefined);
  }
  const invocations = extractExecutableInvocationArgvs(command, {
    preserveExecutablePath: true,
  });
  const executable = invocations.length === 1 ? invocations[0]?.[0] : undefined;
  if (!executable || executable.includes('=') || executable.startsWith('-'))
    return Effect.succeed(undefined);
  return runDiagnosticCommand('sh', [
    '-c',
    'resolved=$(command -v "$1" 2>/dev/null) && { case "$resolved" in */*) [ -f "$resolved" ] && [ -x "$resolved" ];; *) [ -n "$resolved" ];; esac; } && printf found || printf missing',
    'doctor',
    executable,
  ]).pipe(Effect.map((output) => output === 'found'));
}

export const InstallationProbeLive = Layer.succeed(
  InstallationProbe,
  InstallationProbe.of({
    installation: Effect.sync(() => {
      const executablePath = process.execPath;
      const entrypoint = process.argv[1];
      const entrypointPath =
        entrypoint && !isBunVirtualFilesystemPath(entrypoint)
          ? path.resolve(entrypoint)
          : undefined;
      return {
        executablePath,
        ...(entrypointPath && entrypointPath !== executablePath
          ? { entrypointPath }
          : {}),
      };
    }),
    latestVersion: (current) =>
      Effect.tryPromise({
        try: async (signal) => {
          const [{ Updater }, { getCliRemoteConfig }, { getEnv }] =
            await Promise.all([
              import('@factory/updater'),
              import('@/services/update/getUpdateService'),
              import('@/environment'),
            ]);
          // A separate updater has no terminal callbacks and never installs anything.
          const updater = new Updater({
            currentVersion: current,
            binaryName: process.platform === 'win32' ? 'droid.exe' : 'droid',
            remoteConfig: getCliRemoteConfig(),
            deploymentEnv: getEnv().deploymentEnv,
          });
          return (
            (await updater.checkForUpdates({ signal }))?.version.version ??
            current
          );
        },
        catch: (cause) => cause,
      }),
    breadcrumb: Effect.tryPromise({
      try: async (signal) => {
        try {
          const file = await fs.open(getCriticalErrorBreadcrumbPath(), 'r');
          try {
            if ((await file.stat()).size > 16_384)
              throw new MetaError('Crash breadcrumb exceeds size limit');
            signal.throwIfAborted();
            return await file.readFile({ encoding: 'utf8' });
          } finally {
            await file.close();
          }
        } catch (cause) {
          if (errorCode(cause) === 'ENOENT') return undefined;
          throw cause;
        }
      },
      catch: (cause) => cause,
    }),
    writable: (directory) =>
      Effect.acquireUseRelease(
        Effect.tryPromise({
          try: () => fs.mkdtemp(path.join(directory, '.doctor-')),
          catch: (cause) => cause,
        }),
        (temporary) =>
          Effect.acquireUseRelease(
            Effect.tryPromise({
              try: () => fs.open(path.join(temporary, 'probe'), 'wx', 0o600),
              catch: (cause) => cause,
            }),
            (file) =>
              Effect.tryPromise({
                try: () => file.writeFile('doctor'),
                catch: (cause) => cause,
              }),
            // close waits for pending file operations before directory cleanup.
            (file) =>
              Effect.tryPromise({
                try: () => file.close(),
                catch: (cause) => cause,
              })
          ),
        (temporary) =>
          Effect.tryPromise({
            try: async () => {
              await fs.rm(path.join(temporary, 'probe'), { force: true });
              await fs.rmdir(temporary);
            },
            catch: (cause) => cause,
          })
      ),
    freeBytes: (directory) =>
      Effect.tryPromise({
        try: async () => {
          const stats = await fs.statfs(directory);
          return stats.bavail * stats.bsize;
        },
        catch: (cause) => cause,
      }),
    ripgrepPath: Effect.tryPromise({
      try: async () =>
        (await import('@/utils/grep-utils')).requireRipgrepPath(),
      catch: (cause) => cause,
    }),
    shell: Effect.tryPromise({
      try: async () => {
        if (process.platform === 'win32') {
          const { resolveWindowsPowerShellExecutable } =
            await import('@/utils/windowsShell');
          return {
            file: await resolveWindowsPowerShellExecutable(),
            args: [
              '-NoLogo',
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              'exit 0',
            ],
          };
        }
        const { LocalTerminalService } =
          await import('@/services/TerminalService/LocalTerminalService');
        return {
          file: LocalTerminalService.resolveUnixBashShell(),
          args: ['--noprofile', '--norc', '-c', 'exit 0'],
        };
      },
      catch: (cause) => cause,
    }),
    command: runDiagnosticCommand,
    hooks: Effect.tryPromise({
      try: async () => {
        const { HooksManagerService } =
          await import('@/services/HooksManagerService');
        const scope = await new HooksManagerService().loadScope('effective');
        return {
          disabled: scope.preferences?.hooksDisabled === true,
          records: scope.records,
        };
      },
      catch: (cause) => cause,
    }),
    hookExecutable: checkHookExecutable,
  })
);

export const UpdatePolicyProbeLive = Layer.succeed(
  UpdatePolicyProbe,
  UpdatePolicyProbe.of({
    initializeSettings: Effect.tryPromise({
      try: () =>
        getSettingsService().initialize({ startPreferenceSync: false }),
      catch: (cause) => new SettingsInitializationError({ cause }),
    }),
    status: Effect.tryPromise({
      try: (signal) => getAutoUpdateStatus({ signal }),
      catch: (cause) => new AutoUpdateStatusError({ cause }),
    }),
  })
);

export const CustomModelProbeLive = Layer.succeed(
  CustomModelProbe,
  CustomModelProbe.of({
    models: Effect.tryPromise({
      try: async () => {
        const manager = SettingsManager.getInstance();
        await manager.waitForOrgSettingsHydration();
        if (!manager.isOrgPolicyAuthoritative())
          return {
            skipReason: 'Organization policy is not authoritative.',
            models: [],
          };
        const settings = getSettingsService();
        await settings.initialize();
        if (getFolderTrustService().needsTrustDecision())
          return {
            skipReason:
              'Trust this folder in a droid session before custom model probes can run credential helpers.',
            models: [],
          };
        return {
          models: settings.getCustomModels().map((model) => ({
            id: model.id,
            provider: model.provider,
            allowed: settings.validateModelAccess(model.id).allowed,
          })),
        };
      },
      catch: (cause) => cause,
    }),
    request: (id) =>
      Effect.tryPromise({
        try: async (signal) => {
          const [
            { createOneShotSendMessageClient },
            { sendCompletion },
            { RetryStrategy },
          ] = await Promise.all([
            import('@/services/oneShotSendMessageClient'),
            import('@factory/droid-core/llms/client/sendMessage'),
            import('@factory/droid-core/llms/client/enums'),
          ]);
          signal.throwIfAborted();
          const client = createOneShotSendMessageClient({
            retryStrategy: RetryStrategy.NoRetry,
          });
          try {
            const reply = await sendCompletion(client, {
              modelId: id,
              systemPrompt: 'This is a connectivity check. Reply with OK only.',
              userContent: 'Reply OK.',
              maxTokensOverride: 64,
              sessionId: 'doctor-custom-model',
              abortSignal: signal,
            });
            if (!reply.content.trim())
              throw new MetaError('Custom model returned no text');
          } finally {
            client.dispose();
          }
        },
        catch: (cause) => cause,
      }),
  })
);
