import { z } from 'zod';

export const ErrorSchema = z
  .object({
    detail: z.string().describe('Human-readable error message'),
    status: z.number().describe('HTTP status code'),
    title: z.string().describe('HTTP status title'),
    metadata: z
      .record(z.unknown())
      .optional()
      .describe('Additional error metadata'),
  })
  .strict();

export const FrameworkValidationErrorSchema = z
  .object({
    message: z.string().describe('Request validation error'),
    errors: z
      .array(z.unknown())
      .optional()
      .describe('Framework validation issues, when available'),
  })
  .strict();
