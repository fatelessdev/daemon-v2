/**
 * Maximum size of an image payload we send to the LLM (in bytes).
 * Can be overridden per-call via ImageCompressionOptions.
 */
export const MAX_LLM_IMAGE_SIZE_BYTES = 200 * 1024; // ~200KB

/**
 * Maximum width/height in pixels for an image. Larger images are downscaled
 * while preserving aspect ratio. For CLI we use a much smaller cap since
 * images are only used as LLM hints, not for high-fidelity display.
 * Can be overridden per-call via ImageCompressionOptions.
 */
export const MAX_LLM_IMAGE_DIMENSION_PX = 1_024;

/** Compression limits for the `high` image quality (Read and Script `image()`). */
export const HIGH_QUALITY_IMAGE_COMPRESSION = {
  maxSizeBytes: 1024 * 1024,
  maxDimensionPx: 2048,
} as const;

// Bound synchronous animation work on the UI thread (decode, downscale and
// compress take about 0.4 s for 128 frames of 256x256 at these caps) and
// terminal storage; over-budget GIFs draw their first frame only.
export const MAX_INLINE_GIF_FRAMES = 128;
export const MAX_INLINE_GIF_DECODED_BYTES = 32 * 1024 * 1024;

/** Bound optional raster display work independently of compressed file size. */
export const MAX_INLINE_IMAGE_PIXELS = 4096 * 4096;

/** Larger SVGs keep their text form rather than parse on the UI thread. */
export const MAX_INLINE_SVG_BYTES = 1024 * 1024;
