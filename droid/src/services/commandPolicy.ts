import os from 'node:os';

import {
  BUILTIN_PERMISSION_RULES,
  BUILTIN_SUPERSEDED_DEFAULTS,
  type PermissionRule,
} from '@factory/common/policy';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  CommandPolicyEngine,
  CommandPolicyMode,
  CommandPolicyScope,
  type CommandPolicyRuleSource,
  type PolicyDecision,
  type ShellLowering,
} from '@factory/utils/rules';

import {
  DEFAULT_COMMAND_ALLOWLIST,
  DEFAULT_COMMAND_BLOCKLIST,
  DEFAULT_COMMAND_DENYLIST,
  NEUTRAL_FILTER_COMMANDS,
} from '@/services/constants';
import type {
  CommandPolicyComparison,
  CommandPolicySettings,
} from '@/services/types';

import type { SettingsPermissionRuleSource } from '@factory/runtime/settings';

const builtinRuleIds = new Set(BUILTIN_PERMISSION_RULES.map(({ id }) => id));
const defaultLegacyPatterns = new Set([
  ...DEFAULT_COMMAND_ALLOWLIST,
  ...DEFAULT_COMMAND_DENYLIST,
  ...DEFAULT_COMMAND_BLOCKLIST,
]);

function safeMatchIdentifier(
  value: string,
  knownValues: ReadonlySet<string>
): string {
  // Even hashes can reveal low-entropy customer values through guessing.
  return knownValues.has(value) ? value : 'custom';
}

function decisionMatchIdentifier(decision: PolicyDecision): string | undefined {
  if (decision.decision === 'no-match') return undefined;

  switch (decision.source) {
    case 'legacy-allowlist':
      return decision.patterns
        .map((pattern) => safeMatchIdentifier(pattern, defaultLegacyPatterns))
        .join(',');
    case 'legacy-blocklist':
    case 'legacy-denylist':
      return safeMatchIdentifier(decision.pattern, defaultLegacyPatterns);
    case 'rule':
      return safeMatchIdentifier(decision.ruleId, builtinRuleIds);
    case 'runtime-safeguard':
      return decision.safeguardId;
    default:
      return undefined;
  }
}

export function getCommandPolicyComparisonLogMetadata({
  legacy,
  rules,
}: CommandPolicyComparison) {
  // Reuse flat logging fields. Never include commands, custom match strings,
  // rule reasons, or settings paths, even when the flag is enabled internally.
  return {
    previousState: legacy.decision,
    newState: rules.decision,
    state: rules.decision,
    pattern: decisionMatchIdentifier(legacy),
    ruleId: decisionMatchIdentifier(rules),
    reason: legacy.decision === 'no-match' ? 'no-match' : legacy.source,
    source: rules.decision === 'no-match' ? 'no-match' : rules.source,
  };
}

function toCommandPolicyScope(
  level: SettingsLevel
): CommandPolicyScope | undefined {
  switch (level) {
    case SettingsLevel.Org:
      return CommandPolicyScope.Org;
    case SettingsLevel.Runtime:
      return CommandPolicyScope.Runtime;
    case SettingsLevel.Folder:
      return CommandPolicyScope.Folder;
    case SettingsLevel.Project:
      return CommandPolicyScope.Project;
    case SettingsLevel.User:
      return CommandPolicyScope.User;
    case SettingsLevel.Dynamic:
      return CommandPolicyScope.Dynamic;
    case SettingsLevel.BuiltIn:
      return CommandPolicyScope.Builtin;
    default:
      return undefined;
  }
}

function toCommandPolicyRuleSources(
  sources: readonly SettingsPermissionRuleSource[]
): CommandPolicyRuleSource[] {
  return sources.flatMap((source) => {
    const scope = toCommandPolicyScope(source.level);
    return scope === undefined
      ? []
      : [
          {
            sourceId: source.sourceId,
            scope,
            config: source.config,
            legacyLists: source.legacyLists,
          },
        ];
  });
}

export function createCommandPolicyEngine(options: {
  mode: CommandPolicyMode;
  settings: CommandPolicySettings;
  lowering: ShellLowering;
  builtinRules?: readonly PermissionRule[];
}): CommandPolicyEngine {
  const platform = os.platform();
  // Windows desktop supplies a Unicode-safe home. Normalize host facts only;
  // POSIX ~ must still use the shell home, not the Factory config override.
  const homeDirectory =
    platform === 'win32'
      ? getFactoryHome().replaceAll('\\', '/')
      : os.homedir();
  return new CommandPolicyEngine({
    mode: options.mode,
    sources:
      options.mode === CommandPolicyMode.Legacy
        ? []
        : toCommandPolicyRuleSources(
            options.settings.permissionRuleSources.ordered
          ),
    legacyLists: {
      allowlist: [...options.settings.legacyLists.allowlist],
      denylist: [...options.settings.legacyLists.denylist],
      blocklist: [...options.settings.legacyLists.blocklist],
    },
    builtinRules: options.builtinRules ?? BUILTIN_PERMISSION_RULES,
    builtinSupersededDefaults: BUILTIN_SUPERSEDED_DEFAULTS,
    neutralFilters: NEUTRAL_FILTER_COMMANDS,
    lowering: options.lowering,
    // Host facts belong at the CLI boundary, not in the universal parser.
    // The engine snapshots them alongside settings for its decision memo.
    runtimeContext: { platform, homeDirectory },
  });
}
