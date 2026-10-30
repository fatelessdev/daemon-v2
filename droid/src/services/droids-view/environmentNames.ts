import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import {
  loadJsonFileWithBackup,
  saveJsonFileAtomic,
} from '@factory/runtime/json-store';

import { ENVIRONMENT_NAMES_FILE_NAME } from '@/services/droids-view/constants';
import { EnvironmentNamesFileSchema } from '@/services/droids-view/schemas';

import type { z } from 'zod';

type EnvironmentNamesFile = z.infer<typeof EnvironmentNamesFileSchema>;

const isEnvironmentNamesFile = (data: unknown): data is EnvironmentNamesFile =>
  EnvironmentNamesFileSchema.safeParse(data).success;

const getFilePath = () =>
  getFactoryHomeOperationalPath('cache', ENVIRONMENT_NAMES_FILE_NAME);

/**
 * Environment names by id as of the last environment list, which name
 * environment computers until the next list answers. A missing or
 * unreadable file reads as no names.
 */
export function readSavedEnvironmentNames(): Map<string, string> {
  const filePath = getFilePath();
  const file = loadJsonFileWithBackup(
    filePath,
    `${filePath}.bak`,
    isEnvironmentNamesFile,
    () => ({ names: {} }),
    { restoreFromBackup: false }
  );
  return new Map(Object.entries(file.names));
}

/** Replaces the saved names with the latest environment list's. */
export function saveEnvironmentNames(names: ReadonlyMap<string, string>): void {
  const filePath = getFilePath();
  saveJsonFileAtomic(filePath, `${filePath}.bak`, {
    names: Object.fromEntries(names),
  } satisfies EnvironmentNamesFile);
}
