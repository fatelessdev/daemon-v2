import React from 'react';

import {
  DroidWorkingState,
  type OutputFormat,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ChatCompletionReasoningField,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  FactoryDroidMessage,
  FactoryDroidMessageWithCaching,
  TextBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo } from '@factory/logging';

import type { FinalizeAssistantMessageParams } from '@/core/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { AgentStatusState } from '@/hooks/enums';
import { AgentState } from '@/hooks/types';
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
    allowContextLimitS3Logging?: boolean;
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
  }) => Promise<StreamingResult>;
  setState: React.Dispatch<React.SetStateAction<AgentState>>;
  setWorkingState: (state: DroidWorkingState) => void;
  startAssistantMessage: (id?: string) => void;
  appendAssistantText: (blockIndex: number, textChunk: string) => void;
  updateToolCallInput: (
    id: string,
    partialInput: Record<string, unknown>
  ) => void;
  updateThinkingBlock: (
    thinkingContent: string,
    thinkingSignature?: string
  ) => void;
  appendThinkingDelta: (blockIndex: number, delta: string) => void;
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
  // Controls whether context-limit errors should be logged to S3 at this stage
  // We disable logging before compaction and enable it for post-compaction retries
  allowContextLimitS3Logging?: boolean;
  clearUnfinishedToolCallInvocations: () => void;
  /**
   * Drops the partially streamed assistant message when an attempt fails
   * mid-stream and is retried, returning its id so listeners can retract it.
   */
  discardInFlightAssistantMessage?: () => string | undefined;
  onReasoningEffortChange?: (
    from: ReasoningEffort,
    to: ReasoningEffort
  ) => void;
  onRequestHistoryPrepared?: StreamingCallbacks['onRequestHistoryPrepared'];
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
  updateThinkingBlock: _updateThinkingBlock,
  appendThinkingDelta,
  markThinkingComplete,
  markTextComplete,
  finalizeAssistantMessage,
  addToolCall,
  addChatCompletionReasoning,
  addReasoningBlock,
  finalizeContentBlocks,
  allowContextLimitS3Logging,
  clearUnfinishedToolCallInvocations,
  discardInFlightAssistantMessage,
  onReasoningEffortChange,
  onRequestHistoryPrepared,
  onPromptCacheSessionIdResolved,
  modelId,
  isSpecMode,
  reasoningEffort,
  outputFormat,
  llmAttempt,
  maxTokensOverride,
}: DoSendParams) {
  const assistantMessageId = generateUUID();

  const pendingToolCallProgress = new Map<string, PendingToolCallProgress>();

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
    const retractedMessageId = discardInFlightAssistantMessage?.();
    if (retractedMessageId) {
      agentEventBus.emit(AgentEvent.AssistantMessageRetracted, {
        messageId: retractedMessageId,
        sessionId,
      });
      // onMessageStart fires once per send, before the retry loop, so the
      // discarded draft must be reopened here under the same id. Otherwise
      // the retry's first delta would auto-create a draft with a random id
      // while the deltas emitted below still carry `assistantMessageId`, and
      // a third attempt would retract the wrong id.
      startAssistantMessage(assistantMessageId);
    } else {
      clearUnfinishedToolCallInvocations();
    }
    setState((prev) => ({
      ...prev,
      status: {
        ...prev.status,
        invokingTools: false,
        toolUseCount: 0,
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
      allowContextLimitS3Logging,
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
              toolUseCount: 0,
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
          // NOTE: Don't call updateThinkingBlock here - thinking content is already
          // accumulated via appendThinkingDelta during streaming. The signature will be
          // added by finalizeContentBlocks below.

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

          // Finalize the assistant message with OpenAI message ID and phase if available
          finalizeAssistantMessage({
            openaiMessageId: result.openaiMessageId,
            openaiPhase: result.openaiPhase,
            wasAborted,
            usedApiProvider: result.usedApiProvider,
            toolUses: result.toolUses,
            geminiReplayMetadata: result.geminiNativeContent
              ? {
                  geminiNativeContent: result.geminiNativeContent,
                  modelId,
                  apiProvider: result.usedApiProvider,
                }
              : undefined,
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
        onThinkingDelta: (blockIndex: number, delta: string) => {
          llmCall.recordFirstToken();
          // Append thinking delta progressively during streaming
          // This ensures thinking appears in UI before text/tools
          appendThinkingDelta(blockIndex, delta);
          agentEventBus.emit(AgentEvent.ThinkingTextDelta, {
            messageId: assistantMessageId,
            blockIndex,
            textDelta: delta,
            sessionId,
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
        onReasoningEffortChange,
        onRequestHistoryPrepared,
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
          // Increment tool use count during streaming
          setState((prev) => ({
            ...prev,
            status: {
              ...prev.status,
              state: AgentStatusState.Streaming,
              invokingTools: true,
              toolUseCount: (prev.status.toolUseCount ?? 0) + 1,
            },
          }));

          agentEventBus.emit(AgentEvent.ToolCallStart, {
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
            sessionId,
          });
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
      return result;
    } catch (error) {
      llmCall.end({ error });
      throw error;
    }
  };

  return { doSend, assistantMessageId };
}
