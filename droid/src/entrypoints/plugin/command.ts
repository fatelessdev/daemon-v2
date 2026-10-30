import { Argument, Command, Option } from 'commander';

import { isLocalMarketplaceSource } from '@factory/utils/settings/marketplaceSource';

import { markLaunchPath, readHomePath } from '@/utils/commanderParsers';

const scopeOption = new Option(
  '-s, --scope <scope>',
  'Installation scope'
).choices(['user', 'project']);

export function makeCommand(): Command {
  const pluginCmd = new Command('plugin')
    .description('Manage plugins')
    .helpOption('-h, --help', 'display help for command')
    .hook('preAction', async () => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      // Plugin policy (strict enablement, marketplace provenance) is flag
      // gated and this process exits before a background refresh could land.
      await bootstrapLightweight({ blockOnFeatureFlags: true });
    });

  const marketplaceCmd = pluginCmd
    .command('marketplace')
    .description('Manage plugin marketplaces')
    .helpOption('-h, --help', 'display help for command');

  marketplaceCmd
    .command('add')
    .description('Add a marketplace repository')
    .addArgument(
      markLaunchPath(
        new Argument('<url>', 'Git URL of the marketplace repository'),
        // The marketplace reads a local source as a path, with a leading `~`
        // the home directory; any other source names no file here.
        (source) =>
          isLocalMarketplaceSource(source) ? readHomePath(source) : undefined
      )
    )
    .action(async (url) => {
      const { runMarketplaceAdd } = await import('./marketplace.js');
      await runMarketplaceAdd(url);
    });

  marketplaceCmd
    .command('remove')
    .description('Remove a marketplace')
    .argument('<name>', 'Name of the marketplace to remove')
    .action(async (name) => {
      const { runMarketplaceRemove } = await import('./marketplace.js');
      await runMarketplaceRemove(name);
    });

  marketplaceCmd
    .command('list')
    .description('List registered marketplaces')
    .action(async () => {
      const { runMarketplaceList } = await import('./marketplace.js');
      await runMarketplaceList();
    });

  marketplaceCmd
    .command('update')
    .description('Update marketplace(s)')
    .argument('[name]', 'Name of the marketplace to update (all if omitted)')
    .action(async (name) => {
      const { runMarketplaceUpdate } = await import('./marketplace.js');
      await runMarketplaceUpdate(name);
    });

  pluginCmd
    .command('install')
    .alias('i')
    .description('Install a plugin')
    .argument(
      '<plugin>',
      'Plugin to install (format: plugin@marketplace, e.g., security-engineer@factory-plugins)'
    )
    .addOption(scopeOption)
    .action(async (plugin, options) => {
      const { runInstall } = await import('./run.js');
      await runInstall(plugin, options);
    });

  pluginCmd
    .command('uninstall')
    .alias('remove')
    .description('Uninstall a plugin')
    .argument(
      '<plugin>',
      'Plugin ID to uninstall (e.g., security-engineer@factory-plugins)'
    )
    .addOption(scopeOption)
    .action(async (plugin, options) => {
      const { runUninstall } = await import('./run.js');
      await runUninstall(plugin, options);
    });

  pluginCmd
    .command('update')
    .description('Update plugins')
    .argument('[plugin]', 'Plugin ID to update (all plugins if omitted)')
    .addOption(scopeOption)
    .action(async (plugin, options) => {
      const { runUpdate } = await import('./run.js');
      await runUpdate(plugin, options);
    });

  pluginCmd
    .command('list')
    .description('List installed plugins')
    .addOption(scopeOption)
    .action(async (options) => {
      const { runList } = await import('./run.js');
      await runList(options);
    });

  return pluginCmd;
}
