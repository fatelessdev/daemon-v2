/**
 * Maximum reference images accepted by one `generate_image` call. Both
 * providers allow more (OpenAI Images accepts 16, Gemini 14), but every
 * reference image is inlined as base64 in the proxy request body, so the cap
 * exists to keep a single call inside the request-size budget (see
 * `MAX_GENERATE_IMAGE_INPUT_BYTES`).
 */
export const MAX_GENERATE_IMAGE_REFERENCES = 4;

/** When to generate a GIF, offered with the `animation` control. */
export const GIF_ROUTING_GUIDANCE =
  'Also use it when they ask for a short looping animated GIF that has to be generated from a description; a GIF assembled, converted, or recorded from frames that already exist is a job for other tools.';

/** When to generate an SVG, offered with the "svg" output type. */
export const SVG_ROUTING_GUIDANCE =
  'Also use it when they ask for a logo, icon, or flat illustration as an SVG or vector file; a diagram, chart, or simple shape you can write directly as SVG markup needs no image model.';

/**
 * The tool-catalog reminder's GIF and SVG routing. The tool is deferred, so
 * the reminder is where the model learns these before the description loads.
 */
export const CATALOG_GIF_ROUTING_GUIDANCE =
  'A GIF assembled, converted, or recorded from frames that already exist (screenshots, a video, a terminal session) is not image generation and still goes through Execute.';
export const CATALOG_SVG_ROUTING_GUIDANCE =
  'It can save new artwork as an editable SVG, so load it when the user asks for a logo, icon, or flat illustration as an SVG or vector file. A diagram, chart, or simple shape you can write directly as SVG markup is not image generation: write that file yourself.';

/** GIF output accepts `references`, which is how a GIF animates an image. */
export const ANIMATE_REFERENCES_GUIDANCE =
  'To animate an existing image, also pass it in `references` and describe the motion in `prompt`.';

/** The GenerateImage executor rejects SVG output that has `references`. */
export const SVG_REFERENCES_GUIDANCE =
  '`type: "svg"` only creates new images, so never combine it with `references`.';
