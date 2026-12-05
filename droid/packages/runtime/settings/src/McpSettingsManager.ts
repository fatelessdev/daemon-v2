import { domainToUnicode } from 'node:url';

import { type McpPolicy, type McpServerConfig } from '@factory/common/settings';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  canonicalizeMcpServerNameMap,
  getMcpServerNameAliases,
  normalizeServerName,
  isMcpServerAllowedByPolicy,
  toOrgMcpServerNameKey,
} from '@factory/utils/mcp';
import { expandPluginEnvVars } from '@factory/utils/settings';

import { ensurePluginDataDir } from '../../plugins/src/PluginRegistry';
import { OrgPolicyJoin, SettingsOrigin } from './enums';
import { SettingsManager } from './SettingsManager';
import { isPluginOrigin } from './SettingsParsing';

import type {
  McpServerAttribution,
  McpServerIdentities,
  McpServerOwner,
  McpSettingsProvider,
  PluginMcpServerNamesByLayer,
  SettingsAttributionLevel,
} from './types';

interface McpServerRows {
  rows: Record<string, McpServerAttribution>;
  /** The organization MCP servers, by the key that ignores case. */
  orgMcpServerNames: Map<string, string>;
}

const USER_CLOUD_MCP_SERVER_READ_ONLY_MESSAGE =
  'A user server (cloud) can be changed only in your Factory account';

/**
 * Whether a member can remove the row from this device: only an entry of
 * their own user settings. A user server (cloud) is removed in the account.
 */
export function canMemberRemoveMcpServer(row: McpServerAttribution): boolean {
  return (
    row.source === SettingsLevel.User &&
    !row.isManaged &&
    row.origin !== SettingsOrigin.UserCloud
  );
}

/**
 * Whether a member can turn the row's tools on or off. A change writes a
 * user-level copy, which an organization row would hide and which would
 * replace a user server (cloud) on this device.
 */
export function canMemberChangeMcpServerTools(
  row: Pick<McpServerAttribution, 'source' | 'origin'>
): boolean {
  return (
    row.source !== SettingsLevel.Org && row.origin !== SettingsOrigin.UserCloud
  );
}

/**
 * Throws for an owner whose tools a member cannot change, because callers
 * such as McpService treat only a thrown error as a failed toggle. A
 * user-level copy of an organization row would be shadowed by it; one of a
 * user server (cloud) would replace it on this device and stop later changes
 * in the account from reaching it.
 */
function assertMemberCanChangeMcpServerTools(
  owner: McpServerOwner | undefined
): void {
  if (!owner || canMemberChangeMcpServerTools(owner)) return;
  throw new MetaError(
    owner.origin === SettingsOrigin.UserCloud
      ? USER_CLOUD_MCP_SERVER_READ_ONLY_MESSAGE
      : 'Organization MCP server tools cannot be changed'
  );
}

function isPluginMcpLayer(
  level: SettingsLevel
): level is keyof PluginMcpServerNamesByLayer {
  return (
    level === SettingsLevel.Org ||
    level === SettingsLevel.Project ||
    level === SettingsLevel.User
  );
}

function decodeHostname(hostname: string): string {
  // Copy JSONC-backed strings: Bun can otherwise leave punycode undecoded.
  return domainToUnicode(Buffer.from(hostname).toString('utf8'));
}

/**
 * A loaded server as the user `mcp.json` entry that replaces it. A plugin
 * server's paths are written into its `env` and `headers` and its `plugin`
 * binding is dropped: clients that predate the binding resolve `${NAME}`
 * there from their environment alone, so the entry must name the paths.
 * Without the binding nothing creates the data directory before the copy's
 * first spawn, so the copy creates the directory it names.
 */
async function toUserMcpServer({
  plugin,
  ...server
}: McpServerConfig): Promise<McpServerConfig> {
  if (!plugin) return server;
  if (plugin.data) await ensurePluginDataDir(plugin.data);
  const expand = (values: Readonly<Record<string, string>>) =>
    Object.fromEntries(
      Object.entries(values).map(([name, value]) => [
        name,
        expandPluginEnvVars(value, plugin),
      ])
    );
  if (server.type === 'http' || server.type === 'sse') {
    return server.headers
      ? { ...server, headers: expand(server.headers) }
      : server;
  }
  return server.env ? { ...server, env: expand(server.env) } : server;
}

export class McpSettingsManager {
  // eslint-disable-next-line no-use-before-define
  private static instance: McpSettingsManager | null = null;

  private settingsProvider: McpSettingsProvider;

  constructor(settingsProvider: McpSettingsProvider) {
    this.settingsProvider = settingsProvider;
  }

  static getInstance(): McpSettingsManager {
    if (!McpSettingsManager.instance) {
      McpSettingsManager.instance = new McpSettingsManager(
        SettingsManager.getInstance()
      );
    }
    return McpSettingsManager.instance;
  }

  static resetInstance(): void {
    McpSettingsManager.instance = null;
  }

  private static canonicalizeServers(
    servers: Record<string, McpServerConfig> | undefined
  ): Record<string, McpServerConfig> {
    return canonicalizeMcpServerNameMap(servers ?? {});
  }

  private static buildCanonicalServerUpdate(
    servers: Record<string, McpServerConfig>,
    name: string,
    config?: McpServerConfig
  ): Record<string, McpServerConfig | undefined> {
    const normalizedName = normalizeServerName(name);
    const updates = Object.create(null) as Record<
      string,
      McpServerConfig | undefined
    >;

    for (const alias of getMcpServerNameAliases(normalizedName, servers)) {
      updates[alias] = undefined;
    }

    if (config) {
      updates[normalizedName] = config;
    }

    return updates;
  }

  /**
   * The servers this manager reports, out of every resolved one. Both
   * `getMcpServers` and `getMcpServerIdentities` apply it, so a narrowed
   * view holds for both.
   */
  protected selectMcpServers(
    servers: Record<string, McpServerConfig>
  ): Record<string, McpServerConfig> {
    return servers;
  }

  async getMcpServers(): Promise<Record<string, McpServerConfig>> {
    const resolved = await this.settingsProvider.getResolvedSettings();
    return this.selectMcpServers(
      McpSettingsManager.canonicalizeServers(resolved.mcp?.mcpServers)
    );
  }

  /**
   * The servers, the MCP policy, and the owner of every server and of each
   * of `names`, from one settings snapshot. The owner decides where a
   * server's credentials come from, and separate reads can straddle a
   * settings change, pairing a config with the owner of another version.
   */
  async getMcpServerIdentities(
    names: readonly string[] = []
  ): Promise<McpServerIdentities> {
    const { snapshot, hierarchy } =
      await this.settingsProvider.getResolvedSettingsSnapshotWithHierarchy();
    const servers = this.selectMcpServers(
      McpSettingsManager.canonicalizeServers(snapshot.settings.mcp?.mcpServers)
    );
    const rows = McpSettingsManager.buildMcpServerRows(hierarchy);
    const owners = new Map<string, McpServerOwner | undefined>();
    for (const name of [...Object.keys(servers), ...names]) {
      const normalizedName = normalizeServerName(name);
      if (!owners.has(normalizedName)) {
        owners.set(
          normalizedName,
          McpSettingsManager.findOwner(rows, normalizedName)
        );
      }
    }
    return {
      servers,
      mcpPolicy: snapshot.settings.general?.mcpPolicy,
      owners,
    };
  }

  private static filterEnabledServers(
    servers: Record<string, McpServerConfig>,
    mcpPolicy: McpPolicy | undefined
  ): Record<string, McpServerConfig> {
    return Object.fromEntries(
      Object.entries(servers).filter(([_, config]) => {
        if (config.disabled) return false;
        return McpSettingsManager.isServerAllowedByPolicy(config, mcpPolicy);
      })
    );
  }

  async getEnabledMcpServers(): Promise<Record<string, McpServerConfig>> {
    const servers = await this.getMcpServers();
    const mcpPolicy = await this.getMcpPolicy();
    return McpSettingsManager.filterEnabledServers(servers, mcpPolicy);
  }

  /**
   * Enabled servers contributed by a plugin layer, by normalized name, grouped
   * by the highest plugin layer declaring each. Plugin layers interleave with
   * the user and project config files (org plugins above both, project plugins
   * between them, user plugins below both), so a consumer replaying those
   * files needs the layer to apply overrides in the same order. A name config
   * disables or policy blocks is excluded, matching what McpService starts.
   * Names come from the full resolved snapshot rather than `getMcpServers`, so
   * a subclass that narrows its server view (such as the `droid mcp auth`
   * manager) still reports every enabled plugin server.
   */
  async getEnabledPluginMcpServerNames(): Promise<PluginMcpServerNamesByLayer> {
    const { snapshot, hierarchy } =
      await this.settingsProvider.getResolvedSettingsSnapshotWithHierarchy();
    const enabledServers = McpSettingsManager.filterEnabledServers(
      McpSettingsManager.canonicalizeServers(snapshot.settings.mcp?.mcpServers),
      snapshot.settings.general?.mcpPolicy
    );
    const layerByServerName = new Map<
      string,
      keyof PluginMcpServerNamesByLayer
    >();
    // The hierarchy is ordered highest precedence first, so the first plugin
    // layer declaring a name is the one whose definition wins.
    for (const { origin, level, settings } of hierarchy) {
      if (!isPluginOrigin(origin) || !isPluginMcpLayer(level)) {
        continue;
      }
      for (const name of Object.keys(settings.mcp?.mcpServers ?? {})) {
        const normalized = normalizeServerName(name);
        if (!layerByServerName.has(normalized)) {
          layerByServerName.set(normalized, level);
        }
      }
    }
    const names: PluginMcpServerNamesByLayer = {
      [SettingsLevel.Org]: [],
      [SettingsLevel.Project]: [],
      [SettingsLevel.User]: [],
    };
    const enabledNames = Object.keys(enabledServers).sort((left, right) =>
      left.localeCompare(right)
    );
    for (const name of enabledNames) {
      const layer = layerByServerName.get(name);
      if (layer) names[layer].push(name);
    }
    return names;
  }

  static isServerAllowedByPolicy(
    config: McpServerConfig,
    policy: McpPolicy | undefined
  ): boolean {
    if (
      policy?.enabled &&
      (config.type === 'http' || config.type === 'sse') &&
      !URL.canParse(config.url)
    ) {
      logWarn('Failed to parse MCP server URL');
    }
    return isMcpServerAllowedByPolicy(config, policy, decodeHostname);
  }

  async checkServerAgainstPolicy(config: McpServerConfig): Promise<boolean> {
    const resolved = await this.settingsProvider.getResolvedSettings();
    const mcpPolicy = resolved.general?.mcpPolicy;
    return McpSettingsManager.isServerAllowedByPolicy(config, mcpPolicy);
  }

  async getMcpPolicy(): Promise<McpPolicy | undefined> {
    const resolved = await this.settingsProvider.getResolvedSettings();
    return resolved.general?.mcpPolicy;
  }

  /** The MCP rows of the levels the resolver merged. */
  private async readMcpServerRows(): Promise<McpServerRows> {
    const { hierarchy } =
      await this.settingsProvider.getResolvedSettingsSnapshotWithHierarchy();
    return McpSettingsManager.buildMcpServerRows(hierarchy);
  }

  private static buildMcpServerRows(
    hierarchy: readonly SettingsAttributionLevel[]
  ): McpServerRows {
    const sources = Object.create(null) as Record<
      string,
      { level: SettingsLevel; origin: SettingsOrigin }
    >;
    const folderPaths = Object.create(null) as Record<string, string>;
    const hasOrg = new Set<string>();
    const hasFolderOrProject = new Set<string>();
    const hasUserCloud = new Set<string>();
    const orgMcpServerNames = new Map<string, string>();

    for (const { level, origin, settings, folderPath } of hierarchy) {
      const servers = settings.mcp?.mcpServers ?? {};

      for (const name of Object.keys(servers)) {
        const normalizedName = normalizeServerName(name);

        if (!(normalizedName in sources)) {
          sources[normalizedName] = { level, origin };
          if (level === SettingsLevel.Folder && folderPath) {
            folderPaths[normalizedName] = folderPath;
          }
        }

        if (level === SettingsLevel.Org) {
          hasOrg.add(normalizedName);
        }

        if (level === SettingsLevel.Folder || level === SettingsLevel.Project) {
          hasFolderOrProject.add(normalizedName);
        }

        if (origin === SettingsOrigin.UserCloud) {
          hasUserCloud.add(normalizedName);
        }

        if (origin === SettingsOrigin.OrgRemote) {
          orgMcpServerNames.set(
            toOrgMcpServerNameKey(normalizedName),
            normalizedName
          );
        }
      }
    }

    const orgMcpServers = new Set(orgMcpServerNames.values());
    const rows = Object.fromEntries(
      Object.entries(sources).map(([name, { level: source, origin }]) => {
        const entry: McpServerAttribution = {
          source,
          origin,
          isManaged: !hasOrg.has(name) && hasFolderOrProject.has(name),
          memberCanToggle:
            source !== SettingsLevel.Org || orgMcpServers.has(name),
        };
        if (
          origin !== SettingsOrigin.UserCloud &&
          source !== SettingsLevel.Org &&
          hasUserCloud.has(name)
        ) {
          entry.overridesUserCloudServer = true;
        }

        const folderPath = folderPaths[name];
        if (source === SettingsLevel.Folder && folderPath) {
          entry.folderPath = folderPath;
        }

        return [name, entry];
      })
    );
    return { rows, orgMcpServerNames };
  }

  async getMcpServerAttribution(): Promise<
    Record<string, McpServerAttribution>
  > {
    return (await this.readMcpServerRows()).rows;
  }

  /**
   * The row that owns `name`: the row with that name, or else the
   * organization MCP server whose name differs from it only in case. Such a
   * server hides every lower entry under its name, so a write under a name
   * an organization row owns would change nothing a member can see.
   */
  async getMcpServerOwner(name: string): Promise<McpServerOwner | undefined> {
    return McpSettingsManager.findOwner(
      await this.readMcpServerRows(),
      normalizeServerName(name)
    );
  }

  private static findOwner(
    { rows, orgMcpServerNames }: McpServerRows,
    normalizedName: string
  ): McpServerOwner | undefined {
    const ownerName = Object.hasOwn(rows, normalizedName)
      ? normalizedName
      : orgMcpServerNames.get(toOrgMcpServerNameKey(normalizedName));
    const row = ownerName === undefined ? undefined : rows[ownerName];
    return row && ownerName !== undefined
      ? { ...row, name: ownerName }
      : undefined;
  }

  async getMcpConfigSources(): Promise<Record<string, SettingsLevel>> {
    const attribution = await this.getMcpServerAttribution();
    return Object.fromEntries(
      Object.entries(attribution).map(([name, { source }]) => [name, source])
    );
  }

  async getRemovableMcpServerNames(): Promise<string[]> {
    const [userSettings, attribution] = await Promise.all([
      this.settingsProvider.getLevelSettings(SettingsLevel.User),
      this.getMcpServerAttribution(),
    ]);
    const writableUserServers = new Set(
      Object.keys(userSettings.mcp?.mcpServers ?? {}).map(normalizeServerName)
    );

    return Object.entries(attribution)
      .filter(
        ([name, info]) =>
          writableUserServers.has(name) &&
          info.source === SettingsLevel.User &&
          !info.isManaged
      )
      .map(([name]) => name)
      .sort((left, right) => left.localeCompare(right));
  }

  async addMcpServer(
    name: string,
    config: McpServerConfig,
    level: SettingsLevel
  ): Promise<void> {
    if (level !== SettingsLevel.User) {
      throw new MetaError('Cannot add MCP servers at non-user level');
    }

    const normalizedName = normalizeServerName(name);
    // The settings parse/persist path rebuilds plain objects, which silently
    // drop a `__proto__` key, so the add would report success and save nothing.
    if (normalizedName === '__proto__') {
      throw new MetaError('MCP server name "__proto__" is reserved');
    }
    // Until the first load of this process ends, the rows come from the copy
    // an earlier process saved, which has no server the administrator added
    // since.
    await this.settingsProvider.waitForOrgSettingsHydration(
      OrgPolicyJoin.Content
    );
    const owner = await this.getMcpServerOwner(normalizedName);
    if (owner?.source === SettingsLevel.Org) {
      throw new MetaError('An organization MCP server already uses this name');
    }
    const currentSettings = await this.settingsProvider.getLevelSettings(level);
    const currentServers = currentSettings.mcp?.mcpServers ?? {};
    const nextConfig = {
      ...config,
      disabled: config.disabled ?? false,
    };

    await this.settingsProvider.updateLevelSettings(level, {
      mcp: {
        mcpServers: McpSettingsManager.buildCanonicalServerUpdate(
          currentServers,
          normalizedName,
          nextConfig
        ),
      },
    });
  }

  async removeMcpServer(name: string, level: SettingsLevel): Promise<boolean> {
    if (level !== SettingsLevel.User) {
      throw new MetaError('Cannot remove MCP servers at non-user level');
    }

    const normalizedName = normalizeServerName(name);
    const [currentSettings, { orgMcpServerNames }] = await Promise.all([
      this.settingsProvider.getLevelSettings(level),
      this.readMcpServerRows(),
    ]);
    const currentServers = currentSettings.mcp?.mcpServers ?? {};
    // An entry can sit under a name an organization server owns: the
    // administrator took the name later, or the add answered before the
    // organization servers arrived. The organization row stays, and every
    // entry it hides goes: those whose name differs from its own only in case.
    const key = toOrgMcpServerNameKey(normalizedName);
    const aliases = orgMcpServerNames.has(key)
      ? Object.keys(currentServers).filter(
          (entry) => toOrgMcpServerNameKey(normalizeServerName(entry)) === key
        )
      : getMcpServerNameAliases(normalizedName, currentServers);

    if (aliases.length === 0) {
      // A client that predates user servers (cloud) sees one as a user row
      // and offers Remove, so say why instead of reporting it missing.
      const owner = await this.getMcpServerOwner(normalizedName);
      if (owner?.origin === SettingsOrigin.UserCloud) {
        throw new MetaError(USER_CLOUD_MCP_SERVER_READ_ONLY_MESSAGE);
      }
      return false;
    }

    await this.settingsProvider.updateLevelSettings(level, {
      mcp: {
        mcpServers: Object.fromEntries(
          aliases.map((alias) => [alias, undefined])
        ),
      },
    });
    return true;
  }

  async enableMcpServer(name: string, level: SettingsLevel): Promise<boolean> {
    return this.updateMcpServer(name, false, level);
  }

  async disableMcpServer(name: string, level: SettingsLevel): Promise<boolean> {
    return this.updateMcpServer(name, true, level);
  }

  private async updateMcpServer(
    name: string,
    disabled: boolean,
    level: SettingsLevel
  ): Promise<boolean> {
    if (level !== SettingsLevel.User) {
      throw new MetaError(
        'MCP server overrides can only be written at user level'
      );
    }

    const normalizedName = normalizeServerName(name);
    const attribution = await this.getMcpServerAttribution();

    const info = Object.hasOwn(attribution, normalizedName)
      ? attribution[normalizedName]
      : undefined;
    if (!info) {
      logWarn('[McpSettingsManager] MCP server update target not found', {
        name: normalizedName,
        state: level,
        isEnabled: !disabled,
        count: Object.keys(attribution).length,
        reason: 'missing_config_source',
      });
      return false;
    }

    const { source, origin, memberCanToggle } = info;
    if (!memberCanToggle) {
      throw new MetaError('Cannot modify MCP servers at org level');
    }
    // A user-level copy would replace the user server (cloud) on this device
    // and stop later changes in the account from reaching it.
    if (source === SettingsLevel.Org || origin === SettingsOrigin.UserCloud) {
      await this.setOrgMcpServerTurnedOff(normalizedName, disabled);
      return true;
    }

    const resolvedServers = await this.getMcpServers();
    const resolvedConfig = resolvedServers[normalizedName];
    if (!resolvedConfig) {
      logWarn('[McpSettingsManager] MCP server update target not resolved', {
        name: normalizedName,
        state: level,
        isEnabled: !disabled,
        source,
        count: Object.keys(resolvedServers).length,
        reason: 'missing_resolved_config',
      });
      return false;
    }

    const userSettings = await this.settingsProvider.getLevelSettings(
      SettingsLevel.User
    );
    const userServers = userSettings.mcp?.mcpServers ?? {};
    const canonicalUserServers =
      McpSettingsManager.canonicalizeServers(userServers);
    const currentConfig =
      canonicalUserServers[normalizedName] ??
      (await toUserMcpServer(resolvedConfig));
    const aliases = getMcpServerNameAliases(normalizedName, userServers);
    const hasOnlyCanonicalAlias =
      aliases.length === 1 && aliases[0] === normalizedName;

    if (!!currentConfig.disabled === disabled && hasOnlyCanonicalAlias) {
      return true;
    }

    await this.settingsProvider.updateLevelSettings(SettingsLevel.User, {
      mcp: {
        mcpServers: McpSettingsManager.buildCanonicalServerUpdate(
          userServers,
          normalizedName,
          { ...currentConfig, disabled }
        ),
      },
    });
    return true;
  }

  private async setOrgMcpServerTurnedOff(
    normalizedName: string,
    turnedOff: boolean
  ): Promise<void> {
    const key = toOrgMcpServerNameKey(normalizedName);
    await this.settingsProvider.updateLevelSettings(
      SettingsLevel.User,
      (current) => {
        const names = current.general?.disabledOrgMcpServers ?? [];
        const others = names.filter(
          (entry) => toOrgMcpServerNameKey(entry) !== key
        );
        const next = turnedOff ? [...others, normalizedName] : others;
        if (
          next.length === names.length &&
          next.every((entry, index) => entry === names[index])
        ) {
          return current;
        }
        return {
          general: {
            disabledOrgMcpServers: next.length > 0 ? next : undefined,
          },
        };
      }
    );
  }

  async enableMcpTools(
    serverName: string,
    toolNames: string[]
  ): Promise<Record<string, boolean>> {
    const normalizedServerName = normalizeServerName(serverName);
    const results: Record<string, boolean> = {};

    const prepared =
      await this.ensureMcpServerInUserLevel(normalizedServerName);
    if (!prepared) {
      for (const toolName of toolNames) {
        results[toolName] = false;
      }
      return results;
    }

    const userSettings = await this.settingsProvider.getLevelSettings(
      SettingsLevel.User
    );
    const userServers = userSettings.mcp?.mcpServers ?? {};
    const serverConfig =
      McpSettingsManager.canonicalizeServers(userServers)[normalizedServerName];

    if (!serverConfig) {
      for (const toolName of toolNames) {
        results[toolName] = false;
      }
      return results;
    }

    const currentDisabled = new Set(serverConfig.disabledTools ?? []);
    const aliases = getMcpServerNameAliases(normalizedServerName, userServers);
    const hasOnlyCanonicalAlias =
      aliases.length === 1 && aliases[0] === normalizedServerName;
    let hasChanges = false;

    for (const toolName of toolNames) {
      if (currentDisabled.has(toolName)) {
        currentDisabled.delete(toolName);
        hasChanges = true;
      }
      results[toolName] = true;
    }

    if (hasChanges || !hasOnlyCanonicalAlias) {
      await this.settingsProvider.updateLevelSettings(SettingsLevel.User, {
        mcp: {
          mcpServers: McpSettingsManager.buildCanonicalServerUpdate(
            userServers,
            normalizedServerName,
            {
              ...serverConfig,
              disabledTools:
                currentDisabled.size > 0
                  ? Array.from(currentDisabled)
                  : undefined,
            }
          ),
        },
      });
    }

    return results;
  }

  async disableMcpTools(
    serverName: string,
    toolNames: string[]
  ): Promise<Record<string, boolean>> {
    const normalizedServerName = normalizeServerName(serverName);
    const results: Record<string, boolean> = {};

    const prepared =
      await this.ensureMcpServerInUserLevel(normalizedServerName);
    if (!prepared) {
      for (const toolName of toolNames) {
        results[toolName] = false;
      }
      return results;
    }

    const userSettings = await this.settingsProvider.getLevelSettings(
      SettingsLevel.User
    );
    const userServers = userSettings.mcp?.mcpServers ?? {};
    const serverConfig =
      McpSettingsManager.canonicalizeServers(userServers)[normalizedServerName];

    if (!serverConfig) {
      for (const toolName of toolNames) {
        results[toolName] = false;
      }
      return results;
    }

    const currentDisabled = new Set(serverConfig.disabledTools ?? []);
    const aliases = getMcpServerNameAliases(normalizedServerName, userServers);
    const hasOnlyCanonicalAlias =
      aliases.length === 1 && aliases[0] === normalizedServerName;
    let hasChanges = false;

    for (const toolName of toolNames) {
      if (!currentDisabled.has(toolName)) {
        currentDisabled.add(toolName);
        hasChanges = true;
      }
      results[toolName] = true;
    }

    if (hasChanges || !hasOnlyCanonicalAlias) {
      await this.settingsProvider.updateLevelSettings(SettingsLevel.User, {
        mcp: {
          mcpServers: McpSettingsManager.buildCanonicalServerUpdate(
            userServers,
            normalizedServerName,
            {
              ...serverConfig,
              disabledTools: Array.from(currentDisabled),
            }
          ),
        },
      });
    }

    return results;
  }

  async setDisabledMcpTools(
    serverName: string,
    toolNames: string[]
  ): Promise<boolean> {
    const normalizedServerName = normalizeServerName(serverName);

    const prepared =
      await this.ensureMcpServerInUserLevel(normalizedServerName);
    if (!prepared) {
      return false;
    }

    const userSettings = await this.settingsProvider.getLevelSettings(
      SettingsLevel.User
    );
    const userServers = userSettings.mcp?.mcpServers ?? {};
    const serverConfig =
      McpSettingsManager.canonicalizeServers(userServers)[normalizedServerName];

    if (!serverConfig) {
      return false;
    }

    const currentDisabled = new Set(serverConfig.disabledTools ?? []);
    const newDisabled = new Set(toolNames);
    const aliases = getMcpServerNameAliases(normalizedServerName, userServers);
    const hasOnlyCanonicalAlias =
      aliases.length === 1 && aliases[0] === normalizedServerName;

    const setsEqual =
      currentDisabled.size === newDisabled.size &&
      [...currentDisabled].every((t) => newDisabled.has(t));

    if (setsEqual && hasOnlyCanonicalAlias) {
      return true;
    }

    await this.settingsProvider.updateLevelSettings(SettingsLevel.User, {
      mcp: {
        mcpServers: McpSettingsManager.buildCanonicalServerUpdate(
          userServers,
          normalizedServerName,
          {
            ...serverConfig,
            disabledTools: toolNames.length > 0 ? toolNames : undefined,
          }
        ),
      },
    });

    return true;
  }

  private async ensureMcpServerInUserLevel(
    normalizedServerName: string
  ): Promise<boolean> {
    const owner = await this.getMcpServerOwner(normalizedServerName);
    assertMemberCanChangeMcpServerTools(owner);

    const userSettings = await this.settingsProvider.getLevelSettings(
      SettingsLevel.User
    );
    const userServers = userSettings.mcp?.mcpServers ?? {};
    const canonicalUserServers =
      McpSettingsManager.canonicalizeServers(userServers);

    if (normalizedServerName in canonicalUserServers) {
      return true;
    }

    const sourceLevel = owner?.source;

    if (!sourceLevel) {
      return false;
    }

    const allServers = await this.getMcpServers();
    const serverConfig = allServers[normalizedServerName];

    if (!serverConfig) {
      return false;
    }

    // A file edit while the settings above were read can remove the entry
    // that owned the name and expose another row, such as a user server
    // (cloud), whose config was then read. Only a config read under the
    // checked owner is copied.
    const current = await this.getMcpServerOwner(normalizedServerName);
    assertMemberCanChangeMcpServerTools(current);
    if (current?.source !== sourceLevel || current.origin !== owner?.origin) {
      return false;
    }

    await this.addMcpServer(
      normalizedServerName,
      await toUserMcpServer(serverConfig),
      SettingsLevel.User
    );

    logInfo(
      '[McpSettingsManager] Copied MCP server to user level for modification',
      {
        name: normalizedServerName,
        state: sourceLevel,
      }
    );

    return true;
  }
}
