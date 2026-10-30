import path from 'path';

import { normalizeCertificate } from '@/utils/certificates/normalizeCertificate';

const PEM_CERTIFICATE_MARKER = '-----BEGIN CERTIFICATE-----';

/**
 * How an extra-CA variable (`NODE_EXTRA_CA_CERTS`, `FACTORY_EXTRA_CA_CERTS`)
 * is read: inline PEM content, or a `path.delimiter` list of certificate
 * files with empty entries dropped. The certificate loader reads the files
 * this names and the launch-path anchoring resolves the same ones, so both
 * decide through this one parser.
 */
export function parseExtraCaCertsValue(
  value: string
): { pem: string } | { paths: string[] } {
  return value.includes(PEM_CERTIFICATE_MARKER)
    ? { pem: value }
    : { paths: value.split(path.delimiter).filter(Boolean) };
}

/**
 * Parse PEM-formatted certificates from a string
 */
export function parseCertificates(content: string): string[] {
  // First normalize the content
  const normalized = normalizeCertificate(content);

  // More flexible regex that handles various formatting issues
  const matches = normalized.match(
    /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g
  );

  if (!matches) {
    return [];
  }

  // Clean up each certificate
  return matches.map((cert) => {
    // Ensure proper formatting
    const lines = cert.split('\n').filter((line) => line.trim());
    const header = lines[0];
    const footer = lines[lines.length - 1];
    const body = lines.slice(1, -1).join('\n');

    // Rebuild with consistent formatting
    return `${header}\n${body}\n${footer}`;
  });
}
