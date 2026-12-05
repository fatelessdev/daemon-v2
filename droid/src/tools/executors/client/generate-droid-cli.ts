import { z } from 'zod';

import { LLMMessageCallType, ProviderRoutingSource } from '@factory/common/llm';
import { ToolExecutionErrorType } from '@factory/common/session';
import {
  PROXY_API_KEY_PLACEHOLDER,
  PROXY_UNREAD_SDK_HEADERS,
} from '@factory/droid-core/llms/client/constants';
import { RetryStrategy } from '@factory/droid-core/llms/client/enums';
import { sendCompletion } from '@factory/droid-core/llms/client/sendMessage';
import { ExplicitHeadersAnthropic } from '@factory/droid-core/llms/provider/anthropic/client';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import {
  ApiProvider,
  isCustomModelID,
} from '@factory/droid-sdk-core/protocol/llm';
import { logException, logWarn } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import {
  getCustomModelCredentialTrust,
  type SettingsOrigin,
} from '@factory/runtime/settings';
import { assertNever } from '@factory/utils/errors';
import { DEFAULT_DROID_GENERATOR_MODEL } from '@factory/utils/llm';
import { findCustomModel } from '@factory/utils/models';
import {
  isByokOnlyPolicy,
  resolveByokInferenceModel,
  resolveByokSessionModel,
} from '@factory/utils/models/policy';

import { BackendClient } from '@/api/BackendClient';
import {
  createProxyHeaders,
  getManagedLlmProxyUrls,
  getManagedLlmTransport,
  resolveSessionWorkstreamId,
} from '@/llm-proxy/utils';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { untilAborted } from '@/sandbox/sandboxGuard';
import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { GENERATOR_SYSTEM_PROMPT } from '@/tools/executors/client/constants';
import type {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';
import { sanitizeDroidName } from '@/utils/droids/paths';

import type { CustomModel } from '@factory/common/settings';

interface GenerateDroidParams {
  description: string;
  location?: 'project' | 'personal';
}

interface GenerateDroidResult {
  identifier: string;
  description: string;
  systemPrompt: string;
}

// Internal schema for LLM response validation
const llmResponseSchema = z.object({
  identifier: z.string(),
  description: z.string(),
  systemPrompt: z.string(),
});

// Generated configs run near 2,000 tokens and the prompt sets no upper bound,
// so this needs headroom; the Anthropic SDK refuses non-streaming requests
// above about 21,000.
const GENERATOR_MAX_OUTPUT_TOKENS = 8192;

interface GeneratorCompletion {
  text: string;
  stopReason: string | null | undefined;
  outputTokens: number | undefined;
}

type GeneratorRoute =
  | {
      kind: 'customer-model';
      modelId: string;
      model: CustomModel;
      origin: SettingsOrigin;
    }
  | { kind: 'managed' }
  | { kind: 'unavailable' };

const GENERATION_FAILED_LOG_MESSAGE =
  '[Tool] Failed to generate droid configuration';

/**
 * A BYOK-only organization generates droids on its own model, so the
 * description never reaches Factory-managed inference; with no eligible
 * custom model it gets none. That is the policy an organization with managed
 * inference disabled resolves to, and the one an organization that chose
 * BYOK-only set. The choice waits for
 * the org settings load; a degraded load keeps the last policy, as the
 * BYOK-only send check does.
 *
 * The pick, the session's own model included, is limited to models the
 * organization or the user configured: a repository's settings must not
 * choose where the description goes. The standalone create form runs this
 * outside any turn, so the session model may not have received anything yet.
 */
async function resolveGeneratorRoute(
  abortSignal: AbortSignal | undefined
): Promise<GeneratorRoute> {
  const settings = getSettingsService();
  // A failed load keeps the last policy, as a degraded one does.
  await untilAborted(
    settings.waitForOrgSettingsApplied().catch(() => false),
    abortSignal
  );
  const policy = settings.getModelPolicy();
  if (!isByokOnlyPolicy(policy)) {
    return { kind: 'managed' };
  }
  const customModels = settings.getCustomModels();
  const trustedModels = customModels.filter(
    (model) =>
      // A legacy row's unprefixed id reads as a built-in model's source.
      getCustomModelCredentialTrust(
        settings.getModelSource(
          isCustomModelID(model.id) ? model.id : `custom:${model.model}`
        )
      ).allowCommands
  );
  const pin = getSessionService().getActiveModel();
  const options = {
    customModels: trustedModels,
    policy,
    environment: getAgentProcessHost().env(),
  };
  const modelId =
    resolveByokInferenceModel({ requestedModelId: pin, ...options }) ??
    resolveByokSessionModel({ pin, ...options });
  // The trusted list, so an alias cannot resolve to an untrusted row.
  const model = modelId ? findCustomModel(modelId, trustedModels) : null;
  const origin = modelId ? settings.getModelSource(modelId) : undefined;
  return modelId && model && origin
    ? { kind: 'customer-model', modelId, model, origin }
    : { kind: 'unavailable' };
}

/**
 * The system prompt may itself contain braces, so the object spans the first
 * `{` to the last `}`; JSON.parse rejects a truncated object.
 */
function parseGeneratedConfig({
  text,
  stopReason,
  outputTokens,
}: GeneratorCompletion): unknown {
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  try {
    return JSON.parse(json);
  } catch (error) {
    throw new MetaError('Failed to parse JSON from LLM response', {
      cause: error,
      value: { stopReason, outputTokens, textLength: text.length },
    });
  }
}

export class GenerateDroidCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  GenerateDroidResult,
  never,
  GenerateDroidParams
> {
  private readonly backendClient = new BackendClient();

  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: GenerateDroidParams
  ): AsyncGenerator<DraftToolFeedback<GenerateDroidResult>> {
    const { description } = parameters;
    let route: GeneratorRoute | undefined;

    // Validate inputs
    if (!description || description.trim().length < 10) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'Description must be at least 10 characters',
        userError: 'Please provide a more detailed description of the droid',
      };
      return;
    }

    try {
      // Check abort signal
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }

      // Get session for API authentication
      const sessionService = getSessionService();
      const sessionId =
        sessionService.getCurrentSessionId() ||
        (await sessionService.createNewSession({
          firstUserMessage: 'Generate droid',
        }));

      route = await resolveGeneratorRoute(dependencies.abortSignal);
      if (route.kind === 'unavailable') {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.EnvironmentStateError,
          llmError:
            "Droid generation must use one of the organization's own models, and none is configured or allowed.",
          userError:
            'Your organization requires its own model to generate droids, and none is available. Ask an admin to add a custom model, or add one in your settings.',
        };
        return;
      }

      let completion: GeneratorCompletion;
      switch (route.kind) {
        case 'customer-model':
          completion = await this.generateWithCustomerModel(
            route,
            description,
            sessionId,
            dependencies.abortSignal
          );
          break;
        case 'managed':
          completion = await this.generateWithClaude(
            description,
            sessionId,
            dependencies.abortSignal
          );
          break;
        default:
          return assertNever(route);
      }

      // Normalize and validate the configuration
      const result = this.normalizeConfig(parseGeneratedConfig(completion));

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: result,
      };
    } catch (error) {
      if (error instanceof ToolAbortError) {
        throw error;
      }

      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      // A customer provider's error text and causes can quote the request,
      // and with it the user's description.
      if (route?.kind === 'customer-model') {
        logWarn(GENERATION_FAILED_LOG_MESSAGE, {
          errorName: error instanceof Error ? error.name : undefined,
        });
      } else {
        logException(error, GENERATION_FAILED_LOG_MESSAGE);
      }

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `Error generating droid: ${errorMessage}`,
        userError: `Failed to generate droid configuration. Please try again.`,
      };
    }
  }

  /** Sends the generator prompt to a customer-configured model, never the Factory proxy. */
  private async generateWithCustomerModel(
    {
      modelId,
      model,
      origin,
    }: Extract<GeneratorRoute, { kind: 'customer-model' }>,
    description: string,
    sessionId: string,
    abortSignal?: AbortSignal
  ): Promise<GeneratorCompletion> {
    const { content, stopReason, usage } = await sendCompletion(
      createOneShotSendMessageClient({
        messageCallType: LLMMessageCallType.ToolCall,
        retryStrategy: RetryStrategy.Interactive,
        emitLlmRetryStatus: true,
        omitErrorDetailFromLogs: true,
        // Bound to the row chosen above: a send that re-resolved the id from
        // live settings would move a model removed meanwhile onto a Factory
        // model through the managed proxy.
        customModels: { models: [model], origin },
      }),
      {
        modelId,
        systemPrompt: GENERATOR_SYSTEM_PROMPT,
        userContent: this.buildPrompt(description),
        maxTokensOverride: GENERATOR_MAX_OUTPUT_TOKENS,
        sessionId,
        abortSignal,
      }
    );
    // An aborted completion resolves with the text received so far.
    if (abortSignal?.aborted) throw new ToolAbortError();
    return { text: content, stopReason, outputTokens: usage.outputTokens };
  }

  private async generateWithClaude(
    description: string,
    sessionId: string,
    abortSignal?: AbortSignal
  ): Promise<GeneratorCompletion> {
    // Managed traffic has to follow the deployment-selected proxy root: on
    // prem, routing this one call to the control plane would leak the user's
    // droid description off the deployment.
    const anthropic = new ExplicitHeadersAnthropic({
      apiKey: PROXY_API_KEY_PLACEHOLDER,
      defaultHeaders: PROXY_UNREAD_SDK_HEADERS,
      baseURL: getManagedLlmProxyUrls(this.backendClient)
        .anthropicMessagesBaseUrl,
      fetch: getManagedLlmTransport(this.backendClient),
    });

    const headers = await createProxyHeaders({
      sessionId,
      proxyApiProvider: ApiProvider.ANTHROPIC,
      providerRoutingSource: ProviderRoutingSource.CallerPinned,
      workstreamId: resolveSessionWorkstreamId(sessionId),
    });

    const prompt = this.buildPrompt(description);

    const response = await anthropic.messages.create(
      {
        model: DEFAULT_DROID_GENERATOR_MODEL,
        max_tokens: GENERATOR_MAX_OUTPUT_TOKENS,
        system: GENERATOR_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: prompt,
          },
        ],
      },
      {
        headers,
        signal: abortSignal,
      }
    );

    // Extract text from response
    const text = response.content
      .filter((block) => block.type === 'text')
      .map((block) => (block as { type: 'text'; text: string }).text)
      .join('');

    return {
      text,
      stopReason: response.stop_reason,
      // Diagnostic only, and a proxy response can omit it.
      outputTokens: response.usage?.output_tokens,
    };
  }

  private buildPrompt(description: string): string {
    return `USER PROVIDED THIS INITIAL DESCRIPTION:
"""
${description}
"""

You are designing a specialized software-engineering droid. Your job:
1. Expand the user's description into a richer, more precise mission statement (2-4 sentences). Cover responsibilities, boundaries, and any success criteria. This becomes the droid's description.
2. Write a detailed system prompt that begins with "You are a ...". Give specific instructions about goals, tone, priorities, required outputs, and pitfalls to avoid.
3. Produce a concise kebab-case identifier derived from the enhanced description.

Hard constraints:
- DO NOT mention tools, capabilities, or model choices.
- The description must be at least 120 characters.
- The system prompt must be at least 200 characters and provide concrete guidance.
- Output JSON only with exactly these keys:
  {
    "identifier": string,
    "description": string,
    "systemPrompt": string
  }
- No prose outside the JSON.`;
  }

  private normalizeConfig(raw: unknown): GenerateDroidResult {
    // Validate against schema
    const parseResult = llmResponseSchema.safeParse(raw);
    if (!parseResult.success) {
      throw new MetaError('Invalid configuration structure from LLM', {
        value: { zodErrors: parseResult.error.errors },
      });
    }

    const config = parseResult.data;

    // Sanitize and validate identifier
    const sanitizedIdentifier = sanitizeDroidName(config.identifier);
    if (!sanitizedIdentifier) {
      throw new MetaError('Generated identifier is invalid', {
        value: { length: config.identifier.length },
      });
    }

    const refinedDescription = config.description.trim();
    if (refinedDescription.length < 120) {
      throw new MetaError('Generated description is too short', {
        value: { length: refinedDescription.length },
      });
    }

    const systemPrompt = config.systemPrompt.trim();
    if (systemPrompt.length < 200) {
      throw new MetaError('System prompt is too short', {
        value: { length: systemPrompt.length },
      });
    }

    return {
      identifier: sanitizedIdentifier,
      description: refinedDescription,
      systemPrompt,
    };
  }
}
