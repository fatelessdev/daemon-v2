import { z } from 'zod';

// Sessions predating multi-file support persist the first file at top level.
export const LegacyPatchResultSchema = z.object({
  success: z.literal(true),
  file_path: z.string(),
  display_operation: z.enum(['create', 'update', 'delete']).optional(),
  moved_to: z.string().optional(),
  diff: z.string().optional(),
  content: z.string().optional(),
});

export const FailedFileChangeSchema = z.object({
  success: z.literal(false),
  error: z.string().optional(),
});
