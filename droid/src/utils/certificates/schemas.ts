import { z } from 'zod';

import type { CertificateCache } from '@/utils/certificates/types';

export const CertificateCacheSchema: z.ZodType<CertificateCache> = z.object({
  version: z.number().int(),
  timestamp: z.number().finite(),
  platform: z.string(),
  storeFingerprint: z.string().nullable(),
  certificates: z.array(z.string()),
});
