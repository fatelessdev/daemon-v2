import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import {
  CustomCommand,
  CustomCommandSettings,
  CustomDroid,
  CustomDroidSettings,
  HookConfig,
  HookSettings,
  HookSettingsIssue,
  HookSettingsIssueOutcome,
  InstalledPluginEntry,
  InstalledPluginsRegistry,
  McpConfigSchema,
  McpServerConfig,
  McpSettings,
  OutputStyleSettings,
  Settings,
  Skill,
  SkillSettings,
  CommandSource,
} from '@factory/common/settings';
import { DroidHookEventSchema } from '@factory/droid-sdk-core/protocol/droid';
import {
  DroidLocation,
  SettingsLevel,
  SkillLocation,
  DroidLocation as DroidLocationEnum,
  SettingsLevel as SettingsLevelEnum,
  SkillLocation as SkillLocationEnum,
} from '@factory/droid-sdk-core/protocol/settings';
import { logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import {
  bracePluginEnvVars,
  expandPluginEnvVars,
  mergeOutputStyleSettings,
  referencesPluginData,
  toClassifiedError,
} from '@factory/utils/settings';
import { sanitizeSkillName } from '@factory/utils/skills';

import {
  directoryExists,
  createPluginOutputStyleId,
  fileExists,
  findCommandFiles,
  findSkillDirectories,
  loadDroidFile,
  loadOutputStyleFile,
  loadSkillFile,
} from '../../frontmatter/src';
import {
  AGENT_PLUGIN_SCHEMA_PREFIX,
  PLUGIN_SCOPE_PRECEDENCE_RANK,
} from './constants';
import { PluginComponentAccess } from './enums';
import { pluginComponentAccess } from './pluginAccess';
import { readClaudeMcpDocument } from './pluginCopy';
import { bindHooksToPlugin, readPluginHooks } from './pluginHooks';
import { PluginLoadResult, PluginLoadWarning } from './types';

import type { PluginRegistry } from './PluginRegistry';
import type { PluginPaths } from '@factory/common/cli';

const DROIDS_DIR = 'droids';
const SKILLS_DIR = 'skills';
const COMMANDS_DIR = 'commands';
const OUTPUT_STYLES_DIR = 'output-styles';
const MCP_FILE = 'mcp.json';
const SKILL_PROMPT_FILE = 'SKILL.md';

function pickEntryByScopePrecedence(
  entries: InstalledPluginEntry[]
): InstalledPluginEntry | undefined {
  let best: InstalledPluginEntry | undefined;
  let bestRank = Number.MAX_SAFE_INTEGER;
  for (const entry of entries) {
    const rank =
      PLUGIN_SCOPE_PRECEDENCE_RANK.get(entry.scope) ?? Number.MAX_SAFE_INTEGER;
    // Seed from the first entry so a non-empty list always yields one even if
    // no scope is ranked; ties keep the earliest entry.
    if (best === undefined || rank < bestRank) {
      best = entry;
      bestRank = rank;
    }
  }
  return best;
}

/** A document that declares an Agent Plugins `$schema`, of any version. */
const AgentPluginsDocumentSchema = z.object({
  $schema: z.string().startsWith(AGENT_PLUGIN_SCHEMA_PREFIX),
});

/** Expands one plugin's path variables in its own text. */
type ExpandPluginText = (text: string) => string;

type PluginMcpServer = z.output<typeof McpConfigSchema>['mcpServers'][string];

function braceRecordValues(
  record: Readonly<Record<string, string>>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key,
      bracePluginEnvVars(value),
    ])
  );
}

/**
 * Bind a plugin MCP server to its plugin's paths. The command, args and url
 * get the paths here. `env` and `headers` keep the variables, braced, for
 * the connection-time `${VAR}` resolver to read from `plugin` in the same
 * pass as the server's other references; it would read a `${...}` inside a
 * path inserted here as one more reference. Expansion erases a reference, so
 * whether the server names the data directory is decided first.
 */
function bindMcpServerToPlugin(
  server: Readonly<PluginMcpServer>,
  paths: Readonly<PluginPaths>
): McpServerConfig {
  const expand = (text: string) => expandPluginEnvVars(text, paths);
  const texts =
    server.type === 'stdio'
      ? [server.command, ...server.args, ...Object.values(server.env ?? {})]
      : [server.url, ...Object.values(server.headers ?? {})];
  const plugin = {
    root: paths.root,
    ...(texts.some(referencesPluginData) && { data: paths.data }),
  };
  if (server.type === 'stdio') {
    return {
      ...server,
      command: expand(server.command),
      args: server.args.map(expand),
      ...(server.env && { env: braceRecordValues(server.env) }),
      plugin,
    };
  }
  return {
    ...server,
    url: expand(server.url),
    ...(server.headers && { headers: braceRecordValues(server.headers) }),
    plugin,
  };
}

function scopeToLocation(scope: SettingsLevel): DroidLocation {
  // Org and User scopes both map to Personal location
  return scope === SettingsLevelEnum.Project
    ? DroidLocationEnum.Project
    : DroidLocationEnum.Personal;
}

function scopeToSkillLocation(scope: SettingsLevel): SkillLocation {
  // Org and User scopes both map to Personal location
  return scope === SettingsLevelEnum.Project
    ? SkillLocationEnum.Project
    : SkillLocationEnum.Personal;
}

async function loadCommandFile(
  filePath: string
): Promise<CustomCommand | null> {
  try {
    const stats = await fs.promises.stat(filePath);
    const fileName = path.basename(filePath);
    const name = fileName.replace(/\.[^.]+$/, '');

    const content = await fs.promises.readFile(filePath, 'utf-8');
    const firstLine = content.split('\n')[0] || '';
    const description = firstLine.startsWith('#')
      ? firstLine.replace(/^#\s*/, '')
      : `Custom command: ${name}`;

    // eslint-disable-next-line no-bitwise
    const isExecutable = (stats.mode & 0o111) !== 0;

    return {
      name,
      description,
      source: CommandSource.Plugin,
      filePath,
      isExecutable,
    };
  } catch (err) {
    logWarn('Failed to load plugin command file', {
      cause: toClassifiedError(err, 'Plugin command could not be read'),
    });
    return null;
  }
}

function mergeDroids(
  existing: CustomDroidSettings | undefined,
  incoming: CustomDroidSettings | undefined
): CustomDroidSettings | undefined {
  if (!existing && !incoming) return undefined;
  if (!existing) return incoming;
  if (!incoming) return existing;

  const merged = [...(existing.customDroids || [])];
  const existingNames = new Set(merged.map((d) => d.metadata.name));

  for (const droid of incoming.customDroids || []) {
    if (!existingNames.has(droid.metadata.name)) {
      merged.push(droid);
    }
  }

  return { customDroids: merged };
}

function mergeSkills(
  existing: SkillSettings | undefined,
  incoming: SkillSettings | undefined
): SkillSettings | undefined {
  if (!existing && !incoming) return undefined;

  const merged: SkillSettings = [];
  const seenNames = new Set<string>();
  for (const skill of [...(existing ?? []), ...(incoming ?? [])]) {
    const name = sanitizeSkillName(skill.metadata.name);
    // Effectively-unnamed skills have no dedupe identity; pass them through
    // so the resolver can surface each one as Invalid.
    if (name && seenNames.has(name)) continue;
    merged.push(skill);
    if (name) seenNames.add(name);
  }

  return merged;
}

function mergeCommands(
  existing: CustomCommandSettings | undefined,
  incoming: CustomCommandSettings | undefined
): CustomCommandSettings | undefined {
  if (!existing && !incoming) return undefined;
  if (!existing) return incoming;
  if (!incoming) return existing;

  const merged = [...existing];
  const existingNames = new Set(merged.map((c) => c.name));

  for (const command of incoming) {
    if (!existingNames.has(command.name)) {
      merged.push(command);
    }
  }

  return merged;
}

function mergeHooks(
  existing: HookSettings | undefined,
  incoming: HookSettings | undefined
): HookSettings | undefined {
  if (!existing && !incoming) return undefined;
  if (!existing) return incoming;
  if (!incoming) return existing;

  const merged: HookSettings = { ...existing };

  for (const key of DroidHookEventSchema.options) {
    const existingHooks: HookConfig[] = merged[key] || [];
    const incomingHooks: HookConfig[] = incoming[key] || [];
    if (incomingHooks.length > 0) {
      merged[key] = [...existingHooks, ...incomingHooks];
    }
  }

  return merged;
}

function mergeMcp(
  existing: McpSettings | undefined,
  incoming: McpSettings | undefined
): McpSettings | undefined {
  if (!existing && !incoming) return undefined;
  if (!existing) return incoming;
  if (!incoming) return existing;

  return {
    mcpServers: {
      ...existing.mcpServers,
      ...incoming.mcpServers,
    },
  };
}

export class PluginLoader {
  /** Locates each plugin's data directory. */
  private readonly registry: PluginRegistry;

  constructor(registry: PluginRegistry) {
    this.registry = registry;
  }

  /**
   * Load components for every plugin in `installedPlugins` (already filtered
   * to the plugins enabled at `scope`). Entries are content sources: install
   * scope only records where the enablement write went (see
   * PluginInstaller.install) and must not gate loading, or a project-enabled
   * plugin installed at user scope would silently never load. Droid/skill
   * locations therefore map from `scope`, not `entry.scope`.
   */
  async loadAllInstalledPlugins(
    installedPlugins: InstalledPluginsRegistry,
    scope: SettingsLevel
  ): Promise<PluginLoadResult> {
    const pluginsToLoad: Array<{
      pluginId: string;
      entry: InstalledPluginEntry;
    }> = [];
    for (const [pluginId, entries] of Object.entries(
      installedPlugins.plugins
    )) {
      const entry = pickEntryByScopePrecedence(entries);
      if (entry) {
        pluginsToLoad.push({ pluginId, entry });
      }
    }

    const discoveryStart = performance.now();
    const loadedResults = await Promise.all(
      pluginsToLoad.map(({ pluginId, entry }) =>
        this.loadPluginComponentsWithWarnings(
          pluginId,
          entry.installPath,
          scope,
          {
            access: pluginComponentAccess(entry),
          }
        )
      )
    );

    if (pluginsToLoad.length > 0) {
      try {
        Metrics.recordHistogram(
          Metric.PLUGIN_DISCOVERY_BATCH_LATENCY_MS,
          performance.now() - discoveryStart,
          { settingsScope: scope }
        );
      } catch (error) {
        logWarn('Failed to record plugin discovery latency', {
          state: scope,
          reason: error instanceof Error ? 'error' : 'non-error',
        });
      }
    }

    // Merge all loaded settings and collect warnings
    let mergedSettings: Settings = {};
    const allWarnings: PluginLoadWarning[] = [];
    const hookIssues: HookSettingsIssue[] = [];

    for (const result of loadedResults) {
      mergedSettings = {
        droids: mergeDroids(mergedSettings.droids, result.settings.droids),
        skills: mergeSkills(mergedSettings.skills, result.settings.skills),
        commands: mergeCommands(
          mergedSettings.commands,
          result.settings.commands
        ),
        outputStyles: mergeOutputStyleSettings(
          mergedSettings.outputStyles,
          result.settings.outputStyles
        ),
        hooks: mergeHooks(mergedSettings.hooks, result.settings.hooks),
        mcp: mergeMcp(mergedSettings.mcp, result.settings.mcp),
      };
      allWarnings.push(...result.warnings);
      hookIssues.push(...(result.settings.hookIssues ?? []));
    }
    if (hookIssues.length > 0) mergedSettings.hookIssues = hookIssues;

    return { settings: mergedSettings, warnings: allWarnings };
  }

  async loadPluginComponents(
    pluginCachePath: string,
    scope: SettingsLevel = SettingsLevelEnum.User
  ): Promise<Settings> {
    const result = await this.loadPluginComponentsWithWarnings(
      'unknown',
      pluginCachePath,
      scope
    );
    return result.settings;
  }

  async loadPluginComponentsWithWarnings(
    pluginId: string,
    pluginCachePath: string,
    scope: SettingsLevel = SettingsLevelEnum.User,
    options: {
      access: PluginComponentAccess;
    } = { access: PluginComponentAccess.Full }
  ): Promise<PluginLoadResult> {
    const warnings: PluginLoadWarning[] = [];
    const paths: PluginPaths = {
      root: pluginCachePath,
      data: this.registry.getPluginDataPath(pluginId),
    };
    const expand = (text: string) => expandPluginEnvVars(text, paths);

    const [
      droidsResult,
      skillsResult,
      commandsResult,
      outputStylesResult,
      hooksResult,
      mcpResult,
    ] = await Promise.all([
      this.loadDroidsWithWarnings(pluginId, pluginCachePath, scope, expand),
      this.loadSkillsWithWarnings(pluginId, pluginCachePath, scope, expand),
      this.loadCommandsWithWarnings(pluginId, pluginCachePath),
      options.access === PluginComponentAccess.Portable
        ? Promise.resolve({ data: undefined, warnings: [] })
        : this.loadOutputStylesWithWarnings(pluginId, pluginCachePath, expand),
      this.loadHooksWithWarnings(pluginId, paths),
      options.access === PluginComponentAccess.Portable
        ? Promise.resolve({ data: undefined, warnings: [] })
        : this.loadMcpWithWarnings(pluginId, paths),
    ]);

    warnings.push(...droidsResult.warnings);
    warnings.push(...skillsResult.warnings);
    warnings.push(...commandsResult.warnings);
    warnings.push(...outputStylesResult.warnings);
    warnings.push(...hooksResult.warnings);
    warnings.push(...mcpResult.warnings);

    return {
      settings: {
        droids: droidsResult.data,
        skills: skillsResult.data,
        commands: commandsResult.data,
        outputStyles: outputStylesResult.data,
        hooks: hooksResult.data,
        ...(hooksResult.issues.length > 0 && {
          hookIssues: hooksResult.issues,
        }),
        mcp: mcpResult.data,
      },
      warnings,
    };
  }

  private async loadDroidsWithWarnings(
    pluginId: string,
    pluginPath: string,
    scope: SettingsLevel,
    expand: ExpandPluginText
  ): Promise<{
    data: CustomDroidSettings | undefined;
    warnings: PluginLoadWarning[];
  }> {
    const warnings: PluginLoadWarning[] = [];
    const droidsDir = path.join(pluginPath, DROIDS_DIR);

    try {
      if (!(await directoryExists(droidsDir)))
        return { data: undefined, warnings };

      const files = await fs.promises.readdir(droidsDir);
      const mdFiles = files.filter((f) => f.endsWith('.md'));

      if (mdFiles.length === 0) return { data: undefined, warnings };

      const location = scopeToLocation(scope);

      const droidPromises = mdFiles.map(async (file) => {
        const filePath = path.join(droidsDir, file);
        const result = await loadDroidFile(filePath, location);
        if (result === null) {
          warnings.push({
            pluginId,
            component: 'droids',
            file,
            error: 'Failed to load droid file.',
          });
        } else {
          result.pluginId = pluginId;
          result.systemPrompt = expand(result.systemPrompt);
        }
        return result;
      });

      const results = await Promise.all(droidPromises);
      const droids = results.filter((d): d is CustomDroid => d !== null);

      return {
        data: droids.length > 0 ? { customDroids: droids } : undefined,
        warnings,
      };
    } catch (err) {
      logWarn('Failed to load droids from plugin', {
        cause: toClassifiedError(err, 'Plugin droids could not be read'),
      });
      return { data: undefined, warnings };
    }
  }

  private async loadSkillsWithWarnings(
    pluginId: string,
    pluginPath: string,
    scope: SettingsLevel,
    expand: ExpandPluginText
  ): Promise<{
    data: SkillSettings | undefined;
    warnings: PluginLoadWarning[];
  }> {
    const warnings: PluginLoadWarning[] = [];
    const skillsDir = path.join(pluginPath, SKILLS_DIR);

    try {
      if (!(await directoryExists(skillsDir)))
        return { data: undefined, warnings };

      const skillDirPaths = await findSkillDirectories(skillsDir);
      if (skillDirPaths.length === 0) return { data: undefined, warnings };

      const location = scopeToSkillLocation(scope);

      const skillPromises = skillDirPaths.map(async (dirPath) => {
        const promptFile = path.join(dirPath, SKILL_PROMPT_FILE);
        const result = await loadSkillFile(promptFile, location);
        if (result === null) {
          warnings.push({
            pluginId,
            component: 'skills',
            file: path.basename(dirPath),
            error: 'Failed to load skill.',
          });
        } else {
          result.systemPrompt = expand(result.systemPrompt);
          result.pluginId = pluginId;
          result.pluginScope = scope;
        }
        return result;
      });

      const results = await Promise.all(skillPromises);
      const skills = results.filter((s): s is Skill => s !== null);

      return {
        data: skills.length > 0 ? skills : undefined,
        warnings,
      };
    } catch (err) {
      logWarn('Failed to load skills from plugin', {
        cause: toClassifiedError(err, 'Plugin skills could not be read'),
      });
      return { data: undefined, warnings };
    }
  }

  private async loadCommandsWithWarnings(
    pluginId: string,
    pluginPath: string
  ): Promise<{
    data: CustomCommandSettings | undefined;
    warnings: PluginLoadWarning[];
  }> {
    const warnings: PluginLoadWarning[] = [];
    const commandsDir = path.join(pluginPath, COMMANDS_DIR);

    try {
      if (!(await directoryExists(commandsDir)))
        return { data: undefined, warnings };

      const filePaths = await findCommandFiles(commandsDir);
      if (filePaths.length === 0) return { data: undefined, warnings };

      const commandPromises = filePaths.map(async (filePath) => {
        const result = await loadCommandFile(filePath);
        if (result === null) {
          warnings.push({
            pluginId,
            component: 'commands',
            file: path.relative(commandsDir, filePath),
            error: 'Failed to load command.',
          });
        }
        return result;
      });

      const results = await Promise.all(commandPromises);
      const commands = results.filter((c): c is CustomCommand => c !== null);

      return {
        data: commands.length > 0 ? commands : undefined,
        warnings,
      };
    } catch (err) {
      logWarn('Failed to load commands from plugin', {
        cause: toClassifiedError(err, 'Plugin commands could not be read'),
      });
      return { data: undefined, warnings };
    }
  }

  private async loadOutputStylesWithWarnings(
    pluginId: string,
    pluginPath: string,
    expand: ExpandPluginText
  ): Promise<{
    data: OutputStyleSettings | undefined;
    warnings: PluginLoadWarning[];
  }> {
    const warnings: PluginLoadWarning[] = [];
    const stylesDir = path.join(pluginPath, OUTPUT_STYLES_DIR);

    try {
      if (!(await directoryExists(stylesDir))) {
        return { data: undefined, warnings };
      }

      const mdFiles = (await fs.promises.readdir(stylesDir))
        .filter((file) => file.endsWith('.md'))
        .sort();
      if (mdFiles.length === 0) return { data: undefined, warnings };

      const settings = await Promise.all(
        mdFiles.map(async (file) => {
          const filePath = path.join(stylesDir, file);
          const result = await loadOutputStyleFile({
            filePath,
            id: createPluginOutputStyleId(pluginId, filePath),
            source: { type: 'plugin', pluginId },
            transformBody: expand,
          });
          if (result.issues.some((issue) => issue.code === 'read-error')) {
            warnings.push({
              pluginId,
              component: 'outputStyles',
              file,
              error: 'Failed to load output style.',
            });
          }
          return result;
        })
      );

      return {
        data: {
          definitions: settings.flatMap((result) => result.definitions),
          issues: settings.flatMap((result) => result.issues),
        },
        warnings,
      };
    } catch (error) {
      logWarn('Failed to load output styles from plugin', {
        cause: toClassifiedError(
          error,
          'Plugin output styles could not be read'
        ),
      });
      warnings.push({
        pluginId,
        component: 'outputStyles',
        error: 'Failed to load output styles.',
      });
      return { data: undefined, warnings };
    }
  }

  private async loadHooksWithWarnings(
    pluginId: string,
    paths: Readonly<PluginPaths>
  ): Promise<{
    data: HookSettings | undefined;
    issues: HookSettingsIssue[];
    warnings: PluginLoadWarning[];
  }> {
    const results = await readPluginHooks(paths.root);
    const hooks = results.reduce<HookSettings | undefined>(
      (merged, result) => mergeHooks(merged, result.hooks),
      undefined
    );
    const issues = results.flatMap((result) => result.issues);
    return {
      data: hooks && bindHooksToPlugin(hooks, pluginId, paths),
      issues,
      warnings: issues
        // A never-matching entry loaded; it is reported through `hookIssues`.
        .filter(
          (issue) => issue.outcome !== HookSettingsIssueOutcome.NeverMatches
        )
        .map((issue) => ({
          pluginId,
          component: 'hooks',
          file: issue.source,
          error: issue.jsonPath
            ? `${issue.jsonPath}: ${issue.message}`
            : issue.message,
        })),
    };
  }

  private async loadMcpWithWarnings(
    pluginId: string,
    paths: Readonly<PluginPaths>
  ): Promise<{ data: McpSettings | undefined; warnings: PluginLoadWarning[] }> {
    const warnings: PluginLoadWarning[] = [];
    const pluginPath = paths.root;
    const mcpFile = path.join(pluginPath, MCP_FILE);

    try {
      if (!(await fileExists(mcpFile))) return { data: undefined, warnings };

      const content = await fs.promises.readFile(mcpFile, 'utf-8');
      const document: unknown = JSON.parse(content);
      // A dual-format package keeps its Agent Plugins config in mcp.json and
      // its Claude Code config in .mcp.json; legacy loading reads the latter.
      const legacyDocument = AgentPluginsDocumentSchema.safeParse(document)
        .success
        ? ((await readClaudeMcpDocument(pluginPath)) ?? document)
        : document;
      const validated = McpConfigSchema.safeParse(legacyDocument);

      if (!validated.success) {
        logWarn('Invalid mcp.json schema', {
          reason: 'invalid_mcp_schema',
        });
        warnings.push({
          pluginId,
          component: 'mcp',
          file: MCP_FILE,
          error: 'Invalid MCP configuration.',
        });
        return { data: undefined, warnings };
      }

      if (!validated.data.mcpServers) {
        return { data: undefined, warnings };
      }

      const mcpServers = Object.fromEntries(
        Object.entries(validated.data.mcpServers).map(([name, server]) => [
          name,
          bindMcpServerToPlugin(server, paths),
        ])
      );

      return {
        data: {
          mcpServers,
        } as unknown as McpSettings,
        warnings,
      };
    } catch (err) {
      logWarn('Failed to load MCP config from plugin', {
        cause: toClassifiedError(
          err,
          'Plugin MCP configuration could not be read'
        ),
      });
      return { data: undefined, warnings };
    }
  }
}
