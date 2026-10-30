import * as fs from 'fs';
import * as path from 'path';

import { parse as parseJsonc, type ParseError } from 'jsonc-parser';

import {
  GeneralSettingsSchema,
  ManagedSettingsSchema,
  McpConfigSchema,
} from '@factory/common/settings';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  DiagnosticStatus,
  runDiagnosticProbes,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import {
  getRuntimeSettingsDiagnosticFailure,
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
  type SettingsHierarchyLevel,
} from '@factory/runtime/settings';

import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { ConfigurationDiagnosticId } from '@/services/diagnostics/enums';
import {
  createRuntimeSettingsDiagnosticResult,
  getRuntimeSettingsStartupFailure,
} from '@/services/diagnostics/RuntimeSettingsFailureStore';
import { formatJsoncParseError } from '@/services/mcp/mcpConfigDiagnostics';
import { getEffectiveSkillsResolution } from '@/skills/builtin';
import { SkillStatus } from '@/skills/enums';

interface ConfigurationIssue {
  type: ConfigurationDiagnosticId;
  scope: string;
  path: string;
  message: string;
}

const CONFIGURATION_CATEGORY = 'configuration';
const CONFIGURATION_TIMEOUT_MS = 10_000;

function toDiagnosticResult(issue: ConfigurationIssue): DiagnosticResult {
  // Skill discovery can continue after ignoring an invalid or shadowed skill,
  // so these remain warnings and do not make Doctor exit unsuccessfully.
  const isSkillIssue =
    issue.type === ConfigurationDiagnosticId.SkillCollision ||
    issue.type === ConfigurationDiagnosticId.SkillInvalid;
  return {
    id: issue.type,
    category: CONFIGURATION_CATEGORY,
    label: issue.path,
    status: isSkillIssue ? DiagnosticStatus.Warn : DiagnosticStatus.Fail,
    detail: issue.message,
    remediation: isSkillIssue
      ? 'Resolve or remove the conflicting skill definition.'
      : 'Fix the configuration file and rerun diagnostics.',
    data: {
      scope: issue.scope,
      path: issue.path,
    },
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  return fs.promises.stat(filePath).then(
    (stats) => stats.isFile(),
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  );
}

async function checkSettingsFile(
  folderPath: string,
  fileName: string,
  scope: string
): Promise<ConfigurationIssue[]> {
  const filePath = path.join(folderPath, fileName);
  if (!(await fileExists(filePath))) return [];

  const content = await fs.promises.readFile(filePath, 'utf-8');
  const errors: ParseError[] = [];
  const parsed = parseJsonc(content, errors);

  if (errors.length > 0) {
    return [
      {
        type: ConfigurationDiagnosticId.SettingsParse,
        scope,
        path: filePath,
        message: formatJsoncParseError(content, errors),
      },
    ];
  }

  const result = GeneralSettingsSchema.safeParse(parsed);
  if (!result.success) {
    return result.error.issues.map((issue) => ({
      type: ConfigurationDiagnosticId.SettingsParse,
      scope,
      path: filePath,
      message:
        issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message,
    }));
  }

  return [];
}

async function collectSettingsParseFailures(
  hierarchy: SettingsHierarchyLevel[]
): Promise<ConfigurationIssue[]> {
  const manager = getAgentSettingsManager();

  const seenPaths = new Set<string>();
  const checks: Array<Promise<ConfigurationIssue[]>> = [];

  for (const entry of hierarchy) {
    let folderPath: string | undefined;

    if (entry.folderPath) {
      folderPath = entry.folderPath;
    } else if (entry.level === SettingsLevel.User) {
      folderPath = manager.getUserPath();
    } else if (entry.level === SettingsLevel.Project) {
      folderPath = manager.getProjectPath() ?? undefined;
    } else {
      continue;
    }

    if (!folderPath) continue;

    for (const fileName of [SETTINGS_FILE_NAME, SETTINGS_LOCAL_FILE_NAME]) {
      const filePath = path.join(folderPath, fileName);
      if (seenPaths.has(filePath)) continue;
      seenPaths.add(filePath);

      checks.push(checkSettingsFile(folderPath, fileName, entry.level));
    }
  }

  const results = await Promise.all(checks);
  return results.flat();
}

async function checkMcpConfigFile(
  folderPath: string,
  scope: string
): Promise<ConfigurationIssue[]> {
  const filePath = path.join(folderPath, 'mcp.json');
  if (!(await fileExists(filePath))) return [];

  const content = await fs.promises.readFile(filePath, 'utf-8');
  const errors: ParseError[] = [];
  const parsed = parseJsonc(content, errors);

  if (errors.length > 0) {
    return [
      {
        type: ConfigurationDiagnosticId.McpParse,
        scope,
        path: filePath,
        message: formatJsoncParseError(content, errors),
      },
    ];
  }

  const result = McpConfigSchema.safeParse(parsed);
  if (!result.success) {
    return result.error.issues.map((issue) => ({
      type: ConfigurationDiagnosticId.McpParse,
      scope,
      path: filePath,
      message:
        issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message,
    }));
  }

  return [];
}

async function collectMcpParseFailures(): Promise<ConfigurationIssue[]> {
  const manager = getAgentSettingsManager();
  const checks: Array<Promise<ConfigurationIssue[]>> = [];
  const seenPaths = new Set<string>();

  const addCheck = (folderPath: string | null | undefined, scope: string) => {
    if (!folderPath) return;
    const filePath = path.join(folderPath, 'mcp.json');
    if (seenPaths.has(filePath)) return;
    seenPaths.add(filePath);
    checks.push(checkMcpConfigFile(folderPath, scope));
  };

  addCheck(manager.getUserPath(), SettingsLevel.User);
  addCheck(manager.getProjectPath(), SettingsLevel.Project);

  const results = await Promise.all(checks);
  return results.flat();
}

async function collectOrgOverrideFailures(): Promise<ConfigurationIssue[]> {
  const failures: ConfigurationIssue[] = [];
  const localPath = process.env.FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH;

  if (!localPath) return failures;

  if (!(await fileExists(localPath))) {
    failures.push({
      type: ConfigurationDiagnosticId.OrgOverride,
      scope: 'org',
      path: localPath,
      message: 'File not found',
    });
    return failures;
  }

  const content = await fs.promises.readFile(localPath, 'utf-8');
  const parseErrors: ParseError[] = [];
  const parsed = parseJsonc(content, parseErrors);

  if (parseErrors.length > 0) {
    failures.push({
      type: ConfigurationDiagnosticId.OrgOverride,
      scope: 'org',
      path: localPath,
      message: formatJsoncParseError(content, parseErrors),
    });
    return failures;
  }

  const validated = ManagedSettingsSchema.safeParse(parsed);
  if (!validated.success) {
    for (const issue of validated.error.issues) {
      failures.push({
        type: ConfigurationDiagnosticId.OrgOverride,
        scope: 'org',
        path: localPath,
        message:
          issue.path.length > 0
            ? `${issue.path.join('.')}: ${issue.message}`
            : issue.message,
      });
    }
  }

  return failures;
}

async function collectRuntimeSettingsFailures(): Promise<DiagnosticResult[]> {
  const failures: DiagnosticResult[] = [];

  const startupFailure = getRuntimeSettingsStartupFailure();
  if (startupFailure) {
    failures.push(startupFailure);
  }

  const runtimeFailure = await getRuntimeSettingsDiagnosticFailure();

  if (runtimeFailure) {
    failures.push(
      createRuntimeSettingsDiagnosticResult(
        runtimeFailure.path,
        runtimeFailure.message
      )
    );
  }

  return failures;
}

async function collectSkillFailures(): Promise<ConfigurationIssue[]> {
  // Dynamic skills are session-transient discoveries; only stable sources
  // belong in configuration diagnostics.
  const resolution = await getEffectiveSkillsResolution({
    excludeDynamic: true,
  });

  const collisionFailures = resolution.collisions.map(
    (collision): ConfigurationIssue => ({
      type: ConfigurationDiagnosticId.SkillCollision,
      scope: collision.duplicate.sourceLabel,
      path: collision.duplicate.filePath,
      message: `Skill name "${collision.name}" is defined more than once at the same level; the copy from ${collision.winner.sourceLabel} (${collision.winner.filePath}) wins and this one is ignored.`,
    })
  );

  const invalidFailures = resolution.records
    .filter((record) => record.status === SkillStatus.Invalid)
    .map((record): ConfigurationIssue => ({
      type: ConfigurationDiagnosticId.SkillInvalid,
      scope: record.sourceLabel,
      path: record.skill.filePath,
      message:
        record.skill.validationResult.errors.join('; ') || 'Invalid SKILL.md',
    }));

  return [...collisionFailures, ...invalidFailures];
}

function collectOutputStyleFailures(
  hierarchy: SettingsHierarchyLevel[]
): ConfigurationIssue[] {
  return hierarchy.flatMap((entry) => {
    const sourceLabel = entry.label ?? entry.origin ?? entry.level;
    return (entry.settings.outputStyles?.issues ?? []).map(
      (issue): ConfigurationIssue => ({
        type: ConfigurationDiagnosticId.OutputStyleInvalid,
        scope: sourceLabel,
        path: issue.filePath,
        message: `${sourceLabel}: ${issue.message}`,
      })
    );
  });
}

export async function collectDiagnostics(): Promise<DiagnosticResult[]> {
  const hierarchyPromise =
    getAgentSettingsManager().getSettingsHierarchyWithAttribution();
  const results = await runDiagnosticProbes({
    context: { timeoutMs: CONFIGURATION_TIMEOUT_MS },
    probes: [
      {
        id: ConfigurationDiagnosticId.SettingsParse,
        category: CONFIGURATION_CATEGORY,
        label: 'Settings files',
        run: async () =>
          (await collectSettingsParseFailures(await hierarchyPromise)).map(
            toDiagnosticResult
          ),
      },
      {
        id: ConfigurationDiagnosticId.McpParse,
        category: CONFIGURATION_CATEGORY,
        label: 'MCP configuration',
        run: async () =>
          (await collectMcpParseFailures()).map(toDiagnosticResult),
      },
      {
        id: ConfigurationDiagnosticId.OrgOverride,
        category: CONFIGURATION_CATEGORY,
        label: 'Managed settings',
        run: async () =>
          (await collectOrgOverrideFailures()).map(toDiagnosticResult),
      },
      {
        id: ConfigurationDiagnosticId.RuntimeSettings,
        category: CONFIGURATION_CATEGORY,
        label: 'Runtime settings',
        run: collectRuntimeSettingsFailures,
      },
      {
        id: ConfigurationDiagnosticId.SkillInvalid,
        category: CONFIGURATION_CATEGORY,
        label: 'Skills',
        run: async () => (await collectSkillFailures()).map(toDiagnosticResult),
      },
      {
        id: ConfigurationDiagnosticId.OutputStyleInvalid,
        category: CONFIGURATION_CATEGORY,
        label: 'Output styles',
        run: async () =>
          collectOutputStyleFailures(await hierarchyPromise).map(
            toDiagnosticResult
          ),
      },
    ],
  });

  return results.length > 0
    ? results
    : [
        {
          id: ConfigurationDiagnosticId.Valid,
          category: CONFIGURATION_CATEGORY,
          label: 'Configuration files',
          status: DiagnosticStatus.Pass,
          detail: 'No configuration issues found',
        },
      ];
}
