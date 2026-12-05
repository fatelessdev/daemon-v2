import React from 'react';

import {
  DroidWorkingState,
  type OutputFormat,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ChatCompletionReasoningField,
  ReasoningEffort,
  type RouterID,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  FactoryDroidMessage,
  FactoryDroidMessageWithCaching,
  TextBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { TOOL_LLM_ID_SCRIPT } from '@factory/droid-sdk-core/protocol/tools';
import { logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import type { AdvertisedMcpTools } from '@/agent/types';
import type { FinalizeAssistantMessageParams } from '@/core/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { recordReportedPromptUsage } from '@/hooks/compaction/CompactionManager';
import { AgentStatusState } from '@/hooks/enums';
import { AgentState } from '@/hooks/types';
import { advertisedMcpToolsOf, getReplBindingSnapshot } from '@/repl/bindings';
import { getScriptOracle } from '@/repl/scriptOracle';
import type { ScriptBinding } from '@/repl/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getServedFallbackModelId } from '@/services/message-converters';
import { startLlmCall } from '@/telemetry/agent/AgentTelemetry';
import type { LlmCallSpanHandle } from '@/telemetry/agent/types';
import { generateUUID } from '@/utils/uuid';

import type {
  StreamingCallbacks,
  StreamingContentBlock,
  StreamingResult,
} from '@factory/droid-core/llms/client/types';

interface DoSendParams {
  /** Credit token echoed when this send is a retry of a refused turn. */
  fallbackCreditToken?: string;
  conversationHistory: FactoryDroidMessageWithCaching[];
  systemMessage: TextBlock[];
  sessionId: string;
  sendMessage: (params: {
    conversationHistory: FactoryDroidMessage[];
    systemMessage: TextBlock[];
    fallbackCreditToken?: string;
    callbacks: StreamingCallbacks;
    sessionId: string;
    assistantMessageId: string;
    modelId?: string;
    isSpecMode?: boolean;
    reasoningEffort?: ReasoningEffort;
    expectsProgress?: boolean;
    outputFormat?: OutputFormat;
    maxTokensOverride?: number;
    routerId?: RouterID;
  }) => Promise<StreamingResult>;
  setState: React.Dispatch<React.SetStateAction<AgentState>>;
  setWorkingState: (state: DroidWorkingState) => void;
  startAssistantMessage: (id?: string) => void;
  appendAssistantText: (blockIndex: number, textChunk: string) => void;
  updateToolCallInput: (
    id: string,
    partialInput: Record<string, unknown>
  ) => void;
  appendThinkingDelta: (
    blockIndex: number,
    delta: string,
    progressUpdate?: boolean
  ) => void;
  markThinkingComplete: (
    blockIndex: number,
    durationMs?: number
  ) => number | undefined;
  markTextComplete: (blockIndex: number) => void;
  finalizeAssistantMessage: (params?: FinalizeAssistantMessageParams) => void;
  addToolCall: (
    id: string,
    name: string,
    input: Record<string, unknown>,
    thoughtSignature?: string,
    namespace?: string
  ) => void;
  addReasoningBlock?: (
    encryptedContent?: string,
    openaiReasoningId?: string,
    openaiReasoningSummary?: string
  ) => void;
  addChatCompletionReasoning: (
    reasoningField: ChatCompletionReasoningField,
    reasoningContent: string
  ) => void;
  finalizeContentBlocks?: (contentBlocks: StreamingContentBlock[]) => void;
  clearUnfinishedToolCallInvocations: () => void;
  /**
   * Drops the partially streamed assistant message when an attempt fails
   * mid-stream and is retried, returning its id when it dropped one, so the
   * retry reopens the same draft. The callback's provider announces the
   * retraction to the client.
   */
  discardInFlightAssistantMessage?: () => string | undefined;
  onReasoningEffortChange?: (
    from: ReasoningEffort,
    to: ReasoningEffort
  ) => void;
  /** The MCP tools the request declared, once its catalog resolves. */
  onToolCatalogResolved?: (advertisedMcpTools: AdvertisedMcpTools) => void;
  onPromptCacheSessionIdResolved?: StreamingCallbacks['onPromptCacheSessionIdResolved'];
  // Locked model context for the entire agent turn
  modelId?: string;
  isSpecMode?: boolean;
  reasoningEffort?: ReasoningEffort;
  outputFormat?: OutputFormat;
  /**
   * Attempt number for the `droid.llm_call` span: 1 for a loop iteration's
   * first call, 2 for a recovery retry built inside that same iteration.
   */
  llmAttempt?: number;
  maxTokensOverride?: number;
  /** Router whose pick `modelId` is, reported with the send's usage. */
  routerId?: RouterID;
}

interface DoSendCallbacks {
  onToolUseDetected?: (toolUse: {
    id: string;
    name: string;
    input: Record<string, unknown>;
    thoughtSignature?: string;
    namespace?: string;
  }) => void;
}

/**
 * Streaming tool-input deltas arrive per LLM chunk, and every ToolCallProgress
 * consumer (JSON-RPC, ACP, exec) re-processes the accumulated input on each
 * event. Throttle emission at the source (trailing edge, so the latest
 * accumulated input always ships) to bound event volume for every protocol
 * surface at once.
 */
const TOOL_CALL_PROGRESS_EMIT_INTERVAL_MS = 100;

interface PendingToolCallProgress {
  partialInput: Record<string, unknown>;
  lastEmittedAt: number;
  emitTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Creates a doSend function for agent message streaming with all necessary callbacks.
 * This function handles the complex streaming state management and UI updates.
 */
export function createDoSendFunction({
  conversationHistory,
  systemMessage,
  sessionId,
  fallbackCreditToken,
  sendMessage,
  setState,
  setWorkingState,
  startAssistantMessage,
  appendAssistantText,
  updateToolCallInput,
  appendThinkingDelta,
  markThinkingComplete,
  markTextComplete,
  finalizeAssistantMessage,
  addToolCall,
  addChatCompletionReasoning,
  addReasoningBlock,
  finalizeContentBlocks,
  clearUnfinishedToolCallInvocations,
  discardInFlightAssistantMessage,
  onReasoningEffortChange,
  onToolCatalogResolved,
  onPromptCacheSessionIdResolved,
  modelId,
  isSpecMode,
  reasoningEffort,
  outputFormat,
  llmAttempt,
  maxTokensOverride,
  routerId,
}: DoSendParams) {
  const assistantMessageId = generateUUID();
  let servedReasoningEffort = reasoningEffort;

  const pendingToolCallProgress = new Map<string, PendingToolCallProgress>();

  // The oracle dry-runs each Script's text as it streams; its rows are what
  // every surface previews, so clients never parse programs. The registry
  // lets them go when the send settles; a completed send first publishes
  // each Script's rows from its complete text, which clients keep.
  let advertisedMcpTools: AdvertisedMcpTools | undefined;
  let scriptBindings: Promise<readonly ScriptBinding[]> | undefined;
  const oracleContext = {
    sessionId,
    cwd: getAgentWorkingDirectory(),
    bindings: () => {
      if (!advertisedMcpTools) {
        throw new MetaError(
          'A Script streamed before its request declared its tools'
        );
      }
      scriptBindings ??= getReplBindingSnapshot(sessionId, advertisedMcpTools);
      return scriptBindings;
    },
  };
  const observeScript = (
    id: string,
    name: string | undefined,
    input: Record<string, unknown>
  ) => {
    if (name !== undefined && name !== TOOL_LLM_ID_SCRIPT) return;
    // A delta names no tool; it belongs to a Script the oracle already has.
    if (name === undefined && !getScriptOracle().get(sessionId, id)) return;
    const text = typeof input.script === 'string' ? input.script : '';
    getScriptOracle().observe(id, text, oracleContext);
  };

  const emitToolCallProgress = (
    id: string,
    pending: PendingToolCallProgress
  ) => {
    if (pending.emitTimer !== null) {
      clearTimeout(pending.emitTimer);
      pending.emitTimer = null;
    }
    if (Object.keys(pending.partialInput).length === 0) {
      return;
    }
    const partialInput = pending.partialInput;
    pending.partialInput = {};
    pending.lastEmittedAt = Date.now();
    agentEventBus.emit(AgentEvent.ToolCallProgress, {
      id,
      partialInput,
      sessionId,
    });
  };

  const queueToolCallProgress = (
    id: string,
    partialInput: Record<string, unknown>
  ) => {
    let pending = pendingToolCallProgress.get(id);
    if (!pending) {
      pending = { partialInput: {}, lastEmittedAt: 0, emitTimer: null };
      pendingToolCallProgress.set(id, pending);
    }
    pending.partialInput = { ...pending.partialInput, ...partialInput };

    if (pending.emitTimer !== null) {
      return;
    }
    const elapsed = Date.now() - pending.lastEmittedAt;
    if (elapsed >= TOOL_CALL_PROGRESS_EMIT_INTERVAL_MS) {
      emitToolCallProgress(id, pending);
      return;
    }
    pending.emitTimer = setTimeout(() => {
      pending.emitTimer = null;
      emitToolCallProgress(id, pending);
    }, TOOL_CALL_PROGRESS_EMIT_INTERVAL_MS - elapsed);
  };

  const flushAllToolCallProgress = () => {
    for (const [id, pending] of pendingToolCallProgress) {
      emitToolCallProgress(id, pending);
    }
    pendingToolCallProgress.clear();
  };

  const discardAllToolCallProgress = () => {
    for (const pending of pendingToolCallProgress.values()) {
      if (pending.emitTimer !== null) {
        clearTimeout(pending.emitTimer);
        pending.emitTimer = null;
      }
    }
    pendingToolCallProgress.clear();
  };

  const discardFailedAttempt = () => {
    discardAllToolCallProgress();
    // The retry streams its Scripts under the same ids; their previews
    // start over with it.
    getScriptOracle().releaseSession(sessionId);
    const retractedMessageId = discardInFlightAssistantMessage?.();
    if (retractedMessageId) {
      // onMessageStart fires once per send, before the retry loop, so the
      // discarded draft must be reopened here under the same id. Otherwise
      // the retry's first delta would auto-create a draft with a random id
      // while the deltas emitted below still carry `assistantMessageId`, and
      // a third attempt would retract the wrong id. The callback that
      // discarded the draft already told the client it was retracted.
      startAssistantMessage(assistantMessageId);
    } else {
      clearUnfinishedToolCallInvocations();
    }
    setState((prev) => ({
      ...prev,
      status: {
        ...prev.status,
        invokingTools: false,
        retrying: true,
      },
    }));
  };

  let attemptCount = 0;
  const streamAssistantResponse = async (
    additionalCallbacks: DoSendCallbacks | undefined,
    llmCall: LlmCallSpanHandle
  ): Promise<StreamingResult> =>
    await sendMessage({
      conversationHistory,
      systemMessage,
      callbacks: {
        beginProviderRequestAttempt: () => {
          // A second attempt within one send is a retry: droid-core fires this
          // once per network attempt on every provider path, including
          // failures it surfaces from inside a 200 stream (Anthropic `error`
          // events, Gemini error envelopes). The previous attempt may already
          // have streamed text, thinking, or tool calls under the same message
          // id; drop them so they are neither duplicated in history nor resent
          // to the model on later turns.
          if (attemptCount > 0) {
            discardFailedAttempt();
          }
          attemptCount += 1;
          return llmCall.startInferenceRequest();
        },
        onProviderRequestAttemptComplete: (error) => {
          llmCall.endInferenceRequest(error);
        },
        onAuthenticationChange: (isAuthenticating) => {
          setWorkingState(
            isAuthenticating
              ? DroidWorkingState.Authenticating
              : DroidWorkingState.Thinking
          );
        },
        onRequestStream: () => {
          setWorkingState(DroidWorkingState.Thinking);
          setState((prev) => ({
            ...prev,
            status: {
              ...prev.status,
              state: AgentStatusState.Thinking,
              invokingTools: false,
              retrying: false,
            },
          }));
          agentEventBus.emit(AgentEvent.StreamingStart, { sessionId });
        },
        onStreamingComplete: (
          result: StreamingResult,
          wasAborted?: boolean
        ) => {
          // Aborted streams can skip onMessageComplete; flush here so no
          // throttled input is left behind or emitted after the turn ends.
          flushAllToolCallProgress();

          // Update OpenAI reasoning summary if available
          // The encrypted content and ID were already stored via onEncryptedThinking during streaming
          // Now we need to add the summary which becomes available at the end
          if (result.openaiReasoningSummary && addReasoningBlock) {
            // Call addReasoningBlock with undefined for content/id (won't overwrite existing)
            // and the summary to update the existing reasoning block
            addReasoningBlock(
              undefined,
              undefined,
              result.openaiReasoningSummary
            );
          }
          if (
            result.chatCompletionReasoningContent &&
            result.chatCompletionReasoningField &&
            addChatCompletionReasoning
          ) {
            addChatCompletionReasoning(
              result.chatCompletionReasoningField,
              result.chatCompletionReasoningContent
            );
          }

          // Finalize content blocks for interleaved thinking support
          if (result.contentBlocks && finalizeContentBlocks) {
            finalizeContentBlocks(result.contentBlocks);
          }

          const servedModelId =
            getServedFallbackModelId(result.contentBlocks) ?? modelId;
          if (!wasAborted && result.usage) {
            recordReportedPromptUsage({
              assistantMessageId,
              modelId: servedModelId,
              promptTokens:
                result.usage.inputTokens +
                (result.usage.cacheReadInputTokens ?? 0) +
                (result.usage.cacheCreationInputTokens ?? 0),
              requestMessages: conversationHistory,
            });
          }

          // Finalize the assistant message with OpenAI message ID and phase if available
          finalizeAssistantMessage({
            openaiMessageId: result.openaiMessageId,
            openaiPhase: result.openaiPhase,
            wasAborted,
            usedApiProvider: result.usedApiProvider,
            toolUses: result.toolUses,
            modelId: servedModelId,
            reasoningEffort: servedReasoningEffort,
            geminiNativeContent: result.geminiNativeContent,
          });
          // Note: Tool cancellation errors are handled by stopAgent() to avoid duplication

          agentEventBus.emit(AgentEvent.StreamingComplete, { sessionId });
        },
        onStreamingError: (error: Error) => {
          discardAllToolCallProgress();
          throw error;
        },
        // New streaming state callbacks
        onMessageStart: () => {
          startAssistantMessage(assistantMessageId);
          // Note: onStreamingStart was already called in onRequestStream
        },
        onTextDelta: (blockIndex: number, textChunk: string) => {
          llmCall.recordFirstToken();
          setWorkingState(DroidWorkingState.StreamingAssistantMessage);
          setState((prev) => {
            if (prev.status.state !== AgentStatusState.Streaming) {
              return {
                ...prev,
                status: {
                  ...prev.status,
                  state: AgentStatusState.Streaming,
                  retrying: false,
                },
              };
            }
            // Clear retrying flag once we get any text delta from the new attempt
            if (prev.status.retrying) {
              return {
                ...prev,
                status: {
                  ...prev.status,
                  retrying: false,
                },
              };
            }
            return prev;
          });
          appendAssistantText(blockIndex, textChunk);
          agentEventBus.emit(AgentEvent.AssistantTextDelta, {
            messageId: assistantMessageId,
            blockIndex,
            textDelta: textChunk,
            sessionId,
          });
        },
        onToolInputDelta: (
          id: string,
          partialInput: Record<string, unknown>
        ) => {
          llmCall.recordFirstToken();
          updateToolCallInput(id, partialInput);
          observeScript(id, undefined, partialInput);
          // Mark that the model is actively constructing tool invocations
          setState((prev) => ({
            ...prev,
            status: {
              ...prev.status,
              state: AgentStatusState.Streaming,
              retrying: false,
              invokingTools: true,
            },
          }));
          queueToolCallProgress(id, partialInput);
        },
        onMessageComplete: () => {
          // Adapters act on ToolInputComplete (e.g. ACP sends buffered tool
          // calls), so any throttled input must land first.
          flushAllToolCallProgress();
          agentEventBus.emit(AgentEvent.ToolInputComplete, { sessionId });

          // Message finalization is now handled in onStreamingComplete
        },
        onThinking: () => {
          setState((prev) => {
            if (prev.status.state !== AgentStatusState.Thinking) {
              return {
                ...prev,
                status: {
                  ...prev.status,
                  state: AgentStatusState.Thinking,
                  retrying: false,
                },
              };
            }
            if (prev.status.retrying) {
              return {
                ...prev,
                status: {
                  ...prev.status,
                  retrying: false,
                },
              };
            }
            return prev;
          });
        },
        onThinkingDelta: (blockIndex, delta, options) => {
          llmCall.recordFirstToken();
          // Append thinking delta progressively during streaming
          // This ensures thinking appears in UI before text/tools
          appendThinkingDelta(blockIndex, delta, options?.progressUpdate);
          agentEventBus.emit(AgentEvent.ThinkingTextDelta, {
            messageId: assistantMessageId,
            blockIndex,
            textDelta: delta,
            sessionId,
            ...(options?.progressUpdate && { progressUpdate: true }),
          });
        },
        onContentBlockComplete: (blockIndex: number, block) => {
          // When a content block completes streaming, mark it so it renders
          if (block.type === 'thinking') {
            const durationMs = markThinkingComplete(
              blockIndex,
              block.durationMs
            );
            agentEventBus.emit(AgentEvent.ThinkingBlockComplete, {
              messageId: assistantMessageId,
              blockIndex,
              sessionId,
              durationMs,
              ...(block.progressUpdate && { progressUpdate: true }),
            });
          } else if (block.type === 'text') {
            markTextComplete(blockIndex);
            agentEventBus.emit(AgentEvent.TextBlockComplete, {
              messageId: assistantMessageId,
              blockIndex,
              sessionId,
            });
          }
        },
        onEncryptedThinking: (
          encryptedContent: string,
          openaiReasoningId: string
        ) => {
          // Store encrypted reasoning content with the assistant message
          if (addReasoningBlock) {
            addReasoningBlock(encryptedContent, openaiReasoningId);
          } else {
            logInfo('[Agent] addReasoningBlock not provided!');
          }
        },
        onReasoningEffortChange: (from, to) => {
          servedReasoningEffort = to;
          onReasoningEffortChange?.(from, to);
        },
        onToolCatalogResolved: (descriptors) => {
          advertisedMcpTools = advertisedMcpToolsOf(descriptors);
          onToolCatalogResolved?.(advertisedMcpTools);
        },
        onPromptCacheSessionIdResolved,

        onToolUseDetected: (toolUse: {
          id: string;
          name: string;
          input: Record<string, unknown>;
          thoughtSignature?: string;
          namespace?: string;
        }) => {
          llmCall.recordFirstToken();
          setWorkingState(DroidWorkingState.StreamingAssistantMessage);
          // Add to UI immediately for streaming state management
          addToolCall(
            toolUse.id,
            toolUse.name,
            toolUse.input,
            toolUse.thoughtSignature,
            toolUse.namespace
          );
          setState((prev) => ({
            ...prev,
            status: {
              ...prev.status,
              state: AgentStatusState.Streaming,
              invokingTools: true,
            },
          }));

          agentEventBus.emit(AgentEvent.ToolCallStart, {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            sessionId,
          });
          // A client places a Script's preview on the newest block with its
          // id, which the start creates; a preview sent first lands on an
          // earlier turn's Script that reused the id.
          observeScript(toolUse.id, toolUse.name, toolUse.input);
          // Start carries the initial input, so deltas arriving inside the
          // first window coalesce onto the trailing timer.
          const existing = pendingToolCallProgress.get(toolUse.id);
          if (existing?.emitTimer != null) {
            clearTimeout(existing.emitTimer);
          }
          pendingToolCallProgress.set(toolUse.id, {
            partialInput: {},
            lastEmittedAt: Date.now(),
            emitTimer: null,
          });

          // Call additional callback if provided
          if (additionalCallbacks?.onToolUseDetected) {
            additionalCallbacks.onToolUseDetected(toolUse);
          }
        },
      },
      sessionId,
      assistantMessageId,
      modelId,
      fallbackCreditToken,
      isSpecMode,
      reasoningEffort,
      expectsProgress: true,
      outputFormat,
      maxTokensOverride,
      routerId,
    });

  const doSend = async (
    additionalCallbacks?: DoSendCallbacks
  ): Promise<StreamingResult> => {
    const llmCall = startLlmCall({
      sessionId,
      modelId,
      attempt: llmAttempt,
    });
    try {
      const result = await streamAssistantResponse(
        additionalCallbacks,
        llmCall
      );
      llmCall.end({ result });
      getScriptOracle().settleSession(sessionId);
      return result;
    } catch (error) {
      llmCall.end({ error });
      getScriptOracle().releaseSession(sessionId);
      throw error;
    }
  };

  return { doSend, assistantMessageId };
}
