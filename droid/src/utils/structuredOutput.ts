import {
  validateStructuredOutput,
  validateStructuredOutputSchema,
} from '@factory/droid-core/llms/client/structured-output';
import { StructuredOutputError } from '@factory/droid-core/llms/client/structured-output/errors';
import {
  buildFinalMessageStructuredOutputCorrection,
  buildMissingStructuredOutputToolReminder,
} from '@factory/droid-core/llms/client/structured-output/prompts';
import {
  StructuredOutputErrorCode,
  type OutputFormat,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  type FactoryDroidMessage,
  MessageContentBlockType,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { MetaError } from '@factory/logging/errors';

import { StructuredOutputObligation } from '@/core/StructuredOutputObligation';
import { MessageRole } from '@/hooks/enums';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';
import { generateUUID } from '@/utils/uuid';

/** Build the shared end-of-turn policy for tool-delivered structured output. */
export function createStructuredOutputContinuationProvider(
  obligation: StructuredOutputObligation
): () => Promise<string | null> {
  return async () => {
    const result = obligation.readResult();
    if (result) {
      if (validateStructuredOutput(result, obligation.outputFormat).ok) {
        return null;
      }
      throw new StructuredOutputError({
        code: StructuredOutputErrorCode.SchemaValidationFailed,
        message: 'The structured output result does not match its schema.',
      });
    }
    if (obligation.requestCorrection()) {
      return wrapInSystemReminder(buildMissingStructuredOutputToolReminder());
    }
    throw new StructuredOutputError({
      code: StructuredOutputErrorCode.MissingStructuredOutput,
      message:
        'StructuredOutput was not recorded after repeated correction attempts.',
    });
  };
}

function buildLlmOnlySystemMessage(text: string): FactoryDroidMessage {
  const now = Date.now();
  return {
    id: generateUUID(),
    role: MessageRole.System,
    content: [{ type: MessageContentBlockType.Text, text }],
    visibility: MessageVisibility.LLMOnly,
    createdAt: now,
    updatedAt: now,
  };
}

export function validateStructuredOutputText(
  candidate: string,
  outputFormat: OutputFormat
) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (error) {
    return {
      ok: false as const,
      code: StructuredOutputErrorCode.InvalidStructuredOutput,
      message:
        error instanceof Error
          ? `Final response must be valid JSON: ${error.message}`
          : 'Final response must be valid JSON.',
    };
  }

  return validateStructuredOutput(parsed, outputFormat);
}

/** Compile-check a StructuredOutput contract before it reaches the model. */
export function assertValidStructuredOutputFormat(
  outputFormat: OutputFormat
): void {
  const compileCheck = validateStructuredOutputSchema(outputFormat, {
    rejectUnknownKeywords: true,
  });
  if (!compileCheck.ok) {
    throw new MetaError('Structured output schema is invalid');
  }
  if (outputFormat.schema.type !== 'object') {
    throw new MetaError(
      'Structured output schema must describe an object root'
    );
  }
}

export function buildStructuredOutputRetryMessage(params: {
  candidate: string;
  errorMessage: string;
  outputFormat: OutputFormat;
}): FactoryDroidMessage {
  return buildLlmOnlySystemMessage(
    buildFinalMessageStructuredOutputCorrection(params)
  );
}
