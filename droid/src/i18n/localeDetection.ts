/**
 * Locale detection for the CLI TUI.
 *
 * Reads POSIX locale environment variables in standard precedence order:
 *   LC_ALL > LC_MESSAGES > LANG
 *
 * Maps detected locale to a supported locale code, falling back to English.
 */

import { join } from 'node:path';

import { parse as parseJsonc, type ParseError } from 'jsonc-parser';

import {
  resolveLocale,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from '@factory/i18n';
import { getFactoryHome } from '@factory/runtime/cli/home';
import { isMissingFileError } from '@factory/runtime/json-store';
import {
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
} from '@factory/runtime/settings/constants';
import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';
import { getErrorKind } from '@factory/utils/errors/errorCode';
import { isRecord } from '@factory/utils/json';

import { initI18n, loadLocale } from '@/i18n';
import { readBoundedRegularFileSync } from '@/utils/boundedFileRead';
import { MAX_STARTUP_SETTINGS_FILE_BYTES } from '@/utils/constants';

import type { logWarn } from '@factory/logging';
import type { i18n as I18nInstance } from 'i18next';

function getPosixLocaleCandidates(): Array<string | undefined> {
  return [process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG];
}

/**
 * Detect the user's preferred locale from environment variables.
 *
 * POSIX precedence: LC_ALL > LC_MESSAGES > LANG
 * Falls back to English for unsupported or missing locales.
 */
export function detectLocale(): SupportedLocale {
  return resolveLocale({ candidates: getPosixLocaleCandidates() });
}

/**
 * Detect locale with config override taking highest precedence.
 *
 * Precedence: config override > LC_ALL > LC_MESSAGES > LANG > English default
 *
 * @param configLocale - The persisted language preference from CLI config, or undefined
 * @returns The resolved locale to use
 */
export function detectLocaleWithConfig(
  configLocale: SupportedLocale | undefined
): SupportedLocale {
  return resolveLocale({
    saved: configLocale,
    candidates: getPosixLocaleCandidates(),
  });
}

/**
 * Loads logging lazily because the TUI imports this module before first
 * paint. The emitter must pass `logWarn` a literal message and keep per-call
 * values in metadata.
 */
function warnLocaleFallback(emit: (warn: typeof logWarn) => void): void {
  void import('@factory/logging')
    .then(({ logWarn: warn }) => emit(warn))
    .catch(() => undefined);
}

function readUserFileRawLocale(fileName: string): unknown {
  const filePath = join(getFactoryHome(), getFactoryDirName(), fileName);
  try {
    const { content } = readBoundedRegularFileSync(
      filePath,
      MAX_STARTUP_SETTINGS_FILE_BYTES
    );
    if (content === undefined) return undefined;
    // jsonc-parser recovers from malformed input instead of throwing, so a
    // truncated file must be rejected through its error list.
    const errors: ParseError[] = [];
    const parsed: unknown = parseJsonc(content, errors);
    if (errors.length > 0) return undefined;
    return isRecord(parsed) ? parsed.locale : undefined;
  } catch (error) {
    if (!isMissingFileError(error, filePath)) {
      warnLocaleFallback((warn) =>
        warn('[localeDetection] Failed to read saved language', {
          source: fileName,
          reason: getErrorKind(error),
        })
      );
    }
    return undefined;
  }
}

/**
 * The language saved in the user's settings.json or settings.local.json.
 * Like the settings resolver, a local value wins before validation, so an
 * unsupported local value is not replaced by the shared one.
 *
 * Lightweight commands call this before any output, so it reads the two
 * user files directly instead of loading the settings module, and treats a
 * missing, unreadable, oversized, or malformed file as no saved language.
 */
function readSavedUserLocale(): SupportedLocale | undefined {
  const saved =
    readUserFileRawLocale(SETTINGS_LOCAL_FILE_NAME) ??
    readUserFileRawLocale(SETTINGS_FILE_NAME);
  return SUPPORTED_LOCALES.find((locale) => locale === saved);
}
/**
 * Initialize i18n from the saved user language, then the locale
 * environment, then English. Never rejects: lightweight commands must still
 * run when the language can't be resolved.
 */
export async function initI18nFromLocalSettings(): Promise<I18nInstance> {
  const locale = detectLocaleWithConfig(readSavedUserLocale());
  try {
    await loadLocale(locale);
    return initI18n(locale);
  } catch (error) {
    warnLocaleFallback((warn) =>
      warn('[localeDetection] Failed to load locale, using English', {
        value: locale,
        reason: getErrorKind(error),
      })
    );
    return initI18n();
  }
}
