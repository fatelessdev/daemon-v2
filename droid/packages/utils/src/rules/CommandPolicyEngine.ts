import {
  PERMISSION_RULES_CONFIG_VERSION,
  PermissionRulesConfigSchema,
  type PermissionRule,
} from '@factory/common/policy';

import {
  getPermissionRuleTestFailures,
  validatePermissionRuleCandidate,
} from './engine';
import { CommandPolicyMode, CommandPolicySourceStatus } from './enums';
import {
  CommandPolicyEvaluator,
  compileLegacyPolicyKind,
  compileRulesPolicyKind,
} from './evaluator';
import { compileLegacyPolicy } from './legacyPolicy';

import type {
  CommandPolicyCompilationReport,
  CommandPolicyEngineInput,
  CommandPolicyExplanation,
  CommandPolicyRuleSource,
  CommandPolicySourceReport,
  CompiledRuleReference,
  FailedRuleReference,
  InvalidRuleReference,
  PolicyDecision,
  ShadowedRuleReference,
} from './types';

const BUILTIN_RULE_SOURCE = {
  sourceId: 'builtin',
  scope: 'builtin',
} as const;

interface SourceCompilation {
  readonly candidates: readonly {
    rule: PermissionRule;
    sourceId: string;
  }[];
  readonly sources: readonly CommandPolicySourceReport[];
  readonly active: readonly CompiledRuleReference[];
  readonly tombstones: readonly CompiledRuleReference[];
  readonly shadowed: readonly ShadowedRuleReference[];
  readonly invalid: readonly InvalidRuleReference[];
  readonly failedTests: readonly FailedRuleReference[];
}

export function isCommandPolicySourceSkipped(
  status: CommandPolicySourceReport['status']
): boolean {
  return (
    status !== CommandPolicySourceStatus.Compiled &&
    status !== CommandPolicySourceStatus.Empty
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findDuplicateIds(candidates: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const candidate of candidates) {
    if (
      !isRecord(candidate) ||
      typeof candidate.id !== 'string' ||
      candidate.id.length === 0
    ) {
      continue;
    }
    if (seen.has(candidate.id)) {
      duplicates.add(candidate.id);
    } else {
      seen.add(candidate.id);
    }
  }
  return [...duplicates];
}

function ruleReference(
  rule: PermissionRule,
  source: Pick<CompiledRuleReference, 'sourceId' | 'scope'>
): CompiledRuleReference {
  return {
    id: rule.id,
    decision: rule.decision,
    tests: rule.tests.match.length + rule.tests.noMatch.length,
    sourceId: source.sourceId,
    scope: source.scope,
  };
}

function compileConfiguredSources(
  sources: readonly CommandPolicyRuleSource[],
  lowering: CommandPolicyEngineInput['lowering']
): SourceCompilation {
  const sourceReports: CommandPolicySourceReport[] = [];
  const candidates: Array<{ rule: PermissionRule; sourceId: string }> = [];
  const active: CompiledRuleReference[] = [];
  const tombstones: CompiledRuleReference[] = [];
  const shadowed: ShadowedRuleReference[] = [];
  const invalid: InvalidRuleReference[] = [];
  const failedTests: FailedRuleReference[] = [];
  const claims = new Map<string, string>();

  for (const source of sources) {
    if (source.config === undefined) continue;

    if (
      !isRecord(source.config) ||
      !Number.isInteger(source.config.version) ||
      !Array.isArray(source.config.rules)
    ) {
      sourceReports.push({
        sourceId: source.sourceId,
        scope: source.scope,
        status: CommandPolicySourceStatus.InvalidContainer,
        message:
          'permissionRules must contain an integer version and a rules array',
      });
      continue;
    }
    if (source.config.version !== PERMISSION_RULES_CONFIG_VERSION) {
      sourceReports.push({
        sourceId: source.sourceId,
        scope: source.scope,
        status: CommandPolicySourceStatus.UnsupportedVersion,
        message: `permissionRules version ${String(source.config.version)} is unsupported`,
      });
      continue;
    }
    if (!PermissionRulesConfigSchema.safeParse(source.config).success) {
      sourceReports.push({
        sourceId: source.sourceId,
        scope: source.scope,
        status: CommandPolicySourceStatus.InvalidContainer,
        message: 'permissionRules contains unknown fields',
      });
      continue;
    }

    const duplicateIds = findDuplicateIds(source.config.rules);
    if (duplicateIds.length > 0) {
      sourceReports.push({
        sourceId: source.sourceId,
        scope: source.scope,
        status: CommandPolicySourceStatus.DuplicateId,
        message: `duplicate rule ${duplicateIds.length === 1 ? 'id' : 'ids'}`,
        duplicateIds,
      });
      continue;
    }

    sourceReports.push({
      sourceId: source.sourceId,
      scope: source.scope,
      status:
        source.config.rules.length === 0
          ? CommandPolicySourceStatus.Empty
          : CommandPolicySourceStatus.Compiled,
    });

    for (const candidate of source.config.rules) {
      const validation = validatePermissionRuleCandidate({
        candidate,
        rejectBuiltinIds: true,
      });
      if (validation.status === 'invalid') {
        invalid.push({
          id: validation.id,
          sourceId: source.sourceId,
          scope: source.scope,
          message: validation.message,
        });
        continue;
      }

      const { rule } = validation;
      const reference = ruleReference(rule, source);
      const shadowingSource = claims.get(rule.id);
      if (shadowingSource !== undefined) {
        shadowed.push({
          ...reference,
          shadowedBySourceId: shadowingSource,
        });
        continue;
      }

      if (rule.enabled === false) {
        claims.set(rule.id, source.sourceId);
        tombstones.push(reference);
        continue;
      }

      const failures = getPermissionRuleTestFailures(rule, lowering);
      if (failures.length > 0) {
        failedTests.push({ ...reference, failures });
        continue;
      }

      claims.set(rule.id, source.sourceId);
      active.push(reference);
      candidates.push({ rule, sourceId: source.sourceId });
    }
  }

  return {
    candidates,
    sources: sourceReports,
    active,
    tombstones,
    shadowed,
    invalid,
    failedTests,
  };
}

function freezeReport(
  report: CommandPolicyCompilationReport
): CommandPolicyCompilationReport {
  return Object.freeze({
    sources: Object.freeze(
      report.sources.map((source) =>
        Object.freeze({
          ...source,
          ...(source.duplicateIds === undefined
            ? {}
            : { duplicateIds: Object.freeze([...source.duplicateIds]) }),
        })
      )
    ),
    active: Object.freeze(
      report.active.map((reference) => Object.freeze({ ...reference }))
    ),
    tombstones: Object.freeze(
      report.tombstones.map((reference) => Object.freeze({ ...reference }))
    ),
    shadowed: Object.freeze(
      report.shadowed.map((reference) => Object.freeze({ ...reference }))
    ),
    invalid: Object.freeze(
      report.invalid.map((reference) => Object.freeze({ ...reference }))
    ),
    failedTests: Object.freeze(
      report.failedTests.map((reference) =>
        Object.freeze({
          ...reference,
          failures: Object.freeze([...reference.failures]),
        })
      )
    ),
    inactiveBuiltins: Object.freeze(
      report.inactiveBuiltins.map((reference) =>
        Object.freeze({
          ...reference,
          missingEntries: Object.freeze([...reference.missingEntries]),
        })
      )
    ),
  });
}

/**
 * The public Execute-command policy boundary. It compiles all policy inputs
 * once, then exposes deterministic command decisions and a local report.
 */
export class CommandPolicyEngine {
  private readonly evaluator: CommandPolicyEvaluator;

  private readonly report: CommandPolicyCompilationReport;

  constructor(input: CommandPolicyEngineInput) {
    const neutralFilters = new Set(input.neutralFilters);
    const legacyLists = {
      allowlist: [...input.legacyLists.allowlist],
      denylist: [...input.legacyLists.denylist],
      blocklist: [...input.legacyLists.blocklist],
    };
    if (input.mode === CommandPolicyMode.Legacy) {
      this.report = freezeReport({
        sources: [],
        active: [],
        tombstones: [],
        shadowed: [],
        invalid: [],
        failedTests: [],
        inactiveBuiltins: [],
      });
      this.evaluator = new CommandPolicyEvaluator(
        compileLegacyPolicyKind(
          compileLegacyPolicy(legacyLists),
          neutralFilters
        ),
        input.lowering
      );
      return;
    }

    // A local settings file can replace a shared list in the flattened input.
    // Rules mode retains every source's restrictions; it must not revive
    // shadowed allowlist grants or change the legacy-only path above.
    for (const list of ['denylist', 'blocklist'] as const) {
      legacyLists[list] = [
        ...new Set([
          ...legacyLists[list],
          ...input.sources.flatMap(
            (source) => source.legacyLists?.[list] ?? []
          ),
        ]),
      ];
    }

    const sources = compileConfiguredSources(input.sources, input.lowering);
    const compiledRules = compileRulesPolicyKind({
      lists: legacyLists,
      supersededDefaults: input.builtinSupersededDefaults,
      builtinRules: input.builtinRules,
      userRules: sources.candidates.map(({ rule }) => rule),
      legacySources: input.sources.flatMap((source) => {
        const sourceLists = source.legacyLists;
        if (
          !sourceLists ||
          (sourceLists.denylist.length === 0 &&
            sourceLists.blocklist.length === 0)
        ) {
          return [];
        }
        return [
          {
            scope: source.scope,
            legacy: compileLegacyPolicy({
              allowlist: [],
              denylist: sourceLists.denylist,
              blocklist: sourceLists.blocklist,
            }),
            rules: sources.candidates
              .filter(({ sourceId }) => sourceId === source.sourceId)
              .map(({ rule }) => rule),
          },
        ];
      }),
      neutralFilters,
      lowering: input.lowering,
      runtimeContext: input.runtimeContext,
    });

    const builtinIds = new Set(input.builtinRules.map((rule) => rule.id));
    const activeBuiltins = compiledRules.activeRules
      .filter((rule) => builtinIds.has(rule.id))
      .map<CompiledRuleReference>((rule) =>
        ruleReference(rule, BUILTIN_RULE_SOURCE)
      );
    const failedBuiltins = compiledRules.compiled.disabled
      .filter(
        ({ rule, reason }) =>
          builtinIds.has(rule.id) && reason === 'failed-tests'
      )
      .map<FailedRuleReference>(({ rule, failures }) => ({
        ...ruleReference(rule, BUILTIN_RULE_SOURCE),
        failures: [...failures],
      }));

    this.report = freezeReport({
      sources: sources.sources,
      active: [...sources.active, ...activeBuiltins],
      tombstones: sources.tombstones,
      shadowed: sources.shadowed,
      invalid: sources.invalid,
      failedTests: [...sources.failedTests, ...failedBuiltins],
      inactiveBuiltins: compiledRules.inactiveBuiltins,
    });

    this.evaluator = new CommandPolicyEvaluator(
      compiledRules.policy,
      input.lowering
    );
  }

  evaluate(command: string): PolicyDecision {
    return this.evaluator.evaluate(command);
  }

  /** Preview the effective policy without executing commands or logging user data. */
  explain(command: string): CommandPolicyExplanation {
    const explanation = this.evaluator.explain(command);
    const ruleSources = new Map(
      this.report.active.map(({ id, sourceId, scope }) => [
        id,
        { sourceId, scope },
      ])
    );
    return {
      decision: explanation.decision,
      matches: explanation.matches.map((match) => {
        if (match.source === 'rule') {
          const source = ruleSources.get(match.ruleId);
          return {
            match,
            sources: source === undefined ? [] : [source],
          };
        }
        // Runtime safeguards are not settings sources. Flattened legacy matches
        // do not retain exact per-source override provenance.
        return { match, sources: [] };
      }),
    };
  }

  getCompilationReport(): CommandPolicyCompilationReport {
    return this.report;
  }
}
