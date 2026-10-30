import { z } from 'zod';

import {
  AutomationCreatedBySchema,
  AutomationTemplateId,
} from '@factory/common/automations';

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
    })
    .transform(({ state, title, url, isDraft, baseRefName }) => ({
      state,
      title,
      url,
      ...(isDraft !== undefined ? { draft: isDraft } : {}),
      baseBranch: baseRefName,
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
      })
      .transform(
        ({ state, title, web_url: url, draft, target_branch: baseBranch }) => ({
          state,
          title,
          url,
          ...(draft !== undefined ? { draft } : {}),
          baseBranch,
        })
      )
  );
