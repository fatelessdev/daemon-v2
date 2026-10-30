import { SupportedLocale } from './enums';

import type { AppLocale } from './types';

/** Every locale with CLI translations (must match the CLI's locales/ directory names). */
export const SUPPORTED_LOCALES: readonly SupportedLocale[] = [
  SupportedLocale.English,
  SupportedLocale.Italian,
  SupportedLocale.Japanese,
  SupportedLocale.ChineseSimplified,
  SupportedLocale.Korean,
];

/** Locales the desktop and web app ship translations for. */
export const APP_SUPPORTED_LOCALES: readonly AppLocale[] = [
  SupportedLocale.English,
  SupportedLocale.Japanese,
  SupportedLocale.Korean,
  SupportedLocale.German,
  SupportedLocale.Spanish,
  SupportedLocale.Italian,
  SupportedLocale.Polish,
  SupportedLocale.French,
];

/** Default and fallback locale. */
export const DEFAULT_LOCALE = SupportedLocale.English;

/** Each locale's name in its own language, for language pickers. */
export const NATIVE_LOCALE_NAMES: Readonly<Record<SupportedLocale, string>> = {
  [SupportedLocale.English]: 'English',
  [SupportedLocale.Italian]: 'Italiano',
  [SupportedLocale.Japanese]: '日本語',
  [SupportedLocale.ChineseSimplified]: '简体中文',
  [SupportedLocale.Korean]: '한국어',
  [SupportedLocale.German]: 'Deutsch',
  [SupportedLocale.Spanish]: 'Español',
  [SupportedLocale.Polish]: 'Polski',
  [SupportedLocale.French]: 'Français',
};

/** Normalized (lowercase, `-`-separated) locale tags mapped to supported locales. */
export const LOCALE_TAG_ALIASES: Readonly<Record<string, SupportedLocale>> = {
  en: SupportedLocale.English,
  it: SupportedLocale.Italian,
  'it-it': SupportedLocale.Italian,
  ja: SupportedLocale.Japanese,
  ko: SupportedLocale.Korean,
  de: SupportedLocale.German,
  es: SupportedLocale.Spanish,
  pl: SupportedLocale.Polish,
  fr: SupportedLocale.French,
  'zh-cn': SupportedLocale.ChineseSimplified,
  // Traditional Chinese falls back to Simplified until it has its own locale.
  'zh-tw': SupportedLocale.ChineseSimplified,
  'zh-hans': SupportedLocale.ChineseSimplified,
  zh: SupportedLocale.ChineseSimplified,
};
