import { spawn } from 'child_process';
import path from 'path';

import { SessionNotificationType } from '@factory/droid-sdk-core/protocol/droid';
import { SandboxMode } from '@factory/droid-sdk-core/protocol/settings';
import {
  logException,
  logInfo,
  logWarn,
  Metric,
  Metrics,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { withWorkloadCgroup } from '@factory/runtime/shell';

import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { HookEventName } from '@/hooks/enums';
import { HookExecutionResult, HookInput } from '@/hooks/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { DROID_SANDBOXED_ENV } from '@/sandbox/constants';
import { prepareToolChildProcessEnv } from '@/sandbox/env';
import { getHackbotSessionHooks } from '@/sandbox/hackbotAirgap';
import {
  stripInheritedProxyEnv,
  withLowercaseProxyMirror,
} from '@/sandbox/proxyEnv';
import { ProcessSource } from '@/services/enums';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { matchHookCommands } from '@/services/hook-matching';
import { processTracker } from '@/services/ProcessTracker';
import { getSandboxService } from '@/services/SandboxService';
import { getSettingsService } from '@/services/SettingsService';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import { WINDOWS_PYTHON_UTF8_ENV } from '@/utils/constants';
import { generateUUID } from '@/utils/uuid';

import type { HookCommand, HooksSettings } from '@factory/common/cli';

interface PreparedHookCommand {
  command: string;
  env: NodeJS.ProcessEnv;
}

// A hook child's 'close' event never fires while any descendant process keeps
// the inherited stdio pipes open, so settlement must not depend on it: after
// 'exit', give the streams a short flush grace and then settle regardless.
const HOOK_EXIT_STDIO_FLUSH_GRACE_MS = 1_000;
const DEFAULT_WINDOWS_SYSTEM_ROOT = String.raw`C:\Windows`;

type HookShellInvocation =
  | {
      command: string;
      args: string[];
      windowsVerbatimArguments: true;
    }
  | {
      command: string;
      shell: 'sh';
    };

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
      command: commandProcessor,
      args: [
        '/d',
        '/s',
        '/c',
        command.trimStart().startsWith('"') ? `"${command}"` : command,
      ],
      windowsVerbatimArguments: true,
    };
  }

  return {
    command,
    shell: 'sh',
  };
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

function isRetiredCheckpointHookCommand(command: string): boolean {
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
  hasMatchingHooks(params: {
    eventName: HookEventName;
    matcher?: string;
    command?: string;
  }): boolean {
    return this.getMatchingHookCommands(params).length > 0;
  }

  getMatchingHookCommands(params: {
    eventName: HookEventName;
    matcher?: string;
    command?: string;
  }): HookCommand[] {
    const { eventName, matcher, command } = params;
    const settingsService = getSettingsService();
    // Daemon (Hackbot v7): a session's own hooks run even with hooks off.
    const sessionHooks = getHackbotSessionHooks(eventName);
    if (settingsService.getHooksDisabled()) {
      return sessionHooks;
    }

    const hookConfigs = settingsService.getHooksForType(
      eventName as keyof HooksSettings
    );
    return [
      ...matchHookCommands(hookConfigs, matcher, command).filter(
        (hookCommand) => !isRetiredCheckpointHookCommand(hookCommand.command)
      ),
      ...sessionHooks,
    ];
  }

  async executeHooks(params: {
    eventName: HookEventName;
    input: HookInput;
    matcher?: string;
    command?: string; // The actual command being executed (for Execute tool)
    abortSignal?: AbortSignal;
    toolCallId?: string;
    emitNotifications?: boolean;
    matchedCommands?: HookCommand[];
  }): Promise<HookExecutionResult[]> {
    const {
      eventName,
      input,
      matcher,
      command,
      abortSignal,
      toolCallId,
      emitNotifications = true,
      matchedCommands: precomputedMatchedCommands,
    } = params;
    try {
      const settingsService = getSettingsService();

      // Daemon (Hackbot v7): the session's own hooks come from the run that
      // created it, not from the folder, so neither gate below holds them.
      let gated = false;

      // Check if hooks are globally disabled
      if (settingsService.getHooksDisabled()) {
        gated = true;
      }

      // Folder trust gate (CLI-897): resume/fork flows load sessions (and
      // would fire SessionStart hooks) before the interactive trust prompt
      // can render, so hook execution is suppressed at this choke point
      // until the folder is trusted.
      else if (getFolderTrustService().isTrustGateActive()) {
        logInfo('[Agent] Skipping hooks: folder not trusted yet', {
          name: eventName,
        });
        gated = true;
      }

      const matchedCommands = gated
        ? getHackbotSessionHooks(eventName)
        : (precomputedMatchedCommands ??
          this.getMatchingHookCommands({ eventName, matcher, command }));
      if (gated && matchedCommands.length === 0) {
        return [];
      }

      // The tool's own input (`command`) is user-generated content and must
      // not reach telemetry.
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

      if (emitNotifications) {
        agentEventBus.emit(AgentEvent.ProjectNotification, {
          notification: {
            type: SessionNotificationType.HOOK_EXECUTION_STARTED,
            hookId,
            hookEventName: eventName,
            hookMatcher: matcher,
            hookCommands: matchedCommands,
          },
        });
      }

      // Once STARTED is emitted, COMPLETED must always follow: consumers
      // track hook liveness from this pair, and an orphaned STARTED leaves a
      // permanently-executing hook row in every connected client (CLI-1124).
      let results: HookExecutionResult[] | undefined;
      try {
        // The map body must stay resolve-only (executeCommand never rejects),
        // so the batch cannot settle before every command has: telemetry and
        // any other side effects live after the await, off the critical path.
        results = await Promise.all(
          matchedCommands.map(async (cmd) => {
            const result = await HookService.executeCommand(
              cmd.command,
              input,
              cmd.timeout || 60,
              {
                abortSignal,
                processOwnerId: toolCallId ?? hookId,
              }
            );
            return cmd.preserveRiskLevel
              ? { ...result, preserveRiskLevel: true }
              : result;
          })
        );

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
      } finally {
        if (emitNotifications) {
          const hookResults = (results ?? []).map((result, index) => ({
            command: matchedCommands[index]?.command,
            timeout: matchedCommands[index]?.timeout,
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            ...(result.suppressOutput !== undefined && {
              suppressOutput: result.suppressOutput,
            }),
          }));

          agentEventBus.emit(AgentEvent.ProjectNotification, {
            notification: {
              type: SessionNotificationType.HOOK_EXECUTION_COMPLETED,
              hookId,
              hookEventName: eventName,
              hookMatcher: matcher,
              hookStatus:
                results === undefined ||
                hookResults.some((r) => r.exitCode !== 0)
                  ? 'error'
                  : 'completed',
              hookResults,
            },
          });
        }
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
   * Derive the final hook command and environment, applying sandbox proxy env
   * and per-command wrapping when enabled.
   */
  private static async prepareHookCommand(
    command: string,
    env: NodeJS.ProcessEnv
  ): Promise<PreparedHookCommand> {
    let commandForShell = command;
    let commandEnv = env;

    const sandboxService = getSandboxService();
    if (sandboxService.isEnabled()) {
      const sandboxSettings = sandboxService.getSandboxSettingsSnapshot();
      if (!sandboxSettings?.enabled) {
        throw new MetaError(
          'Sandbox propagation unavailable: active parent sandbox settings could not be established'
        );
      }

      commandEnv = {
        ...stripInheritedProxyEnv(env),
        ...withLowercaseProxyMirror(sandboxService.getProxyEnv()),
        [DROID_SANDBOXED_ENV]: '1',
      };

      if (sandboxService.getMode() === SandboxMode.PerCommand) {
        commandForShell = await sandboxService.wrapCommand(command);
      }
    }

    return {
      command: commandForShell,
      env: commandEnv,
    };
  }

  private static async executeCommand(
    command: string,
    input: HookInput,
    timeout: number,
    options: {
      abortSignal?: AbortSignal;
      processOwnerId: string;
    }
  ): Promise<HookExecutionResult> {
    if (options.abortSignal?.aborted) {
      return HookService.getCancelledResult();
    }

    // Build environment variables from string, boolean, and number input fields
    // Only use keys that are valid environment variable names (alphanumeric + underscore)
    const inputEnvVars: NodeJS.ProcessEnv = {};
    const validEnvVarPattern = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

    for (const [key, value] of Object.entries(input)) {
      if (validEnvVarPattern.test(key)) {
        if (typeof value === 'string') {
          // NUL cannot be represented in env; spawn would reject it and echo
          // the raw value into its error. JSON stdin still carries it intact.
          // Explicitly unset it so an inherited value cannot shadow stdin.
          inputEnvVars[key] = value.includes('\0') ? undefined : value;
        } else if (typeof value === 'boolean' || typeof value === 'number') {
          inputEnvVars[key] = String(value);
        }
      }
    }

    const cwd = getAgentWorkingDirectory();
    const env = prepareToolChildProcessEnv({
      ...process.env,
      // Project directory env vars (Claude Code compatibility)
      FACTORY_PROJECT_DIR: cwd,
      DROID_PROJECT_DIR: cwd,
      CLAUDE_PROJECT_DIR: cwd,
      // Plugin root env vars - set to sentinel that produces clear error if unexpanded
      // (plugins should expand these at load time via PluginLoader)
      DROID_PLUGIN_ROOT: '/PLUGIN_ROOT_NOT_EXPANDED_ERROR',
      CLAUDE_PLUGIN_ROOT: '/PLUGIN_ROOT_NOT_EXPANDED_ERROR',
      // Force UTF-8 mode for Python hook scripts on Windows so user-defined
      // hooks don't crash with UnicodeEncodeError under cp1252/GBK consoles.
      ...(process.platform === 'win32' ? WINDOWS_PYTHON_UTF8_ENV : {}),
      ...inputEnvVars, // Include input environment variables
    });

    let preparedCommand: PreparedHookCommand;
    try {
      preparedCommand = await HookService.prepareHookCommand(command, env);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      logException(error, '[Agent] Failed to prepare sandboxed hook command');
      return {
        exitCode: 1,
        stdout: '',
        stderr: errorMessage,
      };
    }

    // Scoped session env and sandbox preparation must not revive a value that
    // cannot be represented in env. The full input remains on JSON stdin.
    for (const [key, value] of Object.entries(inputEnvVars)) {
      if (value !== undefined) continue;
      if (process.platform !== 'win32') {
        delete preparedCommand.env[key];
        continue;
      }
      const lowercaseKey = key.toLowerCase();
      for (const envKey of Object.keys(preparedCommand.env)) {
        if (envKey.toLowerCase() === lowercaseKey) {
          delete preparedCommand.env[envKey];
        }
      }
    }

    // Re-check: a cancel can land during the prepareHookCommand await.
    if (options.abortSignal?.aborted) {
      return HookService.getCancelledResult();
    }

    return new Promise((resolve) => {
      const shellInvocation = getHookShellInvocation(preparedCommand.command);
      const child =
        'args' in shellInvocation
          ? spawn(shellInvocation.command, shellInvocation.args, {
              env: preparedCommand.env,
              cwd,
              detached: process.platform !== 'win32',
              windowsVerbatimArguments:
                shellInvocation.windowsVerbatimArguments,
            })
          : spawn(withWorkloadCgroup(shellInvocation.command), {
              env: preparedCommand.env,
              cwd,
              detached: process.platform !== 'win32',
              shell: shellInvocation.shell,
            });

      let stdout = '';
      let stderr = '';
      let settled = false;
      let aborted = false;
      let timedOut = false;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let terminationPromise: Promise<void> | undefined;
      let exitFlushTimer: NodeJS.Timeout | undefined;
      const childPid = child.pid;

      const processRegistration = childPid
        ? processTracker.registerProcess(options.processOwnerId, childPid, {
            command: '[hook command]',
            cwd: getAgentWorkingDirectory(),
            startTime: Date.now(),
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
        // If terminated by signal (timeout, SIGTERM, etc), treat as failure
        const mappedExitCode = typeof code === 'number' ? code : signal ? 1 : 0;
        // A timed-out hook died because we killed it; whether the shell then
        // reports a signal (code=null) or exits 143 (128+SIGTERM) is a
        // platform/shell timing quirk with no signal value. Normalize to 1 so
        // timeout results are deterministic.
        const exitCode = timedOut ? 1 : mappedExitCode;
        const result: HookExecutionResult = {
          exitCode,
          stdout,
          stderr,
        };

        if (stdout.trim().startsWith('{')) {
          try {
            const jsonOutput = JSON.parse(stdout);

            // Common JSON fields (Claude Code spec)
            result.continue = jsonOutput.continue;
            result.stopReason = jsonOutput.stopReason;
            // suppressOutput is forwarded onto the wire via a `z.boolean()`
            // protocol schema and is consumed by the TUI hide check, where a
            // truthy non-boolean (e.g. the string "false") would both bypass
            // the check and break daemon-side schema parsing. Only honor it
            // when the hook returned an actual boolean.
            if (typeof jsonOutput.suppressOutput === 'boolean') {
              result.suppressOutput = jsonOutput.suppressOutput;
            }
            result.systemMessage = jsonOutput.systemMessage;

            // Decision Control (Claude Code spec)
            result.decision = jsonOutput.decision;
            result.reason = jsonOutput.reason;

            // Claude Code standard: Hook-specific output under hookSpecificOutput
            if (jsonOutput.hookSpecificOutput) {
              result.hookSpecificOutput = {
                permissionDecision:
                  jsonOutput.hookSpecificOutput.permissionDecision,
                permissionDecisionReason:
                  jsonOutput.hookSpecificOutput.permissionDecisionReason,
                additionalContext:
                  jsonOutput.hookSpecificOutput.additionalContext,
                updatedInput: jsonOutput.hookSpecificOutput.updatedInput,
              };
            }
          } catch (error) {
            // Truncated/non-JSON hook stdout is an expected, recoverable
            // user-side condition (partial chunk, process killed mid-write).
            // Log-and-continue at warn level instead of error+Sentry.
            logWarn('[Agent] Failed to parse JSON output from hook', {
              cause: error,
              length: stdout.length,
            });
          }
        }

        logInfo('[Agent] Hook command completed', {
          exitCode,
          ...(timedOut && { timeout }),
          stderr: stderr.substring(0, 500),
        });

        return result;
      };

      const terminate = () => {
        if (terminationPromise) return;
        clearTimeout(timeoutTimer);
        // Timeout and abort share the durable registration's tree kill/join.
        // Shell exit must not retire tracking or cancel descendant escalation.
        terminationPromise = Promise.resolve(
          processRegistration?.kill('SIGTERM')
        )
          .catch((error) => {
            logWarn('[Agent] Failed to join hook process tree', {
              cause: error,
            });
          })
          .then(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            finish(
              aborted ? HookService.getCancelledResult() : buildResult(1, null)
            );
          });
      };

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeout * 1000);

      abortHandler = () => {
        if (settled) return;
        aborted = true;
        terminate();
      };
      options.abortSignal?.addEventListener('abort', abortHandler, {
        once: true,
      });

      const finishFromProcessEnd = (
        code: number | null,
        signal: NodeJS.Signals | null
      ) => {
        // Termination owns settlement until the entire registered tree joins.
        // The shell can close while a descendant is still awaiting escalation.
        if (settled || aborted || timedOut) {
          return;
        }
        finish(buildResult(code, signal));
      };

      child.on('close', (code, signal) => {
        finishFromProcessEnd(code, signal);
      });

      child.on('exit', (code, signal) => {
        if (settled) {
          return;
        }
        // 'close' only fires once every stdio pipe ends, and descendants that
        // inherited the pipes can hold them open indefinitely (e.g. a hook
        // that backgrounds a daemon, or a timed-out shell whose grandchildren
        // survived the kill). Settle from the exit status after a short flush
        // grace instead of waiting on 'close' forever.
        exitFlushTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finishFromProcessEnd(code, signal);
        }, HOOK_EXIT_STDIO_FLUSH_GRACE_MS);
      });

      child.on('error', (error) => {
        logException(error, '[Agent] Failed to execute hook command');
        if (aborted || timedOut) return;
        finish({
          exitCode: 1,
          stdout: '',
          stderr: error.message,
        });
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

  private static getCancelledResult(): HookExecutionResult {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Hook execution cancelled by user',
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
