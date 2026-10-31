/**
 * Reader for the sourcemaps Bun 1.4 embeds in `--compile` executables.
 *
 * A module's map is a SerializedSourceMap:
 *
 *   u32 source_count, u32 mappings_len,
 *   StringPointer name[source_count],      (u32 offset, u32 length)
 *   StringPointer contents[source_count],  (zstd-compressed source text)
 *   mappings: an InternalSourceMap blob of mappings_len bytes,
 *   then the string data the pointers address.
 *
 * InternalSourceMap is Bun's private format (src/sourcemap/InternalSourceMap.rs
 * at bun-v1.4.4): a header, one 24-byte SyncEntry per window of up to 64
 * mappings, then per-window delta streams of zig-zag varints gated by 64-bit
 * masks. decodeMappings() is a direct port of that file's WindowReader.
 * Lines and columns are zero-based; columns count UTF-16 code units.
 */
import { zstdDecompressSync } from 'node:zlib';

export interface Mapping {
  generatedLine: number;
  generatedColumn: number;
  sourceIndex: number;
  originalLine: number;
  originalColumn: number;
}

export interface SourceMap {
  sources: string[];
  /** Source text, or undefined when Bun stored none. */
  contents: (string | undefined)[];
  mappings: Mapping[];
}

const SYNC_ENTRY_SIZE = 24;
const BLOB_HEADER_SIZE = 32;
const WINDOW_HEADER_SIZE = 32;
const SYNC_INTERVAL = 64;
const FLAG_HAS_GEN_LINE_EXCEPTIONS = 1 << 2;
const FLAG_HAS_SRC_IDX = 1 << 3;

export function readSourceMap(bytes: Uint8Array): SourceMap {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(0, true);
  const mappingsLength = view.getUint32(4, true);
  const decoder = new TextDecoder();
  const pointer = (index: number) => {
    const offset = view.getUint32(8 + 8 * index, true);
    const length = view.getUint32(12 + 8 * index, true);
    return bytes.subarray(offset, offset + length);
  };
  const sources: string[] = [];
  const contents: (string | undefined)[] = [];
  for (let i = 0; i < count; i++) {
    sources.push(decoder.decode(pointer(i)).replaceAll('\\', '/'));
    const compressed = pointer(count + i);
    contents.push(compressed.length === 0 ? undefined : decoder.decode(zstdDecompressSync(compressed)));
  }
  const blobStart = 8 + 16 * count;
  const mappings = decodeMappings(bytes.subarray(blobStart, blobStart + mappingsLength));
  return { sources, contents, mappings };
}

function zigzag(value: number): number {
  return (value >>> 1) ^ -(value & 1);
}

class Cursor {
  constructor(
    private readonly bytes: Uint8Array,
    public pos: number,
  ) {}

  varint(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const byte = this.bytes[this.pos++];
      if (byte === undefined) throw new Error('sourcemap varint runs past the end');
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0 || shift > 28) break;
      shift += 7;
    }
    return zigzag(result >>> 0);
  }
}

const bit = (mask: bigint, index: number) => ((mask >> BigInt(index)) & 1n) === 1n;

export function decodeMappings(blob: Uint8Array): Mapping[] {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const totalLength = Number(view.getBigUint64(0, true));
  const syncCount = view.getUint32(24, true);
  const streamOffset = view.getUint32(28, true);
  const stream = blob.subarray(streamOffset, totalLength);
  const streamView = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const out: Mapping[] = [];

  for (let s = 0; s < syncCount; s++) {
    const entry = BLOB_HEADER_SIZE + s * SYNC_ENTRY_SIZE;
    const state: Mapping = {
      generatedLine: view.getInt32(entry, true),
      generatedColumn: view.getInt32(entry + 4, true),
      originalLine: view.getInt32(entry + 12, true),
      originalColumn: view.getInt32(entry + 16, true),
      sourceIndex: view.getInt32(entry + 20, true),
    };
    const start = view.getUint32(entry + 8, true);
    out.push({ ...state });

    const windowCount = Math.min(stream[start], SYNC_INTERVAL);
    const flags = stream[start + 1];
    const genColLength = streamView.getUint16(start + 2, true);
    const origLineLength = streamView.getUint16(start + 4, true);
    const genLineMask = streamView.getBigUint64(start + 8, true);
    const origLineEqMask = streamView.getBigUint64(start + 16, true);
    const origColEqMask = streamView.getBigUint64(start + 24, true);
    const origColLength = streamView.getUint16(start + 6, true);

    const genCol = new Cursor(stream, start + WINDOW_HEADER_SIZE);
    const origLine = new Cursor(stream, genCol.pos + genColLength);
    const origCol = new Cursor(stream, origLine.pos + origLineLength);

    // Rare sections: (delta index, d_gen_line) pairs, then a src-idx lane.
    let genLineExc: Cursor | undefined;
    let genLineExcNext = 0xff;
    let srcIdx: Cursor | undefined;
    let srcIdxEqMask = 0n;
    if (flags !== 0) {
      let pos = origCol.pos + origColLength;
      if (flags & FLAG_HAS_GEN_LINE_EXCEPTIONS) {
        genLineExc = new Cursor(stream, pos);
        genLineExcNext = stream[pos];
        while (stream[pos] !== 0xff) {
          pos += 1;
          const skip = new Cursor(stream, pos);
          skip.varint();
          pos = skip.pos;
        }
        pos += 1;
      }
      if (flags & FLAG_HAS_SRC_IDX) {
        srcIdxEqMask = streamView.getBigUint64(pos, true);
        srcIdx = new Cursor(stream, pos + 8);
      }
    }

    for (let d = 0; d + 1 < windowCount; d++) {
      let dGenLine = bit(genLineMask, d) ? 1 : 0;
      const dGenCol = genCol.varint();
      let dOrigLine = bit(origLineEqMask, d) ? dGenLine : origLine.varint();
      const dOrigCol = bit(origColEqMask, d) ? dGenCol : origCol.varint();
      if (flags !== 0) {
        if (genLineExc && genLineExcNext === d) {
          genLineExc.pos += 1;
          dGenLine = genLineExc.varint();
          if (bit(origLineEqMask, d)) dOrigLine = dGenLine;
          genLineExcNext = stream[genLineExc.pos];
        }
        if (srcIdx && !bit(srcIdxEqMask, d)) state.sourceIndex += srcIdx.varint();
      }
      if (dGenLine !== 0) {
        state.generatedLine += dGenLine;
        state.generatedColumn = dGenCol;
      } else {
        state.generatedColumn += dGenCol;
      }
      state.originalLine += dOrigLine;
      state.originalColumn += dOrigCol;
      out.push({ ...state });
    }
  }
  return out;
}
