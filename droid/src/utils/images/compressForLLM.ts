import jpeg from 'jpeg-js';
import { GifReader } from 'omggif';
import { PNG } from 'pngjs';

import { MetaError } from '@factory/logging/errors';

import {
  MAX_INLINE_GIF_DECODED_BYTES,
  MAX_INLINE_GIF_FRAMES,
  MAX_LLM_IMAGE_DIMENSION_PX,
  MAX_LLM_IMAGE_SIZE_BYTES,
} from '@/utils/images/constants';
import { DecodableImageMediaType } from '@/utils/images/enums';
import type {
  CompressedImageResult,
  GifFrame,
  ImageCompressionOptions,
  RgbaImage,
} from '@/utils/images/types';

export function isDecodableImageMediaType(
  mediaType: string
): mediaType is DecodableImageMediaType {
  return Object.values<string>(DecodableImageMediaType).includes(mediaType);
}

/**
 * Yields fully composited GIF canvases, reusing the pixel buffer between yields.
 * Consume each frame before advancing. Over-budget animations yield only frame 0.
 */
export function* decodeGifFrames(
  buffer: Buffer,
  maxFrames = MAX_INLINE_GIF_FRAMES
): Generator<GifFrame> {
  const reader = new GifReader(buffer);
  const { width, height } = reader;
  const frameBytes = width * height * 4;
  if (!width || !height || reader.numFrames() === 0) {
    throw new MetaError('GIF has no image canvas or frames');
  }
  if (frameBytes > MAX_INLINE_GIF_DECODED_BYTES) {
    throw new MetaError('GIF canvas exceeds the decoded-byte budget');
  }
  const frameCount =
    reader.numFrames() > maxFrames ||
    frameBytes * reader.numFrames() > MAX_INLINE_GIF_DECODED_BYTES
      ? 1
      : reader.numFrames();
  // Starts, and disposal 2 restores, transparent: browsers ignore the
  // logical-screen background color, so GIFs are authored against that.
  const data = new Uint8Array(frameBytes);

  for (let index = 0; index < frameCount; index += 1) {
    const frame = reader.frameInfo(index);
    if (frame.x + frame.width > width || frame.y + frame.height > height) {
      throw new MetaError('GIF frame extends outside its canvas');
    }
    const previous =
      frame.disposal === 3 && index + 1 < frameCount ? data.slice() : undefined;
    // omggif writes opaque pixels only; transparent indices keep the canvas.
    reader.decodeAndBlitFrameRGBA(index, data);
    yield {
      data,
      width,
      height,
      // A zero GIF delay is unspecified; avoid Kitty's gapless/root-skip state.
      delayMs: frame.delay === 0 ? 100 : frame.delay * 10,
    };
    if (index + 1 === frameCount) return;
    if (previous) {
      data.set(previous);
    } else if (frame.disposal === 2) {
      for (let y = frame.y; y < frame.y + frame.height; y += 1) {
        const row = (y * width + frame.x) * 4;
        data.fill(0, row, row + frame.width * 4);
      }
    }
  }
}

export function decodeImage(buffer: Buffer, mimeType: string): RgbaImage {
  const normalizedMime = mimeType.toLowerCase();

  if (normalizedMime === 'image/gif') {
    const frame = decodeGifFrames(buffer, 1).next().value;
    if (!frame) throw new MetaError('GIF has no frames');
    return frame;
  }

  if (normalizedMime === 'image/jpeg' || normalizedMime === 'image/jpg') {
    const decoded = jpeg.decode(buffer, { useTArray: true });

    if (!decoded || !decoded.data || !decoded.width || !decoded.height) {
      throw new Error('Failed to decode JPEG image');
    }

    return {
      data: decoded.data,
      width: decoded.width,
      height: decoded.height,
    };
  }

  if (normalizedMime === 'image/png') {
    const png = PNG.sync.read(buffer);

    return {
      data: png.data,
      width: png.width,
      height: png.height,
    };
  }

  throw new MetaError(
    'Unsupported image type for compression. Only PNG, JPEG and GIF images are supported.',
    { type: mimeType }
  );
}

/**
 * Scales the image down by `scale` (at most 1), averaging every source pixel
 * that falls inside a destination pixel's footprint. Point sampling would
 * discard whole source rows/columns, which erases the 1px glyph stems in
 * screenshots of terminals, diagrams and tables — exactly the images the Read
 * tool is asked to transcribe.
 */
export function downscaleImageBoxFilter(
  src: RgbaImage,
  scale: number
): RgbaImage {
  const { width, height, data } = src;

  if (scale >= 1) {
    return src;
  }

  const newWidth = Math.max(1, Math.round(width * scale));
  const newHeight = Math.max(1, Math.round(height * scale));

  const dstData = new Uint8Array(newWidth * newHeight * 4);

  const columnBounds: Array<[number, number]> = [];
  for (let x = 0; x < newWidth; x += 1) {
    const from = Math.min(width - 1, Math.floor((x * width) / newWidth));
    const to = Math.max(
      from + 1,
      Math.min(width, Math.floor(((x + 1) * width) / newWidth))
    );
    columnBounds.push([from, to]);
  }

  for (let y = 0; y < newHeight; y += 1) {
    const srcYFrom = Math.min(height - 1, Math.floor((y * height) / newHeight));
    const srcYTo = Math.max(
      srcYFrom + 1,
      Math.min(height, Math.floor(((y + 1) * height) / newHeight))
    );

    for (let x = 0; x < newWidth; x += 1) {
      const [srcXFrom, srcXTo] = columnBounds[x];

      // Weight color by alpha so transparent pixels cannot drag the visible
      // color toward their (arbitrary) RGB values.
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let samples = 0;

      for (let srcY = srcYFrom; srcY < srcYTo; srcY += 1) {
        let srcIdx = (srcY * width + srcXFrom) * 4;

        for (let srcX = srcXFrom; srcX < srcXTo; srcX += 1) {
          const alpha = data[srcIdx + 3];
          rSum += data[srcIdx] * alpha;
          gSum += data[srcIdx + 1] * alpha;
          bSum += data[srcIdx + 2] * alpha;
          aSum += alpha;
          samples += 1;
          srcIdx += 4;
        }
      }

      const dstIdx = (y * newWidth + x) * 4;

      if (aSum === 0) {
        dstData[dstIdx] = 0;
        dstData[dstIdx + 1] = 0;
        dstData[dstIdx + 2] = 0;
        dstData[dstIdx + 3] = 0;
        continue;
      }

      dstData[dstIdx] = Math.round(rSum / aSum);
      dstData[dstIdx + 1] = Math.round(gSum / aSum);
      dstData[dstIdx + 2] = Math.round(bSum / aSum);
      dstData[dstIdx + 3] = Math.round(aSum / samples);
    }
  }

  return {
    data: dstData,
    width: newWidth,
    height: newHeight,
  };
}

const INITIAL_JPEG_QUALITY = 100;
const MIN_JPEG_QUALITY = 20;
const MAX_QUALITY_ITERATIONS = 8;

function encodeJpeg(image: RgbaImage, quality: number): Buffer {
  const encoded = jpeg.encode(
    {
      data: image.data,
      width: image.width,
      height: image.height,
    },
    quality
  );

  return Buffer.from(encoded.data);
}

export function encodePng(image: RgbaImage): Buffer {
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data);
  return PNG.sync.write(png);
}

export async function compressImageForLLM(
  buffer: Buffer,
  mimeType: string,
  options?: ImageCompressionOptions
): Promise<CompressedImageResult> {
  const maxSizeBytes = options?.maxSizeBytes ?? MAX_LLM_IMAGE_SIZE_BYTES;
  const maxDimensionPx = options?.maxDimensionPx ?? MAX_LLM_IMAGE_DIMENSION_PX;
  const originalSize = buffer.length;

  // Canonicalize MIME type (normalize casing and image/jpg -> image/jpeg)
  const normalizedMimeType = mimeType.toLowerCase();
  const canonicalMimeType =
    normalizedMimeType === 'image/jpg' ? 'image/jpeg' : normalizedMimeType;

  const decoded = decodeImage(buffer, canonicalMimeType);
  const needsResize = Math.max(decoded.width, decoded.height) > maxDimensionPx;

  // Providers take still GIFs at best, so a GIF always leaves as a still PNG.
  if (
    options?.keepOriginalWithinLimits &&
    canonicalMimeType !== 'image/gif' &&
    !needsResize &&
    originalSize <= maxSizeBytes
  ) {
    return {
      buffer,
      contentType: canonicalMimeType,
      originalSize,
      finalSize: originalSize,
    };
  }

  // Resize only if necessary
  const imageToEncode = needsResize
    ? downscaleImageBoxFilter(
        decoded,
        maxDimensionPx / Math.max(decoded.width, decoded.height)
      )
    : decoded;

  // Try to keep original format first
  // Always re-encode (even when under limits) to strip metadata (EXIF, PNG chunks, etc.)
  let currentBuffer: Buffer;
  let currentContentType: string;

  if (canonicalMimeType === 'image/png' || canonicalMimeType === 'image/gif') {
    currentBuffer = encodePng(imageToEncode);
    currentContentType = 'image/png';
  } else {
    currentBuffer = encodeJpeg(imageToEncode, INITIAL_JPEG_QUALITY);
    currentContentType = 'image/jpeg';
  }

  // If still under limit with original format, we're done
  if (currentBuffer.length <= maxSizeBytes) {
    return {
      buffer: currentBuffer,
      contentType: currentContentType,
      originalSize,
      finalSize: currentBuffer.length,
    };
  }

  // Last resort: convert to JPEG and compress quality
  let quality = INITIAL_JPEG_QUALITY;
  currentBuffer = encodeJpeg(imageToEncode, quality);
  let lastSize = currentBuffer.length;
  let iterations = 0;

  while (
    currentBuffer.length > maxSizeBytes &&
    quality > MIN_JPEG_QUALITY &&
    iterations < MAX_QUALITY_ITERATIONS
  ) {
    const nextQuality = Math.max(MIN_JPEG_QUALITY, Math.floor(quality * 0.8));

    if (nextQuality >= quality) {
      break;
    }

    quality = nextQuality;
    const nextBuffer = encodeJpeg(imageToEncode, quality);
    iterations += 1;

    if (nextBuffer.length >= lastSize) {
      break;
    }

    currentBuffer = nextBuffer;
    lastSize = currentBuffer.length;
  }

  if (currentBuffer.length > maxSizeBytes) {
    const maxSizeMb = Math.round((maxSizeBytes / (1024 * 1024)) * 100) / 100;
    const finalSizeMb =
      Math.round((currentBuffer.length / (1024 * 1024)) * 100) / 100;

    throw new MetaError('Unable to compress image below provider size limit', {
      limit: maxSizeMb,
      size: finalSizeMb,
    });
  }

  return {
    buffer: currentBuffer,
    contentType: 'image/jpeg',
    originalSize,
    finalSize: currentBuffer.length,
  };
}
