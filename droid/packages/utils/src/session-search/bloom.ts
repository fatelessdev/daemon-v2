import { BLOOM_BITS } from './constants';
import { sha1Hash32 } from './hash32';

import type { Bloom, TrigramHash32 } from './types';

const BLOOM_WORDS = BLOOM_BITS / 32;

export function createBloom(): Bloom {
  return new Uint32Array(BLOOM_WORDS);
}

export function bloomFromBase64(base64: string): Bloom {
  const buf = Buffer.from(base64, 'base64');
  const arr = new Uint32Array(
    buf.buffer,
    buf.byteOffset,
    Math.floor(buf.byteLength / 4)
  );
  const out = createBloom();
  out.set(arr.subarray(0, out.length));
  return out;
}

export function bloomToBase64(bloom: Bloom): string {
  return Buffer.from(bloom.buffer, bloom.byteOffset, bloom.byteLength).toString(
    'base64'
  );
}

function setBit(bloom: Bloom, bit: number): void {
  // eslint-disable-next-line no-bitwise
  const idx = (bit / 32) | 0;
  // eslint-disable-next-line no-bitwise
  const off = bit & 31;
  const word = bloom[idx];
  if (word === undefined) return;
  // eslint-disable-next-line no-bitwise
  bloom[idx] = word | (1 << off);
}

function hasBit(bloom: Bloom, bit: number): boolean {
  // eslint-disable-next-line no-bitwise
  const idx = (bit / 32) | 0;
  // eslint-disable-next-line no-bitwise
  const off = bit & 31;
  const word = bloom[idx];
  // eslint-disable-next-line no-bitwise
  return word !== undefined && (word & (1 << off)) !== 0;
}

function bloomAddToken(bloom: Bloom, token: string, hash: TrigramHash32): void {
  const h1 = hash(token);
  // eslint-disable-next-line no-bitwise
  const h2 = (h1 ^ 0x9e3779b9) >>> 0;
  setBit(bloom, h1 % BLOOM_BITS);
  setBit(bloom, h2 % BLOOM_BITS);
}

function bloomHasToken(
  bloom: Bloom,
  token: string,
  hash: TrigramHash32
): boolean {
  const h1 = hash(token);
  // eslint-disable-next-line no-bitwise
  const h2 = (h1 ^ 0x9e3779b9) >>> 0;
  return hasBit(bloom, h1 % BLOOM_BITS) && hasBit(bloom, h2 % BLOOM_BITS);
}

export function extractTrigrams(text: string): string[] {
  const t = text.toLowerCase();
  if (t.length < 3) return [];
  const out: string[] = [];
  for (let i = 0; i <= t.length - 3; i++) {
    out.push(t.slice(i, i + 3));
  }
  return out;
}

export function bloomAddText(
  bloom: Bloom,
  text: string,
  hash: TrigramHash32 = sha1Hash32
): void {
  const t = text.toLowerCase();
  if (t.length < 3) return;
  for (let i = 0; i <= t.length - 3; i++) {
    bloomAddToken(bloom, t.slice(i, i + 3), hash);
  }
}

export function bloomScoreForQuery(
  bloom: Bloom,
  query: string,
  hash: TrigramHash32 = sha1Hash32
): number {
  const q = query.toLowerCase();
  if (q.length < 3) return 0;
  let hits = 0;
  let total = 0;
  for (let i = 0; i <= q.length - 3; i++) {
    total++;
    if (bloomHasToken(bloom, q.slice(i, i + 3), hash)) hits++;
  }
  return total === 0 ? 0 : hits / total;
}
