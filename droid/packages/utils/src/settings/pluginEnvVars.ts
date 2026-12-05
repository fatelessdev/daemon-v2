// Dependency-free: install-droid-cli imports this file with Node type stripping
// on runners that have no node_modules.
import type { PluginPaths } from '@factory/common/cli';

// Captures the variable name; matches `${NAME}` and bare `$NAME`.
const pluginEnvVarPattern = (name: string) => {
  const variable = String.raw`((?:CLAUDE|DROID)_PLUGIN_${name})`;
  return new RegExp(String.raw`\$(?:\{${variable}\}|${variable}\b)`, 'g');
};
const PLUGIN_ENV_VAR_PATTERN = pluginEnvVarPattern('(?:ROOT|DATA)');
const PLUGIN_ROOT_ENV_VAR_PATTERN = pluginEnvVarPattern('ROOT');
const PLUGIN_DATA_ENV_VAR_PATTERN = pluginEnvVarPattern('DATA');

// A reference `replace` returns nothing for stays as written.
const replacePluginEnvVars = (
  text: string,
  replace: (name: string) => string | undefined
): string =>
  // A function replacement keeps `$` sequences in its result literal.
  text.replace(
    PLUGIN_ENV_VAR_PATTERN,
    (reference, braced: string | undefined, bare: string) =>
      replace(braced ?? bare) ?? reference
  );

/**
 * Expand plugin path variables in plugin-authored text: `${CLAUDE_PLUGIN_ROOT}`,
 * `$CLAUDE_PLUGIN_ROOT`, and the `DROID_` spellings become `paths.root`; the
 * same spellings of `*_PLUGIN_DATA` become `paths.data`, and stay as written
 * without it. Exec-form hook text is left to HookService.
 */
export function expandPluginEnvVars(
  text: string,
  paths: Readonly<Pick<PluginPaths, 'root'> & Partial<PluginPaths>>
): string {
  return replacePluginEnvVars(text, (name) =>
    name.endsWith('_ROOT') ? paths.root : paths.data
  );
}

/**
 * Brace every plugin path variable in a plugin MCP server's `env` or
 * `headers` value, so the connection-time `${NAME}` resolver reads them
 * from the plugin's paths in the same pass as every other reference. An
 * inserted path would be scanned again, and a `${...}` in it read as a
 * reference.
 */
export function bracePluginEnvVars(text: string): string {
  return replacePluginEnvVars(text, (name) => `\${${name}}`);
}

/**
 * Rewrite plugin path variables in a Windows shell-form hook command to
 * cmd.exe's `%NAME%`, which cmd reads from the hook's environment
 * ({@link pluginEnvVars}) in one pass: a `%` inside the path is never
 * expanded again, as it would be had the path been inserted as text.
 */
export function toCmdPluginEnvVars(text: string): string {
  return replacePluginEnvVars(text, (name) => `%${name}%`);
}

/**
 * Expand only the plugin root variables, for skills copied out of a plugin
 * without installing it: such a copy has no plugin data directory, so its
 * `*_PLUGIN_DATA` references stay as written.
 *
 * @public install-droid-cli's action script imports it, out of Knip's sight.
 */
export function expandPluginRootEnvVars(text: string, root: string): string {
  return expandPluginEnvVars(text, { root });
}

/**
 * The plugin path variables, named as in its text: a plugin hook process's
 * environment, and what a plugin MCP server's `env` and `headers` resolve
 * against. Without `data`, the data variables are absent.
 */
export function pluginEnvVars({
  root,
  data,
}: Readonly<Pick<PluginPaths, 'root'> & Partial<PluginPaths>>): Record<
  string,
  string
> {
  return {
    CLAUDE_PLUGIN_ROOT: root,
    DROID_PLUGIN_ROOT: root,
    ...(data !== undefined && {
      CLAUDE_PLUGIN_DATA: data,
      DROID_PLUGIN_DATA: data,
    }),
  };
}

/** Whether text names a plugin root variable, in any spelling. */
export function referencesPluginRoot(text: string): boolean {
  // `search` ignores a global pattern's `lastIndex`, unlike `test`.
  return text.search(PLUGIN_ROOT_ENV_VAR_PATTERN) !== -1;
}

/**
 * Whether text names a plugin data variable, braced or bare, `CLAUDE_` or
 * `DROID_`. Expansion erases the reference, so callers that create the data
 * directory on demand (a plugin MCP server's spawn) must ask before expanding.
 */
export function referencesPluginData(text: string): boolean {
  return text.search(PLUGIN_DATA_ENV_VAR_PATTERN) !== -1;
}
