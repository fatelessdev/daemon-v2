import { z } from 'zod';

import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import { LLMOperation, ProviderRoutingSource } from '@factory/common/llm';
import { ToolExecutionErrorType } from '@factory/common/session';
import {
  PROXY_API_KEY_PLACEHOLDER,
  PROXY_UNREAD_SDK_HEADERS,
} from '@factory/droid-core/llms/client/constants';
import { ExplicitHeadersAnthropic } from '@factory/droid-core/llms/provider/anthropic/client';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';
import { logException } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { getCustomerPremOrigin } from '@factory/runtime/auth';
import { DEFAULT_DROID_GENERATOR_MODEL } from '@factory/utils/llm';
import { warnByokOnlyUnenforced } from '@factory/utils/models/policy';

import { BackendClient } from '@/api/BackendClient';
import { getRuntimeAuthConfig } from '@/environment';
import {
  createManagedLlmFetch,
  createProxyHeaders,
  getManagedLlmProxyUrls,
} from '@/llm-proxy/utils';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';
import { sanitizeDroidName } from '@/utils/droids/paths';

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

      // Generate configuration using Claude 4.5 Sonnet
      const config = await this.generateWithClaude(
        description,
        sessionId,
        dependencies.abortSignal
      );

      // Normalize and validate the configuration
      const result = this.normalizeConfig(config);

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
      logException(error, '[Tool] Failed to generate droid configuration');

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `Error generating droid: ${errorMessage}`,
        userError: `Failed to generate droid configuration. Please try again.`,
      };
    }
  }

  private async generateWithClaude(
    description: string,
    sessionId: string,
    abortSignal?: AbortSignal
  ): Promise<unknown> {
    // Managed traffic has to follow the deployment-selected proxy root: on
    // prem, routing this one call to the control plane would leak the user's
    // droid description off the deployment.
    warnByokOnlyUnenforced({
      policy: getSettingsService().getModelPolicy(),
      operation: LLMOperation.GenerateDroid,
      scope: sessionId,
    });
    const anthropic = new ExplicitHeadersAnthropic({
      apiKey: PROXY_API_KEY_PLACEHOLDER,
      defaultHeaders: PROXY_UNREAD_SDK_HEADERS,
      baseURL: getManagedLlmProxyUrls(this.backendClient)
        .anthropicMessagesBaseUrl,
      ...(getCustomerPremOrigin(getRuntimeAuthConfig())
        ? { fetch: createManagedLlmFetch(this.backendClient) }
        : {}),
    });

    const headers = await createProxyHeaders({
      sessionId,
      proxyApiProvider: ApiProvider.ANTHROPIC,
      providerRoutingSource: ProviderRoutingSource.CallerPinned,
    });

    const prompt = this.buildPrompt(description);

    const response = await anthropic.messages.create(
      {
        model: DEFAULT_DROID_GENERATOR_MODEL,
        max_tokens: 2048,
        system: `${YOU_ARE_DROID_SYSTEM_PROMPT} You are a specialized droid configuration generator. Create configurations that EXACTLY match the user's description. Create specialized assistants by default; create a general-purpose assistant when the user explicitly requests one.`,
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

    // Parse JSON from response
    const jsonMatch = text.match(/\{[\s\S]*?\}/);
    if (!jsonMatch) {
      throw new MetaError('Failed to extract JSON from LLM response', {
        value: { responsePreview: text.slice(0, 200) },
      });
    }

    try {
      return JSON.parse(jsonMatch[0]);
    } catch (e) {
      throw new MetaError('Failed to parse JSON from LLM response', {
        value: {
          parseError: e instanceof Error ? e.message : 'Unknown parse error',
          json: jsonMatch[0],
        },
      });
    }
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
        value: {
          zodErrors: parseResult.error.errors,
          raw,
        },
      });
    }

    const config = parseResult.data;

    // Sanitize and validate identifier
    const sanitizedIdentifier = sanitizeDroidName(config.identifier);
    if (!sanitizedIdentifier) {
      throw new MetaError('Generated identifier is invalid', {
        value: { original: config.identifier },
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
