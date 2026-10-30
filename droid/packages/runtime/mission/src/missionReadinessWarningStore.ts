import * as crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { z } from 'zod';

import { logWarn } from '@factory/logging';
import { isErrnoException } from '@factory/utils/errors';

import { getFactoryHomeOperationalPath } from '../../cli/src/home';

const MISSION_READINESS_WARNINGS_SHOWN_FILE =
  'mission-readiness-warnings-shown.json';

const MissionReadinessWarningsShownFileSchema = z.object({
  version: z.number().optional(),
  folders: z.array(z.string()),
});

let writeQueue = Promise.resolve();

function getStorePath(): string {
  return getFactoryHomeOperationalPath(
    'state',
    MISSION_READINESS_WARNINGS_SHOWN_FILE
  );
}

/** Reads the set of folders whose readiness warning the user has acknowledged. */
export async function readMissionReadinessWarningShownFolders(): Promise<
  Set<string>
> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(getStorePath(), 'utf8');
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') {
      return new Set();
    }
    logWarn('Failed to read mission readiness warnings shown file', { cause });
    return new Set();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    logWarn('Failed to parse mission readiness warnings shown file', {
      cause,
    });
    return new Set();
  }
  const result = MissionReadinessWarningsShownFileSchema.safeParse(parsed);
  if (!result.success) {
    logWarn('Invalid mission readiness warnings shown file shape', {
      cause: result.error,
    });
    return new Set();
  }
  return new Set(result.data.folders);
}

/** Persists that the user acknowledged the readiness warning for a folder. */
export async function recordMissionReadinessWarningShown(
  cwd: string
): Promise<void> {
  const write = writeQueue.then(async () => {
    const folders = await readMissionReadinessWarningShownFolders();
    if (folders.has(cwd)) {
      return;
    }
    folders.add(cwd);

    const filePath = getStorePath();
    const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    try {
      await fs.promises.writeFile(
        tempPath,
        JSON.stringify({ version: 1, folders: Array.from(folders).sort() }),
        'utf8'
      );
      await fs.promises.rename(tempPath, filePath);
    } finally {
      await fs.promises.rm(tempPath, { force: true });
    }
  });
  writeQueue = write.then(
    () => undefined,
    () => undefined
  );
  return await write;
}
