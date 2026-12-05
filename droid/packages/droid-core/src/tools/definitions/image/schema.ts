import { z } from 'zod';
import zodToJsonSchema from 'zod-to-json-schema';

import {
  ImageControlsSchema,
  ImageOutputType,
} from '@factory/common/api/image-models';

import { MAX_GENERATE_IMAGE_REFERENCES } from './constants';

import type { InputJSONSchema } from '../../types';
import type { ImageControl } from '@factory/common/api/image-models';

const PROMPT_DESCRIPTION =
  'A self-contained brief for the image to generate: the deliverable and its intended use first, then scene, subject, key details, and constraints, with any text to render in quotes. When references is set, describe only the edit, list what must stay the same, and refer to the images as Image 1, Image 2, and so on in references order. The image model receives only this text plus any images passed in references, and no other conversation context.';
const GIF_PROMPT_DESCRIPTION =
  ' For type "gif", also describe the motion and how the loop ends.';
const REFERENCES_DESCRIPTION = `Absolute paths of PNG or JPEG files the prompt refers to as Image 1, Image 2, and so on, in this order (at most ${MAX_GENERATE_IMAGE_REFERENCES}). Include the image being edited, for example the path this tool reported under "Saved to:".`;
const OUTPUT_TYPE_GUIDANCE: Record<ImageOutputType, string> = {
  [ImageOutputType.Svg]:
    '"svg" for an editable static SVG vector document, for example an icon, logo, or flat illustration',
  [ImageOutputType.Gif]:
    '"gif" for a looping animated GIF, with its frames set in animation; add references to animate an existing image',
};
const SVG_REFERENCES_RULE = 'type "svg" is not allowed with references.';
const OUTPUT_TYPES = z.enum([ImageOutputType.Svg, ImageOutputType.Gif]);

function describeOutputType(types: readonly ImageOutputType[]): string {
  return `The file to create instead of a raster image: ${types.map((type) => OUTPUT_TYPE_GUIDANCE[type]).join(', or ')}. Omit for a raster image.${types.includes(ImageOutputType.Svg) ? ` ${SVG_REFERENCES_RULE}` : ''}`;
}

/** Input schema for the `generate_image` tool. */
export const generateImageToolSchema = z.object({
  prompt: z
    .string()
    .min(1)
    .describe(PROMPT_DESCRIPTION + GIF_PROMPT_DESCRIPTION),
  references: z
    .array(z.string())
    .max(MAX_GENERATE_IMAGE_REFERENCES)
    .optional()
    .describe(`${REFERENCES_DESCRIPTION} ${SVG_REFERENCES_RULE}`),
  type: OUTPUT_TYPES.optional().describe(
    describeOutputType(OUTPUT_TYPES.options)
  ),
  complexity: ImageControlsSchema.shape.complexity.describe(
    'How much the image model plans before rendering. Omit for the provider default. Use "low" for small, focused edits such as changing a background or one sign, where extra planning can introduce unwanted changes; keep high for dense text, complex layouts, or many interacting objects.'
  ),
  animation: ImageControlsSchema.shape.animation.describe(
    'The frames of a type "gif" image: the number of frames and the per-frame display time in milliseconds. Both settings are required. Only with type "gif".'
  ),
});

/** The output types an advertised schema offers, or undefined for none. */
function offeredOutputTypes(svg: boolean, gif: boolean) {
  if (svg && gif) return OUTPUT_TYPES;
  if (svg) return OUTPUT_TYPES.extract([ImageOutputType.Svg]);
  if (gif) return OUTPUT_TYPES.extract([ImageOutputType.Gif]);
  return undefined;
}

const INPUT_JSON_SCHEMAS = [false, true].flatMap((complexity) =>
  [false, true].flatMap((animation) =>
    [false, true].map((svg) => {
      const types = offeredOutputTypes(svg, animation);
      const schema = zodToJsonSchema(
        generateImageToolSchema
          .omit({ complexity: true, animation: true, type: true })
          .extend({
            prompt: generateImageToolSchema.shape.prompt.describe(
              PROMPT_DESCRIPTION + (animation ? GIF_PROMPT_DESCRIPTION : '')
            ),
            references: generateImageToolSchema.shape.references.describe(
              REFERENCES_DESCRIPTION + (svg ? ` ${SVG_REFERENCES_RULE}` : '')
            ),
            ...(types && {
              type: types
                .optional()
                .describe(describeOutputType(types.options)),
            }),
            ...(complexity && {
              complexity: generateImageToolSchema.shape.complexity,
            }),
            ...(animation && {
              animation: generateImageToolSchema.shape.animation,
            }),
          })
      );
      return { complexity, animation, svg, schema };
    })
  )
);

/** Advertise only controls accepted by an allowed model. Execution uses the full schema. */
export function getGenerateImageInputJsonSchema(
  offered: ReadonlySet<ImageControl>
): InputJSONSchema {
  const schema = INPUT_JSON_SCHEMAS.find(
    (entry) =>
      entry.complexity === offered.has('complexity') &&
      entry.animation === offered.has('animation') &&
      entry.svg === offered.has('svg')
  )!.schema;
  // zod-to-json-schema's return type also permits primitive schemas.
  return {
    ...schema,
    type: 'object',
    properties: 'properties' in schema ? (schema.properties ?? {}) : {},
  };
}

/** Parsed `generate_image` tool input, inferred from {@link generateImageToolSchema}. */
export type GenerateImageToolInput = z.infer<typeof generateImageToolSchema>;

const offeredOutputTypesSchema = z.object({ enum: z.array(z.string()) });

/** Whether an advertised GenerateImage input schema offers SVG output. */
export function offersSvgOutput(inputSchema: InputJSONSchema): boolean {
  const type = offeredOutputTypesSchema.safeParse(inputSchema.properties.type);
  return type.success && type.data.enum.includes(ImageOutputType.Svg);
}
