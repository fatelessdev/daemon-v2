import type { CertificateCache } from '@/utils/certificates/types';
import { CERTIFICATE_CACHE_FALLBACK_TTL_MS } from '@/utils/constants';

// Module-private on purpose: nothing imports it, and the lint rules reject an
// exported string union (factory/no-exported-string-union-types) and an
// exported type outside types.ts (factory/types-file-organization).
type CacheMissReason = 'platform' | 'expired' | 'store-changed';

/**
 * Why a parsed cache cannot be reused on this machine, or undefined when it
 * can. The cache is reusable while it was written on this platform, is
 * younger than the fallback TTL, and the system store fingerprint it was
 * extracted from equals the current one. On platforms without filesystem
 * stores both fingerprints are null, so the TTL alone bounds the cache
 * lifetime there.
 */
export function getCacheMissReason(
  cache: CertificateCache,
  storeFingerprint: string | null
): CacheMissReason | undefined {
  if (cache.platform !== process.platform) return 'platform';
  if (Date.now() - cache.timestamp >= CERTIFICATE_CACHE_FALLBACK_TTL_MS) {
    return 'expired';
  }
  if (cache.storeFingerprint !== storeFingerprint) return 'store-changed';
  return undefined;
}
