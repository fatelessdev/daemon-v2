import OpenAI, { toFile } from 'openai';

import { OpenAIImageEditMediaTypeSchema } from '@factory/common/api/llm-proxy';
import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import {
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { OPENAI_IMAGE_EDITS_PATH } from '../../client/constants';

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
  request:
    | (OpenAI.ImageGenerateParamsNonStreaming & { instructions: string })
    | OpenAIImageEditProxyRequest;
  inlineImageEdits: boolean;
  options: OpenAI.RequestOptions;
  onRequestBody?: (body: unknown) => void;
}): Promise<OpenAI.ImagesResponse> {
  const { instructions: _instructions, ...direct } = request;
  if ('input_images' in request) {
    if (inlineImageEdits) {
      onRequestBody?.(request);
      return await client.post(OPENAI_IMAGE_EDITS_PATH, {
        ...options,
        body: request,
      });
    }
    const editRequest = {
      model: request.model,
      prompt: request.prompt,
      n: request.n,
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
    return await client.images.edit(editRequest, options);
  }
  const generateRequest = inlineImageEdits ? request : direct;
  onRequestBody?.(generateRequest);
  return await client.images.generate(generateRequest, options);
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
  conversationHistory: readonly FactoryDroidMessage[]
): OpenAI.ImageGenerateParamsNonStreaming & { instructions: string } {
  return {
    model,
    prompt: extractPrompt(conversationHistory),
    n: 1,
    instructions: YOU_ARE_DROID_SYSTEM_PROMPT,
  };
}

/**
 * Build the request body for the OpenAI Images edits operation
 * (`/v1/images/edits`), which applies the prompt to the turn's reference
 * images. `input_fidelity` is deliberately not sent: GPT Image 2 processes
 * every reference image at high fidelity and rejects the parameter.
 */
export function buildImageEditParams(
  model: string,
  conversationHistory: readonly FactoryDroidMessage[]
): OpenAIImageEditProxyRequest {
  return {
    model,
    prompt: extractPrompt(conversationHistory),
    n: 1,
    instructions: YOU_ARE_DROID_SYSTEM_PROMPT,
    input_images: extractImageApiInputImages(conversationHistory),
  };
}
