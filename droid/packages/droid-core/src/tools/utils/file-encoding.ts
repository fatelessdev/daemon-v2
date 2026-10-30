/**
 * Unified file encoding, BOM, and line-ending utilities.
 *
 * Design principles (matching the reference implementation):
 * 1. In-memory content is always LF-normalized and BOM-stripped.
 * 2. Encoding is detected from BOM only (UTF-16LE or UTF-8).
 * 3. Line endings are detected by counting CRLF vs LF in a sample.
 * 4. On write, both encoding and line endings are restored from metadata
 *    captured at read time.
 */

import { FileEncoding, LineEnding } from './enums';
import { UnencodableContentError } from './errors';

import type { FileReadMetadata } from './types';

// ---------------------------------------------------------------------------
// BOM detection and handling
// ---------------------------------------------------------------------------

/** UTF-8 BOM bytes: EF BB BF */
const UTF8_BOM_BYTES = [0xef, 0xbb, 0xbf];
/** UTF-16LE BOM bytes: FF FE */
const UTF16LE_BOM_BYTES = [0xff, 0xfe];
/** UTF-16BE BOM bytes: FE FF */
const UTF16BE_BOM_BYTES = [0xfe, 0xff];

/**
 * Unicode encodings detectable from a BOM or byte pattern. Legacy charsets
 * are detected separately (see detectLegacyEncoding) and identified by name.
 */
type UnicodeFileEncoding = Exclude<FileEncoding, FileEncoding.Legacy>;

/**
 * Detects file encoding from the first bytes of a raw buffer.
 * - UTF-16LE BOM (FF FE) at bytes 0-1 → utf16le
 * - UTF-16BE BOM (FE FF) at bytes 0-1 → utf16be
 * - Otherwise → utf8 (superset of ASCII, supports emojis/CJK)
 */
export function detectEncodingFromBOM(buf: Buffer): UnicodeFileEncoding {
  if (buf.length >= 2) {
    if (buf[0] === UTF16LE_BOM_BYTES[0] && buf[1] === UTF16LE_BOM_BYTES[1]) {
      return FileEncoding.Utf16le;
    }
    if (buf[0] === UTF16BE_BOM_BYTES[0] && buf[1] === UTF16BE_BOM_BYTES[1]) {
      return FileEncoding.Utf16be;
    }
  }
  return FileEncoding.Utf8;
}

/** Sample size (bytes) for the BOM-less UTF-16 NUL-pattern heuristic. */
const UTF16_HEURISTIC_SAMPLE_BYTES = 1024;
/** Fraction of NUL bytes on one parity required to call a buffer UTF-16. */
const UTF16_NUL_RATIO_THRESHOLD = 0.3;
/** Max NUL fraction allowed on the opposite parity (guards vs binary data). */
const UTF16_OPPOSITE_NUL_RATIO_MAX = 0.1;
/** Max fraction of U+FFFD replacement chars allowed in a text-like sample. */
const UTF16_REPLACEMENT_RATIO_MAX = 0.05;
/** Min fraction of printable/whitespace chars required in a text-like sample. */
const UTF16_PRINTABLE_RATIO_MIN = 0.7;

/**
 * Decodes raw bytes to a string for the given encoding. Node has no native
 * UTF-16BE decoder, so we byte-swap a copy to UTF-16LE first.
 */
function decodeString(buf: Buffer, encoding: UnicodeFileEncoding): string {
  if (encoding === FileEncoding.Utf16be) {
    // Drop a trailing odd byte (matches Node's lenient utf16le decoding).
    const evenLength = buf.length - (buf.length % 2);
    const swapped = Buffer.from(buf.subarray(0, evenLength));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return buf.toString(encoding);
}

/**
 * Returns true when a decoded sample reads like text: few U+FFFD replacement
 * characters and a high proportion of printable or common-whitespace code
 * points. Guards the NUL-parity heuristic against binary-ish buffers that
 * happen to have asymmetric NUL patterns.
 */
function looksLikeText(sample: string): boolean {
  if (sample.length === 0) {
    return false;
  }
  let replacement = 0;
  let printableOrCommon = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if (code === 0xfffd) {
      replacement++;
      continue;
    }
    // Common text whitespace: tab, LF, CR.
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      printableOrCommon++;
      continue;
    }
    // Printable ASCII and any code point above DEL (letters, digits, CJK,
    // emoji, etc.); excludes C0 control chars and the DEL character.
    if (code >= 0x20 && code !== 0x7f) {
      printableOrCommon++;
    }
  }
  const replacementRatio = replacement / sample.length;
  const printableRatio = printableOrCommon / sample.length;
  return (
    replacementRatio <= UTF16_REPLACEMENT_RATIO_MAX &&
    printableRatio >= UTF16_PRINTABLE_RATIO_MIN
  );
}

/**
 * Decodes the leading sample of a buffer with the candidate UTF-16 encoding
 * and checks whether it reads like text.
 */
function utf16SampleLooksLikeText(
  buf: Buffer,
  encoding: UnicodeFileEncoding
): boolean {
  const sampleBytes = Math.min(buf.length, UTF16_HEURISTIC_SAMPLE_BYTES);
  const sample = decodeString(buf.subarray(0, sampleBytes), encoding);
  return looksLikeText(sample);
}

/**
 * Heuristically detects BOM-less UTF-16 by the NUL-byte pattern of mostly-ASCII
 * text: UTF-16LE puts a 0x00 high byte at every odd index, UTF-16BE at every
 * even index. Requires strong parity asymmetry so binary files (NULs on both
 * parities) and UTF-8 (no NULs) are not misclassified.
 *
 * @returns Utf16le/Utf16be when confident, otherwise null.
 */
export function detectUtf16WithoutBOM(buf: Buffer): UnicodeFileEncoding | null {
  const sampleLength = Math.min(buf.length, UTF16_HEURISTIC_SAMPLE_BYTES);
  if (sampleLength < 2) {
    return null;
  }

  let evenNul = 0;
  let oddNul = 0;
  let evenTotal = 0;
  let oddTotal = 0;

  for (let i = 0; i < sampleLength; i++) {
    if (i % 2 === 0) {
      evenTotal++;
      if (buf[i] === 0) evenNul++;
    } else {
      oddTotal++;
      if (buf[i] === 0) oddNul++;
    }
  }

  const evenRatio = evenTotal > 0 ? evenNul / evenTotal : 0;
  const oddRatio = oddTotal > 0 ? oddNul / oddTotal : 0;

  if (
    oddRatio >= UTF16_NUL_RATIO_THRESHOLD &&
    evenRatio <= UTF16_OPPOSITE_NUL_RATIO_MAX
  ) {
    return utf16SampleLooksLikeText(buf, FileEncoding.Utf16le)
      ? FileEncoding.Utf16le
      : null;
  }
  if (
    evenRatio >= UTF16_NUL_RATIO_THRESHOLD &&
    oddRatio <= UTF16_OPPOSITE_NUL_RATIO_MAX
  ) {
    return utf16SampleLooksLikeText(buf, FileEncoding.Utf16be)
      ? FileEncoding.Utf16be
      : null;
  }
  return null;
}

/**
 * Detects file encoding: BOM first, then a BOM-less UTF-16 heuristic, falling
 * back to UTF-8. Use this (not detectEncodingFromBOM) when reading files that
 * may be UTF-16 without a BOM, to avoid corrupting them on write.
 */
export function detectEncoding(buf: Buffer): UnicodeFileEncoding {
  const bomEncoding = detectEncodingFromBOM(buf);
  if (bomEncoding !== FileEncoding.Utf8) {
    return bomEncoding;
  }
  // No UTF-16 BOM: could be UTF-8 (with or without BOM) or BOM-less UTF-16.
  return detectUtf16WithoutBOM(buf) ?? FileEncoding.Utf8;
}

// ---------------------------------------------------------------------------
// Legacy (non-UTF) charset detection
// ---------------------------------------------------------------------------

/**
 * Decodes a buffer as UTF-8, returning the decoded string or `null` when the
 * bytes are not well-formed UTF-8, in a single decode. `Buffer.toString('utf8')`
 * never throws: malformed sequences become U+FFFD. Re-encoding the result and
 * comparing it to the original bytes detects that lossy substitution, so
 * genuine legacy bytes (ISO-8859-x, windows-125x, Shift-JIS, ...) are rejected
 * and routed to legacy-charset detection instead of being corrupted to U+FFFD
 * on write. A file that legitimately contains U+FFFD is itself valid UTF-8 and
 * round-trips exactly. This is the same lossless-round-trip guarantee used by
 * detectLegacyEncoding. A leading BOM is preserved (toString does not strip
 * U+FEFF), so the BOM handling in decodeBufferWithMetadata stays correct when
 * the decoded string is reused.
 */
function tryDecodeUtf8(buf: Buffer): string | null {
  const decoded = buf.toString('utf8');
  return Buffer.from(decoded, 'utf8').equals(buf) ? decoded : null;
}

/** Returns true when the buffer is well-formed UTF-8 (empty buffers are). */
export function isValidUtf8(buf: Buffer): boolean {
  return tryDecodeUtf8(buf) !== null;
}

/**
 * Byte-preserving fallback charset: every one of the 256 byte values maps to
 * a distinct code point and back, so decode/encode round-trips losslessly
 * even when the real charset could not be identified.
 */
const LATIN1_FALLBACK_CHARSET = 'latin1';

/**
 * Detects the charset of a non-UTF buffer and returns its canonical
 * iconv-lite name. A candidate is only accepted when decoding and re-encoding
 * reproduces the original bytes exactly, so a wrong guess can never corrupt
 * untouched regions of the file on write. Falls back to latin1, which
 * round-trips all byte values by construction.
 */
export async function detectLegacyEncoding(buf: Buffer): Promise<string> {
  const [{ default: chardet }, { default: iconv }] = await Promise.all([
    import('chardet'),
    import('iconv-lite'),
  ]);
  const candidates = chardet.analyse(buf);
  for (const candidate of candidates) {
    if (
      candidate.confidence > 0 &&
      iconv.encodingExists(candidate.name) &&
      iconv
        .encode(iconv.decode(buf, candidate.name), candidate.name)
        .equals(buf)
    ) {
      return candidate.name;
    }
  }
  return LATIN1_FALLBACK_CHARSET;
}

/**
 * Encodes content to a legacy charset, refusing lossy encodes. Characters
 * with no mapping in the target charset would otherwise be silently written
 * as '?', so on loss this throws UnencodableContentError listing a sample of
 * the offending characters.
 */
const UNENCODABLE_CHARACTER_SAMPLE_LIMIT = 10;

async function encodeLegacyStrict(
  content: string,
  charsetName: string
): Promise<Buffer> {
  const { default: iconv } = await import('iconv-lite');
  const encoded = iconv.encode(content, charsetName);
  if (iconv.decode(encoded, charsetName) === content) {
    return encoded;
  }

  const unencodable = new Set<string>();
  for (const char of content) {
    if (unencodable.size >= UNENCODABLE_CHARACTER_SAMPLE_LIMIT) {
      break;
    }
    if (iconv.decode(iconv.encode(char, charsetName), charsetName) !== char) {
      unencodable.add(char);
    }
  }
  throw new UnencodableContentError({
    charsetName,
    unencodableCharacters: [...unencodable],
  });
}

/** Checks whether the string content starts with a UTF-8 BOM (U+FEFF). */
export function hasUtf8BOM(content: string): boolean {
  return content.length > 0 && content.charCodeAt(0) === 0xfeff;
}

/** Checks whether a raw buffer starts with a UTF-8 BOM (EF BB BF). */
export function hasUtf8BOMInBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 3 &&
    buf[0] === UTF8_BOM_BYTES[0] &&
    buf[1] === UTF8_BOM_BYTES[1] &&
    buf[2] === UTF8_BOM_BYTES[2]
  );
}

/** Removes a leading UTF-8 BOM (U+FEFF) from string content if present. */
export function stripBOM(content: string): string {
  return hasUtf8BOM(content) ? content.slice(1) : content;
}

/**
 * Detects whether a raw buffer begins with the BOM bytes for the given
 * encoding. Checking at the byte layer (rather than inspecting the decoded
 * string) avoids conflating a real leading U+FEFF content character in a
 * BOM-less file with an actual byte-order mark.
 */
export function hasBOMForEncoding(
  buf: Buffer,
  encoding: FileEncoding
): boolean {
  switch (encoding) {
    case FileEncoding.Utf16le:
      return (
        buf.length >= 2 &&
        buf[0] === UTF16LE_BOM_BYTES[0] &&
        buf[1] === UTF16LE_BOM_BYTES[1]
      );
    case FileEncoding.Utf16be:
      return (
        buf.length >= 2 &&
        buf[0] === UTF16BE_BOM_BYTES[0] &&
        buf[1] === UTF16BE_BOM_BYTES[1]
      );
    default:
      return hasUtf8BOMInBuffer(buf);
  }
}

/** Returns the BOM bytes for the given encoding. */
function bomBytesFor(encoding: FileEncoding): Buffer {
  switch (encoding) {
    case FileEncoding.Utf16le:
      return Buffer.from(UTF16LE_BOM_BYTES);
    case FileEncoding.Utf16be:
      return Buffer.from(UTF16BE_BOM_BYTES);
    default:
      return Buffer.from(UTF8_BOM_BYTES);
  }
}

// ---------------------------------------------------------------------------
// Line ending detection and normalization
// ---------------------------------------------------------------------------

/**
 * Detects the predominant line ending style by counting CRLF vs pure-LF
 * occurrences across the full content. The whole decoded string is already in
 * memory, so scanning it all (rather than a prefix sample) avoids rewriting a
 * CRLF tail to LF when only the header was sampled.
 *
 * Bare CR (classic Mac) is also counted so CR-only files round-trip instead of
 * being rewritten as LF.
 *
 * @param content - The content to analyze (should be raw, pre-normalization)
 * @returns CRLF, CR, or LF depending on the predominant style
 */
export function detectLineEnding(content: string): LineEnding {
  const CR = 13;
  const LF = 10;
  let crlfCount = 0;
  let pureLFCount = 0;
  let bareCRCount = 0;

  // Jump newline-to-newline with native indexOf instead of indexing every
  // character: still a full-file scan (so a CRLF tail after an LF header is
  // detected) but ~15x faster on large files and allocation-free.
  let idx = content.indexOf('\n');
  while (idx !== -1) {
    if (idx > 0 && content.charCodeAt(idx - 1) === CR) {
      crlfCount++;
    } else {
      pureLFCount++;
    }
    idx = content.indexOf('\n', idx + 1);
  }

  // Count bare CR (a CR not immediately followed by LF). Skips the second scan
  // entirely for the common case of files with no carriage returns.
  let crIdx = content.indexOf('\r');
  while (crIdx !== -1) {
    if (content.charCodeAt(crIdx + 1) !== LF) {
      bareCRCount++;
    }
    crIdx = content.indexOf('\r', crIdx + 1);
  }

  // CR only wins when it is strictly the most common style; otherwise preserve
  // the prior CRLF-vs-LF behavior (CRLF wins ties against LF).
  if (bareCRCount > crlfCount && bareCRCount > pureLFCount) {
    return LineEnding.CR;
  }
  return crlfCount > pureLFCount ? LineEnding.CRLF : LineEnding.LF;
}

/**
 * Normalizes all line endings in content to LF.
 * Converts CRLF → LF, then bare CR → LF.
 */
export function normalizeToLF(content: string): string {
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Converts all line endings in content to the specified target style.
 * First normalizes to LF, then converts to CRLF or bare CR if needed.
 */
export function convertLineEndings(
  content: string,
  target: LineEnding
): string {
  const lf = normalizeToLF(content);
  switch (target) {
    case LineEnding.CRLF:
      return lf.replace(/\n/g, '\r\n');
    case LineEnding.CR:
      return lf.replace(/\n/g, '\r');
    default:
      return lf;
  }
}

/**
 * Encodes a string to raw bytes for the given encoding. UTF-16BE is produced
 * by encoding to UTF-16LE and byte-swapping.
 */
function encodeString(content: string, encoding: UnicodeFileEncoding): Buffer {
  if (encoding === FileEncoding.Utf16be) {
    const le = Buffer.from(content, 'utf16le');
    le.swap16();
    return le;
  }
  return Buffer.from(content, encoding);
}

// ---------------------------------------------------------------------------
// Full read with metadata (buffer-based)
// ---------------------------------------------------------------------------

/**
 * Reads a raw buffer and produces LF-normalized, BOM-stripped content along
 * with metadata needed to restore the original encoding/line-ending/BOM on
 * write.
 *
 * This is the canonical "read for LLM" function. The returned `content` is
 * always LF-only with no BOM — what the LLM should see.
 */
export async function decodeBufferWithMetadata(
  buf: Buffer
): Promise<FileReadMetadata> {
  const encoding = detectEncoding(buf);

  // For UTF-8, validate and decode in a single pass: well-formed UTF-8 reuses
  // the decoded string below. A UTF-8 detection that fails to decode is really
  // a legacy charset (ISO-8859-x, windows-125x, Shift-JIS, ...); decoding that
  // as UTF-8 would turn every non-ASCII byte into U+FFFD and bake the
  // corruption in on write, so detect the charset (with a lossless-round-trip
  // guarantee) instead.
  let raw: string;
  if (encoding === FileEncoding.Utf8) {
    const utf8 = tryDecodeUtf8(buf);
    if (utf8 === null) {
      const legacyEncoding = await detectLegacyEncoding(buf);
      const { default: iconv } = await import('iconv-lite');
      const rawLegacy = iconv.decode(buf, legacyEncoding);
      return {
        content: normalizeToLF(rawLegacy),
        encoding: FileEncoding.Legacy,
        legacyEncoding,
        lineEndings: detectLineEnding(rawLegacy),
        hadBOM: false,
      };
    }
    raw = utf8;
  } else {
    raw = decodeString(buf, encoding);
  }

  // Determine BOM presence from the raw bytes BEFORE stripping, so a genuine
  // leading U+FEFF content character in a BOM-less file is not mistaken for a
  // byte-order mark (which would otherwise add a BOM back on write).
  const hadBOM = hasBOMForEncoding(buf, encoding);

  // Strip the decoded leading U+FEFF only when the bytes actually had a BOM.
  // When hadBOM is false, a leading U+FEFF is preserved as real content.
  if (hadBOM && hasUtf8BOM(raw)) {
    raw = stripBOM(raw);
  }

  // Detect line endings from the raw (pre-normalization) content
  const lineEndings = detectLineEnding(raw);

  // Normalize to LF for in-memory processing
  const content = normalizeToLF(raw);

  return { content, encoding, lineEndings, hadBOM };
}

/**
 * Encodes LF-normalized content back to its original on-disk form by
 * restoring line endings, BOM, and encoding.
 *
 * @param content - LF-normalized content (as produced by decodeBufferWithMetadata)
 * @param metadata - Encoding metadata captured at read time
 * @returns Buffer ready to write to disk
 */
export async function encodeContentWithMetadata(
  content: string,
  metadata: Pick<
    FileReadMetadata,
    'encoding' | 'legacyEncoding' | 'lineEndings' | 'hadBOM'
  >
): Promise<Buffer> {
  let output = content;

  // Restore line endings (LF needs no conversion since content is already LF).
  if (
    metadata.lineEndings === LineEnding.CRLF ||
    metadata.lineEndings === LineEnding.CR
  ) {
    output = convertLineEndings(output, metadata.lineEndings);
  }

  // Legacy charsets never carry a BOM; encode strictly so characters without
  // a mapping abort the write instead of degrading to '?' substitutions.
  // Throws UnencodableContentError on loss.
  if (metadata.encoding === FileEncoding.Legacy) {
    return await encodeLegacyStrict(
      output,
      metadata.legacyEncoding ?? LATIN1_FALLBACK_CHARSET
    );
  }

  // Encode the content to the original encoding first.
  const body = encodeString(output, metadata.encoding);

  // Restore the BOM at the byte layer so a genuine leading U+FEFF content
  // character is not conflated with the file's BOM metadata.
  if (!metadata.hadBOM) {
    return body;
  }
  return Buffer.concat([bomBytesFor(metadata.encoding), body]);
}

// ---------------------------------------------------------------------------
// Change-level line-ending alignment (used by Edit tool)
// ---------------------------------------------------------------------------

/**
 * Aligns the line endings of `text` to match the style found in `content`.
 * This is a safety net: since content is now LF-normalized on read, the
 * LLM's old_str/new_str are expected to be LF, but this handles cases where
 * the LLM sends CRLF anyway.
 *
 * @param content - Reference content (determines target line ending style)
 * @param text - Text to align
 * @returns Text with line endings matching the content's style
 */
export function alignLineEndingsToContent(
  content: string,
  text: string
): string {
  if (!text) {
    return text;
  }

  const usesCRLF = content.includes('\r\n');

  // First normalize to LF only
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // Then convert to target format
  if (usesCRLF) {
    return normalized.replace(/\n/g, '\r\n');
  }

  return normalized;
}
