import { z } from 'zod';

import { SessionListingTextBlockSchema } from '@factory/common/session';

/** A transcript line that is a message, by the id spans and hits record. */
export const MessageEventIdSchema = z
  .object({ type: z.literal('message'), id: z.string() })
  .passthrough();

/**
 * Only content-bearing persisted blocks belong in the lexical projection.
 * Passthrough preserves forward-compatible fields without indexing them.
 */
export const SearchableBlockSchema = z.discriminatedUnion('type', [
  SessionListingTextBlockSchema,
  z.object({ type: z.literal('thinking'), thinking: z.string() }).passthrough(),
  z
    .object({
      type: z.literal('tool_use'),
      name: z.string().optional(),
      input: z.unknown(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal('tool_result'),
      tool_use_id: z.string().optional().catch(undefined),
      content: z.union([z.string(), z.array(z.unknown())]).optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal('document'),
      source: z
        .object({ type: z.literal('text'), data: z.string() })
        .passthrough(),
    })
    .passthrough(),
]);

/** The summary line contributes only its title and working directory. */
export const SessionStartTextSchema = z
  .object({
    type: z.literal('session_start'),
    title: z.string().optional(),
    cwd: z.string().optional(),
  })
  .passthrough();
