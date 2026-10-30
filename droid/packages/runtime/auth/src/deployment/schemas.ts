import { z } from 'zod';

/** Authentication authority, independent of Factory-managed Prem placement. */
export const AuthDeploymentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('factory') }).passthrough(),
  z
    .object({
      kind: z.literal('customer-prem'),
      origin: z.string().url(),
    })
    .passthrough(),
]);

export type AuthDeployment = z.infer<typeof AuthDeploymentSchema>;

export const AuthDeploymentSelectionSchema = z
  .object({
    version: z.literal(1),
    revision: z.string().uuid(),
    deployment: AuthDeploymentSchema,
  })
  .passthrough();
