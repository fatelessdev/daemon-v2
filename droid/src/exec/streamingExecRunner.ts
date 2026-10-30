import * as readline from 'readline';

import Anthropic from '@anthropic-ai/sdk';

import { logException, logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { getSessionController } from '@/controllers/SessionController';
import { OwedCompletionDrainAbandonReason } from '@/exec/enums';
import {
  createOwedWorkSettlement,
  createOwedWorkSources,
} from '@/exec/owedWork';
import {
  hostRenderlessCompletionTurns,
  RenderlessCompletionTurnQueue,
  runRenderlessExec,
} from '@/exec/renderlessExecRunner';
import { ExecOptions } from '@/exec/types';
import type { OwedWorkSettlement, SystemInitEvent } from '@/exec/types';
import { resolveSessionSystemPrompt } from '@/hooks/buildSystemMessageBlocks';
import { getExecSystemPrompt } from '@/hooks/systemPrompt';
import { getDefaultModelId } from '@/models/availability';
import { getModelDefaultReasoningEffort } from '@/models/config';
import {
  getAgentProcessHost,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { getSessionService } from '@/services/SessionService';
import { changeSessionWorkingDirectory } from '@/utils/sessionCwd';
import { getRegisteredTools } from '@/utils/toolCatalog';

// Graceful shutdown timeout when stdin closes
const SHUTDOWN_TIMEOUT_MS = 30000; // 30 seconds

/**
 * Run exec in streaming input mode - reads Anthropic.MessageParam messages from stdin
 * and processes each one through the standard exec flow.
 *
 * Messages are expected to be line-delimited JSON (JSONL format).
 * Output is streamed as JSONL events via the existing debug output format.
 */
export async function runStreamingExec(params: {
  sessionId?: string;
  cwd?: string;
  disableBuiltinSkills?: boolean;
  options: ExecOptions;
  /** The caller created `sessionId` with `options`' models (a fork). */
  modelsAppliedAtCreation?: boolean;
}): Promise<void> {
  const {
    sessionId: initialSessionId,
    cwd,
    disableBuiltinSkills,
    options,
  } = params;

  logInfo('[Daemon] Streaming exec starting streaming input mode', {
    sessionId: initialSessionId,
  });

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
    let isProcessing = false;
    const messageQueue: string[] = [];
    let systemInitEmitted = false;
    let modelsAppliedAtCreation = params.modelsAppliedAtCreation ?? false;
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

    async function processMessages(): Promise<void> {
      isProcessing = true;

      // Process all queued messages sequentially
      while (messageQueue.length > 0) {
        const line = messageQueue.shift()!;
        const trimmedLine = line.trim();

        if (!trimmedLine) {
          // Ignore empty lines, continue to next
          continue;
        }

        try {
          // Parse Anthropic.MessageParam directly
          const message: Anthropic.MessageParam = JSON.parse(trimmedLine);

          logInfo('[Daemon] Streaming exec processing message', {
            role: message.role,
            count: messageCount + 1,
          });

          // Validate message structure
          if (message.role !== 'user') {
            throw new MetaError(
              "Only 'user' messages are accepted via stdin.",
              {
                role: message.role,
              }
            );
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
              await sessionController.ensureSessionLoaded(sessionId, cwd, {
                disableBuiltinSkills,
              });
              if (cwd) {
                await changeSessionWorkingDirectory(getAgentWorkingDirectory());
              }
              logInfo('[Daemon] Streaming exec session loaded', { sessionId });
            } else {
              // Create new session via SessionController
              sessionId = await sessionController.createSession({
                cwd,
                autoRejectPermissionRequests: true,
                disableBuiltinSkills,
                initialSettings: {
                  modelId: options.modelId,
                  reasoningEffort: options.reasoningEffort,
                  specModeModelId: options.specModelId,
                  specModeReasoningEffort: options.specReasoningEffort,
                },
              });
              // The requested models were applied at creation, where named
              // models are told apart from saved defaults; later messages
              // leave them as the session set them.
              modelsAppliedAtCreation = true;
              logInfo('[Daemon] Streaming exec session created', { sessionId });
            }
            sessionLoaded = true;
          }

          // Emit system init event immediately after session creation so
          // background task launchers can capture the session ID early
          if (!systemInitEmitted && sessionId) {
            const tools = getRegisteredTools();
            const toolNames = tools.map((t) => t.llmId || t.id);
            // A created session reports the model it actually runs on, which
            // differs from the flag when a legacy model was upgraded.
            const resolvedModel = modelsAppliedAtCreation
              ? getSessionService().getModel()
              : options.modelId || getDefaultModelId();
            const resolvedReasoningEffort = modelsAppliedAtCreation
              ? getSessionService().getReasoningEffort()
              : options.reasoningEffort ||
                getModelDefaultReasoningEffort(resolvedModel);
            const systemInitEvent: SystemInitEvent = {
              type: 'system',
              subtype: 'init',
              cwd: getAgentWorkingDirectory(),
              session_id: sessionId,
              tools: toolNames,
              model: resolvedModel,
              reasoning_effort: resolvedReasoningEffort,
            };
            process.stdout.write(`${JSON.stringify(systemInitEvent)}\n`);
            systemInitEmitted = true;
          }

          // At this point sessionId is guaranteed to be defined (either provided or created above)
          const currentSessionId = sessionId!;
          if (!completionTurns) {
            const queue = new RenderlessCompletionTurnQueue();
            completionTurns = {
              queue,
              release: hostRenderlessCompletionTurns(currentSessionId, queue),
              owedWork: createOwedWorkSettlement({
                sources: createOwedWorkSources({
                  sessionId: currentSessionId,
                  deliveredMessageIds: queue.deliveredMessageIds,
                }),
                processHost: getAgentProcessHost(),
              }),
            };
          }

          // Run the agent via existing renderless exec runner
          // This automatically handles conversation history, session persistence,
          // tool execution, and writes to session JSONL file
          const result = await runRenderlessExec({
            sessionId: currentSessionId,
            prompt: text,
            opts: {
              ...(modelsAppliedAtCreation
                ? {}
                : {
                    modelId: options.modelId,
                    reasoningEffort: options.reasoningEffort,
                    specModelId: options.specModelId,
                    specReasoningEffort: options.specReasoningEffort,
                  }),
              useSpec: options.useSpec || Boolean(options.specModelId),
              autoLevel: options.autoLevel,
            },
            // The session is loaded above, so a persisted custom prompt (e.g.
            // on a resumed SDK-created session) takes precedence over the
            // stock exec prompt instead of being silently dropped.
            systemPromptOverride: resolveSessionSystemPrompt(
              getExecSystemPrompt()
            ),
            persistentTurnQueue: completionTurns.queue,
          });

          messageCount++;

          // Output already streamed via debug mode, continue to next message
          logInfo('[Daemon] Streaming exec message processed', {
            count: messageCount,
            error: result.isError,
          });
        } catch (error) {
          // Emit error event but don't crash - allow more messages
          const errorEvent = {
            type: 'error',
            source: 'cli' as const,
            message: error instanceof Error ? error.message : String(error),
            timestamp: Date.now(),
            session_id: sessionId || '',
          };
          process.stdout.write(`${JSON.stringify(errorEvent)}\n`);

          logException(
            error instanceof Error ? error : new Error(String(error)),
            '[Daemon] Streaming exec error processing message'
          );
        }
      }

      isProcessing = false;
    }

    // Handle interruption (Ctrl+C)
    const handleSigint = () => {
      logInfo('[Daemon] Streaming exec SIGINT received, shutting down');

      const interruptEvent = {
        type: 'error',
        source: 'cli' as const,
        message: 'Streaming session interrupted by user',
        timestamp: Date.now(),
        session_id: sessionId || '',
      };
      process.stdout.write(`${JSON.stringify(interruptEvent)}\n`);

      process.removeListener('SIGINT', handleSigint);
      // Settled before closing the input: closing runs the close handler at
      // once, which would otherwise settle as InputClosed.
      const interrupted = settleOwedWork(
        OwedCompletionDrainAbandonReason.Interrupted
      );
      rl.close();
      void interrupted.finally(resolve);
    };

    // Queue messages as they arrive
    rl.on('line', (line) => {
      logInfo('[Daemon] Streaming exec received line', {
        count: messageQueue.length,
      });
      messageQueue.push(line);

      // Start processing if not already processing
      if (!isProcessing) {
        processMessages().catch((err) => {
          logException(
            err instanceof Error ? err : new Error(String(err)),
            '[Daemon] Streaming exec fatal error in message processing'
          );
          rl.close();
        });
      }
    });

    // Graceful shutdown on stdin close
    rl.on('close', async () => {
      logInfo(
        '[Daemon] Streaming exec stdin closed, waiting for pending messages',
        {
          count: messageQueue.length,
        }
      );

      // Wait for any in-flight message processing to complete
      const startTime = Date.now();
      while (
        (isProcessing || messageQueue.length > 0) &&
        Date.now() - startTime < SHUTDOWN_TIMEOUT_MS
      ) {
        await new Promise<void>((r) => {
          setTimeout(r, 100);
        });
      }
      if (isProcessing || messageQueue.length > 0) {
        logInfo(
          '[Daemon] Streaming exec timed out waiting for messages to complete',
          {
            count: messageQueue.length,
          }
        );
      }

      logInfo('[Daemon] Streaming exec processed all messages, shutting down', {
        count: messageCount,
        sessionId,
      });

      await settleOwedWork(OwedCompletionDrainAbandonReason.InputClosed);

      // Clean up event listeners
      process.removeListener('SIGINT', handleSigint);

      resolve();
    });

    // Register SIGINT handler
    process.on('SIGINT', handleSigint);

    // Keep process alive until stdin closes
    logInfo('[Daemon] Streaming exec waiting for messages on stdin...');
  });
}
