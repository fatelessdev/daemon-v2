import { z } from 'zod';

import {
  PremAuthExchangeRequestSchema,
  PremAuthExchangeResponseSchema,
  PremOrganizationGrantSchema,
  PremWhoamiResponseSchema,
} from '@factory/common/api/prem';

// Persisted records retain additive metadata during read-modify-write. A fresh
// exchange/refresh still replaces credentials with the parsed server response.
const savedGrantSchema = PremOrganizationGrantSchema.passthrough();
const savedIdentitySchema = PremWhoamiResponseSchema.extend({
  activeOrganization: savedGrantSchema.optional(),
  organizationGrants: z.array(savedGrantSchema).min(1),
}).passthrough();

/** The current refresh secret stays encrypted until its replacement is saved. */
export const PremCredentialsSchema = PremAuthExchangeResponseSchema.extend({
  origin: z.string().url(),
  refreshToken: PremAuthExchangeResponseSchema.shape.refreshToken.nullable(),
  identity: savedIdentitySchema,
  activeOrganizationId: PremOrganizationGrantSchema.shape.organizationId
    .nullish()
    .transform((organizationId) => organizationId ?? undefined),
}).passthrough();

export type PremCredentials = z.infer<typeof PremCredentialsSchema>;

/** Broker-safe metadata from one credential record; no durable refresh secret. */
export const PremAuthSnapshotSchema = PremCredentialsSchema.omit({
  refreshToken: true,
})
  .extend({ identity: PremWhoamiResponseSchema })
  .strip();

export type PremAuthSnapshot = z.infer<typeof PremAuthSnapshotSchema>;

export const PremCredentialRecordSchema = z
  .object({
    revision: z.string().uuid(),
    credentials: PremCredentialsSchema.nullable(),
  })
  .passthrough();

/** One ciphertext record, with a pinned key backend and no credential fallback. */
export const PremCredentialEnvelopeSchema = z
  .object({
    version: z.literal(1),
    backend: z.enum(['keyfile', 'keyring', 'security-cli']),
    ciphertext: z.string().min(1),
  })
  .passthrough();

export type PremCredentialEnvelope = z.infer<
  typeof PremCredentialEnvelopeSchema
>;

export const PremDeviceResponseSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().url(),
  verification_uri_complete: z.string().url().optional(),
  expires_in: z.number().int().positive().max(86_400),
  interval: z.number().int().positive().max(86_400).optional(),
});

export const PremDeviceTokenResponseSchema = z.object({
  id_token: PremAuthExchangeRequestSchema.shape.idToken.optional(),
  error: z.string().optional(),
});
