import sodium from 'libsodium-wrappers-sumo';

import { SECURE_CHANNEL_CONTEXT } from './constants';
import {
  buildNativeErrorDetails,
  classifySecureChannelNativeError,
  isLocalResourceErrorClass,
} from './diagnostics';
import { SecureChannelFailureCode } from './enums';
import { SecureChannelError } from './errors';

import type {
  EncryptedRecord,
  SecureChannelCleanupErrorDetails,
  SecureChannelNativeErrorDetails,
  SessionKeys,
} from './types';
import type { StateAddress } from 'libsodium-wrappers-sumo';

interface NativeSecretstreamMemory {
  HEAPU8: Uint8Array;
  _free(address: number): void;
  _crypto_secretstream_xchacha20poly1305_statebytes(): number;
}

function isNativeSecretstreamMemory(
  value: unknown
): value is NativeSecretstreamMemory {
  return (
    typeof value === 'object' &&
    value !== null &&
    'HEAPU8' in value &&
    value.HEAPU8 instanceof Uint8Array &&
    '_free' in value &&
    typeof value._free === 'function' &&
    '_crypto_secretstream_xchacha20poly1305_statebytes' in value &&
    typeof value._crypto_secretstream_xchacha20poly1305_statebytes ===
      'function'
  );
}

function findNativeSecretstreamMemory(): NativeSecretstreamMemory | undefined {
  const wrapper: unknown = sodium;
  if (
    typeof wrapper !== 'object' ||
    wrapper === null ||
    !('libsodium' in wrapper) ||
    !isNativeSecretstreamMemory(wrapper.libsodium)
  ) {
    return undefined;
  }
  return wrapper.libsodium;
}

/**
 * libsodium-wrappers-sumo 0.8.4 returns raw WASM addresses for secretstream
 * states, despite declaring StateAddress as an object. Its init wrappers
 * transfer allocation ownership to the caller; neither FINAL nor GC frees it.
 */
function getNativeSecretstreamMemory(): NativeSecretstreamMemory {
  const memory = findNativeSecretstreamMemory();
  if (!memory) {
    throw new SecureChannelError('Native secretstream memory is unavailable');
  }
  return memory;
}

function getWasmHeapByteLength(): number | undefined {
  return findNativeSecretstreamMemory()?.HEAPU8.byteLength;
}

function destroyState(state: unknown): void {
  if (state === undefined) return;
  if (typeof state !== 'number') {
    throw new SecureChannelError('Invalid native secure-channel state');
  }
  const memory = getNativeSecretstreamMemory();
  const length = memory._crypto_secretstream_xchacha20poly1305_statebytes();
  // Fetch the current heap view: a later allocation may have grown WASM memory.
  sodium.memzero(memory.HEAPU8.subarray(state, state + length));
  memory._free(state);
}

/**
 * Stateful authenticated record channel created from negotiated session keys.
 * Each direction must be processed in order; call `destroy()` when the
 * transport closes to erase key material and permanently invalidate the channel.
 */
export class SecureChannel {
  private receiveState: StateAddress | undefined;

  private transmitState: StateAddress | undefined;

  private transmitHeader: Uint8Array | undefined;

  private receiveFinalized = false;

  private transmitFinalized = false;

  private readonly keys: SessionKeys;

  private destroyed = false;

  private constructor(keys: SessionKeys) {
    this.keys = keys;
  }

  /** Creates a channel after validating the directional session keys. */
  static async create(keys: SessionKeys): Promise<SecureChannel> {
    await sodium.ready;
    try {
      getNativeSecretstreamMemory();
      if (
        keys.receive.length !== sodium.crypto_kx_SESSIONKEYBYTES ||
        keys.transmit.length !== sodium.crypto_kx_SESSIONKEYBYTES
      ) {
        throw new SecureChannelError(
          'Invalid secure-channel session keys',
          SecureChannelFailureCode.InitializationFailed
        );
      }
    } catch (error) {
      sodium.memzero(keys.receive);
      sodium.memzero(keys.transmit);
      throw error;
    }
    return new SecureChannel(keys);
  }

  /**
   * Encrypts the next outbound record.
   * Passing `final` frees the outbound state and prevents subsequent sends.
   * A failed seal destroys both directions; recovery requires a new handshake.
   */
  seal(message: Uint8Array, final = false): EncryptedRecord {
    this.assertActive();
    if (this.transmitFinalized) {
      throw new SecureChannelError(
        'Secure channel is already finalized',
        SecureChannelFailureCode.AlreadyFinalized
      );
    }
    const heapBefore = getWasmHeapByteLength();
    try {
      if (!this.transmitState) {
        const initialized =
          sodium.crypto_secretstream_xchacha20poly1305_init_push(
            this.keys.transmit
          );
        this.transmitState = initialized.state;
        this.transmitHeader = initialized.header;
        // The stream state now holds the derived key; drop the caller copy.
        sodium.memzero(this.keys.transmit);
      }

      const header = this.transmitHeader;
      this.transmitHeader = undefined;
      const ciphertext = sodium.crypto_secretstream_xchacha20poly1305_push(
        this.transmitState,
        message,
        SECURE_CHANNEL_CONTEXT,
        final
          ? sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL
          : sodium.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE
      );
      this.transmitFinalized = final;
      if (final) {
        const state = this.transmitState;
        this.transmitState = undefined;
        destroyState(state);
      }
      return {
        ...(header ? { header: sodium.to_base64(header) } : {}),
        ciphertext: sodium.to_base64(ciphertext),
      };
    } catch (error) {
      const heapAfter = getWasmHeapByteLength();
      const nativeError =
        error instanceof SecureChannelError
          ? error.nativeError
          : buildNativeErrorDetails({
              error,
              recordSizeBytes: message.byteLength,
              heapBefore,
              heapAfter,
            });
      try {
        this.destroy();
      } catch (cleanupCause) {
        throw this.buildOperationFailure({
          error,
          fallbackMessage: 'Secure channel seal failed',
          nativeError,
          cleanupError: classifySecureChannelNativeError(cleanupCause),
        });
      }
      throw this.buildOperationFailure({
        error,
        fallbackMessage: 'Secure channel seal failed',
        nativeError,
      });
    }
  }

  /**
   * Authenticates and decrypts the next inbound record.
   * Records must arrive in order, with a header only on the first record.
   * FINAL frees the inbound state without closing the outbound direction.
   * Invalid records destroy both directions; recovery requires a new handshake.
   */
  open(record: EncryptedRecord): { message: Uint8Array; final: boolean } {
    this.assertActive();
    if (this.receiveFinalized) {
      throw new SecureChannelError(
        'Secure channel is already finalized',
        SecureChannelFailureCode.AlreadyFinalized
      );
    }
    const recordSizeBytes =
      record.ciphertext.length + (record.header?.length ?? 0);
    const heapBefore = getWasmHeapByteLength();
    try {
      if (!this.receiveState) {
        if (!record.header) {
          throw new SecureChannelError(
            'First encrypted record requires a header',
            SecureChannelFailureCode.MissingHeader
          );
        }
        const header = this.decodeRecordField(
          record.header,
          recordSizeBytes,
          heapBefore
        );
        if (
          header.byteLength !==
          sodium.crypto_secretstream_xchacha20poly1305_HEADERBYTES
        ) {
          throw new SecureChannelError(
            'Invalid encrypted stream header size',
            SecureChannelFailureCode.InvalidRecordSize
          );
        }
        this.receiveState =
          sodium.crypto_secretstream_xchacha20poly1305_init_pull(
            header,
            this.keys.receive
          );
        sodium.memzero(this.keys.receive);
      } else if (record.header) {
        throw new SecureChannelError(
          'Encrypted stream header may only appear once',
          SecureChannelFailureCode.DuplicateHeader
        );
      }

      const ciphertext = this.decodeRecordField(
        record.ciphertext,
        recordSizeBytes,
        heapBefore
      );
      if (
        ciphertext.byteLength <
        sodium.crypto_secretstream_xchacha20poly1305_ABYTES
      ) {
        throw new SecureChannelError(
          'Encrypted record is too short',
          SecureChannelFailureCode.InvalidRecordSize
        );
      }
      const opened = sodium.crypto_secretstream_xchacha20poly1305_pull(
        this.receiveState,
        ciphertext,
        SECURE_CHANNEL_CONTEXT
      );
      if (!opened) {
        throw new SecureChannelError(
          'Encrypted record authentication failed',
          SecureChannelFailureCode.AuthenticationFailed
        );
      }

      const final =
        opened.tag === sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL;
      this.receiveFinalized = final;
      if (final) {
        const state = this.receiveState;
        this.receiveState = undefined;
        destroyState(state);
      }
      return { message: opened.message, final };
    } catch (error) {
      const heapAfter = getWasmHeapByteLength();
      const nativeError =
        error instanceof SecureChannelError
          ? error.nativeError
          : buildNativeErrorDetails({
              error,
              recordSizeBytes,
              heapBefore,
              heapAfter,
            });
      try {
        this.destroy();
      } catch (cleanupCause) {
        throw this.buildOperationFailure({
          error,
          fallbackMessage: 'Secure channel open failed',
          nativeError,
          cleanupError: classifySecureChannelNativeError(cleanupCause),
        });
      }
      throw this.buildOperationFailure({
        error,
        fallbackMessage: 'Secure channel open failed',
        nativeError,
      });
    }
  }

  /** Wipes and frees native states, erases keys and permanently closes the channel. */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    const receiveState = this.receiveState;
    const transmitState = this.transmitState;
    this.receiveState = undefined;
    this.transmitState = undefined;
    this.transmitHeader = undefined;
    this.receiveFinalized = true;
    this.transmitFinalized = true;
    try {
      sodium.memzero(this.keys.receive);
    } finally {
      try {
        sodium.memzero(this.keys.transmit);
      } finally {
        try {
          destroyState(receiveState);
        } finally {
          destroyState(transmitState);
        }
      }
    }
  }

  private buildOperationFailure(params: {
    error: unknown;
    fallbackMessage: string;
    nativeError?: SecureChannelNativeErrorDetails;
    cleanupError?: SecureChannelCleanupErrorDetails;
  }): SecureChannelError {
    if (params.error instanceof SecureChannelError) {
      if (!params.cleanupError) {
        return params.error;
      }
      return new SecureChannelError(params.error.message, params.error.code, {
        cause: params.error.cause ?? params.error,
        nativeError: params.error.nativeError,
        cleanupError: params.cleanupError,
      });
    }
    const code =
      params.nativeError &&
      isLocalResourceErrorClass(params.nativeError.errorClass)
        ? SecureChannelFailureCode.LocalResourceFailure
        : SecureChannelFailureCode.InternalFailure;
    return new SecureChannelError(params.fallbackMessage, code, {
      cause: params.error,
      nativeError: params.nativeError,
      cleanupError: params.cleanupError,
    });
  }

  private assertActive(): void {
    if (this.destroyed) {
      throw new SecureChannelError(
        'Secure channel is destroyed',
        SecureChannelFailureCode.Destroyed
      );
    }
  }

  private decodeRecordField(
    encoded: string,
    recordSizeBytes: number,
    heapBefore: number | undefined
  ): Uint8Array {
    try {
      return sodium.from_base64(encoded);
    } catch (cause) {
      const nativeError = buildNativeErrorDetails({
        error: cause,
        recordSizeBytes,
        heapBefore,
        heapAfter: getWasmHeapByteLength(),
      });
      if (isLocalResourceErrorClass(nativeError.errorClass)) {
        throw new SecureChannelError(
          'Failed to allocate memory while decoding encrypted record',
          SecureChannelFailureCode.LocalResourceFailure,
          { cause, nativeError }
        );
      }
      throw new SecureChannelError(
        'Invalid encrypted record encoding',
        SecureChannelFailureCode.InvalidRecordEncoding,
        { cause, nativeError }
      );
    }
  }
}
