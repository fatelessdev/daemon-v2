import { z } from 'zod';

// Only inspect global allowlists; custom rules must not become global
// exclusions. Individual allowlists are validated independently.
export const GitleaksConfigSchema = z.object({
  allowlist: z.unknown().optional(),
  allowlists: z.array(z.unknown()).optional(),
});

// Unknown allowlist fields could restrict its scope, so never strip them.
export const GitleaksPathAllowlistSchema = z
  .object({
    description: z.string().optional(),
    condition: z
      .string()
      .transform((value) => value.toUpperCase())
      .pipe(z.enum(['OR', 'AND', '||', '&&']))
      .default('OR'),
    paths: z.array(z.string()).default([]),
    regexTarget: z.enum(['secret', 'match', 'line']).optional(),
    regexes: z.array(z.string()).default([]),
    stopwords: z.array(z.string()).default([]),
    commits: z.array(z.string()).default([]),
  })
  .strict();
