import { deflateSync, Zip, ZipPassThrough } from 'fflate';

import { MetaError } from '@factory/common/errors';

import type { ZipEngine } from './types';
import type { ZipInputFile } from 'fflate';

/** A file's CRC-32, which fflate computes but does not export. */
function crc32(path: string, bytes: Uint8Array): number {
  const sum = new ZipPassThrough(path);
  sum.ondata = () => {};
  sum.push(bytes, true);
  return sum.crc;
}

export function createZipEngine(): ZipEngine {
  let chunks: Uint8Array<ArrayBuffer>[] = [];
  let failure: unknown;
  let zip: Blob | undefined;
  const archive = new Zip((error, chunk, final) => {
    if (failure !== undefined) return;
    if (error) {
      failure = error;
      chunks = [];
      return;
    }
    // Kept without a copy: deflate output is always a fresh array, and a
    // stored file's chunk is the caller's bytes, which the engine owns. fflate
    // allocates plain ArrayBuffers, and callers hand over no shared memory.
    chunks.push(chunk as Uint8Array<ArrayBuffer>);
    if (final) {
      zip = new Blob(chunks, { type: 'application/zip' });
      chunks = [];
    }
  });
  const throwFailure = () => {
    if (failure !== undefined) throw failure;
  };
  return {
    add: ({ bytes, compress, path }) => {
      throwFailure();
      if (!compress) {
        const entry = new ZipPassThrough(path);
        archive.add(entry);
        entry.push(bytes, true);
        throwFailure();
        return;
      }
      // Not a ZipDeflate: the Zip keeps every entry until it ends, and a
      // ZipDeflate holds its deflate state, about 2 MiB for a file over
      // 64 KiB. Deflating the whole file first leaves the Zip only the
      // output to hold.
      const entry: ZipInputFile = {
        compression: 8,
        crc: crc32(path, bytes),
        filename: path,
        size: bytes.length,
      };
      archive.add(entry);
      entry.ondata?.(null, deflateSync(bytes), true);
      throwFailure();
    },
    finish: () => {
      throwFailure();
      archive.end();
      throwFailure();
      if (zip === undefined) {
        throw new MetaError('The zip ended without its final part');
      }
      return zip;
    },
    terminate: () => archive.terminate(),
  };
}
