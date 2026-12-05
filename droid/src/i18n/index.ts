/**
 * i18n initialization for the CLI TUI.
 *
 * Uses i18next with react-i18next for Ink components.
 * English resources initialize synchronously; other locales load before first render.
 */

import i18next, { type i18n as I18nInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';

import {
  DEFAULT_LOCALE,
  resolveLocale,
  SUPPORTED_LOCALES,
  SupportedLocale,
} from '@factory/i18n';

import commandsEn from '@/i18n/locales/en/commands.json';
import commonEn from '@/i18n/locales/en/common.json';
import errorsEn from '@/i18n/locales/en/errors.json';

const resources = {
  en: {
    common: commonEn,
    errors: errorsEn,
    commands: commandsEn,
  },
} as const;

let i18nInstance: I18nInstance | null = null;

/**
 * Initialize i18next synchronously with the given locale.
 *
 * Uses `initImmediate: false` so that i18next initializes synchronously,
 * preventing a flash of untranslated content on first render.
 *
 * @param locale - The locale to use (from detectLocale() or user preference)
 * @returns The initialized i18next instance
 */
export function initI18n(
  locale: SupportedLocale = DEFAULT_LOCALE
): I18nInstance {
  // If already initialized, update language and return
  if (i18nInstance?.isInitialized) {
    if (i18nInstance.language !== locale) {
      void i18nInstance.changeLanguage(locale);
    }
    return i18nInstance;
  }

  void i18next.use(initReactI18next).init({
    resources,
    lng: locale,
    fallbackLng: SupportedLocale.English,
    supportedLngs: [...SUPPORTED_LOCALES],
    defaultNS: 'common',
    ns: ['common', 'errors', 'commands'],

    interpolation: {
      // React already escapes rendered strings
      escapeValue: false,
    },

    // Synchronous initialization — critical for avoiding FOUC
    initImmediate: false,
    showSupportNotice: false,

    // Return key name as fallback only if English value is also missing.
    // With our setup English is always loaded, so this means missing keys
    // in other locales will show the English string.
    returnNull: false,
    returnEmptyString: false,
  });

  i18nInstance = i18next;
  return i18next;
}

type LocaleModule = { default: object };

export async function loadLocale(locale: SupportedLocale): Promise<void> {
  if (locale === SupportedLocale.English) return;
  const i18n = i18nInstance ?? initI18n();
  if (i18n.hasResourceBundle(locale, 'common')) return;

  const imports: Partial<
    Record<
      SupportedLocale,
      () => Promise<[LocaleModule, LocaleModule, LocaleModule]>
    >
  > = {
    [SupportedLocale.Italian]: () =>
      Promise.all([
        import('@/i18n/locales/it/common.json'),
        import('@/i18n/locales/it/errors.json'),
        import('@/i18n/locales/it/commands.json'),
      ]),
    [SupportedLocale.Japanese]: () =>
      Promise.all([
        import('@/i18n/locales/ja/common.json'),
        import('@/i18n/locales/ja/errors.json'),
        import('@/i18n/locales/ja/commands.json'),
      ]),
    [SupportedLocale.Korean]: () =>
      Promise.all([
        import('@/i18n/locales/ko/common.json'),
        import('@/i18n/locales/ko/errors.json'),
        import('@/i18n/locales/ko/commands.json'),
      ]),
    [SupportedLocale.ChineseSimplified]: () =>
      Promise.all([
        import('@/i18n/locales/zh-CN/common.json'),
        import('@/i18n/locales/zh-CN/errors.json'),
        import('@/i18n/locales/zh-CN/commands.json'),
      ]),
  };
  const load = imports[locale];
  // Locales only the desktop and web app ship fall back to English.
  if (!load) return;
  const [common, errors, commands] = await load();
  i18n.addResourceBundle(locale, 'common', common.default);
  i18n.addResourceBundle(locale, 'errors', errors.default);
  i18n.addResourceBundle(locale, 'commands', commands.default);
}

/**
 * Get the current i18next instance.
 * Throws if initI18n() has not been called yet.
 */
export function getI18n(): I18nInstance {
  if (!i18nInstance?.isInitialized) {
    throw new Error(
      'i18n not initialized. Call initI18n() before accessing the instance.'
    );
  }
  return i18nInstance;
}

/**
 * `saved`, the user's language, else the one this instance runs in, loaded
 * and ready to pass as `lng`. The daemon's instance starts in English and
 * never follows the user's choice, so a string it renders for the user names
 * the language itself.
 */
export async function loadUserLocale(
  saved: string | undefined
): Promise<SupportedLocale> {
  const locale = resolveLocale({ saved, candidates: [getI18n().language] });
  await loadLocale(locale);
  return locale;
}

export function getWorktreeDirDeprecationMessage(): string {
  return getI18n().t('commands:worktreeDirDeprecated', {
    defaultValue: commandsEn.worktreeDirDeprecated,
  });
}

export function getWorktreeBranchUnavailableMessage(message: string): string {
  return `${message} ${getI18n().t('commands:worktreeIsolationGuidance')}`;
}
