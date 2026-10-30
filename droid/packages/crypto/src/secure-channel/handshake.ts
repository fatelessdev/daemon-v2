import sodium from 'libsodium-wrappers-sumo';

import {
  NOISE_PROTOCOL_NAME,
  SECURE_CHANNEL_CONTEXT,
  SECURE_CHANNEL_VERSION,
} from './constants';
import { SecureChannelHandshakeType } from './enums';
import { SecureChannelError } from './errors';

import type {
  ClientHello,
  ComputerIdentityKeyPair,
  HandshakeContext,
  ServerHello,
  SessionKeys,
} from './types';

const encoder = new TextEncoder();
const HASH_LENGTH = 32;
const KEY_LENGTH = 32;
const TAG_LENGTH = 16;
const EMPTY = new Uint8Array();

interface SymmetricState {
  chainingKey: Uint8Array;
  hash: Uint8Array;
  key: Uint8Array | undefined;
  nonce: number;
}

interface ClientHandshakeState {
  symmetric: SymmetricState;
  ephemeralPrivateKey: Uint8Array | undefined;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    parts.reduce((size, part) => size + part.length, 0)
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function sha256(input: Uint8Array): Uint8Array {
  return sodium.crypto_hash_sha256(input);
}

function hmac(key: Uint8Array, message: Uint8Array): Uint8Array {
  return sodium.crypto_auth_hmacsha256(message, key);
}

function hkdf(
  chainingKey: Uint8Array,
  input: Uint8Array,
  count: 2 | 3
): [Uint8Array, Uint8Array] | [Uint8Array, Uint8Array, Uint8Array] {
  const temporary = hmac(chainingKey, input);
  const output: Uint8Array[] = [];
  let previous: Uint8Array = EMPTY;
  try {
    for (let index = 1; index <= count; index++) {
      const block = concat(previous, Uint8Array.of(index));
      try {
        previous = hmac(temporary, block);
      } finally {
        sodium.memzero(block);
      }
      output.push(previous);
    }
    const [first, second, third] = output;
    if (first === undefined || second === undefined) {
      throw new SecureChannelError('Incomplete Noise HKDF output');
    }
    if (count === 2) {
      return [first, second];
    }
    if (third === undefined) {
      throw new SecureChannelError('Incomplete Noise HKDF output');
    }
    return [first, second, third];
  } catch (error) {
    for (const key of output) sodium.memzero(key);
    throw error;
  } finally {
    sodium.memzero(temporary);
  }
}

function prologue(context: HandshakeContext): Uint8Array {
  if (context.transport === 'direct' && context.purpose === 'rpc') {
    return encoder.encode(
      JSON.stringify([
        SECURE_CHANNEL_CONTEXT,
        NOISE_PROTOCOL_NAME,
        'direct',
        'rpc',
      ])
    );
  }
  if (
    context.transport !== 'relay' ||
    !context.computerId ||
    !context.clientId ||
    (context.purpose !== 'rpc' && context.purpose !== 'tunnel')
  ) {
    throw new SecureChannelError('Invalid secure-channel handshake context');
  }
  if (context.purpose === 'tunnel') {
    if (
      !Number.isInteger(context.port) ||
      context.port < 1 ||
      context.port > 65535
    ) {
      throw new SecureChannelError('Invalid tunnel port');
    }
    return encoder.encode(
      JSON.stringify([
        SECURE_CHANNEL_CONTEXT,
        NOISE_PROTOCOL_NAME,
        'relay',
        'tunnel',
        context.computerId,
        context.clientId,
        context.port,
      ])
    );
  }
  return encoder.encode(
    JSON.stringify([
      SECURE_CHANNEL_CONTEXT,
      NOISE_PROTOCOL_NAME,
      'relay',
      'rpc',
      context.computerId,
      context.clientId,
    ])
  );
}

function mixHash(state: SymmetricState, data: Uint8Array): void {
  const oldHash = state.hash;
  state.hash = sha256(concat(oldHash, data));
  sodium.memzero(oldHash);
}

function mixKey(state: SymmetricState, secret: Uint8Array): void {
  const [newChainingKey, newKey] = hkdf(state.chainingKey, secret, 2);
  sodium.memzero(state.chainingKey);
  if (state.key) sodium.memzero(state.key);
  state.chainingKey = newChainingKey;
  state.key = newKey;
  state.nonce = 0;
}

function nonce(counter: number): Uint8Array {
  if (!Number.isSafeInteger(counter) || counter < 0) {
    throw new SecureChannelError('Noise handshake nonce exhausted');
  }
  const result = new Uint8Array(12);
  const view = new DataView(result.buffer);
  view.setUint32(4, counter % 0x100000000, true);
  view.setUint32(8, Math.floor(counter / 0x100000000), true);
  return result;
}

function encryptAndHash(
  state: SymmetricState,
  plaintext: Uint8Array
): Uint8Array {
  const ciphertext = state.key
    ? sodium.crypto_aead_chacha20poly1305_ietf_encrypt(
        plaintext,
        state.hash,
        null,
        nonce(state.nonce++),
        state.key
      )
    : plaintext;
  mixHash(state, ciphertext);
  return ciphertext;
}

function decryptAndHash(
  state: SymmetricState,
  ciphertext: Uint8Array
): Uint8Array {
  const plaintext = state.key
    ? sodium.crypto_aead_chacha20poly1305_ietf_decrypt(
        null,
        ciphertext,
        state.hash,
        nonce(state.nonce++),
        state.key
      )
    : ciphertext;
  mixHash(state, ciphertext);
  return plaintext;
}

function init(
  context: HandshakeContext,
  responderPublicKey: Uint8Array
): SymmetricState {
  if (responderPublicKey.length !== KEY_LENGTH) {
    throw new SecureChannelError('Invalid computer identity public key');
  }
  const protocolName = encoder.encode(NOISE_PROTOCOL_NAME);
  const hash =
    protocolName.length <= HASH_LENGTH
      ? concat(protocolName, new Uint8Array(HASH_LENGTH - protocolName.length))
      : sha256(protocolName);
  const state: SymmetricState = {
    chainingKey: hash.slice(),
    hash,
    key: undefined,
    nonce: 0,
  };
  mixHash(state, prologue(context));
  mixHash(state, responderPublicKey); // NK responder static pre-message
  return state;
}

function wipe(state: SymmetricState): void {
  sodium.memzero(state.chainingKey);
  sodium.memzero(state.hash);
  if (state.key) sodium.memzero(state.key);
  state.key = undefined;
}

function decodeMessage(value: string, size: number): Uint8Array {
  const bytes = sodium.from_base64(
    value,
    sodium.base64_variants.URLSAFE_NO_PADDING
  );
  if (
    bytes.length !== size ||
    sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING) !== value
  ) {
    throw new SecureChannelError('Invalid Noise handshake message');
  }
  return bytes;
}

function streamKeys(state: SymmetricState, initiator: boolean): SessionKeys {
  const [first, second] = hkdf(state.chainingKey, EMPTY, 2); // Noise Split
  try {
    // Split outputs are secret; the transcript hash is public HKDF context.
    const derive = (secret: Uint8Array, direction: string): Uint8Array => {
      const extracted = hmac(state.hash, secret);
      try {
        return hmac(
          extracted,
          concat(
            encoder.encode(
              `${SECURE_CHANNEL_CONTEXT}/secretstream/${direction}`
            ),
            Uint8Array.of(1)
          )
        );
      } finally {
        sodium.memzero(extracted);
      }
    };
    const initiatorToResponder = derive(first, 'initiator-to-responder');
    let responderToInitiator: Uint8Array;
    try {
      responderToInitiator = derive(second, 'responder-to-initiator');
    } catch (error) {
      sodium.memzero(initiatorToResponder);
      throw error;
    }
    return initiator
      ? { transmit: initiatorToResponder, receive: responderToInitiator }
      : { transmit: responderToInitiator, receive: initiatorToResponder };
  } finally {
    sodium.memzero(first);
    sodium.memzero(second);
  }
}

/** Lowercase BLAKE2b-128 fingerprint of a canonical X25519 public key. */
export async function deriveComputerKeyId(
  publicKey: Uint8Array
): Promise<string> {
  await sodium.ready;
  if (publicKey.length !== KEY_LENGTH) {
    throw new SecureChannelError('Invalid X25519 public key');
  }
  return sodium.to_hex(sodium.crypto_generichash(16, publicKey, null));
}

/** Check the persisted static key pair and fingerprint before accepting connections. */
export async function validateComputerIdentity(
  identity: ComputerIdentityKeyPair
): Promise<void> {
  await sodium.ready;
  if (
    identity.publicKey.length !== KEY_LENGTH ||
    identity.privateKey.length !== KEY_LENGTH ||
    !sodium.memcmp(
      sodium.crypto_scalarmult_base(identity.privateKey),
      identity.publicKey
    ) ||
    identity.keyId !== (await deriveComputerKeyId(identity.publicKey))
  ) {
    throw new SecureChannelError('Invalid X25519 computer identity');
  }
}

/** Generate a persistent responder identity; a seed is only for deterministic tests. */
export async function createComputerIdentity(
  seed?: Uint8Array
): Promise<ComputerIdentityKeyPair> {
  await sodium.ready;
  if (seed && seed.length !== KEY_LENGTH) {
    throw new SecureChannelError('Invalid X25519 seed');
  }
  const pair = seed
    ? sodium.crypto_box_seed_keypair(seed)
    : sodium.crypto_box_keypair();
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    keyId: await deriveComputerKeyId(pair.publicKey),
  };
}

/** Erase an abandoned initiator state. A failed handshake cannot be retried. */
export function destroyClientHandshake(state: ClientHandshakeState): void {
  if (state.ephemeralPrivateKey) sodium.memzero(state.ephemeralPrivateKey);
  state.ephemeralPrivateKey = undefined;
  wipe(state.symmetric);
}

/** Produce standard NK message 1 (`e`, `es`, encrypted empty payload). */
export async function createClientHello(params: {
  expectedIdentity: Pick<ComputerIdentityKeyPair, 'publicKey' | 'keyId'>;
  context: HandshakeContext;
}): Promise<{ hello: ClientHello; state: ClientHandshakeState }> {
  await sodium.ready;
  const { expectedIdentity, context } = params;
  if (
    expectedIdentity.keyId !==
    (await deriveComputerKeyId(expectedIdentity.publicKey))
  ) {
    throw new SecureChannelError('Invalid pinned computer identity');
  }
  const symmetric = init(context, expectedIdentity.publicKey);
  const pair = sodium.crypto_box_keypair();
  try {
    mixHash(symmetric, pair.publicKey);
    const dh = sodium.crypto_scalarmult(
      pair.privateKey,
      expectedIdentity.publicKey
    );
    try {
      mixKey(symmetric, dh);
    } finally {
      sodium.memzero(dh);
    }
    const message = concat(pair.publicKey, encryptAndHash(symmetric, EMPTY));
    return {
      hello: {
        type: SecureChannelHandshakeType.ClientHello,
        version: SECURE_CHANNEL_VERSION,
        message: sodium.to_base64(
          message,
          sodium.base64_variants.URLSAFE_NO_PADDING
        ),
      },
      state: { symmetric, ephemeralPrivateKey: pair.privateKey },
    };
  } catch (error) {
    sodium.memzero(pair.privateKey);
    wipe(symmetric);
    throw error;
  }
}

/** Authenticate message 1 with the responder's static key, then send NK message 2. */
export async function acceptClientHello(params: {
  hello: ClientHello;
  identity: ComputerIdentityKeyPair;
  context: HandshakeContext;
}): Promise<{ hello: ServerHello; keys: SessionKeys }> {
  await sodium.ready;
  const { hello, identity, context } = params;
  if (
    hello.type !== SecureChannelHandshakeType.ClientHello ||
    hello.version !== SECURE_CHANNEL_VERSION
  ) {
    throw new SecureChannelError('Invalid Noise client hello');
  }
  await validateComputerIdentity(identity);
  const message = decodeMessage(hello.message, KEY_LENGTH + TAG_LENGTH);
  const symmetric = init(context, identity.publicKey);
  let responderPrivateKey: Uint8Array | undefined;
  try {
    const clientEphemeral = message.subarray(0, KEY_LENGTH);
    mixHash(symmetric, clientEphemeral);
    const dh = sodium.crypto_scalarmult(identity.privateKey, clientEphemeral);
    try {
      mixKey(symmetric, dh);
    } finally {
      sodium.memzero(dh);
    }
    if (decryptAndHash(symmetric, message.subarray(KEY_LENGTH)).length !== 0) {
      throw new SecureChannelError('Unexpected Noise handshake payload');
    }
    const pair = sodium.crypto_box_keypair();
    responderPrivateKey = pair.privateKey;
    mixHash(symmetric, pair.publicKey);
    const secondDh = sodium.crypto_scalarmult(pair.privateKey, clientEphemeral);
    try {
      mixKey(symmetric, secondDh);
    } finally {
      sodium.memzero(secondDh);
    }
    const response = concat(pair.publicKey, encryptAndHash(symmetric, EMPTY));
    return {
      hello: {
        type: SecureChannelHandshakeType.ServerHello,
        version: SECURE_CHANNEL_VERSION,
        message: sodium.to_base64(
          response,
          sodium.base64_variants.URLSAFE_NO_PADDING
        ),
      },
      keys: streamKeys(symmetric, false),
    };
  } finally {
    if (responderPrivateKey) sodium.memzero(responderPrivateKey);
    wipe(symmetric);
  }
}

/** Complete NK message 2 against the pinned responder; consume state even on failure. */
export async function completeClientHandshake(params: {
  state: ClientHandshakeState;
  hello: ServerHello;
}): Promise<SessionKeys> {
  await sodium.ready;
  const { state, hello } = params;
  if (!state.ephemeralPrivateKey) {
    throw new SecureChannelError('Client handshake is already completed');
  }
  const privateKey = state.ephemeralPrivateKey;
  state.ephemeralPrivateKey = undefined;
  try {
    if (
      hello.type !== SecureChannelHandshakeType.ServerHello ||
      hello.version !== SECURE_CHANNEL_VERSION
    ) {
      throw new SecureChannelError('Invalid Noise server hello');
    }
    const message = decodeMessage(hello.message, KEY_LENGTH + TAG_LENGTH);
    const serverEphemeral = message.subarray(0, KEY_LENGTH);
    mixHash(state.symmetric, serverEphemeral);
    const dh = sodium.crypto_scalarmult(privateKey, serverEphemeral);
    try {
      mixKey(state.symmetric, dh);
    } finally {
      sodium.memzero(dh);
    }
    if (
      decryptAndHash(state.symmetric, message.subarray(KEY_LENGTH)).length !== 0
    ) {
      throw new SecureChannelError('Unexpected Noise handshake payload');
    }
    return streamKeys(state.symmetric, true);
  } finally {
    sodium.memzero(privateKey);
    wipe(state.symmetric);
  }
}
