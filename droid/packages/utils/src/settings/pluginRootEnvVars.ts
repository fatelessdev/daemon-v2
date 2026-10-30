// Dependency-free: install-droid-cli imports this file with Node type stripping
// on runners that have no node_modules.
const PLUGIN_ROOT_ENV_VAR_PATTERN =
  /\$(?:\{(?:CLAUDE|DROID)_PLUGIN_ROOT\}|(?:CLAUDE|DROID)_PLUGIN_ROOT\b)/g;

/**
 * Expand plugin root environment variables in plugin-authored text.
 * Replaces ${CLAUDE_PLUGIN_ROOT}, $CLAUDE_PLUGIN_ROOT,
 * ${DROID_PLUGIN_ROOT}, $DROID_PLUGIN_ROOT with the actual plugin path.
 */
export function expandPluginRootEnvVars(
  text: string,
  pluginPath: string
): string {
  // A function replacement keeps `$` sequences in pluginPath literal.
  return text.replace(PLUGIN_ROOT_ENV_VAR_PATTERN, () => pluginPath);
}

export function referencesPluginRoot(text: string): boolean {
  // `search` ignores the global pattern's `lastIndex`, unlike `test`.
  return text.search(PLUGIN_ROOT_ENV_VAR_PATTERN) !== -1;
}
