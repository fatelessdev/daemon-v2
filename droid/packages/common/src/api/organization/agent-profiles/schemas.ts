import { z } from 'zod';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

import {
  AGENT_PROFILE_NAME_MAX_LENGTH,
  AGENT_PROFILE_CUSTOM_INSTRUCTIONS_MAX_LENGTH,
  AGENT_PROFILE_PARALLEL_LIMIT_MAX,
  AGENT_PROFILE_PLUGINS_MAX,
} from './constants';
import { AgentProfileMachineType } from './enums';
import { MarketplacePluginIdSchema } from '../../../settings/schema';
import { SandboxEnvironmentSelectorAliasConstraintSchema } from '../../v0/environments/schemas';

/**
 * Admin-submitted agent profile. Unknown future keys are stripped; that the identity is a live service account is enforced
 * separately by the route handler (it requires a Firestore lookup, not a
 * shape check).
 */
const AgentProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(AGENT_PROFILE_NAME_MAX_LENGTH),
    serviceAccountId: z.string().trim().min(1),
    instructions: z
      .string()
      .trim()
      .max(AGENT_PROFILE_CUSTOM_INSTRUCTIONS_MAX_LENGTH)
      .nullish(),
    model: z.string().trim().min(1).nullish(),
    reasoningEffort: z.nativeEnum(ReasoningEffort).nullish(),
    // Optional: the runtime falls back to
    // AGENT_PROFILE_DEFAULT_PARALLEL_LIMIT when the stored config omits it.
    parallelWorkerLimit: z
      .number()
      .int()
      .min(1)
      .max(AGENT_PROFILE_PARALLEL_LIMIT_MAX)
      .optional(),
    machineType: z.nativeEnum(AgentProfileMachineType).optional(),
    templateId: z.string().trim().min(1).nullish(),
    environmentId: z.string().trim().min(1).nullish(),
    // Accepted and dropped: clients built before the pool was derived
    // server-side still send it on every save.
    computerPool: z.array(z.unknown()).optional(),
    // Optional so clients predating the field keep saving; absent reads as
    // no plugins.
    pluginIds: z
      .array(MarketplacePluginIdSchema)
      .max(AGENT_PROFILE_PLUGINS_MAX)
      .refine((pluginIds) => new Set(pluginIds).size === pluginIds.length, {
        message: 'Plugin ids must be unique',
      })
      .optional(),
  })
  .strip()
  .transform(
    ({ computerPool: _computerPool, templateId, ...config }, context) => {
      const aliases = SandboxEnvironmentSelectorAliasConstraintSchema.safeParse(
        {
          canonical: config.environmentId,
          legacy: templateId,
          legacyField: 'templateId',
        }
      );
      if (!aliases.success)
        for (const issue of aliases.error.issues) context.addIssue(issue);
      const environmentId =
        config.environmentId !== undefined ? config.environmentId : templateId;
      return {
        ...config,
        ...(environmentId !== undefined ? { environmentId } : {}),
      };
    }
  );

/**
 * Request body schema for
 * `PUT /api/organization/agent-profiles/{profileId}`.
 */
export const UpdateAgentProfileRequestSchema = z
  .object({
    config: AgentProfileSchema,
  })
  .strip();
