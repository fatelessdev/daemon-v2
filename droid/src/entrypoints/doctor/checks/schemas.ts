import { z } from 'zod';

export const BreadcrumbSchema = z.object({
  at: z.string().datetime(),
  message: z.string().max(512),
});

export const JSON_OBJECT_SCHEMA = z.record(z.unknown());
export const REQUEST_ID_SCHEMA = z.string().regex(/^[A-Za-z0-9:._-]{1,200}$/);

export const ANTHROPIC_EVENT_SCHEMA = z.object({
  type: z.string(),
  delta: z
    .object({ type: z.string().optional(), text: z.string().optional() })
    .optional(),
});

export const RESPONSES_EVENT_SCHEMA = z.object({
  type: z.string(),
  delta: z.unknown().optional(),
});

export const CHAT_CHUNK_SCHEMA = z.object({
  error: z.unknown().optional(),
  choices: z
    .array(
      z.object({
        delta: z.object({ content: z.string().nullish() }).nullish(),
        finish_reason: z.string().nullish(),
      })
    )
    .optional(),
});

export const GEMINI_CHUNK_SCHEMA = z.object({
  error: z.unknown().optional(),
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  text: z.string().optional(),
                  thought: z.boolean().optional(),
                })
              )
              .optional(),
          })
          .optional(),
        finishReason: z.string().nullish(),
      })
    )
    .optional(),
});
