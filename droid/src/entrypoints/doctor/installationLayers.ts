import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs/promises';
import path from 'path';

import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Predicate from 'effect/Predicate';
import treeKill from 'tree-kill';

import { MetaError } from '@factory/logging/errors';
import { shouldUseSecurityCliKeyring } from '@factory/runtime/auth';
import { isBunVirtualFilesystemPath } from '@factory/runtime/cli';
import { resolveWorktreesRoot } from '@factory/runtime/git';
import { sampleDisk } from '@factory/runtime/host';
import { SettingsManager } from '@factory/runtime/settings';
import {
  discoverGitRootAsync,
  resolveExecutable,
} from '@factory/runtime/shell';
import { resolveCustomModelBuiltInId } from '@factory/utils/llm';
import {
  extractExecutableInvocationArgvs,
  wordHasUnprovenSpelling,
} from '@factory/utils/shell';

import {
  DIAGNOSTIC_COMMAND_MAX_OUTPUT_BYTES,
  WORKER_CLEANUP_TIMEOUT_MS,
} from '@/entrypoints/doctor/constants';
import { BundledBinary, WorkerCleanup } from '@/entrypoints/doctor/enums';
import {
  AutoUpdateStatusError,
  BundledBinaryInspectError,
  DiagnosticCommandError,
  DirectoryNotWritable,
  ExecutableLookupError,
  FileReadError,
  GitCommandError,
  NativeLibraryLoadError,
  SettingsInitializationError,
} from '@/entrypoints/doctor/errors';
import { errorCode } from '@/entrypoints/doctor/probe';
import {
  BundledBinaryProbe,
  InstallationProbe,
  CustomModelProbe,
  GitProbe,
  UpdatePolicyProbe,
} from '@/entrypoints/doctor/services';
import type {
  CommandOutputFold,
  DiagnosticCommandOptions,
} from '@/entrypoints/doctor/types';
import { HookAvailability } from '@/services/enums';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { getSettingsService } from '@/services/SettingsService';
import { getAutoUpdateStatus } from '@/services/update/status';
import { getCriticalErrorBreadcrumbPath } from '@/utils/criticalErrorBreadcrumb';
import { WindowsFamilySweepOutcome } from '@/utils/enums';
import { sendSignal } from '@/utils/process-utils';
import { runs } from '@/utils/processTree';
import type {
  BundledBinaryInspection,
  WindowsProcessIdentity,
} from '@/utils/types';
import { sweepWindowsProcessFamily } from '@/utils/windowsShell';

/**
 * SIGKILLs a doctor-started process and everything it started. POSIX group
 * signals require fresh ownership proof; Windows sweeps the process family.
 */
export function killProcessFamily(
  child: ChildProcess,
  identity: WindowsProcessIdentity & { startedAtMs: number }
): Promise<WorkerCleanup> {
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
      // Called only once the child's exit has been shown.
      const reapGroup = (): void => {
        const left = runs({
          kind: 'group',
          leader: { pid, exitShown: () => true },
        });
        finish(
          left === false || (left === true && !sendSignal(-pid, 'SIGKILL'))
            ? WorkerCleanup.Confirmed
            : WorkerCleanup.Unconfirmed
        );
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
      // The kill bounds the root's end but is no observed exit; an earlier
      // 'exit' keeps its earlier time.
      identity.rootExitedAtMs ??= Date.now();
      sweep();
    });
  });
}

/**
 * Receives a command's stdout as it arrives. `write` returns false when the
 * output is more than the sink can hold.
 */
interface StdoutSink<TResult> {
  readonly write: (chunk: Buffer) => boolean;
  readonly finish: () => TResult;
}

function textSink(): StdoutSink<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  return {
    write: (chunk) => {
      bytes += chunk.length;
      if (bytes > DIAGNOSTIC_COMMAND_MAX_OUTPUT_BYTES) return false;
      chunks.push(chunk);
      return true;
    },
    finish: () => Buffer.concat(chunks).toString('utf8').trim(),
  };
}

/**
 * Folds stdout one record at a time. Only the unfinished record is held, so
 * the byte limit applies to one record, not to the whole output. The
 * separator is one ASCII byte, which never occurs inside a UTF-8 character,
 * so records split on raw bytes and decode whole.
 */
function foldSink<TState>({
  separator,
  initial,
  step,
}: CommandOutputFold<TState>): StdoutSink<TState> {
  const separatorByte = separator.charCodeAt(0);
  let state = initial;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const takeRecord = (tail: Buffer): string => {
    pending.push(tail);
    const record = Buffer.concat(pending).toString('utf8');
    pending = [];
    pendingBytes = 0;
    return record;
  };
  return {
    write: (chunk) => {
      let start = 0;
      for (
        let end = chunk.indexOf(separatorByte);
        end !== -1;
        end = chunk.indexOf(separatorByte, start)
      ) {
        if (pendingBytes + end - start > DIAGNOSTIC_COMMAND_MAX_OUTPUT_BYTES)
          return false;
        state = step(state, takeRecord(chunk.subarray(start, end)));
        start = end + 1;
      }
      if (start < chunk.length) {
        pending.push(chunk.subarray(start));
        pendingBytes += chunk.length - start;
      }
      return pendingBytes <= DIAGNOSTIC_COMMAND_MAX_OUTPUT_BYTES;
    },
    finish: () =>
      pendingBytes === 0 ? state : step(state, takeRecord(Buffer.alloc(0))),
  };
}

function runBoundedCommand<TResult>(
  file: string,
  args: string[],
  { timeoutMs = 10_000, cwd, env }: DiagnosticCommandOptions,
  makeStdout: () => StdoutSink<TResult>
): Effect.Effect<TResult, unknown> {
  return Effect.callback<TResult, unknown>((resume) => {
    const stdout = makeStdout();
    const identity: WindowsProcessIdentity & { startedAtMs: number } = {
      startedAtMs: Date.now(),
      rootExited: false,
    };
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so cleanup can reach what a wrapper started.
        detached: process.platform !== 'win32',
        windowsHide: true,
        env: { ...process.env, ...env, BASH_ENV: '', ENV: '' },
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
      outcome: Effect.Effect<TResult, unknown>,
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
    child.stdout?.on('data', (chunk: Buffer) => {
      if (!hasSettled && !stdout.write(chunk)) failOnOverflow();
    });
    // stderr is never kept, but it has the same limit as stdout.
    let stderrBytes = 0;
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > DIAGNOSTIC_COMMAND_MAX_OUTPUT_BYTES) failOnOverflow();
    });
    child.once('exit', () => {
      identity.rootExited = true;
      identity.rootExitedAtMs ??= Date.now();
    });
    child.once('error', (cause) => {
      settle(Effect.fail(cause), { kill: child.pid !== undefined });
    });
    child.once('close', (code, signal) => {
      settle(
        code === 0
          ? Effect.sync(stdout.finish)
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

/**
 * Bounded output, no shell interpolation, and no profile or BASH_ENV execution.
 * A run that times out or is interrupted is stopped with everything it started,
 * so a wrapper's children cannot outlive doctor.
 */
export function runDiagnosticCommand(
  file: string,
  args: string[],
  options: DiagnosticCommandOptions = {}
): Effect.Effect<string, unknown> {
  return runBoundedCommand(file, args, options, textSink);
}

/**
 * {@link runDiagnosticCommand} for output too long to keep, such as one line
 * per file: stdout is folded record by record instead of collected.
 */
export function foldDiagnosticCommandOutput<TState>(
  file: string,
  args: string[],
  fold: CommandOutputFold<TState>,
  options: DiagnosticCommandOptions = {}
): Effect.Effect<TState, unknown> {
  return runBoundedCommand(file, args, options, () => foldSink(fold));
}

/** The executable a hook starts, if it can be named without running anything. */
function staticHookExecutable(
  command: string,
  args: readonly string[] | undefined
): string | undefined {
  // Exec form spawns `command` itself; only a path placeholder needs a value
  // known at run time.
  if (args) return command.includes('${') ? undefined : command;
  // Compound commands, expansion, and directory/PATH changes require
  // execution, so leave those unknown.
  if (wordHasUnprovenSpelling(command)) return undefined;
  const invocations = extractExecutableInvocationArgvs(command, {
    preserveExecutablePath: true,
  });
  const executable = invocations.length === 1 ? invocations[0]?.[0] : undefined;
  if (!executable || executable.includes('=') || executable.startsWith('-'))
    return undefined;
  return executable;
}

/**
 * A static check of a simple shell command, or of an exec-form command (one
 * with `args`). It never evaluates the hook text. Exec form must name a file
 * the spawner can find; `command -v` would also accept builtins and
 * functions, which only a shell can run.
 */
export function checkHookExecutable(
  command: string,
  args?: readonly string[]
): Effect.Effect<boolean | undefined, unknown> {
  // POSIX parsing cannot prove cmd.exe spelling.
  const executable =
    process.platform === 'win32'
      ? undefined
      : staticHookExecutable(command, args);
  if (!executable) return Effect.succeed(undefined);
  if (args) {
    return Effect.sync(
      () =>
        resolveExecutable(executable, {
          cwd: process.cwd(),
          env: process.env,
        }) !== undefined
    );
  }
  return runDiagnosticCommand('sh', [
    '-c',
    'resolved=$(command -v "$1" 2>/dev/null) && { case "$resolved" in */*) [ -f "$resolved" ] && [ -x "$resolved" ];; *) [ -n "$resolved" ];; esac; } && printf found || printf missing',
    'doctor',
    executable,
  ]).pipe(Effect.map((output) => output === 'found'));
}

/** Errors that mean the shell would skip the file too. */
const ABSENT_EXECUTABLE_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'ENOTDIR',
  'ELOOP',
  'EACCES',
]);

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
        try: async () => (await sampleDisk(directory)).availBytes,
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
          disabled:
            scope.preferences?.availability === HookAvailability.Disabled,
          records: scope.records,
        };
      },
      catch: (cause) => cause,
    }),
    hookExecutable: checkHookExecutable,
    executableRealPath: (file) =>
      Effect.tryPromise({
        try: async () => {
          try {
            const realPath = await fs.realpath(file);
            if (!(await fs.stat(realPath)).isFile()) return undefined;
            if (process.platform !== 'win32')
              await fs.access(realPath, fs.constants.X_OK);
            return realPath;
          } catch (cause) {
            if (ABSENT_EXECUTABLE_CODES.has(errorCode(cause) ?? ''))
              return undefined;
            throw cause;
          }
        },
        catch: (cause) =>
          new ExecutableLookupError({
            path: file,
            code: errorCode(cause),
            cause,
          }),
      }),
    folderNeedsTrust: Effect.tryPromise({
      try: async () => {
        await getSettingsService().initialize({ startPreferenceSync: false });
        return getFolderTrustService().needsTrustDecision();
      },
      catch: (cause) => cause,
    }),
  })
);

/** Each owner module's read-only inspector, loaded only when doctor needs it. */
async function inspectBundledBinary(
  binary: BundledBinary
): Promise<BundledBinaryInspection> {
  switch (binary) {
    case BundledBinary.Ripgrep:
      return (await import('@/utils/ripgrepEmbedded')).inspectRipgrepBinary();
    case BundledBinary.AgentBrowser:
      return (
        await import('@/utils/agentBrowserEmbedded')
      ).inspectAgentBrowserBinary();
    case BundledBinary.ScriptRuntime:
      return (
        await import('@/repl/worker/nativeBinary')
      ).inspectScriptRuntimeBinary();
    case BundledBinary.Keytar:
      return (await import('@/utils/keytarEmbedded')).inspectKeytarBinary();
    case BundledBinary.ApplySeccomp:
      return (
        await import('@/utils/applySeccompEmbedded')
      ).inspectApplySeccompBinary();
    case BundledBinary.WxcExec:
      return (await import('@/utils/wxcExecEmbedded')).inspectWxcExecBinary();
    case BundledBinary.Sqlite:
      return (await import('@/utils/sqliteEmbedded')).inspectSqliteLibrary();
    default:
      return binary satisfies never;
  }
}

/** Opens the library with dlopen and asks for its version; runs no SQL. */
async function readSqliteVersion(file: string): Promise<string> {
  // An indirect specifier keeps Vitest from resolving the Bun builtin; only
  // the Bun-built CLI loads it.
  const bunFfiSpecifier = 'bun:ffi';
  // SAFETY: the specifier is the literal 'bun:ffi', so the module is Bun's own
  // FFI module; only the indirection hides that from the type checker.
  const { dlopen, FFIType } = (await import(
    bunFfiSpecifier
  )) as typeof import('bun:ffi');
  const library = dlopen(file, {
    sqlite3_libversion: { args: [], returns: FFIType.cstring },
  });
  try {
    return String(library.symbols.sqlite3_libversion());
  } finally {
    library.close();
  }
}

async function nearestExistingDirectory(directory: string): Promise<string> {
  for (let current = directory; ; current = path.dirname(current)) {
    try {
      await fs.stat(current);
      return current;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT' || path.dirname(current) === current)
        throw error;
    }
  }
}

export const BundledBinaryProbeLive = Layer.succeed(
  BundledBinaryProbe,
  BundledBinaryProbe.of({
    inspect: (binary) =>
      Effect.tryPromise({
        try: () => inspectBundledBinary(binary),
        catch: (cause) => new BundledBinaryInspectError({ cause }),
      }),
    command: runDiagnosticCommand,
    loadKeytar: (file) =>
      Effect.tryPromise({
        try: async () => {
          const keytar = (
            await import('@/utils/keytarEmbedded')
          ).loadKeytarModule(file);
          if (!Predicate.isFunction(keytar.getPassword))
            throw new MetaError('keytar.node has no getPassword export');
        },
        catch: (cause) => new NativeLibraryLoadError({ cause }),
      }),
    sqliteVersion: (file) =>
      Effect.tryPromise({
        try: () => readSqliteVersion(file),
        catch: (cause) => new NativeLibraryLoadError({ cause }),
      }),
    writable: (directory) =>
      Effect.tryPromise({
        try: async () =>
          fs.access(
            await nearestExistingDirectory(directory),
            // Creating a file needs search permission on the folder too.
            fs.constants.W_OK + fs.constants.X_OK
          ),
        catch: (cause) => new DirectoryNotWritable({ cause }),
      }),
    usesSecurityCliKeyring: ({ disableKeyring }) =>
      Effect.sync(() => shouldUseSecurityCliKeyring({ disableKeyring })),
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
            behavesLike: resolveCustomModelBuiltInId(model),
          })),
        };
      },
      catch: (cause) => cause,
    }),
    request: (id) =>
      Effect.tryPromise({
        try: async (signal) => {
          const { probeCustomModel } =
            await import('@/services/daemon/customModelTest');
          return await probeCustomModel({ modelId: id, signal });
        },
        catch: (cause) => cause,
      }),
  })
);

/**
 * What every doctor git command runs with: no prompt for credentials, no
 * pager, no index refresh write, and no fsmonitor hook or daemon start.
 */
const GIT_COMMAND_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
} as const;
const GIT_COMMAND_PREFIX = ['--no-pager', '-c', 'core.fsmonitor=false'];

export const GitProbeLive = Layer.succeed(
  GitProbe,
  GitProbe.of({
    repoRoot: (cwd) =>
      Effect.tryPromise({
        try: () => discoverGitRootAsync(cwd),
        catch: (cause) =>
          new FileReadError({ path: cwd, code: errorCode(cause), cause }),
      }).pipe(
        Effect.flatMap((discovery) =>
          discovery.gitRoot === null && !discovery.authoritative
            ? Effect.fail(
                new FileReadError({
                  path: cwd,
                  code: errorCode(discovery.error),
                  cause: discovery.error,
                })
              )
            : Effect.succeed(discovery.gitRoot ?? undefined)
        )
      ),
    factoryWorktreesRoot: Effect.tryPromise({
      try: () =>
        getSettingsService().initialize({ startPreferenceSync: false }),
      catch: (cause) => new SettingsInitializationError({ cause }),
    }).pipe(
      Effect.map(() =>
        resolveWorktreesRoot(getSettingsService().getWorktreeDirectory())
      ),
      Effect.flatMap((root) =>
        Effect.tryPromise({
          // git lists worktrees by their real paths.
          try: async () => {
            try {
              return await fs.realpath(root);
            } catch (cause) {
              if (errorCode(cause) === 'ENOENT') return root;
              throw cause;
            }
          },
          catch: (cause) =>
            new FileReadError({ path: root, code: errorCode(cause), cause }),
        })
      )
    ),
    run: (git, args, { cwd, timeoutMs }) =>
      runDiagnosticCommand(git, [...GIT_COMMAND_PREFIX, ...args], {
        cwd,
        timeoutMs,
        env: GIT_COMMAND_ENV,
      }).pipe(
        Effect.mapError(
          (cause) => new GitCommandError({ command: args[0] ?? '', cause })
        )
      ),
    fold: (git, args, fold, { cwd, timeoutMs }) =>
      foldDiagnosticCommandOutput(git, [...GIT_COMMAND_PREFIX, ...args], fold, {
        cwd,
        timeoutMs,
        env: GIT_COMMAND_ENV,
      }).pipe(
        Effect.mapError(
          (cause) => new GitCommandError({ command: args[0] ?? '', cause })
        )
      ),
  })
);
