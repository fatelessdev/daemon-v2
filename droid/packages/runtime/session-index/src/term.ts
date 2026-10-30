import {
  BLOOM_BYTES_PER_BIT,
  BLOOM_HASHES,
  BLOOM_HEADROOM,
  BLOOM_MAX_BYTES,
  BLOOM_MIN_BYTES,
  TERM_HEX_MAX_CHARS,
  TERM_MAX_CHARS,
  TERM_MIN_CHARS,
  TERM_FILTER_SCHEMA_VERSION,
  TERM_PREFIX_LENGTHS,
  TERM_STOPLIST,
} from './constants';

/**
 * A prefilter over whole terms: which sessions could possibly contain one.
 *
 * Terms rather than trigrams, because at session granularity a trigram is not
 * rare: transcripts carry base64, UUIDs and minified code, so a long session
 * contains nearly every three-byte combination and presence ends up measuring
 * size rather than content. Most distinct terms, by contrast, occur in exactly
 * one session.
 *
 * Each session carries a bloom of its terms rather than the corpus carrying a
 * posting list per term. A corpus vocabulary is millions of fragments nobody
 * searches for, and one row each is almost all overhead; a bloom has no per-term
 * cost, and because it is a union of bits it absorbs an appended line without
 * re-reading the transcript.
 *
 * A bloom answers "possibly" or "certainly not", and only the second is used:
 * it never hides a session it was given, so the scan that follows still decides.
 */

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function hashTerm(term: string): number {
  let hash = FNV_OFFSET;
  for (let i = 0; i < term.length; i += 1) {
    hash = Math.imul(hash ^ term.charCodeAt(i), FNV_PRIME);
  }
  return hash >>> 0;
}

/**
 * Compared by hash, so the hot loop never builds a string to check membership.
 * A collision only drops one extra term from the filter, which costs a little
 * narrowing and no correctness.
 */
const STOPLIST_HASHES = new Set(TERM_STOPLIST.map(hashTerm));

function isTermChar(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a)
  );
}

function isHexChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66);
}

/**
 * Whether a term earns a place in a filter. Decidable from the term alone, so
 * a query reaches the same answer about its own text and knows when it must
 * scan instead of filter.
 */
function isIndexable(hash: number, length: number, allHex: boolean): boolean {
  if (length < TERM_MIN_CHARS || length > TERM_MAX_CHARS) return false;
  if (allHex && length >= TERM_HEX_MAX_CHARS) return false;
  return !STOPLIST_HASHES.has(hash >>> 0);
}

/**
 * Bit positions for one term. A second hash derived from the first generates
 * the rest, the standard double-hashing construction, so tokenising pays for
 * one hash rather than {@link BLOOM_HASHES}.
 */
function positionsOf(hash: number, bits: number, into: number[]): void {
  const first = hash >>> 0;
  const second = (Math.imul(hash, 0x9e3779b1) >>> 0) | 1;
  for (let i = 0; i < BLOOM_HASHES; i += 1) {
    // `Math.imul` is signed, so the sum is forced back to unsigned before the
    // modulo; a negative position would drop the write and miss every read.
    into[i] = ((first + Math.imul(i, second)) >>> 0) % bits;
  }
}

const scratch: number[] = new Array<number>(BLOOM_HASHES).fill(0);

function bloomAdd(bloom: Uint8Array, hash: number): void {
  positionsOf(hash, bloom.length * 8, scratch);
  for (const position of scratch) {
    const byte = position >> 3;
    bloom[byte] = (bloom[byte] ?? 0) | (1 << (position & 7));
  }
}

/**
 * Hashes of every indexable term in `text`.
 *
 * There is exactly one tokeniser, and both the writer here and the lexical
 * query side go through it; two copies of this loop drifting apart is how a
 * query ends up filtering on terms the index never stored, which silently
 * deletes results rather than failing.
 *
 * `tokenizeTerms` returns a buffer owned by this module and refilled on every
 * call, so a pass over a corpus tokenises millions of lines without
 * allocating. Callers read it and move on. The writer never fills it:
 * `addTermsToBloom` streams each hash into the filter as its word ends, so a
 * record of any size costs no array of its hashes.
 */
const termBuffer: number[] = [];
const collectTerm = (hash: number): void => {
  termBuffer.push(hash);
};

/**
 * A second FNV basis, so a word prefix and a whole term with the same letters
 * are different entries: `tool` as a whole word says nothing about `toolbox`.
 */
const PREFIX_OFFSET = 0x050c5d1f;
const MAX_PREFIX_LENGTH = Math.max(...TERM_PREFIX_LENGTHS);
const PREFIX_LENGTH = new Uint8Array(MAX_PREFIX_LENGTH + 1);
for (const length of TERM_PREFIX_LENGTHS) PREFIX_LENGTH[length] = 1;
const wordPrefixes = new Uint32Array(TERM_PREFIX_LENGTHS.length);

/**
 * Word prefixes are kept only for words that are not all hex digits: a hash or
 * id contributes a prefix per fragment and narrows nothing. A query fragment
 * cannot see the rest of its word, so it checks a prefix only when the
 * fragment itself is not all hex; see {@link queryPrefixHash}.
 */
function scanTerms(
  text: string,
  emit: (hash: number) => void,
  prefixes: boolean
): void {
  let hash = FNV_OFFSET;
  let prefixHash = PREFIX_OFFSET;
  let pending = 0;
  let length = 0;
  let allHex = true;

  for (let i = 0; i <= text.length; i += 1) {
    const code = i < text.length ? text.charCodeAt(i) : 0x20;
    if (i < text.length && isTermChar(code)) {
      // Fold ASCII case, matching ripgrep's --ignore-case on ASCII input.
      const folded = code >= 0x41 && code <= 0x5a ? code + 0x20 : code;
      hash = Math.imul(hash ^ folded, FNV_PRIME);
      length += 1;
      allHex = allHex && isHexChar(folded);
      if (prefixes && length <= MAX_PREFIX_LENGTH) {
        prefixHash = Math.imul(prefixHash ^ folded, FNV_PRIME);
        if (PREFIX_LENGTH[length] === 1) {
          wordPrefixes[pending] = prefixHash >>> 0;
          pending += 1;
        }
      }
      continue;
    }
    if (isIndexable(hash, length, allHex)) emit(hash >>> 0);
    if (!allHex) {
      for (let p = 0; p < pending; p += 1) emit(wordPrefixes[p]!);
    }
    hash = FNV_OFFSET;
    prefixHash = PREFIX_OFFSET;
    pending = 0;
    length = 0;
    allHex = true;
    // The writer tokenizes parsed JSON content. A literal backslash is just a
    // boundary: swallowing the following character would hide a whole-word hit.
  }
}

export function tokenizeTerms(text: string): readonly number[] {
  termBuffer.length = 0;
  scanTerms(text, collectTerm, false);
  return termBuffer;
}

/** Every whole term and word prefix of `text`, through the one tokenizer. */
export function addTermsToBloom(text: string, bloom: Uint8Array): void {
  scanTerms(text, (hash) => bloomAdd(bloom, hash), true);
}

/** Only terms indexed by the writer may exclude a candidate. */
export function queryTermHashes(text: string): number[] {
  return [...new Set(tokenizeTerms(text))];
}

/**
 * The prefix entry a filter holds for every word that begins with `fragment`
 * (ASCII letters and digits only): its longest stored prefix length at most
 * the fragment's. Undefined when no such length exists or the fragment is all
 * hex digits, so the fragment cannot rule a session out.
 */
export function queryPrefixHash(fragment: string): number | undefined {
  let length = 0;
  for (const candidate of TERM_PREFIX_LENGTHS) {
    if (candidate <= fragment.length && candidate > length) length = candidate;
  }
  if (length === 0 || /^[0-9a-fA-F]+$/.test(fragment)) return undefined;
  let hash = PREFIX_OFFSET;
  for (let i = 0; i < length; i += 1) {
    const code = fragment.charCodeAt(i);
    if (!isTermChar(code)) return undefined;
    const folded = code >= 0x41 && code <= 0x5a ? code + 0x20 : code;
    hash = Math.imul(hash ^ folded, FNV_PRIME);
  }
  return hash >>> 0;
}

/** A missing or saturated filter can never exclude a transcript. */
export function bloomCouldContainAll(
  bloom: Uint8Array,
  hashes: readonly number[]
): boolean {
  if (bloom.length === 0) return true;
  for (const hash of hashes) {
    positionsOf(hash, bloom.length * 8, scratch);
    for (const position of scratch) {
      if (((bloom[position >> 3] ?? 0) & (1 << (position & 7))) === 0) {
        return false;
      }
    }
  }
  return true;
}

/**
 * The filter size a transcript of `fileSize` bytes needs, in bytes.
 *
 * Distinct term count tracks byte count closely, so the divisor sets bits per
 * term and bits per term sets the false-positive rate. A filter smaller than
 * this for its transcript is outgrown and rebuilt from the whole file.
 */
export function bloomBytesFor(fileSize: number): number {
  return Math.max(
    BLOOM_MIN_BYTES,
    Math.min(BLOOM_MAX_BYTES, Math.round(fileSize / BLOOM_BYTES_PER_BIT))
  );
}

/**
 * Whether a reader may rule a session out by its stored term filter: only
 * when the filter exists and the row's schema version is at least the one
 * that introduced the projection. A binary from before it stamps its own
 * lower version on every row it advances and never touches the filter, so a
 * filter it left behind describes a shorter transcript; trusting that one
 * would hide sessions that hold the term. Accepted gap: a binary older than
 * dev's 005 writes no version, so a row it advances keeps its stamp and its
 * stale filter stays trusted until a current binary rereads the transcript;
 * see the README.
 */
export function isTermFilterTrusted(stored: {
  readonly schemaVersion?: number;
  readonly termFilterBytes?: number;
}): boolean {
  return (
    (stored.termFilterBytes ?? 0) > 0 &&
    (stored.schemaVersion ?? 0) >= TERM_FILTER_SCHEMA_VERSION
  );
}

/** A new, empty filter for a transcript of `fileSize` bytes, with headroom. */
export function createTermFilter(fileSize: number): Uint8Array {
  return new Uint8Array(
    Math.min(
      BLOOM_MAX_BYTES,
      Math.round(bloomBytesFor(fileSize) * BLOOM_HEADROOM)
    )
  );
}
