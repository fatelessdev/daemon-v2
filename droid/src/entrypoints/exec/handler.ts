import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';

import chalk from 'chalk';

import { SESSION_TAG_MISSION_ORCHESTRATOR } from '@factory/common/session';
import { DroidMode } from '@factory/common/shared';
import { droidApi } from '@factory/droid-core/api/droid';
import { LLMError } from '@factory/droid-core/llms/errors';
import { storeAgentReadinessReportRemoteTool } from '@factory/droid-core/tools/definitions';
import { SYSTEM_REMINDER_START } from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  AutonomyMode,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import {
  AuthenticationError,
  isFetchError,
  MetaError,
} from '@factory/logging/errors';
import { StartupPhase } from '@factory/logging/tracing/startup';
import {
  fetchFeatureFlags,
  waitForFeatureFlagsRefresh,
} from '@factory/runtime/feature-flags';
import {
  cleanupWorktree,
  isWorktreeBranchUnavailableError,
  isWorktreeDirDeprecatedError,
  resolveCliWorktreesRoot,
  setupCliWorktree,
} from '@factory/runtime/git';
import { ensureExecSessionTag } from '@factory/utils/session';

import { getAuthErrorMessage } from '@/commands/authHelpers';
import { READINESS_REPORT_COMMAND_NAME } from '@/commands/constants';
import { resolveDeferredPromptFromRawText } from '@/commands/deferredPromptResolution';
import { OutputFormat } from '@/commands/enums';
import { readinessReportCommand } from '@/commands/readiness-report';
import { markReadinessToolsLoaded } from '@/commands/readinessTools';
import {
  createExecAllowedToolIdsProvider,
  resolveToolSelection,
} from '@/commands/resolveToolSelection';
import { ToolSelectionResult, ExecCommandOptions } from '@/commands/types';
import { getSessionController } from '@/controllers/SessionController';
import { resolveModelOptions } from '@/entrypoints/exec/assertValidOptions';
import { STREAM_JSONRPC_IGNORED_FLAGS } from '@/entrypoints/exec/constants';
import { startExecMcpInitialization } from '@/entrypoints/exec/mcpStartup';
import { buildOneShotJsonRpcOptions } from '@/entrypoints/exec/oneShotJsonRpcOptions';
import {
  AgentEvent,
  subscribeToMultipleAgentEvents,
} from '@/events/AgentEventBus';
import {
  buildExecFailureSummary,
  buildExecSummaryFromResult,
} from '@/exec/exec-summary';
import { runRenderlessExec } from '@/exec/renderlessExecRunner';
import {
  buildExecEventsFromAssistantMessage,
  buildExecEventsFromToolMessage,
} from '@/exec/streamJsonEventHelpers';
import type {
  ExecEvent,
  ExecRunResult,
  ExecSummary,
  ExecUsage,
} from '@/exec/types';
import { areMissionsHidden } from '@/feature-flags/service';
import { resolveSessionSystemPrompt } from '@/hooks/buildSystemMessageBlocks';
import { MISSION_EXEC_SYSTEM_PROMPT } from '@/hooks/constants';
import { getExecSystemPrompt } from '@/hooks/systemPrompt';
import {
  getI18n,
  getWorktreeBranchUnavailableMessage,
  getWorktreeDirDeprecationMessage,
} from '@/i18n';
import { getDefaultModelId } from '@/models/availability';
import {
  getModelDefaultReasoningEffort,
  getTuiModelConfig,
} from '@/models/config';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { getOrchestratorSystemPrompt } from '@/services/mission/prompts';
import { initModel } from '@/services/modelInit';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { ensureTaskInvocationStoreExists } from '@/services/task-invocations/taskInvocationStore';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { commandWrapper, markErrorReported } from '@/utils/command-wrapper';
import { exitWithCodeSync } from '@/utils/exitWithCode';
import { resolveActiveSessionModel } from '@/utils/modelResolution';
import { safeStdoutWrite } from '@/utils/safeStdoutWrite';
import {
  changeSessionWorkingDirectory,
  rescopeSettingsAfterCwdChange,
} from '@/utils/sessionCwd';
import { getForkSessionTitle } from '@/utils/sessionFork';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import {
  markStartupReady,
  runBlockingStartupPhase,
} from '@/utils/startupLatency';
import {
  buildToolCatalogResponse,
  buildToolCatalogEntries,
  getRegisteredTools,
} from '@/utils/toolCatalog';
import { ToolCategory } from '@/utils/toolCatalog/enums';

import type { MissionModelSettings } from '@factory/common/settings';
import type { WorktreeSessionInfo } from '@factory/runtime/git';

/**
 * Helper functions to write directly to stdout/stderr, bypassing console patch.
 * In exec mode, console.log/error/warn are patched to write to ~/.factory/logs/console.log,
 * so we must use process.stdout/stderr.write directly for user-facing output.
 */
function writeStdout(message: string): void {
  safeStdoutWrite(`${message}\n`);
}

function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

function isStdinPiped(): boolean {
  // Check if stdin is not a TTY (meaning it's piped or redirected)
  return !process.stdin.isTTY;
}

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];

    process.stdin.on('data', (chunk) => {
      chunks.push(chunk);
    });

    process.stdin.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf-8'));
    });

    process.stdin.on('error', (err) => {
      reject(err);
    });
  });
}

/**
 * Prompt-input failures happen before the run's own error reporting is set up,
 * so the message must reach stderr here or the command exits 1 silently.
 */
function failPromptInput(userMessage: string, error: MetaError): never {
  writeStderr(chalk.red(userMessage));
  throw markErrorReported(error);
}

async function readFilePrompt(filePath: string): Promise<string> {
  const t = getI18n().t;
  try {
    const resolvedPath = path.resolve(filePath);
    const content = await fs.readFile(resolvedPath, 'utf-8');
    if (!content.trim()) {
      failPromptInput(
        t('commands:exec.promptFileEmpty', { path: filePath }),
        new MetaError('File is empty:', { path: filePath })
      );
    }
    return content;
  } catch (error) {
    if (error instanceof MetaError) throw error;
    const errorCode = (error as NodeJS.ErrnoException).code;
    if (errorCode === 'ENOENT') {
      failPromptInput(
        t('commands:exec.promptFileNotFound', { path: filePath }),
        new MetaError('File not found:', { path: filePath })
      );
    }
    if (errorCode === 'EACCES') {
      failPromptInput(
        t('commands:exec.promptFilePermissionDenied', { path: filePath }),
        new MetaError('Permission denied reading file:', { path: filePath })
      );
    }
    failPromptInput(
      t('commands:exec.promptFileUnreadable', {
        path: filePath,
        message: error instanceof Error ? error.message : String(error),
      }),
      new MetaError('Error reading file', { path: filePath, cause: error })
    );
  }
}

/**
 * Get token usage from the current session and convert to ExecUsage format.
 * Uses snake_case naming for compatibility with Claude Code and OpenAI Codex CLI conventions.
 */
function getExecUsage(): ExecUsage {
  const sessionService = getSessionService();
  // Inclusive of child sessions, matching the stream-jsonrpc turn-completion
  // payload: subagent tokens are billed to this run either way.
  const tokenUsage = sessionService.getInclusiveTokenUsage();
  const ttftMs = sessionService.getMeanTimeToFirstTokenMs();
  return {
    input_tokens: tokenUsage.inputTokens,
    output_tokens: tokenUsage.outputTokens,
    cache_read_input_tokens: tokenUsage.cacheReadTokens,
    cache_creation_input_tokens: tokenUsage.cacheCreationTokens,
    factory_credits: tokenUsage.factoryCredits ?? 0,
    thinking_tokens: tokenUsage.thinkingTokens,
    ...(ttftMs !== undefined ? { ttft_ms: ttftMs } : {}),
  };
}

/**
 * Get zero usage for error cases where no tokens were consumed.
 */
function getZeroUsage(): ExecUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    factory_credits: 0,
    thinking_tokens: 0,
  };
}

function printSuccessOutput(
  result: ExecRunResult,
  durationMs: number,
  outputFormat?: OutputFormat
): void {
  const usage = getExecUsage();

  if (outputFormat === OutputFormat.Json) {
    const output: ExecSummary = buildExecSummaryFromResult(
      result,
      durationMs,
      usage
    );
    writeStdout(JSON.stringify(output));
    return;
  }
  if (
    outputFormat === OutputFormat.StreamJson ||
    outputFormat === OutputFormat.Debug
  ) {
    // Emit a final completion event with the result
    const completionEvent: ExecEvent = {
      type: 'completion',
      finalText: result.finalText,
      numTurns: result.numTurns,
      durationMs,
      session_id: result.sessionId,
      timestamp: Date.now(),
      usage,
    };
    safeStdoutWrite(`${JSON.stringify(completionEvent)}\n`);
    return;
  }
  writeStdout(result.finalText);
}

function getUserFacingError(err: unknown): string {
  if (err instanceof AuthenticationError) {
    return getAuthErrorMessage();
  }
  if (isWorktreeDirDeprecatedError(err)) {
    return getWorktreeDirDeprecationMessage();
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (isWorktreeBranchUnavailableError(err)) {
    return getWorktreeBranchUnavailableMessage(msg);
  }
  if (/not authenticated/i.test(msg) || /FACTORY_API_KEY/i.test(msg)) {
    return getAuthErrorMessage();
  }
  return msg;
}

function formatUncaughtExecError(error: unknown): string {
  return chalk.red(
    getI18n().t('commands:exec.errorDuringExecution', {
      message: getUserFacingError(error),
    })
  );
}

function warnIgnoredStreamJsonRpcFlags(options: ExecCommandOptions): void {
  const ignoredFlags = STREAM_JSONRPC_IGNORED_FLAGS.filter(({ isSet }) =>
    isSet(options)
  ).map(({ flag }) => flag);
  if (ignoredFlags.length === 0) return;
  writeStderr(
    chalk.yellow(
      getI18n().t('commands:assertValidOptions.streamJsonRpcIgnoredFlags', {
        flags: ignoredFlags.join(', '),
      })
    )
  );
}

async function resolvePromptArg(
  promptArg: string | undefined,
  options: ExecCommandOptions
): Promise<string> {
  const t = getI18n().t;

  // Validate mutual exclusivity: can't have both file input and prompt argument
  if (options.file && promptArg) {
    const errorMsg = t('commands:exec.cannotSpecifyBothFileAndPrompt');
    writeStderr(chalk.red(errorMsg));
    throw markErrorReported(new MetaError(errorMsg));
  }

  // Priority order: --file flag > piped stdin > direct argument

  // 1. File input via -f/--file flag (highest priority)
  if (options.file) {
    return readFilePrompt(options.file);
  }

  // 2. Automatic stdin detection (piped or redirected)
  if (!promptArg && isStdinPiped()) {
    let stdinPrompt: string;
    try {
      stdinPrompt = await readStdin();
    } catch (error) {
      const errorMessage = getUserFacingError(error);
      failPromptInput(
        t('commands:exec.promptStdinUnreadable', { message: errorMessage }),
        new MetaError('Error reading stdin', { errorMessage })
      );
    }
    if (!stdinPrompt.trim()) {
      failPromptInput(
        t('commands:exec.promptStdinEmpty'),
        new MetaError('Error reading stdin', {
          errorMessage: 'Empty input from stdin',
        })
      );
    }
    return stdinPrompt;
  }

  // 3. Direct prompt argument
  if (promptArg) {
    // Reject the old '-' syntax with helpful migration message
    if (promptArg === '-') {
      const migrationMessage = t('commands:exec.dashSyntaxDeprecated');
      writeStderr(chalk.red(migrationMessage));
      throw markErrorReported(new MetaError(migrationMessage));
    }
    return promptArg;
  }

  // No input provided
  const errorMsg = t('commands:exec.noPromptProvided');

  writeStderr(chalk.red(errorMsg));
  throw markErrorReported(new MetaError(errorMsg));
}

/**
 * Rejects `--mission` before any session or worktree exists when the
 * `hide_missions` gate is on. A disk snapshot's background refresh is joined,
 * so a gate the organization just enabled is not missed. A failed flag
 * refresh falls back to the cached or default value, which leaves Missions
 * available.
 */
async function assertMissionsAvailable(): Promise<void> {
  await fetchFeatureFlags()
    .then(() => waitForFeatureFlagsRefresh())
    .catch((error) => {
      logWarn('[Exec] Failed to refresh feature flags before --mission', {
        cause: error,
      });
    });
  if (!areMissionsHidden()) return;
  const errorMsg = getI18n().t('commands:exec.missionsHidden');
  writeStderr(chalk.red(errorMsg));
  throw markErrorReported(new MetaError(errorMsg));
}

/**
 * Defers --worktree warmup until the execution directory is selected.
 * initModel captures getAgentWorkingDirectory() for both the cache and hook
 * subprocess; scoped agents use their logical cwd, not process-global chdir.
 */
function startModelWarmupInWorkingDirectory(options: ExecCommandOptions): void {
  if (options.worktree === undefined) return;
  initModel(options.model ?? resolveActiveSessionModel().modelId);
}

/**
 * Resolve the AutonomyMode for an exec run. This controls the Execute tool's
 * command risk auto-approval level, NOT which tools are available (that's
 * handled by resolveToolSelection based on the presence of --auto).
 *
 * - Mission mode always uses AutoHigh (full autonomy).
 * - --auto <level> maps to the corresponding AutonomyMode.
 * - No --auto defaults to AutoLow (auto-approve only low-risk shell commands).
 */
function getExecAutonomyMode(
  options: ExecCommandOptions
): AutonomyMode | undefined {
  if (options.mission) return AutonomyMode.AutoHigh;
  // When --auto is provided, autoLevel is passed separately and takes precedence
  // in renderlessExecRunner, so we return undefined to avoid conflicting values.
  if (options.auto) return undefined;
  // No --auto: tools are restricted to read-only set by resolveToolSelection;
  // AutoLow here only governs the Execute tool's risk auto-approval.
  return AutonomyMode.AutoLow;
}

function describeAutonomy(options: ExecCommandOptions): string {
  const t = getI18n().t;
  if (options.skipPermissionsUnsafe) {
    return t('commands:exec.skipPermissionsUnsafe');
  }
  if (options.auto) {
    return t('commands:exec.autoLevel', { level: options.auto });
  }
  return t('commands:exec.readOnly');
}

function getCategoryLabel(category: ToolCategory): string {
  const t = getI18n().t;
  switch (category) {
    case ToolCategory.Read:
      return t('commands:exec.categoryRead');
    case ToolCategory.Edit:
      return t('commands:exec.categoryEdit');
    case ToolCategory.Execute:
      return t('commands:exec.categoryExecute');
    default:
      return t('commands:exec.categoryOther');
  }
}

function printToolCatalog(params: {
  selection: ToolSelectionResult;
  options: ExecCommandOptions;
  outputFormat?: OutputFormat;
}): void {
  const { selection, options, outputFormat } = params;
  const modelConfig = getTuiModelConfig(selection.model);
  const modelDisplay = modelConfig?.displayName ?? selection.model;

  if (outputFormat === OutputFormat.Json) {
    writeStdout(JSON.stringify(buildToolCatalogResponse(selection)));
    return;
  }

  const toolDetails = buildToolCatalogEntries(selection);

  // Separate MCP tools from non-MCP tools for dedicated section
  const mcpTools = toolDetails.filter((e) => e.tool.isMcpTool === true);
  const nonMcpTools = toolDetails.filter((e) => e.tool.isMcpTool !== true);

  const grouped = new Map<ToolCategory, Array<(typeof toolDetails)[number]>>();
  for (const entry of nonMcpTools) {
    const current = grouped.get(entry.category) ?? [];
    current.push(entry);
    grouped.set(entry.category, current);
  }

  const autonomy = describeAutonomy(options);
  const t = getI18n().t;
  writeStdout(
    chalk.bold(t('commands:exec.availableToolsFor', { model: modelDisplay }))
  );
  writeStdout(t('commands:exec.autonomyLabel', { autonomy }));
  writeStdout('');

  const categoryOrder: ToolCategory[] = [
    ToolCategory.Read,
    ToolCategory.Edit,
    ToolCategory.Execute,
    ToolCategory.Other,
  ];
  for (const category of categoryOrder) {
    const tools = grouped.get(category);
    if (!tools || tools.length === 0) continue;
    writeStdout(chalk.cyan(getCategoryLabel(category)));
    for (const entry of tools) {
      const baseAllowed = selection.baseAllowed.has(entry.tool.id);
      const currentlyAllowed = selection.allowed.has(entry.tool.id);
      const override = baseAllowed !== currentlyAllowed;
      const currentLabel = currentlyAllowed
        ? chalk.green('allowed')
        : chalk.gray('blocked');
      const nameSuffix =
        entry.displayName && entry.displayName !== entry.llmId
          ? ` (${entry.displayName})`
          : '';

      const overrideLabel = override ? chalk.blue(' override') : '';
      writeStdout(
        `  • ${entry.llmId}${nameSuffix} - status: ${currentLabel}${overrideLabel}`
      );
    }
    writeStdout('');
  }

  // Print MCP section last, if any
  if (mcpTools.length > 0) {
    writeStdout(chalk.cyan('MCP'));
    for (const entry of mcpTools) {
      const baseAllowed = selection.baseAllowed.has(entry.tool.id);
      const currentlyAllowed = selection.allowed.has(entry.tool.id);
      const override = baseAllowed !== currentlyAllowed;
      const currentLabel = currentlyAllowed
        ? chalk.green('allowed')
        : chalk.gray('blocked');
      const nameSuffix =
        entry.displayName && entry.displayName !== entry.llmId
          ? ` (${entry.displayName})`
          : '';
      const overrideLabel = override ? chalk.blue(' override') : '';
      writeStdout(
        `  • ${entry.llmId}${nameSuffix} - status: ${currentLabel}${overrideLabel}`
      );
    }
    writeStdout('');
  }
}

function printErrorOutput(
  outputFormat: ExecCommandOptions['outputFormat'],
  sessionId: string,
  startTime: number,
  error: unknown
): void {
  // Try to get actual usage if any tokens were consumed, otherwise use zero
  const usage = sessionId ? getExecUsage() : getZeroUsage();

  if (outputFormat === OutputFormat.Json) {
    const durationMs = Date.now() - startTime;
    const message = getUserFacingError(error);
    const errorSummary: ExecSummary = buildExecFailureSummary(
      sessionId,
      durationMs,
      usage,
      0,
      message
    );
    writeStdout(JSON.stringify(errorSummary));
    return;
  }
  if (
    outputFormat === OutputFormat.StreamJson ||
    outputFormat === OutputFormat.Debug
  ) {
    const event = {
      type: 'error',
      source: 'cli' as const,
      message: error instanceof Error ? error.message : String(error),
      timestamp: Date.now(),
      session_id: sessionId,
    };
    safeStdoutWrite(`${JSON.stringify(event)}\n`);
    return;
  }
  writeStderr(
    chalk.red(
      getI18n().t('commands:exec.errorDuringExecution', {
        message: getUserFacingError(error),
      })
    )
  );
}

type ExecDeferredPromptResolver = typeof resolveDeferredPromptFromRawText;

export async function resolveExecPromptForAgent(
  prompt: string,
  addEphemeralSystemMessage: (content: string) => void = writeStderr,
  resolveDeferredPrompt: ExecDeferredPromptResolver = resolveDeferredPromptFromRawText
): Promise<string> {
  const deferredPromptResult = await resolveDeferredPrompt(prompt.trim(), {
    addEphemeralSystemMessage,
  });

  if (deferredPromptResult.status === 'failed') {
    throw new MetaError(deferredPromptResult.message);
  }

  return deferredPromptResult.status === 'resolved'
    ? deferredPromptResult.result.messageText
    : prompt;
}

/**
 * Runs one exec invocation on options the bootstrap has already normalized
 * and validated. `mcpStartup` is the bootstrap's pending MCP start when the
 * run's final directory was known there; a `--worktree` run starts MCP
 * here, after the move (`--cwd` was entered at dispatch, before the
 * bootstrap). `awaitCatalogReady` is the bootstrap's connector-catalog wait
 * when it left the join to this run: already in flight for a stay-put
 * worker, started here for a run that changes directory so its policy comes
 * from the run's own settings.
 */
export async function runExecAction({
  prompt,
  options,
  awaitCatalogReady,
  mcpStartup,
}: {
  prompt: string | undefined;
  options: ExecCommandOptions;
  awaitCatalogReady?: () => Promise<void>;
  mcpStartup?: Promise<void>;
}): Promise<void> {
  // Mutable reference so the cleanup closure can access worktreeInfo
  // set later inside commandWrapper.
  let worktreeInfoRef: WorktreeSessionInfo | undefined;
  let worktreeCleanedUp = false;
  // Session id minted before worktree setup so the checkout's group directory
  // matches the session that will run in it.
  let worktreeSessionId: string | undefined;

  const doWorktreeCleanup = async (): Promise<void> => {
    if (worktreeCleanedUp || !worktreeInfoRef) return;
    worktreeCleanedUp = true;
    const result = await cleanupWorktree(worktreeInfoRef, {
      // `droid exec` runs from inside the worktree it is about to remove, and
      // owns its process working directory.
      allowProcessChdir: true,
      print: (msg: string) => writeStderr(msg),
    });
    if (result.removed) {
      // Stamp the removal on the session so it keeps resolving to its parent
      // project instead of a directory that no longer exists, mirroring the
      // daemon's teardown bookkeeping.
      getSessionService().markCurrentSessionWorktreeRemoved();
    }
  };

  const wrapperOptions = {
    cleanup: async (): Promise<void> => {
      // Worktree cleanup is handled by shutdownCoordinator hook (signal path)
      // and the finally block inside commandWrapper's function body (normal/error path).
      // Do NOT clean up here — it races with shutdownCoordinator.
    },
    formatError: formatUncaughtExecError,
  };

  // Wrap everything in commandWrapper so SIG handling & telemetry flushing
  // mirror headless mode.
  await commandWrapper(async () => {
    try {
      // Set log group ID if provided
      if (options.logGroupId) {
        CliTelemetryClient.getInstance().setLogGroupId(options.logGroupId);
      }

      // Set request ID if provided
      if (options.requestId) {
        CliTelemetryClient.getInstance().setRequestId(options.requestId);
      }

      // Handle depth flag for subagent recursion limiting
      if (typeof options.depth === 'number' && options.depth >= 0) {
        getExecRuntimeConfig().setDepth(options.depth);
      }

      if (options.mission) {
        await assertMissionsAvailable();
      }

      // Handle --worktree flag: create the worktree before any run setup
      let worktreeInfo: WorktreeSessionInfo | undefined;
      if (options.worktree !== undefined) {
        try {
          const worktreesRoot = resolveCliWorktreesRoot({
            worktreeDirFlag: options.worktreeDir,
            worktreeDirectorySetting:
              getSettingsService().getWorktreeDirectory(),
          });
          // Derive the checkout's group directory from the session id the run
          // will use (matching the daemon's `<uuid8>/<repo>` layout), minting
          // one now when the session is only created later in this run.
          worktreeSessionId =
            options.initSessionId ?? options.sessionId ?? randomUUID();
          worktreeInfo = await setupCliWorktree({
            worktreeOption: options.worktree,
            worktreeName: worktreeSessionId.slice(-8),
            worktreesRoot,
            seedWorktreeIncludes: true,
            print: (msg: string) => writeStderr(msg),
          });
          worktreeInfoRef = worktreeInfo;
          process.chdir(worktreeInfo.path);
          getExecRuntimeConfig().setWorktreeInfo(worktreeInfo);
          writeStderr(
            worktreeInfo.isNewlyCreated
              ? `Created worktree at ${worktreeInfo.path} (branch: ${worktreeInfo.branch})`
              : `Using existing worktree at ${worktreeInfo.path} (branch: ${worktreeInfo.branch})`
          );

          // Only auto-cleanup worktrees that droid created. Reused
          // worktrees (isNewlyCreated === false) must never be deleted.
          if (worktreeInfo.isNewlyCreated) {
            getShutdownCoordinator().registerHook(
              'worktree-cleanup',
              async () => {
                await doWorktreeCleanup();
              }
            );
          }
        } catch (error) {
          const errorMessage = getUserFacingError(error);
          writeStderr(chalk.red(`Error: ${errorMessage}`));
          throw markErrorReported(
            error instanceof Error ? error : new MetaError(String(error))
          );
        }
      }

      // The worktree is entered before anything that resolves against the
      // run's directory: stdio MCP servers spawn in the process cwd, the
      // model warmup keys its cache on the agent working directory, and the
      // cwd-anchored settings (project `.factory/`, MCP config) that bootstrap
      // cached in the launch directory are re-anchored before MCP reads them.
      if (worktreeInfo !== undefined) {
        await rescopeSettingsAfterCwdChange();
        // The bootstrap left the model flags unresolved for a run that moves,
        // because custom models and the model policy are read from the
        // settings now in force. A rejected model therefore removes a
        // worktree this run created: the destination's `.factory/` does not
        // exist until the checkout does.
        try {
          await resolveModelOptions(options);
        } catch (error) {
          writeStderr(chalk.red(getUserFacingError(error)));
          throw markErrorReported(
            error instanceof Error ? error : new MetaError(String(error))
          );
        }
      }

      // Start MCP early enough for catalog operations, but do not make every
      // one-shot run wait for the complete remote catalog.
      try {
        await (mcpStartup ?? startExecMcpInitialization(options));
      } catch (mcpError) {
        writeStderr(
          chalk.yellow(
            getI18n().t('commands:exec.mcpStartFailed', {
              message: getUserFacingError(mcpError),
            })
          )
        );
      }
      await awaitCatalogReady?.();

      getDroidRuntimeService().setDroidMode(DroidMode.NonInteractiveCLI);
      if (options.inputFormat !== 'stream-jsonrpc') {
        getSessionService().setDisableBuiltinSkills(
          options.disableBuiltinSkills ?? false
        );
      }

      CliTelemetryClient.getInstance().setDroidMode(
        DroidMode.NonInteractiveCLI
      );

      // Determine tool selection based on flags/model
      let selection: ToolSelectionResult;
      try {
        selection = resolveToolSelection(options);
      } catch (selectionError) {
        writeStderr(chalk.red(getUserFacingError(selectionError)));
        throw markErrorReported(
          selectionError instanceof Error
            ? selectionError
            : new MetaError(String(selectionError))
        );
      }

      if (options.listTools) {
        printToolCatalog({
          selection,
          options,
          outputFormat:
            options.outputFormat === OutputFormat.StreamJson ||
            options.outputFormat === OutputFormat.Debug
              ? undefined
              : options.outputFormat,
        });
        for (const warning of selection.warnings) {
          writeStderr(chalk.yellow(warning));
        }
        return;
      }

      // Ensure the durable Task invocation store exists before any execution
      // mode runs, so subagent permission relay and background completion
      // injection have a stable file to read/write.
      ensureTaskInvocationStoreExists();

      // ACP mode serves every session through an in-process daemon. Must be
      // before session fetch - the daemon manages sessions internally.
      if (
        options.outputFormat === OutputFormat.AcpDaemon ||
        options.outputFormat === OutputFormat.Acp
      ) {
        const { runAcpDaemon } = await import('@/exec/acpDaemonRunner');
        // The ACP daemon serves the protocol from here on; close the
        // startup root before entering the runner loop.
        markStartupReady();
        await runAcpDaemon();
        return;
      }

      // Remote metadata is only needed to validate request-bound runs.
      let factoryDroidSession = null;
      if (options.sessionId && options.requestId) {
        try {
          factoryDroidSession = await droidApi.fetchSession(options.sessionId);
        } catch (error) {
          // 404 is expected for local-only sessions (e.g. subagent resume)
          const is404 = isFetchError(error) && error.response.status === 404;
          if (!is404) {
            throw new MetaError('Failed to fetch session', {
              sessionId: options.sessionId,
              cause: error,
            });
          }
        }

        // Validate requestId if provided
        if (factoryDroidSession && options.requestId) {
          if (
            factoryDroidSession.droidRequestId &&
            factoryDroidSession.droidRequestId !== options.requestId
          ) {
            throw new MetaError('Request ID does not match session', {
              requestId: options.requestId,
              allowedValues: [factoryDroidSession.droidRequestId],
            });
          }
        }
      }

      // Check for streaming input mode
      if (options.inputFormat === 'stream-json') {
        // Run streaming exec mode (deprecated)
        const { runStreamingExec } = await import('@/exec/streamingExecRunner');

        startModelWarmupInWorkingDirectory(options);
        const effectiveSessionId = options.fork
          ? await getSessionService().forkSession(
              options.fork,
              { kind: 'wholeTranscript' },
              getForkSessionTitle(options.fork),
              options.fork,
              'fork',
              {
                cwdOverride: options.cwd ? process.cwd() : undefined,
                sessionOrigin: options.callingSessionId
                  ? undefined
                  : SessionOrigin.CliExec,
                modelOverrides: {
                  model: options.model,
                  reasoningEffort: options.reasoningEffort,
                  specModeModel: options.specModel,
                  specModeReasoningEffort: options.specReasoningEffort,
                },
              }
            )
          : options.sessionId;

        // A live provider rather than the startup selection: tools that
        // register after startup, such as Script, are otherwise refused for
        // the whole session.
        const execCfg = getExecRuntimeConfig();
        execCfg.setAllowedToolIdsProvider(
          createExecAllowedToolIdsProvider(options)
        );
        execCfg.setClosesSessionAtInputEnd(true);
        if (options.skipPermissionsUnsafe) {
          execCfg.setSkipAllConfirmations(true);
        }

        if (selection.warnings.length > 0) {
          for (const warning of selection.warnings) {
            writeStderr(chalk.yellow(warning));
          }
        }

        // The streaming runner serves stdin from here on; close the
        // startup root before entering the message loop.
        markStartupReady();
        await runStreamingExec({
          sessionId: effectiveSessionId,
          cwd: options.cwd,
          disableBuiltinSkills: options.disableBuiltinSkills,
          modelsAppliedAtCreation: Boolean(options.fork),
          options: {
            modelId: options.model,
            reasoningEffort: options.reasoningEffort,
            specModelId: options.specModel,
            specReasoningEffort: options.specReasoningEffort,
            useSpec: options.useSpec,
            autoLevel: options.auto,
            autonomyMode: getExecAutonomyMode(options),
          },
        });
        return;
      }

      // Check for new JSON-RPC streaming input mode
      if (options.inputFormat === 'stream-jsonrpc') {
        // Run JSON-RPC streaming exec mode (V2)
        const { runStreamingJsonRpcExec } =
          await import('@/exec/runStreamingJsonRpcExec');

        // JSON-RPC streaming mode has NO tool restrictions (like TUI)
        // This allows dynamic mode switching and full tool access
        if (options.skipPermissionsUnsafe) {
          getExecRuntimeConfig().setSkipAllConfirmations(true);
        }
        warnIgnoredStreamJsonRpcFlags(options);
        try {
          // The JSON-RPC runner serves stdin from here on; close the
          // startup root before entering the request loop.
          markStartupReady();
          await runStreamingJsonRpcExec();
        } finally {
          // No session status management needed - handled by JSON-RPC protocol
        }
        return;
      }

      // Every path below runs one prompt and exits, so its caller can only
      // tell an interrupted run from a finished one by the exit code.
      getShutdownCoordinator().useSignalExitCodes();

      // `--output-format stream-jsonrpc` without the matching input format:
      // one-shot run whose prompt comes from argv but whose events use the
      // JSON-RPC notification stream instead of the bespoke stream-json events.
      if (options.outputFormat === OutputFormat.StreamJsonrpc) {
        const { runStreamingJsonRpcExec } =
          await import('@/exec/runStreamingJsonRpcExec');
        const oneShotPrompt = await resolvePromptArg(prompt, options);
        if (selection.warnings.length > 0) {
          for (const warning of selection.warnings) {
            writeStderr(chalk.yellow(warning));
          }
        }
        // One-shot startup work is done; the turn itself is not startup.
        markStartupReady();
        // Sent raw: the runner resolves slash commands once the session
        // exists, like any other add_user_message.
        await runStreamingJsonRpcExec({
          prompt: oneShotPrompt,
          ...buildOneShotJsonRpcOptions(options),
        });
        return;
      }

      // Resolve prompt (argument or stdin)
      let finalPrompt = await resolvePromptArg(prompt, options);

      // Handle /readiness-report slash command
      const trimmedPrompt = finalPrompt.trim();
      const readinessCommandPrefix = `/${READINESS_REPORT_COMMAND_NAME}`;
      let shouldLoadReadinessTools = false;
      if (trimmedPrompt.toLowerCase().startsWith(readinessCommandPrefix)) {
        // Extract custom instructions (everything after the command prefix)
        const customInstructions = trimmedPrompt
          .slice(readinessCommandPrefix.length)
          .trim();
        const args = customInstructions ? [customInstructions] : [];

        // Create minimal exec-compatible context
        const execContext = {
          addEphemeralSystemMessage: (content: string) => {
            // In exec mode, write messages to stderr
            writeStderr(content);
          },
          appExit: () => exitWithCodeSync(0),
        };

        const result = await readinessReportCommand.execute(args, execContext);

        if (!result.shouldRunAgent || !result.messageText) {
          // Command handled but agent shouldn't run (e.g., validation error)
          return;
        }

        // Apply model/reasoning overrides only if user didn't provide their own
        finalPrompt = result.messageText;
        if (result.modelOverride && !options.model) {
          options.model = result.modelOverride;
        }
        if (result.reasoningEffortOverride && !options.reasoningEffort) {
          options.reasoningEffort = result.reasoningEffortOverride;
        }

        shouldLoadReadinessTools = true;
      }

      startModelWarmupInWorkingDirectory(options);
      // The saved orchestrator default is passed on as the session's model,
      // which exec keeps as named, so it gets the saved-default upgrade
      // here, without a notice.
      const missionDefaults =
        options.mission && options.model === undefined
          ? await getSessionService().upgradeLegacyModelDefaults({
              missionOrchestratorModel:
                getSettingsService().getMissionOrchestratorModel(),
              missionOrchestratorReasoningEffort:
                options.reasoningEffort ??
                getSettingsService().getMissionOrchestratorReasoningEffort(),
            })
          : undefined;
      const execModelSelection = {
        modelId: options.mission
          ? (options.model ?? missionDefaults?.missionOrchestratorModel)
          : options.model,
        reasoningEffort: options.mission
          ? (missionDefaults?.missionOrchestratorReasoningEffort ??
            options.reasoningEffort ??
            getSettingsService().getMissionOrchestratorReasoningEffort())
          : options.reasoningEffort,
        specModelId: options.specModel,
        specReasoningEffort: options.specReasoningEffort,
      };
      const effectiveSessionId = options.fork
        ? await getSessionService().forkSession(
            options.fork,
            { kind: 'wholeTranscript' },
            getForkSessionTitle(options.fork),
            options.fork,
            'fork',
            {
              cwdOverride: options.cwd ? process.cwd() : undefined,
              sessionOrigin: options.callingSessionId
                ? undefined
                : SessionOrigin.CliExec,
              modelOverrides: {
                model: execModelSelection.modelId,
                reasoningEffort: execModelSelection.reasoningEffort,
                specModeModel: execModelSelection.specModelId,
                specModeReasoningEffort: execModelSelection.specReasoningEffort,
              },
            }
          )
        : options.sessionId;

      // Configure TUI exec runtime config for compatibility with the TUI
      // path. The provider re-evaluates canonical policy against the live
      // registry, so tools discovered after first-turn startup are neither
      // permanently excluded nor implicitly authorized.
      const execCfg = getExecRuntimeConfig();
      execCfg.setAllowedToolIdsProvider(
        createExecAllowedToolIdsProvider({
          ...options,
          ...(shouldLoadReadinessTools
            ? {
                additionalTools: [
                  ...(options.additionalTools ?? []),
                  storeAgentReadinessReportRemoteTool.id,
                ],
              }
            : {}),
        })
      );
      if (options.skipPermissionsUnsafe) {
        execCfg.setSkipAllConfirmations(true);
      }

      if (selection.warnings.length > 0) {
        for (const warning of selection.warnings) {
          writeStderr(chalk.yellow(warning));
        }
      }

      // Set spec mode before creating session so session settings capture correct autonomy
      // Use setInteractionMode to preserve the autonomy level
      if (options.useSpec || options.specModel) {
        getSessionService().setInteractionMode(DroidInteractionMode.Spec);
      }

      // Use SessionController to manage session (creates or loads as needed)
      // This ensures conversation history is loaded properly like ACP/JSONRPC modes

      const sessionController = getSessionController();

      // A new session or fork takes the requested models at creation, so
      // it knows which models the caller named: those are kept rather than
      // upgraded or reported as an upgraded saved default, and a fork's
      // legacy source model they replace is not upgraded either. A resumed
      // session has them applied by the runner as a mid-session change.
      let modelsAppliedAtCreation = Boolean(options.fork);

      let sessionId: string;
      if (effectiveSessionId) {
        // Load existing session via SessionController (loads conversation history)
        await runBlockingStartupPhase(StartupPhase.SessionCreate, () =>
          sessionController.ensureSessionLoaded(
            effectiveSessionId,
            options.cwd,
            { disableBuiltinSkills: options.disableBuiltinSkills }
          )
        );
        if (options.cwd) {
          await changeSessionWorkingDirectory(process.cwd());
        }
        sessionId = effectiveSessionId;
      } else {
        // Create new session via SessionController
        const missionTag = { name: SESSION_TAG_MISSION_ORCHESTRATOR };
        const baseTags = ensureExecSessionTag(options.tag);
        const tags = options.mission ? [missionTag, ...baseTags] : baseTags;
        sessionId = await runBlockingStartupPhase(
          StartupPhase.SessionCreate,
          () =>
            sessionController.createSession({
              sessionId: options.initSessionId ?? worktreeSessionId,
              cwd: options.cwd,
              tags,
              firstUserMessage: finalPrompt,
              callingSessionId: options.callingSessionId,
              callingToolUseId: options.callingToolUseId,
              title: options.sessionTitle,
              // `--calling-session-id` is set only by delegated `droid exec`
              // subprocesses (today: background Task subagents), which run
              // detached with no permission back-channel, so they must
              // auto-reject. A top-level `droid exec` is left unflagged on
              // purpose: it is also non-interactive, but we want a human
              // operator to get the "re-run with --skip-permissions-unsafe"
              // error rather than silent auto-rejection. `callingSessionId`
              // is the only signal that separates the two here —
              // `isNonInteractiveCLIMode()` is true for top-level exec as
              // well, so it cannot be used to distinguish them.
              autoRejectPermissionRequests: Boolean(options.callingSessionId),
              disableBuiltinSkills: options.disableBuiltinSkills,
              initialSettings: {
                modelId: execModelSelection.modelId,
                reasoningEffort: execModelSelection.reasoningEffort,
                specModeModelId: execModelSelection.specModelId,
                // Entering spec mode above copied the session effort into
                // the pending spec effort. Clear that copy so `--spec-model`
                // without an effort uses the spec-mode default effort, and a
                // spec model upgraded at creation its replacement's default.
                specModeReasoningEffort:
                  execModelSelection.specReasoningEffort ??
                  (execModelSelection.specModelId ? null : undefined),
                toolExecutionMode: options.toolExecutionMode,
                allowSubagentsInScripts: options.allowSubagentsInScripts,
              },
            })
        );
        modelsAppliedAtCreation = true;
      }
      // Stateful skills need the created or resumed session before resolving.
      finalPrompt = await resolveExecPromptForAgent(finalPrompt);

      if (shouldLoadReadinessTools) {
        // /readiness-report manually enables a deferred reporting tool
        // after initial selection; mark it loaded so its schema is sent.
        markReadinessToolsLoaded(sessionId);
      }

      // Measure execution duration
      const startTime = Date.now();

      // Map to track toolUseId -> toolId mappings for stream-json mode
      const toolUseIdMap = new Map<string, string>();

      // Subscribe to agentEventBus for stream-json mode
      const isStreamJsonMode =
        options.outputFormat === OutputFormat.StreamJson ||
        options.outputFormat === OutputFormat.Debug;
      const unsubscribeStreamJson = isStreamJsonMode
        ? subscribeToMultipleAgentEvents({
            [AgentEvent.UserMessage]: ({ message: msg, sessionId: sid }) => {
              for (const block of msg.content) {
                if (block.type === MessageContentBlockType.Text) {
                  const text = block.text.trim();
                  if (text && !text.startsWith(SYSTEM_REMINDER_START)) {
                    const event: ExecEvent = {
                      type: 'message',
                      role: MessageRole.User,
                      id: msg.id,
                      text,
                      timestamp: msg.createdAt,
                      session_id: sid,
                    };
                    safeStdoutWrite(`${JSON.stringify(event)}\n`);
                  }
                }
              }
            },
            [AgentEvent.AssistantMessage]: ({
              message: msg,
              sessionId: sid,
            }) => {
              const events = buildExecEventsFromAssistantMessage(
                msg,
                sid,
                toolUseIdMap
              );
              for (const event of events) {
                safeStdoutWrite(`${JSON.stringify(event)}\n`);
              }
            },
            [AgentEvent.ToolMessage]: ({ message: msg, sessionId: sid }) => {
              const events = buildExecEventsFromToolMessage(
                msg,
                sid,
                toolUseIdMap
              );
              for (const event of events) {
                safeStdoutWrite(`${JSON.stringify(event)}\n`);
              }
            },
            [AgentEvent.AgentError]: ({ error, sessionId: sid }) => {
              // stdout is the only surface an exec user sees, so it gets
              // the local diagnostic (which may name the configured AWS
              // profile or quote the provider), not the telemetry text.
              const errorMessage =
                error instanceof Error
                  ? LLMError.getLocalDiagnosticMessage(error)
                  : String(error);
              const event: ExecEvent = {
                type: 'error',
                source: 'agent_loop',
                message: errorMessage,
                timestamp: Date.now(),
                session_id: sid,
              };
              safeStdoutWrite(`${JSON.stringify(event)}\n`);
            },
          })
        : undefined;

      // Emit system init event ONCE for stream-json mode
      if (isStreamJsonMode) {
        const tools = getRegisteredTools();
        const toolNames = tools.map((t) => t.llmId || t.id);
        // A created session reports the model it actually runs on, which
        // differs from --model or the saved default when a legacy model was
        // upgraded.
        const resolvedModel = modelsAppliedAtCreation
          ? getSessionService().getModel()
          : options.model || getDefaultModelId();
        const resolvedReasoningEffort = modelsAppliedAtCreation
          ? getSessionService().getReasoningEffort()
          : options.reasoningEffort ||
            getModelDefaultReasoningEffort(resolvedModel);
        const systemInitEvent: ExecEvent = {
          type: 'system',
          subtype: 'init',
          cwd: process.cwd(),
          session_id: sessionId,
          tools: toolNames,
          model: resolvedModel,
          reasoning_effort: resolvedReasoningEffort,
        };
        safeStdoutWrite(`${JSON.stringify(systemInitEvent)}\n`);
      }

      try {
        // Mission mode: upgrade session to orchestrator and configure Mission mode
        if (options.mission) {
          const sessionService = getSessionService();
          await sessionService.upgradeToOrchestratorSession();
          sessionService.setInteractionMode(DroidInteractionMode.Mission);

          // Apply per-run mission worker / validator model overrides
          const missionOverrides: MissionModelSettings = {};
          if (options.workerModel !== undefined) {
            missionOverrides.workerModel = options.workerModel;
          }
          if (options.workerReasoningEffort !== undefined) {
            missionOverrides.workerReasoningEffort =
              options.workerReasoningEffort;
          }
          if (options.validatorModel !== undefined) {
            missionOverrides.validationWorkerModel = options.validatorModel;
          }
          if (options.validatorReasoningEffort !== undefined) {
            missionOverrides.validationWorkerReasoningEffort =
              options.validatorReasoningEffort;
          }
          if (Object.keys(missionOverrides).length > 0) {
            const missionFileService = getMissionFileService(sessionId);
            await missionFileService.initializeMissionDir();
            await missionFileService.writeModelSettings(missionOverrides);
            const savedMissionSettings =
              getSettingsService().getMissionModelSettings();
            sessionService.setMissionSettings(
              {
                ...savedMissionSettings,
                ...(
                  await sessionService.upgradeLegacyModelDefaults({
                    missionModelSettings: savedMissionSettings,
                  })
                ).missionModelSettings,
                ...missionOverrides,
              },
              sessionId
            );
          }
        }

        // Exec startup is complete right before renderless execution: the
        // `ready` root event closes the startup root span and projects
        // total startup latency from the recorder's process-start anchor.
        markStartupReady({ emitTotalLatency: true });

        // Mission mode: dedicated preamble + orchestrator prompt
        const baseSystemPrompt = options.mission
          ? `${MISSION_EXEC_SYSTEM_PROMPT}\n\n${getOrchestratorSystemPrompt()}`
          : getExecSystemPrompt();

        const systemPrompt = resolveSessionSystemPrompt(baseSystemPrompt);

        // Run the droid via TUI renderless exec
        const result = await runRenderlessExec({
          sessionId,
          prompt: finalPrompt,
          opts: {
            ...(modelsAppliedAtCreation ? {} : execModelSelection),
            useSpec: options.useSpec || Boolean(options.specModel),
            autoLevel: options.auto,
            autonomyMode: getExecAutonomyMode(options),
          },
          systemPromptOverride: systemPrompt,
        });
        const durationMs = Date.now() - startTime;

        // Treat runner-surfaced errors (auth, early-termination, fatal) as failures
        if (result.isError) {
          throw new MetaError(result.finalText || 'Exec failed');
        }
        printSuccessOutput(result, durationMs, options.outputFormat);
        // Mark the successful-output boundary before commandWrapper begins
        // shutdown. A drained background task can surface a late Windows
        // EPIPE in this gap after the complete result is already delivered.
        process.exitCode = 0;
      } catch (error) {
        printErrorOutput(options.outputFormat, sessionId, startTime, error);
        // propagate failure so commandWrapper sets exit code
        throw markErrorReported(
          error instanceof Error ? error : new MetaError(String(error))
        );
      } finally {
        // Clean up stream-json event subscriptions
        unsubscribeStreamJson?.();
      }
    } catch (error) {
      // Re-throw so commandWrapper treats as failure
      throw error instanceof Error ? error : new MetaError(String(error));
    }
  }, wrapperOptions); // end commandWrapper
}
