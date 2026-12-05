import { sortBy, uniq } from 'lodash-es';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { PluginMarketplaceManager } from '@factory/runtime/settings';

import {
  pluginDisabledAttribution,
  sanitizePluginText,
} from '@/components/plugin/pluginDisplay';
import {
  PluginCommandOptions,
  PluginCommandResult,
} from '@/entrypoints/plugin/types';
import { getI18n } from '@/i18n';
import { formatTerminalTable } from '@/utils/terminalSegments';

export async function handleListCommand(
  options?: PluginCommandOptions
): Promise<PluginCommandResult> {
  try {
    const t = getI18n().t;
    const settingsManager = PluginMarketplaceManager.getInstance();
    const scope: SettingsLevel | undefined = options?.scope;

    const plugins = await settingsManager.listInstalledPluginStatuses(scope);

    if (plugins.length === 0) {
      const scopeMsg = scope ? ` in ${scope} scope` : '';
      return {
        success: true,
        message: t('commands:plugin.noPluginsInstalled', { scope: scopeMsg }),
      };
    }

    const sortedPlugins = sortBy(plugins, ({ active }) => !active);

    // Full-sentence keys per attribution: policy disables (an explicit org
    // `false` or a strict org/project policy) cannot be toggled locally, so
    // the label says who turned the plugin off.
    const reasonLabels: Record<
      ReturnType<typeof pluginDisabledAttribution>,
      string
    > = {
      org: t('commands:plugin.reasonDisabledByOrg'),
      project: t('commands:plugin.reasonDisabledByProject'),
      none: t('commands:plugin.reasonDisabled'),
    };
    const table = formatTerminalTable({
      columns: [
        { title: t('commands:listTable.plugin'), maxWidth: 48 },
        { title: t('commands:listTable.status') },
        { title: t('commands:listTable.source') },
        { title: t('commands:listTable.version') },
      ],
      rows: sortedPlugins.map(
        ({
          id,
          entry,
          active: enabled,
          managed,
          blockedByPolicyLevel,
          reason,
        }) => [
          id,
          enabled
            ? t('common:plugins.statusEnabled')
            : reasonLabels[
                pluginDisabledAttribution(
                  reason,
                  managed,
                  entry.scope,
                  blockedByPolicyLevel
                )
              ],
          entry.scope,
          entry.version || '—',
        ]
      ),
    });

    // Load warnings name what failed to load, such as an ignored hook. They
    // are keyed by plugin id, so a plugin listed at two scopes shows them once.
    const warningsByPlugin = settingsManager.getPluginLoadWarningsByPlugin();
    const warningLines = uniq(sortedPlugins.map(({ id }) => id)).flatMap(
      (id) => {
        const warnings = warningsByPlugin.get(id) ?? [];
        return warnings.length === 0
          ? []
          : [
              '',
              `${sanitizePluginText(id)}:`,
              ...warnings.map(
                ({ component, error }) =>
                  `  ${sanitizePluginText(component)}: ${sanitizePluginText(error)}`
              ),
            ];
      }
    );

    return {
      success: true,
      message: [table, ...warningLines].join('\n'),
    };
  } catch (error) {
    return {
      success: false,
      error: getI18n().t('commands:plugin.listError', {
        message: error instanceof Error ? error.message : String(error),
      }),
    };
  }
}
