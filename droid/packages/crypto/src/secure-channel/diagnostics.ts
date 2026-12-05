import {
  SECURE_CHANNEL_SMALL_FRAME_SAMPLE_STRIDE,
  SECURE_CHANNEL_SMALL_FRAME_THRESHOLD_BYTES,
} from './constants';
import {
  SecureChannelDirection,
  SecureChannelErrorClass,
  SecureChannelSizeBucket,
  SecureChannelSizeSampleKind,
} from './enums';

import type {
  SecureChannelCleanupErrorDetails,
  SecureChannelHeapGrowth,
  SecureChannelNativeErrorDetails,
  SecureChannelSizeSampler,
} from './types';

const KIB = 1024;
const MIB = 1024 * 1024;

const SAFE_ERROR_NAME_PATTERN = /^[A-Za-z0-9_.$]{1,64}$/;
const OOM_MESSAGE_PATTERN =
  /out of memory|cannot enlarge memory|allocation failed|aborted\(oom\)|\boom\b/i;
const SODIUM_MESSAGE_PATTERN =
  /sodium|wrong secret key|wrong message|wrong state|invalid input|incomplete input|unsupported input type|invalid key/i;

/** Monotonic clock in milliseconds for elapsed-duration telemetry (immune to wall-clock jumps). */
export function monotonicNowMs(): number {
  return typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** Maps a byte count into the bounded size histogram buckets. */
export function bucketSecureChannelSize(
  bytes: number
): SecureChannelSizeBucket {
  if (!Number.isFinite(bytes) || bytes <= 64 * KIB) {
    return SecureChannelSizeBucket.UpTo64KiB;
  }
  if (bytes <= 256 * KIB) return SecureChannelSizeBucket.UpTo256KiB;
  if (bytes <= 1 * MIB) return SecureChannelSizeBucket.UpTo1MiB;
  if (bytes <= 4 * MIB) return SecureChannelSizeBucket.UpTo4MiB;
  if (bytes <= 8 * MIB) return SecureChannelSizeBucket.UpTo8MiB;
  if (bytes <= 16 * MIB) return SecureChannelSizeBucket.UpTo16MiB;
  if (bytes <= 32 * MIB) return SecureChannelSizeBucket.UpTo32MiB;
  return SecureChannelSizeBucket.Over32MiB;
}

/**
 * Creates a per-connection size-histogram sampler shared by client and daemon
 * endpoints. Frames above 64 KiB are always recorded (`kind: 'large'`);
 * frames at or below 64 KiB are sampled at 1-in-100 per direction with a
 * randomized initial phase so short-lived connections do not bias toward
 * startup frames (`kind: 'small_sampled_1pct'`).
 */
export function createSecureChannelSizeSampler(options?: {
  random?: () => number;
}): SecureChannelSizeSampler {
  const random = options?.random ?? Math.random;
  const pickPhase = () => {
    const raw = Math.floor(random() * SECURE_CHANNEL_SMALL_FRAME_SAMPLE_STRIDE);
    if (!Number.isFinite(raw)) return 0;
    return (
      ((raw % SECURE_CHANNEL_SMALL_FRAME_SAMPLE_STRIDE) +
        SECURE_CHANNEL_SMALL_FRAME_SAMPLE_STRIDE) %
      SECURE_CHANNEL_SMALL_FRAME_SAMPLE_STRIDE
    );
  };
  let inboundIndex = pickPhase();
  let outboundIndex = pickPhase();
  return {
    shouldRecord({ direction, messageBytes, recordBytes }) {
      if (
        Math.max(messageBytes, recordBytes ?? 0) >
        SECURE_CHANNEL_SMALL_FRAME_THRESHOLD_BYTES
      ) {
        return { kind: SecureChannelSizeSampleKind.Large, sampleWeight: 1 };
      }
      const index =
        direction === SecureChannelDirection.Inbound
          ? inboundIndex++
          : outboundIndex++;
      if (index % SECURE_CHANNEL_SMALL_FRAME_SAMPLE_STRIDE !== 0) {
        return undefined;
      }
      return {
        kind: SecureChannelSizeSampleKind.SmallSampled1Pct,
        sampleWeight: SECURE_CHANNEL_SMALL_FRAME_SAMPLE_STRIDE,
      };
    },
  };
}

/** Buckets observed WASM HEAPU8.byteLength growth across a single operation. */
function bucketHeapGrowth(
  heapBefore: number | undefined,
  heapAfter: number | undefined
): SecureChannelHeapGrowth {
  if (heapBefore === undefined || heapAfter === undefined) {
    return 'unknown';
  }
  if (heapAfter <= heapBefore) {
    return 'none';
  }
  return bucketSecureChannelSize(heapAfter - heapBefore);
}

function sanitizeErrorName(error: Error): string {
  const constructorName: unknown = error.constructor?.name;
  if (
    typeof constructorName === 'string' &&
    constructorName.length > 0 &&
    SAFE_ERROR_NAME_PATTERN.test(constructorName)
  ) {
    return constructorName;
  }
  if (
    typeof error.name === 'string' &&
    error.name.length > 0 &&
    SAFE_ERROR_NAME_PATTERN.test(error.name)
  ) {
    return error.name;
  }
  return 'Error';
}

/**
 * Classifies a native exception into a bounded name and class without
 * retaining raw message text, payloads, ciphertext, or key material.
 */
export function classifySecureChannelNativeError(
  error: unknown
): SecureChannelCleanupErrorDetails {
  if (!(error instanceof Error)) {
    return {
      errorName: typeof error,
      errorClass: SecureChannelErrorClass.Other,
    };
  }

  const errorName = sanitizeErrorName(error);
  const message = typeof error.message === 'string' ? error.message : '';

  if (OOM_MESSAGE_PATTERN.test(message)) {
    return { errorName, errorClass: SecureChannelErrorClass.OutOfMemory };
  }

  if (
    (typeof WebAssembly !== 'undefined' &&
      error instanceof WebAssembly.RuntimeError) ||
    errorName === 'RuntimeError'
  ) {
    return { errorName, errorClass: SecureChannelErrorClass.WasmRuntime };
  }

  if (error instanceof RangeError || errorName === 'RangeError') {
    return { errorName, errorClass: SecureChannelErrorClass.Range };
  }

  if (error instanceof TypeError || errorName === 'TypeError') {
    return { errorName, errorClass: SecureChannelErrorClass.Type };
  }

  if (SODIUM_MESSAGE_PATTERN.test(message)) {
    return { errorName, errorClass: SecureChannelErrorClass.Sodium };
  }

  return { errorName, errorClass: SecureChannelErrorClass.Other };
}

/** True when a native error class indicates a local memory/WASM/range failure. */
export function isLocalResourceErrorClass(
  errorClass: SecureChannelErrorClass
): boolean {
  return (
    errorClass === SecureChannelErrorClass.OutOfMemory ||
    errorClass === SecureChannelErrorClass.WasmRuntime ||
    errorClass === SecureChannelErrorClass.Range
  );
}

/** Builds structured, content-free diagnostics for a native secure-channel failure. */
export function buildNativeErrorDetails(params: {
  error: unknown;
  recordSizeBytes?: number;
  heapBefore?: number;
  heapAfter?: number;
}): SecureChannelNativeErrorDetails {
  const { errorName, errorClass } = classifySecureChannelNativeError(
    params.error
  );
  return {
    errorName,
    errorClass,
    ...(params.recordSizeBytes !== undefined
      ? { recordSizeBucket: bucketSecureChannelSize(params.recordSizeBytes) }
      : {}),
    heapGrowthObserved: bucketHeapGrowth(params.heapBefore, params.heapAfter),
    ...(params.heapBefore !== undefined
      ? { heapBeforeBytes: params.heapBefore }
      : {}),
    ...(params.heapAfter !== undefined
      ? { heapAfterBytes: params.heapAfter }
      : {}),
  };
}
