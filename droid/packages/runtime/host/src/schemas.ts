import { z } from 'zod';

const CanonicalX25519KeySchema = z
  .string()
  .regex(/^[A-Za-z0-9+/]{43}=$/)
  .refine((value) => Buffer.from(value, 'base64').toString('base64') === value);

/**
 * Versioned on-disk X25519 computer identity.
 * The private key is sensitive and must never be logged or returned by an API.
 */
export const PersistedComputerIdentitySchema = z
  .object({
    /** Persistence format version, independent of the handshake version. */
    schemaVersion: z.literal(1),
    /** Canonical Base64 encoding of the 32-byte X25519 public key. */
    publicKey: CanonicalX25519KeySchema,
    /** Canonical Base64 encoding of the 32-byte X25519 private key. */
    privateKey: CanonicalX25519KeySchema,
    /** Stable identifier published with the public key. */
    keyId: z.string().regex(/^[a-f0-9]{32}$/),
    /** Static DH algorithm used by this persisted key pair. */
    algorithm: z.literal('X25519'),
  })
  .strict();

/** Validated persisted computer identity with key bytes encoded as Base64. */
export type PersistedComputerIdentity = z.infer<
  typeof PersistedComputerIdentitySchema
>;
