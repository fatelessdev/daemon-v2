import fsPromises from 'fs/promises';

import { logInfo, logWarn } from '@factory/logging';
import { isMissingFileError } from '@factory/runtime/json-store';

import { getCertificateCachePath } from '@/utils/certificates/getCertificateCachePath';
import { isCacheValid } from '@/utils/certificates/isCacheValid';
import { CertificateCacheSchema } from '@/utils/certificates/schemas';

/**
 * Load cached certificates from disk
 * @param storeFingerprint - Current system store fingerprint for validation (null where the platform has none)
 * @returns Array of cached certificates, or null if cache is invalid/missing
 */
export async function loadCachedCertificates(
  storeFingerprint: string | null
): Promise<string[] | null> {
  try {
    const cachePath = getCertificateCachePath();

    let content: string;
    try {
      content = await fsPromises.readFile(cachePath, 'utf-8');
    } catch (error) {
      if (isMissingFileError(error, cachePath)) return null;
      throw error;
    }

    const cache = CertificateCacheSchema.parse(JSON.parse(content));

    if (!isCacheValid(cache, storeFingerprint)) {
      logInfo('Certificate cache invalid, will re-extract', {
        value: `storeChanged: ${cache.storeFingerprint !== storeFingerprint}, cacheAge: ${Date.now() - cache.timestamp}ms`,
      });
      return null;
    }

    logInfo('Using cached system certificates', {
      value: `${cache.certificates.length} certificates, cached ${Math.round((Date.now() - cache.timestamp) / 1000 / 60)} minutes ago`,
    });
    return cache.certificates;
  } catch (error) {
    logWarn('Failed to load certificate cache, will re-extract', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
