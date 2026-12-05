import { z } from 'zod';

import { GeneralSettingsSchema } from '../settings/schema';
import { Sha256HexSchema } from '../shared/schemas';
import { BinaryReleaseUnavailableCode } from './enums';

/**
 * One downloadable update artifact; `url` resolves against the manifest URL
 * and `size` counts the artifact's own bytes.
 */
export const UpdateArtifactSchema = z.object({
  url: z.string(),
  /** Clients name cache files after it. */
  sha256: Sha256HexSchema,
  size: z.number().int().positive(),
});

/**
 * Per-release, per-target update manifest (`UPDATE_MANIFEST_FILE_NAME`).
 * `sha256` and `size` describe the binary every artifact decodes to.
 * `deltas` is keyed by the sha256 of the installed binary the delta applies to.
 */
export const UpdateManifestSchema = z.object({
  version: z.string(),
  sha256: Sha256HexSchema,
  size: z.number().int().positive(),
  full: UpdateArtifactSchema,
  deltas: z.record(Sha256HexSchema, UpdateArtifactSchema),
});

/**
 * Schema for a resolved binary download plan.
 * Contains a version and fully-qualified URLs for the binary and its checksum.
 * Used by both the backend API response and internal provisioning.
 * `checksumUrl` stays for older clients and provisioning; releases published
 * before update manifests existed have no `manifest`.
 */
export const BinaryDownloadPlanSchema = z.object({
  version: z.string(),
  binaryUrl: z.string(),
  checksumUrl: z.string(),
  manifest: UpdateManifestSchema.optional().catch(undefined),
});

/** A download-plan 503 body that says no release is published yet. */
export const BinaryReleaseUnavailableResponseSchema = z.object({
  code: z.nativeEnum(BinaryReleaseUnavailableCode),
});

/** A saved desktop automatic-update preference crossing the IPC bridge. */
export const DesktopAutoUpdateEnabledSchema =
  GeneralSettingsSchema.shape.desktopAutoUpdateEnabled.unwrap();

/** Request body of `updates:setAutoUpdateEnabled`. */
export const SetDesktopAutoUpdateEnabledRequestSchema = z.object({
  enabled: DesktopAutoUpdateEnabledSchema,
});
