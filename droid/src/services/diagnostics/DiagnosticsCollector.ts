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
  formatHookSettingsIssue,
  formatJsoncParseError,
  getRuntimeSettingsDiagnosticFailure,
  parseJsoncText,
  parseManagedSettingsBytes,
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
  type SettingsHierarchyLevel,
} from '@factory/runtime/settings';

import { findCollidingServerNames } from '@/mcp/utils';
import {
  getAgentMcpSettingsManager,
  getAgentSettingsManager,
} from '@/runtime/agent/AgentRuntimeSettings';
import { ConfigurationDiagnosticId } from '@/services/diagnostics/enums';
import {
  createRuntimeSettingsDiagnosticResult,
  getRuntimeSettingsStartupFailure,
} from '@/services/diagnostics/RuntimeSettingsFailureStore';
import { getEffectiveSkillsResolution } from '@/skills/builtin';
import { SkillStatus } from '@/skills/enums';

type ConfigurationIssueType = Exclude<
  ConfigurationDiagnosticId,
  ConfigurationDiagnosticId.Valid | ConfigurationDiagnosticId.RuntimeSettings
>;

interface ConfigurationIssue {
  type: ConfigurationIssueType;
  message: string;
  data:
    | { scope: string; path: string }
    | { servers: Array<{ name: string; level: SettingsLevel }> };
}

const CONFIGURATION_CATEGORY = 'configuration';
const CONFIGURATION_TIMEOUT_MS = 10_000;

const CONFIGURATION_RESULTS = {
  [ConfigurationDiagnosticId.SettingsParse]: {
    status: DiagnosticStatus.Fail,
    remediation: 'Fix the configuration file and rerun diagnostics.',
  },
  [ConfigurationDiagnosticId.McpParse]: {
    status: DiagnosticStatus.Fail,
    remediation: 'Fix the configuration file and rerun diagnostics.',
  },
  [ConfigurationDiagnosticId.McpServerScriptPathCollision]: {
    // Servers still run; their Script paths change.
    status: DiagnosticStatus.Warn,
    remediation:
      'Rename these servers so that each has a distinct plain Script path.',
  },
  [ConfigurationDiagnosticId.McpServerCaseCollision]: {
    // Servers still run; tool selection can become ambiguous or broader.
    status: DiagnosticStatus.Warn,
    remediation:
      'Rename these servers so that no two names differ only in case.',
  },
  [ConfigurationDiagnosticId.OrgOverride]: {
    status: DiagnosticStatus.Fail,
    remediation: 'Fix the configuration file and rerun diagnostics.',
  },
  [ConfigurationDiagnosticId.SkillCollision]: {
    // Discovery continues with the winning definition.
    status: DiagnosticStatus.Warn,
    remediation: 'Resolve or remove the conflicting skill definition.',
  },
  [ConfigurationDiagnosticId.SkillInvalid]: {
    // Discovery continues without the invalid skill.
    status: DiagnosticStatus.Warn,
    remediation: 'Resolve or remove the conflicting skill definition.',
  },
  [ConfigurationDiagnosticId.OutputStyleInvalid]: {
    status: DiagnosticStatus.Fail,
    remediation: 'Fix the configuration file and rerun diagnostics.',
  },
  [ConfigurationDiagnosticId.HookInvalid]: {
    // Loading continues after ignoring or defaulting the invalid entry.
    status: DiagnosticStatus.Warn,
    remediation: 'Fix the configuration file and rerun diagnostics.',
  },
} satisfies Record<
  ConfigurationIssueType,
  Pick<DiagnosticResult, 'status' | 'remediation'>
>;

function toDiagnosticResult(issue: ConfigurationIssue): DiagnosticResult {
  return {
    id: issue.type,
    category: CONFIGURATION_CATEGORY,
    label:
      'servers' in issue.data
        ? issue.data.servers.map(({ name }) => name).join(', ')
        : issue.data.path,
    ...CONFIGURATION_RESULTS[issue.type],
    detail: issue.message,
    data: issue.data,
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
  const { value: parsed, error } = parseJsoncText(content);

  if (error) {
    return [
      {
        type: ConfigurationDiagnosticId.SettingsParse,
        data: { scope, path: filePath },
        message: error,
      },
    ];
  }

  const result = GeneralSettingsSchema.safeParse(parsed);
  if (!result.success) {
    return result.error.issues.map((issue) => ({
      type: ConfigurationDiagnosticId.SettingsParse,
      data: { scope, path: filePath },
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
        data: { scope, path: filePath },
        message: formatJsoncParseError(content, errors),
      },
    ];
  }

  const result = McpConfigSchema.safeParse(parsed);
  if (!result.success) {
    return result.error.issues.map((issue) => ({
      type: ConfigurationDiagnosticId.McpParse,
      data: { scope, path: filePath },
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

async function collectMcpNameCollisions(): Promise<ConfigurationIssue[]> {
  const sources = await getAgentMcpSettingsManager().getMcpConfigSources();
  const { scriptPath, caseFold } = findCollidingServerNames(
    Object.keys(sources)
  );
  const issue = (
    type: ConfigurationIssueType,
    names: string[],
    consequence: string
  ): ConfigurationIssue => ({
    type,
    data: { servers: names.map((name) => ({ name, level: sources[name] })) },
    message: `MCP servers ${names
      .map((name) => `"${name}" (${sources[name]})`)
      .join(', ')} ${consequence}`,
  });
  return [
    ...scriptPath.map(({ segment, names, keeper }) =>
      issue(
        ConfigurationDiagnosticId.McpServerScriptPathCollision,
        names,
        `map to the Script path tools.mcp.${segment}: while two or more of them have listed their tools, ${keeper ? `every one but "${keeper}"` : 'each'} gets a suffixed path instead, which can change as servers connect and disconnect.`
      )
    ),
    ...caseFold.map((names) =>
      issue(
        ConfigurationDiagnosticId.McpServerCaseCollision,
        names,
        'differ only in case. For a tool they share, a plain id (mcp_<server>_<tool> or <server>___<tool>) names all of them. A grant by that id is skipped as ambiguous; a denial covers all of them without a warning. Use mcp:<server>/<tool> with the exact server name to grant one. An mcp: denial, and an mcp: selector that spells none of them exactly, name all of these servers (a tool name in the selector still matches exactly). A custom droid that allows a tool on one of them but not the same tool on another loses that tool in its subagents.'
      )
    ),
  ];
}

async function collectOrgOverrideFailures(): Promise<ConfigurationIssue[]> {
  const failures: ConfigurationIssue[] = [];
  const localPath = process.env.FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH;

  if (!localPath) return failures;

  if (!(await fileExists(localPath))) {
    failures.push({
      type: ConfigurationDiagnosticId.OrgOverride,
      data: { scope: 'org', path: localPath },
      message: 'File not found',
    });
    return failures;
  }

  const { value: parsed, error } = parseManagedSettingsBytes(
    await fs.promises.readFile(localPath)
  );

  if (error) {
    failures.push({
      type: ConfigurationDiagnosticId.OrgOverride,
      data: { scope: 'org', path: localPath },
      message: error,
    });
    return failures;
  }

  const validated = ManagedSettingsSchema.safeParse(parsed);
  if (!validated.success) {
    for (const issue of validated.error.issues) {
      failures.push({
        type: ConfigurationDiagnosticId.OrgOverride,
        data: { scope: 'org', path: localPath },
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
      data: {
        scope: collision.duplicate.sourceLabel,
        path: collision.duplicate.filePath,
      },
      message: `Skill name "${collision.name}" is defined more than once at the same level; the copy from ${collision.winner.sourceLabel} (${collision.winner.filePath}) wins and this one is ignored.`,
    })
  );

  const invalidFailures = resolution.records
    .filter((record) => record.status === SkillStatus.Invalid)
    .map((record): ConfigurationIssue => ({
      type: ConfigurationDiagnosticId.SkillInvalid,
      data: { scope: record.sourceLabel, path: record.skill.filePath },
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
        data: { scope: sourceLabel, path: issue.filePath },
        message: `${sourceLabel}: ${issue.message}`,
      })
    );
  });
}

function collectHookFailures(
  hierarchy: readonly SettingsHierarchyLevel[]
): ConfigurationIssue[] {
  return hierarchy.flatMap((entry) =>
    (entry.settings.hookIssues ?? []).map((issue): ConfigurationIssue => ({
      type: ConfigurationDiagnosticId.HookInvalid,
      data: {
        scope: entry.label ?? entry.origin ?? entry.level,
        path: issue.source,
      },
      message: formatHookSettingsIssue(issue),
    }))
  );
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
      {
        id: ConfigurationDiagnosticId.HookInvalid,
        category: CONFIGURATION_CATEGORY,
        label: 'Hooks',
        run: async () =>
          collectHookFailures(await hierarchyPromise).map(toDiagnosticResult),
      },
      {
        id: ConfigurationDiagnosticId.McpServerScriptPathCollision,
        category: CONFIGURATION_CATEGORY,
        label: 'MCP server names',
        run: async () =>
          (await collectMcpNameCollisions()).map(toDiagnosticResult),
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
