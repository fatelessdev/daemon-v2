/**
 * Daemon (Hackbot v8): ClientToolExecutor wrapping `callHackbotGateway`.
 */
import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

import { isHackbotAirgapSession } from '@/sandbox/hackbotAirgap';
import { getSessionService } from '@/services/SessionService';
import {
  buildGatewayPayload,
  callHackbotGateway,
  type HackbotGatewayCaller,
} from '@/tools/hackbot/client';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

export {
  buildGatewayPayload,
  callHackbotGateway,
  type HackbotGatewayCaller,
  type HackbotGatewayRequest,
} from '@/tools/hackbot/client';

export class HackbotGatewayToolExecutor<
  TParams extends Record<string, unknown> = Record<string, unknown>,
> implements
    ClientToolExecutor<
      CliClientSpecificToolDependencies,
      Record<string, unknown>,
      never,
      TParams
    >
{
  constructor(
    private readonly toolId: string,
    private readonly caller: HackbotGatewayCaller = callHackbotGateway
  ) {}

  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: TParams
  ): AsyncGenerator<DraftToolFeedback<Record<string, unknown>>> {
    const sessionService = getSessionService();
    if (!isHackbotAirgapSession(sessionService)) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        userError: `${this.toolId} is only available inside hackbot-airgap sessions`,
        llmError: `${this.toolId} is only available inside hackbot-airgap sessions`,
      };
      return;
    }
    const payload = buildGatewayPayload(this.toolId, parameters, {
      capToken: sessionService.getHbCapToken(),
      sessionId: sessionService.getCurrentSessionId(),
      sessionTitle: sessionService.getSessionTitle(),
    });
    try {
      const response = await this.caller(payload, {
        socketPath: sessionService.getHbSandbox()?.socketPath,
        signal: dependencies.abortSignal,
      });
      if (response.ok === false) {
        const message = String(response.error ?? 'Hackbot gateway refused request');
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.ToolInternalError,
          userError: message,
          llmError: message,
        };
        return;
      }
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: response,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        userError: message,
        llmError: message,
      };
    }
  }
}
