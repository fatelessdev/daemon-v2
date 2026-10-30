/**
 * Exact ordered-prefix matching for structured permission rules.
 *
 * Shell parsing is deliberately outside the public grammar. This module
 * compares only argv tokens: each pattern position is either one literal or
 * a non-empty set of alternatives, matching is case-sensitive, and additional
 * arguments may follow the matched prefix.
 */

import type { LoweredCommand, ShellLowering } from './types';
import type {
  PermissionRule,
  PermissionRulePrefix,
  PermissionRuleToken,
} from '@factory/common/policy';

function tokenMatches(expected: PermissionRuleToken, actual: string): boolean {
  return typeof expected === 'string'
    ? expected === actual
    : expected.includes(actual);
}

/** Match one argv against an exact, ordered rule prefix. */
export function argvMatchesPrefix(
  argv: readonly string[],
  prefix: PermissionRulePrefix
): boolean {
  return (
    argv.length >= prefix.length &&
    prefix.every((expected, index) => tokenMatches(expected, argv[index]!))
  );
}

/** Match one argv against a rule's match configuration. */
export function ruleMatchesArgv(
  rule: PermissionRule,
  argv: readonly string[]
): boolean {
  return argvMatchesPrefix(argv, rule.match.prefix);
}

/**
 * Whether a rule matches a lowered command for its embedded self-tests.
 * Allow rules require a proven command and every executable segment to match
 * this one rule. Ask and block rules may match any surfaced invocation.
 */
export function ruleMatchesLowered(
  rule: PermissionRule,
  lowered: LoweredCommand
): boolean {
  if (rule.decision === 'allow') {
    if (!lowered.proven) return false;
    const argvs = lowered.segments
      .filter((segment) => segment.normalized !== null)
      .map((segment) => segment.argv)
      .filter((argv) => argv.length > 0);
    return (
      argvs.length > 0 && argvs.every((argv) => ruleMatchesArgv(rule, argv))
    );
  }

  return lowered.invocations.some(({ argv }) => ruleMatchesArgv(rule, argv));
}

/** Match a full command using the same semantics as embedded self-tests. */
export function ruleMatchesCommand(
  rule: PermissionRule,
  command: string,
  lowering: ShellLowering
): boolean {
  return ruleMatchesLowered(rule, lowering.lower(command));
}
