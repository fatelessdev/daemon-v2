/**
 * Creates empty placeholder files for the native binaries under src/generated/
 * so `bun test` can load modules that embed them on a clean clone without a
 * Factory release. Never overwrites existing files.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { GENERATED, OPTIONAL } from './natives';

for (const target of [...Object.values(GENERATED), ...Object.values(OPTIONAL)]) {
  if (existsSync(target)) continue;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, new Uint8Array());
}
