import { z } from 'zod';

import { MissionState } from '@factory/droid-sdk-core/protocol/droid';
import { SessionPlatform } from '@factory/droid-sdk-core/protocol/session';

import {
  BTW_FORK_PRIOR_EXCHANGE_ANSWER_MAX_CHARS,
  BTW_FORK_PRIOR_EXCHANGE_QUESTION_MAX_CHARS,
  BTW_FORK_PRIOR_EXCHANGES_MAX_COUNT,
} from './constants';
import { MissionAgentAttentionKind } from './enums';

import type { FirestoreSchemaWithId } from '../shared';
import type { FieldValue } from 'firebase-admin/firestore';

/** Optional stored sharing metadata; unknown rollout values fail closed. */
export const SharedSessionDataSchema = z.object({
  enabled: z.literal(true),
  creatorUserId: z.string(),
  // Preprocess fallbacks preserve OpenAPI projections, unlike ZodCatch.
  sync: z.preprocess(
    (value) => (value === 'on' ? 'on' : 'off'),
    z.enum(['on', 'off'])
  ),
  surface: z.preprocess(
    (value) =>
      typeof value === 'string' &&
      Object.values<string>(SessionPlatform).includes(value)
        ? value
        : undefined,
    z.nativeEnum(SessionPlatform).optional()
  ),
  // Unset means the surface's visibility is unknown. Readers must treat it
  // as private: only an explicit 'public' may allow joining via a link.
  surfaceVisibility: z.preprocess(
    (value) => (value === 'public' || value === 'private' ? value : undefined),
    z.enum(['public', 'private']).optional()
  ),
});

export type SharedSessionData = z.infer<typeof SharedSessionDataSchema>;

/** Backend-authored Prem membership contract, with UTC epoch-ms timestamps. */
export const SessionMemberSchema = z.object({
  sessionId: z.string(),
  userId: z.string(),
  role: z.enum(['creator', 'collaborator']),
  addedBy: z.enum(['start', 'thread', 'link']),
  addedAt: z.number(),
  // Active memberships use a null archive marker.
  archivedAt: z.number().nullable().optional(),
});

export type SessionMember = z.infer<typeof SessionMemberSchema>;

/** Frontend/API-safe mission artifact metadata. */
export const FactoryMissionArtifactMetadataSchema = z.object({
  state: z.nativeEnum(MissionState),
  title: z.string().optional(),
  workingDirectory: z.string().optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
  elapsedMs: z.number().optional(),
  completedFeatures: z.number().optional(),
  totalFeatures: z.number().optional(),
});

export type FactoryMissionArtifactMetadata = z.infer<
  typeof FactoryMissionArtifactMetadataSchema
>;

/**
 * A mission agent's pending approval or question, reported by its daemon
 * next to `droidStatus` and cleared whenever the status returns to Idle.
 * `since` is when the wait began (Unix ms).
 */
export const MissionAgentAttentionSchema = z
  .object({
    kind: z.nativeEnum(MissionAgentAttentionKind),
    since: z.number().int(),
  })
  .strict();

export type MissionAgentAttention = z.infer<typeof MissionAgentAttentionSchema>;

/**
 * A session's token usage rolled up with the Task subagents it delegated to,
 * as its daemon last synced it. Field names match the session settings'
 * `TokenUsage` so a summary is a valid `Partial<TokenUsage>`. Thinking tokens
 * are not priced and stay out. `factoryCredits` is omitted when the
 * organization hides billable usage.
 *
 * Clients read this in responses, so it carries no limits and strips keys it
 * does not know; the producer, `getSessionUsageSummary`, clamps the figures.
 */
export const SessionUsageSummarySchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheCreationTokens: z.number(),
  cacheReadTokens: z.number(),
  factoryCredits: z.number().optional(),
});

export type SessionUsageSummary = z.infer<typeof SessionUsageSummarySchema>;

/** Earlier side-chat exchanges a client passes to a new `btw-fork` session. */
export const BtwForkPriorExchangesSchema = z
  .array(
    z.object({
      question: z.string().max(BTW_FORK_PRIOR_EXCHANGE_QUESTION_MAX_CHARS),
      answer: z.string().max(BTW_FORK_PRIOR_EXCHANGE_ANSWER_MAX_CHARS),
    })
  )
  .max(BTW_FORK_PRIOR_EXCHANGES_MAX_COUNT);

export type BtwForkPriorExchange = z.infer<
  typeof BtwForkPriorExchangesSchema
>[number];

export type LocalProcess = {
  pid: number;
  exitCode: number | null;
  signal: string | null;
  executedCommand: string;
  combinedOutput: string;
  workingDirectory: string;
};

export interface FirestoreLocalProcess extends LocalProcess {
  createdAt: FieldValue;
  updatedAt: FieldValue;
}

export type FirestoreLocalProcessWithId =
  FirestoreSchemaWithId<FirestoreLocalProcess>;

export type FactoryLocalProcess = Omit<
  FirestoreLocalProcessWithId,
  'createdAt' | 'updatedAt'
> & {
  createdAt: number;
  updatedAt: number;
  id: string;
};
