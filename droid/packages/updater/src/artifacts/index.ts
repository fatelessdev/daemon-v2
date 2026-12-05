import { createHash } from 'crypto';
import * as nodeFs from 'fs';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import { Worker } from 'worker_threads';

import { UPDATE_FULL_WINDOW_LOG } from '@factory/common/updater';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  FileLockTimeoutError,
  acquireFileLock,
  readFileLockOwner,
  releaseFileLock,
  releaseFileLockSync,
  tryReclaimFileLock,
} from '@factory/runtime/file-lock';
import { getErrorCode, toError } from '@factory/utils/errors';
import { retry } from '@factory/utils/function';

import { DECODE_OVERHEAD_BYTES } from '../constants';
import {
  DownloadInterruptedError,
  UpdateLockLostError,
  UpdateVerificationError,
} from '../errors';
import { memoryHeadroomBytes } from '../utils/memoryHeadroom';

import type {
  ArtifactFetch,
  DownloadProgress,
  DownloadResult,
  UpdateLock,
} from '../types';
import type { Hash } from 'crypto';

/**
 * The unpatched `fs`. Electron's patched one reads an `.asar` file as an
 * archive and cannot write or delete one, and desktop release trees carry
 * `resources/app.asar`. `original-fs` exists only inside Electron, so it is
 * looked up at run time rather than imported.
 */
export function rawFs(): typeof nodeFs {
  if (!process.versions.electron) return nodeFs;
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- getBuiltinModule types Electron's original-fs as object; it is node's fs without the asar patch
  return process.getBuiltinModule('original-fs') as typeof nodeFs;
}

const { createReadStream, promises: fs } = rawFs();

/** `zlib.constants.ZSTD_d_windowLogMax`, which @types/node 20 omits. */
const ZSTD_D_WINDOW_LOG_MAX_PARAM = 100;

/** `ZSTD_WINDOWLOG_ABSOLUTEMIN`: no frame declares a smaller window. */
const MIN_WINDOW_LOG = 10;

/** `ZSTD_WINDOWLOG_MAX` on 64-bit builds. */
const DELTA_WINDOW_LOG_MAX = 31;

/**
 * zlib's 16 KiB default costs a thread-pool round trip and a file write per
 * 16 KiB of output; 1 MiB chunks cut a 294 MB delta decode from 1.8 s to 1.0 s.
 */
const DECODE_CHUNK_BYTES = 1024 * 1024;

/** How often a decode that caught up with its download looks for more bytes. */
const FOLLOW_POLL_MS = 25;

/**
 * The lock lives in its own directory because the lock primitive keeps
 * candidate and reclaim-guard entries beside the lock, which the update-cache
 * sweep must never delete from under a concurrent acquirer.
 */
const LOCK_DIR_NAME = 'lock';

const LOCK_FILE_NAME = 'update.lock';

/**
 * A held lock is touched every LOCK_REFRESH_MS, so one untouched for
 * LOCK_STALE_MS belongs to an updater that died, even when its pid now names
 * a live process (pid reuse after a restart).
 */
const LOCK_STALE_MS = 30 * 60_000;

const LOCK_REFRESH_MS = 5 * 60_000;

const PROGRESS_INTERVAL_MS = 1000;

async function hashInto(filePath: string, hash: Hash): Promise<number> {
  let size = 0;
  await pipeline(
    createReadStream(filePath),
    async (chunks: AsyncIterable<Buffer>) => {
      for await (const chunk of chunks) {
        hash.update(chunk);
        size += chunk.byteLength;
      }
    }
  );
  return size;
}

export async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await hashInto(filePath, hash);
  return hash.digest('hex');
}

async function hashExistingPart(partPath: string, hash: Hash): Promise<number> {
  try {
    return await hashInto(partPath, hash);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return 0;
    throw error;
  }
}

/**
 * Rejections of the transport awaits (`fetch()`, a body read), the only
 * failures a download retries. A failure is told apart by where it was
 * thrown, never by its class or message, which a file write or a progress
 * callback can share (a TypeError, say).
 */
export class TransportFailures {
  private readonly errors = new WeakSet<object>();

  /** Rethrows `error`, remembered as a transport failure. */
  readonly mark = (error: unknown): never => {
    if (typeof error === 'object' && error !== null) this.errors.add(error);
    throw error;
  };

  has(error: unknown): boolean {
    return (
      typeof error === 'object' && error !== null && this.errors.has(error)
    );
  }
}

/** Consecutive transport failures without progress a download survives. */
const TRANSPORT_FAILURE_BUDGET = 5;

/** Backoff before retry `n` (1-based) of a transfer: 2 s doubling to 16 s, jittered. */
function transferRetryDelay(n: number): number {
  return Math.min(2_000 * 2 ** (n - 1), 16_000) * (0.5 + Math.random() * 0.5);
}

function isIdentityEncoded(response: Response): boolean {
  const encoding = response.headers.get('content-encoding');
  return !encoding || encoding === 'identity';
}

function contentRangeStart(response: Response): number | undefined {
  const match = /^bytes (\d+)-/.exec(
    response.headers.get('content-range') ?? ''
  );
  return match ? Number(match[1]) : undefined;
}

/**
 * The size of the whole file, of which `offset` bytes precede `response`'s
 * body, or undefined when the response does not declare it.
 */
export function totalBytesOf(
  response: Response,
  offset: number
): number | undefined {
  if (response.status === 206) {
    const total = Number(
      /\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1]
    );
    return Number.isSafeInteger(total) && total > 0 ? total : undefined;
  }
  const contentLength = Number(response.headers.get('content-length'));
  // fetch decodes compressed responses, whose Content-Length counts encoded bytes.
  return Number.isSafeInteger(contentLength) &&
    contentLength > 0 &&
    isIdentityEncoded(response)
    ? contentLength + offset
    : undefined;
}

/**
 * Download `url` into `partPath`, resuming from the bytes already there.
 * A connection that fails mid-transfer is retried, continuing from the
 * bytes staged so far, until TRANSPORT_FAILURE_BUDGET failures in a row
 * brought nothing new; the part file survives every failure so a later
 * attempt can resume it, and callers delete it once its digest is known to
 * be wrong or it is installed. A transfer that fails, unless `signal`
 * aborted it, throws `DownloadInterruptedError`. An artifact that runs past
 * `maxBytes`, part included, stops there and throws
 * `UpdateVerificationError`, so a runaway response cannot fill the disk.
 *
 * A full response to a resume (the artifact changed, or the server ignored
 * the Range) discards the staged bytes and rewrites the part from zero;
 * `onRestart` is called first, for a reader following the part.
 */
export async function downloadToPart({
  url,
  partPath,
  maxBytes,
  signal,
  onProgress,
  onRestart,
  fetchImpl = fetch,
}: {
  url: string;
  partPath: string;
  maxBytes: number;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
  onRestart?: () => void;
  fetchImpl?: ArtifactFetch;
}): Promise<DownloadResult> {
  let hash = createHash('sha256');
  // Bytes in the part the hash covers; a part left by an earlier attempt
  // counts as resumed until a restart from zero discards it.
  let staged = await hashExistingPart(partPath, hash);
  let resumedBytes = staged;
  let furthestStaged = staged;
  let bytes = 0;
  let totalBytes: number | undefined;
  let ttfbMs: number | undefined;
  // Whether the staged bytes are addressable by a Range: fetch decodes a
  // content-encoded body, so an offset into one addresses the wrong
  // representation and the next request starts from zero instead.
  let resumable = true;
  // Strong ETag of the last full response, which a resume carries as
  // If-Range so a changed artifact answers 200 instead of 206.
  let validator: string | undefined;
  let fileHandle: nodeFs.promises.FileHandle | undefined;
  const transport = new TransportFailures();
  let failuresSinceProgress = 0;
  const transportFailure = (error: unknown): never => {
    failuresSinceProgress += 1;
    return transport.mark(error);
  };

  // One request, continuing the transfer from the bytes staged so far.
  // Resolves to the time to the first response of this download.
  const transfer = async (): Promise<number> => {
    const resumeFrom = resumable ? staged : 0;
    const requestedAt = performance.now();
    const response = await fetchImpl(url, {
      ...(signal ? { signal } : {}),
      ...(resumeFrom > 0
        ? {
            headers: {
              range: `bytes=${resumeFrom}-`,
              ...(validator ? { 'if-range': validator } : {}),
            },
          }
        : {}),
    }).catch(transportFailure);
    ttfbMs ??= Math.round(performance.now() - requestedAt);

    if (resumeFrom > 0 && response.status === 416) {
      await response.body?.cancel();
      return ttfbMs;
    }
    let offset: number;
    if (
      response.status === 206 &&
      resumeFrom > 0 &&
      contentRangeStart(response) === resumeFrom
    ) {
      offset = resumeFrom;
    } else if (response.status === 200) {
      offset = 0;
      const etag = response.headers.get('etag');
      validator =
        etag !== null && !etag.startsWith('W/') && isIdentityEncoded(response)
          ? etag
          : undefined;
    } else {
      await response.body?.cancel();
      // A 206 that does not continue the part would fail every later resume
      // the same way, so the next attempt starts from zero instead. Truncated
      // rather than deleted: on a resume within this call the part is open.
      if (response.status === 206 && staged > 0) {
        await fs.truncate(partPath, 0);
      }
      throw new MetaError('Failed to download update artifact', {
        statusCode: response.status,
        statusText: response.statusText,
        url,
      });
    }
    if (!response.body) {
      throw new MetaError('Update artifact response had no body', { url });
    }
    resumable = isIdentityEncoded(response);

    const reader = response.body.getReader();
    try {
      // Appending always: a resume continues the part, and a restart from
      // zero truncates it first, by path: Windows opens an append handle
      // without write access to the file's size, so truncating through it
      // fails with EPERM.
      fileHandle ??= await fs.open(partPath, 'a', 0o600);
      if (offset === 0 && staged > 0) {
        onRestart?.();
        await fs.truncate(partPath, 0);
        hash = createHash('sha256');
        staged = 0;
        resumedBytes = 0;
      }
      totalBytes = onProgress ? totalBytesOf(response, offset) : undefined;
      // The first report marks where the body starts, so a listener can
      // take a rate from the next one.
      onProgress?.({ downloadedBytes: offset, totalBytes });
      let lastProgressAt = Date.now();
      while (true) {
        const { done, value } = await reader.read().catch(transportFailure);
        if (done) return ttfbMs;
        if (staged + value.byteLength > maxBytes) {
          throw new UpdateVerificationError(
            'Update artifact is larger than its size limit',
            { limit: maxBytes, url }
          );
        }
        // FileHandle.write() may legally persist fewer bytes than asked; the
        // digest must only ever cover bytes that reached the part file.
        let written = 0;
        while (written < value.byteLength) {
          const { bytesWritten } = await fileHandle.write(
            value.subarray(written)
          );
          if (bytesWritten <= 0) {
            throw new MetaError('Failed to write update artifact chunk', {
              path: partPath,
            });
          }
          written += bytesWritten;
        }
        hash.update(value);
        staged += value.byteLength;
        bytes += value.byteLength;
        // A restart re-delivers bytes just discarded; only bytes past the
        // furthest staged offset count as progress.
        if (staged > furthestStaged) {
          furthestStaged = staged;
          failuresSinceProgress = 0;
        }
        const now = Date.now();
        if (onProgress && now - lastProgressAt >= PROGRESS_INTERVAL_MS) {
          onProgress({ downloadedBytes: staged, totalBytes });
          lastProgressAt = now;
        }
      }
    } catch (error) {
      // A body left unread keeps its connection busy until garbage
      // collection; a body the transport already failed has none to cancel.
      if (!transport.has(error)) await reader.cancel();
      throw error;
    }
  };

  let firstResponseMs: number;
  try {
    firstResponseMs = await retry(transfer, {
      retries: Number.POSITIVE_INFINITY,
      ...(signal ? { signal } : {}),
      logRetryWarnings: false,
      isRetryableError: (error) =>
        transport.has(error) &&
        !signal?.aborted &&
        failuresSinceProgress < TRANSPORT_FAILURE_BUDGET,
      getDelay: () => transferRetryDelay(failuresSinceProgress),
      onBeforeRetry: (cause) => {
        logWarn('Update download interrupted; retrying', {
          url,
          size: staged,
          attempt: failuresSinceProgress,
          cause,
        });
      },
    })();
  } catch (error) {
    if (signal?.aborted || !transport.has(error)) throw error;
    throw new DownloadInterruptedError(
      `Update download was interrupted: ${toError(error).message}`,
      { cause: error, url }
    );
  } finally {
    await fileHandle?.close();
  }
  onProgress?.({ downloadedBytes: staged, totalBytes });
  return {
    sha256: hash.digest('hex'),
    bytes,
    resumedBytes,
    ttfbMs: firstResponseMs,
  };
}

interface DecodeRequest {
  partPath: string;
  outputPath: string;
  referencePath?: string;
  windowLogMax: number;
  maxOutputBytes: number;
  followsDownload: boolean;
}

type DecodeResult =
  | { sha256: string }
  | {
      error: {
        message: string;
        code: string | undefined;
        decoderFailed: boolean;
      };
    };

/**
 * Source of the decode worker. It is plain JavaScript text rather than a
 * stringified function because bundlers rewrite function bodies (renamed
 * bindings, `require` shims, `__name` helpers) into references the worker's
 * fresh context cannot resolve.
 */
const DECODE_WORKER_SOURCE = `
const { parentPort, workerData: request } = process.getBuiltinModule('node:worker_threads');
// Electron's patched fs reads an .asar reference as an archive, not its bytes.
const fs = process.getBuiltinModule(process.versions.electron ? 'original-fs' : 'node:fs');
const zlib = process.getBuiltinModule('node:zlib');
const { createHash } = process.getBuiltinModule('node:crypto');
const { pipeline } = process.getBuiltinModule('node:stream/promises');
const { Readable } = process.getBuiltinModule('node:stream');

function failure(error, decoderFailed) {
  return {
    error: {
      message: error instanceof Error ? error.message : String(error),
      code: typeof error?.code === 'string' ? error.code : undefined,
      decoderFailed,
    },
  };
}

async function createDecoder() {
  const options = {
    chunkSize: ${DECODE_CHUNK_BYTES},
    params: { ${ZSTD_D_WINDOW_LOG_MAX_PARAM}: request.windowLogMax },
  };
  if (!request.referencePath) return zlib.createZstdDecompress(options);
  const reference = await fs.promises.readFile(request.referencePath);
  const decoder = zlib.createZstdDecompress({
    ...options,
    dictionary: reference,
  });
  // The decoder copied the reference into native memory. Garbage collection
  // does not reliably free the JS copy before the window fills, which keeps
  // the copy, the native one and the window resident together (3x the
  // binary), so detaching frees it now.
  reference.buffer.transfer(0);
  return decoder;
}

/**
 * Read the part as the download appends to it. Until the parent posts that
 * the download finished, the end of the file only means the next bytes have
 * not arrived. A download that restarts from zero rewrites the part under
 * this reader, so its owner stops the decode first (downloadToPart's
 * onRestart).
 */
async function* followPart() {
  let complete = false;
  let wake = () => {};
  parentPort.once('message', () => {
    complete = true;
    wake();
  });
  const handle = await fs.promises.open(request.partPath, 'r');
  try {
    let position = 0;
    while (true) {
      const wasComplete = complete;
      const buffer = Buffer.allocUnsafe(${DECODE_CHUNK_BYTES});
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position);
      if (bytesRead > 0) {
        position += bytesRead;
        yield buffer.subarray(0, bytesRead);
      } else if (wasComplete) {
        return;
      } else {
        await new Promise((resolve) => {
          wake = resolve;
          setTimeout(resolve, ${FOLLOW_POLL_MS});
        });
      }
    }
  } finally {
    await handle.close();
  }
}

async function decode() {
  const decoder = await createDecoder();
  const input = request.followsDownload
    ? Readable.from(followPart(), { objectMode: false })
    : fs.createReadStream(request.partPath);
  // Owner-only and exclusive: the output sits outside the private update
  // cache, and its digest covers the decoded stream, not the file.
  const output = fs.createWriteStream(request.outputPath, {
    flags: 'wx',
    mode: 0o600,
  });
  // pipeline() destroys every stream with the first error, so only the stream
  // that emits first tells a corrupt artifact apart from a disk failure.
  let firstFailed;
  for (const stream of [input, decoder, output]) {
    stream.once('error', () => {
      firstFailed ??= stream;
    });
  }
  const hash = createHash('sha256');
  let outputBytes = 0;
  let oversized = false;
  async function* hashTap(chunks) {
    for await (const chunk of chunks) {
      outputBytes += chunk.byteLength;
      // Checked before the chunk reaches the output, so a decompression bomb
      // never writes past the size the release signed.
      if (outputBytes > request.maxOutputBytes) {
        oversized = true;
        throw new Error(
          'Decoded update artifact is larger than ' +
            request.maxOutputBytes +
            ' bytes'
        );
      }
      hash.update(chunk);
      yield chunk;
    }
  }
  try {
    await pipeline(input, decoder, hashTap, output);
  } catch (error) {
    return failure(error, oversized || firstFailed === decoder);
  }
  return { sha256: hash.digest('hex') };
}

decode()
  .catch((error) => failure(error, false))
  .then((result) => parentPort.postMessage(result));
`;

/**
 * The largest window log a decode accepts. No frame our encoders write
 * declares a window past the power of two above the larger of its reference
 * and its output: `zstd --patch-from` sets the window log one past the high
 * bit of the larger, a frame that records its content size declares just
 * that size, and the full artifact is encoded with UPDATE_FULL_WINDOW_LOG. A frame
 * declaring more is rejected instead of allocated.
 */
export function decodeWindowLogMax({
  referenceBytes,
  maxOutputBytes,
}: {
  referenceBytes?: number;
  maxOutputBytes: number;
}): number {
  const spanLog =
    Math.floor(Math.log2(Math.max(referenceBytes ?? 0, maxOutputBytes, 1))) + 1;
  return Math.max(
    MIN_WINDOW_LOG,
    Math.min(
      referenceBytes === undefined
        ? UPDATE_FULL_WINDOW_LOG
        : DELTA_WINDOW_LOG_MAX,
      spanLog
    )
  );
}

/**
 * The most memory a decode holds at once. A delta's decode reads the
 * reference while the decoder copies it in, then holds that copy and a
 * window of up to `2 ** decodeWindowLogMax(...)` bytes; the full artifact's
 * holds only its window. Either also holds DECODE_OVERHEAD_BYTES.
 */
export function decodeMemoryBytes(request: {
  referenceBytes?: number;
  maxOutputBytes: number;
}): number {
  const referenceBytes = request.referenceBytes ?? 0;
  return (
    referenceBytes +
    Math.max(referenceBytes, 2 ** decodeWindowLogMax(request)) +
    DECODE_OVERHEAD_BYTES
  );
}

/** Memory promised to the decodes in flight in this process. */
let reservedDecodeBytes = 0;
/** Woken, and cleared, each time a reservation is released. */
const decodeReleaseWaiters = new Set<() => void>();

/**
 * Reserve the `decodeMemoryBytes` a decode takes, out of the headroom left
 * once every decode already in flight in this process has its share, so
 * concurrent decodes cannot jointly exceed it. Resolves with the release to
 * call once the decode settles, or undefined when it should not be decoded.
 * With `waitForInFlight`, a decode that does not fit waits for those in
 * flight to release theirs, and is refused only once none is left.
 */
export async function reserveDecodeMemory(
  request: { referenceBytes?: number; maxOutputBytes: number },
  { waitForInFlight = false }: { waitForInFlight?: boolean } = {}
): Promise<(() => void) | undefined> {
  const neededBytes = decodeMemoryBytes(request);
  while (true) {
    // Read after the await, so a reservation made meanwhile counts. Headroom
    // already reflects part of what decodes in flight hold, so this errs
    // toward not decoding.
    const availableBytes = (await memoryHeadroomBytes()) - reservedDecodeBytes;
    if (availableBytes >= neededBytes) break;
    if (!waitForInFlight || reservedDecodeBytes === 0) {
      logInfo('Too little free memory to decode an update artifact', {
        threshold: neededBytes,
        budget: availableBytes,
      });
      return undefined;
    }
    await new Promise<void>((resolve) => {
      decodeReleaseWaiters.add(resolve);
    });
  }
  reservedDecodeBytes += neededBytes;
  return () => {
    reservedDecodeBytes -= neededBytes;
    for (const wake of decodeReleaseWaiters) wake();
    decodeReleaseWaiters.clear();
  };
}

/**
 * Decode a zstd artifact into `outputPath`, which must not exist, and return
 * the sha256 of the decoded bytes. A delta passes the installed binary as
 * `referencePath`. Throws `UpdateVerificationError` when the artifact itself
 * fails to decode, including a window past `decodeWindowLogMax` and output
 * past `maxOutputBytes`.
 *
 * The decode runs on a worker thread: loading a 300 MB reference into the
 * decoder is one synchronous native call (about 200 ms), which on the main
 * thread freezes the TUI that installs updates in the background.
 *
 * With `partComplete`, the download is still appending to `partPath`: the
 * decode follows it until `partComplete` fulfils, and stops with its reason
 * if it rejects.
 */
export async function decodeArtifact({
  partPath,
  outputPath,
  referencePath,
  maxOutputBytes,
  partComplete,
}: {
  partPath: string;
  outputPath: string;
  referencePath?: string;
  maxOutputBytes: number;
  partComplete?: Promise<unknown>;
}): Promise<string> {
  // Observed before the first await: the download can fail before the worker
  // exists.
  const downloadFailure = partComplete?.then(
    () => undefined,
    (error: unknown) => ({ error })
  );
  const referenceBytes = referencePath
    ? (await fs.stat(referencePath)).size
    : undefined;
  const request: DecodeRequest = {
    partPath,
    outputPath,
    ...(referencePath ? { referencePath } : {}),
    windowLogMax: decodeWindowLogMax({
      ...(referenceBytes === undefined ? {} : { referenceBytes }),
      maxOutputBytes,
    }),
    maxOutputBytes,
    followsDownload: partComplete !== undefined,
  };
  const worker = new Worker(DECODE_WORKER_SOURCE, {
    eval: true,
    workerData: request,
  });
  let result: DecodeResult;
  try {
    result = await new Promise<DecodeResult>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (exitCode) => {
        reject(
          new MetaError('Update decode worker exited without a result', {
            exitCode,
            path: partPath,
          })
        );
      });
      void downloadFailure?.then((failure) => {
        if (failure) reject(failure.error);
        else worker.postMessage('complete');
      });
    });
  } finally {
    await worker.terminate();
  }
  if ('sha256' in result) return result.sha256;

  const { message, code, decoderFailed } = result.error;
  const failure = Object.assign(
    new MetaError(message, { path: partPath }),
    code ? { code } : {}
  );
  if (!decoderFailed) throw failure;
  throw new UpdateVerificationError('Update artifact failed to decode', {
    cause: failure,
    path: partPath,
  });
}

/** Worker threads share the pid but not this flag; only the main thread takes the lock. */
let lockHeldInProcess = false;

/**
 * Settles once the previous acquisition in this process has. Without it, a
 * second acquisition could read the first's fresh lock as one an earlier
 * process left under this pid, before the first sets lockHeldInProcess, and
 * reclaim it.
 */
let acquisitionQueue: Promise<unknown> = Promise.resolve();

async function tryAcquireUpdateLock(
  lockPath: string
): Promise<string | undefined> {
  return acquireFileLock(lockPath, {
    waitMs: 0,
    staleMs: LOCK_STALE_MS,
    reclaimStaleWhileAlive: true,
  }).catch((error: unknown) => {
    if (error instanceof FileLockTimeoutError) return undefined;
    throw error;
  });
}

async function acquireUpdateLockNow(
  cacheDir: string
): Promise<UpdateLock | undefined> {
  const lockPath = path.join(cacheDir, LOCK_DIR_NAME, LOCK_FILE_NAME);
  let token = await tryAcquireUpdateLock(lockPath);
  // A restarted process (a Computer daemon in a fresh pid namespace) can get
  // the pid of the updater that died holding the lock. Nothing in this process
  // holds it, so that lock is stale now rather than in LOCK_STALE_MS.
  if (
    token === undefined &&
    !lockHeldInProcess &&
    (await readFileLockOwner(lockPath))?.pid === process.pid &&
    (await tryReclaimFileLock(lockPath, {
      staleMs: 0,
      reclaimStaleWhileAlive: true,
    }))
  ) {
    token = await tryAcquireUpdateLock(lockPath);
  }
  if (token === undefined) {
    logInfo('Another update holds the update lock');
    return undefined;
  }
  lockHeldInProcess = true;
  let held = true;
  // A process suspended for longer than LOCK_STALE_MS comes back to a lock
  // another updater reclaimed; refreshing it then would keep that updater's
  // lock fresh on its behalf.
  const isHeld = async (): Promise<boolean> => {
    if (held && (await readFileLockOwner(lockPath))?.token !== token) {
      held = false;
      logWarn('Another updater reclaimed the update lock');
    }
    return held;
  };
  const refresh = setInterval(() => {
    void isHeld()
      .then(async (stillHeld) => {
        if (!stillHeld) {
          clearInterval(refresh);
          return;
        }
        const now = new Date();
        await fs.utimes(lockPath, now, now);
      })
      .catch((error: unknown) => {
        logWarn('Failed to refresh the update lock', { cause: error });
      });
  }, LOCK_REFRESH_MS);
  refresh.unref();
  // The exit drain gives an aborted update a bounded budget, and the process
  // can exit before the abort unwinds to release() (seen on Windows, where
  // the next launch then finds this lock on disk).
  const releaseAtExit = () => {
    releaseFileLockSync(lockPath, token);
  };
  process.once('exit', releaseAtExit);
  return {
    async assertHeld() {
      if (!(await isHeld())) {
        throw new UpdateLockLostError({ path: lockPath });
      }
    },
    async release() {
      clearInterval(refresh);
      process.off('exit', releaseAtExit);
      lockHeldInProcess = false;
      await releaseFileLock(lockPath, token);
    },
  };
}

/**
 * Take the update lock for this process without waiting. Resolves to the
 * held lock, or undefined while another updater holds it. A lock whose owner
 * died, or that nobody refreshed for LOCK_STALE_MS, is reclaimed.
 */
export function acquireUpdateLock(
  cacheDir: string
): Promise<UpdateLock | undefined> {
  const acquisition = acquisitionQueue.then(() =>
    acquireUpdateLockNow(cacheDir)
  );
  acquisitionQueue = acquisition.catch(() => undefined);
  return acquisition;
}

/** Give `directory` and every directory under it owner write and search. */
async function makeDirectoriesWritable(directory: string): Promise<void> {
  await fs.chmod(directory, 0o700);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => makeDirectoriesWritable(path.join(directory, entry.name)))
  );
}

/**
 * Delete `target` and everything under it. A release tree can carry
 * read-only directories, whose children cannot be deleted until the
 * directory is writable again; a link is deleted, never followed.
 */
export async function removeTree(target: string): Promise<void> {
  let stats: nodeFs.Stats;
  try {
    stats = await fs.lstat(target);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return;
    throw error;
  }
  if (stats.isDirectory()) await makeDirectoriesWritable(target);
  await fs.rm(target, { recursive: true, force: true });
}

/**
 * Delete everything in the update cache except the lock and the named
 * entries: parts of other releases, and markers of their decodes.
 */
export async function sweepUpdateCacheDir(
  cacheDir: string,
  keep: ReadonlySet<string>
): Promise<void> {
  const entries = await fs.readdir(cacheDir);
  await Promise.all(
    entries
      .filter((name) => name !== LOCK_DIR_NAME && !keep.has(name))
      .map(async (name) => {
        const entryPath = path.join(cacheDir, name);
        try {
          await removeTree(entryPath);
        } catch (error) {
          // A leftover that cannot be deleted yet (a Windows image still
          // mapped by an older process) does not block this update.
          logWarn('Failed to delete stale update file', {
            path: entryPath,
            cause: error,
          });
        }
      })
  );
}
