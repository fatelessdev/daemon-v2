import { z } from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import { ImageComplexity } from './enums';

/** Controls shared by image tools, clients, and recording inputs. */
export const ImageControlsSchema = wireRole(
  z.object({
    complexity: z.nativeEnum(ImageComplexity).optional(),
    svg: z.object({ model: z.string() }).optional(),
    animation: z
      .object({
        frames: z.number().int().min(2).max(16),
        frame_ms: z.number().int().min(20).max(2000),
      })
      .optional(),
  }),
  'write'
);
