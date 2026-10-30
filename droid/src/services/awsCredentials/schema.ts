import { z } from 'zod';

export const awsCredentialHelperRequestSchema = z.object({
  profile: z.string().optional(),
  region: z.string().min(1),
});

export const awsCredentialHelperResponseSchema = z.object({
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  sessionToken: z.string().optional(),
  expiration: z.string().datetime().optional(),
});
