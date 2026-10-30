import { z } from 'zod';

import { ComputerScmCredentialsResponseSchema } from '@factory/common/api/v0/computers';

const GitIdentitySchema =
  ComputerScmCredentialsResponseSchema.shape.gitIdentity.unwrap();

/**
 * Ownership is recorded per written entry (a hash of it, never the token), so
 * a user's own entry for a host Factory also manages is never mistaken for
 * Factory's.
 */
export const OwnedStateSchema = z
  .object({
    version: z.union([z.literal(2), z.literal(3), z.literal(4)]),
    gitCredentialStoreEntries: z.array(z.string()).default([]),
    ghEntries: z.array(z.string()).default([]),
    /** Full host identity for each fingerprint-owned native gh token. */
    ghEntryHosts: z.record(z.string()).optional(),
    ghHostEnvironmentEntries: z.array(z.string()).default([]),
    /** Legacy recovery hint for journals written before per-entry identities. */
    pendingGhHost: z.string().optional(),
    glabEntries: z.array(z.string()).default([]),
    gitIdentity: GitIdentitySchema.optional(),
    /**
     * Identity claimed before it is written, so a write that fails partway
     * leaves both fields recognizable as Factory's on the next sync.
     */
    pendingGitIdentity: GitIdentitySchema.optional(),
    /** Earlier partial writes still present while another identity is pending. */
    pendingGitIdentities: z.array(GitIdentitySchema).optional(),
    /**
     * Non-secret snapshots claimed before switching the host include. Exact
     * rendered contents establish ownership, including an interrupted write.
     * v4 stops older daemons from reordering includes or losing this journal.
     */
    gitHostConfigs: z
      .array(
        z.object({
          identities:
            ComputerScmCredentialsResponseSchema.shape.gitHostIdentities.unwrap(),
          aliases:
            ComputerScmCredentialsResponseSchema.shape.instanceAliasRewrites.unwrap(),
        })
      )
      .optional(),
    /**
     * Host-level ownership carried over from a v1 state until the target it
     * belongs to has been reconciled into per-entry ownership.
     */
    legacyHosts: z
      .object({
        gitCredentialStoreEntries: z.array(z.string()).default([]),
        ghEntries: z.array(z.string()).default([]),
        glabEntries: z.array(z.string()).default([]),
      })
      .optional(),
  })
  .passthrough();
export type OwnedState = z.infer<typeof OwnedStateSchema>;

/** Host-level ownership written by earlier daemons; honored for one sync. */
export const LegacyOwnedStateSchema = z.object({
  version: z.literal(1),
  gitCredentialStoreHosts: z.array(z.string()).default([]),
  ghHosts: z.array(z.string()).default([]),
  glabHosts: z.array(z.string()).default([]),
  gitIdentity: GitIdentitySchema.optional(),
});
