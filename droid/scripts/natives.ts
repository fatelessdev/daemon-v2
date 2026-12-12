/**
 * Stages the native binaries Droid embeds, taken from a Factory release.
 *
 *   bun scripts/natives.ts <droid binary | droid-re/extracted/<version>>
 *
 * The path can also come from DROID_EXTRACTED. Droid embeds these with
 * `import x from '...' with { type: 'file' }`; Factory's CI produced them
 * (ripgrep, keytar, the Script runtime, agent-browser, the Linux seccomp
 * helper, bun-pty's Rust libraries), so they come from the release instead
 * of npm. Each lands where its import expects it: src/generated/
 * (gitignored) and bun-pty's rust-pty/target/release/ in node_modules, so
 * run this again after a fresh `bun install`.
 *
 * A release binary is read through its module graph, which holds the natives
 * of that binary's platform (Factory's Linux build: a real apply-seccomp, an
 * empty wxc-exec). An extracted directory is read from its `bun/` folder.
 * Whatever the release lacks gets an empty file, which is what Factory's own
 * builds embed for another platform's helper: each module treats an empty
 * file as "not available on this platform" (the macOS SQLite library, the
 * Windows wxc-exec, a Windows release's apply-seccomp).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { graphRoot, readModuleGraph } from './lib/bun-module-graph';

const droidRoot = join(import.meta.dir, '..');
const generated = join(droidRoot, 'src', 'generated');

/** Required natives embedded from src/generated/ (original name -> import target). */
export const GENERATED: Record<string, string> = {
  rg: join(generated, 'bin', 'rg'),
  keytar: join(generated, 'bin', 'keytar'),
  'script-runtime': join(generated, 'bin', 'script-runtime'),
  'agent-browser': join(generated, 'agent-browser', 'agent-browser'),
};

/** Original file name -> where its import resolves. */
function destinations(): Record<string, string> {
  const require = createRequire(join(droidRoot, 'package.json'));
  const bunPty = join(dirname(require.resolve('bun-pty/package.json')), 'rust-pty', 'target', 'release');
  return {
    ...GENERATED,
    'rust_pty.dll': join(bunPty, 'rust_pty.dll'),
    'rust_pty_arm64.dll': join(bunPty, 'rust_pty_arm64.dll'),
    'librust_pty.so': join(bunPty, 'librust_pty.so'),
    'librust_pty.dylib': join(bunPty, 'librust_pty.dylib'),
    'librust_pty_arm64.so': join(bunPty, 'librust_pty_arm64.so'),
    'librust_pty_arm64.dylib': join(bunPty, 'librust_pty_arm64.dylib'),
  };
}

/** Embedded when the release carries them, else empty. */
export const OPTIONAL: Record<string, string> = {
  'apply-seccomp': join(generated, 'bin', 'apply-seccomp'),
  'wxc-exec': join(generated, 'bin', 'wxc-exec'),
  'libsqlite3.dylib': join(generated, 'bin', 'libsqlite3.dylib'),
  'libsqlite3.sha256': join(generated, 'bin', 'libsqlite3.sha256'),
};

/**
 * Bun names embedded files `<stem>-<8 char hash><ext>`; an extensionless
 * file keeps a bare trailing dot (`rg-y48ppeps.`), which is no extension.
 */
export function originalName(bundled: string): string {
  const match = /^(.*)-[a-z0-9]{8}(\.[^-]*)?$/.exec(bundled);
  if (!match) return bundled;
  const ext = match[2] === '.' ? '' : (match[2] ?? '');
  return match[1] + ext;
}

/** True when every native the build embeds is in place and rg is not a zero-byte stub. */
export function nativesStaged(): boolean {
  const all = [...Object.values(destinations()), ...Object.values(OPTIONAL)];
  return all.every(existsSync) && statSync(GENERATED.rg).size > 0;
}

/** The release's top-level files, by original name. */
function releaseFiles(source: string): Map<string, Uint8Array | string> {
  if (statSync(source).isFile()) {
    const graph = readModuleGraph(readFileSync(source));
    const root = graphRoot(graph);
    return new Map(
      graph
        .filter((m) => m.name.startsWith(root) && !m.name.slice(root.length).includes('/'))
        .map((m) => [originalName(m.name.slice(root.length)), m.contents]),
    );
  }
  const bunDir = join(source, 'bun');
  return new Map(readdirSync(bunDir).map((f) => [originalName(f), join(bunDir, f)]));
}

function stage(target: string, file: Uint8Array | string | undefined) {
  mkdirSync(dirname(target), { recursive: true });
  if (typeof file === 'string') copyFileSync(file, target);
  else writeFileSync(target, file ?? new Uint8Array());
}

function main() {
  const source = process.argv[2] ?? process.env.DROID_EXTRACTED;
  if (!source) {
    console.error('usage: bun scripts/natives.ts <droid binary | droid-re/extracted/<version>>  (or set DROID_EXTRACTED)');
    process.exit(2);
  }
  const available = releaseFiles(source);

  const missing: string[] = [];
  for (const [name, target] of Object.entries(destinations())) {
    const file = available.get(name);
    if (file === undefined) {
      missing.push(name);
      continue;
    }
    stage(target, file);
    console.log(`staged ${name}`);
  }
  for (const [name, target] of Object.entries(OPTIONAL)) {
    const file = available.get(name);
    stage(target, file);
    console.log(file === undefined ? `empty  ${name}` : `staged ${name}`);
  }
  if (missing.length > 0) {
    console.error(`not in ${source}: ${missing.join(', ')}`);
    process.exit(1);
  }
}

if (import.meta.main) main();
