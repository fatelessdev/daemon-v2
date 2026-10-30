import { z } from 'zod';

import {
  SESSION_ARTIFACT_EXTERNAL_ID_MAX_LENGTH,
  SESSION_ARTIFACT_ID_MAX_LENGTH,
  SESSION_ARTIFACT_TITLE_MAX_LENGTH,
  SESSION_ARTIFACT_URL_MAX_LENGTH,
  SESSION_ARTIFACTS_MAX,
} from './constants';
import {
  SessionArtifactAction,
  SessionArtifactKind,
  SessionArtifactProvider,
  SessionArtifactSource,
} from './enums';

/**
 * An externally addressable artifact a session acted on through an
 * integration (a pull request, an issue, a page), or that the user linked in
 * a message. Any other public web page is recorded as a `link` when the
 * session fetched it or the user linked it. `action` says what the session
 * did to it. URLs that only appeared in other tool output or in listings are
 * not recorded.
 */
export const SessionArtifactSchema = z
  .object({
    /**
     * Stable key derived from the artifact's identity (provider plus its
     * external id, falling back to the canonical URL), so the same artifact
     * reached through different URL spellings dedupes to one entry.
     */
    id: z.string().min(1).max(SESSION_ARTIFACT_ID_MAX_LENGTH),
    url: z.string().url().max(SESSION_ARTIFACT_URL_MAX_LENGTH),
    title: z.string().max(SESSION_ARTIFACT_TITLE_MAX_LENGTH).optional(),
    /** Provider-native identifier: `owner/repo#123`, `FAC-123`, `PROJ-9`, a Notion page id. */
    externalId: z
      .string()
      .max(SESSION_ARTIFACT_EXTERNAL_ID_MAX_LENGTH)
      .optional(),
    provider: z.nativeEnum(SessionArtifactProvider),
    kind: z.nativeEnum(SessionArtifactKind),
    /**
     * Records written before this field existed all describe creations, so
     * a missing value parses as `create`.
     */
    action: z
      .nativeEnum(SessionArtifactAction)
      .default(SessionArtifactAction.Create),
    source: z.nativeEnum(SessionArtifactSource),
    /** When the recorded `action` happened. */
    createdAt: z.string().datetime(),
    /** Tool call that performed `action` on the artifact, when `source` is `tool`. */
    toolCallId: z.string().optional(),
  })
  .strict();

export type SessionArtifact = z.infer<typeof SessionArtifactSchema>;

/**
 * Drops entries that fail validation instead of rejecting the whole list, so
 * a reader keeps every artifact it understands when a newer writer records an
 * action, source, provider, or kind it does not know yet.
 */
export const SessionArtifactsSchema = z.preprocess(
  (value) =>
    Array.isArray(value)
      ? value.filter((entry) => SessionArtifactSchema.safeParse(entry).success)
      : value,
  z.array(SessionArtifactSchema).max(SESSION_ARTIFACTS_MAX)
);
