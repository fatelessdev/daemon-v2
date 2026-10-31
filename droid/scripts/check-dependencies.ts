/**
 * Checks installed npm packages against the copies bundled into a Droid
 * release, file by file.
 *
 *   bun scripts/check-dependencies.ts <droid-re/extracted/<version>> [--write-patches=a,b]
 *
 * The release's sourcemaps carry every bundled node_modules file. For each
 * bundled package this finds the installed copy (any version in the isolated
 * store) whose files match best and reports packages that do not match
 * exactly. That means either a wrong pin (fix package.json or its overrides)
 * or a package Factory patched. Once the pin is right, name the patched
 * packages in --write-patches and the difference is written to patches/ in
 * the format `patchedDependencies` expects; add each to package.json.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const droidRoot = join(import.meta.dir, '..');
const store = join(droidRoot, 'node_modules', '.bun');

type Files = Map<string, Buffer>;

function listFiles(dir: string, skipNodeModules = true): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skipNodeModules && entry.name === 'node_modules') continue;
      for (const file of listFiles(join(dir, entry.name), skipNodeModules)) {
        out.push(join(entry.name, file));
      }
    } else {
      out.push(entry.name);
    }
  }
  return out;
}

/** Every package directory under a node_modules tree, nested ones included. */
function bundledPackages(nodeModules: string): { name: string; dir: string }[] {
  const out: { name: string; dir: string }[] = [];
  for (const entry of readdirSync(nodeModules)) {
    const scoped = entry.startsWith('@');
    const names = scoped ? readdirSync(join(nodeModules, entry)).map((n) => `${entry}/${n}`) : [entry];
    for (const name of names) {
      const dir = join(nodeModules, ...name.split('/'));
      out.push({ name, dir });
      const nested = join(dir, 'node_modules');
      if (existsSync(nested)) out.push(...bundledPackages(nested));
    }
  }
  return out;
}

/** Installed copies of a package in the isolated store, keyed by version. */
function installedCopies(name: string): Map<string, string> {
  const prefix = `${name.replace('/', '+')}@`;
  const copies = new Map<string, string>();
  for (const entry of readdirSync(store)) {
    if (!entry.startsWith(prefix)) continue;
    const dir = join(store, entry, 'node_modules', ...name.split('/'));
    if (!existsSync(dir)) continue;
    const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version as string;
    copies.set(version, dir);
  }
  return copies;
}

function compare(bundled: Files, installedDir: string): string[] {
  const differing: string[] = [];
  for (const [file, content] of bundled) {
    const path = join(installedDir, file);
    if (!existsSync(path) || !readFileSync(path).equals(content)) differing.push(file);
  }
  return differing;
}

function writePatch(name: string, version: string, installedDir: string, bundledDir: string, files: string[]) {
  const chunks: string[] = [];
  for (const file of files.sort()) {
    const posix = file.split(sep).join('/');
    const result = Bun.spawnSync([
      'git', 'diff', '--no-index', '--no-color', '--src-prefix=a/', '--dst-prefix=b/',
      join(installedDir, file), join(bundledDir, file),
    ]);
    // git prints absolute paths for --no-index; rewrite them to package paths.
    const diff = result.stdout.toString().replace(/^(diff --git|---|\+\+\+) .*$/gm, (line) => {
      if (line.startsWith('diff --git')) return `diff --git a/${posix} b/${posix}`;
      return line.startsWith('---') ? `--- a/${posix}` : `+++ b/${posix}`;
    });
    chunks.push(diff);
  }
  const dir = join(droidRoot, 'patches');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name.replace('/', '%2F')}@${version}.patch`);
  writeFileSync(file, chunks.join(''));
  return relative(droidRoot, file);
}

function main() {
  const [extracted, flag] = process.argv.slice(2);
  if (!extracted) {
    console.error('usage: bun scripts/check-dependencies.ts <extracted/<version>> [--write-patches=a,b]');
    process.exit(2);
  }
  const src = join(extracted, 'src');
  const toPatch = new Set(flag?.startsWith('--write-patches=') ? flag.slice('--write-patches='.length).split(',') : []);

  const roots = [join(src, 'node_modules'), ...readdirSync(join(src, 'packages')).map((p) => join(src, 'packages', p, 'node_modules'))];
  let mismatches = 0;
  const seen = new Set<string>();
  for (const root of roots.filter(existsSync)) {
    for (const { name, dir } of bundledPackages(root)) {
      if (!statSync(dir).isDirectory()) continue;
      const files: Files = new Map(listFiles(dir).map((f) => [f, readFileSync(join(dir, f))]));
      if (files.size === 0) continue;
      const copies = installedCopies(name);
      let best: { version: string; dir: string; differing: string[] } | undefined;
      for (const [version, installedDir] of copies) {
        const differing = compare(files, installedDir);
        if (!best || differing.length < best.differing.length) best = { version, dir: installedDir, differing };
      }
      const label = relative(src, dir).split(sep).join('/');
      if (!best) {
        console.log(`not installed  ${label}`);
        mismatches++;
        continue;
      }
      if (best.differing.length === 0) continue;
      if (toPatch.has(name) && !seen.has(name)) {
        seen.add(name);
        console.log(`patched        ${name}@${best.version} (${best.differing.length} files) -> ${writePatch(name, best.version, best.dir, dir, best.differing)}`);
        continue;
      }
      console.log(`differs        ${label} vs ${best.version}: ${best.differing.length}/${files.size} files, e.g. ${best.differing[0]}`);
      mismatches++;
    }
  }
  console.log(mismatches === 0 ? 'all bundled packages match' : `${mismatches} packages differ`);
  process.exit(mismatches === 0 ? 0 : 1);
}

main();
