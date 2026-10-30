import { z } from 'zod';

const mistralTextPartSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
});

const mistralStructuredContentPartSchema = z
  .discriminatedUnion('type', [
    mistralTextPartSchema,
    z.object({
      type: z.literal('thinking'),
      thinking: z.array(mistralTextPartSchema.optional().catch(undefined)),
    }),
  ])
  .optional()
  .catch(undefined);

export const mistralStructuredChatCompletionContentSchema = z.array(
  mistralStructuredContentPartSchema
);

export function isMistralApiEndpoint(baseUrl: string): boolean {
  if (!URL.canParse(baseUrl)) return false;
  const hostname = new URL(baseUrl).hostname.toLowerCase();
  return hostname === 'mistral.ai' || hostname.endsWith('.mistral.ai');
}
