import {
  ThinkingDisplay,
  type ApiProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';

import {
  extractHttpStatus,
  extractProviderErrorType,
  isPossibleThinkingDisplayRejection,
} from '../errors/utils';

// Provider and model pairs that refused `thinking.display: "updates"`. Later
// requests on a refused pair skip the display for the rest of the process.
const thinkingDisplayRefusedRoutes = new Set<string>();

function thinkingDisplayRouteKey(
  apiProvider: ApiProvider | undefined,
  model: string
): string {
  return `${apiProvider ?? 'default'}:${model}`;
}

export function resetThinkingDisplayRefusalsForTesting(): void {
  thinkingDisplayRefusedRoutes.clear();
}

/**
 * One Anthropic send's progress-update requests: which display each attempt
 * asks for, and one retry without updates when a provider refuses them.
 */
export function createThinkingDisplayFallback({
  sessionThinkingDisplay,
  model,
  sessionId,
}: {
  sessionThinkingDisplay: ThinkingDisplay | undefined;
  model: string;
  sessionId: string;
}) {
  let attemptUsedUpdates = false;
  let updatesAttemptProvider: ApiProvider | undefined;

  return {
    /** The display to request on this provider: none once it refused updates. */
    displayFor(apiProvider: ApiProvider | undefined) {
      return thinkingDisplayRefusedRoutes.has(
        thinkingDisplayRouteKey(apiProvider, model)
      )
        ? undefined
        : sessionThinkingDisplay;
    },

    /**
     * Records whether the attempt about to be sent asks for updates, and
     * returns whether its thinking blocks are progress updates for the user.
     */
    recordAttempt(
      thinking: { type?: string; display?: string } | undefined,
      apiProvider: ApiProvider | undefined
    ): boolean {
      attemptUsedUpdates = thinking?.display === ThinkingDisplay.Updates;
      if (attemptUsedUpdates) updatesAttemptProvider = apiProvider;
      // between_tools rejects a display field, yet its thinking blocks are
      // always user-facing progress notes.
      return (
        attemptUsedUpdates ||
        (thinking?.type === 'between_tools' &&
          sessionThinkingDisplay === ThinkingDisplay.Updates)
      );
    },

    /**
     * Runs `send`. When its last attempt asked for updates and the provider
     * refused them, records the route and runs `send` once more without them.
     */
    async send<T>(send: () => Promise<T>, signal: AbortSignal): Promise<T> {
      try {
        return await send();
      } catch (error) {
        if (
          !attemptUsedUpdates ||
          signal.aborted ||
          !isPossibleThinkingDisplayRejection(error)
        ) {
          throw error;
        }
        const refusedRoute = thinkingDisplayRouteKey(
          updatesAttemptProvider,
          model
        );
        const recordedRefusal = !thinkingDisplayRefusedRoutes.has(refusedRoute);
        thinkingDisplayRefusedRoutes.add(refusedRoute);
        let result: T;
        try {
          result = await send();
        } catch (retryError) {
          // It failed without the display too, so the refusal was not about it.
          // A concurrent request may have recorded the route, so leave its entry.
          if (recordedRefusal)
            thinkingDisplayRefusedRoutes.delete(refusedRoute);
          throw retryError;
        }
        logWarn(
          '[LLM] Provider refused thinking display updates; later requests on this provider and model skip them',
          {
            modelId: model,
            apiProvider: updatesAttemptProvider,
            sessionId,
            statusCode: extractHttpStatus(error),
            reason: extractProviderErrorType(error),
          }
        );
        return result;
      }
    },
  };
}
