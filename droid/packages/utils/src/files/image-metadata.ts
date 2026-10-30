function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function fourcc(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
}

function startsWith(
  bytes: Uint8Array,
  signature: readonly number[],
  offset = 0
): boolean {
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

/** Whether the single-bit `flag` is set in `byte`, without bitwise operators. */
function hasBit(byte: number, flag: number): boolean {
  return Math.floor(byte / flag) % 2 === 1;
}

/** Builds the output from kept ranges of `source`, merging adjacent ones. */
function outputBuilder(source: Uint8Array) {
  const parts: Uint8Array[] = [];
  let start = 0;
  let end = 0;
  const flush = () => {
    if (end > start) parts.push(source.subarray(start, end));
    start = end;
  };
  return {
    keep(from: number, to: number) {
      if (from !== end) {
        flush();
        start = from;
      }
      end = to;
    },
    insert(bytes: Uint8Array) {
      flush();
      parts.push(bytes);
    },
    finish(): Uint8Array<ArrayBuffer> {
      flush();
      const output = new Uint8Array(
        parts.reduce((total, part) => total + part.length, 0)
      );
      let offset = 0;
      for (const part of parts) {
        output.set(part, offset);
        offset += part.length;
      }
      return output;
    },
  };
}

// ── JPEG ─────────────────────────────────────────────────────────────────

const JPEG_SOS = 0xda;
const JPEG_EOI = 0xd9;
const JPEG_APP0 = 0xe0;
const JPEG_APP1 = 0xe1;
const JPEG_APP2 = 0xe2;
const JPEG_APP14 = 0xee;
const JPEG_APP15 = 0xef;
const JPEG_COM = 0xfe;
/** "JFIF\0", the APP0 identifier of the JFIF header. */
const JFIF_IDENTIFIER = [0x4a, 0x46, 0x49, 0x46, 0x00];
/** "ICC_PROFILE\0", the APP2 identifier of an embedded color profile. */
const ICC_IDENTIFIER = [
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
];
/** "Exif\0\0", the APP1 identifier that precedes a TIFF structure. */
const EXIF_IDENTIFIER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
const EXIF_ORIENTATION_TAG = 0x0112;
const TIFF_SHORT = 3;

function isStandaloneJpegMarker(marker: number): boolean {
  // TEM and RST0-RST7 carry no length.
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

/**
 * Offset of the first marker after a scan's entropy-coded data, which escapes
 * every 0xFF data byte as 0xFF00 and may contain restart markers. A 0xFF
 * followed by a reserved byte (0x02-0xBF) is no marker either: some camera
 * files carry such stray bytes, and decoders read past them.
 */
function skipEntropyCodedData(bytes: Uint8Array, offset: number): number {
  let cursor = offset;
  while (cursor < bytes.length) {
    if (bytes[cursor] !== 0xff) {
      cursor += 1;
      continue;
    }
    const next = bytes[cursor + 1] ?? 0;
    if (next === 0xff) {
      cursor += 1;
    } else if (next < 0xc0 || isStandaloneJpegMarker(next)) {
      cursor += 2;
    } else {
      return cursor;
    }
  }
  return bytes.length;
}

/** The Exif IFD0 Orientation (1-8), or 0 when absent or unreadable. */
function readExifOrientation(tiff: Uint8Array): number {
  if (tiff.length < 8) return 0;
  const view = dataView(tiff);
  const byteOrder = view.getUint16(0);
  if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return 0;
  const littleEndian = byteOrder === 0x4949;
  if (view.getUint16(2, littleEndian) !== 42) return 0;
  const ifd = view.getUint32(4, littleEndian);
  if (ifd + 2 > tiff.length) return 0;
  const entries = view.getUint16(ifd, littleEndian);
  for (let index = 0; index < entries; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > tiff.length) return 0;
    if (view.getUint16(entry, littleEndian) !== EXIF_ORIENTATION_TAG) continue;
    if (view.getUint16(entry + 2, littleEndian) !== TIFF_SHORT) return 0;
    // A single SHORT sits in the first two bytes of the value field.
    const orientation = view.getUint16(entry + 8, littleEndian);
    return orientation >= 1 && orientation <= 8 ? orientation : 0;
  }
  return 0;
}

/** Orientation (2-8) from Exif that may start with the APP1 identifier. */
function readOrientation(exif: Uint8Array): number {
  return readExifOrientation(
    startsWith(exif, EXIF_IDENTIFIER)
      ? exif.subarray(EXIF_IDENTIFIER.length)
      : exif
  );
}

/** Big-endian Exif (TIFF) whose IFD0 holds only the Orientation tag. */
function orientationExif(orientation: number): Uint8Array {
  const tiff = new Uint8Array(26);
  const view = dataView(tiff);
  // Header: "MM", 42, IFD0 right after the header.
  tiff.set([0x4d, 0x4d]);
  view.setUint16(2, 42);
  view.setUint32(4, 8);
  // IFD0: one entry, then no next IFD.
  view.setUint16(8, 1);
  view.setUint16(10, EXIF_ORIENTATION_TAG);
  view.setUint16(12, TIFF_SHORT);
  view.setUint32(14, 1);
  view.setUint16(18, orientation);
  view.setUint32(22, 0);
  return tiff;
}

function orientationApp1(orientation: number): Uint8Array {
  const exif = orientationExif(orientation);
  const segment = new Uint8Array(4 + EXIF_IDENTIFIER.length + exif.length);
  segment.set([0xff, JPEG_APP1]);
  dataView(segment).setUint16(2, segment.length - 2);
  segment.set(EXIF_IDENTIFIER, 4);
  segment.set(exif, 4 + EXIF_IDENTIFIER.length);
  return segment;
}

/**
 * Whether a segment other than APP1 is kept. Of the application segments only
 * a JFIF header, an APP2 ICC profile and APP14 (Adobe color transform) affect
 * how the image decodes. The rest carry metadata, such as APP0 JFXX
 * thumbnails and Canon CIFF, APP2 FlashPix, APP11 content credentials, APP12
 * Ducky comments and APP13 IPTC, or point at the dropped images after EOI,
 * like the APP2 MPF index.
 */
function keepsJpegSegment(segment: Uint8Array, marker: number): boolean {
  if (marker === JPEG_COM) return false;
  if (marker < JPEG_APP0 || marker > JPEG_APP15) return true;
  if (marker === JPEG_APP0) {
    // A JFIF thumbnail, announced by nonzero sizes, may show what was cropped
    // out; the header is dropped with it, since decoders do not need it.
    return (
      startsWith(segment, JFIF_IDENTIFIER, 4) &&
      segment[16] === 0 &&
      segment[17] === 0
    );
  }
  if (marker === JPEG_APP2) return startsWith(segment, ICC_IDENTIFIER, 4);
  return marker === JPEG_APP14;
}

function stripJpeg(bytes: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
  if (!startsWith(bytes, [0xff, 0xd8])) return undefined;
  const view = dataView(bytes);
  const output = outputBuilder(bytes);
  output.keep(0, 2);
  let exifSeen = false;
  let offset = 2;
  while (offset < bytes.length) {
    // Decoders skip stray bytes between segments, so they are dropped too.
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    // A marker may be preceded by fill bytes.
    while (bytes[offset + 1] === 0xff) offset += 1;
    if (offset + 2 > bytes.length) return undefined;
    const marker = view.getUint8(offset + 1);
    if (marker === JPEG_EOI) {
      output.keep(offset, offset + 2);
      return output.finish();
    }
    if (isStandaloneJpegMarker(marker)) {
      output.keep(offset, offset + 2);
      offset += 2;
      continue;
    }
    if (offset + 4 > bytes.length) return undefined;
    const end = offset + 2 + view.getUint16(offset + 2);
    if (end < offset + 4 || end > bytes.length) return undefined;
    if (marker === JPEG_APP1) {
      const payload = bytes.subarray(offset + 4, end);
      if (!exifSeen && startsWith(payload, EXIF_IDENTIFIER)) {
        exifSeen = true;
        const orientation = readExifOrientation(
          payload.subarray(EXIF_IDENTIFIER.length)
        );
        if (orientation > 1) output.insert(orientationApp1(orientation));
      }
    } else if (keepsJpegSegment(bytes.subarray(offset, end), marker)) {
      output.keep(offset, end);
    }
    offset = end;
    if (marker === JPEG_SOS) {
      offset = skipEntropyCodedData(bytes, offset);
      output.keep(end, offset);
    }
  }
  return output.finish();
}

// ── PNG ──────────────────────────────────────────────────────────────────

/**
 * Ancillary chunks that affect how the image looks, including APNG frames.
 * Every other ancillary chunk, such as text, eXIf, tIME and caBX (content
 * credentials), is dropped; decoders ignore ancillary chunks they do not know.
 */
const PNG_KEPT_ANCILLARY_CHUNKS = new Set([
  'tRNS',
  'gAMA',
  'cHRM',
  'sRGB',
  'iCCP',
  'cICP',
  'mDCV',
  'cLLI',
  'sBIT',
  'bKGD',
  'hIST',
  'pHYs',
  'sPLT',
  'acTL',
  'fcTL',
  'fdAT',
]);

/** A chunk type starting with an uppercase letter is critical to decoding. */
function isCriticalPngChunk(type: string): boolean {
  const first = type.charCodeAt(0);
  return first >= 0x41 && first <= 0x5a;
}
/**
 * CRC-32 of the orientation-only eXIf chunk (type and data) for orientations
 * 2-8, precomputed because the package lint rules out the bitwise CRC loop.
 */
const PNG_ORIENTATION_EXIF_CRCS = [
  0x22286f7a, 0x845f64ce, 0x41f85a40, 0xe78f51f4, 0xd6674b69, 0x701040dd,
  0x86583034,
];

function orientationPngChunk(orientation: number): Uint8Array {
  const exif = orientationExif(orientation);
  const chunk = new Uint8Array(12 + exif.length);
  const view = dataView(chunk);
  view.setUint32(0, exif.length);
  chunk.set([0x65, 0x58, 0x49, 0x66], 4); // eXIf
  chunk.set(exif, 8);
  view.setUint32(
    8 + exif.length,
    PNG_ORIENTATION_EXIF_CRCS[orientation - 2] ?? 0
  );
  return chunk;
}

function stripPng(bytes: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
  if (bytes.length < 8) return undefined;
  const view = dataView(bytes);
  const output = outputBuilder(bytes);
  output.keep(0, 8);
  let exifSeen = false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    // Length, type, data, CRC.
    const end = offset + 12 + view.getUint32(offset);
    if (end > bytes.length) return undefined;
    const type = fourcc(view, offset + 4);
    if (type === 'eXIf' && !exifSeen) {
      exifSeen = true;
      const orientation = readOrientation(bytes.subarray(offset + 8, end - 4));
      if (orientation > 1) output.insert(orientationPngChunk(orientation));
    }
    if (isCriticalPngChunk(type) || PNG_KEPT_ANCILLARY_CHUNKS.has(type)) {
      output.keep(offset, end);
    }
    if (type === 'IEND') return output.finish();
    offset = end;
  }
  return undefined;
}

// ── WebP ─────────────────────────────────────────────────────────────────

/** Image, alpha, animation and ICC chunks; EXIF, XMP, C2PA and unknown chunks are dropped. */
const WEBP_KEPT_CHUNKS = new Set([
  'VP8 ',
  'VP8L',
  'ALPH',
  'ANIM',
  'ANMF',
  'ICCP',
]);
const VP8X_EXIF_FLAG = 0x08;
const VP8X_METADATA_FLAGS = [VP8X_EXIF_FLAG, 0x04]; // EXIF, XMP

function stripWebp(bytes: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
  if (bytes.length < 12) return undefined;
  const view = dataView(bytes);
  const riffEnd = 8 + view.getUint32(4, true);
  if (riffEnd > bytes.length) return undefined;
  const output = outputBuilder(bytes);
  output.keep(0, 12);
  let vp8x: Uint8Array | undefined;
  let orientation = 0;
  let offset = 12;
  while (offset + 8 <= riffEnd) {
    const size = view.getUint32(offset + 4, true);
    if (offset + 8 + size > riffEnd) return undefined;
    // Chunks are padded to an even size.
    const end = Math.min(offset + 8 + size + (size % 2), riffEnd);
    const type = fourcc(view, offset);
    if (type === 'VP8X' && size >= 1) {
      // A copy: a Buffer's slice() shares memory with the caller's bytes.
      vp8x = new Uint8Array(bytes.subarray(offset, end));
      let flags = vp8x[8] ?? 0;
      for (const flag of VP8X_METADATA_FLAGS) {
        if (hasBit(flags, flag)) flags -= flag;
      }
      vp8x[8] = flags;
      output.insert(vp8x);
    } else if (type === 'EXIF' && !orientation) {
      orientation = readOrientation(
        bytes.subarray(offset + 8, offset + 8 + size)
      );
      if (orientation > 1) {
        const exif = orientationExif(orientation);
        const chunk = new Uint8Array(8 + exif.length);
        chunk.set([0x45, 0x58, 0x49, 0x46]); // EXIF
        dataView(chunk).setUint32(4, exif.length, true);
        chunk.set(exif, 8);
        output.insert(chunk);
      }
    } else if (WEBP_KEPT_CHUNKS.has(type)) {
      output.keep(offset, end);
    }
    offset = end;
  }
  // The VP8X chunk comes first, so its EXIF flag is restored once the
  // orientation is known.
  if (vp8x && orientation > 1) vp8x[8] = (vp8x[8] ?? 0) + VP8X_EXIF_FLAG;
  const stripped = output.finish();
  dataView(stripped).setUint32(4, stripped.length - 8, true);
  return stripped;
}

// ── GIF ──────────────────────────────────────────────────────────────────

const GIF_EXTENSION = 0x21;
const GIF_IMAGE = 0x2c;
const GIF_TRAILER = 0x3b;
const GIF_COMMENT_LABEL = 0xfe;
const GIF_APPLICATION_LABEL = 0xff;
/**
 * Block size 11, then the identifier of an application extension that affects
 * playback or color: the NETSCAPE2.0 and ANIMEXTS1.0 loop counts and an ICC
 * profile. Others, such as XMP and ImageMagick's IPTC and 8BIM, are dropped.
 */
const GIF_KEPT_APPLICATIONS = ['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012'].map(
  (identifier) => [
    0x0b,
    ...Array.from(identifier, (char) => char.charCodeAt(0)),
  ]
);

function isKeptGifApplication(bytes: Uint8Array, offset: number): boolean {
  return GIF_KEPT_APPLICATIONS.some((identifier) =>
    startsWith(bytes, identifier, offset)
  );
}

/** Size of the color table a descriptor's packed field announces. */
function colorTableBytes(flags: number): number {
  return hasBit(flags, 0x80) ? 3 * 2 ** ((flags % 8) + 1) : 0;
}

/** Offset just past a sub-block chain, or -1 when it runs off the end. */
function skipSubBlocks(bytes: Uint8Array, offset: number): number {
  let cursor = offset;
  while (cursor < bytes.length) {
    const size = bytes[cursor] ?? 0;
    cursor += 1 + size;
    if (size === 0) return cursor;
  }
  return -1;
}

function stripGif(bytes: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
  if (bytes.length < 13) return undefined;
  const view = dataView(bytes);
  // Header and logical screen descriptor, then the global color table.
  let offset = 13 + colorTableBytes(view.getUint8(10));
  if (offset > bytes.length) return undefined;
  const output = outputBuilder(bytes);
  output.keep(0, offset);
  while (offset < bytes.length) {
    const introducer = view.getUint8(offset);
    if (introducer === GIF_TRAILER) {
      output.keep(offset, offset + 1);
      return output.finish();
    }
    let end: number;
    let metadata = false;
    if (introducer === GIF_EXTENSION && offset + 2 <= bytes.length) {
      const label = view.getUint8(offset + 1);
      end = skipSubBlocks(bytes, offset + 2);
      metadata =
        label === GIF_COMMENT_LABEL ||
        (label === GIF_APPLICATION_LABEL &&
          !isKeptGifApplication(bytes, offset + 2));
    } else if (introducer === GIF_IMAGE && offset + 10 <= bytes.length) {
      // Descriptor, local color table, LZW minimum code size, image data.
      const data = offset + 10 + colorTableBytes(view.getUint8(offset + 9));
      end = skipSubBlocks(bytes, data + 1);
    } else {
      return undefined;
    }
    if (end < 0 || end > bytes.length) return undefined;
    if (!metadata) output.keep(offset, end);
    offset = end;
  }
  return undefined;
}

/**
 * Removes the metadata an image can leak (camera, GPS location, timestamps,
 * editing software, comments) without re-encoding it. Returns `undefined`
 * for an image it cannot walk, such as a truncated file, so the caller can
 * refuse it instead of publishing metadata that was not removed. PDFs and
 * other types are returned unchanged.
 *
 * - JPEG: drops COM, anything after EOI, where an MPF index keeps secondary
 *   images such as gain maps, and every application segment except a JFIF
 *   header without a thumbnail, an APP2 ICC profile and APP14 (Adobe). That
 *   covers JFXX thumbnails and Canon CIFF (APP0), Exif and XMP (APP1),
 *   FlashPix and MPF (APP2), content credentials (APP11), Ducky and
 *   PictureInfo (APP12) and IPTC (APP13). When Exif rotated the image, a
 *   minimal APP1 carrying only the Orientation tag replaces it so viewers
 *   still rotate correctly. Every other segment is kept.
 * - PNG: keeps critical chunks and the ancillary chunks that affect how the
 *   image looks, dropping the rest (text, eXIf, tIME, caBX and unknown
 *   chunks) and anything after IEND, and keeps an orientation-only eXIf the
 *   same way.
 * - WebP: keeps only image, alpha, animation and ICC chunks, dropping EXIF,
 *   XMP, C2PA and unknown chunks, clearing the EXIF and XMP VP8X flags and
 *   fixing the RIFF size, and keeps an orientation-only EXIF the same way.
 * - GIF: drops comment extensions, application extensions other than the
 *   loop count and an ICC profile, and anything after the trailer.
 */
export function stripImageMetadata(
  bytes: Uint8Array<ArrayBuffer>,
  contentType: string
): Uint8Array<ArrayBuffer> | undefined {
  switch (contentType) {
    case 'image/jpeg':
      return stripJpeg(bytes);
    case 'image/png':
      return stripPng(bytes);
    case 'image/webp':
      return stripWebp(bytes);
    case 'image/gif':
      return stripGif(bytes);
    default:
      return bytes;
  }
}
