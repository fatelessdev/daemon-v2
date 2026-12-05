import { z } from 'zod';

import { SharedFolderOffReason } from '@/services/space-sync/enums';

export const AttachmentSchema = z.object({
  spaceId: z.string(),
  agentSessionId: z.string(),
  attachedAt: z.string(),
  /** Context API host override chosen at attach time. */
  baseUrl: z.string().optional(),
  /** Set when the session's own transcript is published to the space. */
  transcript: z
    .object({
      path: z.string(),
      parentSessionId: z.string().optional(),
    })
    .optional(),
  /** Set when the attachment was made for a Missions 2.0 mission. */
  mission: z.object({ ownerSessionId: z.string() }).optional(),
});
export type SpaceAttachment = z.infer<typeof AttachmentSchema>;

/** One document in the local copy's `.sync/docs.json`. */
const DocEntrySchema = z.object({
  documentId: z.string(),
  version: z.string(),
  hash: z.string(),
  /** Size and mtime after the last write; any other value means tampering. */
  size: z.number(),
  mtimeMs: z.number(),
  /** Set for an image, PDF or ZIP, whose local file holds its raw bytes. */
  contentType: z.string().optional(),
});
export type DocEntry = z.infer<typeof DocEntrySchema>;

/** A document version whose file did not match its recorded size and SHA-256. */
const UnreadableFileSchema = z.object({
  documentId: z.string(),
  version: z.string(),
  /** Failed downloads of this version so far. */
  attempts: z.number().int().positive().optional(),
  /** When to download it again, in ms since the epoch; absent from older CLIs, which never retried. */
  retryAt: z.number().optional(),
});

/** `.sync/docs.json`: which version of each document the copy holds. */
export const DocManifestSchema = z.object({
  version: z.literal(1),
  documents: z.record(DocEntrySchema),
  /**
   * Images, PDFs and ZIPs, by path, whose download failed its size or SHA-256
   * check. Sync waits before downloading that version again, longer after
   * each failure, instead of downloading it every pass.
   */
  unreadable: z.record(UnreadableFileSchema).optional(),
});
export type DocManifest = z.infer<typeof DocManifestSchema>;

const MirroredSessionSchema = z.object({
  syncedSequence: z.string(),
  /** Size and mtime after the last sync; any other value means tampering. */
  size: z.number(),
  mtimeMs: z.number(),
});

/** `.sync/sessions.json`: how far each transcript copy is synced. */
export const MirrorStateSchema = z.object({
  version: z.literal(1),
  sessions: z.record(MirroredSessionSchema),
});
export type MirrorState = z.infer<typeof MirrorStateSchema>;

/** `.sync/revoked.json`: the server refused the space because shared folders are off. */
export const RevokedSpaceSchema = z.object({
  reason: z.enum([
    SharedFolderOffReason.OrgSetting,
    SharedFolderOffReason.Compliance,
  ]),
});
