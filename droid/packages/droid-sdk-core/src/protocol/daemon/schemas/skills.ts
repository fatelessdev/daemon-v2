import z from 'zod';

import {
  EditableSkillSettingsLevelSchema,
  ListSkillsRequestParamsSchema,
  SkillInfoSchema,
} from '../../droid';
import { JsonRpcBaseRequestSchema } from '../../shared';
import { filterInvalidArrayEntries } from '../../shared/schemas';
import { DaemonDroidMethod } from './enums';

// LIST_SKILLS - get all available skills for a session
const DaemonListSkillsRequestParamsSchema =
  ListSkillsRequestParamsSchema.extend({
    sessionId: z.string(),
  });

export const DaemonListSkillsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.LIST_SKILLS),
  params: DaemonListSkillsRequestParamsSchema,
});

export const DaemonListSkillsResultSchema = z.object({
  skills: filterInvalidArrayEntries(SkillInfoSchema),
  projectAvailable: z.boolean().optional(),
});

export const DaemonSetSkillDisabledRequestParamsSchema = z.object({
  sessionId: z.string(),
  skillName: z.string(),
  disabled: z.boolean(),
  settingsLevel: EditableSkillSettingsLevelSchema.optional(),
});

export const DaemonSetSkillDisabledRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.SET_SKILL_DISABLED),
    params: DaemonSetSkillDisabledRequestParamsSchema,
  });

export const DaemonSetSkillDisabledResultSchema = z.object({
  success: z.boolean(),
});
