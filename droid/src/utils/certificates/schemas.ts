import { z } from 'zod';

import type { CertificateCache } from '@/utils/certificates/types';
import { CERTIFICATE_CACHE_VERSION } from '@/utils/constants';

export const CertificateCacheSchema: z.ZodType<CertificateCache> = z.object({
  version: z.literal(CERTIFICATE_CACHE_VERSION),
  timestamp: z.number().finite(),
  platform: z.string(),
  storeFingerprint: z.string().nullable(),
  certificates: z.array(z.string()),
});
