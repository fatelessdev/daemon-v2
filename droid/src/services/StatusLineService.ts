import { spawn } from 'child_process';
import { StringDecoder } from 'string_decoder';

import { StatusLineConfig } from '@factory/common/cli';
import { logException, logInfo, logWarn } from '@factory/logging';
import { isRouterModel } from '@factory/utils/llm';

import { getTuiModelConfig } from '@/models/config';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
import { StatusLineFailureReason } from '@/services/enums';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  StatusLineContext,
  StatusLineContextUsage,
  StatusLineDisplay,
  StatusLineFailure,
  StatusLineProbeOutcome,
  StatusLineRunResult,
  StatusLineRuntimeSnapshot,
} from '@/services/types';
import { SYSTEM_PROMPT_TOKENS } from '@/utils/constants';
import { computeContextPercentage } from '@/utils/contextUsage';

const THROTTLE_MS = 300;
const COMMAND_TIMEOUT_MS = 5000;

/**
 * Cap on captured stdout/stderr per run. The renderer wraps to at most three
 * terminal rows and the probe report truncates well below this, so anything
 * beyond it is unreachable output that a streaming command would otherwise
 * pile up every few seconds for the whole session.
 */
const MAX_CAPTURED_CHARS = 8192;

/** Widest a single character gets in UTF-8. */
const MAX_UTF8_BYTES_PER_CHAR = 4;

function buildContextUsage(
  lastTokenUsage: number | null,
  tokenLimit: number
): StatusLineContextUsage | null {
  if (lastTokenUsage === null || lastTokenUsage <= 0) {
    return null;
  }

  const { adjustedUsage, adjustedLimit, percentage, display } =
    computeContextPercentage({
      lastTokenUsage,
      tokenLimit,
      systemPromptTokens: SYSTEM_PROMPT_TOKENS,
    });

  return {
    last_call_compaction_tokens: lastTokenUsage,
    token_limit: tokenLimit,
    adjusted_tokens: adjustedUsage,
    adjusted_limit: adjustedLimit,
    percentage,
    display,
  };
}

/**
 * Stand-in context for probes, which run in a session-less process and so
 * cannot read live session state. Values are representative rather than real:
 * the point is to exercise the command against a well-formed payload under the
 * real budget, not to reproduce a specific session.
 */
function buildProbeContext(): StatusLineContext {
  const cwd = getAgentWorkingDirectory();
  const tokenLimit = 250_000;
  const lastTokenUsage = 50_000;

  return {
    session_id: 'statusline-probe',
    transcript_path: '',
    session_settings_path: '',
    cwd,
    workspace: { current_dir: cwd },
    model: {
      id: 'statusline-probe-model',
      display_name: 'Probe',
      reasoning_effort: 'medium',
    },
    context: buildContextUsage(lastTokenUsage, tokenLimit),
    version: process.env.CLI_VERSION || 'unknown',
  };
}

export class StatusLineService {
  constructor(
    now: () => number = () => Date.now(),
    spawnCommand: typeof spawn = spawn
  ) {
    this.now = now;
    this.spawnCommand = spawnCommand;
  }

  private readonly now: () => number;

  private readonly spawnCommand: typeof spawn;

  private lastExecutionTime = 0;

  private pendingExecution: Promise<StatusLineDisplay | null> | null = null;

  private pendingSnapshotKey: string | null = null;

  private queuedExecution: Promise<StatusLineDisplay | null> | null = null;

  private queuedSnapshot: StatusLineRuntimeSnapshot | null = null;

  private cachedResult: StatusLineDisplay | null = null;

  private cachedSnapshotKey: string | null = null;

  private lastLoggedFailure: StatusLineFailure | null = null;

  async execute(
    snapshot: StatusLineRuntimeSnapshot
  ): Promise<StatusLineDisplay | null> {
    // Folder trust gate (CLI-897): statusLine commands come from merged
    // settings, which can pick up a new (untrusted) project after a
    // mid-session cwd change; suppress execution until the folder is trusted.
    if (getFolderTrustService().isTrustGateActive()) {
      return null;
    }

    const config = getSettingsService().getStatusLine();
    if (!config) {
      return null;
    }

    const snapshotKey = this.buildSnapshotKey(snapshot, config);
    const now = this.now();
    if (
      now - this.lastExecutionTime < THROTTLE_MS &&
      snapshotKey === this.cachedSnapshotKey
    ) {
      return this.cachedResult;
    }

    if (this.pendingExecution) {
      if (snapshotKey === this.pendingSnapshotKey) {
        return this.pendingExecution;
      }
      this.queuedSnapshot = snapshot;
      this.queuedExecution ??= this.pendingExecution.then(() =>
        this.executeQueuedSnapshot()
      );
      return this.queuedExecution;
    }

    return this.startExecution(config, snapshot, snapshotKey);
  }

  private async startExecution(
    config: StatusLineConfig,
    snapshot: StatusLineRuntimeSnapshot,
    snapshotKey: string
  ): Promise<StatusLineDisplay | null> {
    this.lastExecutionTime = this.now();
    this.cachedSnapshotKey = snapshotKey;
    this.pendingExecution = this.runCommand(
      config,
      this.buildContext(snapshot)
    ).then((result) => this.toDisplay(result));
    this.pendingSnapshotKey = snapshotKey;

    try {
      this.cachedResult = await this.pendingExecution;
      return this.cachedResult;
    } finally {
      this.pendingExecution = null;
      this.pendingSnapshotKey = null;
    }
  }

  private async executeQueuedSnapshot(): Promise<StatusLineDisplay | null> {
    const snapshot = this.queuedSnapshot;
    this.queuedExecution = null;
    this.queuedSnapshot = null;

    if (!snapshot) {
      return this.cachedResult;
    }

    const config = getSettingsService().getStatusLine();
    if (!config) {
      return null;
    }

    // Re-key against the config as it stands now, since this run has been
    // waiting and the wait is long enough to span a repair.
    return this.startExecution(
      config,
      snapshot,
      this.buildSnapshotKey(snapshot, config)
    );
  }

  /**
   * Run the configured command once under the same budget the renderer uses
   * and report everything about the run.
   *
   * Bypasses the throttle and result cache so the caller measures the command
   * rather than inheriting a cached answer. Runs against a representative
   * context because probes happen in a session-less process.
   */
  async probe(): Promise<StatusLineProbeOutcome> {
    const config = getSettingsService().getStatusLine();
    if (!config) {
      return { kind: 'notConfigured' };
    }

    // execute() gates on isTrustGateActive(), which is inert here: it requires
    // an interactive prompt surface, and a probe is a one-shot process that has
    // none. Without this the probe would become a way to run an untrusted
    // project's statusLine command, and the setup prompt tells the agent to run
    // it. A non-interactive caller cannot ask, so it refuses.
    const trust = getFolderTrustService();
    if (trust.needsTrustDecision()) {
      return { kind: 'untrustedFolder', trustRoot: trust.getTrustRoot() };
    }

    return {
      kind: 'ran',
      result: await this.runCommand(config, buildProbeContext()),
    };
  }

  /**
   * Collapse a run into something renderable. Every failure mode has to reach
   * the caller as a distinct failure rather than as absent output, which is
   * how "no statusline configured" renders.
   */
  private toDisplay(result: StatusLineRunResult): StatusLineDisplay {
    const { timedOut, exitCode, durationMs, spawnError } = result;
    const stdout = result.stdout.trim();

    if (spawnError) {
      return this.toFailure({
        reason: StatusLineFailureReason.SpawnError,
        durationMs,
      });
    }

    if (timedOut) {
      // The command never observes this deadline, so a slow command looks
      // healthy when run by hand and only fails here.
      return this.toFailure({
        reason: StatusLineFailureReason.Timeout,
        durationMs,
      });
    }

    if (exitCode !== 0) {
      return this.toFailure({
        reason: StatusLineFailureReason.ExitCode,
        exitCode: exitCode ?? undefined,
        durationMs,
      });
    }

    if (!stdout) {
      return this.toFailure({
        reason: StatusLineFailureReason.EmptyOutput,
        exitCode: exitCode ?? undefined,
        durationMs,
      });
    }

    this.lastLoggedFailure = null;
    return { kind: 'text', text: stdout };
  }

  /**
   * Build a failure display, recording it at most once per episode.
   *
   * A broken command re-runs every few seconds for the life of the session, so
   * logging every attempt would bury the signal and flood telemetry. Recovery,
   * or a change in how the command fails, resets the guard so a relapse is
   * still recorded. `logWarnOnce` cannot express that: it dedupes for the life
   * of the process, which would hide every relapse after the first.
   */
  private toFailure({
    reason,
    exitCode,
    durationMs,
  }: Omit<StatusLineFailure, 'budgetMs'>): StatusLineDisplay {
    const failure: StatusLineFailure = {
      reason,
      exitCode,
      durationMs,
      budgetMs: COMMAND_TIMEOUT_MS,
    };

    if (
      this.lastLoggedFailure?.reason !== reason ||
      this.lastLoggedFailure.exitCode !== exitCode
    ) {
      this.lastLoggedFailure = failure;
      logWarn('[StatusLine] Command failed', {
        reason,
        exitCode,
        durationMs,
        timeout: COMMAND_TIMEOUT_MS,
      });
    }

    return { kind: 'failure', failure };
  }

  private runCommand(
    config: StatusLineConfig,
    context: StatusLineContext
  ): Promise<StatusLineRunResult> {
    return new Promise((resolve) => {
      const startedAt = this.now();

      const isWindows = process.platform === 'win32';
      const shell = isWindows ? 'cmd.exe' : 'sh';
      const shellArgs = isWindows
        ? ['/c', config.command]
        : ['-c', config.command];

      const child = this.spawnCommand(shell, shellArgs, {
        // The context reports this directory to the command, so the command has
        // to actually run there. Otherwise a script using git or a relative path
        // reads one directory and is told about another.
        cwd: context.cwd,
        env: stripWholeProcessSandboxBridgeEnv({
          ...process.env,
          FACTORY_PROJECT_DIR: context.cwd,
        }),
        timeout: COMMAND_TIMEOUT_MS,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      let timeoutId: NodeJS.Timeout | null = null;

      // Each stream needs its own decoder: a character can straddle two
      // chunks, and only a streaming decoder holds the leading bytes back
      // until the rest arrives. Decoding chunks independently turns any such
      // character into replacement characters.
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');

      // A command that streams output re-runs every few seconds for the life
      // of the session, so anything past what can be rendered or reported is
      // dropped at the source rather than accumulated and sliced later.
      const append = (
        buffer: string,
        chunk: Buffer,
        decoder: StringDecoder
      ): string => {
        const remaining = MAX_CAPTURED_CHARS - buffer.length;
        if (remaining <= 0) {
          return buffer;
        }

        // Bound the decode so one enormous chunk cannot allocate a string far
        // larger than what is kept. UTF-8 spends at most 4 bytes per
        // character, and the decoder can hold back at most 3 more from a
        // character split at the window's edge, so this always yields the
        // `remaining` characters needed to fill the buffer. Once it is full
        // every later chunk returns above, so the bytes this window drops can
        // never corrupt a subsequent decode.
        const window = Math.min(
          chunk.length,
          remaining * MAX_UTF8_BYTES_PER_CHAR + 3
        );
        const decoded = decoder.write(chunk.subarray(0, window));
        return buffer + decoded.slice(0, remaining);
      };

      const settle = (
        result: Omit<StatusLineRunResult, 'durationMs' | 'budgetMs'>
      ) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        resolve({
          ...result,
          durationMs: this.now() - startedAt,
          budgetMs: COMMAND_TIMEOUT_MS,
        });
      };

      timeoutId = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore kill errors
        }
        settle({ timedOut: true, exitCode: null, stdout, stderr });
      }, COMMAND_TIMEOUT_MS);

      child.stdout.on('data', (data: Buffer) => {
        stdout = append(stdout, data, stdoutDecoder);
      });

      child.stderr.on('data', (data: Buffer) => {
        stderr = append(stderr, data, stderrDecoder);
      });

      child.on('close', (code) => {
        settle({ timedOut: false, exitCode: code, stdout, stderr });
      });

      child.on('error', (error) => {
        logException(error, '[StatusLine] Command execution failed');
        settle({
          timedOut: false,
          exitCode: null,
          stdout,
          stderr,
          spawnError: error.message,
        });
      });

      // Handle stdin errors (e.g., EPIPE when command exits without reading)
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') {
          logException(error, '[StatusLine] Stdin error');
        }
      });

      // Write context as JSON to stdin
      child.stdin.write(JSON.stringify(context));
      child.stdin.end();
    });
  }

  private buildContext(snapshot: StatusLineRuntimeSnapshot): StatusLineContext {
    const sessionService = getSessionService();
    const settingsService = getSettingsService();

    // Session-scoped, not global default; must show the user's
    // literal choice ("Auto Model"), not the routed concrete pick.
    const modelId = sessionService.getDisplayModel();
    const reasoningEffort = sessionService.getReasoningEffort();
    const modelConfig = getTuiModelConfig(modelId);

    const sessionId = sessionService.getCurrentSessionId() || '';
    const transcriptPath = sessionService.getSessionTranscriptPath() || '';
    const sessionSettingsPath =
      sessionService.getCurrentSessionSettingsPath() || '';
    const cwd = snapshot.cwd ?? getAgentWorkingDirectory();

    // Read effective Auto Model directly to avoid sessionService.getModel()
    // warning on every status refresh for unprimed Auto Model sessions.
    const effectiveFactoryRouter =
      sessionService.getEffectiveFactoryRouterModel();
    const tokenLimit = settingsService.getCompactionTokenLimitForModel(
      isRouterModel(modelId) && effectiveFactoryRouter
        ? effectiveFactoryRouter.modelId
        : modelId
    );

    return {
      session_id: sessionId,
      transcript_path: transcriptPath,
      session_settings_path: sessionSettingsPath,
      cwd,
      workspace: {
        current_dir: cwd,
      },
      model: {
        id: modelId,
        display_name: modelConfig.shortDisplayName || modelConfig.displayName,
        reasoning_effort: reasoningEffort,
      },
      context: buildContextUsage(snapshot.lastTokenUsage, tokenLimit),
      version: process.env.CLI_VERSION || 'unknown',
    };
  }

  private buildSnapshotKey(
    snapshot: StatusLineRuntimeSnapshot,
    config: StatusLineConfig
  ): string {
    const sessionService = getSessionService();
    const cwd = snapshot.cwd ?? getAgentWorkingDirectory();
    return JSON.stringify({
      // The command is an input to the output, so a repair has to read as a
      // different run. Sharing a key with the command it replaced would let
      // the throttle and the in-flight de-dupe answer with the failure the
      // repair just fixed, and the caller stops asking once it sees a result.
      config,
      sessionId: sessionService.getCurrentSessionId(),
      // Mirror the rendered fields above; reading getModel here would
      // re-render on every Auto Model → concrete re-resolution.
      model: sessionService.getDisplayModel(),
      reasoningEffort: sessionService.getReasoningEffort(),
      cwd,
      tokens: snapshot.lastTokenUsage,
      pr: snapshot.prState,
    });
  }

  clearCache(): void {
    this.cachedResult = null;
    this.lastExecutionTime = 0;
    this.cachedSnapshotKey = null;
    this.lastLoggedFailure = null;
    this.pendingSnapshotKey = null;
    this.queuedExecution = null;
    this.queuedSnapshot = null;
  }
}

let statusLineServiceInstance: StatusLineService | null = null;

export function getStatusLineService(): StatusLineService {
  if (!statusLineServiceInstance) {
    statusLineServiceInstance = new StatusLineService();
    logInfo('[StatusLineService] Initialized');
  }
  return statusLineServiceInstance;
}
