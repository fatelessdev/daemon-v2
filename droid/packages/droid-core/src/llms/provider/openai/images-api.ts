import OpenAI, { toFile } from 'openai';

import { OpenAIImageEditMediaTypeSchema } from '@factory/common/api/llm-proxy';
import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import {
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { normalizeImageMediaType } from '../../../messages/utils';
import {
  OPENAI_IMAGE_EDITS_PATH,
  OPENAI_IMAGE_GENERATIONS_PATH,
  SVG_MEDIA_TYPE,
} from '../../client/constants';

import type { GeneratedImage } from '../../client/types';
import type {
  OpenAIImageEditRequest,
  OpenAIImageGenerateRequest,
  OpenAIImageResponse,
} from './types';
import type { ImageControls } from '@factory/common/api/image-models';
import type {
  OpenAIImageEditInputImage,
  OpenAIImageEditProxyRequest,
} from '@factory/common/api/llm-proxy';

/** One Images driver for inline proxy edits and native multipart edits. */
export async function sendImagesApiRequest({
  client,
  request,
  inlineImageEdits,
  options,
  onRequestBody,
}: {
  client: OpenAI;
  request: OpenAIImageGenerateRequest | OpenAIImageEditProxyRequest;
  inlineImageEdits: boolean;
  options: OpenAI.RequestOptions;
  onRequestBody?: (body: unknown) => void;
}): Promise<OpenAIImageResponse> {
  const { instructions: _instructions, ...direct } = request;
  if ('input_images' in request) {
    if (inlineImageEdits) {
      onRequestBody?.(request);
      return await client.post(OPENAI_IMAGE_EDITS_PATH, {
        ...options,
        body: request,
      });
    }
    const editRequest: OpenAIImageEditRequest = {
      model: request.model,
      prompt: request.prompt,
      n: request.n,
      ...(request.complexity && { complexity: request.complexity }),
      ...(request.output_format && { output_format: request.output_format }),
      ...(request.frame_count !== undefined && {
        frame_count: request.frame_count,
      }),
      ...(request.frame_duration_ms !== undefined && {
        frame_duration_ms: request.frame_duration_ms,
      }),
      image: await Promise.all(
        request.input_images.map(({ data, media_type: mediaType }, index) =>
          toFile(
            Buffer.from(data, 'base64'),
            `image-${index}.${mediaType === 'image/jpeg' ? 'jpg' : mediaType.split('/')[1]}`,
            { type: mediaType }
          )
        )
      ),
    };
    onRequestBody?.(editRequest);
    // The SDK sends every body key as a multipart field; only its param
    // types lag the provider.
    return await client.images.edit(
      editRequest as OpenAI.ImageEditParamsNonStreaming,
      options
    );
  }
  const generateRequest = inlineImageEdits ? request : direct;
  onRequestBody?.(generateRequest);
  return await client.post(OPENAI_IMAGE_GENERATIONS_PATH, {
    ...options,
    body: generateRequest,
  });
}

/**
 * Media type of the images in an Images API response. SVG output is UTF-8
 * XML rather than a raster image, so it maps outside the raster set the
 * ImageBlock schema accepts.
 */
export function getImagesApiOutputMediaType(
  outputFormat: string | null | undefined
): GeneratedImage['mediaType'] {
  if (outputFormat === 'svg') return SVG_MEDIA_TYPE;
  return (
    normalizeImageMediaType(
      outputFormat ? `image/${outputFormat}` : undefined
    ) ?? 'image/png'
  );
}

/** The one mapping from shared image controls to provider wire fields. */
function imageRequestFields({
  complexity,
  animation,
  svg,
}: ImageControls = {}): Pick<
  OpenAIImageGenerateRequest,
  'complexity' | 'output_format' | 'frame_count' | 'frame_duration_ms' | 'svg'
> {
  return {
    ...(complexity && { complexity }),
    ...(animation && {
      output_format: 'gif',
      frame_count: animation.frames,
      frame_duration_ms: animation.frame_ms,
    }),
    ...(svg && { output_format: 'svg', svg }),
  };
}

/**
 * The prompt the Images API receives: the concatenated user text of the turn.
 * The Images API has no instructions channel, tools, or streaming, so only
 * user text reaches the prompt; injecting the agent system prompt would
 * distort the image. The Droid identity prefix rides in a proxy-only
 * `instructions` field instead: the Factory proxy validates it with the same
 * Droid system-prompt fraud check as the other LLM routes and strips it
 * before forwarding upstream.
 */
function extractPrompt(
  conversationHistory: readonly FactoryDroidMessage[]
): string {
  return conversationHistory
    .filter((message) => message.role === MessageRole.User)
    .flatMap((message) =>
      message.content.flatMap((block) =>
        block.type === MessageContentBlockType.Text ? [block.text] : []
      )
    )
    .join('\n\n');
}

/**
 * The reference images of the turn, in request order. A non-empty result is
 * what routes a turn to the edits operation instead of generations.
 */
export function extractImageApiInputImages(
  conversationHistory: readonly FactoryDroidMessage[]
): OpenAIImageEditInputImage[] {
  return conversationHistory
    .filter((message) => message.role === MessageRole.User)
    .flatMap((message) =>
      message.content.flatMap((block) => {
        if (
          block.type !== MessageContentBlockType.Image ||
          block.source.type !== 'base64'
        ) {
          return [];
        }
        const mediaType = OpenAIImageEditMediaTypeSchema.safeParse(
          block.source.mediaType
        );
        return mediaType.success
          ? [{ media_type: mediaType.data, data: block.source.data }]
          : [];
      })
    );
}

/**
 * Build the request body for the OpenAI Images generations operation
 * (`/v1/images/generations`), which creates an image from the prompt alone.
 */
export function buildImageGenerateParams(
  model: string,
  conversationHistory: readonly FactoryDroidMessage[],
  options?: ImageControls
): OpenAIImageGenerateRequest {
  return {
    model,
    prompt: extractPrompt(conversationHistory),
    n: 1,
    ...imageRequestFields(options),
    instructions: YOU_ARE_DROID_SYSTEM_PROMPT,
  };
}

/**
 * Build the request body for the OpenAI Images edits operation
 * (`/v1/images/edits`), which applies the prompt to the turn's reference
 * images, or animates them when the controls ask for a GIF. `input_fidelity`
 * is deliberately not sent: GPT Image 2 processes every reference image at
 * high fidelity and rejects the parameter.
 */
export function buildImageEditParams(
  model: string,
  conversationHistory: readonly FactoryDroidMessage[],
  options?: ImageControls
): OpenAIImageEditProxyRequest {
  return {
    model,
    prompt: extractPrompt(conversationHistory),
    n: 1,
    // SVG output cannot edit an image, so its author never rides on edits.
    ...imageRequestFields({
      complexity: options?.complexity,
      animation: options?.animation,
    }),
    instructions: YOU_ARE_DROID_SYSTEM_PROMPT,
    input_images: extractImageApiInputImages(conversationHistory),
  };
}
