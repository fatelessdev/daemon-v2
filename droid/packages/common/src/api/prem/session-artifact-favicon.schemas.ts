import { z } from 'zod';

import { SESSION_ARTIFACT_FAVICON_CONTENT_TYPES } from './constants';

// A DNS name or IPv4 literal, as `URL.hostname` gives it for an http(s) page.
const FAVICON_HOSTNAME_PATTERN =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Body of `POST /api/apps/cloud-sync/sessions/:sessionId/artifacts/favicon`.
 * The hostname rides in the body so it stays out of URLs and request logs.
 */
export const CloudSyncSessionArtifactFaviconRequestSchema = z.object({
  hostname: z
    .string()
    .max(253)
    .transform((value) => value.toLowerCase())
    .pipe(z.string().regex(FAVICON_HOSTNAME_PATTERN)),
});

/**
 * `icon` is absent when the site serves no usable icon. The server never
 * sends more than `SESSION_ARTIFACT_FAVICON_MAX_BYTES`. A `contentType` added
 * after this reader parses as absent, and an icon without one is not drawn.
 */
export const CloudSyncSessionArtifactFaviconResponseSchema = z.object({
  icon: z
    .object({
      contentType: z
        .enum(SESSION_ARTIFACT_FAVICON_CONTENT_TYPES)
        .optional()
        .catch(undefined),
      base64: z.string(),
    })
    .optional(),
});
