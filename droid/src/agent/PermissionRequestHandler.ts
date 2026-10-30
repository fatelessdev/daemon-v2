import { ToolConfirmationOutcome } from '@factory/droid-sdk-core/protocol/droid';
import { logInfo } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';

import { processConfirmationOutcome } from '@/agent/tool-confirmation';
import type {
  PermissionResponse,
  ResolvedPermissionResponse,
  ToolConfirmationBatch,
} from '@/agent/types';
import { schedulePromptCachePromotion } from '@/services/promptCachePromotion';
import { withAgentWait } from '@/telemetry/agent/AgentTelemetry';
import { AgentWaitKind } from '@/telemetry/agent/enums';

/**
 * PermissionRequestHandler provides unified permission request handling
 * for all execution modes.
 *
 * It encapsulates the common logic for:
 * 1. Building permission request payloads
 * 2. Processing permission responses
 * 3. Determining which tools are approved
 *
 * Each mode provides a permission transport callback that handles
 * the actual user interaction (UI, JSON-RPC, ACP protocol).
 *
 * Usage:
 * ```typescript
 * const handler = new PermissionRequestHandler(async (batch) => {
 *   // Mode-specific: show UI, send JSON-RPC request, etc.
 *   return { outcome: ToolConfirmationOutcome.Proceed };
 * });
 *
 * const approvedToolIds = await handler.requestPermission(batch);
 * ```
 */
interface PermissionRequestContext {
  signal?: AbortSignal;
  sessionId?: string;
}

type PermissionTransport = (
  batch: ToolConfirmationBatch,
  context?: PermissionRequestContext
) => Promise<PermissionResponse>;

export class PermissionRequestHandler {
  private readonly requestFn: PermissionTransport;

  constructor(requestFn: PermissionTransport) {
    this.requestFn = requestFn;
  }

  /**
   * Request permission for a batch of tools.
   * Returns approved tool IDs and the outcome chosen by the user.
   */
  async requestPermission(
    batch: ToolConfirmationBatch,
    context?: PermissionRequestContext
  ): Promise<ResolvedPermissionResponse> {
    const signal = context?.signal;
    if (signal?.aborted) {
      throw new ToolAbortError();
    }
    if (batch.toolUses.length === 0) {
      return {
        approvedToolIds: [],
        outcome: ToolConfirmationOutcome.Cancel,
      };
    }

    logInfo('[PermissionRequestHandler] Requesting permission', {
      count: batch.toolUses.length,
      toolIds: batch.toolUses.map((t) => t.toolName),
    });

    let abortListener: () => void = () => undefined;
    const aborted = new Promise<never>((_, reject) => {
      abortListener = () => reject(new ToolAbortError());
      signal?.addEventListener('abort', abortListener, { once: true });
    });
    let response: Awaited<ReturnType<PermissionTransport>>;
    try {
      if (context?.sessionId) {
        schedulePromptCachePromotion(context.sessionId);
      }
      response = await withAgentWait({
        sessionId: context?.sessionId,
        kind: AgentWaitKind.Permission,
        toolCount: batch.toolUses.length,
        run: () => Promise.race([this.requestFn(batch, context), aborted]),
        successOutcome: (result) => result.outcome,
      });
    } finally {
      signal?.removeEventListener('abort', abortListener);
    }
    if (signal?.aborted) {
      throw new ToolAbortError();
    }

    logInfo('[PermissionRequestHandler] Received response', {
      outcome: response.outcome,
      toolIds: response.approvedToolIds,
    });

    const approvedToolIds = processConfirmationOutcome({
      outcome: response.outcome,
      tools: batch.toolUses,
      approvedToolIds: response.approvedToolIds,
    });

    logInfo('[PermissionRequestHandler] Processed outcome', {
      toolIds: approvedToolIds,
      count: approvedToolIds.length,
    });

    return { ...response, approvedToolIds };
  }
}
