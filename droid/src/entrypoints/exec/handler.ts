import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';

import chalk from 'chalk';

import {
  SESSION_TAG_MISSION_ORCHESTRATOR,
  SessionHostKind,
} from '@factory/common/session';
import { DroidMode } from '@factory/common/shared';
import { SessionInUseError } from '@factory/daemon-core/session-host-admission';
import { droidApi } from '@factory/droid-core/api/droid';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  AutonomyLevel,
  DroidInteractionMode,
  ExecInputFormatSchema,
  ExecOutputFormat as OutputFormat,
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
import { FUSION_PRESET } from '@factory/utils/llm';
import { ensureExecSessionTag } from '@factory/utils/session';

import { mintExecOriginAttribution } from '@/api/config';
import { getAuthErrorMessage } from '@/commands/authHelpers';
import {
  READINESS_REPORT_COMMAND_NAME,
  READINESS_TOOLS,
} from '@/commands/constants';
import { resolveDeferredPromptFromRawText } from '@/commands/deferredPromptResolution';
import { readinessReportCommand } from '@/commands/readiness-report';
import { markReadinessToolsLoaded } from '@/commands/readinessTools';
import {
  createExecAllowedToolIdsProvider,
  resolveExecAutonomy,
  resolveToolSelection,
} from '@/commands/resolveToolSelection';
import { ToolSelectionResult, ExecCommandOptions } from '@/commands/types';
import { getSessionController } from '@/controllers/SessionController';
import { resolveModelOptions } from '@/entrypoints/exec/assertValidOptions';
import {
  EXEC_WORKTREE_DELETION_WAIT_MS,
  STREAM_JSONRPC_IGNORED_FLAGS,
} from '@/entrypoints/exec/constants';
import { startExecMcpInitialization } from '@/entrypoints/exec/mcpStartup';
import {
  buildOneShotJsonRpcOptions,
  getExecSessionToolRestriction,
  getExecSessionToolRestrictionWrites,
} from '@/entrypoints/exec/oneShotJsonRpcOptions';
import { isDaemonWorker, markDirectlyInvokedExec } from '@/environment';
import { ExecSystemEventSubtype } from '@/exec/enums';
import { buildExecSummaryFromResult } from '@/exec/exec-summary';
import { prepareExecRun, runRenderlessExec } from '@/exec/renderlessExecRunner';
import { getMissionExecSystemPrompt } from '@/exec/sessionSystemPrompt';
import {
  buildExecCompletionEvent,
  buildHookSettingsChangedEvent,
  classifyExecErrorCode,
  getExecUsage,
  printErrorOutput,
  printHookNoticesToStderr,
  subscribeToStreamJsonEvents,
  toExecUsage,
  writeExecEvent,
} from '@/exec/streamJsonEventHelpers';
import { createTurnStopLatch, onStopSignal } from '@/exec/turnStopLatch';
import type {
  ExecEvent,
  ExecRunResult,
  ExecSummary,
  ExecUsage,
} from '@/exec/types';
import {
  runWorkstreamExec,
  sumWorkstreamUsage,
} from '@/exec/workstreamExecRunner';
import { areMissionsHidden } from '@/feature-flags/service';
import { resolveSessionSystemPrompt } from '@/hooks/buildSystemMessageBlocks';
import { getExecSystemPrompt } from '@/hooks/systemPrompt';
import {
  getI18n,
  getWorktreeBranchUnavailableMessage,
  getWorktreeDirDeprecationMessage,
} from '@/i18n';
import { getTuiModelConfig } from '@/models/config';
import {
  configureDaemonAgentHostFactory,
  resolveDaemonAgentHostFactory,
} from '@/services/daemon/daemonAgentExecutionConfig';
import {
  holdSessionHost,
  nameSessionHost,
  sessionInUseMessage,
} from '@/services/daemon/sessionHostExclusion';
import type { SessionHold } from '@/services/daemon/types';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import {
  getExecRuntimeConfig,
  resolveAutonomyLevelInForce,
} from '@/services/ExecRuntimeConfigService';
import {
  describeHookSettingsIssue,
  listHookSettingsIssues,
  watchHookConfigChanges,
} from '@/services/hookConfigChanges';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { assertMissionV2Access } from '@/services/mission/missionV2Access';
import { initModel } from '@/services/modelInit';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { ensureTaskInvocationStoreExists } from '@/services/task-invocations/taskInvocationStore';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import {
  commandWrapper,
  isErrorReported,
  markErrorReported,
} from '@/utils/command-wrapper';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { exitWithCode } from '@/utils/exitWithCode';
import { resolveActiveSessionModel } from '@/utils/modelResolution';
import { safeStdoutWrite } from '@/utils/safeStdoutWrite';
import {
  rescopeSettingsAfterCwdChange,
  setAgentWorkingDirectory,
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

/**
 * Hook entries dropped at load, loaded with a default, or kept but never
 * matching would otherwise go unexplained in exec.
 */
function printHookSettingsIssues(): void {
  for (const issue of listHookSettingsIssues(
    getSettingsService().getHookLevels()
  )) {
    writeStderr(chalk.yellow(describeHookSettingsIssue(issue)));
  }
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

function printSuccessOutput(
  result: ExecRunResult,
  durationMs: number,
  outputFormat?: OutputFormat,
  usage: ExecUsage = getExecUsage()
): void {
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
    writeExecEvent(buildExecCompletionEvent(result, durationMs, usage));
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
 * Rejects `--workstream` before any session or worktree exists without
 * Workstreams access. run.ts committed the flags before admitting the option.
 */
async function assertWorkstreamsAvailable(): Promise<void> {
  try {
    await assertMissionV2Access();
  } catch (error) {
    writeStderr(chalk.red(getUserFacingError(error)));
    throw markErrorReported(
      error instanceof Error ? error : new MetaError(String(error))
    );
  }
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

function describeAutonomy(options: ExecCommandOptions): string {
  const t = getI18n().t;
  if (!options.skipPermissionsUnsafe && !options.auto) {
    return t('commands:exec.readOnly');
  }
  const level = resolveAutonomyLevelInForce(options.auto ?? AutonomyLevel.Low, {
    bypassesConfirmations: options.skipPermissionsUnsafe ?? false,
    maxAutonomyLevel: getSettingsService().getMaxAutonomyLevel(),
  });
  // A bypass the organization's maximum refuses is listed as the level the
  // run confirms at.
  return options.skipPermissionsUnsafe && level === AutonomyLevel.High
    ? t('commands:exec.skipPermissionsUnsafe')
    : t('commands:exec.autoLevel', { level });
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
 * The session an exec run hosts by an id it was given, held from startup:
 * the one its mode opens. A protocol server's requests name their own, a
 * fork's is held as the fork makes it, `--list-tools` opens none, and the
 * deprecated `stream-json` input makes one of its own unless `-s` names one.
 * An empty `-s` names none: the run reads it as absent and creates one.
 */
export function execStartupSessionId(
  options: Pick<
    ExecCommandOptions,
    'inputFormat' | 'listTools' | 'fork' | 'sessionId' | 'initSessionId'
  >,
  {
    servesAcp,
    worktreeSessionId,
  }: { servesAcp: boolean; worktreeSessionId: string | undefined }
): string | undefined {
  if (
    servesAcp ||
    options.listTools ||
    options.fork !== undefined ||
    options.inputFormat === 'stream-jsonrpc'
  ) {
    return undefined;
  }
  if (options.inputFormat === 'stream-json') {
    return options.sessionId || undefined;
  }
  return (
    options.sessionId || options.initSessionId || worktreeSessionId || undefined
  );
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
  const servesAcp =
    options.outputFormat === OutputFormat.AcpDaemon ||
    options.outputFormat === OutputFormat.Acp;
  // An ACP run serves an editor, every other run itself.
  nameSessionHost(servesAcp ? SessionHostKind.Editor : SessionHostKind.Exec);
  if (!servesAcp) markDirectlyInvokedExec();
  getExecRuntimeConfig().setOriginAttribution(
    isDaemonWorker()
      ? undefined
      : mintExecOriginAttribution({
          execInputFormat: ExecInputFormatSchema.optional().parse(
            options.inputFormat
          ),
          execOutputFormat: options.outputFormat ?? OutputFormat.Text,
        })
  );
  // Every format's Task subagents run through a same-process daemon core that
  // reads this factory when its first agent starts, so the shared-process gate
  // is read from the refreshed flags rather than from a disk snapshot.
  configureDaemonAgentHostFactory(
    fetchFeatureFlags()
      .then(() => waitForFeatureFlagsRefresh())
      .catch((error) => {
        logWarn('[Exec] Failed to refresh feature flags for agent hosting', {
          cause: error,
        });
      })
      .then(() => resolveDaemonAgentHostFactory())
  );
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
    const worktreeInfo = worktreeInfoRef;
    // Leaving releases this run's own claim on the checkout; what remains
    // claimed belongs to other processes, and keeps it.
    await setAgentWorkingDirectory(worktreeInfo.repoRoot);
    const result = await cleanupWorktree(worktreeInfo, {
      print: (msg: string) => writeStderr(msg),
      deletionWaitMs: EXEC_WORKTREE_DELETION_WAIT_MS,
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
      // Worktree cleanup is the shutdownCoordinator hook's, on every exit.
      // Do NOT clean up here — it races with shutdownCoordinator.
    },
    formatError: formatUncaughtExecError,
  };

  // Wrap everything in commandWrapper so SIG handling & telemetry flushing
  // mirror headless mode.
  await commandWrapper(async () => {
    let stopListening: (() => void) | undefined;
    let sessionHold: SessionHold | undefined;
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
      if (options.workstream) {
        await assertWorkstreamsAvailable();
      }

      // Derive the checkout's group directory from the session id the run
      // will use (matching the daemon's `<uuid8>/<repo>` layout), minting
      // one now when the session is only created later in this run.
      if (options.worktree !== undefined) {
        worktreeSessionId =
          options.initSessionId ?? options.sessionId ?? randomUUID();
      }
      // The run hosts the session it names from here to its end. Taken
      // before the checkout made for that session, one another process
      // hosts costs no checkout. Taken before the first message of streamed
      // input, it ends the run by naming that host, where the message's own
      // refusal would leave a run that exits 0.
      const namedSessionId = execStartupSessionId(options, {
        servesAcp,
        worktreeSessionId,
      });
      if (namedSessionId !== undefined) {
        sessionHold = await holdSessionHost(namedSessionId);
      }

      // Handle --worktree flag: create the worktree before any run setup
      let worktreeInfo: WorktreeSessionInfo | undefined;
      if (options.worktree !== undefined && worktreeSessionId !== undefined) {
        try {
          const worktreesRoot = resolveCliWorktreesRoot({
            worktreeDirFlag: options.worktreeDir,
            worktreeDirectorySetting:
              getSettingsService().getWorktreeDirectory(),
          });
          const created = await setupCliWorktree({
            worktreeOption: options.worktree,
            worktreeName: worktreeSessionId.slice(-8),
            worktreesRoot,
            seedWorktreeIncludes: true,
            print: (msg: string) => writeStderr(msg),
          });
          worktreeInfo = created.worktreeInfo;
          worktreeInfoRef = worktreeInfo;
          // The run's own claim on the checkout replaces setup's.
          try {
            await setAgentWorkingDirectory(worktreeInfo.path);
          } finally {
            created.reservation.release();
          }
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
              },
              {
                priority: SHUTDOWN_HOOK_PRIORITY.WorktreeCleanup,
                timeoutMs: EXEC_WORKTREE_DELETION_WAIT_MS,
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
          const message = getUserFacingError(error);
          if (
            options.outputFormat === OutputFormat.Json ||
            options.outputFormat === OutputFormat.StreamJson ||
            options.outputFormat === OutputFormat.Debug
          ) {
            printErrorOutput(
              options.outputFormat,
              '',
              Date.now(),
              error,
              message
            );
          }
          writeStderr(chalk.red(message));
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
      if (servesAcp) {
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
          cwd: options.cwd ? process.cwd() : undefined,
          disableBuiltinSkills: options.disableBuiltinSkills,
          toolRestriction: getExecSessionToolRestriction(options),
          modelsAppliedAtCreation: Boolean(options.fork),
          onSessionReady: printHookSettingsIssues,
          options: {
            modelId: options.model,
            reasoningEffort: options.reasoningEffort,
            specModelId: options.specModel,
            specReasoningEffort: options.specReasoningEffort,
            autonomy: resolveExecAutonomy(options),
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

      // `--output-format stream-jsonrpc` without the matching input format:
      // one-shot run whose prompt comes from argv but whose events use the
      // JSON-RPC notification stream instead of the bespoke stream-json events.
      if (options.outputFormat === OutputFormat.StreamJsonrpc) {
        const { runStreamingJsonRpcExec } =
          await import('@/exec/runStreamingJsonRpcExec');
        const oneShotPrompt = await resolvePromptArg(prompt, options);
        // One-shot runs always start a new session in the launch directory.
        printHookSettingsIssues();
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
      const submittedPrompt = await resolvePromptArg(prompt, options);

      if (options.workstream) {
        markStartupReady({ emitTotalLatency: true });
        const startTime = Date.now();
        const sessionId =
          worktreeSessionId ?? options.initSessionId ?? randomUUID();
        const memberIds = new Set([sessionId]);
        let result: ExecRunResult;
        try {
          result = await runWorkstreamExec({
            sessionId,
            memberIds,
            prompt: submittedPrompt,
            options,
          });
        } catch (error) {
          printErrorOutput(
            options.outputFormat,
            sessionId,
            startTime,
            error,
            getUserFacingError(error),
            toExecUsage(await sumWorkstreamUsage(memberIds))
          );
          throw markErrorReported(
            error instanceof Error ? error : new MetaError(String(error))
          );
        }
        const usage = toExecUsage(await sumWorkstreamUsage(memberIds));
        if (result.isError) {
          const message =
            result.finalText ||
            `The workstream orchestrator's last turn ended with ${result.completionReason}.`;
          printErrorOutput(
            options.outputFormat,
            sessionId,
            startTime,
            message,
            message,
            usage,
            result.errorCode ??
              classifyExecErrorCode(undefined, result.completionReason)
          );
          throw markErrorReported(
            new MetaError('Workstream run ended with an error', {
              sessionId,
              reason: result.completionReason,
            })
          );
        }
        printSuccessOutput(
          result,
          Date.now() - startTime,
          options.outputFormat,
          usage
        );
        process.exitCode = 0;
        return;
      }

      let finalPrompt = submittedPrompt;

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
          appExit: () => {
            void exitWithCode(0);
          },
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
      // assertValidOptions has already rejected a --fusion run that names
      // another model, or that combines it with --mission.
      const execModelSelection = {
        modelId: options.fusion
          ? FUSION_PRESET.lead.modelId
          : options.mission
            ? (options.model ?? missionDefaults?.missionOrchestratorModel)
            : options.model,
        reasoningEffort: options.fusion
          ? (options.reasoningEffort ?? FUSION_PRESET.lead.reasoningEffort)
          : options.mission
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
                  ...READINESS_TOOLS,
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

      const autonomy = resolveExecAutonomy(options);

      // Subscribed before the session exists, so SessionStart notices print.
      // stderr keeps json and stream-json stdout machine-readable.
      printHookNoticesToStderr();

      // Use SessionController to manage session (creates or loads as needed)
      // This ensures conversation history is loaded properly like ACP/JSONRPC modes

      const sessionController = getSessionController();
      // Task subagents take their tool ceiling from the session settings, not
      // from this process's live provider.
      const toolRestrictionWrites = getExecSessionToolRestrictionWrites(
        getExecSessionToolRestriction(options)
      );

      // A stop signal from here on stops the run's turn for its cause, as it
      // does a stream-json turn. One that lands before the turn can be
      // stopped, in a SessionStart hook say, is held for it.
      const turnStop = createTurnStopLatch();
      stopListening = onStopSignal((reason) => {
        turnStop.stop(reason);
        // SessionStart hooks run under the session, not the turn. Cancelled
        // here, they report nothing; left to shutdown cleanup, the kill reads
        // as a failed hook and its notice is saved and printed.
        void getSessionService().endSessionStartHooks();
      });

      let sessionId: string;
      if (effectiveSessionId) {
        // Load existing session via SessionController (loads conversation history)
        await runBlockingStartupPhase(StartupPhase.SessionCreate, () =>
          sessionController.ensureSessionLoaded(effectiveSessionId, {
            cwd: options.cwd ? process.cwd() : undefined,
            autonomy,
            disableBuiltinSkills: options.disableBuiltinSkills,
          })
        );
        toolRestrictionWrites.applyToLoadedSession(sessionController);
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
              // No title from the prompt yet: a UserPromptSubmit hook can
              // still block it, and the agent loop titles the session from
              // the first prompt it accepts.
              callingSessionId: options.callingSessionId,
              callingToolUseId: options.callingToolUseId,
              title: options.sessionTitle,
              ...toolRestrictionWrites.createSessionParams,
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
                // `--spec-model` without an effort uses that model's default
                // effort (or its replacement's, when upgraded at creation),
                // never a pending or saved spec effort.
                specModeReasoningEffort:
                  execModelSelection.specReasoningEffort ??
                  (execModelSelection.specModelId ? null : undefined),
                toolExecutionMode: options.toolExecutionMode,
                allowSubagentsInScripts: options.allowSubagentsInScripts,
                ...autonomy,
                ...(options.fusion === true && { fusion: true }),
              },
              runAutonomy: autonomy,
            })
        );
        // Exec shows no transcript, so a model creation moved off is reported
        // on stderr, where machine-readable output stays clean.
        for (const notice of getSessionService().getCreateModelFallbackNotices()) {
          for (const block of notice.content) {
            if (block.type === MessageContentBlockType.Text) {
              writeStderr(block.text);
            }
          }
        }
      }
      // A resumed or forked session may run in another directory, whose
      // settings are in force only now.
      printHookSettingsIssues();
      // Stateful skills need the created or resumed session before resolving.
      finalPrompt = await resolveExecPromptForAgent(finalPrompt);

      if (shouldLoadReadinessTools) {
        // /readiness-report allows its deferred store tool after initial
        // selection; mark it loaded so its schema is sent.
        markReadinessToolsLoaded(sessionId);
      }

      // Measure execution duration
      const startTime = Date.now();

      const isStreamJsonMode =
        options.outputFormat === OutputFormat.StreamJson ||
        options.outputFormat === OutputFormat.Debug;
      const unsubscribeStreamJson = isStreamJsonMode
        ? subscribeToStreamJsonEvents()
        : undefined;

      // Hooks reload when their settings change mid-run; say so where the
      // run reports.
      const hookConfigWatch = watchHookConfigChanges(
        getSettingsService(),
        (notice) => {
          if (isStreamJsonMode) {
            writeExecEvent(buildHookSettingsChangedEvent(notice, sessionId));
          } else {
            writeStderr(chalk.yellow(notice));
          }
        }
      );

      try {
        // A new session or fork took the run's models at creation, which
        // tells named models apart from saved defaults; a resumed one takes
        // them as a mid-session change, once the run may start.
        const refusal = await prepareExecRun(
          sessionId,
          effectiveSessionId && !options.fork ? execModelSelection : {}
        );

        // Emit system init event ONCE for stream-json mode
        if (isStreamJsonMode) {
          const tools = getRegisteredTools();
          // One read names one selection: the active slot's model and the
          // level it runs, or Auto Model itself until a route is primed.
          const { modelId, used } =
            getSessionService().getActiveResolvedReasoningEffort();
          const systemInitEvent: ExecEvent = {
            type: 'system',
            subtype: ExecSystemEventSubtype.Init,
            cwd: process.cwd(),
            session_id: sessionId,
            tools: tools.map((t) => t.llmId || t.id),
            model: modelId,
            reasoning_effort: used,
          };
          writeExecEvent(systemInitEvent);
        }

        // Mission mode: upgrade session to orchestrator and configure Mission mode
        if (!refusal && options.mission) {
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

        const baseSystemPrompt = options.mission
          ? getMissionExecSystemPrompt()
          : getExecSystemPrompt();

        const systemPrompt = resolveSessionSystemPrompt(baseSystemPrompt);

        // Run the droid via TUI renderless exec
        const result =
          refusal ??
          (await runRenderlessExec({
            sessionId,
            prompt: finalPrompt,
            submittedPrompt,
            systemPromptOverride: systemPrompt,
            callbacks: turnStop.callbacks,
          }));
        const durationMs = Date.now() - startTime;

        // Treat runner-surfaced errors (auth, early-termination, fatal) as failures
        if (result.isError) {
          // A run a signal stopped did not fail: its exit code says so.
          if (turnStop.interruption() !== undefined) return;
          // The final text can be the assistant's reply or a hook's block or
          // stop reason quoting the prompt, so it is shown to the user but
          // kept out of the error that commandWrapper logs.
          const reportedText = result.finalText || 'Exec failed';
          const { hookReason } = result;
          // Text output already showed a hook's block or stop reason as the
          // owner's notice; the run then ends with the exit code alone. A
          // notice the owner could not append was never shown, so the reason
          // prints here.
          const shownAsNotice =
            hookReason?.noticeAppended &&
            options.outputFormat === OutputFormat.Text;
          if (!shownAsNotice) {
            const authMessage = getAuthErrorMessage();
            // The runner reports a rejected or missing Factory credential as login
            // advice under errors:agent.authError; text and JSON print that advice
            // without the label.
            const isRunnerAuthMessage =
              !hookReason &&
              reportedText ===
                getI18n().t('errors:agent.authError', {
                  message: authMessage,
                });
            printErrorOutput(
              options.outputFormat,
              sessionId,
              startTime,
              reportedText,
              isRunnerAuthMessage ? authMessage : reportedText,
              undefined,
              result.errorCode ??
                classifyExecErrorCode(undefined, result.completionReason),
              result.turnAssistantMessageCount
            );
          }
          throw markErrorReported(
            new MetaError(
              !hookReason
                ? 'Exec run ended with an error'
                : result.completionReason ===
                    AgentTurnCompletionReason.PromptRejected
                  ? 'Prompt refused by a hook'
                  : 'Run stopped by a hook',
              { sessionId, reason: result.completionReason }
            )
          );
        }
        printSuccessOutput(result, durationMs, options.outputFormat);
        // Mark the successful-output boundary before commandWrapper begins
        // shutdown. A drained background task can surface a late Windows
        // EPIPE in this gap after the complete result is already delivered.
        process.exitCode = 0;
      } catch (error) {
        if (!isErrorReported(error)) {
          printErrorOutput(
            options.outputFormat,
            sessionId,
            startTime,
            error,
            getUserFacingError(error)
          );
        }
        // propagate failure so commandWrapper sets exit code
        throw markErrorReported(
          error instanceof Error ? error : new MetaError(String(error))
        );
      } finally {
        hookConfigWatch.stop();
        unsubscribeStreamJson?.();
      }
    } catch (error) {
      // A session another process hosts ends the run by naming that host.
      if (error instanceof SessionInUseError && !isErrorReported(error)) {
        writeStderr(chalk.red(sessionInUseMessage(error.holder)));
        throw markErrorReported(error);
      }
      // Re-throw so commandWrapper treats as failure
      throw error instanceof Error ? error : new MetaError(String(error));
    } finally {
      // The listeners are added before the session is set up, outside the
      // inner try, so a setup that throws has to remove them here.
      stopListening?.();
      sessionHold?.release();
    }
  }, wrapperOptions); // end commandWrapper
}
