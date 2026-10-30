import { readFile } from 'node:fs/promises';

import { z } from 'zod';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  BUILTIN_PERMISSION_RULES,
  PERMISSION_RULES_CONFIG_VERSION,
  type PermissionRule,
} from '@factory/common/policy';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  SettingsOrigin,
  SettingsRuleResolutionDiagnosticCode,
} from '@factory/runtime/settings';
import { toError } from '@factory/utils/errors';
import {
  CommandPolicyMode,
  HandWrittenLowering,
  isCommandPolicySourceSkipped,
} from '@factory/utils/rules';

import type {
  ParsedRulesFile,
  RulesCheckOptions,
  RulesCheckReport,
  RulesCheckResult,
} from '@/entrypoints/rules/types';
import { createCommandPolicyEngine } from '@/services/commandPolicy';
import { getSettingsService } from '@/services/SettingsService';
import type { CommandPolicySettings } from '@/services/types';
import { exitWithCode } from '@/utils/exitWithCode';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { SettingsRuleResolutionDiagnostic } from '@factory/runtime/settings';
import type { CommandPolicyEngine, ShellLowering } from '@factory/utils/rules';

const SETTINGS_DIAGNOSTIC_FAILED: Record<
  SettingsRuleResolutionDiagnosticCode,
  boolean
> = {
  [SettingsRuleResolutionDiagnosticCode.SourceUnreadable]: true,
  [SettingsRuleResolutionDiagnosticCode.OriginExcluded]: true,
  [SettingsRuleResolutionDiagnosticCode.WorkspaceUntrusted]: false,
};

/**
 * Accept a full config or a bare rule array. Container and rule validation
 * belong to CommandPolicyEngine; reject settings wrappers with actionable help.
 */
export function parseRulesFileContents(text: string): ParsedRulesFile {
  try {
    const parsed: unknown = JSON.parse(text);
    const settingsFile = z.record(z.unknown()).safeParse(parsed);
    if (
      settingsFile.success &&
      Object.hasOwn(settingsFile.data, 'permissionRules')
    ) {
      return {
        error:
          'this is a settings file. Run droid rules check without --file to check resolved settings, or extract permissionRules into a standalone {version, rules} file',
      };
    }
    return {
      config: Array.isArray(parsed)
        ? { version: PERMISSION_RULES_CONFIG_VERSION, rules: parsed }
        : parsed,
    };
  } catch (error) {
    return { error: `not valid JSON: ${toError(error).message}` };
  }
}

function reportFailed(report: RulesCheckReport): boolean {
  return (
    report.sources.some(({ status }) => isCommandPolicySourceSkipped(status)) ||
    report.invalid.length > 0 ||
    report.failedTests.length > 0 ||
    report.settingsDiagnostics.some(
      ({ code }) => SETTINGS_DIAGNOSTIC_FAILED[code]
    )
  );
}

export function buildRulesCheckReport(options: {
  engine: CommandPolicyEngine;
  previewEngine?: CommandPolicyEngine;
  lowering: ShellLowering;
  settingsDiagnostics?: readonly SettingsRuleResolutionDiagnostic[];
  command?: string;
}): RulesCheckResult {
  const compilation = options.engine.getCompilationReport();
  const report: RulesCheckReport = {
    loweringKind: options.lowering.kind,
    settingsDiagnostics: options.settingsDiagnostics ?? [],
    ...compilation,
  };
  const failed = reportFailed(report);
  return {
    report:
      !failed && options.command !== undefined
        ? {
            ...report,
            preview: {
              command: options.command,
              ...(options.previewEngine ?? options.engine).explain(
                options.command
              ),
            },
          }
        : report,
    failed,
  };
}

function quotePreviewValue(value: string): string {
  return JSON.stringify(sanitizeTerminalDisplayText(value, { stripSgr: true }));
}

function formatSettingsDiagnostics(
  diagnostics: readonly SettingsRuleResolutionDiagnostic[]
): string[] {
  return diagnostics.map(
    (diagnostic) =>
      `settings ${diagnostic.code} (${diagnostic.sourceId}): ${diagnostic.message}`
  );
}

export function formatRulesCheckReport(report: RulesCheckReport): string {
  const lines: string[] = [];

  if (report.preview !== undefined) {
    const { command, decision } = report.preview;
    lines.push(`command: ${quotePreviewValue(command)}`);
    lines.push(`decision: ${decision.decision}`);
    if (decision.decision !== 'no-match') {
      if (decision.source === 'rule') {
        lines.push(`rule: ${quotePreviewValue(decision.ruleId)}`);
      } else if (decision.source === 'runtime-safeguard') {
        lines.push(
          `built-in safety: ${quotePreviewValue(decision.safeguardId)}`
        );
      }
    }
    return `${lines.join('\n')}\n`;
  }

  for (const source of report.sources) {
    lines.push(`source ${source.sourceId} (${source.scope}): ${source.status}`);
    if (source.message !== undefined) {
      lines.push(`    ${source.message}`);
    }
    if (source.duplicateIds !== undefined) {
      lines.push(`    duplicate ids: ${source.duplicateIds.join(', ')}`);
    }
  }
  for (const rule of report.active) {
    lines.push(
      `ok ${rule.id} (${rule.decision}, ${rule.tests} tests, ${rule.sourceId})`
    );
  }
  for (const rule of report.tombstones) {
    lines.push(`tombstone ${rule.id} (${rule.sourceId})`);
  }
  for (const rule of report.shadowed) {
    lines.push(
      `shadowed ${rule.id} (${rule.sourceId}, by ${rule.shadowedBySourceId})`
    );
  }
  for (const rule of report.failedTests) {
    lines.push(`failed ${rule.id} (${rule.sourceId})`);
    for (const failure of rule.failures) {
      lines.push(`    ${failure}`);
    }
  }
  for (const rule of report.invalid) {
    lines.push(`invalid ${rule.id} (${rule.sourceId}): ${rule.message}`);
  }
  for (const rule of report.inactiveBuiltins) {
    lines.push(
      `inactive ${rule.id} (missing list entries: ${rule.missingEntries.join(', ')})`
    );
  }
  lines.push(...formatSettingsDiagnostics(report.settingsDiagnostics));

  lines.push(
    [
      `${report.active.length} active`,
      `${report.tombstones.length} tombstones`,
      `${report.shadowed.length} shadowed`,
      `${report.invalid.length} invalid`,
      `${report.failedTests.length} failed`,
      `${report.inactiveBuiltins.length} inactive builtins`,
    ].join(', ')
  );
  return `${lines.join('\n')}\n`;
}

function filePolicySettings(
  filePath: string,
  config: unknown
): CommandPolicySettings {
  return {
    revision: 0,
    permissionRuleSources: {
      ordered: [
        {
          sourceId: `file:${filePath}`,
          level: SettingsLevel.User,
          origin: SettingsOrigin.UserSettings,
          displayName: filePath,
          filePath,
          config,
        },
      ],
      diagnostics: [],
    },
    legacyLists: { allowlist: [], denylist: [], blocklist: [] },
  };
}

async function collectPolicySettings(options: RulesCheckOptions): Promise<
  | {
      settings: CommandPolicySettings;
      builtinRules: readonly PermissionRule[];
    }
  | { error: string }
> {
  if (options.file !== undefined) {
    let text: string;
    try {
      text = await readFile(options.file, 'utf-8');
    } catch (error) {
      return {
        error: `cannot read ${options.file}: ${toError(error).message}`,
      };
    }
    const parsed = parseRulesFileContents(text);
    if ('error' in parsed) {
      return { error: `cannot check ${options.file}: ${parsed.error}` };
    }
    return {
      settings: filePolicySettings(options.file, parsed.config),
      builtinRules: [],
    };
  }

  await getSettingsService().initialize();
  return {
    settings: getSettingsService().getCommandPolicySettings(),
    builtinRules: BUILTIN_PERMISSION_RULES,
  };
}

export async function runCheck(options: RulesCheckOptions): Promise<void> {
  if (options.command !== undefined && options.command.trim().length === 0) {
    process.stderr.write('--command must be a non-empty shell command\n');
    await exitWithCode(1);
    return;
  }
  const lowering = new HandWrittenLowering();
  const selection = await collectPolicySettings(options);
  if ('error' in selection) {
    process.stderr.write(`${selection.error}\n`);
    await exitWithCode(1);
    return;
  }

  const engine = createCommandPolicyEngine({
    mode: CommandPolicyMode.Rules,
    settings: selection.settings,
    lowering,
    builtinRules: selection.builtinRules,
  });
  // Always validate the configured rules, even when execution uses legacy
  // policy. Standalone files deliberately have no execution-mode dependency.
  const previewEngine =
    options.command !== undefined &&
    options.file === undefined &&
    !getFlag(FactoryFeatureFlags.CliRulesEngine)
      ? createCommandPolicyEngine({
          mode: CommandPolicyMode.Legacy,
          settings: selection.settings,
          lowering,
        })
      : engine;
  const { report, failed } = buildRulesCheckReport({
    engine,
    previewEngine,
    lowering,
    settingsDiagnostics: selection.settings.permissionRuleSources.diagnostics,
    command: options.command,
  });

  process.stdout.write(
    options.json === true
      ? `${JSON.stringify(report, null, 2)}\n`
      : formatRulesCheckReport(report)
  );
  if (
    options.json !== true &&
    report.preview !== undefined &&
    report.settingsDiagnostics.length > 0
  ) {
    process.stderr.write(
      `${formatSettingsDiagnostics(report.settingsDiagnostics).join('\n')}\n`
    );
  }
  if (failed) {
    await exitWithCode(1);
  }
}
