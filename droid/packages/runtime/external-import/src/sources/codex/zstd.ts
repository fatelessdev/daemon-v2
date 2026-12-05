import * as zlib from 'node:zlib';

import { ExternalImportReasonCode } from '@factory/droid-sdk-core/protocol/daemon';

import {
  CODEX_ZSTD_BLOCKS_PER_WRITE,
  CODEX_ZSTD_CHUNK_BYTES,
} from './constants';
import { ZstdContainerVerdict, ZstdWalkStage } from './enums';
import { CodexReadFailure } from './errors';

import type {
  ZstdDecompressFactory,
  ZstdFrameDecoder,
  ZstdFramePiece,
  ZstdFrameSplitter,
} from './types';

const FRAME_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC_FIRST = 0x184d2a50;
const SKIPPABLE_MAGIC_LAST = 0x184d2a5f;
const MAX_BLOCK_BYTES = 128 * 1024;
const RESERVED_BLOCK_TYPE = 3;
const RLE_BLOCK_TYPE = 1;
const DICTIONARY_ID_BYTES = [0, 1, 2, 4];
const CONTENT_SIZE_BYTES = [0, 2, 4, 8];
const CHECKSUM_BYTES = 4;

/** Stages that collect a field of fixed size before acting on it. */
const FIELD_BYTES: Partial<Record<ZstdWalkStage, number>> = {
  [ZstdWalkStage.Magic]: 4,
  [ZstdWalkStage.SkippableLength]: 4,
  [ZstdWalkStage.FrameDescriptor]: 1,
  [ZstdWalkStage.BlockHeader]: 3,
};

function bit(byte: number, index: number): number {
  return Math.floor(byte / 2 ** index) % 2;
}

function damaged(
  verdict: ZstdContainerVerdict,
  cause?: unknown
): CodexReadFailure {
  return new CodexReadFailure(ExternalImportReasonCode.SourceFileDamaged, {
    verdict,
    cause,
  });
}

/**
 * Reads the frame and block headers of a zstd container (RFC 8878) as it
 * streams past, without decoding anything, so that every frame can get a
 * decoder of its own and the end of the container can be judged. The
 * built-in decoder neither reports input that ends inside a frame nor bytes
 * after the last frame, and stops after the first frame on some runtimes.
 */
export function createZstdFrameSplitter(): ZstdFrameSplitter {
  let stage = ZstdWalkStage.Magic;
  let field: number[] = [];
  let remaining = 0;
  let frames = 0;
  let checksum = false;
  let lastBlock = false;
  let pieces: ZstdFramePiece[] = [];
  let frameBytes: Buffer[] = [];
  let blocksInPiece = 0;

  const endFrame = (): void => {
    pieces.push({ bytes: Buffer.concat(frameBytes), frameEnd: true });
    frameBytes = [];
    blocksInPiece = 0;
    frames += 1;
    stage = ZstdWalkStage.Magic;
  };

  const flush = (): void => {
    blocksInPiece = 0;
    if (frameBytes.length === 0) return;
    pieces.push({ bytes: Buffer.concat(frameBytes), frameEnd: false });
    frameBytes = [];
  };

  const afterBlock = (): void => {
    if (!lastBlock) {
      // A block decodes to at most MAX_BLOCK_BYTES, so pieces of a few blocks
      // bound what a write yields, however well the input compresses.
      blocksInPiece += 1;
      if (blocksInPiece >= CODEX_ZSTD_BLOCKS_PER_WRITE) flush();
      stage = ZstdWalkStage.BlockHeader;
    } else if (checksum) {
      remaining = CHECKSUM_BYTES;
      stage = ZstdWalkStage.Checksum;
    } else {
      endFrame();
    }
  };

  const onField = (value: Buffer): void => {
    switch (stage) {
      case ZstdWalkStage.Magic: {
        const magic = value.readUInt32LE(0);
        if (magic === FRAME_MAGIC) {
          frameBytes.push(value);
          stage = ZstdWalkStage.FrameDescriptor;
        } else if (
          magic >= SKIPPABLE_MAGIC_FIRST &&
          magic <= SKIPPABLE_MAGIC_LAST
        ) {
          stage = ZstdWalkStage.SkippableLength;
        } else {
          throw damaged(
            frames === 0
              ? ZstdContainerVerdict.NotZstd
              : ZstdContainerVerdict.TrailingData
          );
        }
        return;
      }
      case ZstdWalkStage.SkippableLength:
        remaining = value.readUInt32LE(0);
        stage =
          remaining === 0 ? ZstdWalkStage.Magic : ZstdWalkStage.SkippableBody;
        return;
      case ZstdWalkStage.FrameDescriptor: {
        const descriptor = value[0] ?? 0;
        frameBytes.push(value);
        const contentSizeFlag = Math.floor(descriptor / 64);
        const singleSegment = bit(descriptor, 5);
        checksum = bit(descriptor, 2) === 1;
        const rest =
          (singleSegment === 1 ? 0 : 1) +
          (DICTIONARY_ID_BYTES[descriptor % 4] ?? 0) +
          (contentSizeFlag === 0
            ? singleSegment
            : (CONTENT_SIZE_BYTES[contentSizeFlag] ?? 0));
        remaining = rest;
        stage =
          rest > 0 ? ZstdWalkStage.FrameHeaderRest : ZstdWalkStage.BlockHeader;
        return;
      }
      case ZstdWalkStage.BlockHeader: {
        frameBytes.push(value);
        const header =
          (value[0] ?? 0) + (value[1] ?? 0) * 256 + (value[2] ?? 0) * 65536;
        lastBlock = header % 2 === 1;
        const type = Math.floor(header / 2) % 4;
        const size = Math.floor(header / 8);
        if (type === RESERVED_BLOCK_TYPE || size > MAX_BLOCK_BYTES) {
          throw damaged(ZstdContainerVerdict.Corrupt);
        }
        remaining = type === RLE_BLOCK_TYPE ? 1 : size;
        if (remaining === 0) afterBlock();
        else stage = ZstdWalkStage.BlockBody;
        break;
      }
      default:
        break;
    }
  };

  const onPassThroughDone = (): void => {
    if (stage === ZstdWalkStage.FrameHeaderRest) {
      stage = ZstdWalkStage.BlockHeader;
    } else if (stage === ZstdWalkStage.BlockBody) {
      afterBlock();
    } else if (stage === ZstdWalkStage.Checksum) {
      endFrame();
    } else {
      stage = ZstdWalkStage.Magic;
    }
  };

  return {
    push(chunk) {
      pieces = [];
      let at = 0;
      while (at < chunk.length) {
        const need = FIELD_BYTES[stage];
        if (need !== undefined) {
          const take = Math.min(need - field.length, chunk.length - at);
          for (let index = 0; index < take; index++) {
            field.push(chunk[at + index] ?? 0);
          }
          at += take;
          if (field.length < need) continue;
          const value = Buffer.from(field);
          field = [];
          onField(value);
        } else {
          const take = Math.min(remaining, chunk.length - at);
          if (stage !== ZstdWalkStage.SkippableBody) {
            frameBytes.push(chunk.subarray(at, at + take));
          }
          at += take;
          remaining -= take;
          if (remaining === 0) onPassThroughDone();
        }
      }
      flush();
      return pieces;
    },

    finish() {
      if (stage !== ZstdWalkStage.Magic) return ZstdContainerVerdict.Truncated;
      if (field.length > 0) {
        return frames > 0
          ? ZstdContainerVerdict.TrailingData
          : ZstdContainerVerdict.NotZstd;
      }
      return frames > 0
        ? ZstdContainerVerdict.Complete
        : ZstdContainerVerdict.Empty;
    },
  };
}

function isZstdDecompressFactory(
  value: unknown
): value is ZstdDecompressFactory {
  return typeof value === 'function';
}

/** Looked up at run time: the Node types the CLI builds against predate it. */
function zstdDecompressFactory(): ZstdDecompressFactory | undefined {
  const member: unknown = Reflect.get(zlib, 'createZstdDecompress');
  return isZstdDecompressFactory(member) ? member : undefined;
}

/**
 * `budget.leftBytes` is shared by every frame of a container. It is spent as
 * output arrives and the decoder is stopped once it is gone, instead of after
 * the write. A write holds at most `CODEX_ZSTD_BLOCKS_PER_WRITE` blocks (see the
 * splitter), so the output held at once stays near a megabyte however far the
 * frame expands.
 */
function openFrameDecoder(budget: { leftBytes: number }): ZstdFrameDecoder {
  const createZstdDecompress = zstdDecompressFactory();
  if (!createZstdDecompress) {
    throw new CodexReadFailure(ExternalImportReasonCode.UnsupportedOnPlatform);
  }
  const stream = createZstdDecompress({ chunkSize: CODEX_ZSTD_CHUNK_BYTES });
  const output: Buffer[] = [];
  const waiters = new Set<() => void>();
  let failure: unknown;
  let ended = false;
  const wake = (): void => {
    for (const waiter of [...waiters]) waiter();
  };
  stream.on('data', (data: Buffer) => {
    if (failure !== undefined) return;
    budget.leftBytes -= data.length;
    if (budget.leftBytes < 0) {
      failure = new CodexReadFailure(ExternalImportReasonCode.TooLarge);
      stream.destroy();
      wake();
      return;
    }
    output.push(data);
  });
  stream.on('error', (error: Error) => {
    failure ??= error;
    wake();
  });
  stream.on('end', () => {
    ended = true;
    wake();
  });
  // A refused frame may never call back a pending write: the error event settles it.
  const settle = (done: () => boolean): Promise<Buffer[]> =>
    new Promise((resolve, reject) => {
      const check = (): void => {
        if (failure !== undefined) {
          waiters.delete(check);
          reject(
            failure instanceof CodexReadFailure
              ? failure
              : damaged(ZstdContainerVerdict.DecoderRefused, failure)
          );
        } else if (done()) {
          waiters.delete(check);
          resolve(output.splice(0));
        }
      };
      waiters.add(check);
      check();
    });
  return {
    write: (bytes) => {
      let written = false;
      stream.write(bytes, (error: Error | null | undefined) => {
        if (error) failure ??= error;
        written = true;
        wake();
      });
      return settle(() => written);
    },
    end: () => {
      stream.end();
      return settle(() => ended);
    },
    destroy: () => {
      stream.destroy();
    },
  };
}
/**
 * The decoded bytes of a zstd container, frame by frame, each frame through
 * its own decoder. Throws `source_file_damaged` when the container does not
 * end cleanly after a whole frame, or when a decoder refuses a frame, and
 * `too_large` once more than `maxBytes` have been decoded.
 */
export async function* decodeZstdStream(
  chunks: AsyncIterable<Buffer>,
  options: { maxBytes?: number } = {}
): AsyncGenerator<Buffer> {
  const splitter = createZstdFrameSplitter();
  const budget = { leftBytes: options.maxBytes ?? Number.POSITIVE_INFINITY };
  let frame: ZstdFrameDecoder | undefined;
  try {
    for await (const chunk of chunks) {
      for (const piece of splitter.push(chunk)) {
        frame ??= openFrameDecoder(budget);
        yield* await frame.write(piece.bytes);
        if (piece.frameEnd) {
          const rest = await frame.end();
          frame = undefined;
          yield* rest;
        }
      }
    }
  } finally {
    frame?.destroy();
  }
  const verdict = splitter.finish();
  if (verdict !== ZstdContainerVerdict.Complete) throw damaged(verdict);
}
