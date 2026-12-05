import { z } from 'zod';

import { isDateMs } from '../../normalize/normalize';

/**
 * The `meta.json` fields read; a field of another type, or a time no `Date`
 * can hold, counts as absent.
 */
export const ChatMetaFileSchema = z.object({
  schemaVersion: z.literal(1),
  createdAtMs: z.number().refine(isDateMs),
  updatedAtMs: z.number().refine(isDateMs).optional().catch(undefined),
  title: z.string().optional().catch(undefined),
  cwd: z.string().optional().catch(undefined),
  isSubagent: z.unknown(),
  hasConversation: z.unknown(),
});

export const WorkspaceTrustedFileSchema = z.object({
  workspacePath: z.string().min(1),
});

/**
 * The fields of a transcript line that are read. A field of another type
 * counts as absent, so such a line is still counted, not dropped.
 */
export const TranscriptLineSchema = z.object({
  role: z.string().optional().catch(undefined),
  type: z.unknown(),
  status: z.string().optional().catch(undefined),
  message: z.object({ content: z.unknown() }).optional().catch(undefined),
  content: z.unknown(),
  timestamp: z.unknown(),
  timestamp_ms: z.unknown(),
});
