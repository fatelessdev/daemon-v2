/**
 * Zod schemas for Execute-command permission rules. Kept apart from
 * `schemas.ts` so barrel importers of rule types do not drag the model
 * registry (`ModelID`) into their module graph.
 */

import { z } from 'zod';

import {
  BUILTIN_RULE_ID_PREFIX,
  PERMISSION_RULES_CONFIG_VERSION,
} from './constants';
import { PermissionRuleDecision } from './enums';

import type {
  PermissionRule,
  PermissionRuleMatch,
  PermissionRulePrefix,
  PermissionRuleToken,
  StrictPermissionRulesConfig,
} from './types';

const PermissionRuleTokenSchema: z.ZodType<PermissionRuleToken> = z.union([
  z.string().min(1),
  z.array(z.string().min(1)).nonempty(),
]);

const PermissionRulePrefixSchema: z.ZodType<PermissionRulePrefix> = z
  .array(PermissionRuleTokenSchema)
  .nonempty();

const PermissionRuleMatchSchema: z.ZodType<PermissionRuleMatch> = z
  .object({
    prefix: PermissionRulePrefixSchema,
  })
  .strict();

/**
 * Strict per-rule schema. Hand-edited settings are the expected source, so
 * unknown keys are rejected (a typo like `denyedFlags` must fail the rule
 * rather than silently widen it) and embedded self-tests are mandatory and
 * non-empty in both directions.
 */
export const PermissionRuleSchema: z.ZodType<PermissionRule> = z
  .object({
    id: z.string().min(1),
    decision: z.nativeEnum(PermissionRuleDecision),
    reason: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
    match: PermissionRuleMatchSchema,
    tests: z
      .object({
        match: z.array(z.string().min(1)).min(1),
        noMatch: z.array(z.string().min(1)).min(1),
      })
      .strict(),
  })
  .strict();

/**
 * Strict versioned container. Version support is checked by the rule selector
 * so a future version does not invalidate the rest of a settings overlay.
 * Each entry in `rules` is validated individually with
 * {@link PermissionRuleSchema}, so one malformed rule does not discard its
 * valid siblings.
 */
export const PermissionRulesConfigSchema = z
  .object({
    version: z.number().int(),
    rules: z.array(z.unknown()),
  })
  .strict();

/**
 * Current-version write schema. Runtime reads stay lenient so one malformed
 * rule cannot suppress valid siblings, while newly persisted managed settings
 * must be unambiguous.
 */
export const StrictPermissionRulesConfigSchema: z.ZodType<StrictPermissionRulesConfig> =
  z
    .object({
      version: z.literal(PERMISSION_RULES_CONFIG_VERSION),
      rules: z.array(PermissionRuleSchema),
    })
    .strict()
    .superRefine((config, ctx) => {
      const firstIndexById = new Map<string, number>();

      config.rules.forEach((rule, index) => {
        const firstIndex = firstIndexById.get(rule.id);
        if (firstIndex !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['rules', index, 'id'],
            message: `duplicate rule id "${rule.id}" (first used at rules.${firstIndex}.id)`,
          });
        } else {
          firstIndexById.set(rule.id, index);
        }

        if (rule.id.startsWith(BUILTIN_RULE_ID_PREFIX)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['rules', index, 'id'],
            message: `rule ids starting with "${BUILTIN_RULE_ID_PREFIX}" are reserved for builtin rules`,
          });
        }
      });
    });
