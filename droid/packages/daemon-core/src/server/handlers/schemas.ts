import { z } from 'zod';

import {
  AutomationCreatedBySchema,
  AutomationTemplateId,
} from '@factory/common/automations';
import {
  LocallyPersistedContentBlockSchema,
  SessionListingMessageEventSchema,
} from '@factory/common/session';

import type { ProviderPullRequest } from './types';

/**
 * A GET /api/v0/automations answer as the daemon's automation list reads
 * it. Entries are read one at a time with `BackendAutomationListEntrySchema`,
 * so one unreadable entry never fails the list.
 */
export const BackendAutomationListResponseSchema = z.object({
  automations: z.array(z.unknown()),
});

/**
 * The fields the daemon's automation list reads from one GET
 * /api/v0/automations entry. Factory or a customer deployment's Prem answers
 * on a version this daemon does not control, so values stay as loose as the
 * daemon's own list entry, an unknown template reads as none, and the nulls
 * Firestore stores for cleared fields are accepted; an entry with any other
 * unreadable field is skipped.
 */
export const BackendAutomationListEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  prompt: z.string().nullish(),
  status: z.string(),
  schedule: z.string().nullish(),
  model: z.string().nullish(),
  reasoningEffort: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  computerId: z.string().nullish(),
  executionTemplateId: z.string().nullish(),
  executionTemplateName: z.string().nullish(),
  templateId: z.nativeEnum(AutomationTemplateId).optional().catch(undefined),
  privacyLevel: z.string().nullish(),
  triggerConfig: z.object({ sessionPrivacy: z.string().nullish() }).nullish(),
  targetSessionId: z.string().nullish(),
  createdBy: AutomationCreatedBySchema.nullish(),
  lastRunAt: z.string().nullish(),
  lastRunStatus: z.string().nullish(),
  machineId: z.string().nullish(),
  hostId: z.string().nullish(),
  setupState: z.string().nullish(),
});

type PullRequestLookupListSchema = z.ZodType<
  ProviderPullRequest[],
  z.ZodTypeDef,
  unknown
>;

/**
 * A request's head commit. It reaches git as a revision argument, so anything
 * but a full object name is dropped rather than passed along.
 */
const HeadShaSchema = z
  .string()
  .regex(/^[\da-f]{40}$/i)
  .optional()
  .catch(undefined);

/**
 * What `gh pr list` answers with, an array of requests. A single `gh pr view`
 * answer is parsed as a one-element list.
 */
export const GitHubPullRequestListSchema: PullRequestLookupListSchema = z.array(
  z
    .object({
      state: z.string(),
      title: z.string().optional(),
      url: z.string().optional(),
      isDraft: z.boolean().optional(),
      baseRefName: z.string().optional(),
      headRefOid: HeadShaSchema,
    })
    .transform(({ state, title, url, isDraft, baseRefName, headRefOid }) => ({
      state,
      title,
      url,
      ...(isDraft !== undefined ? { draft: isDraft } : {}),
      baseBranch: baseRefName,
      ...(headRefOid ? { headSha: headRefOid } : {}),
    }))
);

/** What `glab mr list` answers with; a `glab mr view` answer likewise. */
export const GitLabMergeRequestListSchema: PullRequestLookupListSchema =
  z.array(
    z
      .object({
        state: z.string(),
        title: z.string().optional(),
        web_url: z.string().optional(),
        draft: z.boolean().optional(),
        target_branch: z.string().optional(),
        sha: HeadShaSchema,
      })
      .transform(
        ({
          state,
          title,
          web_url: url,
          draft,
          target_branch: baseBranch,
          sha,
        }) => ({
          state,
          title,
          url,
          ...(draft !== undefined ? { draft } : {}),
          baseBranch,
          ...(sha ? { headSha: sha } : {}),
        })
      )
  );

/**
 * A message row the new session's CLI can write, load, and append after:
 * every block parses as a persisted block, and a `seq` the next append
 * counts up from stays a safe integer.
 */
export const ImportableMessageEventSchema =
  SessionListingMessageEventSchema.extend({
    id: z.string(),
    seq: z.number().int().nonnegative().safe().optional(),
    message: SessionListingMessageEventSchema.shape.message.extend({
      content: z.union([
        z.string(),
        z.array(LocallyPersistedContentBlockSchema),
      ]),
    }),
  });

/**
 * One event of a history a new session can start with: a message row, or any
 * other typed event, which passes through as written so a newer client's
 * events survive. The session_start header is the new session's own.
 */
export const ImportableHistoryEventSchema = z.union([
  ImportableMessageEventSchema,
  z
    .object({
      type: z
        .string()
        .refine((type) => type !== 'message' && type !== 'session_start'),
    })
    .passthrough(),
]);

export const JsonObjectSchema = z.record(z.unknown());

/**
 * The checkout a session recorded, read from settings the deletion inventory
 * cannot otherwise use.
 */
export const SalvagedWorktreePathSchema = z.object({
  worktree: z.object({ path: z.string() }),
});

/**
 * The directories a summary names, read from one the summary schema rejects:
 * another client version may load it, and where it runs is all a worktree
 * reference needs.
 */
export const InventorySummarySchema = z.object({
  cwd: z.string().optional().catch(undefined),
  lastCwd: z.string().optional().catch(undefined),
});
