/**
 * Maximum reference images accepted by one `generate_image` call. Both
 * providers allow more (OpenAI Images accepts 16, Gemini 14), but every
 * reference image is inlined as base64 in the proxy request body, so the cap
 * exists to keep a single call inside the request-size budget (see
 * `MAX_GENERATE_IMAGE_INPUT_BYTES`).
 */
export const MAX_GENERATE_IMAGE_INPUT_IMAGES = 4;
