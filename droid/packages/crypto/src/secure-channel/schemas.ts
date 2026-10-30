import { z } from 'zod';

import { SECURE_CHANNEL_VERSION } from './constants';
import { SecureChannelHandshakeType } from './enums';

const base64UrlNoiseMessage48 = z.string().regex(/^[A-Za-z0-9_-]{64}$/);
const base64UrlSecretstreamHeader24 = z.string().regex(/^[A-Za-z0-9_-]{32}$/);
const base64UrlCiphertext = z.string().regex(/^[A-Za-z0-9_-]+$/);

/** Validates a client-to-server secure-channel handshake message. */
export const ClientHelloSchema = z
  .object({
    type: z.literal(SecureChannelHandshakeType.ClientHello),
    version: z.literal(SECURE_CHANNEL_VERSION),
    message: base64UrlNoiseMessage48,
  })
  .strict();

/** Validates a server handshake response and its encoded cryptographic fields. */
export const ServerHelloSchema = z
  .object({
    type: z.literal(SecureChannelHandshakeType.ServerHello),
    version: z.literal(SECURE_CHANNEL_VERSION),
    message: base64UrlNoiseMessage48,
  })
  .strict();

/** Validates one serialized secretstream record before authentication. */
export const EncryptedRecordSchema = z
  .object({
    header: base64UrlSecretstreamHeader24.optional(),
    ciphertext: base64UrlCiphertext,
  })
  .strict();
