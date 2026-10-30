import { makeLinesInfoPane } from '@/components/panes/InfoPane';
import type { InfoPaneKind } from '@/components/panes/types';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';

/**
 * The read-only "info" surfaces, keyed by kind: each value materializes the
 * shared lines-under-a-title component ({@link makeLinesInfoPane}) with that
 * kind's title resolver. Resolvers stay functions invoked at render so the
 * title tracks the active locale. This single table replaces the five identical
 * one-line shim modules the registry used to import.
 */
export const INFO_PANES: Readonly<
  Record<InfoPaneKind, ReturnType<typeof makeLinesInfoPane>>
> = Object.freeze({
  [PaneKind.Help]: makeLinesInfoPane(() =>
    getI18n().t('common:helpCommand.title')
  ),
  [PaneKind.Account]: makeLinesInfoPane(() =>
    getI18n().t('commands:slashMessages.account.title')
  ),
  [PaneKind.Status]: makeLinesInfoPane(() =>
    getI18n().t('common:statusCommand.title')
  ),
  [PaneKind.Bug]: makeLinesInfoPane(() => getI18n().t('common:bug.title')),
  [PaneKind.Cost]: makeLinesInfoPane(() => getI18n().t('common:cost.title')),
  [PaneKind.SettingsDebug]: makeLinesInfoPane(() => 'Settings Debug'),
});
