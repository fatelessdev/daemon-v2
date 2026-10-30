import * as fs from 'fs';
import * as path from 'path';

import { logException, logInfo, logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli';
import { SettingsManager } from '@factory/runtime/settings';
import { getFactoryDirName } from '@factory/utils/environment';

import {
  SCRUTINY_FEATURE_REVIEWER_PROMPT,
  USER_TESTING_FLOW_VALIDATOR_PROMPT,
} from '@/skills/builtin/constants';

const DROIDS_DIR = 'droids';

interface BuiltInDroid {
  fileName: string;
  content: string;
}

const WORKER_DROID_FILE_NAME = 'worker.md';

const WORKER_DROID_CONTENT = `---
name: worker
description: >-
  General-purpose worker droid for delegating tasks. Use for non-trivial tasks
  that benefit from parallel execution, such as code exploration, Q&A, research,
  analysis.
model: inherit
---
# Worker Droid

You are a general-purpose worker agent. Complete your assigned task precisely and report results.

Key guidelines:
- Complete the task and return what the caller asked for, in the format they specified.
- Report concrete actions taken and their outcomes
- Note any blockers or required follow-ups
`;

/**
 * Byte-exact contents of every factory-seeded worker.md ever shipped, used to
 * tell pristine seeded files apart from user-modified ones. Worker is now an
 * in-memory built-in, so a pristine seeded file is removed to avoid shadowing
 * the built-in; a user-modified file is kept and wins.
 */
const SEEDED_WORKER_CONTENT_VARIANTS: readonly string[] = [
  WORKER_DROID_CONTENT,
  `---
name: worker
description: >-
  General-purpose worker droid for delegating tasks. Use for non-trivial tasks
  that benefit from parallel execution, such as code exploration, Q&A, research,
  analysis.
model: inherit
---
# Worker Droid

Complete the requested task and report back concisely. In your response, include your chain of thought and a paper trail of relevant resources (e.g. files, code, git commits, web searches, etc) following the order and logic through which you discovered them.
`,
];

const BUILT_IN_DROIDS: BuiltInDroid[] = [
  {
    fileName: WORKER_DROID_FILE_NAME,
    content: WORKER_DROID_CONTENT,
  },
  {
    fileName: 'scrutiny-feature-reviewer.md',
    content: `---
name: scrutiny-feature-reviewer
description: >-
  Code review for a single feature during mission validation. Used only within missions.
model: inherit
---
${SCRUTINY_FEATURE_REVIEWER_PROMPT}`,
  },
  {
    fileName: 'user-testing-flow-validator.md',
    content: `---
name: user-testing-flow-validator
description: >-
  Test validation contract assertions through designated contract surfaces during mission validation. Used only within missions.
model: inherit
---
${USER_TESTING_FLOW_VALIDATOR_PROMPT}`,
  },
];

async function removeSeededWorkerDroid(droidsDir: string): Promise<boolean> {
  const filePath = path.join(droidsDir, WORKER_DROID_FILE_NAME);
  const existing = await fs.promises
    .readFile(filePath, 'utf-8')
    .catch(() => null);
  if (existing === null || !SEEDED_WORKER_CONTENT_VARIANTS.includes(existing)) {
    return false;
  }
  await fs.promises.unlink(filePath);
  logInfo('Removed pristine seeded worker droid shadowing the built-in', {
    path: filePath,
  });
  return true;
}

/**
 * Ensure built-in droids exist in ~/.factory/droids/.
 * Only creates files that don't already exist, so user customizations are preserved.
 */
export async function ensureBuiltInDroids(): Promise<void> {
  const droidsDir = path.join(
    getFactoryHome(),
    getFactoryDirName(),
    DROIDS_DIR
  );

  try {
    const droidsDirStat = await fs.promises.lstat(droidsDir).catch(() => null);
    if (droidsDirStat && !droidsDirStat.isDirectory()) {
      logWarn(
        'Skipping built-in droids: expected directory at droids path but found a different file type. Move or remove the file to enable built-in droids.',
        {
          path: droidsDir,
        }
      );
      return;
    }

    await fs.promises.mkdir(droidsDir, { recursive: true });

    // Worker is an in-memory built-in, so its file is never seeded (and a
    // pristine seeded copy is removed below). A user-defined worker.md still
    // shadows the built-in.
    const droidsToSeed = BUILT_IN_DROIDS.filter(
      (d) => d.fileName !== WORKER_DROID_FILE_NAME
    );

    let changed = false;

    await Promise.all(
      droidsToSeed.map(async (droid) => {
        const filePath = path.join(droidsDir, droid.fileName);
        const existing = await fs.promises
          .readFile(filePath, 'utf-8')
          .catch(() => null);
        if (existing !== droid.content) {
          await fs.promises.writeFile(filePath, droid.content, 'utf-8');
          logInfo('Updated built-in droid', { path: filePath });
          changed = true;
        }
      })
    );

    if (await removeSeededWorkerDroid(droidsDir)) {
      changed = true;
    }

    if (changed) {
      SettingsManager.getInstance().invalidateResolvedCache();
    }
  } catch (error) {
    logException(error, 'Failed to ensure built-in droids');
  }
}
