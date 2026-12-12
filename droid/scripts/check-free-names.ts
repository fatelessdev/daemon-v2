/**
 * Runs `tsc --noEmit` from droid/ and fails only on unknown-name errors
 * (TS2304 / TS2552), ignoring the ~13k baseline errors in recovered Factory code.
 */
import { join } from 'node:path';

const droidRoot = join(import.meta.dir, '..');
const result = Bun.spawnSync([join(droidRoot, 'node_modules', '.bin', 'tsc'), '--noEmit', '-p', '.'], {
  cwd: droidRoot,
  stdout: 'pipe',
  stderr: 'pipe',
});

const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;
const matches = output.split(/\r?\n/).filter((line) => /error TS(2304|2552)/.test(line));
for (const line of matches) console.log(line);
process.exit(matches.length > 0 ? 1 : 0);
