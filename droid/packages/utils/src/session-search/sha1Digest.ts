function rotl(x: number, n: number): number {
  /* eslint-disable no-bitwise -- SHA-1 requires bitwise rotation */
  return (x << n) | (x >>> (32 - n)) | 0;
  /* eslint-enable no-bitwise */
}

/**
 * Minimal pure-JS SHA-1 implementation for universal environments.
 * Produces byte-identical digests to `node:crypto.createHash('sha1')`,
 * so bloom filters stay compatible across Node and browser runtimes.
 */
/* eslint-disable no-bitwise -- SHA-1 implementation requires bitwise ops */
export function sha1Digest(input: string): Uint8Array {
  const bytes = new TextEncoder().encode(input);
  const msgLen = bytes.length;
  const bitLen = msgLen * 8;

  // Pad: msg + 0x80 + zeros + 8-byte big-endian length, multiple of 64
  const paddedLen = Math.ceil((msgLen + 1 + 8) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[msgLen] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000) >>> 0, false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h: [number, number, number, number, number] = [
    0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0,
  ];
  const words = new DataView(new ArrayBuffer(80 * 4));

  for (let chunk = 0; chunk < paddedLen; chunk += 64) {
    for (let i = 0; i < 16; i++) {
      words.setInt32(i * 4, view.getInt32(chunk + i * 4, false), true);
    }
    for (let i = 16; i < 80; i++) {
      words.setInt32(
        i * 4,
        rotl(
          words.getInt32((i - 3) * 4, true) ^
            words.getInt32((i - 8) * 4, true) ^
            words.getInt32((i - 14) * 4, true) ^
            words.getInt32((i - 16) * 4, true),
          1
        ) | 0,
        true
      );
    }

    let a = h[0] | 0;
    let b = h[1] | 0;
    let c = h[2] | 0;
    let d = h[3] | 0;
    let e = h[4] | 0;

    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d) | 0;
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d) | 0;
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }

      const temp = (rotl(a, 5) + f + e + k + words.getInt32(i * 4, true)) | 0;
      e = d;
      d = c;
      c = rotl(b, 30) | 0;
      b = a;
      a = temp;
    }

    h[0] = (h[0] + a) | 0;
    h[1] = (h[1] + b) | 0;
    h[2] = (h[2] + c) | 0;
    h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0;
  }

  const result = new Uint8Array(20);
  const rview = new DataView(result.buffer);
  rview.setUint32(0, h[0] >>> 0, false);
  rview.setUint32(4, h[1] >>> 0, false);
  rview.setUint32(8, h[2] >>> 0, false);
  rview.setUint32(12, h[3] >>> 0, false);
  rview.setUint32(16, h[4] >>> 0, false);
  return result;
}
/* eslint-enable no-bitwise */
