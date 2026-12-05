/**
 * Replaces droid/'s Factory files with those of one Droid release.
 *
 *   bun scripts/import-upstream.ts <droid-re/extracted/<version>> <release droid or droid.exe> <upstream checkout>/droid
 *
 * The destination must be a checkout of the droid/upstream branch: this
 * deletes its packages/, src/ and builtin-skills/ and writes the release's
 * in their place, so commit the result there as that release and merge it
 * into daemon/droid. It writes only Factory's files:
 *
 * 1. The TypeScript recovered from the binary's sourcemaps (the extracted
 *    release's src/), without the bundled node_modules: bun installs those
 *    from package.json. The release binary's own sourcemaps then overlay it:
 *    a Linux build carries Linux-only files (packages/runtime/shell/src/
 *    processGroups.ts) and its own agent-browser hash, which a tree
 *    extracted from the Windows build lacks. Overlaid files take the line
 *    endings of the tree they join, so only real changes reach the merge.
 * 2. Every text or file asset a module embeds (`import x from './a.md' with
 *    { type: 'text' }`), read from the release binary's module graph and put
 *    back at the path its import names. Bun stores text assets as Latin-1 or
 *    UTF-16 and records which; they are written back as the UTF-8 the source
 *    tree had. File assets are copied byte for byte. The graph names assets
 *    by hash, such as SKILL-09h1a4ja.md, and each chunk declares them in
 *    import order, so a module's imports are matched against the run of
 *    hashed names in its chunk with the same base names.
 *
 * Native binaries (ripgrep, keytar, the Script runtime, agent-browser, the
 * bun-pty and fff libraries) are left out. They are large build inputs rather
 * than source; scripts/natives.ts stages them at build time.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, normalize, relative, sep } from 'node:path';

import { Encoding, type GraphModule, graphRoot, moduleText, readModuleGraph, sourcemapSources } from './lib/bun-module-graph';

const SOURCE_DIRS = ['packages', 'src', 'builtin-skills'];
const UPSTREAM_BRANCH = 'droid/upstream';
/** The release's module root (`graphRoot`), set once the graph is read. */
let ROOT = '';

const EMBED_IMPORT = /import\s+\w+\s+from\s+['"]([^'"]+)['"]\s+with\s*\{\s*type:\s*['"](?:text|file)['"]/g;
const NATIVE = /(^|\/)(rg|keytar|script-runtime|apply-seccomp|agent-browser|wxc-exec|libsqlite3\.\w+)$|\.(dll|so|dylib)$/;

/**
 * Bun names embedded files `<stem>-<8 char hash><ext>`: SKILL-09h1a4ja.md is
 * SKILL.md and SKILL.md-7vcvqpz8.asset is SKILL.md.asset. The greedy stem
 * keeps hyphenated names such as dogfood-report-template.md intact.
 */
function originalName(bundled: string): string {
  const match = /^(.*)-[a-z0-9]{8}(\.[^-]*)?$/.exec(bundled);
  return match ? match[1] + (match[2] ?? '') : bundled;
}

/** Graph name without the root prefix; extensionless files keep a trailing dot ("agent-browser-wcst4wbn."). */
const bundledName = (name: string) => name.slice(ROOT.length).replace(/\.+$/, '');

function* walk(dir: string, skip = new Set<string>()): Generator<string> {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skip.has(entry.name)) yield* walk(path, skip);
    } else {
      yield path;
    }
  }
}

function copySources(srcRoot: string, dest: string) {
  for (const top of SOURCE_DIRS) {
    for (const source of walk(join(srcRoot, top), new Set(['node_modules']))) {
      const target = join(dest, relative(srcRoot, source));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
    }
  }
}

/** Writes the release's own sources where they differ from the extracted tree's; returns their paths. */
function overlayReleaseSources(dest: string, graph: GraphModule[]): string[] {
  const overlaid: string[] = [];
  for (const module of graph) {
    for (const { path, text } of sourcemapSources(module.sourcemap)) {
      const rel = path.replace(/^(\.\.\/)+/, '').replace(/^\/+/, '');
      const [top] = rel.split('/');
      if (!SOURCE_DIRS.includes(top) || rel.split('/').includes('node_modules')) continue;
      const target = join(dest, rel);
      const existing = existsSync(target) ? readFileSync(target, 'utf8') : undefined;
      if (existing?.replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n')) continue;
      const crlf = existing === undefined ? sourcesUseCrlf(dest) : existing.includes('\r\n');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, crlf ? text.replace(/\r?\n/g, '\r\n') : text);
      overlaid.push(rel);
    }
  }
  return overlaid;
}

let crlfTree: boolean | undefined;
/** Whether the extracted tree's sources end lines with CRLF (a Windows extract does). */
function sourcesUseCrlf(dest: string): boolean {
  crlfTree ??= readFileSync(join(dest, 'src', 'cli.ts'), 'utf8').includes('\r\n');
  return crlfTree;
}

/** Hashed asset names each chunk references, in order of first use. */
function assetsByChunk(graph: GraphModule[]): string[][] {
  return graph
    .filter((module) => module.name.endsWith('.js') || module.name === `${ROOT}droid`)
    .map((module) => {
      const refs: string[] = [];
      const reference = new RegExp(ROOT.replace(/[$]/g, '\\$&') + '([^"\'`]+)', 'g');
      for (const match of moduleText(module).matchAll(reference)) {
        const ref = match[1].replace(/\.+$/, '');
        if (!ref.startsWith('chunk-') && ref !== 'droid' && !refs.includes(ref)) refs.push(ref);
      }
      return refs;
    });
}

/** Filesystem path an embed import names, or undefined for a package path. */
function resolveImport(dest: string, moduleDir: string, spec: string): string | undefined {
  spec = spec.split('?')[0];
  if (spec.startsWith('@/')) return join(dest, 'src', spec.slice(2));
  if (spec.startsWith('.')) return normalize(join(moduleDir, spec));
  return undefined;
}

function* embeddingModules(dest: string): Generator<[string, string[]]> {
  for (const top of ['src', 'packages']) {
    for (const path of walk(join(dest, top))) {
      if (!/\.tsx?$/.test(path)) continue;
      const specs = [...readFileSync(path, 'utf8').matchAll(EMBED_IMPORT)].map((m) => m[1]);
      if (specs.length > 0) yield [path, specs];
    }
  }
}

/** The hashed names whose original names equal `wanted`, consecutively. */
function findRun(chunks: string[][], wanted: string[]): string[] | undefined {
  for (const refs of chunks) {
    const names = refs.map(originalName);
    for (let i = 0; i + wanted.length <= names.length; i++) {
      if (wanted.every((name, j) => names[i + j] === name)) return refs.slice(i, i + wanted.length);
    }
  }
  return undefined;
}

/**
 * A skill's `<name>/SKILL.md` is the embedded SKILL.md whose front matter
 * names that folder. Matching by run alone is ambiguous for a module that
 * embeds one SKILL.md: every chunk carrying any skill has a run of one, and
 * the first won (agent-browser came out as browse-wiki's text). The same
 * holds for agent-browser's `skill-data/<name>/SKILL.md.asset`, which the
 * Linux build's chunk lists out of import order.
 */
function skillFor(
  path: string,
  candidates: Map<string, Set<string>>,
  modules: Map<string, GraphModule>,
): string | undefined {
  const file = basename(path);
  if (file !== 'SKILL.md' && file !== 'SKILL.md.asset') return undefined;
  const folder = basename(dirname(path));
  return [...(candidates.get(file) ?? [])].find((ref) => {
    const module = modules.get(ref);
    return module && /^name:\s*['"]?([^'"\r\n]+)/m.exec(moduleText(module))?.[1].trim() === folder;
  });
}

/** The asset as it was in the source tree: text back to UTF-8, files as stored. */
function assetBytes(module: GraphModule): Uint8Array {
  return module.encoding === Encoding.Binary ? module.contents : Buffer.from(moduleText(module), 'utf8');
}

function restoreAssets(dest: string, graph: GraphModule[]): { written: number; unresolved: string[] } {
  const chunks = assetsByChunk(graph);
  const modules = new Map(graph.filter((m) => m.name.startsWith(ROOT)).map((m) => [bundledName(m.name), m]));
  const candidates = new Map<string, Set<string>>();
  for (const ref of chunks.flat()) {
    const name = originalName(ref);
    if (!candidates.has(name)) candidates.set(name, new Set());
    candidates.get(name)!.add(ref);
  }

  let written = 0;
  const unresolved: string[] = [];
  for (const [module, specs] of embeddingModules(dest)) {
    // Natives stay in the list so the run lines up with the chunk, which
    // declares them alongside the assets; they are skipped when writing.
    const targets = specs.flatMap((spec) => {
      const path = resolveImport(dest, dirname(module), spec);
      return path ? [{ spec, path }] : [];
    });
    if (targets.length === 0) continue;
    const run = findRun(
      chunks,
      targets.map((t) => basename(t.path)),
    );
    targets.forEach(({ spec, path: imported }, i) => {
      let path = imported;
      if (NATIVE.test(path.split(sep).join('/'))) return;
      let bundled = skillFor(path, candidates, modules) ?? run?.[i];
      if (!bundled) {
        const options = candidates.get(basename(path));
        bundled = options?.size === 1 ? [...options][0] : undefined;
      }
      // An extensionless `?raw` import ('@/repl/worker/dryRunPrelude?raw')
      // names a file Factory's build generated: the graph holds it with its
      // extension (dryRunPrelude-hhka9v7k.js), and the source tree has none.
      if (!bundled && extname(path) === '') {
        const named = [...candidates].filter(([name]) => name.startsWith(`${basename(path)}.`));
        if (named.length === 1 && named[0][1].size === 1) {
          bundled = [...named[0][1]][0];
          path += extname(originalName(bundled));
        }
      }
      const asset = bundled && modules.get(bundled);
      if (!asset) {
        unresolved.push(`${relative(dest, module)}: ${spec}`);
        return;
      }
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, assetBytes(asset));
      written++;
    });
  }
  return { written, unresolved };
}

function currentBranch(dir: string): string {
  const result = Bun.spawnSync(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
  return result.stdout.toString().trim();
}

function main() {
  const [extracted, release, dest] = process.argv.slice(2);
  if (!extracted || !release || !dest) {
    console.error(
      'usage: bun scripts/import-upstream.ts <droid-re/extracted/<version>> <release droid or droid.exe> <upstream checkout>/droid',
    );
    process.exit(2);
  }
  const branch = currentBranch(dest);
  if (branch !== UPSTREAM_BRANCH) {
    console.error(`${dest} is on ${branch || 'no branch'}; imports go on ${UPSTREAM_BRANCH} only.`);
    process.exit(2);
  }

  const graph = readModuleGraph(readFileSync(release));
  ROOT = graphRoot(graph);
  for (const top of SOURCE_DIRS) rmSync(join(dest, top), { recursive: true, force: true });
  copySources(join(extracted, 'src'), dest);
  for (const path of overlayReleaseSources(dest, graph)) console.log(`release source: ${path}`);
  const { written, unresolved } = restoreAssets(dest, graph);
  console.log(`assets restored: ${written}`);
  for (const entry of unresolved) console.error(`unresolved: ${entry}`);
  process.exit(unresolved.length > 0 ? 1 : 0);
}

if (import.meta.main) main();
