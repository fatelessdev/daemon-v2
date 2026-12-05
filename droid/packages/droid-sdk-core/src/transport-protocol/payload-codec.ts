// The browser build is pure JS for the sync APIs used here; the Node build
// imports `module`, which breaks browser bundles of the SDK's prebuilt dist.
import { deflateSync, Inflate } from 'fflate/browser';

import { COMPRESSED_PAYLOAD_TAG } from '../protocol/daemon/constants';

const COMPRESSION_THRESHOLD_BYTES = 1024;
const MAX_INFLATED_BYTES = 64 * 1024 * 1024;
const INFLATE_CHUNK_BYTES = 1024;

/** Encodes daemon output after negotiation; small payloads remain JSON bytes. */
export function encodeDaemonPayload(payload: Uint8Array): Uint8Array {
  if (payload.byteLength < COMPRESSION_THRESHOLD_BYTES) return payload;
  const compressed = deflateSync(payload, { level: 1 });
  const tagged = new Uint8Array(compressed.byteLength + 1);
  tagged[0] = COMPRESSED_PAYLOAD_TAG;
  tagged.set(compressed, 1);
  return tagged;
}

/**
 * Decodes self-describing daemon payloads only on connections that offered the
 * codec. Chunked synchronous inflation bounds allocation even for hostile input.
 */
export function decodeDaemonPayload(
  payload: Uint8Array,
  offered: boolean
): Uint8Array {
  if (payload[0] !== COMPRESSED_PAYLOAD_TAG) return payload;
  if (!offered) throw new Error('Daemon sent compression without an offer');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const inflater = new Inflate((chunk) => {
    size += chunk.byteLength;
    if (size > MAX_INFLATED_BYTES) {
      throw new Error('Daemon payload exceeds the 64 MiB inflate limit');
    }
    chunks.push(chunk);
  });
  if (payload.byteLength === 1) {
    throw new Error('Daemon sent an empty compressed payload');
  }
  for (
    let offset = 1;
    offset < payload.byteLength;
    offset += INFLATE_CHUNK_BYTES
  ) {
    const end = Math.min(offset + INFLATE_CHUNK_BYTES, payload.byteLength);
    inflater.push(payload.subarray(offset, end), end === payload.byteLength);
  }
  const decoded = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    decoded.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decoded;
}
