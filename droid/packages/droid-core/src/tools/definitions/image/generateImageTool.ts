import { z } from 'zod';

import {
  ImageBlockSchema,
  TextBlockSchema,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  ToolExecutionLocation,
  TOOL_LLM_ID_GENERATE_IMAGE,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import {
  ANIMATE_REFERENCES_GUIDANCE,
  GIF_ROUTING_GUIDANCE,
  SVG_REFERENCES_GUIDANCE,
  SVG_ROUTING_GUIDANCE,
} from './constants';
import { generateImageToolSchema } from './schema';

import type { ImageControl } from '@factory/common/api/image-models';

/** Keep guidance aligned with the controls offered in this catalog. */
export function getGenerateImageDescription(
  offered: ReadonlySet<ImageControl>
): string {
  return `Generates or edits an image using an image-generation model.
Use this tool when the user asks you to create, draw, design, render, or generate an image, illustration, diagram, logo, icon, or picture, and when they ask you to change one.${offered.has('animation') ? ` ${GIF_ROUTING_GUIDANCE}` : ''}${offered.has('svg') ? ` ${SVG_ROUTING_GUIDANCE}` : ''}
The image model receives only \`prompt\` and the images you pass in \`references\`, and no other conversation context, so write \`prompt\` as a complete, self-contained brief:
- Start with the deliverable and its intended use (for example a photo, logo, UI mockup, infographic, slide, ad, or comic panel), then describe the scene or background, the subject, the key details, and the constraints, in that order. For complex requests, use short labeled lines (such as "Scene:", "Subject:", "Text:", "Constraints:") instead of one long paragraph.
- Be concrete about the medium, materials, colors, composition (framing, viewpoint, where the subject sits), and lighting and mood. For a realistic photo, include the word "photorealistic".
- For people, describe body framing, pose, gaze, and what their hands are doing.
- Put any text that must appear in the image in quotes, ask for it verbatim and exactly once, and describe its font style, size, color, and placement. Spell unusual words and brand names letter by letter. For diagrams, charts, and slides, include the real labels, numbers, and data.
- End with explicit exclusions, such as "no watermark, no extra text, no logos".
To change an image rather than replace it, pass the image's path in \`references\` and describe only the change in \`prompt\`: the model then edits that image instead of generating an unrelated one. Phrase the edit as "Change only X; keep everything else the same", name what must stay fixed (for example identity, face, pose, layout, camera angle, lighting, text, background), and repeat that list on every follow-up edit so the image does not drift. With several input images, refer to them as Image 1, Image 2, and so on in \`references\` order, say what each one is, and say how they combine (for example "apply the style of Image 2 to Image 1"). When iterating on an image this tool produced, use the path it reported under "Saved to:", and make one focused change per call${offered.has('complexity') ? '; `complexity: "low"` often keeps small edits tighter.' : '.'}
${offered.has('svg') ? 'Set `type: "svg"` for an editable static vector file. SVG generation also runs an admitted OpenAI author model and bills its tokens separately. The inline image is a PNG preview; the file under "Saved to:" holds the SVG.\n' : ''}${offered.has('animation') ? 'Set `type: "gif"` and `animation` to { frames, frame_ms } when the user wants a short looping GIF. Both frame settings are required.\n' : ''}${offered.has('animation') ? `${ANIMATE_REFERENCES_GUIDANCE}\n` : ''}${offered.has('svg') ? `${SVG_REFERENCES_GUIDANCE}\n` : ''}Returns the generated image inline as an image block, plus a short text confirmation.${offered.has('animation') ? ' For GIF output the inline image is its first frame; the file under "Saved to:" holds the animated GIF.' : ''}
The generated image and a link to the saved file are automatically displayed to the user in the tool result, so do not embed the image or its file path in your reply (no markdown image syntax); just describe the outcome.`;
}

const GENERATE_IMAGE_DESCRIPTION = getGenerateImageDescription(
  new Set(['complexity', 'animation', 'svg'])
);

/**
 * Client-executed tool that generates an image from a text prompt via an
 * image-generation model. The CLI registers it only when managed settings
 * allow image generation.
 */
export const generateImageTool = createTool({
  id: 'generate-image',
  llmId: TOOL_LLM_ID_GENERATE_IMAGE,
  uiGroupId: ToolUIGroupId.GenerateImage,
  displayName: 'Generate Image',
  description: GENERATE_IMAGE_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: generateImageToolSchema,
  outputSchemas: {
    result: z
      .array(z.union([TextBlockSchema, ImageBlockSchema]))
      .describe(
        'A short text confirmation followed by the generated image as a base64 content block.'
      ),
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  toolkit: Toolkit.Base,
  deferred: true,
  isToolEnabled: true,
});
