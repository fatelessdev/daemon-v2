import { ChildProcess, ChildProcessByStdio, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable, Writable } from 'stream';

import { logError, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { withWorkloadCgroup } from '@factory/runtime/shell';
import { getFactoryDirName } from '@factory/utils/environment';
import { scrubSecrets } from '@factory/utils/secretScrubber';
import { invokesBareRipgrep, NON_INTERACTIVE_ENV } from '@factory/utils/shell';

import { getEnv } from '@/environment';
import { CallToolCaller } from '@/mcp/enums';
import { prepareShellChildProcessEnv, toolShellEnv } from '@/sandbox/env';
import { ProcessSource } from '@/services/enums';
import { processTracker } from '@/services/ProcessTracker';
import { applySelfKillGuard } from '@/services/TerminalService/selfKillGuard';
import {
  applyAgentBrowserDefaults,
  ensureAgentBrowserInstalled,
  getAgentBrowserSkillDataDir,
} from '@/utils/agentBrowserEmbedded';
import {
  WINDOWS_PYTHON_UTF8_ENV,
  WORKLOAD_CGROUP_JOIN,
} from '@/utils/constants';
import { getRipgrepPath } from '@/utils/grep-utils';
import { ensureRipgrepBinary } from '@/utils/ripgrepEmbedded';
import { generateUUID } from '@/utils/uuid';
import { rewriteCommandForWindowsArgv } from '@/utils/windowsArgvEncoding';
import {
  resolveWindowsPowerShellExecutable,
  withRipgrepPathOnWindowsCommand,
} from '@/utils/windowsShell';

const SECRET_SCRUBBING_WINDOW_SIZE = 100;
const WINDOWS_POWERSHELL_EXECUTE_ARGS = [
  '-NoLogo',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
] as const;

function escapePowerShellSingleQuotedString(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Parse the inner background-process PID printed by the Windows fire-and-forget
 * wrapper (`Start-Process -PassThru | Select-Object -ExpandProperty Id`), which
 * emits just the integer followed by a newline.
 *
 * `requireLineTerminator` guards against truncated stdout: while the wrapper is
 * still running, only a digit run followed by CR/LF is a complete, trustworthy
 * PID, so a chunk that arrives split mid-number (e.g. "123" of "12345") is
 * rejected until the rest streams in. Once the wrapper has exited its stdout is
 * complete, so callers pass `false` to accept a PID printed without a trailing
 * newline. Returns `null` when no usable PID is present yet.
 */
export function parseWindowsBackgroundPid(
  stdout: string,
  requireLineTerminator: boolean
): number | null {
  const match = requireLineTerminator
    ? stdout.match(/(\d+)\s*[\r\n]/)
    : stdout.match(/\d+/);
  if (!match) {
    return null;
  }
  const parsed = Number.parseInt(
    requireLineTerminator ? match[1] : match[0],
    10
  );
  return Number.isInteger(parsed) ? parsed : null;
}

/**
 * Builds the bash script that starts a fire-and-forget command detached from
 * droid and stops it if droid dies without running its shutdown cleanup
 * (SIGKILL, OOM kill, crash).
 *
 * With `stopWithDroid`, the script must be spawned with a stdin pipe that
 * droid never writes to. A watcher process blocks reading that pipe; the
 * kernel closes droid's end whenever droid exits, for any reason. On EOF, if
 * the command is still running, the watcher terminates the command's process
 * group (the spawn is detached, so the group is the command and its
 * descendants), escalating to SIGKILL after one second. Node also closes the
 * pipe when the command exits, so the watcher never outlives the command by
 * more than that. The watcher ignores
 * SIGTERM so a TERM sent to the whole tree cannot remove it before the
 * command is gone, and its output goes to /dev/null so it never holds the
 * stderr pipe droid reads wrapper errors from. It runs as its own bash, not
 * a subshell, so its argv does not carry the command for `pkill -f` to match.
 *
 * `exec` replaces the spawned shell, so the PID droid tracks and kills is the
 * command's own shell. Without it the PID would belong to a parent shell
 * waiting on nohup, and killing it could orphan the command.
 */
function buildUnixBackgroundScript({
  command,
  outputFile,
  stopWithDroid,
}: {
  command: string;
  outputFile: string;
  stopWithDroid: boolean;
}): string {
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const runCommand = `exec nohup bash -c ${quote(command)} </dev/null > ${quote(outputFile)} 2>&1`;
  if (!stopWithDroid) {
    return `${WORKLOAD_CGROUP_JOIN}; ${runCommand}`;
  }
  const watcher =
    'bash -c \'trap "" TERM; read -r _ <&3; kill -0 "$1" 2>/dev/null && { kill -TERM 0; sleep 1; kill -KILL 0; }\' factory-execute-watcher "$$" >/dev/null 2>&1 &';
  // Background jobs get /dev/null as stdin, so the watcher reads the
  // pipe through fd 3, which the command itself must not inherit.
  return `${WORKLOAD_CGROUP_JOIN}; exec 3<&0; ${watcher} ${runCommand} 3<&-`;
}

/**
 * A Unix background spawn ignores stdout, and gets a stdin pipe for its stop
 * watcher unless background processes are preserved.
 */
type ShellSubprocess = ChildProcessByStdio<
  Writable | null,
  Readable | null,
  Readable
>;

interface ExecuteParams {
  command: string;
  cwd: string;
  caller?: CallToolCaller;
  toolId?: string; // Optional tool ID for process tracking
  fireAndForget?: boolean;
  agentSessionId?: string;
}

interface ExecuteResult {
  pid: number | null;
  isComplete: boolean;
  isBackground?: boolean;
  outputFile?: string;
  startedAt?: number;
  exitCode?: number | null;
  signal?: string;
}

interface ProcessEvents {
  onProcessOutput: (pid: number, output: string) => void;
  onProcessExit: (
    pid: number,
    code: number | null,
    signal: string | null
  ) => void;
  onProcessStart: (pid: number) => void;
}

interface ProcessInfo {
  childProcess: ChildProcess;
  workingDirectory: string;
  combinedOutput: string;
  secretScrubbingWindow: string[];
  completedAt: number | null;
  createdAt: number;
}

interface CreateProcessParams {
  command: string;
  cwd: string;
  caller: CallToolCaller;
  childEnv: NodeJS.ProcessEnv;
  fireAndForget?: boolean;
  outputFile?: string;
}

export class ShellExecutor {
  private static isAgentBrowserInvocation(command: string): boolean {
    // Detect a direct invocation of `agent-browser` as a shell command.
    // Matches: agent-browser at start, after shell operators (;|&), or after env vars.
    // Excludes: echo, printf, and other contexts where it's just a string argument.
    const excludePatterns = /^\s*(echo|printf|cat|grep|awk|sed|read)\s+/i;
    if (excludePatterns.test(command)) {
      // Check if agent-browser appears after a shell operator in the command
      const afterOperator = command.match(/[;|&]\s*agent-browser(\s|$)/);
      return !!afterOperator;
    }
    return /(^|[\s;|&()])agent-browser(\s|$)/.test(command);
  }

  private static validateExecuteParams({ command, cwd }: ExecuteParams): void {
    if (!command) {
      throw new MetaError('Command is required', { command });
    }
    if (!cwd) {
      throw new MetaError('Working directory (cwd) is required', { cwd });
    }

    if (!fs.existsSync(cwd)) {
      throw new MetaError('Directory does not exist:', { cwd });
    }

    if (!fs.statSync(cwd).isDirectory()) {
      throw new MetaError('Path is not a directory:', { cwd });
    }
  }

  /**
   * Create a process on Unix/Mac systems using the shell
   */
  private static createUnixProcess({
    command,
    cwd,
    childEnv,
    fireAndForget = false,
    outputFile,
  }: CreateProcessParams): ShellSubprocess {
    if (fireAndForget) {
      const stopWithDroid = !getEnv().extras.preserveBackgroundProcesses;
      const script = withWorkloadCgroup(
        buildUnixBackgroundScript({
          command,
          outputFile: outputFile || '/dev/null',
          stopWithDroid,
        })
      );
      const options = {
        cwd,
        windowsHide: true,
        env: {
          ...toolShellEnv(childEnv),
          // Ensure the shell doesn't try to be interactive
          TERM: 'dumb',
          PS1: '', // Disable prompt
          DEBIAN_FRONTEND: 'noninteractive', // Prevent apt-get and similar from being interactive
        },
        shell: 'bash',
        detached: true, // Detach for background
      };
      // Pipe stderr to capture wrapper errors (e.g., bash syntax errors in our escaping)
      return stopWithDroid
        ? spawn(script, [], { ...options, stdio: ['pipe', 'ignore', 'pipe'] })
        : spawn(script, [], {
            ...options,
            stdio: ['ignore', 'ignore', 'pipe'],
          });
    }

    // Spawn with shell option to let Node.js handle the shell invocation properly
    // Use 'ignore' for stdin to completely disconnect it from the parent process
    return spawn(withWorkloadCgroup(command), [], {
      cwd,
      windowsHide: true,
      env: {
        ...childEnv,
        // Ensure the shell doesn't try to be interactive
        TERM: 'dumb',
        PS1: '', // Disable prompt
        DEBIAN_FRONTEND: 'noninteractive', // Prevent apt-get and similar from being interactive
      },
      stdio: ['ignore', 'pipe', 'pipe'], // Ignore stdin to prevent TTY conflicts
      shell: 'bash',
      detached: false, // Keep attached so processes are killed with parent
    });
  }

  /**
   * Create a process on Windows systems using PowerShell
   */
  private static async createWindowsProcess({
    command,
    cwd,
    caller,
    childEnv,
    fireAndForget = false,
    outputFile,
  }: CreateProcessParams): Promise<
    ChildProcessByStdio<null, Readable, Readable>
  > {
    const powershellPath = await resolveWindowsPowerShellExecutable();

    // Build PowerShell arguments
    //
    // About ExecutionPolicy:
    // - Windows PowerShell has a security feature called ExecutionPolicy that restricts script execution
    // - Default policies often prevent running scripts or complex commands with special characters
    // - ExecutionPolicy is NOT a security boundary (Microsoft's own documentation states this)
    // - It's designed to prevent accidental script execution, not as a security measure
    // - We use Bypass because complex commands are treated as scripts by PowerShell
    // - Without Bypass, many legitimate commands with &&, ||, |, >, etc. would fail
    const powershellArgs: string[] = [...WINDOWS_POWERSHELL_EXECUTE_ARGS];

    // Load user profiles by default to ensure tools installed via package managers are available in PATH
    // Skip profile loading for FILE_API calls for consistency with Unix behavior
    // TODO: Remove as we're no longer using CLI for local repos
    if (caller === CallToolCaller.FILE_API) {
      // Windows: Skipping profile loading for FILE_API call
      powershellArgs.push('-NoProfile');
    }

    if (fireAndForget) {
      // Use Start-Process for true background execution on Windows
      const escapedPowerShellPath =
        escapePowerShellSingleQuotedString(powershellPath);
      // Every stream is merged and written to one file by one writer (two
      // handles on the file would collide). File redirection is Out-File, so
      // piping to it explicitly keeps the formatting and adds only the
      // encoding: the file is read as UTF-8, while Windows PowerShell 5.1
      // redirects in UTF-16LE by default. Naming it on this writer alone
      // leaves the command's own Out-File and redirections as the user's
      // environment configures them.
      const outputRedirect = outputFile
        ? ` *>&1 | Out-File -FilePath '${escapePowerShellSingleQuotedString(outputFile)}' -Encoding utf8`
        : '';
      const innerPowerShellArgs = WINDOWS_POWERSHELL_EXECUTE_ARGS.join(' ');
      const encodedCommand = Buffer.from(
        `& { ${command} }${outputRedirect}`,
        'utf16le'
      ).toString('base64');
      const argumentList = `${innerPowerShellArgs} -EncodedCommand ${encodedCommand}`;
      const escapedArgumentList =
        escapePowerShellSingleQuotedString(argumentList);
      const psCommand = `Start-Process -FilePath '${escapedPowerShellPath}' -ArgumentList '${escapedArgumentList}' -WindowStyle Hidden -PassThru | Select-Object -ExpandProperty Id`;
      powershellArgs.push('-Command', psCommand);
      // Pipe stdout to capture inner PID, pipe stderr to capture wrapper errors
      return spawn(powershellPath, powershellArgs, {
        cwd,
        windowsHide: true,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false, // Keep attached to parent process group
        shell: false, // We're already using PowerShell explicitly
      });
    }

    // Add the command as the last argument
    powershellArgs.push('-Command', command);

    // Always use PowerShell for consistency - no CMD fallback
    return spawn(powershellPath, powershellArgs, {
      cwd,
      windowsHide: true,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'], // Ignore stdin to prevent TTY conflicts
      detached: false, // Keep attached to parent process group
      shell: false, // We're already using PowerShell explicitly
    });
  }

  /**
   * Create a fallback process when no shell is available
   */
  private static createFallbackProcess({
    command,
    cwd,
    childEnv,
  }: CreateProcessParams): ChildProcessByStdio<null, Readable, Readable> {
    // Fallback to default shell behavior if SHELL is unset on non-Windows
    return spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'], // Ignore stdin to prevent TTY conflicts
      detached: false, // Keep attached so processes are killed with parent
    });
  }

  /**
   * Execute a command
   */
  public static async execute(
    {
      command: rawCommand,
      cwd,
      caller = CallToolCaller.AGENT,
      toolId,
      fireAndForget = false,
      agentSessionId,
    }: ExecuteParams,
    events: ProcessEvents
  ): Promise<ExecuteResult> {
    try {
      ShellExecutor.validateExecuteParams({ command: rawCommand, cwd });

      // Strip trailing & from fireAndForget commands - LLMs commonly add & from training
      // data patterns, but it's redundant here and causes the inner bash to exit immediately
      let command = rawCommand;
      if (fireAndForget && rawCommand.trimEnd().endsWith('&')) {
        command = rawCommand.trimEnd().slice(0, -1).trimEnd();
        // Both halves of the rewrite are the tool's own input and must not
        // reach telemetry; that the rewrite happened is the whole diagnostic.
        logWarn(
          '[Tool] Stripped trailing & from fireAndForget command (redundant)'
        );
      }

      if (process.platform === 'win32') {
        command = rewriteCommandForWindowsArgv(command);
      }

      // Use current process environment with PYTHONUNBUFFERED
      let childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        ...NON_INTERACTIVE_ENV,
        ...(process.platform === 'win32' ? WINDOWS_PYTHON_UTF8_ENV : {}),
      };

      // Ensure embedded-tool directories are on PATH so bare invocations (rg,
      // agent-browser, ...) resolve inside a model shell command.
      // Note: Windows uses 'Path' while Unix uses 'PATH' - find the key case-insensitively
      const factoryBinDir = path.join(
        getFactoryHome(),
        getFactoryDirName(),
        'bin'
      );
      const embeddedToolDirs = [factoryBinDir];
      // Internal search tools use an absolute path. Only a bare rg invocation
      // needs extraction and a PATH entry here, regardless of display label.
      const rgPath = invokesBareRipgrep(rawCommand)
        ? (getRipgrepPath() ?? ensureRipgrepBinary())
        : undefined;
      if (rgPath) {
        const rgDir = path.dirname(rgPath);
        if (rgDir !== factoryBinDir) {
          embeddedToolDirs.unshift(rgDir);
        }
      }
      // Lazily extract agent-browser when requested.
      if (ShellExecutor.isAgentBrowserInvocation(rawCommand)) {
        logInfo('[Tool] Detected agent-browser invocation, ensuring installed');
        await ensureAgentBrowserInstalled();
        childEnv.AGENT_BROWSER_SKILLS_DIR = getAgentBrowserSkillDataDir();
      }
      childEnv = prepareShellChildProcessEnv(childEnv, agentSessionId);
      await applyAgentBrowserDefaults(rawCommand, childEnv);
      const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
      const existingPathKey = Object.keys(childEnv).find(
        (k) => k.toUpperCase() === 'PATH'
      );
      const existingPath = existingPathKey
        ? childEnv[existingPathKey] || ''
        : '';
      // Windows treats environment names case-insensitively, but Node selects
      // one of duplicate PATH/Path keys when spawning. Keep only the updated
      // value so the embedded rg directory reaches PowerShell.
      if (process.platform === 'win32') {
        for (const key of Object.keys(childEnv)) {
          if (key.toUpperCase() === 'PATH') delete childEnv[key];
        }
      }
      const existingPathEntries = existingPath.split(path.delimiter);
      const dirsToPrepend = embeddedToolDirs.filter(
        (dir) => !existingPathEntries.includes(dir)
      );
      if (dirsToPrepend.length > 0 || process.platform === 'win32') {
        childEnv[pathKey] = [
          ...dirsToPrepend,
          ...(existingPath ? [existingPath] : []),
        ].join(path.delimiter);
      }
      await applySelfKillGuard(childEnv);

      // Generate output file path for background processes to capture stdout/stderr
      const outputFile = fireAndForget
        ? path.join(os.tmpdir(), `droid-bg-${Date.now()}-${generateUUID()}.out`)
        : undefined;

      // Log before spawning background process for diagnostics. Every record
      // on this path deliberately omits `command`: it is the tool's own input,
      // which is user-generated content that must not reach telemetry.
      if (fireAndForget) {
        logInfo('[Tool] Starting background process', {
          cwd,
          path: outputFile,
        });
      }

      // Create subprocess based on platform
      const startedAt = Date.now();
      let subprocess: ShellSubprocess;
      if (process.platform === 'win32') {
        // A loaded PowerShell profile can replace the inherited Path. Restore
        // the resolved rg directory after profile loading, before the command.
        const powershellCommand = withRipgrepPathOnWindowsCommand(
          command,
          rgPath
        );
        subprocess = await ShellExecutor.createWindowsProcess({
          command: powershellCommand,
          cwd,
          caller,
          childEnv,
          fireAndForget,
          outputFile,
        });
      } else {
        // Always use Unix process for non-Windows
        subprocess = ShellExecutor.createUnixProcess({
          command,
          cwd,
          caller,
          childEnv,
          fireAndForget,
          outputFile,
        });
      }

      // Initialize the process info as soon as we have the subprocess
      const processInfo: ProcessInfo = {
        childProcess: subprocess,
        workingDirectory: cwd,
        combinedOutput: '',
        secretScrubbingWindow: [],
        completedAt: null,
        createdAt: Date.now(),
      };

      // 🔴 process spawned - log after subprocess creation
      if (subprocess.pid) {
        // Register process with tracker if toolId is provided
        // For background processes (fireAndForget), toolId is typically omitted
        // to ensure they are not tracked/killed when the CLI exits
        if (toolId) {
          processTracker.registerProcess(toolId, subprocess.pid, {
            command,
            cwd,
            startTime: Date.now(),
            source: ProcessSource.Execute,
          });
        }
      }

      // For fire-and-forget, verify process started before returning
      if (fireAndForget) {
        if (!subprocess.pid) {
          throw new MetaError('Failed to spawn background process', {
            path: outputFile,
          });
        }

        // Listen for immediate errors and exit
        let spawnError: string | null = null;
        let exitCode: number | null = null;
        let exitSignal: string | null = null;
        let windowsInnerPid: number | null = null;

        subprocess.once('error', (err) => {
          spawnError = err instanceof Error ? err.message : String(err);
        });

        subprocess.once('exit', (code, signal) => {
          exitCode = code;
          exitSignal = signal;
          // On Unix this is the long-lived command shell. On Windows this is
          // only the Start-Process launcher, not the command's exit status.
          if (process.platform !== 'win32' && subprocess.pid) {
            events.onProcessExit(subprocess.pid, code, signal);
          }
        });

        // On Windows, capture the inner PID from stdout (Start-Process
        // -PassThru | Select-Object -ExpandProperty Id, which prints just the
        // integer followed by a newline). Under load that line can arrive split
        // across stdout chunks, so accumulate the buffer and only accept a PID
        // once its terminating newline is seen. Reading a single early chunk
        // (the previous `.once('data')`) could capture a truncated number - a
        // wrong/nonexistent PID that the tracker can then never kill on exit,
        // which surfaced as a flaky "background process not running" failure.
        let windowsStdoutBuffer = '';
        let windowsPidResolved = false;
        const tryResolveWindowsInnerPid = (): void => {
          if (windowsPidResolved) {
            return;
          }
          const parsed = parseWindowsBackgroundPid(windowsStdoutBuffer, true);
          if (parsed !== null) {
            windowsInnerPid = parsed;
            windowsPidResolved = true;
          }
        };
        if (process.platform === 'win32' && subprocess.stdout) {
          subprocess.stdout.on('data', (data: Buffer) => {
            windowsStdoutBuffer += data.toString();
            tryResolveWindowsInnerPid();
          });
        }

        // Wait for the process to start. On Unix a short fixed delay is enough
        // to surface an immediate spawn error/exit. On Windows we also need the
        // inner PID, so poll until it is parsed from a complete line, the
        // Start-Process wrapper exits (its stdout is then complete), a spawn
        // error occurs, or a bounded timeout elapses.
        const WINDOWS_PID_CAPTURE_TIMEOUT_MS = 2000;
        await new Promise<void>((resolve) => {
          if (process.platform !== 'win32') {
            setTimeout(resolve, 200);
            return;
          }
          const start = Date.now();
          const poll = (): void => {
            tryResolveWindowsInnerPid();
            const exited = exitCode !== null || exitSignal !== null;
            const timedOut =
              Date.now() - start >= WINDOWS_PID_CAPTURE_TIMEOUT_MS;
            if (
              windowsPidResolved ||
              spawnError !== null ||
              exited ||
              timedOut
            ) {
              // On a clean wrapper exit the stream is complete, so a PID printed
              // without a trailing newline (no match above) still resolves here.
              if (!windowsPidResolved && exited) {
                const trailing = parseWindowsBackgroundPid(
                  windowsStdoutBuffer,
                  false
                );
                if (trailing !== null) {
                  windowsInnerPid = trailing;
                  windowsPidResolved = true;
                }
              }
              resolve();
              return;
            }
            setTimeout(poll, 25);
          };
          poll();
        });

        // Check for spawn errors
        if (spawnError !== null) {
          throw new MetaError(
            `Background process failed to start: ${spawnError}`,
            { errorMessage: spawnError, path: outputFile }
          );
        }

        // Determine the correct PID to return
        // On Windows: use inner PID from Start-Process output
        // On Unix: use subprocess.pid directly
        const actualPid =
          process.platform === 'win32' && windowsInnerPid
            ? windowsInnerPid
            : subprocess.pid;

        // Check if process exited during startup
        if (exitCode !== null || exitSignal !== null) {
          // Get output file diagnostics
          let outputFileExists = false;
          let outputFileSize = 0;
          if (outputFile) {
            try {
              const stats = fs.statSync(outputFile);
              outputFileExists = true;
              outputFileSize = stats.size;
            } catch {
              // File doesn't exist
            }
          }

          // Platform-specific exit code handling
          if (process.platform === 'win32') {
            // On Windows: exit 0 means Start-Process succeeded (process launched)
            // We can't know if the inner command succeeded - treat as "running"
            if (exitCode === 0) {
              if (!windowsInnerPid) {
                // Can't return subprocess.pid - it's the outer PowerShell wrapper which has exited
                logError(
                  '[Tool] Windows background process started but failed to capture inner PID',
                  {
                    pid: subprocess.pid,
                    path: outputFile,
                  }
                );
              }
              return {
                pid: windowsInnerPid, // null if capture failed
                isComplete: false, // We don't know if inner command completed
                isBackground: true,
                outputFile,
                startedAt,
              };
            }
            // Non-zero = Start-Process itself failed (rare)
            logWarn('[Tool] Windows Start-Process failed', {
              pid: subprocess.pid,
              exitCode: exitCode ?? undefined,
              signal: exitSignal ?? undefined,
              path: outputFile,
              found: outputFileExists,
              size: outputFileSize,
            });
            throw new MetaError(
              `Windows Start-Process failed (code: ${exitCode}, signal: ${exitSignal})`,
              {
                pid: subprocess.pid,
                exitCode: exitCode ?? undefined,
                signal: exitSignal ?? undefined,
                path: outputFile,
              }
            );
          } else {
            // Unix: exit code IS from the actual command
            // Exit 0 means command succeeded quickly - not an error
            if (exitCode === 0) {
              logInfo('[Tool] Background process completed quickly', {
                pid: actualPid,
                exitCode: exitCode ?? undefined,
                path: outputFile,
                found: outputFileExists,
                size: outputFileSize,
              });
              return {
                pid: actualPid,
                isComplete: true,
                isBackground: true,
                outputFile,
                startedAt,
                exitCode,
              };
            }

            // Non-zero exit - log diagnostics for debugging
            logWarn('[Tool] Background process exited during startup', {
              pid: actualPid,
              exitCode: exitCode ?? undefined,
              signal: exitSignal ?? undefined,
              path: outputFile,
              found: outputFileExists,
              size: outputFileSize,
            });

            return {
              pid: actualPid,
              isComplete: true,
              isBackground: true,
              outputFile,
              startedAt,
              exitCode,
              ...(exitSignal ? { signal: exitSignal } : {}),
            };
          }
        }

        // Process still running after 200ms - success
        return {
          pid: actualPid,
          isComplete: false,
          isBackground: true,
          outputFile,
          startedAt,
        };
      }

      // Flag to track if we've already resolved/rejected the promise
      let isPromiseSettled = false;

      const handleOutput = (data: string | Buffer) => {
        if (subprocess.pid) {
          ShellExecutor.scrubAndUpdateOutput({ data, processInfo, caller });
          events.onProcessOutput(subprocess.pid, processInfo.combinedOutput);
        }
      };

      // We can safely set up event listeners now since we have the subprocess.
      // Only Unix background spawns ignore stdout, and they returned above.
      subprocess.stdout?.on('data', handleOutput);
      subprocess.stderr.on('data', handleOutput);

      return new Promise<ExecuteResult>((resolve, reject) => {
        subprocess.on('error', (error) => {
          if (!isPromiseSettled) {
            isPromiseSettled = true;
            reject(new Error(error.message));
          }
        });

        // Helper function to resolve the promise if it hasn't been settled yet
        const resolveIfNotSettled = (isProcessComplete: boolean) => {
          if (!isPromiseSettled && subprocess.pid) {
            isPromiseSettled = true;

            events.onProcessStart(subprocess.pid);

            resolve({
              pid: subprocess.pid,
              isComplete: isProcessComplete,
            });
          }
        };

        subprocess.on('exit', (code, signal) => {
          if (subprocess.pid) {
            // Unregister process from tracker
            if (toolId) {
              processTracker.unregisterProcess(toolId, subprocess.pid);
            }

            // Calculate duration
            const durationMs = processInfo.completedAt
              ? processInfo.completedAt - processInfo.createdAt
              : Date.now() - processInfo.createdAt;

            // 🔴 process exit - log info for code 0, warning for non-zero
            if (code === 0) {
              // Process exited successfully
            } else {
              logWarn('[Tool] Process exited with non-zero code', {
                pid: subprocess.pid,
                exitCode: code ?? undefined,
                signal: signal ?? undefined,
                durationMs,
              });
            }

            // Set completion timestamp
            if (processInfo) {
              processInfo.completedAt = Date.now();
            }

            events.onProcessExit(subprocess.pid, code, signal);

            // Resolve the promise if it hasn't been settled yet
            resolveIfNotSettled(true);
          }
        });

        // Wait a small amount of time for the process to start.
        setTimeout(() => {
          resolveIfNotSettled(false);
        }, 250);
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * Scrub secrets from process output and update the process info
   */
  private static scrubAndUpdateOutput({
    data,
    processInfo,
    caller = CallToolCaller.AGENT,
  }: {
    data: string | Buffer;
    processInfo: ProcessInfo;
    caller?: CallToolCaller;
  }): ProcessInfo {
    const strData = Buffer.isBuffer(data) ? data.toString() : data;

    // Skip scrubbing for File API caller to avoid false positives when reading files
    if (caller === CallToolCaller.FILE_API) {
      processInfo.combinedOutput += strData;
      return processInfo;
    }

    try {
      const latestLinesJoined = processInfo.secretScrubbingWindow.join('\n');
      const linesToScrub = latestLinesJoined + strData;
      const scrubbedLines = scrubSecrets(linesToScrub);

      if (processInfo.combinedOutput.length >= latestLinesJoined.length) {
        processInfo.combinedOutput =
          processInfo.combinedOutput.slice(0, -latestLinesJoined.length) +
          scrubbedLines;
      } else {
        processInfo.combinedOutput = scrubbedLines;
      }

      processInfo.secretScrubbingWindow = linesToScrub.split('\n');
      if (
        processInfo.secretScrubbingWindow.length > SECRET_SCRUBBING_WINDOW_SIZE
      ) {
        processInfo.secretScrubbingWindow =
          processInfo.secretScrubbingWindow.slice(
            -SECRET_SCRUBBING_WINDOW_SIZE
          );
      }
    } catch (error) {
      // 🟠 scrubbing failure - log warning with error
      logWarn('[Tool] Secret scrubbing failed', {
        error: error instanceof Error ? error.message : String(error),
      });

      // Fall back to just appending the raw data
      processInfo.combinedOutput += strData;

      // Just keep new lines
      processInfo.secretScrubbingWindow = strData.split('\n');

      if (
        processInfo.secretScrubbingWindow.length > SECRET_SCRUBBING_WINDOW_SIZE
      ) {
        processInfo.secretScrubbingWindow =
          processInfo.secretScrubbingWindow.slice(
            -SECRET_SCRUBBING_WINDOW_SIZE
          );
      }
    }

    return processInfo;
  }
}
