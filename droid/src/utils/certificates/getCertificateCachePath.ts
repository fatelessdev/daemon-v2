import path from 'path';

import { CERTIFICATE_CACHE_FILE } from '@/utils/constants';
import { getUserFactoryDir } from '@/utils/factoryPaths';

/**
 * Get the path to the certificate cache file
 */
export function getCertificateCachePath(): string {
  const factoryDir = getUserFactoryDir();
  return path.join(factoryDir, 'certs', CERTIFICATE_CACHE_FILE);
}
