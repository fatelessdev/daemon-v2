import { sha1Digest } from '../sha1Digest';

// FNV-1a over UTF-16 code units: the hasher for the on-device session index.
// A bloom prefilter needs dispersion, not cryptography; the sha1-per-trigram
// hasher this replaces cost one full digest per character of indexed text and
// dominated interactive CLI startup (CLI-1632). Changing this hash
// invalidates on-disk blooms, so SEARCH_SCHEMA_VERSION must move with it;
// stale local manifests then rebuild instead of mixing hash functions.
export function hash32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    // eslint-disable-next-line no-bitwise
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // eslint-disable-next-line no-bitwise
  return h >>> 0;
}

// The hasher hosted Firestore session blooms were written with (sha1, first
// four bytes little-endian). Nothing reads or writes those blooms anymore; it
// stays the shared bloom helpers' default.
export function sha1Hash32(str: string): number {
  const h = sha1Digest(str);
  return new DataView(h.buffer, h.byteOffset, h.byteLength).getUint32(0, true);
}
