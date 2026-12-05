import z from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import { MAX_CUSTOM_CRITERION_REPOS } from '../../agentReadiness/constants';
import {
  CustomCriterionRepoTargeting,
  ReadinessCriterionScope,
  ReadinessLevel,
} from '../../agentReadiness/enums';
import { AgentReadinessReportUploadSchema } from '../../agentReadiness/schemas';
import { SessionPrivacyLevel } from '../../session/enums';
import {
  READINESS_REPORT_DELETE_MAX_REPOS,
  READINESS_REPORT_LIST_DEFAULT_LIMIT,
  READINESS_REPORT_LIST_MAX_LIMIT,
} from './constants';

/**
 * Zod schemas for agent readiness API endpoints
 */

/** New native Prem uploads require the source UUID; Global admission is unchanged. */
export const PremAgentReadinessReportUploadSchema = wireRole(
  AgentReadinessReportUploadSchema.extend({
    sessionId: z.string().uuid(),
  }),
  'write'
);

export const AgentReadinessReportListQuerySchema = z
  .object({
    repoId: z
      .string()
      .optional()
      .transform((value) => value || undefined),
    repoUrl: z
      .string()
      .optional()
      .transform((value) => value || undefined),
    limit: z.coerce
      .number()
      .int()
      .positive()
      .safe()
      .catch(READINESS_REPORT_LIST_DEFAULT_LIMIT)
      .transform((value) => Math.min(value, READINESS_REPORT_LIST_MAX_LIMIT)),
    startAfter: z
      .string()
      .optional()
      .transform((value) => value || undefined),
    createdAfter: z.coerce
      .number()
      .int()
      .positive()
      .safe()
      .refine((value) => Number.isFinite(new Date(value).getTime()))
      .optional()
      .catch(undefined),
    latestPerRepo: z
      .string()
      .optional()
      .transform((value) => value === 'true'),
    includeSessionCreatorAccess: z
      .string()
      .optional()
      .transform((value) => value !== 'false'),
  })
  .transform((value) => ({
    ...value,
    latestPerRepo: value.latestPerRepo && !value.repoId && !value.repoUrl,
  }));

const modelUsedSchema =
  AgentReadinessReportUploadSchema.shape.modelUsed.unwrap();

/**
 * Application milliseconds, never an ingest clock or a fabricated date. The
 * Date-range bound stays with ReadinessApplicationTimeSchema at interpretation.
 */
const readinessReadCreatedAtSchema = z.number().finite().nullable();

/** Read schemas carry no request limits and tolerate future optional metadata. */
export const AgentReadinessReportResponseSchema = z.object({
  reportId: z.string(),
  // Historical application time can be absent/invalid; ingest time is not it.
  createdAt: readinessReadCreatedAtSchema,
  sourceSessionId: z.string().nullish(),
  ownerUserId: z.string().optional(),
  repoId: z.string().optional(),
  repoUrl: z.string().optional(),
  // Do not reuse upload preprocessing: reads must not discard empty map keys.
  report: z.record(
    z.object({
      numerator: z.number().nullable(),
      denominator: z.number(),
      rationale: z.string(),
    })
  ),
  apps: z.record(z.object({ description: z.string() })).optional(),
  commitHash: z.string().optional(),
  branch: z.string().optional(),
  hasLocalChanges: z.boolean().optional(),
  hasNonRemoteCommits: z.boolean().optional(),
  modelUsed: modelUsedSchema
    .extend({
      reasoningEffort: z.string().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  droidVersion: z.string().optional(),
  privacyLevel: z.string().optional(),
  isRepoCoveredByOrgIntegration: z.boolean().optional(),
  canUpdatePrivacy: z.boolean().optional(),
});

export const AgentReadinessReportListResponseSchema = z.object({
  reports: z.array(AgentReadinessReportResponseSchema),
  nextStartAfter: z.string().optional(),
});

export const AgentReadinessReportUploadResponseSchema = z.object({
  success: z.boolean(),
  reportId: z.string(),
  message: z.string(),
});

export const AgentReadinessSummaryQuerySchema = z.object({
  includeSessionCreatorAccess: z
    .string()
    .optional()
    .transform((value) => value !== 'false'),
});

/** Open read values retain compatibility with future levels and categories. */
export const AgentReadinessSummaryResponseSchema = z.object({
  repos: z.array(
    z.object({
      reportId: z.string(),
      repoUrl: z.string(),
      createdAt: readinessReadCreatedAtSchema,
      level: z.number(),
      progressPercent: z.number(),
      checksPassed: z.number(),
      checksTotal: z.number(),
      categoryPassRates: z.record(z.string(), z.number()),
      missionPassRate: z.number().optional(),
    })
  ),
});

export const UpdateAgentReadinessReportPrivacyRequestSchema = wireRole(
  z.object({ privacyLevel: z.nativeEnum(SessionPrivacyLevel) }),
  'write'
);

export const UpdateAgentReadinessReportPrivacyResponseSchema = z.object({
  success: z.literal(true),
});

/**
 * Schema for /api/organization/agent-readiness-reports/prompt endpoint response
 *
 * Returns the expanded agent readiness evaluation prompt for a workspace.
 * Used by frontend after creating a sandbox via the standard sandbox/create endpoint.
 */
export const AgentReadinessPromptResponseSchema = z.object({
  prompt: z.string(),
  repoUrl: z.string(),
});

/**
 * Schema for a repo's tags (used in request, response, and Firestore validation)
 */
export const RepoTagsItemSchema = z.object({
  repoUrl: z.string().min(1, 'repoUrl is required'),
  tags: z.array(z.string()),
});

/**
 * Schema for /api/organization/agent-readiness-reports/delete POST request.
 * Deletes every existing readiness report for the given repositories.
 */
export const DeleteReadinessReportsRequestSchema = z.object({
  repoUrls: z
    .array(z.string().trim().min(1, 'repoUrl is required').max(2048))
    .min(1, 'At least one repoUrl is required')
    .max(
      READINESS_REPORT_DELETE_MAX_REPOS,
      `At most ${READINESS_REPORT_DELETE_MAX_REPOS} repositories can be deleted at once`
    ),
});

/**
 * Schema for /api/organization/agent-readiness-reports/delete POST response
 */
export const DeleteReadinessReportsResponseSchema = z.object({
  success: z.literal(true),
});

/**
 * User-editable fields of an org-defined custom readiness criterion.
 * Request body for POST and PUT
 * /api/organization/agent-readiness-reports/custom-criteria[/:criterionId].
 * The criterion ID is derived server-side from the name on create.
 * Omitted targeting fields default to enabled for all repositories on create
 * and keep their stored values on update.
 */
export const CustomReadinessCriterionInputSchema = z
  .object({
    name: z.string().trim().min(1, 'name is required').max(100),
    description: z.string().trim().min(1, 'description is required').max(500),
    level: z.nativeEnum(ReadinessLevel),
    scope: z.nativeEnum(ReadinessCriterionScope),
    instructions: z
      .string()
      .trim()
      .min(1, 'instructions are required')
      .max(4000),
    isSkippable: z.boolean().optional(),
    enabled: z.boolean().optional(),
    repoTargeting: z.nativeEnum(CustomCriterionRepoTargeting).optional(),
    repoUrls: z
      .array(z.string().trim().min(1, 'repoUrl is required').max(2048))
      .max(
        MAX_CUSTOM_CRITERION_REPOS,
        `At most ${MAX_CUSTOM_CRITERION_REPOS} repositories can be selected`
      )
      .optional(),
  })
  .superRefine((input, ctx) => {
    if (
      input.repoTargeting ===
        CustomCriterionRepoTargeting.SelectedRepositories &&
      (input.repoUrls?.length ?? 0) === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['repoUrls'],
        message: 'Select at least one repository',
      });
    }
  });

/**
 * The existing custom-criteria DTO, without request limits or closed read
 * enums. Newer stored definitions must remain readable by older peers.
 */
export const CustomReadinessCriterionResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  level: z.number(),
  scope: z.string(),
  instructions: z.string(),
  isSkippable: z.boolean().optional(),
  enabled: z.boolean(),
  repoTargeting: z.string(),
  repoUrls: z.array(z.string()),
  createdAt: z.number(),
  updatedAt: z.number(),
  createdBy: z.string().optional(),
});

/** Existing GET collection response. Disabled criteria remain in the list. */
export const ListCustomReadinessCriteriaResponseSchema = z.object({
  criteria: z.array(CustomReadinessCriterionResponseSchema),
});

/** Existing POST/PUT response; producers return true without narrowing the wire. */
export const UpsertCustomReadinessCriterionResponseSchema = z.object({
  success: z.boolean(),
  criterion: CustomReadinessCriterionResponseSchema,
});

/** Existing DELETE response. */
export const DeleteCustomReadinessCriterionResponseSchema = z.object({
  success: z.boolean(),
});
