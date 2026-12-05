import { z } from 'zod';

import { WhoamiIdentitySchema } from '../../credentials/schemas';

/**
 * The routing facts an API key's last whoami answer resolved, persisted beside
 * the credential files so the next process can route before the answer
 * arrives again. It names no user: whose key it is, each process learns from
 * its own live answer. Bound to one backend and one credential id (a hash,
 * never the key); anything else on disk is another principal's, or an older
 * shape, and is ignored.
 */
export const ApiKeyIdentitySeedSchema = z.object({
  version: z.literal(2),
  apiBaseUrl: z.string(),
  credentialId: z.string(),
  routing: WhoamiIdentitySchema,
});

export type ApiKeyIdentitySeed = z.infer<typeof ApiKeyIdentitySeedSchema>;
