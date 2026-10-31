/**
 * Stages the native binaries Droid embeds, taken from an extracted release.
 *
 *   bun scripts/natives.ts [droid-re/extracted/<version>]
 *
 * The path can also come from DROID_EXTRACTED. Droid embeds these with
 * `import x from '...' with { type: 'file' }`; Factory's CI produced them
 * (ripgrep, keytar, the Script runtime, agent-browser, bun-pty's Rust
 * library), so they come from the release instead of npm. Each lands where
 * its import expects it: src/generated/ (gitignored) and bun-pty's
 * rust-pty/target/release/ in node_modules, so run this again after a fresh
 * `bun install`.
 *
 * A Windows release carries no Linux seccomp helper and no macOS SQLite
 * library. Those imports get empty files, which is what Factory's own
 * Windows build embedded: both modules treat an empty file as "not
 * available on this platform".
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const droidRoot = join(import.meta.dir, '..');
const generated = join(droidRoot, 'src', 'generated');

/** Original file name -> where its import resolves. */
function destinations(): Record<string, string> {
  const require = createRequire(join(droidRoot, 'package.json'));
  const bunPty = join(dirname(require.resolve('bun-pty/package.json')), 'rust-pty', 'target', 'release');
  return {
    rg: join(generated, 'bin', 'rg'),
    keytar: join(generated, 'bin', 'keytar'),
    'script-runtime': join(generated, 'bin', 'script-runtime'),
    'agent-browser': join(generated, 'agent-browser', 'agent-browser'),
    'rust_pty.dll': join(bunPty, 'rust_pty.dll'),
    'librust_pty.so': join(bunPty, 'librust_pty.so'),
    'librust_pty.dylib': join(bunPty, 'librust_pty.dylib'),
    'librust_pty_arm64.so': join(bunPty, 'librust_pty_arm64.so'),
    'librust_pty_arm64.dylib': join(bunPty, 'librust_pty_arm64.dylib'),
  };
}

const PLACEHOLDERS = ['apply-seccomp', 'libsqlite3.dylib', 'libsqlite3.sha256'].map((name) =>
  join(generated, 'bin', name),
);

/** Bun names embedded files `<stem>-<8 char hash><ext>`. */
function originalName(bundled: string): string {
  const match = /^(.*)-[a-z0-9]{8}(\.[^-]*)?$/.exec(bundled);
  return match ? match[1] + (match[2] ?? '') : bundled;
}

/** True when every native the build embeds is in place. */
export function nativesStaged(): boolean {
  return [...Object.values(destinations()), ...PLACEHOLDERS].every(existsSync);
}

function main() {
  const extracted = process.argv[2] ?? process.env.DROID_EXTRACTED;
  if (!extracted) {
    console.error('usage: bun scripts/natives.ts <droid-re/extracted/<version>>  (or set DROID_EXTRACTED)');
    process.exit(2);
  }
  const bunDir = join(extracted, 'bun');
  const available = new Map(readdirSync(bunDir).map((f) => [originalName(f), join(bunDir, f)]));

  const missing: string[] = [];
  for (const [name, target] of Object.entries(destinations())) {
    const source = available.get(name);
    if (!source) {
      missing.push(name);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    console.log(`staged ${name}`);
  }
  for (const target of PLACEHOLDERS) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '');
  }
  if (missing.length > 0) {
    console.error(`not in ${bunDir}: ${missing.join(', ')}`);
    process.exit(1);
  }
}

if (import.meta.main) main();
