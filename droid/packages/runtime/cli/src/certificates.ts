import { X509Certificate } from 'crypto';
import fs from 'fs';
import path from 'path';

import { logWarn, logWarnOnce } from '@factory/logging';
import { getErrorKind } from '@factory/utils/errors/errorCode';

const PEM_CERTIFICATE_MARKER = '-----BEGIN CERTIFICATE-----';
const MAX_CERTIFICATE_COUNT = 4096;

/**
 * How an extra-CA variable (`NODE_EXTRA_CA_CERTS`, `FACTORY_EXTRA_CA_CERTS`)
 * is read: inline PEM content, or a `path.delimiter` list of certificate
 * files with empty entries dropped. The CLI's certificate loader and
 * launch-path anchoring, and the desktop main process, read values through
 * this parser; `stripFactoryCaBundlesFromEnv` and the CLI's `doctor` check
 * still apply the same rule themselves.
 */
export function parseExtraCaCertsValue(
  value: string
): { pem: string } | { paths: string[] } {
  return value.includes(PEM_CERTIFICATE_MARKER)
    ? { pem: value }
    : { paths: value.split(path.delimiter).filter(Boolean) };
}

/**
 * Normalize certificate content to handle cross-platform issues
 */
function normalizeCertificate(content: string): string {
  let normalized = content;
  normalized = normalized.replace(/^\uFEFF/, '');
  normalized = normalized.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  normalized = normalized.trim();
  normalized = normalized.replace(
    /-----\s*BEGIN\s+CERTIFICATE\s*-----/g,
    '-----BEGIN CERTIFICATE-----'
  );
  normalized = normalized.replace(
    /-----\s*END\s+CERTIFICATE\s*-----/g,
    '-----END CERTIFICATE-----'
  );

  return normalized;
}

/**
 * Parse PEM-formatted certificates from a string
 */
export function parseCertificates(content: string): string[] {
  const matches = normalizeCertificate(content).match(
    /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g
  );

  if (!matches) {
    return [];
  }

  // Rebuild each certificate with consistent formatting
  return matches.map((cert) => {
    const lines = cert.split('\n').filter((line) => line.trim());
    const header = lines[0];
    const footer = lines[lines.length - 1];
    const body = lines.slice(1, -1).join('\n');

    return `${header}\n${body}\n${footer}`;
  });
}

type CertificateIdentity = { key: string; readable: boolean };

// Parsing every bundled and OS root costs tens of milliseconds, and the CLI's
// child-bundle pass and later rebuilds pass the same strings again. The
// entries come from the bundled roots, the OS store and configured CA files,
// so the map stays close to their size without eviction.
const identityByCertificate = new Map<string, CertificateIdentity>();

/**
 * A certificate's identity: its SHA-256 fingerprint when it parses, however
 * its lines are wrapped, and its text otherwise, so a copy OpenSSL cannot
 * read never stands in for one it can.
 */
function certificateIdentity(certificate: string): CertificateIdentity {
  const cached = identityByCertificate.get(certificate);
  if (cached) return cached;
  let identity: CertificateIdentity;
  try {
    identity = {
      key: new X509Certificate(certificate).fingerprint256,
      readable: true,
    };
  } catch (error) {
    logWarnOnce(
      'ca-certificate-unreadable',
      'Could not parse a certificate in a CA list',
      { reason: getErrorKind(error) }
    );
    identity = { key: normalizeCertificate(certificate), readable: false };
  }
  identityByCertificate.set(certificate, identity);
  return identity;
}

/**
 * `certificates` without duplicates, capped because OpenSSL parses every
 * entry again for each new TLS context. Earlier entries win both the dedupe
 * and the cap, so callers list them in priority order. `readableOnly` also
 * drops entries that do not parse as X.509.
 */
export function combineTrustedCertificates(
  certificates: readonly string[],
  {
    warnOverLimit = true,
    readableOnly = false,
  }: { warnOverLimit?: boolean; readableOnly?: boolean } = {}
): string[] {
  const byKey = new Map<string, string>();
  for (const certificate of certificates) {
    const { key, readable } = certificateIdentity(certificate);
    if ((readable || !readableOnly) && !byKey.has(key)) {
      byKey.set(key, certificate);
    }
  }
  const unique = [...byKey.values()];
  if (warnOverLimit && unique.length > MAX_CERTIFICATE_COUNT) {
    logWarn('Certificate bundle exceeds safe entry limit', {
      count: unique.length,
      limit: MAX_CERTIFICATE_COUNT,
    });
  }
  return unique.slice(0, MAX_CERTIFICATE_COUNT);
}

/** The certificates an extra-CA variable's value names; unreadable files give none. */
export function readExtraCaCertificates(value: string | undefined): string[] {
  if (!value) return [];
  const extra = parseExtraCaCertsValue(value);
  if ('pem' in extra) return parseCertificates(extra.pem);
  return extra.paths.flatMap((candidate) => {
    try {
      return parseCertificates(fs.readFileSync(candidate, 'utf-8'));
    } catch (error) {
      logWarnOnce(
        'extra-ca-source-unreadable',
        'Could not read extra CA certificate file',
        { reason: getErrorKind(error) }
      );
      return [];
    }
  });
}
