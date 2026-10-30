/**
 * Single entry point for Execute-command policy decisions. One stateless
 * class evaluates either the legacy allow/deny/block lists or the structured
 * rules engine, depending on the {@link CompiledPolicy} it was constructed
 * with, so tests can compare the two formats decision-for-decision.
 */

import {
  PermissionRuleDecision,
  type PermissionRule,
} from '@factory/common/policy';

import { compileRuleSources } from './engine';
import {
  compileLegacyPolicy,
  getLegacyAllowedPatterns,
  getLegacyBlockedPattern,
  getLegacyDeniedPattern,
} from './legacyPolicy';
import { invocationKey } from './lowering';
import { ruleMatchesArgv, ruleMatchesLowered } from './matching';
import {
  classifyRuntimeSafeguard,
  compileRuntimeSafeguards,
} from './runtimeSafeguards';
import { segmentHasUnsafeOutputRedirect } from '../shell/commandExtraction';
import { stripShellWrapper } from '../shell/commandParsing';
import { extractExecutableInvocations } from '../shell/extractExecutableInvocations';

import type {
  CompiledLegacyPolicy,
  CompiledPolicy,
  CompiledRulesPolicy,
  CompileRulesPolicyInput,
  InactiveBuiltinRule,
  InvocationAllowDecision,
  LoweredCommand,
  MatchedPolicyDecision,
  PolicyComparison,
  PolicyDecision,
  ShellLowering,
} from './types';

export function compileLegacyPolicyKind(
  legacy: CompiledLegacyPolicy,
  neutralFilters: ReadonlySet<string>
): CompiledPolicy {
  return { kind: 'legacy', legacy, neutralFilters };
}

function trimmedEntries(list: readonly string[]): string[] {
  return list
    .map((entry) => entry?.trim())
    .filter((entry): entry is string => !!entry);
}

/** Entries that survive the partition: non-empty and not claimed by a rule. */
function unclaimedEntries(
  list: readonly string[],
  claimed: ReadonlySet<string>
): string[] {
  return list.filter((entry) => {
    const trimmed = entry?.trim();
    return !!trimmed && !claimed.has(trimmed);
  });
}

export function compileRulesPolicyKind(
  input: CompileRulesPolicyInput
): CompiledRulesPolicy {
  // Only builtins need validation here. The layered source compiler already
  // validated user rules and ran their self-tests before resolving ID claims.
  const { builtins: compiledBuiltins, merged: compiledBuiltinsOnly } =
    compileRuleSources({
      builtinRules: input.builtinRules,
      userRuleCandidates: [],
      lowering: input.lowering,
    });
  const compiled = {
    active: [...compiledBuiltinsOnly.active, ...input.userRules],
    disabled: [...compiledBuiltinsOnly.disabled],
    invalid: [...compiledBuiltinsOnly.invalid],
  };

  const allowEntries = new Set(trimmedEntries(input.lists.allowlist));
  const denyEntries = new Set(trimmedEntries(input.lists.denylist));

  // Translate-at-compile: a builtin rule activates against the entries it
  // supersedes in the user's *effective* lists (settings.json holds the
  // defaults verbatim for almost every user), and claimed entries leave the
  // legacy compile. Both activation predicates fail toward prompts: an allow
  // rule needs its full entry set (a deleted entry must not auto-run via the
  // rule), an ask rule needs any one entry (a partially deleted guard family
  // stays guarded). Entries of a deactivated allow rule fall back to
  // `customAllowLegacy`, keeping exact legacy semantics for that user.
  const activeRules: PermissionRule[] = [];
  const runtime = compileRuntimeSafeguards(input.lists);
  const inactiveBuiltins: InactiveBuiltinRule[] = [];
  const claimedAllow = new Set<string>();
  const claimedDeny = new Set(runtime.claimedDenyEntries);
  for (const rule of compiledBuiltins.active) {
    const superseded = input.supersededDefaults[rule.id];
    if (!superseded || superseded.length === 0) {
      activeRules.push(rule);
      continue;
    }
    if (rule.decision === PermissionRuleDecision.Allow) {
      const missing = superseded.filter((entry) => !allowEntries.has(entry));
      if (missing.length > 0) {
        inactiveBuiltins.push({ id: rule.id, missingEntries: missing });
        continue;
      }
      for (const entry of superseded) claimedAllow.add(entry);
    } else {
      const present = superseded.filter((entry) => denyEntries.has(entry));
      if (present.length === 0) {
        inactiveBuiltins.push({ id: rule.id, missingEntries: [...superseded] });
        continue;
      }
      for (const entry of present) claimedDeny.add(entry);
    }
    activeRules.push(rule);
  }
  // User rules never enter the claim loop: they participate in matching only.
  activeRules.push(...input.userRules);

  // Replace recognized default deny entries by value in every settings source.
  // Custom restrictions retain their ownership and legacy matching.
  const legacySources = (input.legacySources ?? []).map((source) => ({
    ...source,
    legacy: {
      ...source.legacy,
      denyPatterns: unclaimedEntries(source.legacy.denyPatterns, claimedDeny),
    },
  }));
  const remainingDenylist = [
    ...new Set([
      ...unclaimedEntries(input.lists.denylist, claimedDeny),
      ...legacySources.flatMap(({ legacy }) => legacy.denyPatterns),
    ]),
  ];
  // The allowlist is intentionally absent here: native allow rules and
  // `customAllowLegacy` are the only allow sources in rules mode.
  const legacy = compileLegacyPolicy({
    allowlist: [],
    denylist: remainingDenylist,
    blocklist: input.lists.blocklist,
  });

  const customAllowEntries = unclaimedEntries(
    input.lists.allowlist,
    claimedAllow
  );
  const customAllowLegacy =
    customAllowEntries.length > 0
      ? compileLegacyPolicy({
          allowlist: customAllowEntries,
          denylist: remainingDenylist,
          blocklist: input.lists.blocklist,
        })
      : null;

  const byDecision = (decision: PermissionRuleDecision) =>
    activeRules.filter((rule) => rule.decision === decision);

  return {
    policy: {
      kind: 'rules',
      legacy,
      legacySources,
      customAllowLegacy,
      neutralFilters: input.neutralFilters,
      runtimeSafeguards: runtime.enabled,
      runtimeContext: { ...input.runtimeContext },
      blockRules: byDecision(PermissionRuleDecision.Block),
      askRules: byDecision(PermissionRuleDecision.Ask),
      allowRules: byDecision(PermissionRuleDecision.Allow),
    },
    compiled,
    activeRules,
    inactiveBuiltins,
  };
}

/** Decision payload for a matched ask/block rule. */
function ruleDecision(
  decision: 'block' | 'ask',
  rule: PermissionRule
): MatchedPolicyDecision {
  return {
    decision,
    source: 'rule',
    ruleId: rule.id,
    ...(rule.reason === undefined ? {} : { reason: rule.reason }),
  };
}

// These shell builtins can change the command, its environment, or how later
// executables resolve. Their custom legacy entries cannot vouch for a native
// rule's argv in the same shell.
const SHELL_STATE_MUTATORS = new Set([
  '.',
  'alias',
  'autoload',
  'builtin',
  'declare',
  'emulate',
  'enable',
  'eval',
  'exec',
  'export',
  'functions',
  'getopts',
  'hash',
  'let',
  'local',
  'mapfile',
  'popd',
  'print',
  'printf',
  'pushd',
  'read',
  'readarray',
  'rehash',
  'readonly',
  'set',
  'setopt',
  'shopt',
  'source',
  'trap',
  'typeset',
  'unalias',
  'unset',
  'unsetopt',
]);

/**
 * Stateless policy evaluator: same policy + same command = same decision. No
 * settings reads, no feature flags, no I/O; the only injected capability is
 * the shell lowering, which is itself deterministic.
 */
export class CommandPolicyEvaluator {
  private readonly policy: CompiledPolicy;

  private readonly lowering: ShellLowering;

  constructor(policy: CompiledPolicy, lowering: ShellLowering) {
    this.policy = policy;
    this.lowering = lowering;
  }

  public evaluate(command: string): PolicyDecision {
    return this.evaluateCommand(command);
  }

  /** Exhaust the same checks execution short-circuits at its first match. */
  public explain(command: string): {
    decision: PolicyDecision;
    matches: MatchedPolicyDecision[];
  } {
    const matches: MatchedPolicyDecision[] = [];
    const decision = this.evaluateCommand(command, matches);
    return { decision, matches };
  }

  private evaluateCommand(
    command: string,
    matches?: MatchedPolicyDecision[]
  ): PolicyDecision {
    const { policy } = this;
    const stripped = stripShellWrapper(command);
    if (policy.kind === 'rules') {
      return this.evaluateRulesTail(command, stripped, policy, matches);
    }

    // Blocklist matching is anchored on the RAW command (pre-wrapper-strip),
    // exactly like the legacy gate and the executor's last-line re-check.
    const blockedPattern = getLegacyBlockedPattern(command, this.policy.legacy);
    if (blockedPattern !== null) {
      const decision: MatchedPolicyDecision = {
        decision: 'block',
        source: 'legacy-blocklist',
        pattern: blockedPattern,
      };
      if (!matches) return decision;
      matches.push(decision);
    }

    return this.evaluateLegacyTail(stripped, policy, matches);
  }

  private evaluateLegacyTail(
    stripped: string,
    policy: Extract<CompiledPolicy, { kind: 'legacy' }>,
    matches?: MatchedPolicyDecision[]
  ): PolicyDecision {
    const deniedPattern = getLegacyDeniedPattern(stripped, policy.legacy);
    if (deniedPattern !== null) {
      const decision: MatchedPolicyDecision = {
        decision: 'ask',
        source: 'legacy-denylist',
        pattern: deniedPattern,
      };
      if (!matches) return decision;
      matches.push(decision);
    }
    const patterns = getLegacyAllowedPatterns(
      stripped,
      policy.legacy.allowSet,
      policy.neutralFilters
    );
    if (patterns !== undefined) {
      const decision: MatchedPolicyDecision = {
        decision: 'allow',
        source: 'legacy-allowlist',
        patterns,
      };
      if (!matches) return decision;
      matches.push(decision);
    }
    return matches?.[0] ?? { decision: 'no-match' };
  }

  private evaluateRulesTail(
    command: string,
    stripped: string,
    policy: Extract<CompiledPolicy, { kind: 'rules' }>,
    matches?: MatchedPolicyDecision[]
  ): PolicyDecision {
    const lowered = this.lowering.lower(command);
    const overrides = this.getLegacyOverrides(
      command,
      stripped,
      lowered,
      policy
    );
    const blockedPattern = getLegacyBlockedPattern(
      command,
      policy.legacy,
      overrides?.block
    );
    if (blockedPattern !== null) {
      const decision: MatchedPolicyDecision = {
        decision: 'block',
        source: 'legacy-blocklist',
        pattern: blockedPattern,
      };
      if (!matches) return decision;
      matches.push(decision);
    }

    for (const rule of policy.blockRules) {
      if (ruleMatchesLowered(rule, lowered)) {
        const decision = ruleDecision('block', rule);
        if (!matches) return decision;
        matches.push(decision);
      }
    }

    const deniedPattern = getLegacyDeniedPattern(
      stripped,
      policy.legacy,
      overrides?.deny
    );
    if (deniedPattern !== null) {
      const decision: MatchedPolicyDecision = {
        decision: 'ask',
        source: 'legacy-denylist',
        pattern: deniedPattern,
      };
      if (!matches) return decision;
      matches.push(decision);
    }
    for (const rule of policy.askRules) {
      if (ruleMatchesLowered(rule, lowered)) {
        const decision = ruleDecision('ask', rule);
        if (!matches) return decision;
        matches.push(decision);
      }
    }

    // Only a proven segment can grant permission. Best-effort invocations
    // with the same cooked argv but different quoting must still be checked.
    const invocationAllows = new Map<string, InvocationAllowDecision>();
    if (lowered.proven) {
      for (const segment of lowered.segments) {
        const rule = policy.allowRules.find((candidate) =>
          ruleMatchesArgv(candidate, segment.argv)
        );
        if (rule) {
          invocationAllows.set(invocationKey(segment), {
            decision: 'allow',
            source: 'rule',
            ruleId: rule.id,
          });
        }
      }
    }
    // Execution already returned for any matching restriction. Only an
    // explanation needs to keep those invocations out of runtime fallback.
    const restrictions = matches
      ? [...policy.blockRules, ...policy.askRules]
      : undefined;
    for (const invocation of lowered.runtimeInvocations ?? []) {
      const key = invocationKey(invocation);
      if (
        invocationAllows.has(key) ||
        restrictions?.some((rule) => ruleMatchesArgv(rule, invocation.argv))
      ) {
        continue;
      }
      const safety = classifyRuntimeSafeguard(
        invocation,
        policy.runtimeSafeguards,
        policy.runtimeContext
      );
      if (safety) {
        const decision: MatchedPolicyDecision = {
          decision: 'ask',
          source: 'runtime-safeguard',
          safeguardId: safety.safeguardId,
          reason: safety.reason,
        };
        if (!matches) return decision;
        matches.push(decision);
      }
    }

    const nativeAllows = this.matchNativeAllow(
      lowered,
      policy,
      invocationAllows,
      matches
    );
    if (nativeAllows.length > 0) {
      return matches?.[0] ?? nativeAllows[0]!;
    }

    const patterns =
      policy.customAllowLegacy === null
        ? undefined
        : getLegacyAllowedPatterns(
            stripped,
            policy.customAllowLegacy.allowSet,
            policy.neutralFilters
          );
    if (patterns !== undefined) {
      const decision: MatchedPolicyDecision = {
        decision: 'allow',
        source: 'legacy-allowlist',
        patterns,
      };
      if (!matches) return decision;
      matches.push(decision);
    }
    return matches?.[0] ?? { decision: 'no-match' };
  }

  private getLegacyOverrides(
    command: string,
    stripped: string,
    lowered: LoweredCommand,
    policy: Extract<CompiledPolicy, { kind: 'rules' }>
  ) {
    if (
      !lowered.proven ||
      command.trim() !== stripped.trim() ||
      !policy.legacySources.some(({ rules }) => rules.length > 0)
    ) {
      return undefined;
    }

    let segments: Array<{ argv: string[]; invocations: string[] }> | undefined;

    const override =
      (list: 'blockPatterns' | 'denyPatterns') =>
      (pattern: string, invocation: string): boolean => {
        const owners = policy.legacySources.filter(({ legacy }) =>
          legacy[list].includes(pattern)
        );
        if (
          owners.length === 0 ||
          owners.some(({ rules }) => rules.length === 0)
        ) {
          return false;
        }
        // Parse only after a legacy match could be overridden. Keep its
        // spelling separate from native argv so quoting and paths survive.
        segments ??= lowered.segments.map((segment) => ({
          argv: segment.argv,
          invocations: extractExecutableInvocations(segment.raw),
        }));
        if (segments.some(({ invocations }) => invocations.length !== 1)) {
          return false;
        }
        const matching = segments.filter(
          ({ invocations }) => invocations[0] === invocation
        );
        // Legacy strings can collapse different argv vectors or paths. Every
        // matching execution and every owner must have its own native match.
        return (
          matching.length > 0 &&
          owners.every(({ rules }) =>
            matching.every(({ argv }) =>
              rules.some((rule) => ruleMatchesArgv(rule, argv))
            )
          )
        );
      };

    return { block: override('blockPatterns'), deny: override('denyPatterns') };
  }

  /**
   * Native and custom legacy grants jointly cover every anchor. Neutral filter
   * segments (head/tail/grep/cat/echo without a persistent output redirect)
   * are exempt once a non-neutral anchor is present, so `git status | head`
   * does not regress to a prompt. Requires a proven lowering.
   */
  private matchNativeAllow(
    lowered: LoweredCommand,
    policy: Extract<CompiledPolicy, { kind: 'rules' }>,
    invocationAllows: ReadonlyMap<string, InvocationAllowDecision>,
    matches?: MatchedPolicyDecision[]
  ): InvocationAllowDecision[] {
    if (!lowered.proven) return [];

    const relevant = lowered.segments.filter(
      (segment) => segment.argv.length > 0 && segment.normalized !== null
    );
    if (relevant.length === 0) return [];

    const anchors = relevant.filter(
      (segment) =>
        !(
          policy.neutralFilters.has(segment.normalized!) &&
          segment.argv[0] === segment.normalized &&
          !segmentHasUnsafeOutputRedirect(segment.raw)
        )
    );
    const targets = anchors.length > 0 ? anchors : relevant;

    const coverage = new Map<string, InvocationAllowDecision>();
    const legacyPatterns = new Set<string>();
    for (const segment of targets) {
      const decision = invocationAllows.get(invocationKey(segment));
      const legacyAllowed = policy.customAllowLegacy?.allowSet.has(
        segment.normalized!
      );
      if (!decision && !legacyAllowed) return [];
      if (!decision && SHELL_STATE_MUTATORS.has(segment.argv[0]!)) return [];
      if (decision) coverage.set(decision.ruleId, decision);
      if (legacyAllowed) legacyPatterns.add(segment.normalized!);
    }

    const decisions = [...coverage.values()];
    // Legacy-only commands keep the whole-command fallback and its semantics.
    if (decisions.length === 0) return [];
    if (matches) {
      const winner = decisions[0]!;
      matches.push(winner);
      // Only explanations scan competing rules, after complete coverage has
      // been proven. Keep execution's first provenance as the winner.
      for (const rule of policy.allowRules) {
        if (
          winner.ruleId !== rule.id &&
          targets.some((segment) => ruleMatchesArgv(rule, segment.argv))
        ) {
          matches.push({ decision: 'allow', source: 'rule', ruleId: rule.id });
        }
      }
      if (legacyPatterns.size > 0) {
        matches.push({
          decision: 'allow',
          source: 'legacy-allowlist',
          patterns: [...legacyPatterns],
        });
      }
    }
    return decisions;
  }
}

const DECISION_STRICTNESS: Record<PolicyDecision['decision'], number> = {
  allow: 0,
  'no-match': 1,
  ask: 2,
  block: 3,
};

/**
 * Parity-test harness for the never-weaker corpus sweep; no runtime caller.
 * Lives here so the strictness ordering stays next to the decision type.
 */
export function comparePolicyDecisions(
  legacy: PolicyDecision,
  rules: PolicyDecision
): PolicyComparison {
  return {
    divergent: legacy.decision !== rules.decision,
    weakened:
      DECISION_STRICTNESS[rules.decision] <
      DECISION_STRICTNESS[legacy.decision],
  };
}
