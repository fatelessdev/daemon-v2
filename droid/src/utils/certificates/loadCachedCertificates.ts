import fsPromises from 'fs/promises';

import { logInfo } from '@factory/logging';
import { isMissingFileError } from '@factory/runtime/json-store';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { getCacheMissReason } from '@/utils/certificates/getCacheMissReason';
import { getCertificateCachePath } from '@/utils/certificates/getCertificateCachePath';
import { CertificateCacheSchema } from '@/utils/certificates/schemas';

function miss(reason: string): null {
  logInfo('Certificate cache invalid, will re-extract', { reason });
  return null;
}

function parseJson(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return undefined;
  }
}

/**
 * Load cached certificates from disk. Every state other than a reusable
 * record of the current schema version is a cache miss that the caller
 * repairs by re-extracting and saving; a save that fails reports itself.
 * @param storeFingerprint - Current system store fingerprint for validation (null where the platform has none)
 * @returns Array of cached certificates, or null on a miss
 */
export async function loadCachedCertificates(
  storeFingerprint: string | null
): Promise<string[] | null> {
  const cachePath = getCertificateCachePath();

  let content: string;
  try {
    content = await fsPromises.readFile(cachePath, 'utf-8');
  } catch (error) {
    if (isMissingFileError(error, cachePath)) return null;
    return miss(getErrorKind(error));
  }

  const json = parseJson(content);
  if (json === undefined) return miss('invalid-json');

  const parsed = CertificateCacheSchema.safeParse(json);
  if (!parsed.success) {
    return miss(
      parsed.error.issues.some((issue) => issue.path[0] === 'version')
        ? 'version'
        : 'schema'
    );
  }

  const cache = parsed.data;
  const rejected = getCacheMissReason(cache, storeFingerprint);
  if (rejected) return miss(rejected);

  logInfo('Using cached system certificates', {
    value: `${cache.certificates.length} certificates, cached ${Math.round((Date.now() - cache.timestamp) / 1000 / 60)} minutes ago`,
  });
  return cache.certificates;
}
