import type { CertificateCache } from '@/utils/certificates/types';
import {
  CERTIFICATE_CACHE_VERSION,
  CERTIFICATE_CACHE_FALLBACK_TTL_MS,
} from '@/utils/constants';

/**
 * Check if a certificate cache is valid for the current system stores.
 * The cache is valid while it is the current schema version, was written on
 * this platform, is younger than the fallback TTL, and the system store
 * fingerprint it was extracted from equals the current one. On platforms
 * without filesystem stores both fingerprints are null, so the TTL alone
 * bounds the cache lifetime there.
 */
export function isCacheValid(
  cache: CertificateCache,
  storeFingerprint: string | null
): boolean {
  if (cache.version !== CERTIFICATE_CACHE_VERSION) {
    return false;
  }
  if (cache.platform !== process.platform) {
    return false;
  }

  const age = Date.now() - cache.timestamp;
  if (age >= CERTIFICATE_CACHE_FALLBACK_TTL_MS) {
    return false;
  }

  return cache.storeFingerprint === storeFingerprint;
}
