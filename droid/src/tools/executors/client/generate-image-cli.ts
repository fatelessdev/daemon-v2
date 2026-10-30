import fs from 'fs/promises';
import path from 'path';

import mime from 'mime';

import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import { LLMMessageCallType } from '@factory/common/llm';
import { ToolExecutionErrorType } from '@factory/common/session';
import { RetryStrategy } from '@factory/droid-core/llms/client/enums';
import { sendImageCompletion } from '@factory/droid-core/llms/client/sendMessage';
import { isContentModerationError } from '@factory/droid-core/llms/errors';
import { normalizeImageMediaType } from '@factory/droid-core/messages/utils';
import { GenerateImageToolInput } from '@factory/droid-core/tools/definitions';
import {
  MAX_GENERATE_IMAGE_INPUT_BYTES,
  MAX_GENERATE_IMAGE_INPUT_DIMENSION_PX,
  MAX_GENERATE_IMAGE_INPUT_IMAGE_BYTES,
} from '@factory/droid-core/tools/definitions/cli/constants';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import {
  ImageBlock,
  MessageContentBlockType,
  TextBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logWarn } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import {
  resolveGenerateImageInputImageConstraints,
  type GenerateImageInputImageConstraints,
} from '@factory/utils/image-models';
import { loggableModelRef } from '@factory/utils/llm';

import { ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getImageStorage } from '@/services/imageStorage';
import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';
import { getSettingsService } from '@/services/SettingsService';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { compressImageForLLM } from '@/utils/images/compressForLLM';
import { MAX_LLM_IMAGE_SIZE_BYTES } from '@/utils/images/constants';
import { sanitizeInlineText } from '@/utils/sanitizeInlineText';

// Both prompts must start with YOU_ARE_DROID_SYSTEM_PROMPT: the backend LLM
// proxy rejects requests whose system prompt does not carry that prefix.
// Only Gemini reads the rest: the OpenAI Images API has no instructions
// channel, so `buildImageGenerateParams` and `buildImageEditParams` send
// only the user text upstream.
// Gemini image models can also answer in text alone, hence the explicit
// "respond with the image" line.
const GENERATE_IMAGE_SYSTEM_PROMPT = `${YOU_ARE_DROID_SYSTEM_PROMPT} Produce a single image that faithfully matches the description in the user message, and respond with the generated image itself, not a text description of it. Follow the description literally: render any quoted text exactly as written and only once, in the typography it describes; use any aspect ratio, orientation, or format it names (for example a 9:16 vertical poster or a 21:9 wide shot); and keep diagrams, labels, and real-world details factually accurate. Treat exclusions such as "no text" or "no watermark" as hard constraints and leave those areas clean. Do not ask clarifying questions.`;

// Edit-mode variant, sent when the call carries reference images: they are
// the subject being changed, not loose inspiration for a fresh image.
const EDIT_IMAGE_SYSTEM_PROMPT = `${YOU_ARE_DROID_SYSTEM_PROMPT} Produce a single image that applies the description in the user message to the images that follow it, and respond with the edited image itself, not a text description of it. Treat those images as the subject to change and keep everything the description does not mention, including identity, pose, composition, camera angle, lighting, style, and any existing text. Unless the description asks for a different size or layout, keep the exact aspect ratio and framing of Image 1 and keep every unchanged element, including text, at the same position and size. The images are numbered in the order they follow the message, starting at Image 1; when the description gives an image a role (for example the pose, the style, or the background), use that image only for that role. Render any quoted text exactly as written and only once. Do not ask clarifying questions.`;

/**
 * Load the reference images of a call into base64 blocks.
 *
 * Errors are returned rather than thrown so the caller can report them as
 * invalid-parameter tool results: the model can then retry with a corrected
 * path or fewer images instead of losing the turn.
 */
type LoadInputImagesResult =
  | { images: ImageBlock[] }
  | { llmError: string; userError: string };

async function loadInputImages(
  inputImagePaths: string[],
  constraints: GenerateImageInputImageConstraints
): Promise<LoadInputImagesResult> {
  const t = getI18n().t;

  // Every image is inlined in one request, so the total budget is shared:
  // a single reference image keeps the full per-image allowance, and several
  // split it rather than overrunning the request-size limit together.
  const perImageBudgetBytes = Math.min(
    MAX_GENERATE_IMAGE_INPUT_IMAGE_BYTES,
    Math.floor(MAX_GENERATE_IMAGE_INPUT_BYTES / inputImagePaths.length)
  );

  const images: ImageBlock[] = [];
  for (const inputImagePath of inputImagePaths) {
    if (!inputImagePath) {
      return {
        llmError: 'Every input_image_paths entry must be a non-empty string',
        userError: t('common:generateImage.invalidInputImagePath', {
          defaultValue: 'Invalid input image path',
        }),
      };
    }
    if (sanitizeInlineText(inputImagePath) !== inputImagePath) {
      return {
        llmError: 'Input image paths must not contain control characters',
        userError: t('common:generateImage.invalidInputImagePath', {
          defaultValue: 'Invalid input image path',
        }),
      };
    }
    if (!path.isAbsolute(inputImagePath)) {
      return {
        llmError: `Input image path must be absolute, not relative: ${inputImagePath}`,
        userError: t('common:generateImage.inputImagePathMustBeAbsolute', {
          defaultValue: 'Input image path must be absolute',
        }),
      };
    }
    const mimeType = mime.getType(inputImagePath);
    if (!mimeType || !constraints.mediaTypes.includes(mimeType)) {
      return {
        llmError: `Unsupported input image type for ${inputImagePath}: ${mimeType ?? 'unknown'}. Types supported by the enabled image models: ${constraints.mediaTypes.join(', ')}`,
        userError: t('common:generateImage.unsupportedInputImageFormat', {
          defaultValue: 'Unsupported input image format',
        }),
      };
    }

    let fileStats: Awaited<ReturnType<typeof fs.stat>>;
    try {
      fileStats = await fs.stat(inputImagePath);
    } catch (error) {
      return {
        llmError: `Could not inspect input image ${inputImagePath}: ${error instanceof Error ? error.message : 'unknown error'}`,
        userError: t('common:generateImage.couldNotReadInputImage', {
          defaultValue: 'Could not read input image',
        }),
      };
    }
    // Directories and special files (FIFOs, devices) are never images, and
    // reading one could block or never end.
    if (!fileStats.isFile()) {
      return {
        llmError: `Input image must be a regular file: ${inputImagePath}`,
        userError: t('common:generateImage.invalidInputImagePath', {
          defaultValue: 'Invalid input image path',
        }),
      };
    }
    if (fileStats.size > constraints.maxImageBytes) {
      return {
        llmError: `Input image ${inputImagePath} is ${(fileStats.size / (1024 * 1024)).toFixed(2)}MB, over the ${constraints.maxImageBytes / (1024 * 1024)}MB limit of the enabled image models`,
        userError: t('common:generateImage.inputImageTooLarge', {
          defaultValue: 'Input image too large',
        }),
      };
    }

    let buffer: Buffer;
    try {
      buffer = await fs.readFile(inputImagePath);
    } catch (error) {
      return {
        llmError: `Could not read input image ${inputImagePath}: ${error instanceof Error ? error.message : 'unknown error'}`,
        userError: t('common:generateImage.couldNotReadInputImage', {
          defaultValue: 'Could not read input image',
        }),
      };
    }

    if (buffer.length > constraints.maxImageBytes) {
      return {
        llmError: `Input image ${inputImagePath} is ${(buffer.length / (1024 * 1024)).toFixed(2)}MB, over the ${constraints.maxImageBytes / (1024 * 1024)}MB limit of the enabled image models`,
        userError: t('common:generateImage.inputImageTooLarge', {
          defaultValue: 'Input image too large',
        }),
      };
    }

    try {
      const compressed = await compressImageForLLM(buffer, mimeType, {
        maxSizeBytes: perImageBudgetBytes,
        maxDimensionPx: MAX_GENERATE_IMAGE_INPUT_DIMENSION_PX,
      });
      images.push({
        type: MessageContentBlockType.Image,
        source: {
          type: 'base64',
          mediaType:
            normalizeImageMediaType(compressed.contentType) ?? 'image/png',
          data: compressed.buffer.toString('base64'),
        },
      });
    } catch (error) {
      logWarn('[Tool] Failed to prepare input image for image generation', {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return {
        llmError: `Input image ${inputImagePath} could not be prepared for the image model (it may be corrupt or too detailed to compress under the size limit)`,
        userError: t('common:generateImage.couldNotPrepareInputImage', {
          defaultValue: 'Could not prepare input image',
        }),
      };
    }
  }

  return { images };
}

function modelDisplayName(modelId: string): string {
  return sanitizeInlineText(
    getSettingsService()
      .getAvailableImageGenerationModels()
      .find((row) => row.id === modelId)?.displayName ?? modelId
  ).replace(/[\u2028\u2029]/g, ' ');
}

/**
 * Why one model in the chain produced no image. Content-policy refusals are
 * kept distinct because the final message tells the model to rephrase the
 * prompt only when every provider refused it.
 */
type ImageModelFailure =
  | { modelId: string; kind: 'policy' }
  | { modelId: string; kind: 'error'; message: string };

const MAX_FAILURE_MESSAGE_LENGTH = 500;

function describeImageModelFailure(failure: ImageModelFailure): string {
  const name = modelDisplayName(failure.modelId);
  if (failure.kind === 'policy') {
    return `${name} declined this prompt (provider content policy)`;
  }
  // Provider-controlled text: flatten it so it cannot inject terminal
  // escapes or a second line-start "Saved to:" that renderers would parse.
  return `${name} failed: ${sanitizeInlineText(
    failure.message,
    MAX_FAILURE_MESSAGE_LENGTH
  )}`;
}

/**
 * Client executor for the `generate_image` tool. Drives a one-shot
 * image-generation completion against each flag-enabled image model in
 * preference order. Any failure of one model (content-policy refusal,
 * transport or provider error, or a response without an image) falls
 * through to the next enabled model, so a single unavailable provider does
 * not cost the turn; only a user abort stops the chain. On success it
 * persists the generated image to disk so the user can open it after the
 * turn, and yields a text + image block pair (the in-context copy is
 * compressed when it exceeds the LLM image size limit).
 */
export class GenerateImageExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ToolResultContent,
  never,
  GenerateImageToolInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: GenerateImageToolInput
  ): AsyncGenerator<DraftToolFeedback<ToolResultContent>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const prompt = parameters.prompt;
    if (prompt.trim().length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'prompt parameter is required and must be a non-empty string',
        userError: 'Invalid image prompt provided',
      };
      return;
    }

    /**
     * Resolve the image-generation models to drive: the configured
     * `imageGenerationModel` (user override, else org default) first, then
     * the other models the org allowlist admits in registry preference order
     * as fallbacks when an earlier one fails or refuses the prompt. The tool
     * is only advertised when the org-managed `imageGenerationEnabled`
     * setting allows it.
     */
    const models = getSettingsService().getImageGenerationModels();
    const modelIds = models.map((row) => row.id);
    if (modelIds.length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError:
          'No image-generation model is allowed by the organization for this session',
        userError: 'No image-generation model is allowed by your organization',
      };
      return;
    }

    const inputImagePaths = parameters.input_image_paths ?? [];
    let inputImages: ImageBlock[] | undefined;
    if (inputImagePaths.length > 0) {
      // The strictest constraints across the whole fallback chain, so the
      // loaded images stay valid when a failure switches the call to the
      // next enabled model.
      const loaded = await loadInputImages(
        inputImagePaths,
        resolveGenerateImageInputImageConstraints(
          models.map((row) => row.config.id)
        )
      );
      if ('llmError' in loaded) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: loaded.llmError,
          userError: loaded.userError,
        };
        return;
      }
      inputImages = loaded.images;
    }

    // Every model that produced no image, in chain order. The final result
    // reports each one so the caller knows which providers were tried and why
    // the image came from a later model (or why none did).
    const failures: ImageModelFailure[] = [];

    for (const modelId of modelIds) {
      let images: Awaited<ReturnType<typeof sendImageCompletion>>['images'] =
        [];
      let content = '';
      try {
        ({ images, content } = await sendImageCompletion(
          createOneShotSendMessageClient({
            messageCallType: LLMMessageCallType.ToolCall,
            // Foreground, user-blocking tool call: tight retry budget and a
            // visible "Retrying..." banner instead of silent background waits.
            retryStrategy: RetryStrategy.Interactive,
            emitLlmRetryStatus: true,
          }),
          {
            modelId,
            systemPrompt:
              inputImages && inputImages.length > 0
                ? EDIT_IMAGE_SYSTEM_PROMPT
                : GENERATE_IMAGE_SYSTEM_PROMPT,
            userContent: prompt,
            inputImages,
            sessionId: dependencies.sessionId,
            abortSignal: dependencies.abortSignal,
          }
        ));
      } catch (error) {
        if (
          dependencies.abortSignal?.aborted ||
          (error instanceof Error && error.name === 'AbortError')
        ) {
          throw new ToolAbortError();
        }

        if (isContentModerationError(error)) {
          // No prompt in metadata: tool params are user content.
          logWarn(
            '[Tool] Image generation blocked by provider content policy',
            {
              modelId: loggableModelRef(modelId),
            }
          );
          failures.push({ modelId, kind: 'policy' });
          continue;
        }

        // No prompt in metadata: tool params are user content.
        logException(error, '[Tool] Image generation model failed', {
          modelId: loggableModelRef(modelId),
        });
        failures.push({
          modelId,
          kind: 'error',
          message: error instanceof Error ? error.message : 'Unknown error',
        });
        continue;
      }

      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }

      const image = images[0];
      if (!image) {
        // Typically a soft refusal answered as text; another provider may
        // still draw it.
        const modelText = content.trim();
        logWarn('[Tool] Image generation model returned no image', {
          modelId: loggableModelRef(modelId),
        });
        failures.push({
          modelId,
          kind: 'error',
          message: modelText
            ? `returned no image (model response: ${modelText})`
            : 'returned no image',
        });
        continue;
      }

      const rawBuffer = Buffer.from(image.data, 'base64');
      let savedPath: string | undefined;
      try {
        savedPath = await getImageStorage().saveGeneratedImage(
          rawBuffer,
          image.mediaType,
          prompt
        );
      } catch (error) {
        logWarn('[Tool] Failed to save generated image to disk', {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }

      const fallbackNote =
        failures.length > 0
          ? `\nNote: ${failures
              .map(describeImageModelFailure)
              .join(
                '; '
              )}; generated with ${modelDisplayName(modelId)} instead.`
          : '';
      // Collapse the echoed prompt to a single line so the machine-generated
      // lines below ("Saved to:", "Note:") are the only ones that can match
      // at line start; renderers parse the saved path out of this text.
      const promptForDisplay = prompt.replace(/\s+/g, ' ').trim();
      // Echoing the references confirms which image the edit was applied to,
      // so a follow-up turn refines that image instead of a stale one.
      const referenceNote =
        inputImagePaths.length > 0
          ? `\n${getI18n().t('common:generateImage.editedFrom', {
              defaultValue: 'Edited from: {{paths}}',
              paths: inputImagePaths.join(', '),
            })}`
          : '';
      const text =
        (savedPath
          ? `Generated image for: "${promptForDisplay}"\nSaved to: ${savedPath}`
          : `Generated image for: "${promptForDisplay}"`) +
        referenceNote +
        fallbackNote;

      let source: ImageBlock['source'] = {
        type: 'base64',
        mediaType: image.mediaType,
        data: image.data,
      };
      if (rawBuffer.length > MAX_LLM_IMAGE_SIZE_BYTES) {
        try {
          const compressed = await compressImageForLLM(
            rawBuffer,
            image.mediaType
          );
          source = {
            type: 'base64',
            mediaType:
              normalizeImageMediaType(compressed.contentType) ??
              image.mediaType,
            data: compressed.buffer.toString('base64'),
          };
        } catch (error) {
          logWarn('[Tool] Failed to compress generated image result', {
            errorMessage:
              error instanceof Error ? error.message : String(error),
          });
          yield {
            type: DraftToolFeedbackType.Result,
            isError: false,
            value: [
              {
                type: MessageContentBlockType.Text,
                text: `${text}\n[Generated image omitted from context because it could not be compressed under the size limit]`,
              },
            ],
          };
          return;
        }
      }

      const blocks: Array<TextBlock | ImageBlock> = [
        {
          type: MessageContentBlockType.Text,
          text,
        },
        {
          type: MessageContentBlockType.Image,
          source,
          generated: true,
        },
      ];

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: blocks,
      };
      return;
    }

    // Every enabled image model failed. Rephrasing only helps when each
    // provider refused the prompt itself, so that case gets its own guidance.
    if (failures.every((failure) => failure.kind === 'policy')) {
      // No prompt in metadata: tool params are user content.
      logWarn('[Tool] Image generation blocked by all enabled models', {
        value: failures
          .map((failure) => loggableModelRef(failure.modelId))
          .join(', '),
      });
      const blockedNames = failures
        .map((failure) => modelDisplayName(failure.modelId))
        .join(', ');
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ExternalAPIError,
        llmError: `Image generation was blocked by the provider's content policy (models tried: ${blockedNames}). Tell the user the image provider's safety filters refused this prompt and suggest rephrasing it, for example avoiding copyrighted characters, real people, or unsafe content.`,
        userError: 'Image blocked by provider content policy',
      };
      return;
    }

    yield {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType: ToolExecutionErrorType.ExternalAPIError,
      llmError: `Error generating image: ${failures
        .map(describeImageModelFailure)
        .join('; ')}`,
      userError: 'Image generation failed',
    };
  }
}
