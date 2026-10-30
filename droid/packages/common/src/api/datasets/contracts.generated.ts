// Generated from evals/contracts/factory-task-metadata.schema.json.
// Source schema SHA-256: ab7d8c5c7019439ca339ed8af1937698f244dddd0d8f4ac8c1088615e44f875d
// Regenerate with evals/contracts/generate.sh.
import { z } from 'zod';

export const FactoryTaskMetadataSchema = z
  .object({
    repositories: z
      .array(
        z
          .object({
            name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
            path: z
              .string()
              .regex(/^source(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/)
              .max(2048),
            sha256: z.string().regex(/^[0-9a-f]{64}$/),
            bytes: z.number().int().gte(1).lte(2147483648),
          })
          .strict()
      )
      .min(1)
      .optional(),
    title: z.string().max(512).optional(),
    category: z.string().max(128).optional(),
    difficulty: z.string().max(128).optional(),
    tags: z.array(z.string().max(128)).max(64).optional(),
    source_url: z.string().max(2048).optional(),
    repository: z
      .object({
        source: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
        path: z.string().min(2),
        checkout: z.string().min(1),
        history: z.enum(['snapshot', 'ancestors']).default('snapshot'),
        revisions: z.record(z.string().regex(/^[0-9a-f]{40}$/)),
        objects_sha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
        files: z
          .array(
            z
              .object({
                source: z.string().min(1),
                path: z.string().min(2),
                bytes: z.number().int().gte(0).lte(2147483648),
                sha256: z.string().regex(/^[0-9a-f]{64}$/),
              })
              .strict()
          )
          .default([]),
      })
      .strict()
      .optional(),
  })
  .catchall(z.any())
  .describe(
    'Factory-owned fields inside Harbor task.toml [metadata]. Other Harbor metadata keys are preserved.'
  );
