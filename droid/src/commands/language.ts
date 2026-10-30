import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { SUPPORTED_LOCALES, SupportedLocale } from '@factory/i18n';

import { CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n, loadLocale } from '@/i18n/index';
import { getSettingsService } from '@/services/SettingsService';

/**
 * Resolve user input to a SupportedLocale, handling case-insensitive matching.
 * Returns the matched locale or null if not supported.
 */
function resolveLocale(input: string): SupportedLocale | null {
  const normalised = input.trim().toLowerCase();

  for (const locale of SUPPORTED_LOCALES) {
    if (locale.toLowerCase() === normalised) {
      return locale;
    }
  }

  return null;
}

/**
 * Apply a locale: switch i18next immediately and persist the preference. Shared
 * by the `/language <arg>` direct path and the `/language` picker pane.
 */
export async function applyLanguage(locale: SupportedLocale): Promise<void> {
  await loadLocale(locale);
  await getI18n().changeLanguage(locale);
  getSettingsService().setLanguagePreference(locale);
}

// eslint-disable-next-line factory/constants-file-organization
export const languageCommand: SlashCommand = {
  name: 'language',
  description: 'Switch the TUI display language',
  execute: async (args, context): Promise<CommandResult> => {
    const { addEphemeralSystemMessage, showLanguageSelector } = context;
    const i18n = getI18n();
    const supportedList = SUPPORTED_LOCALES.join(', ');

    // No args: open the interactive picker pane in the TUI. Fall back to
    // printing the current/available locales when no selector is wired
    // (exec / non-interactive).
    if (args.length === 0) {
      if (showLanguageSelector) {
        showLanguageSelector();
        return { handled: true, shouldRunAgent: false };
      }
      const currentLocale = i18n.language;
      const currentMsg = i18n.t('common:language.currentLanguage', {
        locale: currentLocale,
      });
      const supportedMsg = i18n.t('common:language.supported', {
        locales: supportedList,
      });
      addEphemeralSystemMessage(`${currentMsg}\n${supportedMsg}`, {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });
      return { handled: true, shouldRunAgent: false };
    }

    const requestedLocale = args[0];
    const resolved = resolveLocale(requestedLocale);

    if (!resolved) {
      addEphemeralSystemMessage(
        i18n.t('common:language.unsupportedLocale', {
          locale: requestedLocale,
          supported: supportedList,
        }),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true, shouldRunAgent: false };
    }

    await applyLanguage(resolved);

    addEphemeralSystemMessage(
      i18n.t('common:language.switched', { locale: resolved }),
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );

    return { handled: true, shouldRunAgent: false };
  },
};
