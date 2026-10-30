import fs from 'fs';
import path from 'path';

import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  MAC_SYSTEM_BUNDLE_FILE,
  MAC_SYSTEM_KEYCHAINS,
} from '@/utils/constants';

interface LinuxCertificateStores {
  /** PEM bundle files, read whole. */
  files: string[];
  /** Directories whose `*.crt` and `*.pem` entries are read. */
  directories: string[];
}

const LINUX_BUNDLE_FILES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/ca-bundle.pem',
  '/etc/pki/tls/cacert.pem',
  '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
  '/etc/ssl/cert.pem',
];

const LINUX_CERTIFICATE_DIRECTORIES = ['/etc/ssl/certs', '/etc/pki/tls/certs'];

export function getLinuxCertificateStores(): LinuxCertificateStores {
  const files = [...LINUX_BUNDLE_FILES];
  const directories = [...LINUX_CERTIFICATE_DIRECTORIES];
  if (process.env.SSL_CERT_FILE) {
    files.push(process.env.SSL_CERT_FILE);
  }
  if (process.env.SSL_CERT_DIR) {
    directories.push(...process.env.SSL_CERT_DIR.split(':'));
  }
  return { files, directories };
}

function describeStoreEntry(
  target: string,
  format: (stats: fs.Stats) => string
): string {
  try {
    const stats = fs.statSync(target, { throwIfNoEntry: false });
    return `${target}=${stats ? format(stats) : 'absent'}`;
  } catch (error) {
    // A store this process cannot stat cannot be read by extraction either,
    // so the error code is that entry's stable state rather than a probe
    // failure worth aborting certificate loading over.
    return `${target}=${getErrorCode(error) ?? 'error'}`;
  }
}

/**
 * Describe the on-disk state of every system certificate store the platform
 * extraction reads, without opening any of them or spawning a process.
 *
 * Include certificate files inside directories, following symlinks just as
 * extraction does, so edits to existing entries invalidate the cache too.
 * Returns null where certificates do not live on the filesystem (Windows).
 */
export function getSystemCertificateStoreFingerprint(): string | null {
  let files: string[];
  let directories: string[];
  if (process.platform === 'linux') {
    ({ files, directories } = getLinuxCertificateStores());
  } else if (process.platform === 'darwin') {
    files = [...MAC_SYSTEM_KEYCHAINS, MAC_SYSTEM_BUNDLE_FILE];
    directories = [];
  } else {
    return null;
  }

  return [
    ...files.map((file) =>
      describeStoreEntry(file, (stats) => `${stats.size}:${stats.mtimeMs}`)
    ),
    ...directories.flatMap((directory) => {
      const state = describeStoreEntry(
        directory,
        (stats) => `${stats.mtimeMs}`
      );
      try {
        return [
          state,
          ...fs
            .readdirSync(directory)
            .filter((file) => file.endsWith('.crt') || file.endsWith('.pem'))
            .sort()
            .map((file) =>
              describeStoreEntry(
                path.join(directory, file),
                (stats) => `${stats.size}:${stats.mtimeMs}`
              )
            ),
        ];
      } catch (error) {
        return [state, `${directory}=${getErrorCode(error) ?? 'error'}`];
      }
    }),
  ].join('\n');
}
