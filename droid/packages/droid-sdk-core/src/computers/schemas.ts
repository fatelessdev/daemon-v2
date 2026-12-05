import { blake2b } from '@noble/hashes/blake2b';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';

import { HostIdSchema } from '../protocol/host';
import { tolerantPinnedOptional } from '../protocol/shared/schemas';
import {
  ComputerProviderStatus,
  ComputerSource,
  ComputerStatus,
  DiskBand,
} from './enums';

/**
 * Internal-only shape of a single provisioning step. Used by backend
 * code to track progress; intentionally NOT included on `ComputerSchema`
 * so the wire surface stays minimal and forward-compatible. Wizard
 * progress is surfaced via `currentProvisioningStep` (the in-flight
 * step object) only — the frontend interpolates a percent locally
 * using the shared `PROVISIONING_STEP_*` constants.
 */
export const ProvisioningStepSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  error: z.string().optional(),
  startedAt: z
    .number()
    .optional()
    .describe('Unix timestamp, in milliseconds, when the step started.'),
  completedAt: z
    .number()
    .optional()
    .describe('Unix timestamp, in milliseconds, when the step finished.'),
  installSessionId: z.string().optional(),
});

const CANONICAL_IDENTITY_PUBLIC_KEY = /^[A-Za-z0-9+/]{43}=$/;

const ComputerIdentityFields = {
  publicKey: z.string().regex(CANONICAL_IDENTITY_PUBLIC_KEY),
  /** Lowercase BLAKE2b-128 fingerprint of the public key bytes. */
  keyId: z.string().regex(/^[0-9a-f]{32}$/),
  algorithm: z.literal('X25519'),
};

function hasMatchingIdentityFingerprint({
  publicKey,
  keyId,
}: {
  publicKey: string;
  keyId: string;
}): boolean {
  if (!CANONICAL_IDENTITY_PUBLIC_KEY.test(publicKey)) return false;
  const bytes = Uint8Array.from(atob(publicKey), (char) => char.charCodeAt(0));
  return (
    bytes.length === 32 &&
    btoa(String.fromCharCode(...bytes)) === publicKey &&
    bytesToHex(blake2b(bytes, { dkLen: 16 })) === keyId
  );
}

const identityFingerprintError = {
  path: ['keyId'],
  message: 'Identity fingerprint does not match public key.',
};

/**
 * Public computer identity pinned by clients for Noise NK handshakes.
 * The X25519 public key is encoded as canonical standard Base64 (32 bytes).
 */
export const ComputerIdentitySchema = z
  .object({
    ...ComputerIdentityFields,
    updatedAt: z
      .number()
      .describe(
        'Unix timestamp, in milliseconds, when the backend published this identity.'
      ),
  })
  .strict()
  .refine(hasMatchingIdentityFingerprint, identityFingerprintError);

/**
 * Client payload for publishing or rotating a computer identity.
 * The backend assigns the publication timestamp.
 */
export const ComputerIdentityUpdateSchema = z
  .object(ComputerIdentityFields)
  .strict()
  .refine(hasMatchingIdentityFingerprint, identityFingerprintError);

/**
 * One `statfs` reading of the filesystem a daemon writes to. Inodes are
 * reported because a `node_modules`-heavy workload exhausts them while bytes
 * remain free. A filesystem reports 0 total of a resource it does not account,
 * such as inodes on btrfs.
 */
export const DiskSampleSchema = z.object({
  availBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  availInodes: z.number().int().nonnegative(),
  totalInodes: z.number().int().nonnegative(),
});

/**
 * A disk sample and the band its daemon derived from it. The daemon is the one
 * band authority: it samples far more often than it heartbeats, and the band's
 * hysteresis depends on every sample, so no reader re-derives it.
 */
export const DiskReportSchema = DiskSampleSchema.extend({
  band: z.nativeEnum(DiskBand),
});

/** The disk report from a computer's latest heartbeat, as stored. */
export const ComputerDiskSchema = DiskReportSchema.extend({
  sampledAt: z
    .number()
    .describe(
      'Unix timestamp, in milliseconds, when the backend received this report.'
    ),
});

/**
 * A stored or returned size. No upper bounds or refinements, so a size a newer
 * writer accepts still reads; requests use `ComputerResourcesRequestSchema`.
 */
export const ComputerResourcesSchema = z.object({
  cpuMillis: z.number().positive().optional().describe('CPU in millicores.'),
  memoryMiB: z.number().positive().optional().describe('Memory in MiB.'),
  diskGiB: z.number().positive().optional().describe('Disk in GiB.'),
});

export const ComputerSchema = z.object({
  id: z.string(),
  hostId: HostIdSchema.optional(),
  name: z.string(),
  /**
   * Whether the Computer appears in normal discovery surfaces. Missing means
   * listed for compatibility with Computers created before this field.
   */
  isListed: z.boolean().optional(),
  /**
   * Typed as `z.string()` (not the enum) so experimental managed providers
   * can appear and later disappear without breaking the public API contract.
   * `byom` and `e2b` are the stable values.
   */
  providerType: z
    .string()
    .describe("Compute provider backing this computer, e.g. 'byom' or 'e2b'."),
  status: z.nativeEnum(ComputerStatus).optional(),
  /**
   * Last known sandbox lifecycle state, so clients can skip dialing a paused
   * or terminated computer. Null for BYOM computers, which report no
   * lifecycle; absent from older servers or for values this reader does not know.
   */
  providerStatus: tolerantPinnedOptional(
    z.nativeEnum(ComputerProviderStatus).nullable().optional()
  ).describe(
    'Last known sandbox lifecycle state; null for BYOM computers. More states may be added, so treat a value you do not know as unknown.'
  ),
  /**
   * Epoch ms of the daemon's last heartbeat, which managed lifecycle events
   * can also advance. Absent when none is recorded, from servers that do not
   * track heartbeats, and from older servers.
   */
  lastSeenAt: z
    .number()
    .nonnegative()
    .optional()
    .describe(
      "Epoch milliseconds of this computer's last daemon heartbeat. Managed lifecycle events, such as a sandbox starting or pausing, can also advance it, so a recent value alone does not mean the daemon is running. Absent when none is recorded."
    ),
  /**
   * Absent when no daemon has reported a sample, or when the band is one this
   * reader does not know; either way the disk state is unknown, never ok.
   */
  disk: tolerantPinnedOptional(ComputerDiskSchema.optional()),
  createdAt: z
    .number()
    .describe(
      'Unix timestamp, in milliseconds, when the computer was created.'
    ),
  provisioningSteps: z.array(ProvisioningStepSchema).optional(),
  relayClientUrl: z.string().url().optional(),
  relayAgentUrl: z.string().url().optional(),
  /** Published identity clients use to authenticate this computer. */
  computerIdentity: ComputerIdentitySchema.optional(),
  remoteUser: z.string().optional(),
  /**
   * Absolute working directories of the repos this computer cloned during
   * provisioning (managed providers only), in clone order. Surfaced so the
   * new-session "Projects" dropdown can pre-fill the cloned repos before any
   * session has run on the computer. Optional/absent when nothing was cloned.
   */
  clonedRepoDirectories: z.array(z.string()).optional(),
  /** Absent → human-owned. Typed as `z.string()` so pinned older clients tolerate future principal-kind additions. */
  ownerPrincipalKind: z.string().optional(),
  ownerId: z.string().optional(),
  /** Whether the caller may restart this Computer. Absent reads as false. */
  viewerCanRestart: z.boolean().optional(),
  /**
   * Provenance for Computers created from another source. Absent means the
   * Computer was created from scratch.
   */
  computerSource: z
    .discriminatedUnion('kind', [
      z.object({
        kind: z.literal(ComputerSource.Template),
        templateId: z.string().min(1),
      }),
      z.object({
        kind: z.literal(ComputerSource.ExecutionTemplate),
        templateId: z.string().min(1),
      }),
      z.object({
        kind: z.literal(ComputerSource.Computer),
        computerId: z.string().min(1),
      }),
    ])
    .optional(),
  effectiveResources: tolerantPinnedOptional(
    ComputerResourcesSchema.optional()
  ).describe(
    'Exact resources the computer was created with: CPU, memory, and disk when recorded. Absent for computers created before sizes were recorded.'
  ),
});

/**
 * SDK response reads tolerate future lifecycle/provenance values without
 * treating them as ready or owned. Keep canonical/common readers unchanged.
 * Identity extensions remain subject to the same cryptographic validation.
 */
export const ComputerReadSchema = ComputerSchema.extend({
  status: ComputerSchema.shape.status.catch(undefined),
  computerSource: ComputerSchema.shape.computerSource.catch(undefined),
  computerIdentity: ComputerIdentitySchema.innerType()
    .strip()
    .refine(hasMatchingIdentityFingerprint, identityFingerprintError)
    .nullish()
    .transform((identity) => identity ?? undefined),
});

const RELAY_COMPUTER_ROUTE_SUFFIX = /\/v0\/computer\/[^/]+\/[^/]+\/?$/;

/**
 * The WebSocket URL of a computer's Relay tunnel to `port`. `relayUrl` is
 * either the Relay base, which may carry a path prefix such as `/relay` behind
 * a shared load balancer, or a computer's full `relayClientUrl`; the prefix
 * is kept and any computer route replaced.
 */
export function relayComputerTunnelUrl({
  relayUrl,
  computerId,
  port,
}: {
  relayUrl: string;
  computerId: string;
  port: number;
}): string {
  const url = new URL(relayUrl.replace(/^http/, 'ws'));
  const prefix = url.pathname
    .replace(RELAY_COMPUTER_ROUTE_SUFFIX, '')
    .replace(/\/+$/, '');
  url.pathname = `${prefix}/v0/computer/${encodeURIComponent(computerId)}/tunnel`;
  url.search = '';
  url.hash = '';
  url.searchParams.set('port', String(port));
  return url.toString();
}

/** Size for a new computer: a named preset, or exact values on compute that accepts them. */
export const ComputerResourcesRequestSchema = z
  .object({
    preset: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe(
        'Size preset, such as `small`, `medium`, or `large` on Factory-managed compute, or an operator preset on OpenCompute.'
      ),
    cpuMillis: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Exact CPU in millicores. Not allowed with `preset`.'),
    memoryMiB: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Exact memory in MiB. Not allowed with `preset`.'),
    diskGiB: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Exact disk in GiB. Not allowed with `preset`.'),
  })
  .superRefine((val, ctx) => {
    const hasExact =
      val.cpuMillis !== undefined ||
      val.memoryMiB !== undefined ||
      val.diskGiB !== undefined;
    if (val.preset !== undefined && hasExact) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['preset'],
        message: 'Use either preset or exact resources, not both.',
      });
    }
    if (val.preset === undefined && !hasExact) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Specify a preset or exact resources.',
      });
    } else if (
      val.preset === undefined &&
      (val.cpuMillis === undefined || val.memoryMiB === undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Exact resources need both cpuMillis and memoryMiB.',
      });
    }
  });
