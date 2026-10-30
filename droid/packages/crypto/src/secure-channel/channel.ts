import sodium from 'libsodium-wrappers-sumo';

import { SECURE_CHANNEL_CONTEXT } from './constants';
import { SecureChannelFailureCode } from './enums';
import { SecureChannelError } from './errors';

import type { EncryptedRecord, SessionKeys } from './types';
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

/**
 * libsodium-wrappers-sumo 0.8.4 returns raw WASM addresses for secretstream
 * states, despite declaring StateAddress as an object. Its init wrappers
 * transfer allocation ownership to the caller; neither FINAL nor GC frees it.
 */
function getNativeSecretstreamMemory(): NativeSecretstreamMemory {
  const wrapper: unknown = sodium;
  if (
    typeof wrapper !== 'object' ||
    wrapper === null ||
    !('libsodium' in wrapper)
  ) {
    throw new SecureChannelError('Native secretstream memory is unavailable');
  }
  if (!isNativeSecretstreamMemory(wrapper.libsodium)) {
    throw new SecureChannelError('Native secretstream memory is unavailable');
  }
  return wrapper.libsodium;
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
      this.destroy();
      throw error;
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
    try {
      if (!this.receiveState) {
        if (!record.header) {
          throw new SecureChannelError(
            'First encrypted record requires a header',
            SecureChannelFailureCode.MissingHeader
          );
        }
        this.receiveState =
          sodium.crypto_secretstream_xchacha20poly1305_init_pull(
            this.decodeRecordField(record.header),
            this.keys.receive
          );
        sodium.memzero(this.keys.receive);
      } else if (record.header) {
        throw new SecureChannelError(
          'Encrypted stream header may only appear once',
          SecureChannelFailureCode.DuplicateHeader
        );
      }

      const ciphertext = this.decodeRecordField(record.ciphertext);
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
      this.destroy();
      throw error;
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
    sodium.memzero(this.keys.receive);
    sodium.memzero(this.keys.transmit);
    try {
      destroyState(receiveState);
    } finally {
      destroyState(transmitState);
    }
  }

  private assertActive(): void {
    if (this.destroyed) {
      throw new SecureChannelError(
        'Secure channel is destroyed',
        SecureChannelFailureCode.Destroyed
      );
    }
  }

  private decodeRecordField(encoded: string): Uint8Array {
    try {
      return sodium.from_base64(encoded);
    } catch (cause) {
      throw new SecureChannelError(
        'Invalid encrypted record encoding',
        SecureChannelFailureCode.InvalidRecordEncoding,
        { cause }
      );
    }
  }
}
