/**
 * Permission-rule compiler: validates rule candidates and runs their embedded
 * self-tests through a shell lowering. A rule failing any self-test is
 * disabled, never half-on. Matching semantics live in `matching.ts`.
 */

import {
  BUILTIN_RULE_ID_PREFIX,
  PermissionRuleSchema,
  type PermissionRule,
} from '@factory/common/policy';

import { ruleMatchesCommand } from './matching';

import type { CompiledRules, DisabledRule, ShellLowering } from './types';

type PermissionRuleCandidateValidation =
  | { status: 'valid'; rule: PermissionRule }
  | { status: 'invalid'; id: string; message: string };

function getCandidateId(candidate: unknown): string {
  return typeof candidate === 'object' &&
    candidate !== null &&
    'id' in candidate &&
    typeof candidate.id === 'string'
    ? candidate.id
    : '<unparseable>';
}

export function validatePermissionRuleCandidate(input: {
  candidate: unknown;
  rejectBuiltinIds: boolean;
}): PermissionRuleCandidateValidation {
  const parsed = PermissionRuleSchema.safeParse(input.candidate);
  if (!parsed.success) {
    return {
      status: 'invalid',
      id: getCandidateId(input.candidate),
      message: parsed.error.issues[0]?.message ?? 'invalid',
    };
  }
  if (
    input.rejectBuiltinIds &&
    parsed.data.id.startsWith(BUILTIN_RULE_ID_PREFIX)
  ) {
    return {
      status: 'invalid',
      id: parsed.data.id,
      message: `the id prefix "${BUILTIN_RULE_ID_PREFIX}" is reserved for builtin rules`,
    };
  }
  return { status: 'valid', rule: parsed.data };
}

export function getPermissionRuleTestFailures(
  rule: PermissionRule,
  lowering: ShellLowering
): string[] {
  const failures: string[] = [];
  for (const command of rule.tests.match) {
    if (!ruleMatchesCommand(rule, command, lowering)) {
      failures.push(`expected match: ${command}`);
    }
  }
  for (const command of rule.tests.noMatch) {
    if (ruleMatchesCommand(rule, command, lowering)) {
      failures.push(`expected no match: ${command}`);
    }
  }
  return failures;
}

/**
 * Run the embedded tests for a strict rules container. Disabled rules are
 * tombstones, so their tests are intentionally not run.
 */
export function getPermissionRuleSelfTestFailures(
  rules: readonly PermissionRule[],
  lowering: ShellLowering
): { id: string; failures: string[] }[] {
  return rules.flatMap((rule) => {
    if (rule.enabled === false) return [];
    const failures = getPermissionRuleTestFailures(rule, lowering);
    return failures.length === 0 ? [] : [{ id: rule.id, failures }];
  });
}

/**
 * Validate rule candidates and run every embedded self-test through the given
 * lowering. Invalid or self-test-failing rules never become active. Under
 * `rejectBuiltinIds` (the user-rule side), a rule inside the builtin id
 * namespace is rejected so it can never be mistaken for a builtin; the flag
 * is a required positional so each call site states its side. Private on
 * purpose: every consumer compiles through {@link compileRuleSources}, so no
 * call site can skip the builtin/user pairing.
 */
function compileRules(
  candidates: readonly unknown[],
  lowering: ShellLowering,
  rejectBuiltinIds: boolean
): CompiledRules {
  const active: PermissionRule[] = [];
  const disabled: DisabledRule[] = [];
  const invalid: string[] = [];

  for (const candidate of candidates) {
    const validation = validatePermissionRuleCandidate({
      candidate,
      rejectBuiltinIds,
    });
    if (validation.status === 'invalid') {
      invalid.push(`${validation.id}: ${validation.message}`);
      continue;
    }
    const { rule } = validation;
    if (rule.enabled === false) {
      disabled.push({ rule, reason: 'configured-disabled', failures: [] });
      continue;
    }

    const failures = getPermissionRuleTestFailures(rule, lowering);
    if (failures.length > 0) {
      disabled.push({ rule, reason: 'failed-tests', failures });
    } else {
      active.push(rule);
    }
  }

  return { active, disabled, invalid };
}

/**
 * Compile the builtin pack and the user-configured candidates as a pair:
 * builtins plain, users with the builtin id namespace rejected. Keeping the
 * pairing here means no caller can forget the rejection and let user config
 * take on a builtin identity. The input is a named object because the two
 * rule arrays are mutually assignable and a silent transposition would
 * promote user rules into the builtin claim path.
 */
export function compileRuleSources(input: {
  builtinRules: readonly PermissionRule[];
  userRuleCandidates: readonly unknown[];
  lowering: ShellLowering;
}): { builtins: CompiledRules; users: CompiledRules; merged: CompiledRules } {
  const { builtinRules, userRuleCandidates, lowering } = input;
  const builtins = compileRules(builtinRules, lowering, false);
  const users = compileRules(userRuleCandidates, lowering, true);
  return {
    builtins,
    users,
    merged: {
      active: [...builtins.active, ...users.active],
      disabled: [...builtins.disabled, ...users.disabled],
      invalid: [...builtins.invalid, ...users.invalid],
    },
  };
}
