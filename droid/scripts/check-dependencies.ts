/**
 * Checks installed npm packages against the copies bundled into a Droid
 * release, file by file.
 *
 *   bun scripts/check-dependencies.ts <droid-re/extracted/<version>> [--write-patches=a,b@1.2.3]
 *
 * The release's sourcemaps carry every bundled node_modules file. For each
 * bundled package this compares the installed copy that stands in its place
 * (see linkedCopy) or, for hoisted copies with no single counterpart, the
 * closest installed version, and reports packages that do not match exactly.
 * `wrong link` means the right version is installed but this parent links
 * another one: pin it under the parent with a nested override. Otherwise it
 * is either a wrong pin (fix package.json or its overrides) or a package
 * Factory patched. Once the pin is right, name the patched
 * packages in --write-patches and the difference is written to patches/ in
 * the format `patchedDependencies` expects; add each to package.json.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const droidRoot = join(import.meta.dir, '..');
const store = join(droidRoot, 'node_modules', '.bun');

type Files = Map<string, Buffer>;

/**
 * Bundled copies this build knowingly does not match, by path prefix in the
 * release's node_modules, with why. Anything else that differs fails the check.
 */
const KNOWN_DIFFERENCES: [prefix: string, reason: string][] = [
  [
    'node_modules/@smithy/',
    "AWS SDK internals, used only by the Bedrock provider. Bun's isolated install resolves the SDK's mix of @smithy v2-v4 copies differently from Factory's hoisted tree; matching it would take a per-parent pin for each copy.",
  ],
  ['node_modules/@aws-crypto/', 'AWS SDK internals, used only by the Bedrock provider (see @smithy).'],
  [
    'node_modules/@aws-sdk/credential-provider-login/node_modules/@aws-sdk/',
    'AWS SDK internals, used only by the Bedrock provider (see @smithy).',
  ],
  ['node_modules/tslib', 'Only the AWS SDK uses tslib (see @smithy).'],
  [
    'node_modules/string-width',
    'Factory patched only the string-width copy ink imports; Bun applies patchedDependencies to every copy of a version, so this unpatched copy is patched here too. The patch changes speed, not results.',
  ],
  ['node_modules/cli-truncate/node_modules/string-width', 'Patched here as well (see node_modules/string-width).'],
  [
    'node_modules/cli-truncate/node_modules/ansi-regex',
    "Factory's hoisted tree gave cli-truncate's string-width its own strip-ansi 7.2.0 and ansi-regex 6.4.0. Bun's isolated store has one string-width@8.1.1, which uses the root strip-ansi 7.1.2 and ansi-regex 6.1.0 everywhere.",
  ],
  ['node_modules/cli-truncate/node_modules/strip-ansi', 'See node_modules/cli-truncate/node_modules/ansi-regex.'],
  [
    'node_modules/supports-color',
    "Only debug loads it, inside a try/catch, to color its output. Factory's hoisted tree made it reachable; the isolated install does not, since debug does not declare it.",
  ],
  ['node_modules/has-flag', "supports-color's dependency (see supports-color)."],
];

function knownDifference(label: string): string | undefined {
  return KNOWN_DIFFERENCES.find(([prefix]) => label === prefix || (prefix.endsWith('/') && label.startsWith(prefix)))?.[1];
}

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

const versionOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version as string;

/**
 * The installed copy that stands where the release had `label`, when there
 * is exactly one: a nested copy (`node_modules/a/node_modules/b`) is the b
 * that the installed a links, and a workspace's or the root's copy is its
 * declared dependency. A hoisted copy the release shared between many
 * parents has no single counterpart in the isolated store; for those this
 * returns undefined and the closest installed copy stands in.
 */
function linkedCopy(name: string, label: string, matched: Map<string, string>): string | undefined {
  const cut = label.lastIndexOf('/node_modules/');
  const parentLabel = cut < 0 ? '' : label.slice(0, cut);
  let candidate: string | undefined;
  if (parentLabel === '') {
    candidate = join(droidRoot, 'node_modules', ...name.split('/'));
  } else if (parentLabel.startsWith('packages/')) {
    candidate = join(droidRoot, parentLabel, 'node_modules', ...name.split('/'));
  } else {
    const parentDir = matched.get(parentLabel);
    const parentName = parentLabel.slice(parentLabel.lastIndexOf('node_modules/') + 'node_modules/'.length);
    // In the isolated store a package's dependencies are its siblings.
    if (parentDir) candidate = join(parentDir, ...parentName.split('/').map(() => '..'), ...name.split('/'));
  }
  return candidate && existsSync(join(candidate, 'package.json')) ? realpathSync(candidate) : undefined;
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
    console.error('usage: bun scripts/check-dependencies.ts <extracted/<version>> [--write-patches=a,b@1.2.3]');
    process.exit(2);
  }
  const src = join(extracted, 'src');
  // `name` patches the closest installed copy; `name@version` patches that version.
  const toPatch = new Map<string, string | undefined>(
    (flag?.startsWith('--write-patches=') ? flag.slice('--write-patches='.length).split(',') : []).map((entry) => {
      const at = entry.lastIndexOf('@');
      return at > 0 ? [entry.slice(0, at), entry.slice(at + 1)] : [entry, undefined];
    }),
  );

  const roots = [join(src, 'node_modules'), ...readdirSync(join(src, 'packages')).map((p) => join(src, 'packages', p, 'node_modules'))];
  let mismatches = 0;
  let known = 0;
  const seen = new Set<string>();
  // Installed copy each bundled package was matched to, by release path.
  const matched = new Map<string, string>();
  for (const root of roots.filter(existsSync)) {
    for (const { name, dir } of bundledPackages(root)) {
      if (!statSync(dir).isDirectory()) continue;
      const files: Files = new Map(listFiles(dir).map((f) => [f, readFileSync(join(dir, f))]));
      if (files.size === 0) continue;
      const label = relative(src, dir).split(sep).join('/');
      const copies = installedCopies(name);
      const patchVersion = toPatch.get(name);
      let best: { version: string; dir: string; differing: string[] } | undefined;
      for (const [version, installedDir] of copies) {
        if (patchVersion && version !== patchVersion) continue;
        const differing = compare(files, installedDir);
        if (!best || differing.length < best.differing.length) best = { version, dir: installedDir, differing };
      }
      const linked = patchVersion ? undefined : linkedCopy(name, label, matched);
      if (linked) {
        const differing = compare(files, linked);
        if (differing.length > 0 && best?.differing.length === 0 && !knownDifference(label)) {
          console.log(`wrong link     ${label}: links ${versionOf(linked)}, the release's copy is ${best.version}`);
          mismatches++;
          continue;
        }
        best = { version: versionOf(linked), dir: linked, differing };
      }
      if (best) matched.set(label, best.dir);
      if (best?.differing.length === 0) continue;
      if (best && toPatch.has(name) && !seen.has(name)) {
        seen.add(name);
        console.log(`patched        ${name}@${best.version} (${best.differing.length} files) -> ${writePatch(name, best.version, best.dir, dir, best.differing)}`);
        continue;
      }
      const reason = knownDifference(label);
      if (reason) {
        known++;
        continue;
      }
      console.log(best ? `differs        ${label} vs ${best.version}: ${best.differing.length}/${files.size} files, e.g. ${best.differing[0]}` : `not installed  ${label}`);
      mismatches++;
    }
  }
  console.log(`${known} known differences (KNOWN_DIFFERENCES in this script)`);
  console.log(mismatches === 0 ? 'all other bundled packages match' : `${mismatches} packages differ`);
  process.exit(mismatches === 0 ? 0 : 1);
}

main();
