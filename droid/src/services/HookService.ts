import { spawn } from 'child_process';
import path from 'path';

import {
  ENV_VAR_REFERENCE_REGEX_SOURCE,
  HOOK_DEFAULT_TIMEOUT_SECONDS,
} from '@factory/common/settings';
import {
  SandboxMode,
  SettingsLevel,
} from '@factory/droid-sdk-core/protocol/settings';
import {
  logException,
  logInfo,
  logWarn,
  Metric,
  Metrics,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { ensurePluginDataDir } from '@factory/runtime/plugins/PluginRegistry';
import { resolveExecutable, wrapWorkloadCommand } from '@factory/runtime/shell';
import { assertNever, getErrorCode } from '@factory/utils/errors';
import { formatShellCommand } from '@factory/utils/git';
import { pluginEnvVars, toClassifiedError } from '@factory/utils/settings';

import { isInSideChat } from '@/agent/turnContext';
import { HookEventName } from '@/hooks/enums';
import { HookExecutionResult, HookInput, HookMatchInput } from '@/hooks/types';
import {
  getAgentWorkingDirectory,
  withEnvironmentVariables,
} from '@/runtime/agent/AgentRuntimeScope';
import { DROID_SANDBOXED_ENV } from '@/sandbox/constants';
import {
  prepareShellChildProcessEnv,
  prepareToolChildProcessEnv,
} from '@/sandbox/env';
import { getHackbotSessionHooks } from '@/sandbox/hackbotAirgap';
import {
  stripInheritedProxyEnv,
  withLowercaseProxyMirror,
} from '@/sandbox/proxyEnv';
import type { SandboxLaunch, SandboxLaunchRequest } from '@/sandbox/types';
import { HookSide, ProcessSource } from '@/services/enums';
import { getFolderTrustService } from '@/services/FolderTrustService';
import {
  getHookMatchTarget,
  handlerKey,
  matchHookCommands,
} from '@/services/hook-matching';
import { processTracker } from '@/services/ProcessTracker';
import { getSandboxService } from '@/services/SandboxService';
import {
  getSessionEnvPartNames,
  readSessionEnvExports,
} from '@/services/sessionEnv';
import { getSettingsService } from '@/services/SettingsService';
import { LocalTerminalService } from '@/services/TerminalService/LocalTerminalService';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import { WINDOWS_PYTHON_UTF8_ENV } from '@/utils/constants';
import { isExitShown, readChildStartToken } from '@/utils/processTable';
import { generateUUID } from '@/utils/uuid';

import type { HookConfig, HooksSettings } from '@factory/common/cli';
import type { HookCommand } from '@factory/common/settings';
import type { FactoryTool } from '@factory/droid-core/tools/types';

/** A shell script, or (exec form) an executable spawned with its argv. */
type HookInvocation =
  | { script: string }
  | { file: string; args: readonly string[] };

type PreparedHookCommand = HookInvocation & {
  env: NodeJS.ProcessEnv;
};

// A hook child's 'close' event never fires while any descendant process keeps
// the inherited stdio pipes open, so settlement must not depend on it: after
// 'exit', give the streams a short flush grace and then settle regardless.
const HOOK_EXIT_STDIO_FLUSH_GRACE_MS = 1_000;
// Event payloads (prompt, tool_input, task_result, ...) travel only on stdin:
// as env strings, user content past 128 KiB fails the spawn (E2BIG) on Linux.
const HOOK_INPUT_ENV_FIELDS = [
  'session_id',
  'transcript_path',
  'cwd',
  'permission_mode',
  'hook_event_name',
  'message_id',
  'CLAUDE_ENV_FILE',
] as const;
const DEFAULT_WINDOWS_SYSTEM_ROOT = String.raw`C:\Windows`;

type HookShellInvocation = Pick<
  SandboxLaunchRequest,
  'file' | 'args' | 'windowsVerbatimArguments' | 'isShellScript'
>;

function getHookShellInvocation(command: string): HookShellInvocation {
  if (process.platform === 'win32') {
    const comSpec = process.env.ComSpec;
    const systemRoot = process.env.SystemRoot;
    const commandProcessor =
      comSpec && path.win32.isAbsolute(comSpec)
        ? comSpec
        : path.win32.join(
            systemRoot && path.win32.isAbsolute(systemRoot)
              ? systemRoot
              : DEFAULT_WINDOWS_SYSTEM_ROOT,
            'System32',
            'cmd.exe'
          );

    // /s strips the first and last quotes when the command starts with a quote.
    // Protect a quoted executable with an outer pair; preserve the raw remainder
    // for unquoted executables whose arguments may already contain quotes.
    return {
      file: commandProcessor,
      args: [
        '/d',
        '/s',
        '/c',
        command.trimStart().startsWith('"') ? `"${command}"` : command,
      ],
      windowsVerbatimArguments: true,
    };
  }

  return { file: '/bin/sh', args: ['-c', command], isShellScript: true };
}

const RETIRED_CHECKPOINT_HOOK_MARKER = 'DROID_GIT_AI_CHECKPOINT_HOOK=1';
const RETIRED_CHECKPOINT_HOOK_ARGS = ' git-ai-checkpoint-hook --git-ai-bin ';

const unescapeBackslashes = (text: string) => text.replaceAll(/\\(.)/g, '$1');

// The single-argument quoting of shell-quote 1.8.x, which the removed releases
// used to persist these commands. Later shell-quote releases quote differently
// (for example they escape `~`), so the installed version cannot be used to
// recognize text that older releases wrote.
function quoteLikeRetiredRelease(arg: string): string {
  if (arg === '') {
    return "''";
  }
  if (/["\s\\]/.test(arg) && !arg.includes("'")) {
    return `'${arg}'`;
  }
  if (/["'\s]/.test(arg)) {
    return `"${arg.replaceAll(/(["\\$`!])/g, '\\$1')}"`;
  }
  return arg.replaceAll(
    /([A-Za-z]:)?([#!"$&'()*,:;<=>?@[\\\]^`{|}])/g,
    '$1\\$2'
  );
}

// Removed releases persisted `<marker> <droid> git-ai-checkpoint-hook
// --git-ai-bin <git-ai>` in user hooks, quoting both binaries per platform.
// A command is retired only when each binary re-quotes to its exact persisted
// text and names an installed executable, so unrelated commands still run.
// `unquote` only proposes a candidate for that comparison. shell-quote's parse
// is not the inverse of its quote: it keeps the backslash that quote places
// before a backtick inside double quotes.
const RETIRED_CHECKPOINT_HOOK_QUOTINGS: ReadonlyArray<{
  prefix: string;
  quote: (arg: string) => string;
  unquote: (quoted: string) => string;
}> = [
  {
    prefix: `${RETIRED_CHECKPOINT_HOOK_MARKER} `,
    quote: quoteLikeRetiredRelease,
    unquote: (quoted) =>
      quoted.startsWith("'")
        ? quoted.slice(1, -1)
        : unescapeBackslashes(
            quoted.startsWith('"') ? quoted.slice(1, -1) : quoted
          ),
  },
  {
    prefix: `set ${RETIRED_CHECKPOINT_HOOK_MARKER}&& `,
    quote: (arg) =>
      /^[A-Za-z0-9_./:\\-]+$/.test(arg) ? arg : JSON.stringify(arg),
    unquote: (quoted) =>
      quoted.startsWith('"')
        ? unescapeBackslashes(quoted.slice(1, -1))
        : quoted,
  },
];

export function isRetiredCheckpointHookCommand(command: string): boolean {
  return RETIRED_CHECKPOINT_HOOK_QUOTINGS.some(({ prefix, quote, unquote }) => {
    if (!command.startsWith(prefix)) {
      return false;
    }
    const [quotedDroid, quotedGitAi, extra] = command
      .slice(prefix.length)
      .split(RETIRED_CHECKPOINT_HOOK_ARGS);
    if (!quotedDroid || !quotedGitAi || extra !== undefined) {
      return false;
    }
    const droidBinary = unquote(quotedDroid);
    const gitAiBinary = unquote(quotedGitAi);
    return (
      quote(droidBinary) === quotedDroid &&
      quote(gitAiBinary) === quotedGitAi &&
      /^droid(?:-dev|-local)?(?:\.exe)?$/.test(
        path.win32.basename(droidBinary)
      ) &&
      /^git-ai(?:\.exe)?$/.test(path.win32.basename(gitAiBinary))
    );
  });
}

export class HookService {
  /** The session of each batch whose commands have not all settled, by hook id. */
  private readonly executingBatches = new Map<string, string>();

  /**
   * Whether a hook batch is executing for the session. Nothing reports a
   * batch that outlives the call that started it, such as a SessionStart
   * hook past its startup wait, so a caller about to end the session's
   * process asks here.
   */
  isExecutingFor(sessionId: string): boolean {
    return [...this.executingBatches.values()].includes(sessionId);
  }

  hasMatchingHooks(input: HookMatchInput): boolean {
    return this.getMatchingHookCommands(input).length > 0;
  }

  /**
   * What the session's parts export, for droid's own environment, read in
   * the shell droid gives a command, with the variables Execute gives it
   * (`commandEnv`; {@link readSessionEnvExports}). The parts are a hook's
   * shell code, which droid runs itself only where a hook runs unconfined:
   * with no sandbox, in a folder the user trusts. Anywhere else they export
   * nothing to droid.
   */
  readSessionExports(
    sessionId: string,
    commandEnv: ReadonlyArray<{ name: string; value: string }>,
    signal: AbortSignal
  ): Promise<Map<string, string> | undefined> {
    if (
      getSandboxService().isEnabled() ||
      getFolderTrustService().isTrustGateActive()
    ) {
      return Promise.resolve(new Map());
    }
    return readSessionEnvExports(
      sessionId,
      commandEnv.map(({ name }) => name),
      {
        file: LocalTerminalService.resolveUnixBashShell(),
        env: prepareShellChildProcessEnv(
          { ...process.env },
          sessionId,
          commandEnv
        ),
        cwd: getAgentWorkingDirectory(),
      },
      signal
    );
  }

  getMatchingHookCommands(
    input: HookMatchInput,
    mcpIdentity?: FactoryTool['mcpIdentity']
  ): HookCommand[] {
    // A side chat must leave the workspace alone, so only the hooks that can
    // block one of its tool calls run.
    if (input.hook_event_name !== HookEventName.PreToolUse && isInSideChat()) {
      return [];
    }

    const hookConfigs = getSettingsService().getHooksForType(
      input.hook_event_name as keyof HooksSettings
    );
    return [
      ...matchHookCommands(hookConfigs, input, mcpIdentity).filter(
        (hookCommand) => !isRetiredCheckpointHookCommand(hookCommand.command)
      ),
      // Daemon (Hackbot v7): a session's own hooks, run on the host.
      ...getHackbotSessionHooks(input.hook_event_name),
    ];
  }

  async executeHooks(params: {
    eventName: HookEventName;
    input: HookInput;
    abortSignal?: AbortSignal;
    toolCallId?: string;
    matchedCommands?: HookCommand[];
    /** Gives each command its own CLAUDE_ENV_FILE in its side's directory. */
    sessionEnvStages?: Record<HookSide, string>;
  }): Promise<HookExecutionResult[]> {
    const {
      eventName,
      input,
      abortSignal,
      toolCallId,
      matchedCommands: precomputedMatchedCommands,
      sessionEnvStages,
    } = params;
    try {
      // Folder trust gate (CLI-897): resume/fork flows load sessions (and
      // would fire SessionStart hooks) before the interactive trust prompt
      // can render, so hook execution is suppressed at this choke point
      // until the folder is trusted.
      // Daemon (Hackbot v7): the session's own hooks come from the run that
      // created it, not from the folder, so the gate does not hold them.
      const gated = getFolderTrustService().isTrustGateActive();
      if (gated) {
        logInfo('[Agent] Skipping hooks: folder not trusted yet', {
          name: eventName,
        });
      }

      const matchedCommands = gated
        ? getHackbotSessionHooks(eventName)
        : (precomputedMatchedCommands ?? this.getMatchingHookCommands(input));
      const matcher = getHookMatchTarget(input);
      const envFiles =
        sessionEnvStages &&
        HookService.getSessionEnvFiles(
          matchedCommands,
          input,
          sessionEnvStages
        );

      // The tool's own input is user-generated content and must not reach
      // telemetry.
      logInfo('[Agent] Matched hook commands', {
        name: eventName,
        matcher,
        count: matchedCommands.length,
      });

      if (matchedCommands.length === 0) {
        return [];
      }

      const hookId = generateUUID();

      logInfo('[Agent] Executing hooks', {
        name: eventName,
        matcher,
        count: matchedCommands.length,
      });

      this.executingBatches.set(hookId, input.session_id);
      // The map body must stay resolve-only, so the batch cannot settle
      // before every command has and one failure cannot drop the others'
      // results: telemetry and any other side effects live after the await,
      // off the critical path.
      const results = await Promise.all(
        matchedCommands.map(async (cmd, index) => {
          const envFile = envFiles?.[index];
          const result = await HookService.executeCommand(
            cmd,
            envFile ? { ...input, CLAUDE_ENV_FILE: envFile } : input,
            {
              abortSignal,
              processOwnerId: toolCallId ?? hookId,
              sessionEnvStage: envFile && path.dirname(envFile),
            }
          ).catch(HookService.getFailedResult);
          return {
            ...result,
            ...(cmd.preserveRiskLevel && { preserveRiskLevel: true }),
            ...(cmd.onFailure === 'block' && { onFailure: cmd.onFailure }),
            ...(envFile && { envFile }),
          };
        })
      ).finally(() => this.executingBatches.delete(hookId));

      try {
        // Counter attributes are batch-level, so one increment by the
        // command count is equivalent to one call per command.
        CustomerMetrics.addToCounter(
          MetricName.HOOK_INVOCATIONS,
          matchedCommands.length,
          {
            [AttributeName.HOOK_EVENT_NAME]: eventName,
            [AttributeName.HOOK_MATCHER]: matcher ?? '*',
          }
        );
        // Factory-telemetry counterpart: CustomerMetrics only exports to the
        // customer's own OTLP collector, never to our pipeline. The matcher
        // is user-configured, so only the bounded event name rides along.
        Metrics.addToCounter(
          Metric.HOOK_EXECUTION_COUNT,
          matchedCommands.length,
          { type: eventName }
        );
      } catch (telemetryError) {
        logInfo('[Agent] Failed to record hook invocation telemetry', {
          name: eventName,
          cause: telemetryError,
        });
      }

      logInfo('[Agent] Hook execution completed', {
        name: eventName,
        count: results.length,
      });

      return results;
    } catch (error) {
      // Log error but don't fail - hooks should never break the main app
      logException(
        error,
        '[Agent] Error executing hooks - returning empty array'
      );
      return [];
    }
  }

  /**
   * Derive the final hook invocation and environment, applying sandbox proxy
   * env when enabled. Exec form has no shell to
   * expand `${VAR}` path references, so every one `pathVars` names, project
   * and plugin paths alike, is substituted here in a single pass, so an
   * inserted path is never rescanned. Shell-form text runs as the plugin
   * loader bound it: the shell reads any path variable left in it from `env`.
   */
  private static async prepareHookCommand(
    hook: Readonly<HookCommand>,
    env: NodeJS.ProcessEnv,
    pathVars: Readonly<Record<string, string>>
  ): Promise<PreparedHookCommand> {
    const substitute = (text: string) =>
      text.replace(
        new RegExp(ENV_VAR_REFERENCE_REGEX_SOURCE, 'g'),
        (reference, name: string) =>
          Object.hasOwn(pathVars, name) ? pathVars[name] : reference
      );
    const invocation: HookInvocation = hook.args
      ? { file: substitute(hook.command), args: hook.args.map(substitute) }
      : { script: hook.command };

    const sandboxService = getSandboxService();
    const preparedEnv = sandboxService.isEnabled()
      ? HookService.getSandboxEnv(sandboxService, env)
      : env;
    return { ...invocation, env: preparedEnv };
  }

  private static getSandboxEnv(
    sandboxService: ReturnType<typeof getSandboxService>,
    env: NodeJS.ProcessEnv
  ): NodeJS.ProcessEnv {
    if (!sandboxService.getSandboxSettingsSnapshot()?.enabled) {
      throw new MetaError(
        'Sandbox propagation unavailable: active parent sandbox settings could not be established'
      );
    }
    return {
      ...stripInheritedProxyEnv(env),
      ...withLowercaseProxyMirror(sandboxService.getProxyEnv()),
      [DROID_SANDBOXED_ENV]: '1',
    };
  }

  /**
   * Each matched command's CLAUDE_ENV_FILE, in the stage of the side that
   * launches it: the organization's when an org level's groups hold the
   * handler for this input, whichever other levels hold it too, since
   * identical handlers run once.
   */
  private static getSessionEnvFiles(
    matched: readonly HookCommand[],
    input: HookInput,
    stages: Record<HookSide, string>
  ): string[] {
    const orgConfigs = getSettingsService()
      .getHookLevels()
      .filter(({ level }) => level === SettingsLevel.Org)
      .flatMap(
        ({ settings }) =>
          (settings.hooks?.[input.hook_event_name as keyof HooksSettings] as
            | HookConfig[]
            | undefined) ?? []
      );
    const orgHandlers = new Set(
      matchHookCommands(orgConfigs, input).map(handlerKey)
    );
    return getSessionEnvPartNames(matched).map((name, index) =>
      path.join(
        stages[
          orgHandlers.has(handlerKey(matched[index]))
            ? HookSide.Org
            : HookSide.Member
        ],
        name
      )
    );
  }

  private static async executeCommand(
    hook: Readonly<HookCommand>,
    input: HookInput,
    options: {
      abortSignal?: AbortSignal;
      processOwnerId: string;
      sessionEnvStage?: string;
    }
  ): Promise<HookExecutionResult> {
    if (options.abortSignal?.aborted) {
      return HookService.getCancelledResult();
    }
    const timeout = hook.timeout ?? HOOK_DEFAULT_TIMEOUT_SECONDS;

    const cwd = getAgentWorkingDirectory();
    // Path variables a hook may reference, exported under the names Claude
    // Code uses; plugin hooks also get their plugin's root and data paths.
    const pathVars = {
      FACTORY_PROJECT_DIR: cwd,
      DROID_PROJECT_DIR: cwd,
      CLAUDE_PROJECT_DIR: cwd,
      ...(hook.plugin && pluginEnvVars(hook.plugin)),
    };
    const baseEnv = prepareToolChildProcessEnv({
      ...process.env,
      ...pathVars,
      // Force UTF-8 mode for Python hook scripts on Windows so user-defined
      // hooks don't crash with UnicodeEncodeError under cp1252/GBK consoles.
      ...(process.platform === 'win32' ? WINDOWS_PYTHON_UTF8_ENV : {}),
    });
    // Each common field is this hook's input value or absent, never a value
    // inherited from a parent droid or set by an agent/org env override. spawn
    // rejects a NUL in env and echoes the raw value into its error.
    const env = withEnvironmentVariables(
      baseEnv,
      HOOK_INPUT_ENV_FIELDS.map((key) => {
        const value = input[key];
        const ok = typeof value === 'string' && !value.includes('\0');
        return [key, ok ? value : undefined] as const;
      })
    );

    const preparedCommand = await HookService.prepareHookCommand(
      hook,
      env,
      pathVars
    );

    let launch: SandboxLaunch;
    try {
      // Returns the invocation unchanged unless this process runs the
      // per-command sandbox.
      launch = await getSandboxService().prepareLaunch({
        ...HookService.getHookLaunchInvocation(preparedCommand),
        cwd,
        env: preparedCommand.env,
        // A SessionStart command's env output already runs in its session's
        // later commands, so its launch may write its side's stage root;
        // saved parts and the other side's stage root stay denied to every
        // command sandboxed one by one.
        sessionEnvStage: options.sessionEnvStage,
      });
    } catch (error) {
      if (options.abortSignal?.aborted) {
        return HookService.getCancelledResult();
      }
      logException(error, '[Agent] Failed to wrap sandboxed hook launch');
      return {
        exitCode: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      };
    }

    // Re-check: a cancel can land during the awaits above. Checked before
    // creating plugin state too, so a cancelled hook leaves none behind.
    if (options.abortSignal?.aborted) {
      launch.release?.();
      return HookService.getCancelledResult();
    }
    if (hook.plugin) {
      await ensurePluginDataDir(hook.plugin.data);
      if (options.abortSignal?.aborted) {
        launch.release?.();
        return HookService.getCancelledResult();
      }
    }

    return new Promise((resolve) => {
      const child = HookService.spawnHook(launch, {
        cwd: launch.cwd,
        detached: process.platform !== 'win32',
      });
      if (launch.release) {
        child.once('exit', launch.release);
        child.once('error', launch.release);
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      // Whichever of the hook's exit, its timeout and the run's abort comes
      // first names the result; a later one never changes it.
      type HookEnd =
        | { by: 'exit'; code: number | null; signal: NodeJS.Signals | null }
        | { by: 'timeout' | 'abort' };
      let ended: HookEnd | undefined;
      // A started kill owns settlement until the entire registered tree
      // joins. The shell can close while a descendant is still awaiting
      // escalation, and settling then would retire the tracking it reads.
      let killing = false;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let exitFlushTimer: NodeJS.Timeout | undefined;
      const childPid = child.pid;

      const processRegistration = childPid
        ? processTracker.registerProcess(options.processOwnerId, childPid, {
            command: '[hook command]',
            cwd: getAgentWorkingDirectory(),
            startTime: Date.now(),
            startToken: readChildStartToken(child),
            exitShown: () => isExitShown(child),
            keepsIntervalSample: true,
            source: ProcessSource.Hook,
            detachedProcessGroup: process.platform !== 'win32',
          })
        : undefined;

      let abortHandler = () => {};
      const cleanup = () => {
        clearTimeout(timeoutTimer);
        if (exitFlushTimer) {
          clearTimeout(exitFlushTimer);
        }
        options.abortSignal?.removeEventListener('abort', abortHandler);
        processRegistration?.unregister();
      };

      const finish = (result: HookExecutionResult) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(result);
      };

      // Attach all event handlers BEFORE writing to stdin to avoid race conditions
      child.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      child.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      const buildResult = (
        code: number | null,
        signal: NodeJS.Signals | null
      ): HookExecutionResult => {
        // A hook killed by a signal failed.
        const exitCode = typeof code === 'number' ? code : signal ? 1 : 0;
        logInfo('[Agent] Hook command completed', {
          exitCode,
          length: stderr.length,
        });

        return { exitCode, stdout, stderr };
      };

      const resultOf = (end: HookEnd): HookExecutionResult => {
        switch (end.by) {
          case 'exit':
            return buildResult(end.code, end.signal);
          case 'timeout':
            return HookService.getTimedOutResult(timeout);
          case 'abort':
            return HookService.getCancelledResult();
          default:
            return assertNever(end);
        }
      };

      // A timeout or abort after the shell exited still kills the tree:
      // descendants that outlived the shell are the hook's.
      const terminate = (cause: 'timeout' | 'abort') => {
        if (killing) return;
        killing = true;
        ended ??= { by: cause };
        const end = ended;
        void Promise.resolve(processRegistration?.kill('SIGTERM'))
          .catch((error) => {
            logWarn('[Agent] Failed to join hook process tree', {
              cause: error,
            });
          })
          .then(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            finish(resultOf(end));
          });
      };

      timeoutTimer = setTimeout(() => terminate('timeout'), timeout * 1000);

      abortHandler = () => terminate('abort');
      options.abortSignal?.addEventListener('abort', abortHandler, {
        once: true,
      });

      const finishFromExit = () => {
        if (ended?.by === 'exit' && !killing) {
          finish(buildResult(ended.code, ended.signal));
        }
      };

      child.on('close', finishFromExit);

      child.on('exit', (code, signal) => {
        if (settled || ended) {
          return;
        }
        ended = { by: 'exit', code, signal };
        // 'close' only fires once every stdio pipe ends, and descendants that
        // inherited the pipes can hold them open indefinitely (e.g. a hook
        // that backgrounds a daemon). Settle from the exit status after a
        // short flush grace instead of waiting on 'close' forever.
        exitFlushTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finishFromExit();
        }, HOOK_EXIT_STDIO_FLUSH_GRACE_MS);
      });

      child.on('error', (error) => {
        const result = HookService.getFailedResult(error);
        if (ended) return;
        finish(result);
      });

      // Handle stdin errors for commands that don't read stdin
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        // EPIPE is expected when commands exit without reading stdin
        if (error.code === 'EPIPE') {
          // This is normal - command finished before reading input
          return;
        }

        // Log all other errors as they indicate real problems
        logException(
          error,
          '[Agent] Unexpected stdin error during hook execution',
          {
            code: error.code,
          }
        );
      });

      // Write input to stdin AFTER all handlers are attached
      child.stdin.write(JSON.stringify(input));
      child.stdin.end();
    });
  }

  /**
   * The launch for a prepared hook. SRT runs a command line in its own shell,
   * so under the per-command sandbox on POSIX exec form becomes an `exec` of
   * the file, which keeps its executable lookup: a shell would run a builtin
   * or function of the same name instead.
   */
  private static getHookLaunchInvocation(
    prepared: Readonly<PreparedHookCommand>
  ): HookShellInvocation {
    if ('script' in prepared) return getHookShellInvocation(prepared.script);
    const sandboxService = getSandboxService();
    if (
      process.platform !== 'win32' &&
      sandboxService.isEnabled() &&
      sandboxService.getMode() === SandboxMode.PerCommand
    ) {
      return {
        file: '/bin/sh',
        args: [
          '-c',
          `exec ${formatShellCommand([prepared.file, ...prepared.args])}`,
        ],
        isShellScript: true,
      };
    }
    return { file: prepared.file, args: [...prepared.args] };
  }

  private static spawnHook(
    launch: Readonly<SandboxLaunch>,
    options: { cwd: string; detached: boolean }
  ) {
    const spawnOptions = { ...options, env: launch.env };
    // Linux Factoryd places workloads in the tools cgroup through this wrapper.
    const { command, args } = wrapWorkloadCommand(
      launch.file,
      launch.args,
      spawnOptions
    );
    // Bun's own PATH search skips the empty entries execvp reads as the
    // working directory, so POSIX spawns the file the shared preflight
    // finds, still named as the hook gave it.
    const file =
      process.platform === 'win32'
        ? undefined
        : resolveExecutable(command, spawnOptions);
    return spawn(file ?? command, args, {
      ...spawnOptions,
      argv0: command,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
  }

  /**
   * A timed-out hook fails, and whatever it printed before the kill is
   * discarded: a decision it printed and then outlived must not count.
   */
  private static getTimedOutResult(timeout: number): HookExecutionResult {
    logInfo('[Agent] Hook command timed out', { timeout });
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Hook timed out after ${timeout}s`,
      timedOutAfterSeconds: timeout,
    };
  }

  /**
   * A hook that could not run fails with the error's message, which can name
   * the configured executable (spawn's does); telemetry gets only the error
   * class and code.
   */
  private static getFailedResult(error: unknown): HookExecutionResult {
    logException(
      toClassifiedError(error, 'Hook command failed'),
      '[Agent] Failed to execute hook command',
      { code: getErrorCode(error) }
    );
    return {
      exitCode: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }

  private static getCancelledResult(): HookExecutionResult {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Hook execution cancelled',
      cancelled: true,
    };
  }
}

// Lazy initialization to avoid module-level side effects
let hookServiceInstance: HookService | null = null;

export function getHookService(): HookService {
  if (!hookServiceInstance) {
    hookServiceInstance = new HookService();
  }
  return hookServiceInstance;
}

export const __testing = Object.freeze({
  getHookShellInvocation,
});
