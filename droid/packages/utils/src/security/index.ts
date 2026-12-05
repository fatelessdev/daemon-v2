import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';

import { S3_FILE_TRANSFER_URLS } from '@factory/common/security';

// eslint-disable-next-line no-restricted-syntax -- PLT-76: migrated from file-level disable
export * from './csp-config';
// eslint-disable-next-line no-restricted-syntax -- PLT-76: migrated from file-level disable
export * from './types';

/** Lower-case SHA-256 hex of UTF-8 text, identical across supported runtimes. */
export function textSha256(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)));
}

// Hashes UTF-16 code units rather than UTF-8: UTF-8 encodes every unpaired
// surrogate as U+FFFD, so distinct strings would compare equal. Platform byte
// order is irrelevant because both operands are digested in the same process.
function utf16Digest(value: string): Uint8Array {
  const units = Uint16Array.from({ length: value.length }, (_, index) =>
    value.charCodeAt(index)
  );
  return sha256(new Uint8Array(units.buffer));
}

/**
 * Compares a presented credential with a secret without stopping at the
 * first mismatch.
 *
 * `===` returns at the first mismatched character, so a caller who can time
 * responses recovers a bearer token, webhook signature, or proxy token one
 * character at a time. Both operands are hashed and every byte of the two
 * fixed-length digests is folded into the result, so neither the mismatch
 * position nor a length mismatch causes an early exit; hashing time still
 * depends on each input's own length. Nullish and empty values return false
 * early, so an unset secret cannot authorize an absent credential.
 */
export function timingSafeStringEqual(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a || !b) return false;
  const left = utf16Digest(a);
  const right = utf16Digest(b);
  // Summing absolute differences visits every byte with no early exit, and the
  // sum is zero only when every byte matches.
  let difference = 0;
  left.forEach((byte, index) => {
    difference += Math.abs(byte - (right[index] ?? 0));
  });
  return difference === 0;
}

function buildFileTransferAllowlist(): {
  origins: ReadonlySet<string>;
  pathStyleBucketsByOrigin: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const origins = new Set<string>();
  const pathStyleBucketsByOrigin = new Map<string, Set<string>>();

  for (const url of S3_FILE_TRANSFER_URLS) {
    const parsed = new URL(url);
    origins.add(parsed.origin);

    const s3Marker = '.s3.';
    const markerIndex = parsed.hostname.indexOf(s3Marker);
    if (markerIndex <= 0) {
      continue;
    }

    const bucket = parsed.hostname.slice(0, markerIndex);
    const pathStyleOrigin = `${parsed.protocol}//${parsed.hostname.slice(
      markerIndex + 1
    )}`;
    const buckets =
      pathStyleBucketsByOrigin.get(pathStyleOrigin) ?? new Set<string>();
    buckets.add(bucket);
    pathStyleBucketsByOrigin.set(pathStyleOrigin, buckets);
  }

  return { origins, pathStyleBucketsByOrigin };
}

const FILE_TRANSFER_ALLOWLIST = buildFileTransferAllowlist();

/**
 * Returns whether `parsedUrl` targets an approved HTTPS S3 file-transfer
 * endpoint, accepting both virtual-hosted-style origins and path-style URLs
 * scoped to an approved bucket for that regional endpoint.
 */
export function isAllowedFileTransferUrl(parsedUrl: URL): boolean {
  if (parsedUrl.protocol !== 'https:') {
    return false;
  }

  if (FILE_TRANSFER_ALLOWLIST.origins.has(parsedUrl.origin)) {
    return true;
  }

  const allowedBuckets = FILE_TRANSFER_ALLOWLIST.pathStyleBucketsByOrigin.get(
    parsedUrl.origin
  );
  if (!allowedBuckets) {
    return false;
  }

  const encodedBucket = parsedUrl.pathname.split('/')[1];
  if (!encodedBucket) {
    return false;
  }

  return allowedBuckets.has(encodedBucket);
}
