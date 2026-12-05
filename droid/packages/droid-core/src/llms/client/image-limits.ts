import {
  ContentBlock,
  DocumentBlock,
  FactoryDroidMessage,
  ImageBlock,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  TextBlock,
  ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn, logWarnOnce } from '@factory/logging';
import {
  getLLMConfig,
  resolveModelCapabilities,
  resolveModelId,
} from '@factory/utils/llm';

import {
  MAX_IMAGES_IN_CONVERSATION,
  MAX_PDFS_IN_CONVERSATION,
  MEDIA_LIMIT_REMINDER,
} from './constants';
import { convertDocumentBlockToText } from './converters';

import type { ModelID } from '@factory/droid-sdk-core/protocol/llm';
import type { ResolvedModelCapabilitiesInput } from '@factory/utils/llm/types';

/**
 * Number of media items evicted together once a cap is exceeded.
 *
 * Replacing an item rewrites history at its position, which invalidates the
 * provider prompt cache for every token after it. Evicting exactly one item
 * per new attachment would pay that full re-read on every screenshot or PDF
 * past the cap. Evicting in batches keeps the evicted set (and so the request
 * prefix) unchanged until the cap is exceeded again, while the request never
 * carries more than `max` items.
 */
function getMediaEvictionBatch(max: number): number {
  return Math.max(1, Math.ceil(max / 2));
}

/**
 * How many of the oldest media items to replace so the request stays within
 * `max` while the evicted set only grows a batch at a time. Returns 0 while
 * `total` is at or under the cap.
 */
function getMediaEvictionCount(total: number, max: number): number {
  if (total <= max) return 0;
  const batch = getMediaEvictionBatch(max);
  return Math.ceil((total - max) / batch) * batch;
}

interface ImageLocation {
  messageIndex: number;
  blockIndex: number;
  // For images inside tool_result content
  toolResultContentIndex?: number;
}

/**
 * Counts all images in a message's content blocks.
 * Images can be:
 * 1. Direct ImageBlock in message content
 * 2. ImageBlock inside ToolResultBlock.content array
 */
export function countImagesInMessage(message: FactoryDroidMessage): number {
  let count = 0;
  for (const block of message.content) {
    if (block.type === MessageContentBlockType.Image) {
      count++;
    } else if (
      block.type === MessageContentBlockType.ToolResult &&
      Array.isArray(block.content)
    ) {
      count += block.content.filter(
        (c) => c.type === MessageContentBlockType.Image
      ).length;
    }
  }
  return count;
}

/**
 * Collects locations of all images in the conversation, ordered from oldest to newest.
 */
function collectImageLocations(
  messages: FactoryDroidMessage[]
): ImageLocation[] {
  const locations: ImageLocation[] = [];

  for (const [messageIndex, message] of messages.entries()) {
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type === MessageContentBlockType.Image) {
        locations.push({ messageIndex, blockIndex });
      } else if (
        block.type === MessageContentBlockType.ToolResult &&
        Array.isArray(block.content)
      ) {
        for (const [
          toolResultContentIndex,
          innerBlock,
        ] of block.content.entries()) {
          if (innerBlock.type === MessageContentBlockType.Image) {
            locations.push({
              messageIndex,
              blockIndex,
              toolResultContentIndex,
            });
          }
        }
      }
    }
  }

  return locations;
}

interface PdfLocation {
  messageIndex: number;
  blockIndex: number;
  toolResultContentIndex?: number;
  name?: string;
}

function collectPdfLocations(messages: FactoryDroidMessage[]): PdfLocation[] {
  const locations: PdfLocation[] = [];

  for (const [messageIndex, message] of messages.entries()) {
    for (const [blockIndex, block] of message.content.entries()) {
      if (
        block.type === MessageContentBlockType.Document &&
        block.source.mediaType === 'application/pdf'
      ) {
        locations.push({
          messageIndex,
          blockIndex,
          name: block.source.name,
        });
      } else if (
        block.type === MessageContentBlockType.ToolResult &&
        Array.isArray(block.content)
      ) {
        for (const [toolResultContentIndex, inner] of block.content.entries()) {
          if (inner.type !== MessageContentBlockType.Document) continue;
          if (inner.source.mediaType !== 'application/pdf') continue;
          locations.push({
            messageIndex,
            blockIndex,
            toolResultContentIndex,
            name: inner.source.name,
          });
        }
      }
    }
  }

  return locations;
}

/**
 * Returns the media-limit notice when the request already carries a full
 * image or PDF window, so the next item evicts a batch. Between batches the
 * next item is absorbed without rewriting history, so no notice is due.
 *
 * The text is constant so the caller's exact-text dedupe persists it once per
 * compaction segment; text that varied per batch would be re-injected every
 * time the window refills.
 */
export function getMediaLimitReminder(
  messages: FactoryDroidMessage[]
): string | undefined {
  // Like the limiters below, never fail the turn over a malformed history
  // (e.g. legacy string content); the request is still capped when sent.
  try {
    const isWindowFull = (total: number, max: number) =>
      total - getMediaEvictionCount(total, max) >= max;
    return isWindowFull(
      collectImageLocations(messages).length,
      MAX_IMAGES_IN_CONVERSATION
    ) ||
      isWindowFull(
        collectPdfLocations(messages).length,
        MAX_PDFS_IN_CONVERSATION
      )
      ? MEDIA_LIMIT_REMINDER
      : undefined;
  } catch (error) {
    logWarn('[LLM] Error building the media limit reminder, skipping it', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * Creates a text block placeholder for a removed image.
 */
function createImagePlaceholder(): TextBlock {
  return {
    type: MessageContentBlockType.Text,
    text: '[Image was removed to reduce conversation size]',
  };
}

/**
 * Creates a text block placeholder for a removed PDF.
 */
function createPdfPlaceholder(name?: string): TextBlock {
  const nameInfo = name ? ` (${name})` : '';
  return {
    type: MessageContentBlockType.Text,
    text: `[PDF document${nameInfo} was removed to reduce conversation size]`,
  };
}

function createPdfTextBlock(document: DocumentBlock): TextBlock {
  return {
    type: MessageContentBlockType.Text,
    text: convertDocumentBlockToText(document),
  };
}

function hasExtractedPdfText(document: DocumentBlock): boolean {
  return (
    'parsedData' in document.source && !!document.source.parsedData?.trim()
  );
}

// Eviction is recomputed from the full history on every request, so the
// overage is rounded up to whole steps: the evicted set only changes when the
// overage crosses the next step, and each eviction frees about a step of
// headroom for new media. A screenshot alone is often 1-3 MB, so the step
// scales with the ceiling (40%, as in a 25 -> 15 MiB high/low watermark)
// rather than evicting again on every new screenshot.
const MIN_MEDIA_EVICTION_STEP_BYTES = 1_000_000;
const MEDIA_EVICTION_STEP_RATIO = 0.4;

function getMediaEvictionStepBytes(maxMediaBytes: number): number {
  return Math.max(
    MIN_MEDIA_EVICTION_STEP_BYTES,
    Math.floor(maxMediaBytes * MEDIA_EVICTION_STEP_RATIO)
  );
}

// Every tool-loop call re-applies the same evictions to the same history, so
// the warning fires only when a history's evicted count changes. Keyed by the
// history's first message so concurrent sessions in one process do not mask
// each other; bounded so long-lived daemons do not accumulate keys. A history
// back under the cap (a rewind or fork) forgets its count, so growing back to
// the same count warns again.
const MAX_TRACKED_EVICTION_WARNINGS = 100;
const lastWarnedEvictionCounts = new Map<string, number>();

function recordEvictionCount(
  kind: 'images' | 'pdfs',
  messages: FactoryDroidMessage[],
  limits: { max: number; maxMediaBytes: number },
  evictedCount: number
): boolean {
  const key = [kind, messages[0]?.id, limits.max, limits.maxMediaBytes].join(
    ':'
  );
  const previous = lastWarnedEvictionCounts.get(key);
  lastWarnedEvictionCounts.delete(key);
  if (evictedCount === 0) return false;
  lastWarnedEvictionCounts.set(key, evictedCount);
  if (lastWarnedEvictionCounts.size > MAX_TRACKED_EVICTION_WARNINGS) {
    const oldest = lastWarnedEvictionCounts.keys().next().value;
    if (oldest !== undefined) lastWarnedEvictionCounts.delete(oldest);
  }
  return previous !== evictedCount;
}

function getByteEvictions<T extends ImageLocation>(
  messages: FactoryDroidMessage[],
  locations: T[],
  maxMediaBytes: number
): T[] {
  if (!Number.isFinite(maxMediaBytes) || locations.length === 0) return [];
  const parts = (block: ContentBlock) =>
    block.type === MessageContentBlockType.ToolResult &&
    Array.isArray(block.content)
      ? block.content
      : [block];
  const bytes = (part: ContentBlock) =>
    part.type === MessageContentBlockType.Image ||
    (part.type === MessageContentBlockType.Document &&
      part.source.mediaType === 'application/pdf')
      ? part.source.data.length
      : 0;
  const total = messages
    .flatMap((message) => message.content.flatMap(parts))
    .reduce((sum, part) => sum + bytes(part), 0);
  if (total <= maxMediaBytes) return [];
  const step = getMediaEvictionStepBytes(maxMediaBytes);
  let excess = Math.ceil((total - maxMediaBytes) / step) * step;
  const latestUserIndex = messages.findLastIndex(
    (message) =>
      message.role === MessageRole.User &&
      message.visibility !== MessageVisibility.LLMOnly &&
      message.content.some(
        (block) => block.type !== MessageContentBlockType.ToolResult
      )
  );
  // Shared by the image and PDF passes, so a newer result of the other kind
  // still leaves an older one evictable.
  const newestToolResult = messages
    .flatMap((message, messageIndex) =>
      message.content.flatMap((block, blockIndex) =>
        block.type === MessageContentBlockType.ToolResult &&
        Array.isArray(block.content) &&
        block.content.some((part) => bytes(part) > 0)
          ? [{ messageIndex, blockIndex }]
          : []
      )
    )
    .at(-1);
  const evicted: T[] = [];
  for (const location of locations) {
    if (excess <= 0) break;
    const { messageIndex, blockIndex, toolResultContentIndex } = location;
    if (
      messageIndex === latestUserIndex ||
      (messageIndex === newestToolResult?.messageIndex &&
        blockIndex === newestToolResult.blockIndex)
    ) {
      continue;
    }
    const block = messages[messageIndex]?.content[blockIndex];
    const part = block && parts(block)[toolResultContentIndex ?? 0];
    excess -= part ? bytes(part) : 0;
    evicted.push(location);
  }
  return evicted;
}

/**
 * Limits images in conversation history to avoid 413 errors.
 * Removes OLDEST images first to preserve recent context, a batch at a time
 * (see {@link getMediaEvictionCount}) so the request prefix stays cacheable.
 * Replaces removed images with text placeholders.
 *
 * @param messages - The conversation history
 * @param maxImages - Maximum number of images to keep (default: 10)
 * @param maxMediaBytes - Combined image and PDF base64 ceiling (default: none);
 *   latest-user and newest-tool-result media is kept even over it.
 * @returns A new array of messages with old images replaced by placeholders
 */
export function limitConversationImages(
  messages: FactoryDroidMessage[],
  maxImages: number = MAX_IMAGES_IN_CONVERSATION,
  maxMediaBytes = Number.POSITIVE_INFINITY
): FactoryDroidMessage[] {
  try {
    // Count total images
    let totalImages = 0;
    for (const message of messages) {
      totalImages += countImagesInMessage(message);
    }

    const countEvictions = getMediaEvictionCount(totalImages, maxImages);
    const limits = { max: maxImages, maxMediaBytes };
    if (countEvictions === 0 && !Number.isFinite(maxMediaBytes)) {
      recordEvictionCount('images', messages, limits, 0);
      return messages;
    }

    // Collect all image locations (ordered oldest to newest)
    const imageLocations = collectImageLocations(messages);

    // Determine which images to remove (oldest first)
    const locationsToRemove = new Set(
      [
        ...imageLocations.slice(0, countEvictions),
        ...getByteEvictions(messages, imageLocations, maxMediaBytes),
      ].map((loc) => JSON.stringify(loc))
    );
    if (
      recordEvictionCount('images', messages, limits, locationsToRemove.size)
    ) {
      logWarn('[LLM] Removing old images to stay within limit', {
        count: totalImages,
        limit: maxImages,
        deletedCount: locationsToRemove.size,
      });
    }
    if (locationsToRemove.size === 0) {
      return messages;
    }

    // Create a deep copy and replace removed images with placeholders
    const result: FactoryDroidMessage[] = messages.map(
      (message, messageIndex) => {
        const newContent: ContentBlock[] = [];

        for (const [blockIndex, block] of message.content.entries()) {
          if (block.type === MessageContentBlockType.Image) {
            const locationKey = JSON.stringify({ messageIndex, blockIndex });
            if (locationsToRemove.has(locationKey)) {
              newContent.push(createImagePlaceholder());
            } else {
              newContent.push(block);
            }
          } else if (
            block.type === MessageContentBlockType.ToolResult &&
            Array.isArray(block.content)
          ) {
            // Process tool result content
            const newToolResultContent: Array<
              TextBlock | ImageBlock | DocumentBlock
            > = [];

            for (const [
              toolResultContentIndex,
              innerBlock,
            ] of block.content.entries()) {
              if (innerBlock.type === MessageContentBlockType.Image) {
                const locationKey = JSON.stringify({
                  messageIndex,
                  blockIndex,
                  toolResultContentIndex,
                });
                if (locationsToRemove.has(locationKey)) {
                  newToolResultContent.push(createImagePlaceholder());
                } else {
                  newToolResultContent.push(innerBlock);
                }
              } else {
                newToolResultContent.push(innerBlock);
              }
            }

            const newToolResult: ToolResultBlock = {
              ...block,
              content: newToolResultContent,
            };
            newContent.push(newToolResult);
          } else {
            newContent.push(block);
          }
        }

        return {
          ...message,
          content: newContent,
        };
      }
    );

    return result;
  } catch (error) {
    logWarn('[LLM] Error processing images, returning original messages', {
      error: error instanceof Error ? error.message : String(error),
    });
    return messages;
  }
}

/**
 * Limits PDFs in conversation history to avoid excessive context size.
 * Removes OLDEST PDFs first to preserve recent context, a batch at a time
 * (see {@link getMediaEvictionCount}) so the request prefix stays cacheable.
 * Replaces removed PDFs with text placeholders.
 */
export function limitConversationPDFs(
  messages: FactoryDroidMessage[],
  maxPdfs: number = MAX_PDFS_IN_CONVERSATION,
  maxMediaBytes = Number.POSITIVE_INFINITY
): FactoryDroidMessage[] {
  try {
    const pdfLocations = collectPdfLocations(messages);
    const countEvictions = getMediaEvictionCount(pdfLocations.length, maxPdfs);
    const limits = { max: maxPdfs, maxMediaBytes };
    if (countEvictions === 0 && !Number.isFinite(maxMediaBytes)) {
      recordEvictionCount('pdfs', messages, limits, 0);
      return messages;
    }

    const locationsToRemove = new Map(
      [
        ...pdfLocations.slice(0, countEvictions),
        ...getByteEvictions(messages, pdfLocations, maxMediaBytes),
      ].map((loc) => [
        JSON.stringify({
          messageIndex: loc.messageIndex,
          blockIndex: loc.blockIndex,
          ...(loc.toolResultContentIndex !== undefined && {
            toolResultContentIndex: loc.toolResultContentIndex,
          }),
        }),
        loc.name,
      ])
    );
    if (recordEvictionCount('pdfs', messages, limits, locationsToRemove.size)) {
      logWarn('[LLM] Removing old PDFs to stay within limit', {
        totalCount: pdfLocations.length,
        limit: maxPdfs,
        count: locationsToRemove.size,
      });
    }
    if (locationsToRemove.size === 0) {
      return messages;
    }

    const result: FactoryDroidMessage[] = messages.map(
      (message, messageIndex) => {
        const newContent: ContentBlock[] = [];

        for (const [blockIndex, block] of message.content.entries()) {
          if (block.type === MessageContentBlockType.Document) {
            const locationKey = JSON.stringify({ messageIndex, blockIndex });
            if (locationsToRemove.has(locationKey)) {
              newContent.push(
                createPdfPlaceholder(locationsToRemove.get(locationKey))
              );
            } else {
              newContent.push(block);
            }
          } else if (
            block.type === MessageContentBlockType.ToolResult &&
            Array.isArray(block.content)
          ) {
            const newToolResultContent: Array<
              TextBlock | ImageBlock | DocumentBlock
            > = [];

            for (const [
              toolResultContentIndex,
              innerBlock,
            ] of block.content.entries()) {
              if (innerBlock.type === MessageContentBlockType.Document) {
                const locationKey = JSON.stringify({
                  messageIndex,
                  blockIndex,
                  toolResultContentIndex,
                });
                if (locationsToRemove.has(locationKey)) {
                  newToolResultContent.push(
                    createPdfPlaceholder(locationsToRemove.get(locationKey))
                  );
                } else {
                  newToolResultContent.push(innerBlock);
                }
              } else {
                newToolResultContent.push(innerBlock);
              }
            }

            const newToolResult: ToolResultBlock = {
              ...block,
              content: newToolResultContent,
            };
            newContent.push(newToolResult);
          } else {
            newContent.push(block);
          }
        }

        return {
          ...message,
          content: newContent,
        };
      }
    );

    return result;
  } catch (error) {
    logWarn('[LLM] Error processing PDFs, returning original messages', {
      error: error instanceof Error ? error.message : String(error),
    });
    return messages;
  }
}

/**
 * Converts PDF document blocks to extracted text for models without native
 * PDF support. PDFs may appear directly in a message or nested in a tool
 * result, so both locations are handled here before provider conversion.
 */
export function downgradePdfDocumentsToText(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  let downgradedCount = 0;

  const isPdfDocument = (block: ContentBlock): block is DocumentBlock =>
    block.type === MessageContentBlockType.Document &&
    block.source.mediaType === 'application/pdf';

  const result = messages.map((message) => {
    let messageModified = false;
    const newContent: ContentBlock[] = message.content.flatMap((block) => {
      if (isPdfDocument(block)) {
        downgradedCount++;
        messageModified = true;
        return createPdfTextBlock(block);
      }

      if (
        block.type === MessageContentBlockType.ToolResult &&
        Array.isArray(block.content)
      ) {
        let toolResultModified = false;
        const newToolResultContent = block.content.flatMap((innerBlock) => {
          if (isPdfDocument(innerBlock)) {
            downgradedCount++;
            toolResultModified = true;
            // Provider converters never render tool-result-nested documents,
            // so a PDF here is dropped today. Only surface it when extraction
            // actually produced text; an empty placeholder would add a line
            // these models did not previously receive.
            return hasExtractedPdfText(innerBlock)
              ? createPdfTextBlock(innerBlock)
              : [];
          }
          return innerBlock;
        });

        if (toolResultModified) {
          messageModified = true;
          return { ...block, content: newToolResultContent };
        }
      }

      return block;
    });

    return messageModified ? { ...message, content: newContent } : message;
  });

  if (downgradedCount > 0) {
    logInfo('[LLM] Downgraded PDFs for non-PDF model', {
      count: downgradedCount,
    });
  }

  return result;
}

// `resolveModelId` also accepts enum ids with no registry entry (shield,
// image and retired models, enum key names), for which `getLLMConfig`
// throws. The send path treats those as configless, so preparation does too.
function getRegistryConfig(
  modelId: ModelID
): ReturnType<typeof getLLMConfig> | undefined {
  try {
    return getLLMConfig({ modelId });
  } catch (error) {
    logWarnOnce(
      `image-cap-registry-config:${modelId}`,
      '[LLM] No registry config for model, keeping the image cap',
      { modelId, cause: error }
    );
    return undefined;
  }
}

/**
 * Whether a request to `modelId` can carry images, resolved the way the send
 * path decides whether to strip them. An id outside the registry (a dangling
 * custom id the send path falls back from) counts as image-capable, so its
 * history keeps the eviction cap rather than losing every image.
 */
export function modelAcceptsImages(
  modelId: string,
  customModel: ResolvedModelCapabilitiesInput['customModel']
): boolean {
  const registryModelId = customModel ? undefined : resolveModelId(modelId);
  return resolveModelCapabilities({
    customModel,
    config: registryModelId ? getRegistryConfig(registryModelId) : undefined,
  }).supportsImages;
}

const IMAGE_NOT_SUPPORTED_PLACEHOLDER =
  '[Image not shown: this model does not support image inputs]';

/**
 * Replaces every image in one message, whether a top-level block or inside a
 * tool result, with a text block carrying `placeholderText`. A message
 * without images is returned as is.
 */
export function replaceImagesInMessage<Message extends FactoryDroidMessage>(
  message: Message,
  placeholderText: string
): { message: Message; count: number } {
  const placeholder: TextBlock = {
    type: MessageContentBlockType.Text,
    text: placeholderText,
  };
  let count = 0;
  const content = message.content.map((block): ContentBlock => {
    if (block.type === MessageContentBlockType.Image) {
      count++;
      return placeholder;
    }
    if (
      block.type !== MessageContentBlockType.ToolResult ||
      !Array.isArray(block.content) ||
      !block.content.some(
        (inner) => inner.type === MessageContentBlockType.Image
      )
    ) {
      return block;
    }
    return {
      ...block,
      content: block.content.map((inner) => {
        if (inner.type !== MessageContentBlockType.Image) return inner;
        count++;
        return placeholder;
      }),
    };
  });
  return count === 0
    ? { message, count }
    : { message: { ...message, content }, count };
}

/**
 * Strips all image content blocks from a conversation history.
 * Used when the target model does not support image inputs (e.g., GLM-5, MiniMax M2.5).
 *
 * Images can appear in two places:
 * 1. Direct ImageBlock in user message content (user-attached images)
 * 2. ImageBlock inside ToolResultBlock.content (e.g., screenshots from Read, Figma, browser tools)
 *
 * Replaces removed images with a text placeholder so the model knows an image was present.
 */
export function stripImagesFromConversation(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  let strippedCount = 0;

  const result = messages.map((message) => {
    const replaced = replaceImagesInMessage(
      message,
      IMAGE_NOT_SUPPORTED_PLACEHOLDER
    );
    strippedCount += replaced.count;
    return replaced.message;
  });

  if (strippedCount > 0) {
    logInfo('[LLM] Stripped images for non-image model', {
      count: strippedCount,
    });
  }

  return result;
}
