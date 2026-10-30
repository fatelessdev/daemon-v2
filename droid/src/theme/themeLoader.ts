/**
 * Loads user-provided themes from ~/.factory/themes/ (or ~/.factory-dev/themes/).
 */
import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { getFactoryHome } from '@factory/runtime/cli/home';
import { getErrorCode, getErrorKind } from '@factory/utils/errors/errorCode';

import type { DroidTheme } from '@/theme/types';
import { readBoundedRegularFileSync } from '@/utils/boundedFileRead';
import { deferStartupWarning } from '@/utils/startupTrace';

const THEMES_DIR = 'themes';
// First-frame path: both bounds keep a pathological themes directory from
// delaying the first paint (mirrors the startup settings scan's caps).
const MAX_USER_THEME_FILE_BYTES = 1024 * 1024;
const MAX_USER_THEME_FILES = 64;

/**
 * Projection of a user theme file: the fields the engine dereferences
 * unconditionally must be present and well-typed; every optional palette
 * section passes through untouched.
 */
const UserThemeSchema = z
  .object({
    name: z.string(),
    appearance: z.enum(['dark', 'light']),
    colors: z
      .object({
        primary: z.string(),
        text: z.record(z.string(), z.unknown()),
        diff: z.record(z.string(), z.unknown()),
      })
      .passthrough(),
  })
  .passthrough();

function isValidThemeJson(obj: unknown): obj is DroidTheme {
  return UserThemeSchema.safeParse(obj).success;
}

/**
 * Scan the user themes directory and return all valid themes. Invalid files
 * are skipped with a deferred warning so a corrupt theme is diagnosable
 * instead of silently rendering the default palette. The warnings carry no
 * paths: theme file names are user-chosen and the directory encodes the home.
 */
export function loadUserThemes(): DroidTheme[] {
  const themesDir = path.join(getFactoryHome(), THEMES_DIR);
  const themes: DroidTheme[] = [];

  try {
    const jsonFiles = fs
      .readdirSync(themesDir)
      .filter((f) => f.endsWith('.json'))
      .sort();
    if (jsonFiles.length > MAX_USER_THEME_FILES) {
      deferStartupWarning((warn) =>
        warn(
          `[themeLoader] Theme directory exceeds the startup scan cap of ${MAX_USER_THEME_FILES}`,
          { fileCount: jsonFiles.length }
        )
      );
    }
    const files = jsonFiles.slice(0, MAX_USER_THEME_FILES);

    for (const file of files) {
      const filePath = path.join(themesDir, file);
      try {
        const { content } = readBoundedRegularFileSync(
          filePath,
          MAX_USER_THEME_FILE_BYTES
        );
        if (content === undefined) {
          deferStartupWarning((warn) =>
            warn('[themeLoader] Skipping oversized or irregular theme file')
          );
          continue;
        }
        const parsed: unknown = JSON.parse(content);
        if (isValidThemeJson(parsed)) {
          themes.push(parsed);
        } else {
          deferStartupWarning((warn) =>
            warn('[themeLoader] Skipping theme file with invalid shape')
          );
        }
      } catch (error) {
        deferStartupWarning((warn) =>
          warn('[themeLoader] Skipping unreadable or malformed theme file', {
            reason: getErrorKind(error),
          })
        );
      }
    }
  } catch (error) {
    // A missing themes directory is the ordinary no-user-themes case.
    if (getErrorCode(error) !== 'ENOENT') {
      deferStartupWarning((warn) =>
        warn('[themeLoader] Failed to read user themes directory', {
          reason: getErrorKind(error),
        })
      );
    }
  }

  return themes;
}
