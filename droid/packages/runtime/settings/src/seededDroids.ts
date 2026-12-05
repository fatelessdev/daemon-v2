import fs from 'fs';
import { createHash } from 'node:crypto';
import path from 'path';

import { logWarn } from '@factory/logging';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors';

import { getFactoryHome } from '../../cli/src';

import type { CustomDroid, Settings } from '@factory/common/settings';

/**
 * Every record the startup seeder ever wrote into the personal droids folder,
 * keyed by droid name, as `sha256(JSON.stringify([description, systemPrompt]))`
 * of the loaded record. Replayed from git history through the commit before
 * seeding was removed. Seeding no longer exists, so this set is closed: later
 * prompt edits add nothing to it.
 */
const SEEDED_DROID_RECORDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'scrutiny-feature-reviewer',
    new Set([
      '49e6d8474714b14e6fb9b877ed550face6688ab4a206376565055d5dfb11993a',
      'f7285a0bd977b1f52ec05e6a69e4d165110188af95f972259fcd0d9fd9c95a27',
      '96aa38158cb6b09713f78488d65e9f30d7089b440582dfaf069b6c637f487d00',
      'c82f440232a47ee4e084b8fd3d816fa50c4b87d64cebf9733343a651846fbff0',
      'd2f285c00cd88e7f4b6b8908c6e19b57ee68345fb747017be44f86acd4c2d0d5',
      'ae0e7597258591c2da3890dc97e245ae18a0f045d3630bb487155de2f8391366',
      'd57af45466d94ca06dd98b360e079777e72478d4d8227a55bea59f62f87bbf8d',
      'e6a072d9a31335ea7decaf422d4707e1ef61e7b637e95bda5288759ae26ed3fa',
    ]),
  ],
  [
    'user-testing-flow-validator',
    new Set([
      '83534e49d07fbf4971ca06306491aa9f9e01d36c27c349062f8c5c4dd6d94db0',
      'f76d5fa720423b498619d4fb21a1bba59f9623292f15b58bdd9efc9fa1573791',
      'a39b41b0d95fa94a6b2b7db65ff01a41afb8d31521e5c9364ac16a4cd0ae4191',
      'ee2be33810948d63519deb61ad9c178cc711bb0c28bf215a277fd5a110a769e4',
      '502e9dfcb716b022223870c00430bdeaa705630660962e9a0a9b491da954e6f7',
      '10cc14cb289bdc0968d3150194e9cb0ac988631d7cdb6473f8ad7479b9c4b441',
      'e5ce98db4860d5352887fab943d8571741ac794a2bf87845fd10a45f2b67849d',
    ]),
  ],
  [
    'worker',
    new Set([
      '3eec05db887d06ff5ae6ea82c68b39b6f517454c15d5ae258bc40d23b70f6bae',
      'e3030cac7f9933901eb9c1810868c546e230b0e034c25a9e05b0c5a9e38bcaa6',
    ]),
  ],
]);

/** lstat failures that mean seeding never wrote into the folder. */
const UNSEEDED_FOLDER_ERROR_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
]);

function getPersonalDroidsDir(): string {
  return path.join(getFactoryHome(), getFactoryDirName(), 'droids');
}

/**
 * Whether the personal droids folder is one startup ever seeded into. Seeding
 * skipped anything that did not lstat as a real directory, so the contents of
 * a symlinked folder (dotfiles, for example) are user-owned, and a missing
 * folder holds nothing to classify.
 */
function isSeededPersonalDroidsDir(): boolean {
  // `throwIfNoEntry: false` would still throw on EACCES, which must count as
  // "not seeded" rather than fail the caller.
  try {
    return fs.lstatSync(getPersonalDroidsDir()).isDirectory();
  } catch (error) {
    const code = getErrorCode(error);
    if (code === undefined || !UNSEEDED_FOLDER_ERROR_CODES.has(code)) {
      logWarn('Could not inspect the personal droids folder', { code });
    }
    return false;
  }
}

/**
 * Whether a droid record equals one the startup seeder wrote into the personal
 * droids folder. The seeder only ever wrote a name, a description, `model:
 * inherit`, and a prompt, and the settings writer preserves exactly those
 * loaded fields when it rewrites the file, so the loaded record (not the file
 * bytes, path, or name alone) identifies a Factory copy.
 *
 * An edit makes the record user-owned when its canonical loaded fields no
 * longer satisfy this predicate. Normalization-only edits, timestamp-only
 * edits, and edits yielding another exact historical record remain
 * seed-identical and are intentionally indistinguishable from Factory copies.
 */
export function isFactorySeededDroid(droid: CustomDroid): boolean {
  if (droid.pluginId !== undefined) {
    return false;
  }
  const { metadata } = droid;
  const seededRecords = SEEDED_DROID_RECORDS.get(metadata.name);
  if (seededRecords === undefined) {
    return false;
  }
  // FACTORY_HOME_OVERRIDE may be relative, and settings keep it unresolved in
  // filePath, so both sides are resolved before comparing.
  if (
    path.resolve(droid.filePath) !==
    path.resolve(getPersonalDroidsDir(), `${metadata.name}.md`)
  ) {
    return false;
  }
  if (
    metadata.model !== 'inherit' ||
    metadata.reasoningEffort !== undefined ||
    metadata.tools !== undefined ||
    metadata.mcpServers !== undefined ||
    metadata.version !== undefined
  ) {
    return false;
  }
  const recordHash = createHash('sha256')
    .update(JSON.stringify([metadata.description, droid.systemPrompt]))
    .digest('hex');
  if (!seededRecords.has(recordHash)) {
    return false;
  }
  return isSeededPersonalDroidsDir();
}

/**
 * The user settings level as resolution sees it: Factory's seeded copies are
 * dropped before the hierarchy merge, so they neither reach the catalog nor
 * take a name away from a lower-precedence droid (a user plugin's, say). The
 * raw level keeps them, so a droid save never treats one as an orphan file.
 */
export function withoutFactorySeededDroids(settings: Settings): Settings {
  const droids = settings.droids?.customDroids;
  if (droids === undefined || !droids.some(isFactorySeededDroid)) {
    return settings;
  }
  return {
    ...settings,
    droids: {
      ...settings.droids,
      customDroids: droids.filter((droid) => !isFactorySeededDroid(droid)),
    },
  };
}
