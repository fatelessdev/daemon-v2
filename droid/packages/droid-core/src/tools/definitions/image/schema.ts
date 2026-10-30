import { z } from 'zod';

import { MAX_GENERATE_IMAGE_INPUT_IMAGES } from './constants';

/** Input schema for the `generate_image` tool. */
export const generateImageToolSchema = z.object({
  prompt: z
    .string()
    .min(1)
    .describe(
      'A self-contained brief for the image to generate: the deliverable and its intended use first, then scene, subject, key details, and constraints, with any text to render in quotes. When input_image_paths is set, describe only the edit, list what must stay the same, and refer to the inputs as Image 1, Image 2, and so on in input_image_paths order. The image model receives only this text plus any images passed in input_image_paths, and no other conversation context.'
    ),
  input_image_paths: z
    .array(z.string())
    .max(MAX_GENERATE_IMAGE_INPUT_IMAGES)
    .optional()
    .describe(
      `Absolute paths of existing PNG or JPEG files to send to the image model along with the prompt (at most ${MAX_GENERATE_IMAGE_INPUT_IMAGES}). Set this to edit or iterate on an image instead of generating a new one from scratch, for example the path this tool reported under "Saved to:" for the image being refined, or a local image the user attached or pointed to. Order matters: the first path is Image 1, the second is Image 2, and so on. Omit it to generate from the prompt alone.`
    ),
});

/** Parsed `generate_image` tool input, inferred from {@link generateImageToolSchema}. */
export type GenerateImageToolInput = z.infer<typeof generateImageToolSchema>;
