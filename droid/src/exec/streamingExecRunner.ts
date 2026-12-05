import * as readline from 'readline';

import Anthropic from '@anthropic-ai/sdk';

import { InterruptReason } from '@factory/droid-sdk-core/protocol/droid';
import { logException, logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';

import { getSessionController } from '@/controllers/SessionController';
import { getExecSessionToolRestrictionWrites } from '@/entrypoints/exec/oneShotJsonRpcOptions';
import {
  ExecErrorCode,
  ExecSystemEventSubtype,
  OwedCompletionDrainAbandonReason,
} from '@/exec/enums';
import {
  createOwedWorkSettlement,
  createOwedWorkSources,
} from '@/exec/owedWork';
import {
  hostRenderlessCompletionTurns,
  prepareExecRun,
  RenderlessCompletionTurnQueue,
  runRenderlessExec,
} from '@/exec/renderlessExecRunner';
import {
  buildCliErrorEvent,
  buildExecCompletionEvent,
  buildHookSettingsChangedEvent,
  getExecUsage,
  subscribeToStreamJsonEvents,
  writeExecEvent,
} from '@/exec/streamJsonEventHelpers';
import { createTurnStopLatch, onStopSignal } from '@/exec/turnStopLatch';
import { ExecOptions } from '@/exec/types';
import type {
  ExecEvent,
  ExecModelOptions,
  ExecSessionToolRestriction,
  OwedWorkSettlement,
  SystemInitEvent,
} from '@/exec/types';
import { resolveSessionSystemPrompt } from '@/hooks/buildSystemMessageBlocks';
import { getExecSystemPrompt } from '@/hooks/systemPrompt';
import { isFusionContextSession } from '@/models/fusionSidekick';
import {
  getAgentProcessHost,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { watchHookConfigChanges } from '@/services/hookConfigChanges';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type { HookConfigWatch } from '@/services/types';
import { getRegisteredTools } from '@/utils/toolCatalog';

function interruptionMessage(reason: InterruptReason): string {
  switch (reason) {
    case InterruptReason.User:
      return 'Streaming session interrupted by user';
    case InterruptReason.Shutdown:
      return 'Streaming session interrupted because the process is shutting down';
    default:
      return assertNever(reason);
  }
}

/**
 * Run exec in streaming input mode - reads Anthropic.MessageParam messages from stdin
 * and processes each one through the standard exec flow.
 *
 * Messages are expected to be line-delimited JSON (JSONL format).
 * Output is streamed as stream-json JSONL events: the session's messages,
 * tool calls and errors, then one completion event per message.
 */
export async function runStreamingExec(params: {
  sessionId?: string;
  cwd?: string;
  disableBuiltinSkills?: boolean;
  /** The run's explicit tool restriction, saved on the session for subagents. */
  toolRestriction: ExecSessionToolRestriction;
  options: ExecOptions;
  /** The caller created `sessionId` with `options`' models (a fork). */
  modelsAppliedAtCreation?: boolean;
  /** Runs once the session and its directory's settings are in place. */
  onSessionReady: () => void;
}): Promise<void> {
  const {
    sessionId: initialSessionId,
    cwd,
    disableBuiltinSkills,
    toolRestriction,
    options,
  } = params;
  const { autonomy, ...modelOptions } = options;
  const { modelId, reasoningEffort, specModelId, specReasoningEffort } =
    modelOptions;
  const toolRestrictionWrites =
    getExecSessionToolRestrictionWrites(toolRestriction);

  logInfo('[Daemon] Streaming exec starting streaming input mode', {
    sessionId: initialSessionId,
  });

  const unsubscribeStreamJson = subscribeToStreamJsonEvents();
  let hookConfigWatch: HookConfigWatch | undefined;
  return new Promise<void>((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: false,
    });

    // Track session across messages
    let sessionId = initialSessionId;
    let sessionLoaded = false;
    let messageCount = 0;
    let systemInitEmitted = false;
    // A resumed session takes the run's model flags with its first admitted
    // run; a created one, or a fork its caller created, took them at creation.
    let pendingModelFlags: ExecModelOptions =
      initialSessionId && !params.modelsAppliedAtCreation ? modelOptions : {};
    // Messages run one at a time, in arrival order.
    let processing = Promise.resolve();
    // Stopped by the first stop signal, whose interruption error is the
    // stream's last event: the running message writes nothing after it and
    // queued ones never start.
    const turnStop = createTurnStopLatch();
    // One turn host for the whole input stream: a completion that arrives
    // between messages waits here and runs with the next message, so no
    // message has to wait for owed background work.
    let completionTurns:
      | {
          queue: RenderlessCompletionTurnQueue;
          release: () => void;
          owedWork: OwedWorkSettlement;
        }
      | undefined;
    let settled: Promise<void> | undefined;
    // Settles before unhosting the queue, so a completion that lands during
    // settlement is still counted as owed rather than silently dropped.
    const settleOwedWork = (
      exitReason: OwedCompletionDrainAbandonReason
    ): Promise<void> => {
      const turns = completionTurns;
      if (!turns) return Promise.resolve();
      settled ??= turns.owedWork.settle(exitReason).finally(() => {
        turns.owedWork.dispose();
        turns.release();
      });
      return settled;
    };

    const writeMessageEvent = (event: ExecEvent): void => {
      if (turnStop.interruption() === undefined) writeExecEvent(event);
    };

    async function processLine(line: string): Promise<void> {
      const trimmedLine = line.trim();
      if (!trimmedLine || turnStop.interruption() !== undefined) return;

      try {
        // Parse Anthropic.MessageParam directly
        const message: Anthropic.MessageParam = JSON.parse(trimmedLine);

        logInfo('[Daemon] Streaming exec processing message', {
          count: messageCount + 1,
        });

        // Validate message structure. The role is unchecked client input
        // that can carry content, so it stays out of the log.
        if (message.role !== 'user') {
          throw new MetaError("Only 'user' messages are accepted via stdin.");
        }

        // Extract text content from message
        const text =
          typeof message.content === 'string'
            ? message.content
            : Array.isArray(message.content)
              ? message.content.find((b) => b.type === 'text')?.text || ''
              : '';

        if (!text) {
          throw new MetaError('Message must contain text content');
        }

        // Create or load session on first message
        if (!sessionLoaded) {
          const sessionController = getSessionController();
          if (sessionId) {
            // Load existing session via SessionController
            await sessionController.ensureSessionLoaded(sessionId, {
              cwd,
              autonomy,
              disableBuiltinSkills,
            });
            toolRestrictionWrites.applyToLoadedSession(sessionController);
            logInfo('[Daemon] Streaming exec session loaded', { sessionId });
          } else {
            // Create new session via SessionController
            sessionId = await sessionController.createSession({
              cwd,
              autoRejectPermissionRequests: true,
              disableBuiltinSkills,
              ...toolRestrictionWrites.createSessionParams,
              initialSettings: {
                modelId,
                reasoningEffort,
                specModeModelId: specModelId,
                specModeReasoningEffort: specReasoningEffort,
                ...autonomy,
              },
              runAutonomy: autonomy,
            });
            logInfo('[Daemon] Streaming exec session created', { sessionId });
          }
          sessionLoaded = true;
          params.onSessionReady();
        }

        // At this point sessionId is guaranteed to be defined (either provided or created above)
        const currentSessionId = sessionId!;
        const refusal = await prepareExecRun(
          currentSessionId,
          pendingModelFlags
        );
        if (!refusal) pendingModelFlags = {};

        // Emitted with the first admitted run, before its turn, so it names
        // the selection that turn runs and background task launchers capture
        // the session ID early; a refusal's error event already carries it.
        if (!systemInitEmitted && !refusal) {
          const tools = getRegisteredTools();
          // One selection, as the exec handler reports it.
          const { modelId: model, used } =
            getSessionService().getActiveResolvedReasoningEffort();
          const systemInitEvent: SystemInitEvent = {
            type: 'system',
            subtype: ExecSystemEventSubtype.Init,
            cwd: getAgentWorkingDirectory(),
            session_id: currentSessionId,
            tools: tools.map((t) => t.llmId || t.id),
            model,
            reasoning_effort: used,
          };
          writeMessageEvent(systemInitEvent);
          systemInitEmitted = true;
        }

        // Hooks reload when their settings change mid-run; say so in the
        // stream, from the settings of the directory the session runs in.
        hookConfigWatch ??= watchHookConfigChanges(
          getSettingsService(),
          (notice) =>
            writeMessageEvent(
              buildHookSettingsChangedEvent(notice, currentSessionId)
            )
        );
        if (!completionTurns) {
          const queue = new RenderlessCompletionTurnQueue();
          completionTurns = {
            queue,
            release: hostRenderlessCompletionTurns(currentSessionId, queue),
            owedWork: createOwedWorkSettlement({
              sources: createOwedWorkSources({
                sessionId: currentSessionId,
                deliveredMessageIds: queue.deliveredMessageIds,
                isFusionContext: () =>
                  isFusionContextSession(getSessionService()),
              }),
              processHost: getAgentProcessHost(),
            }),
          };
        }

        const messageStartTime = Date.now();
        // Run the agent via existing renderless exec runner
        // This automatically handles conversation history, session persistence,
        // tool execution, and writes to session JSONL file
        const result =
          refusal ??
          (await runRenderlessExec({
            sessionId: currentSessionId,
            prompt: text,
            // The session is loaded above, so a persisted custom prompt (e.g.
            // on a resumed SDK-created session) takes precedence over the
            // stock exec prompt instead of being silently dropped.
            systemPromptOverride: resolveSessionSystemPrompt(
              getExecSystemPrompt()
            ),
            persistentTurnQueue: completionTurns.queue,
            callbacks: turnStop.callbacks,
          }));

        messageCount++;
        // The final text can be the assistant's reply, so the client sees it
        // and the log below only records that the message failed.
        writeMessageEvent(
          result.isError
            ? buildCliErrorEvent(
                result.finalText || 'Exec failed',
                currentSessionId,
                result.errorCode,
                result.turnAssistantMessageCount
              )
            : buildExecCompletionEvent(
                result,
                Date.now() - messageStartTime,
                getExecUsage()
              )
        );

        logInfo('[Daemon] Streaming exec message processed', {
          count: messageCount,
          error: result.isError,
        });
      } catch (error) {
        // Emit error event but don't crash - allow more messages
        writeMessageEvent(buildCliErrorEvent(error, sessionId || ''));

        logException(
          error instanceof Error ? error : new Error(String(error)),
          '[Daemon] Streaming exec error processing message'
        );
      } finally {
        turnStop.turnEnded();
      }
    }

    function interrupt(reason: InterruptReason): void {
      if (turnStop.interruption() !== undefined) return;
      logInfo('[Daemon] Streaming exec interrupted, shutting down', { reason });

      // Written synchronously: commandWrapper's own signal handler exits the
      // process in parallel. Unsubscribed first, because stopping the turn
      // publishes cancelled tool results that must not follow it.
      unsubscribeStreamJson();
      writeExecEvent(
        buildCliErrorEvent(
          interruptionMessage(reason),
          sessionId || '',
          ExecErrorCode.Aborted
        )
      );
      turnStop.stop(reason);

      // Settled before closing the input: closing runs the close handler at
      // once, which would otherwise settle as InputClosed.
      void settleOwedWork(OwedCompletionDrainAbandonReason.Interrupted);
      rl.close();
    }

    const stopListening = onStopSignal(interrupt);

    rl.on('line', (line) => {
      logInfo('[Daemon] Streaming exec received line');
      processing = processing.then(() => processLine(line));
    });

    // Closed input ends the stream but cancels nothing: every message received
    // before it runs to its result, however long it takes.
    rl.on('close', async () => {
      logInfo(
        '[Daemon] Streaming exec stdin closed, waiting for pending messages'
      );
      await processing;

      logInfo('[Daemon] Streaming exec processed all messages, shutting down', {
        count: messageCount,
        sessionId,
      });

      await settleOwedWork(OwedCompletionDrainAbandonReason.InputClosed);

      stopListening();

      resolve();
    });

    // Keep process alive until stdin closes
    logInfo('[Daemon] Streaming exec waiting for messages on stdin...');
    // A signal unsubscribes early; unsubscribing again removes nothing.
  }).finally(() => {
    unsubscribeStreamJson();
    hookConfigWatch?.stop();
  });
}
