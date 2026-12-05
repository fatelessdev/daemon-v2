/**
 * Reader for the module graph Bun 1.4 embeds in `--compile`
 * executables, Windows (PE) and Linux (ELF) alike
 * (src/standalone_graph/StandaloneModuleGraph.rs at bun-v1.4.4).
 *
 * The graph lives in the section `.bun`: a u64 length, then the payload,
 * which ends with an Offsets record and the trailer "\n---- Bun! ----\n".
 * Offsets points at an array of CompiledModuleGraphFile records: six
 * StringPointers (u32 offset, u32 length, relative to the payload) followed
 * by four u8 enums. Only the fields this repo reads are decoded.
 */

/** How a module's contents are stored (StandaloneModuleGraph.rs `Encoding`). */
export enum Encoding {
  Binary = 0,
  Latin1 = 1,
  /** Little-endian UTF-16 code units. */
  Utf16 = 2,
}

export interface GraphModule {
  /** Path inside the executable, e.g. "B:/~BUN/root/SKILL-09h1a4ja.md". */
  name: string;
  contents: Uint8Array;
  /** Bun's SerializedSourceMap for the module; empty when it has none. */
  sourcemap: Uint8Array;
  encoding: Encoding;
  loader: number;
}

const TRAILER = new TextEncoder().encode('\n---- Bun! ----\n');
const OFFSETS_SIZE = 32;
const MODULE_RECORD_SIZE = 6 * 8 + 4;

/** File offset of the ELF64 section `.bun` (Linux `--compile` executables). */
function elfBunSection(view: DataView, bytes: Uint8Array): number {
  const sectionsAt = Number(view.getBigUint64(0x28, true));
  const entrySize = view.getUint16(0x3a, true);
  const count = view.getUint16(0x3c, true);
  const names = Number(view.getBigUint64(sectionsAt + view.getUint16(0x3e, true) * entrySize + 0x18, true));
  for (let i = 0; i < count; i++) {
    const header = sectionsAt + i * entrySize;
    const at = names + view.getUint32(header, true);
    const name = new TextDecoder().decode(bytes.subarray(at, bytes.indexOf(0, at)));
    if (name === '.bun') return Number(view.getBigUint64(header + 0x18, true));
  }
  throw new Error('no .bun section: not a Bun --compile executable');
}

function bunSection(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) === 0x7f454c46) return elfBunSection(view, bytes);
  if (view.getUint16(0, true) !== 0x5a4d) throw new Error('not a PE or ELF executable');
  const pe = view.getUint32(0x3c, true);
  const sectionCount = view.getUint16(pe + 6, true);
  const optionalHeaderSize = view.getUint16(pe + 20, true);
  for (let i = 0; i < sectionCount; i++) {
    const header = pe + 24 + optionalHeaderSize + 40 * i;
    const name = new TextDecoder().decode(bytes.subarray(header, header + 8)).replace(/\0+$/, '');
    if (name === '.bun') return view.getUint32(header + 20, true);
  }
  throw new Error('no .bun section: not a Bun --compile executable');
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  return Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).indexOf(needle, from);
}

export function readModuleGraph(bytes: Uint8Array): GraphModule[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const base = bunSection(bytes) + 8;
  const trailer = indexOf(bytes, TRAILER, base);
  if (trailer < 0) throw new Error('module graph trailer not found');
  const offsets = trailer - OFFSETS_SIZE;
  const modulesOffset = view.getUint32(offsets + 8, true);
  const modulesLength = view.getUint32(offsets + 12, true);

  const slice = (at: number) => {
    const offset = view.getUint32(at, true);
    const length = view.getUint32(at + 4, true);
    return bytes.subarray(base + offset, base + offset + length);
  };
  const modules: GraphModule[] = [];
  for (let at = base + modulesOffset; at < base + modulesOffset + modulesLength; at += MODULE_RECORD_SIZE) {
    modules.push({
      name: new TextDecoder().decode(slice(at)),
      contents: slice(at + 8),
      sourcemap: slice(at + 16),
      encoding: bytes[at + 48] as Encoding,
      loader: bytes[at + 49],
    });
  }
  return modules;
}

/** The virtual root modules are named under: "B:/~BUN/root/" on Windows, "/$bunfs/root/" elsewhere. */
export function graphRoot(graph: GraphModule[]): string {
  const root = ['B:/~BUN/root/', '/$bunfs/root/'].find((prefix) => graph.some((m) => m.name.startsWith(prefix)));
  if (!root) throw new Error('module graph names no known Bun root');
  return root;
}

/**
 * The original sources a module's SerializedSourceMap carries, by the path
 * the map names ("../../src/cli.ts"). Layout: u32 count, u32 mappings length,
 * count name StringPointers, count zstd-compressed content StringPointers,
 * offsets relative to the map's start; an empty content has no source.
 */
export function* sourcemapSources(map: Uint8Array): Generator<{ path: string; text: string }> {
  if (map.length < 8) return;
  const view = new DataView(map.buffer, map.byteOffset, map.byteLength);
  const count = view.getUint32(0, true);
  const pointer = (at: number) => map.subarray(view.getUint32(at, true), view.getUint32(at, true) + view.getUint32(at + 4, true));
  for (let i = 0; i < count; i++) {
    const compressed = pointer(8 + 8 * count + 8 * i);
    if (compressed.length === 0) continue;
    const path = new TextDecoder().decode(pointer(8 + 8 * i)).replace(/\\/g, '/');
    yield { path, text: new TextDecoder().decode(Bun.zstdDecompressSync(compressed)) };
  }
}

/** A module's contents as text, decoded the way Bun stored them. */
export function moduleText(module: GraphModule): string {
  const buffer = Buffer.from(module.contents);
  return buffer.toString(module.encoding === Encoding.Utf16 ? 'utf16le' : 'latin1');
}
