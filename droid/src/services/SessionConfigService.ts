import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { isTestEnvironment } from '@factory/environment';
import { logInfo, logWarnOnce } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  CommandPolicyEngine,
  CommandPolicyMode,
  getLegacyAllowedPatterns,
  HandWrittenLowering,
  isCommandPolicySourceSkipped,
  type PolicyDecision,
} from '@factory/utils/rules';
import {
  extractNormalizedCommands,
  stripShellWrapper,
} from '@factory/utils/shell';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  createCommandPolicyEngine,
  getCommandPolicyComparisonLogMetadata,
} from '@/services/commandPolicy';
import {
  DEFAULT_COMMAND_ALLOWLIST,
  DEFAULT_COMMAND_BLOCKLIST,
  DEFAULT_COMMAND_DENYLIST,
  NEUTRAL_FILTER_COMMANDS,
} from '@/services/constants';
import { getSettingsService } from '@/services/SettingsService';
import type {
  CommandPolicyComparison,
  CommandPolicySettings,
} from '@/services/types';

// Stateless and deterministic, so one instance serves every evaluator.
const shellLowering = new HandWrittenLowering();

/**
 * Bound on the decision memo: covers a transcript's worth of Execute rows
 * re-rendering without letting the map grow with session length.
 */
const DECISION_MEMO_LIMIT = 64;

type CommandPolicySettingsSource = () => CommandPolicySettings;

interface CommandPolicyEvaluation {
  decision: PolicyDecision;
  comparison?: CommandPolicyComparison;
}

// Hermetic under test so a developer's settings.json never leaks into unit
// runs; tests that want the user-rule wiring inject their own source.
const defaultCommandPolicySettingsSource: CommandPolicySettingsSource = () =>
  isTestEnvironment()
    ? {
        revision: 0,
        permissionRuleSources: { ordered: [], diagnostics: [] },
        legacyLists: {
          allowlist: DEFAULT_COMMAND_ALLOWLIST,
          denylist: DEFAULT_COMMAND_DENYLIST,
          blocklist: DEFAULT_COMMAND_BLOCKLIST,
        },
      }
    : getSettingsService().getCommandPolicySettings();

export class SessionConfigService {
  /**
   * Session-scoped "always allow" approvals, kept separate from the compiled
   * settings policy so the rules engine can honor them without re-granting
   * the whole legacy default allowlist.
   */
  private sessionApprovals = new Set<string>();

  private engineCache: {
    revision: number;
    mode: CommandPolicyMode;
    engine: CommandPolicyEngine;
    legacyEngine: CommandPolicyEngine | undefined;
  } | null = null;

  /**
   * One confirmation pass asks about the same command several times (gate,
   * prompt copy, executor re-check), and transcript re-renders repeat the
   * question per Execute row, so decisions are memoized per command. Each
   * memo is dropped whenever the engine or session approvals change.
   */
  private decisionMemo = new Map<string, CommandPolicyEvaluation>();

  private readonly commandPolicySettingsSource: CommandPolicySettingsSource;

  constructor(
    commandPolicySettingsSource: CommandPolicySettingsSource = defaultCommandPolicySettingsSource
  ) {
    this.commandPolicySettingsSource = commandPolicySettingsSource;
  }

  private isRulesEngineEnabled(): boolean {
    return getFlag(FactoryFeatureFlags.CliRulesEngine);
  }

  private getEngine(): CommandPolicyEngine {
    const mode = this.isRulesEngineEnabled()
      ? CommandPolicyMode.Rules
      : CommandPolicyMode.Legacy;
    const settings = this.commandPolicySettingsSource();
    if (
      this.engineCache?.revision === settings.revision &&
      this.engineCache.mode === mode
    ) {
      return this.engineCache.engine;
    }

    const engine = createCommandPolicyEngine({
      mode,
      settings,
      lowering: shellLowering,
    });
    if (mode === CommandPolicyMode.Rules) {
      const report = engine.getCompilationReport();
      const skippedSources = report.sources.filter(({ status }) =>
        isCommandPolicySourceSkipped(status)
      ).length;
      const failureCount =
        settings.permissionRuleSources.diagnostics.length +
        skippedSources +
        report.invalid.length +
        report.failedTests.length;
      if (failureCount > 0) {
        // Count only. Rule ids, definitions, source paths, and test commands
        // are user-authored and must not reach logs or telemetry.
        logWarnOnce(
          'permission-rules-compile',
          'some permission rule sources or rules were skipped',
          { count: failureCount }
        );
      }
    }

    const legacyEngine =
      mode === CommandPolicyMode.Rules
        ? createCommandPolicyEngine({
            mode: CommandPolicyMode.Legacy,
            settings,
            lowering: shellLowering,
          })
        : undefined;
    this.engineCache = {
      revision: settings.revision,
      mode,
      engine,
      legacyEngine,
    };
    this.decisionMemo.clear();
    return engine;
  }

  /**
   * Single policy decision for an Execute command: block/ask/allow/no-match.
   * Routes through the legacy allow/deny/block lists or, behind the
   * CliRulesEngine flag, the structured rules engine with value-based
   * replacement of recognized defaults and unchanged custom legacy prefixes.
   * `no-match` means the caller's autonomy/risk gate decides.
   */
  public evaluateCommandPolicy(fullCommand: string): PolicyDecision {
    const engine = this.getEngine();

    const memo = this.decisionMemo.get(fullCommand);
    if (memo !== undefined) return memo.decision;

    let decision = engine.evaluate(fullCommand);
    const legacy = this.engineCache?.legacyEngine?.evaluate(fullCommand);
    // Compare settings policy only, before session approvals or the caller's
    // hook/autonomy/confirmation gates. The baseline never controls execution.
    const comparison =
      legacy === undefined ? undefined : { legacy, rules: decision };
    if (comparison !== undefined) {
      logInfo(
        '[CommandPolicy] Legacy/rules comparison',
        getCommandPolicyComparisonLogMetadata(comparison)
      );
    }
    if (decision.decision === 'no-match') {
      const patterns = getLegacyAllowedPatterns(
        stripShellWrapper(fullCommand),
        this.sessionApprovals,
        NEUTRAL_FILTER_COMMANDS
      );
      if (patterns !== undefined) {
        decision = {
          decision: 'allow',
          source: 'legacy-allowlist',
          patterns,
        };
      }
    }

    if (memo === undefined && this.decisionMemo.size >= DECISION_MEMO_LIMIT) {
      const oldest = this.decisionMemo.keys().next().value;
      if (oldest !== undefined) this.decisionMemo.delete(oldest);
    }
    this.decisionMemo.set(fullCommand, { decision, comparison });
    return decision;
  }

  public getCommandPolicyComparison(
    fullCommand: string
  ): CommandPolicyEvaluation['comparison'] {
    this.evaluateCommandPolicy(fullCommand);
    return this.decisionMemo.get(fullCommand)?.comparison;
  }

  /**
   * Get the extracted command(s) from a full command string.
   * Uses a simple approach: finds command words and handles git/npm subcommands specially.
   */
  public getExtractedCommands(fullCommand: string): string[] {
    return extractNormalizedCommands(fullCommand);
  }

  public addAllowedCommand(fullCommand: string): void {
    const commands = this.getExtractedCommands(fullCommand);
    commands.forEach((cmd) => {
      this.sessionApprovals.add(cmd);
    });
    this.decisionMemo.clear();
  }

  public isCommandAllowed(fullCommand: string): boolean {
    return this.evaluateCommandPolicy(fullCommand).decision === 'allow';
  }

  public isCommandDenied(fullCommand: string): boolean {
    return this.getDeniedCommandPattern(fullCommand) !== null;
  }

  /**
   * Whether a command is hard-blocked. Unlike a denied command (which can be
   * manually approved), a blocked command can never run and can never be
   * approved, and does not honor the denylist's excluded-path carve-out.
   */
  public isCommandBlocked(fullCommand: string): boolean {
    return this.getBlockedCommandPattern(fullCommand) !== null;
  }

  public getBlockedCommandPattern(fullCommand: string): string | null {
    const decision = this.evaluateCommandPolicy(fullCommand);
    if (decision.decision !== 'block') {
      return null;
    }
    return decision.source === 'legacy-blocklist'
      ? decision.pattern
      : decision.ruleId;
  }

  public getDeniedCommandPattern(fullCommand: string): string | null {
    const decision = this.evaluateCommandPolicy(fullCommand);
    if (decision.decision !== 'ask') {
      return null;
    }
    if (decision.source === 'legacy-denylist') return decision.pattern;
    return decision.source === 'rule' ? decision.ruleId : decision.safeguardId;
  }

  // Reset the config (useful for testing or new sessions)
  public reset(): void {
    this.sessionApprovals = new Set<string>();
    this.engineCache = null;
    this.decisionMemo.clear();
  }
}

const sessionConfigDescriptor = createAgentServiceDescriptor({
  name: 'SessionConfigService',
  lifecycle: 'cwd',
  create: () => new SessionConfigService(),
});
const processSessionConfig = new SessionConfigService();

// Preserve existing callers while isolating approvals and policy caches.
export const sessionConfigService = new Proxy(processSessionConfig, {
  get: (_target, property) => {
    const target =
      getAgentScopedService(sessionConfigDescriptor) ?? processSessionConfig;
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
