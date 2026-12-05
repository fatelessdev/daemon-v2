import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { ToolExecutionErrorType } from '@factory/common/session';
import {
  EXECUTE_TIMEOUT_LONGER_JOBS,
  EXECUTE_TIMEOUT_MAX_SECONDS,
} from '@factory/droid-core/tools/definitions/cli/constants';
import { REPL_RESULT_MAX_BYTES } from '@factory/droid-core/tools/definitions/cli/script';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { MODEL_RESULT_BUDGET_BYTES } from '@factory/droid-core/tools/utils/constants';
import { boundFile } from '@factory/droid-core/tools/utils/large-output';
import { SandboxOperationType } from '@factory/droid-sdk-core/protocol/droid';
import {
  SessionOrigin,
  SessionPlatform,
} from '@factory/droid-sdk-core/protocol/session';
import { SandboxMode } from '@factory/droid-sdk-core/protocol/settings';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import { toolResultErrorMessage } from '@factory/utils/messages';
import {
  extractExecutableInvocations,
  getSimpleDroidCliWords,
  normalizeCommandExecutables,
  resolveShellSearchDisplayOverride,
} from '@factory/utils/shell';

import { isInSideChat } from '@/agent/turnContext';
import { getClientRequestAttribution } from '@/api/config';
import {
  findDroidCommand,
  inProcessCommandFailure,
} from '@/droid-commands/runner';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { areMissionsHidden } from '@/feature-flags/service';
import { isFusionHelperSession } from '@/models/fusionSidekick';
import {
  getAgentRuntimeScope,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import {
  isHackbotAirgapSession,
  wrapAirgapShellCommand,
} from '@/sandbox/hackbotAirgap';
import { consumeDeniedDomains } from '@/sandbox/SandboxPermissionPrompt';
import {
  deliverBackgroundExecuteCompletion,
  describeBackgroundLifetime,
  getBackgroundExecuteKeepAliveMaxMs,
} from '@/services/backgroundExecuteWakes';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import { TOOL_EXECUTION_HEARTBEAT_INTERVAL_MS } from '@/services/constants';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  BackgroundExecuteStoppedBy,
  ProcessExitReason,
  UpdateStop,
} from '@/services/enums';
import { getExecuteShellSearchDialect } from '@/services/ExecRuntimeConfigService';
import { isSingleTurnHostSession } from '@/services/mission/sessionTags';
import {
  getSandboxService,
  type SandboxService,
} from '@/services/SandboxService';
import { sessionConfigService } from '@/services/SessionConfigService';
import { sourceSessionEnv } from '@/services/sessionEnv';
import { getSessionService } from '@/services/SessionService';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import { getTerminalService } from '@/services/TerminalService';
import type { TerminalExitStatus } from '@/services/TerminalService/types';
import type { BackgroundExecuteOutcome } from '@/services/types';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import { buildSessionCommandEnv } from '@/tools/executors/client/sessionCommandEnv';
import { reviewGitOperations } from '@/tools/executors/client/shell/command-hooks';
import { findShieldBypass } from '@/tools/executors/client/shell/git-scope-planner';
import {
  detectInteractiveWaitFromOutput,
  detectPreflightInteractiveCommand,
  formatInteractiveCommandBlockedMessage,
  formatInteractiveWaitMessage,
} from '@/tools/executors/client/shell/non-interactive-command-guard';
import { ShellExecutor } from '@/tools/executors/client/shell/shell-executor';
import {
  describeShieldDenials,
  openShieldMailbox,
} from '@/tools/executors/client/shell/shield-hooks';
import type { ShieldMailbox } from '@/tools/executors/client/shell/types';
import { trackGitOperations } from '@/tools/executors/client/trackGitOperations';
import { getToolSessionTags } from '@/tools/executors/client/utils/protectedWritePath';
import {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
  CommandEnvEntry,
} from '@/tools/types';
import { findAutomationDirCheckout } from '@/utils/automationFileProtection';
import {
  AUTOMATION_DIR_CHECKOUT_LLM_ERROR,
  AUTOMATION_DIR_CHECKOUT_USER_ERROR,
} from '@/utils/constants';
import { ExitStage } from '@/utils/enums';
import {
  detectPowerShellBashisms,
  detectPowerShellOutputError,
  formatBashismError,
} from '@/utils/powershell-bashism-detector';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import { getLastNLines } from '@/utils/text-utils';
import { throttle } from '@/utils/throttle';
import { resolveWindowsPowerShellExecutable } from '@/utils/windowsShell';

import type {
  ExecuteCliResult,
  ExecuteCliWithBackgroundParams,
} from '@factory/droid-core/tools/definitions/cli/schema';
import type { ToolStreamingUpdate } from '@factory/droid-sdk-core/protocol/droid';

// Foreground agent-browser commands can wedge indefinitely (e.g. a page never
// loads or the browser session never becomes ready), silently stalling the
// worker. Cap their timeout so a stuck command surfaces a deterministic
// timeout error instead of hanging. Background (fireAndForget) invocations are
// intentionally exempt.
const AGENT_BROWSER_FOREGROUND_TIMEOUT_SECONDS = 10 * 60;
// Longer timeouts from a subagent are almost always milliseconds passed as
// seconds; refused in a Fusion helper session.
const SUBAGENT_MAX_EXECUTE_TIMEOUT_SECONDS = 60 * 60;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Routes the command's commits and pushes through Droid-Shield's Git hooks,
 * or returns undefined when Shield does not review this command.
 */
async function openCommandShield(
  dependencies: CliClientToolDependencies,
  command: string,
  background: boolean
): Promise<ShieldMailbox | undefined> {
  if (!dependencies.droidShieldEnabled) return undefined;
  // Background execution is reviewed only when Shield 2.0 is enabled.
  if (background && !(await getFlag(FactoryFeatureFlags.DroidShield20))) {
    return undefined;
  }
  const bypass = findShieldBypass(command);
  if (bypass) {
    throw new MetaError(
      `Droid-Shield reviews commits and pushes in Git hooks, which ${bypass} would skip, so the command has been blocked. Run it without that option, or run it yourself outside Droid.`,
      { reason: bypass }
    );
  }
  const sandbox = getSandboxService();
  return await openShieldMailbox(
    (scopes, signal) =>
      reviewGitOperations(
        scopes,
        {
          fullCommand: command,
          toolCallId: dependencies.toolCallId,
          sessionId: dependencies.sessionId,
          requestPermissionFn: dependencies.requestPermissionFn,
        },
        signal
      ),
    (location) => !sandbox.checkFileAccess(location, SandboxOperationType.Read)
  );
}

/**
 * The names of every variable the command is given, each once: the entries
 * Execute spawns it with, and, inside a per-command sandbox, the variables
 * the sandbox sets for the command, which the session's parts could
 * otherwise reassign.
 */
function commandEnvNames(
  sandboxService: SandboxService,
  sandboxed: boolean,
  entries: readonly string[]
): string[] {
  return [
    ...new Set([
      ...(sandboxed ? sandboxService.getWrappedCommandEnvNames() : []),
      ...entries,
    ]),
  ];
}

/**
 * How a program receives an exited command's output: inline when the text
 * fits the per-call cap beside the exit's own strings (`signal`, a kept
 * `outputFile`), which the cap counts too, otherwise as the file holding it,
 * which the program Reads in slices. The cap holds for the text the program
 * receives: bytes no UTF-8 decoder accepts become three-byte replacement
 * characters, so a file under the cap can decode to text over it; `read` may
 * already know the text is past the cap. `outputBytes` is the size of the
 * snapshot that decided: the stat's when its size alone refused, otherwise
 * the read's, which a descendant still writing can have grown past the stat.
 */
async function programOutput(
  exit: Omit<ExecuteCliResult, 'output' | 'outputBytes'>,
  file: { path: string; bytes: number },
  read: () => Promise<{ text: string | undefined; bytes: number }>
): Promise<ExecuteCliResult> {
  const room =
    REPL_RESULT_MAX_BYTES -
    Object.values(exit).reduce<number>(
      (bytes, field) =>
        typeof field === 'string' ? bytes + Buffer.byteLength(field) : bytes,
      0
    );
  if (file.bytes > room) {
    return { ...exit, outputBytes: file.bytes, outputFile: file.path };
  }
  const { text, bytes } = await read();
  if (text === undefined || Buffer.byteLength(text) > room) {
    return { ...exit, outputBytes: bytes, outputFile: file.path };
  }
  return { ...exit, output: text };
}

/**
 * Returns an Execute keep-alive emitter throttled to one heartbeat per
 * interval. The daemon refreshes the session's inactivity timer and the
 * machine's activity clock on every session notification, so a command that
 * prints nothing still keeps both fresh, and a parent watching this session
 * as a subagent sees that it is still alive.
 */
function createExecuteHeartbeat({
  sessionId,
  toolUseId,
  maxDurationMs = Infinity,
  isDetached,
}: {
  sessionId: string | undefined;
  toolUseId: string | undefined;
  /**
   * Stops detached heartbeats this long after the command started. A held
   * turn waiting on the command has no keep-alive budget, so its heartbeats
   * continue.
   */
  maxDurationMs?: number;
  /**
   * Read at each heartbeat; see
   * ToolExecutionHeartbeatNotificationSchema.detached.
   */
  isDetached?: () => boolean;
}): () => void {
  // Monotonic, like the exec completion watchdog that reads these heartbeats:
  // a backward wall-clock correction must not suppress them.
  const startedAt = performance.now();
  let lastHeartbeatAt = startedAt;
  return () => {
    const now = performance.now();
    if (now - lastHeartbeatAt < TOOL_EXECUTION_HEARTBEAT_INTERVAL_MS) return;
    const detached = isDetached?.() ?? false;
    if (detached && now - startedAt > maxDurationMs) return;
    if (!sessionId || !toolUseId) return;
    // In a shared-process daemon, closing a session disposes its runtime scope
    // but not its background exit watchers, and a disposed scope's event bus
    // throws on every emit.
    if (getAgentRuntimeScope()?.isActive === false) return;
    lastHeartbeatAt = now;
    agentEventBus.emit(AgentEvent.ToolExecutionHeartbeat, {
      toolUseId,
      toolName: 'Execute',
      sessionId,
      ...(detached && { detached: true }),
    });
  };
}

function setCancellableLongTimeout(
  callback: () => void,
  delayMs: number
): () => void {
  let remainingMs = delayMs;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  const scheduleNext = (): void => {
    const nextDelayMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
    remainingMs -= nextDelayMs;
    timeoutHandle = setTimeout(() => {
      if (remainingMs > 0) {
        scheduleNext();
        return;
      }
      callback();
    }, nextDelayMs);
  };

  scheduleNext();
  return () => {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  };
}

function isAgentBrowserCommand(command: string): boolean {
  // Only treat `agent-browser` as the executable token: at the start of the
  // command or after a shell separator (newline ; && || | & ( ), allowing
  // optional leading env-var assignments (e.g. `FOO=bar agent-browser`). This
  // avoids clamping unrelated commands like `echo agent-browser`.
  return /(?:^|[\n;&|(]|&&|\|\|)\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*agent-browser(?=\s|$)/.test(
    command
  );
}

const HEADLESS_MISSION_COMMAND_PATTERN =
  /(?:^|[\n;&|()])\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:[^\s;&|()]+[\\/])?droid(?:-(?:dev|local))?(?:\.exe)?\s+exec(?=\s|$)(?=(?:(?:\\\r?\n)|[^\n;&|()])*\s--mission(?=\s|=|$))/;
function isHeadlessMissionCommand(command: string): boolean {
  return (
    HEADLESS_MISSION_COMMAND_PATTERN.test(command) ||
    extractExecutableInvocations(normalizeCommandExecutables(command), {
      dequoteArguments: false,
    }).some((invocation) => HEADLESS_MISSION_COMMAND_PATTERN.test(invocation))
  );
}

function formatHeadlessMissionGuidance(
  dependencies: CliClientToolDependencies
): string {
  const executionContext = dependencies.sessionExecutionContext;
  const surface = executionContext
    ? executionContext.sessionSource?.platform
    : getSessionService().getCurrentSessionOrigin();
  const prefix =
    'Do not try to launch a mission through Execute or another shell wrapper.';
  if (areMissionsHidden()) {
    return `${prefix} Missions are turned off for this organization. Inform the user that Missions are not available.`;
  }

  switch (surface) {
    case SessionOrigin.CliTui:
    case SessionPlatform.Tui:
      return `${prefix} Inform the user that missions must be entered manually by running \`/missions\` in the interactive Droid CLI.`;
    case SessionPlatform.Desktop:
    case SessionPlatform.Web:
      return `${prefix} Inform the user that missions must be entered manually by opening Mission Control or selecting Mission mode from the chat input in the current app.`;
    case SessionPlatform.Slack:
      return `${prefix} Missions cannot be entered from Slack. Inform the user that they need to switch to an official interactive entry point: run \`/missions\` in the Droid CLI, or open Mission Control or select Mission mode from the chat input in the desktop or web app.`;
    default:
      return `${prefix} Inform the user that missions must be entered manually through an official interactive entry point: run \`/missions\` in the Droid CLI, or open Mission Control or select Mission mode from the chat input in the desktop or web app.`;
  }
}

/** What the model-facing result says around the command's bounded output. */
interface ResultFrame {
  before: string;
  after: string;
  /** Shown in place of empty output. */
  emptyBody: string;
  isError: boolean;
  errorType: ToolExecutionErrorType;
  /** The command failed: its output is scanned for hints and a direct caller gets an error. */
  failure: boolean;
  /** A search command's exit 1 that reads as "no matches" when the output is blank. */
  noMatchesCandidate: boolean;
}

/** How a command ended, which decides the text around its output. */
interface CommandEnd {
  command: string;
  result: TerminalExitStatus;
  /** Given for a command killed at its deadline. */
  timedOut?: { timeout: number; timeoutCap: number };
  autoStoppedMessage: string | null;
  /** What the sandbox or Droid-Shield denied while the command ran, a note each. */
  denials: readonly string[];
}

/** A background command as its launch left it. */
interface BackgroundLaunch {
  pid: number | null;
  outputFile?: string;
  /** The command ended within the launch. */
  isComplete?: boolean;
  startedAtMs: number;
  outcome: BackgroundExecuteOutcome;
}

type ExecuteResult = string | ExecuteCliResult | ToolStreamingUpdate;

/**
 * The refusal of a shell call to a droid command that runs in-process, so its
 * confirmation and typed result stay on the one path the tool takes.
 */
async function inProcessCommandRefusal(
  command: string
): Promise<DraftToolFeedback<ExecuteResult> | undefined> {
  const words = getSimpleDroidCliWords(command);
  const droidCommand = words && (await findDroidCommand(words));
  if (!droidCommand) return undefined;
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.InvalidParameterLLMError,
    llmError: JSON.stringify(inProcessCommandFailure(droidCommand)),
    userError: `droid ${droidCommand.name} runs as a tool, not through Execute`,
  };
}

export class ExecuteCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ExecuteResult,
  ToolStreamingUpdate,
  ExecuteCliWithBackgroundParams
> {
  private static detectGitAuthFailure(
    command: string,
    output: string
  ): string | null {
    if (!/\bgit\b/.test(command)) {
      return null;
    }

    const lowerOutput = output.toLowerCase();
    const authFailurePatterns = [
      'permission denied',
      'could not read username',
      'could not read password',
      'host key verification failed',
      'fatal: authentication failed',
      'no such identity',
      'repository not found',
      'could not resolve host',
      'ssh_exchange_identification',
      'kex_exchange_identification',
      'connection refused',
      'connection timed out',
      'the requested url returned error: 403',
      'the requested url returned error: 401',
      'terminal prompts disabled',
    ];

    if (authFailurePatterns.some((p) => lowerOutput.includes(p))) {
      return 'Git authentication failed. The user may need to configure SSH keys or a credential helper. Interactive prompts are disabled in Droid to prevent TUI corruption.';
    }

    return null;
  }

  private static detectTtyFailure(output: string): string | null {
    const lowerOutput = output.toLowerCase();
    const ttyFailurePatterns = [
      'input is not from a terminal',
      'output is not to a terminal',
      'not a terminal',
      'no tty present',
      'not a tty',
      'inappropriate ioctl for device',
      'must be run from a terminal',
      'requires a terminal',
      'terminal not fully functional',
      'cannot open terminal',
      'failed to initialize terminal',
      'terminal is not interactive',
      'stdin is not a terminal',
      'stdout is not a terminal',
      'the input device is not a tty',
    ];

    if (ttyFailurePatterns.some((p) => lowerOutput.includes(p))) {
      return 'This command requires an interactive terminal (TTY) which is not available in Droid. Use non-interactive alternatives instead (e.g., use "cat" instead of "less", write files with "tee" or redirect operators instead of editors).';
    }

    return null;
  }

  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: ExecuteCliWithBackgroundParams
  ): AsyncGenerator<DraftToolFeedback<ExecuteResult, ToolStreamingUpdate>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const { command, timeout = 60, fireAndForget = false } = parameters;

    if (isHeadlessMissionCommand(command)) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: formatHeadlessMissionGuidance(dependencies),
        userError: 'Headless mission launch blocked',
      };
      return;
    }

    const refusal = await inProcessCommandRefusal(command);
    if (refusal) {
      yield refusal;
      return;
    }

    // Hard command rejection (blocked commands / hard denylist). executeTool
    // already rejects blocked commands before hooks run, but PreToolUse hooks
    // can rewrite the command via updatedInput afterward, so this executor is
    // the authoritative last gate before anything is spawned.
    const blockedMessage =
      sessionConfigService.getBlockedCommandMessage(command);
    if (blockedMessage) {
      // Breadcrumb + dedicated counter mirror the pre-hook gate in
      // executeTool; the two never fire for the same call. No command or
      // pattern content is recorded (CMEK policy).
      logInfo('[Tool] Command blocked by blocklist');
      CustomerMetrics.addToCounter(MetricName.COMMAND_BLOCKED, 1, {
        [AttributeName.TOOL_NAME]: 'Execute',
      });
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: blockedMessage,
        userError: 'Command blocked by policy',
      };
      return;
    }

    // Security check for dangerous commands
    const dangerousPatterns = [
      /^rm\s+-rf\s+\/\s*$/, // rm -rf /
      /^rm\s+-rf\s+\/\*/, // rm -rf /*
      /^rm\s+-rf\s+~\s*$/, // rm -rf ~
      /^rm\s+-rf\s+~\//, // rm -rf ~/
      /^rm\s+-rf\s+\$HOME/, // rm -rf $HOME
      /:\(\)\{\s*:\|\s*:\s*&\s*\};/, // Fork bomb
      />\s*\/dev\/sda/, // Direct write to disk
      /dd\s+if=\/dev\/zero\s+of=\/dev/, // DD to system devices
    ];

    const trimmedCommand = command.trim();
    for (const pattern of dangerousPatterns) {
      if (pattern.test(trimmedCommand)) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: `Dangerous command detected: "${command}". This command could cause irreversible damage to the system.`,
          userError: 'Command blocked for safety reasons',
        };
        return;
      }
    }

    const automationDirCheckout = findAutomationDirCheckout(
      command,
      dependencies.workingDirectoryFullPath ?? getAgentWorkingDirectory()
    );
    if (automationDirCheckout !== undefined) {
      // Counted like the blocklist gate above so the rate at which agents
      // attempt in-scaffold checkouts is visible without reading tool
      // results (which are user content and never logged).
      CustomerMetrics.addToCounter(MetricName.COMMAND_BLOCKED, 1, {
        [AttributeName.TOOL_NAME]: 'Execute',
        [AttributeName.COMMAND_BLOCK_REASON]: 'automation_dir_checkout',
      });
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: `Refused \`${automationDirCheckout}\`: ${AUTOMATION_DIR_CHECKOUT_LLM_ERROR}`,
        userError: AUTOMATION_DIR_CHECKOUT_USER_ERROR,
      };
      return;
    }

    if (
      !fireAndForget &&
      timeout > SUBAGENT_MAX_EXECUTE_TIMEOUT_SECONDS &&
      isFusionHelperSession(getSessionService())
    ) {
      const hours = Math.round((timeout / 3600) * 10) / 10;
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: `Command not run: Execute \`timeout\` is in seconds, so ${timeout} means ${hours} hours, over the ${SUBAGENT_MAX_EXECUTE_TIMEOUT_SECONDS}-second limit. Use a short timeout, or start a long job with \`fireAndForget\` as your working rules describe.`,
        userError: 'Execute timeout over the subagent limit',
      };
      return;
    }

    // Block commands that require an interactive terminal (TTY).
    // These would hang indefinitely since stdin is ignored and TERM=dumb.
    const interactiveMatch = detectPreflightInteractiveCommand(trimmedCommand);
    if (interactiveMatch) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: formatInteractiveCommandBlockedMessage(interactiveMatch),
        userError: `Interactive command blocked: ${interactiveMatch.desc} (${interactiveMatch.executable})`,
      };
      return;
    }

    // Detect Bash/Unix syntax that will fail in PowerShell on Windows.
    // This catches common LLM mistakes like using &&, grep, head, export, etc.
    if (process.platform === 'win32') {
      let isLegacyPowerShell = false;
      try {
        isLegacyPowerShell =
          (await resolveWindowsPowerShellExecutable()) === 'powershell.exe';
      } catch {
        // If resolution fails, assume legacy PowerShell (conservative)
        isLegacyPowerShell = true;
      }

      const bashisms = detectPowerShellBashisms(trimmedCommand, {
        isLegacyPowerShell,
      });
      if (bashisms.length > 0) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: formatBashismError(bashisms),
          userError: 'Command uses Bash syntax incompatible with PowerShell',
        };
        return;
      }
    }

    const sessionEnv = buildSessionCommandEnv({
      ...dependencies,
      sessionTags: getToolSessionTags(dependencies),
    });

    // Additional validation for fire-and-forget commands
    if (fireAndForget) {
      // Whole-string matches also cover nested shell payloads, substitutions,
      // and heredoc bodies fed to a shell, so exemptions stay narrow: a
      // hyphenated flag such as `--eval-every` is not `eval`; /dev/null,
      // /dev/stdout, /dev/stderr, and plain /dev/fd/* and /dev/shm/* paths are
      // not devices. A name ends only at a shell word boundary, and an fd/shm
      // path with `..`, quotes, escapes, or expansions may resolve elsewhere.
      // /dev/tty is not exempt: detached background commands have no
      // controlling terminal.
      const backgroundDangerousPatterns = [
        // A bare -f/-F is allowed only as a whole argument: `-f'r'` is `-fr`.
        {
          pattern: /\brm\b.*-(?![fF](?:\s|$|[;&|]))[rRfF]/,
          desc: 'recursive rm',
        },
        { pattern: /\bsudo\b/, desc: 'sudo elevation' },
        { pattern: /\|.*\bbash\b/, desc: 'piping to bash' },
        { pattern: /\|.*\bsh\b/, desc: 'piping to sh' },
        { pattern: /(?<![\w-])eval(?![\w-])/, desc: 'eval command' },
        {
          pattern:
            />.*\/dev\/(?!(?:null|stdout|stderr)(?=$|[\s;&|<>)'"])|(?:fd|shm)\/(?![^\s;&|<>]*(?:\.\.|[\\'"$`])))/,
          desc: 'writing to devices',
        },
        { pattern: /\bdd\b.*of=\/dev/, desc: 'dd to devices' },
        { pattern: /:\(\)\{.*:\|.*:/, desc: 'fork bomb' },
        { pattern: /\bchmod\b.*-R/, desc: 'recursive chmod' },
        { pattern: /\bchown\b.*-R/, desc: 'recursive chown' },
        { pattern: /\bcurl\b.*\|\s*bash/, desc: 'curl piped to bash' },
        { pattern: /\bwget\b.*-O-.*\|/, desc: 'wget piped' },
      ];

      for (const { pattern, desc } of backgroundDangerousPatterns) {
        if (pattern.test(trimmedCommand)) {
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.InvalidParameterLLMError,
            llmError: `Command "${command}" is not safe to run as background process (contains: ${desc})`,
            userError:
              'This command cannot be run in background mode for safety reasons',
          };
          return;
        }
      }

      // Check for common server commands and provide warnings
      const warningPatterns = [
        {
          pattern: /^npm\s+(run\s+)?dev/,
          warning: 'Dev servers should use appropriate process managers',
        },
        {
          pattern: /^python.*manage\.py\s+runserver/,
          warning: 'Django dev server may need explicit port binding',
        },
        {
          pattern: /^node\s/,
          warning: 'Node processes should handle SIGTERM properly',
        },
      ];

      let warning = '';
      for (const { pattern, warning: msg } of warningPatterns) {
        if (pattern.test(trimmedCommand)) {
          warning = `\nWarning: ${msg}`;
          break;
        }
      }

      // Execute in background
      let bgShield: ShieldMailbox | undefined;
      let launched = false;
      try {
        const cwd = dependencies.workingDirectoryFullPath;
        bgShield = await openCommandShield(dependencies, command, true);
        const bgEnv = [...sessionEnv, ...(bgShield?.env ?? [])];

        const bgSandboxService = getSandboxService();
        // Daemon (Hackbot ADR-0003): bubblewrap replaces SRT and its proxy;
        // the airgap has no network to proxy. The command arrives wrapped, so
        // the launch layer must not wrap it again (sandboxed: false).
        const bgAirgapped = isHackbotAirgapSession();
        const bgSandboxed =
          !bgAirgapped &&
          bgSandboxService.isEnabled() &&
          bgSandboxService.getMode() === SandboxMode.PerCommand;
        const bgCommand = bgAirgapped
          ? wrapAirgapShellCommand(command, cwd)
          : sourceSessionEnv(
              command,
              dependencies.sessionId,
              commandEnvNames(
                bgSandboxService,
                bgSandboxed,
                bgEnv.map(({ name }) => name)
              )
            );

        // Decided once, before the launch: the mark in the command's row, its
        // completion watcher and the promise in its launch text are one
        // decision. The launching session's tags are read here too: a read
        // that fails once the command runs would leave it tracked with no
        // completion watcher. A Script's call has them in its captured context;
        // a call dispatch named no session for has only the current session's.
        const owedTo =
          getFlag(FactoryFeatureFlags.ExecuteBackgroundCompletionWake) &&
          dependencies.sessionId &&
          dependencies.toolCallId
            ? {
                sessionId: dependencies.sessionId,
                toolUseId: dependencies.toolCallId,
                singleTurnHost: isSingleTurnHostSession(
                  dependencies.sessionExecutionContext
                    ? dependencies.sessionExecutionContext.sessionTags
                    : dependencies.sessionId === 'unknown'
                      ? getSessionService().getCurrentSessionTags()
                      : getSessionService().getSessionTags(
                          dependencies.sessionId
                        )
                ),
              }
            : undefined;
        const result = await this.executeBackgroundCommand(
          bgCommand,
          command,
          cwd,
          // As in the foreground: commands that default to the session see
          // it, and droid commands refuse to run outside the tool.
          bgEnv,
          bgShield,
          dependencies.sessionId,
          dependencies.toolCallId,
          bgSandboxed,
          // With the completion wake on, the session is owed the completion
          // if an update of Droid stops the command. Not a Task child or a
          // missions worker: its caller reads only its one turn, so nobody
          // reads a turn that a later load starts.
          owedTo && !owedTo.singleTurnHost
            ? UpdateStop.OwesCompletion
            : undefined
        );
        launched = true;
        // The command is the tool's own input and must not reach telemetry;
        // `filePath` is a generated temp path.
        logInfo('[Tool] Background process started', {
          pid: result.pid,
          path: result.outputFile,
          succeeded: result.isComplete,
        });

        const outputFileInfo = result.outputFile
          ? `\nOutput: ${result.outputFile}`
          : '';
        const pidInfo = result.pid ? `PID: ${result.pid}` : 'PID: unknown';

        // A command that finished during launch returns its result inline, as
        // a foreground command does; only a still-running command needs a
        // completion watcher.
        if (result.isComplete) {
          const { exit, denials } = result.outcome;
          const log = result.outputFile;
          if (!log) {
            throw new MetaError(
              'Background command ended without an output file',
              { pid: result.pid ?? undefined }
            );
          }
          const status: TerminalExitStatus = {
            exitCode: exit.kind === 'code' ? exit.code : null,
            signal: exit.kind === 'signal' ? exit.signal : null,
          };
          const captured = dependencies.programmaticExecution
            ? await boundFile(log, REPL_RESULT_MAX_BYTES, log)
            : undefined;
          const completed = await ExecuteCliExecutor.completedResult(
            {
              command,
              result: status,
              autoStoppedMessage: null,
              denials: [describeShieldDenials(denials)].filter(Boolean),
            },
            log,
            captured && [
              {
                exitCode: status.exitCode,
                pid: result.pid ?? undefined,
                ...(status.signal ? { signal: status.signal } : {}),
                outputFile: log,
              },
              { path: log, bytes: captured.totalBytes },
              async () => ({
                text: captured.cutBytes === 0 ? captured.text : undefined,
                bytes: captured.totalBytes,
              }),
            ]
          );
          yield completed.feedback;
          return;
        }

        if (owedTo && result.pid) {
          const pid = result.pid;
          const { sessionId: parentSessionId, toolUseId: toolCallId } = owedTo;
          // A session read as one turn (a Task child) holds that turn open for this completion and consumes it
          // there; see createSingleTurnOwedExecuteContinuation.
          const asSystemReminder =
            dependencies.programmaticExecution === true ||
            owedTo.singleTurnHost;
          const owedCommand = {
            sessionId: parentSessionId,
            toolUseId: toolCallId,
          };
          const requestAttribution = getClientRequestAttribution();
          backgroundProcessTracker.watchProcessExit(
            pid,
            async (reason: ProcessExitReason) => {
              await deliverBackgroundExecuteCompletion({
                requestAttribution,
                client: getTuiDaemonAdapter(),
                parentSessionId,
                toolCallId,
                summary: String(parameters.summary),
                outputFile: result.outputFile,
                exitStatus: result.outcome.exit,
                denialNote: describeShieldDenials(result.outcome.denials),
                stoppedBy:
                  reason === ProcessExitReason.Killed
                    ? BackgroundExecuteStoppedBy.User
                    : BackgroundExecuteStoppedBy.Process,
                asSystemReminder,
                admit: () =>
                  backgroundProcessTracker.isCompletionOwed(
                    parentSessionId,
                    toolCallId
                  ),
                onAdmitted: () =>
                  backgroundProcessTracker.markOwedCompletionQueued(
                    owedCommand
                  ),
              });
            },
            // The session sits Idle while it waits for this wake. Without a
            // keep-alive the machine looks idle, and an idle update restart,
            // Computer auto-pause, or sandbox expiry kills or freezes the
            // command before the wake is delivered.
            createExecuteHeartbeat({
              sessionId: parentSessionId,
              toolUseId: toolCallId,
              maxDurationMs: getBackgroundExecuteKeepAliveMaxMs(),
              // The call has returned, so this proves only that the command
              // is alive, unless the session's ended turn is held waiting on
              // it: then it is that turn's progress. A turn still running
              // (stuck in a model or tool call) makes its own progress or none.
              isDetached: () =>
                !backgroundProcessTracker.isHeldTurnWaitingOn(owedCommand),
            }),
            {
              ...owedCommand,
              requestAttribution,
              summary: String(parameters.summary ?? ''),
              outputFile: result.outputFile,
              startedAtMs: result.startedAtMs,
            }
          );
        }

        // Shutdown stops only registered commands, and a command whose PID was
        // missed is never registered, so its launch makes no lifetime claim.
        // Nothing would end its review either, so it has none.
        const lifetime = result.pid
          ? ` The command ${describeBackgroundLifetime({ plural: false })}.`
          : '';
        const unreviewed =
          bgShield && !result.pid
            ? ' Droid-Shield does not review its commits and pushes.'
            : '';
        const launchText = `Background process started (${pidInfo})\nCommand: ${command}${outputFileInfo}\nStatus: Running in background${warning}\n\n${
          owedTo && result.pid
            ? `The command's result will be delivered automatically when it finishes.${lifetime}`
            : `Note:${lifetime}${unreviewed} Use 'ps' or 'kill' commands to manage.`
        }`;
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          userValue: launchText,
          value: dependencies.programmaticExecution
            ? {
                output: launchText,
                exitCode: null,
                pid: result.pid ?? undefined,
                outputFile: result.outputFile,
              }
            : launchText,
        };
        return;
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';
        let failure = `Error executing command: ${errorMessage}`;
        if (!launched) {
          void bgShield?.close();
          const outputFile =
            error instanceof MetaError ? error.metadata?.path : undefined;
          failure = `Failed to start background process: ${errorMessage}${outputFile ? `\nOutput: ${outputFile}` : ''}`;
        }
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.ToolInternalError,
          llmError: failure,
          userError: failure,
        };
        return;
      }
    }

    const cwd = dependencies.workingDirectoryFullPath;
    let shield: ShieldMailbox | undefined;
    try {
      shield = await openCommandShield(dependencies, command, false);

      const sandboxService = getSandboxService();
      // Daemon (Hackbot ADR-0003): as for background commands above.
      const airgapped = isHackbotAirgapSession();
      const sandboxed =
        !airgapped &&
        sandboxService.isEnabled() &&
        sandboxService.getMode() === SandboxMode.PerCommand;
      const proxyEnv = sandboxed ? sandboxService.getProxyEnv() : {};
      const sessionCommandEnv: CommandEnvEntry[] = [
        ...Object.entries(proxyEnv).map(([name, value]) => ({ name, value })),
        ...sessionEnv,
        ...(shield?.env ?? []),
      ];
      // A side chat's git reads run with config-driven programs, optional
      // locks, and lazy fetches off; the card and transcript keep the model's
      // command. It runs exactly the command its read-only proof covered, so
      // no session environment part is sourced ahead of it.
      const isSideChat =
        dependencies.sessionExecutionContext?.isSideChat ?? isInSideChat();
      let execCommand: string;
      if (isSideChat) {
        const safeCommand = sessionConfigService.forceSafeGitReads(command);
        if (safeCommand === undefined) {
          throw new MetaError(
            'A side chat cannot run git inside a shell wrapper',
            {
              sessionId: dependencies.sessionId,
              toolCallId: dependencies.toolCallId,
            }
          );
        }
        execCommand = safeCommand;
      } else if (airgapped) {
        execCommand = command;
      } else {
        execCommand = sourceSessionEnv(
          command,
          dependencies.sessionId,
          commandEnvNames(
            sandboxService,
            sandboxed,
            sessionCommandEnv.map(({ name }) => name)
          )
        );
      }

      if (airgapped) execCommand = wrapAirgapShellCommand(execCommand, cwd);

      await getSpaceSyncService().refreshForCommand(command);

      // Clear any stale denied domains before execution so we only
      // capture denials from this specific command.
      consumeDeniedDomains();
      // Input validation already bounds timeout at the general cap, so the
      // min only binds for agent-browser; the cap also picks the advice a
      // timed-out command gets.
      const timeoutCap = isAgentBrowserCommand(command)
        ? AGENT_BROWSER_FOREGROUND_TIMEOUT_SECONDS
        : EXECUTE_TIMEOUT_MAX_SECONDS;
      const commandEnv = isSideChat
        ? [
            ...sessionCommandEnv,
            { name: 'GIT_OPTIONAL_LOCKS', value: '0' },
            { name: 'GIT_NO_LAZY_FETCH', value: '1' },
            // An inherited ripgrep config can add `--pre`, which runs a
            // program on every searched file; an empty path disables it.
            { name: 'RIPGREP_CONFIG_PATH', value: '' },
          ]
        : sessionCommandEnv;
      // Execute command with streaming
      for await (const feedback of this.executeCommandWithStreaming({
        command: execCommand,
        sandboxed,
        commandAsWritten: command,
        timeout: Math.min(timeout, timeoutCap),
        timeoutCap,
        toolId: dependencies.toolCallId,
        abortSignal: dependencies.abortSignal,
        env: commandEnv,
        cwd,
        programmaticExecution: dependencies.programmaticExecution,
        sessionId: dependencies.sessionId,
        shield,
      })) {
        yield feedback;
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';

      const fullErrorMessage = `Error executing command: ${errorMessage}`;

      // Truncate error message if it's too long
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: fullErrorMessage,
        userError: fullErrorMessage,
      };
    } finally {
      await shield?.close();
    }
  }

  private async executeBackgroundCommand(
    command: string,
    commandAsWritten: string,
    cwd: string,
    env: CommandEnvEntry[],
    shield: ShieldMailbox | undefined,
    agentSessionId?: string,
    toolUseId?: string,
    sandboxed?: boolean,
    updateStop?: UpdateStop.OwesCompletion
  ): Promise<BackgroundLaunch> {
    const outcome: BackgroundExecuteOutcome = {
      exit: { kind: 'unknown' },
      // Read when asked: the review adds to it for as long as the command runs.
      get denials() {
        return shield?.denials ?? [];
      },
    };
    const result = await ShellExecutor.execute(
      {
        command,
        commandAsWritten,
        cwd,
        env,
        fireAndForget: true,
        agentSessionId,
        sandboxed,
        // Intentionally omitting toolId to bypass ProcessTracker: background
        // processes outlive the tool call, and BackgroundProcessTracker plus
        // the stop-with-droid watcher own their cleanup
      },
      {
        onProcessOutput: () => {}, // No-op for background processes
        onProcessExit: (_pid, code, signal) => {
          outcome.exit = signal
            ? { kind: 'signal', signal }
            : code !== null
              ? { kind: 'code', code }
              : { kind: 'unknown' };
        },
        onProcessStart: () => {}, // No-op for background processes
      }
    );

    // A Windows launch whose line was not captured has no PID; ShellExecutor
    // has already logged it, and there is nothing to own.
    if (result.pid && !result.isComplete) {
      const { release } = result;
      backgroundProcessTracker.registerProcess({
        pid: result.pid,
        command: commandAsWritten,
        cwd,
        sessionId: agentSessionId,
        outputFile: result.outputFile,
        toolUseId,
        startedAtMs: result.startedAt,
        startToken: result.startToken,
        // The command's Git hooks reach Droid for as long as its PID is
        // tracked. The shell's exit cannot end the review: on Windows that
        // shell is the launcher, which exits while the command runs.
        release: () => {
          release?.();
          void shield?.close();
        },
        updateStop,
      });
    } else {
      // Nothing reports the end of a command that is not tracked.
      await shield?.close();
    }

    return {
      pid: result.pid,
      outputFile: result.outputFile,
      isComplete: result.isComplete,
      startedAtMs: result.startedAt ?? Date.now(),
      outcome,
    };
  }

  private async *executeCommandWithStreaming({
    command,
    sandboxed,
    commandAsWritten,
    timeout,
    timeoutCap,
    toolId,
    abortSignal,
    env,
    cwd,
    programmaticExecution,
    sessionId,
    shield,
  }: {
    /** What the shell runs: the model's command with the session environment sourced ahead of it. */
    command: string;
    sandboxed?: boolean;
    /** The model's command, which the result and its hints describe. */
    commandAsWritten: string;
    timeout: number;
    /** The most this command may be given; reaching it changes the advice. */
    timeoutCap: number;
    toolId?: string;
    abortSignal?: AbortSignal;
    env?: Array<{ name: string; value: string }>;
    cwd?: string;
    programmaticExecution?: true;
    sessionId?: string;
    /** Holds the command inside its Git hooks while Droid-Shield reviews. */
    shield?: ShieldMailbox;
  }): AsyncGenerator<DraftToolFeedback<ExecuteResult, ToolStreamingUpdate>> {
    const terminalService = getTerminalService();

    // Create terminal with toolId for cancellation tracking
    const { terminalId } = await terminalService.create({
      command,
      commandAsWritten,
      cwd: cwd ?? getAgentWorkingDirectory(),
      toolId,
      env,
      agentSessionId: sessionId,
      sandboxed,
    });

    let output = '';
    let hasTimedOut = false;
    let processComplete = false;
    let lastStreamedOutput = '';
    let latestPendingUpdate: DraftToolFeedback<
      ExecuteResult,
      ToolStreamingUpdate
    > | null = null;
    let result: TerminalExitStatus | null = null;
    let autoStoppedMessage: string | null = null;

    const timeoutMs = timeout * 1000;
    const STREAMING_OUTPUT_TAIL_BYTES = 8 * 1024;

    let cancelTimeout: () => void = () => {};
    // Execute keeps its log whenever the model's copy of the output is cut.
    let keepOutputFile = false;
    let finalFeedback: DraftToolFeedback<ExecuteResult, ToolStreamingUpdate>;
    // The terminal and its timer must be released on every exit path,
    // including the initial yield, a rejected read, or an abandoned generator.
    try {
      // Yield initial update with terminalId (ACP uses this to embed terminal)
      yield {
        type: DraftToolFeedbackType.Update,
        value: {
          type: 'status',
          text: '',
          terminalId,
          timestamp: Date.now(),
        } as ToolStreamingUpdate,
      };

      // Create throttled update function (200ms throttle)
      const sendUpdate = throttle((currentOutput: string, tid: string) => {
        if (currentOutput && currentOutput !== lastStreamedOutput) {
          const lastTwoLines = getLastNLines(currentOutput, 2);
          if (lastTwoLines) {
            // Only store the latest update (memory optimization)
            // Include full output for detailed view (Ctrl+O)
            latestPendingUpdate = {
              type: DraftToolFeedbackType.Update,
              value: {
                type: 'status',
                text: lastTwoLines,
                fullOutput: currentOutput,
                terminalId: tid,
                timestamp: Date.now(),
              } as ToolStreamingUpdate,
            };
          }
          lastStreamedOutput = currentOutput;
        }
      }, 200);

      // Set up timeout. The budget counts only observed running time: when the
      // machine suspends (laptop lid close) or the process tree is frozen, both
      // wall and monotonic clocks keep advancing, so a plain timer would fire
      // immediately on wake and kill a command that never got to run.
      // Gaps between observations that are far larger than the poll cadence
      // can only come from suspension or a stalled event loop, so each
      // observation contributes at most MAX_OBSERVED_GAP_MS to the budget.
      // A Droid-Shield review holding the command in a Git hook is not the
      // command's time either, as it was not when Shield reviewed before the
      // command started.
      const MAX_OBSERVED_GAP_MS = 2_500;
      let accountedElapsedMs = 0;
      let lastObservedAt = Date.now();
      const recordObservedRunTime = (): void => {
        const now = Date.now();
        if (!shield?.holding) {
          // Clamp below at 0 because the e2e clock harness can move Date backward.
          accountedElapsedMs += Math.min(
            Math.max(now - lastObservedAt, 0),
            MAX_OBSERVED_GAP_MS
          );
        }
        lastObservedAt = now;
      };
      const armTimeout = (delayMs: number): void => {
        cancelTimeout = setCancellableLongTimeout(async () => {
          recordObservedRunTime();
          if (processComplete) {
            return;
          }
          const remainingMs = timeoutMs - accountedElapsedMs;
          if (remainingMs > 0) {
            // The wall-clock deadline passed while suspended: the command has
            // observed less running time than its budget, so re-arm for the
            // remainder instead of timing out. Slice the re-arm so a stalled
            // poll loop cannot stretch the effective timeout: each callback
            // charges at most MAX_OBSERVED_GAP_MS, so waiting longer than that
            // between callbacks would let the budget drain arbitrarily slowly.
            armTimeout(Math.min(remainingMs, MAX_OBSERVED_GAP_MS));
            return;
          }
          hasTimedOut = true;
          logInfo('[Tool] Timeout reached, killing process', {
            terminalId,
            timeout,
          });
          await terminalService.kill(terminalId);
        }, delayMs);
      };
      armTimeout(timeoutMs);

      // Subscribe once, rather than attaching a new exit waiter on every poll.
      // Output still polls periodically; process exit wakes that poll early.
      let wakeOutputPoll: (() => void) | undefined;
      const exitPromise = terminalService.waitForExit(terminalId);
      void exitPromise.then(
        (exitStatus) => {
          result = exitStatus;
          processComplete = true;
          wakeOutputPoll?.();
        },
        (error: unknown) => {
          // Host terminals can reject the notification while output polling
          // remains available. Do not log potentially sensitive host messages.
          logWarn(
            '[Tool] Exit notification failed; continuing output polling',
            {
              terminalId,
              errorName: error instanceof Error ? error.name : 'UnknownError',
            }
          );
        }
      );

      const waitForExitAfterKill = async () => {
        try {
          return await exitPromise;
        } catch {
          return await terminalService.waitForExit(terminalId).catch(() => ({
            exitCode: null,
            signal: 'SIGTERM',
          }));
        }
      };

      const waitForOutputPoll = (): Promise<void> =>
        new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = (): void => {
            clearTimeout(timer);
            abortSignal?.removeEventListener('abort', finish);
            wakeOutputPoll = undefined;
            resolve();
          };
          timer = setTimeout(finish, 50);
          wakeOutputPoll = finish;
          abortSignal?.addEventListener('abort', finish, { once: true });
          if (abortSignal?.aborted) finish();
        });

      // Poll for output while waiting for exit
      let wasAborted = false;
      const emitHeartbeat = createExecuteHeartbeat({
        sessionId,
        toolUseId: toolId,
      });
      while (!processComplete && !hasTimedOut && !wasAborted) {
        // Check abort signal
        if (abortSignal?.aborted) {
          wasAborted = true;
          break;
        }

        const outputResult = await terminalService.getOutput(terminalId, {
          tailBytes: STREAMING_OUTPUT_TAIL_BYTES,
        });
        output = outputResult.output;
        sendUpdate(output, terminalId);
        emitHeartbeat();
        recordObservedRunTime();

        if (outputResult.exitStatus) {
          processComplete = true;
          result = outputResult.exitStatus;
        } else if (!processComplete) {
          const interactiveWaitMatch = detectInteractiveWaitFromOutput(output);
          if (interactiveWaitMatch) {
            autoStoppedMessage =
              formatInteractiveWaitMessage(interactiveWaitMatch);
            processComplete = true;
            logInfo('[Tool] Interactive wait detected, killing process', {
              terminalId,
              reason: interactiveWaitMatch.desc,
            });
            await terminalService.kill(terminalId);
            result = await waitForExitAfterKill();
          }
        }

        // Yield pending update if available
        if (latestPendingUpdate) {
          yield latestPendingUpdate;
          latestPendingUpdate = null;
        }

        if (!processComplete && !hasTimedOut && !wasAborted) {
          await waitForOutputPoll();
        }
      }

      cancelTimeout();
      sendUpdate.flush();

      // Kill process if aborted
      if (wasAborted) {
        logInfo('[Tool] Abort signal received, killing process', {
          terminalId,
        });
        await terminalService.kill(terminalId);
        // An exit records the cancellation without the exit status: the
        // command may outlive this process, ended by the exit's courier.
        result =
          (await getShutdownCoordinator().withinExitStage(
            ExitStage.Trigger,
            waitForExitAfterKill()
          )) ?? null;
      }

      // Yield any remaining update
      if (latestPendingUpdate) {
        yield latestPendingUpdate;
      }

      // Preserve the raw terminal tail and exit status separately from the
      // model-facing result and diagnostics. Clients can render the terminal
      // without parsing the final tool result or starting the command again.
      const terminalOutput = await terminalService
        .getOutput(terminalId, { tailBytes: STREAMING_OUTPUT_TAIL_BYTES })
        .catch((error: unknown) => {
          // A display-only read must not change the command result.
          logWarn('[Tool] Failed to read display output', {
            cause: error,
            terminalId,
          });
          return undefined;
        });
      result =
        result ??
        terminalOutput?.exitStatus ??
        ({
          exitCode: null,
          signal: hasTimedOut ? 'TIMEOUT' : 'SIGTERM',
        } as const);
      yield {
        type: DraftToolFeedbackType.Update,
        value: {
          type: 'status',
          text: '',
          terminalId,
          ...(terminalOutput && { fullOutput: terminalOutput.output }),
          exitCode: result.exitCode ?? null,
          signal: result.signal ?? null,
        } satisfies ToolStreamingUpdate,
      };

      // Count waits for owned descendants to detach or finish. Snapshot after
      // that grace so their final output is not lost when release removes it.
      const stoppedProcesses =
        programmaticExecution && !hasTimedOut
          ? await terminalService.countLeftoverProcesses(terminalId)
          : 0;
      const log = await terminalService.getOutputFile(terminalId);
      // Denials are read once the process has ended, on every exit path:
      // otherwise a timed-out command's denial is dropped, or picked up by
      // another Execute running at the same time.
      const deniedDomains = consumeDeniedDomains();
      const completed = await ExecuteCliExecutor.completedResult(
        {
          command: commandAsWritten,
          result,
          ...(hasTimedOut ? { timedOut: { timeout, timeoutCap } } : {}),
          autoStoppedMessage,
          denials: [
            deniedDomains.length > 0
              ? `Sandbox: network access was denied to: ${deniedDomains.join(', ')}`
              : '',
            describeShieldDenials(shield?.denials ?? []),
          ].filter(Boolean),
        },
        log.path,
        programmaticExecution
          ? [
              // A program reads the deadline as one more way the process
              // ended, with the output captured before the kill; a rejection
              // would discard that output along with every sibling in
              // Promise.all.
              hasTimedOut
                ? { exitCode: null, signal: 'TIMEOUT' }
                : {
                    exitCode: result.exitCode ?? null,
                    ...(result.signal ? { signal: result.signal } : {}),
                    ...(stoppedProcesses > 0 ? { stoppedProcesses } : {}),
                  },
              log,
              async () => {
                const whole = await terminalService.getOutput(terminalId);
                return { text: whole.output, bytes: whole.bytes };
              },
            ]
          : undefined
      );
      output = completed.output;
      keepOutputFile = completed.keepLog;
      if (!hasTimedOut && !autoStoppedMessage && result.exitCode === 0) {
        // Track git operations for customer telemetry
        void trackGitOperations(
          commandAsWritten,
          output,
          sessionId,
          cwd ?? getAgentWorkingDirectory()
        );
      }
      finalFeedback = completed.feedback;
    } finally {
      cancelTimeout();
      await terminalService.release(terminalId, { keepOutputFile });
    }

    yield finalFeedback;
  }

  /**
   * The result of a command that has ended, with its output read from the
   * log at `logPath`. `program` is what `programOutput` takes, given for a
   * program caller.
   */
  private static async completedResult(
    end: CommandEnd,
    logPath: string,
    program: Parameters<typeof programOutput> | undefined
  ): Promise<{
    feedback: DraftToolFeedback<ExecuteResult, ToolStreamingUpdate>;
    /** The command's output as the direct result shows it. */
    output: string;
    /** Whether the result leaves output for its reader to find in the log. */
    keepLog: boolean;
  }> {
    // The frame around the output comes out of the output's budget, as does
    // the envelope an error is stored under, so the direct result is within
    // MODEL_RESULT_BUDGET_BYTES as composed and is never cut a second time
    // downstream. The budget is reserved for the frame that carries output:
    // `hasOutput` only adds the separator before the body and changes
    // neither `isError` nor `failure`, so a body that fits beside that
    // frame fits beside the no-output frame too. The frame composed with
    // the body is then chosen from the snapshot that supplied the body,
    // never from an earlier size of the log.
    const budgetFrame = ExecuteCliExecutor.resultFrame(end, true);
    const boundLog = (hintBytes: number) =>
      boundFile(
        logPath,
        MODEL_RESULT_BUDGET_BYTES -
          Buffer.byteLength(budgetFrame.before) -
          Buffer.byteLength(budgetFrame.after) -
          (budgetFrame.isError || budgetFrame.failure
            ? Buffer.byteLength(toolResultErrorMessage(''))
            : 0) -
          hintBytes,
        logPath
      );
    let bounded = await boundLog(0);
    let hints = '';
    if (budgetFrame.failure) {
      hints = ExecuteCliExecutor.failureHints(end.command, bounded.text);
      if (hints) bounded = await boundLog(Buffer.byteLength(hints));
    }
    const programValue = program && (await programOutput(...program));
    return {
      feedback: ExecuteCliExecutor.composeResult({
        frame: ExecuteCliExecutor.resultFrame(end, bounded.totalBytes > 0),
        output: bounded.text,
        hints,
        programValue,
      }),
      output: bounded.text,
      // A program handed the file Reads it in slices.
      keepLog:
        bounded.cutBytes > 0 ||
        (programValue !== undefined && 'outputBytes' in programValue),
    };
  }

  /**
   * The text around a command's output in the model-facing result, decided
   * before the output is read so its bytes can come out of the budget.
   */
  private static resultFrame(end: CommandEnd, hasOutput: boolean): ResultFrame {
    const { result, timedOut } = end;
    const denialNote = end.denials.map((note) => `\n\n${note}`).join('');
    // A denial is policy, not a process outcome, so it stays an error for
    // the program caller too, and an exit status of 0 does not hide it.
    const denied = denialNote !== '';
    const base = {
      emptyBody: '',
      isError: denied,
      errorType: ToolExecutionErrorType.ToolInternalError,
      failure: false,
      noMatchesCandidate: false,
    };
    if (timedOut) {
      // A killed command did not finish, so a direct call reports an error;
      // a program caller still reads it as data with signal TIMEOUT.
      return {
        ...base,
        before: `Command timed out after ${timedOut.timeout} seconds${timedOut.timeout >= timedOut.timeoutCap ? ` and was killed; ${EXECUTE_TIMEOUT_LONGER_JOBS}.` : ' and was killed. Consider increasing the timeout or using fireAndForget: true for long-running commands.'}${hasOutput ? '\n\nPartial output before timeout:\n' : ''}`,
        after: denialNote,
        failure: true,
      };
    }
    // Always append exit code for transparency
    const after = `${denialNote}${
      result.exitCode !== null
        ? `\n\n[Process exited with code ${result.exitCode}]`
        : ''
    }`;
    if (end.autoStoppedMessage) {
      return {
        ...base,
        before: hasOutput
          ? `${end.autoStoppedMessage}\n`
          : end.autoStoppedMessage,
        after,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
      };
    }
    if (result.exitCode === 0) {
      return {
        ...base,
        before: '',
        after,
        emptyBody: denied
          ? 'Command produced no output'
          : 'Command completed successfully',
      };
    }
    if (result.signal === 'SIGPIPE' || result.exitCode === 141) {
      return {
        ...base,
        before: '',
        after,
        emptyBody: 'Command terminated early due to SIGPIPE (exit code 141)',
      };
    }
    let errorMsg: string;
    if (result.signal) {
      errorMsg = `Command terminated by signal: ${result.signal}`;
    } else if (result.exitCode === 127) {
      errorMsg = `Command not found. The command or program may not be installed or not in PATH.`;
    } else if (result.exitCode === 126) {
      errorMsg = `Command not executable. Check file permissions.`;
    } else {
      errorMsg = `Command failed (exit code: ${result.exitCode})`;
    }
    return {
      ...base,
      before: hasOutput ? `${errorMsg}\n` : errorMsg,
      after,
      failure: true,
      // rg/grep exit 1 with no output means "no matches"; reporting it as a
      // failure sends models into retry loops.
      noMatchesCandidate:
        result.exitCode === 1 &&
        resolveShellSearchDisplayOverride({
          command: end.command,
          resultText: `Command failed (exit code: 1)\n\n[Process exited with code 1]`,
          isError: true,
          dialect: getExecuteShellSearchDialect(),
        })?.isError === false,
    };
  }

  /** Actionable guidance for a failing command, read from its bounded output. */
  private static failureHints(command: string, output: string): string {
    return [
      ExecuteCliExecutor.detectGitAuthFailure(command, output),
      ExecuteCliExecutor.detectTtyFailure(output),
      // Safety net for bash-isms that slipped past pre-execution detection.
      process.platform === 'win32' ? detectPowerShellOutputError(output) : null,
    ]
      .filter((hint): hint is string => hint !== null)
      .map((hint) => `\n\n${hint}`)
      .join('');
  }

  private static composeResult(params: {
    frame: ResultFrame;
    output: string;
    hints: string;
    programValue: ExecuteCliResult | undefined;
  }): DraftToolFeedback<ExecuteResult, ToolStreamingUpdate> {
    const { frame, output } = params;
    const noMatches = frame.noMatchesCandidate && !output.trim();
    const text = noMatches
      ? `No matches found${frame.after}`
      : `${frame.before}${output || frame.emptyBody}${params.hints}${frame.after}`;
    if (frame.isError || (frame.failure && !noMatches)) {
      return {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: frame.errorType,
        llmError: text,
        userError: text,
        // A program still receives a process's exit as its result: a
        // rejection would discard it along with every sibling in Promise.all.
        // Auto-stops and sandbox denials stay rejections.
        ...(params.programValue && !frame.isError
          ? { value: params.programValue }
          : {}),
      };
    }
    if (params.programValue) {
      // The program reads the exit code as data, so the captured output
      // travels alone. The user still sees the direct call's text.
      return {
        type: DraftToolFeedbackType.Result,
        isError: false as const,
        value: params.programValue,
        userValue: text,
      };
    }
    return {
      type: DraftToolFeedbackType.Result,
      isError: false as const,
      value: text,
    };
  }
}
