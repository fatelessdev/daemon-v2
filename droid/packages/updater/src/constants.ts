/**
 * The most a raw binary may be, as a multiple of the installed binary.
 * Manifest artifacts are held to their declared sizes; a raw binary declares
 * none (its release predates manifests, or its manifest could not be read).
 * Past the largest growth on record (3.9x, macOS 0.22 to 0.244), short of
 * filling the disk.
 */
export const RAW_BINARY_SIZE_LIMIT_FACTOR = 4;

/**
 * Memory a decode takes beyond its window and reference: the worker's
 * runtime, stream buffers, output chunks and decoder context. Decoding a
 * 100 MB artifact on Node 24 peaked up to 34 MiB past them; the rest is room
 * for Bun's worker runtime.
 */
export const DECODE_OVERHEAD_BYTES = 64 * 1024 * 1024;
