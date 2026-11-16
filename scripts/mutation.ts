/**
 * Mutation testing, the gate in AGENTS.md's "Testing rules".
 *
 *   bun scripts/mutation.ts changed [--base <ref>] [--only rust,zgx,droid]
 *   bun scripts/mutation.ts full [--shard <k>/<n>] [--only rust,zgx,droid]
 *
 * Anything after `--` goes to the tools as is (cargo-mutants' --file, -j,
 * --list; Stryker's options), so narrow a run with `--only` first.
 *
 * --in-place lets cargo-mutants mutate the checkout itself and reuse its
 * target/ instead of building a copy from cold: for CI, or a checkout no one
 * else is building in. Stryker always runs in place (droid/stryker.config.mjs).
 *
 * Three code bases, each with its own tool:
 *
 *   rust   the root Cargo workspace (crates/, apps/zeron): cargo-mutants
 *   zgx    apps/zgx, a Cargo workspace of its own: cargo-mutants -d apps/zgx
 *   droid  droid/ (TypeScript, `bun test`): Stryker, droid/stryker.config.mjs
 *
 * `changed` mutates only the lines that differ from the merge base with
 * --base (default origin/daemon/droid): committed, uncommitted and untracked
 * files alike, so it can run before a commit. `full` mutates everything;
 * --shard splits it into n parts (CI runs one per job). cargo-mutants tests
 * only the package that holds each mutant.
 *
 * Reports: target/mutation/<target>/ (cargo-mutants' mutants.out, Stryker's
 * index.html and mutation.json). Exits 1 when a mutant survives (missed or,
 * for cargo-mutants, timed out) or a tool fails, 0 otherwise.
 *
 * Needs cargo-mutants (`cargo install --locked cargo-mutants`) and droid's
 * dev dependencies (`bun install` in droid/). On Windows run it from
 * PowerShell with the MSVC environment loaded: Git Bash's /usr/bin/link
 * shadows link.exe.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = join(import.meta.dir, '..');
const OUT = join(ROOT, 'target', 'mutation');
const TARGETS = ['rust', 'zgx', 'droid'] as const;
type Target = (typeof TARGETS)[number];

/** Rust sources of the root workspace: everything outside the other two code bases and references/. */
const RUST_SPECS = ['*.rs', ':(exclude)apps/zgx', ':(exclude)droid', ':(exclude)references'];
const ZGX_SPECS = ['apps/zgx/*.rs'];
/** Droid's own sources; tests, scripts, builds and dependencies are not mutated. */
const DROID_SPECS = [
  'droid/src/*.ts',
  'droid/src/*.tsx',
  'droid/packages/*.ts',
  'droid/packages/*.tsx',
  ':(exclude)*.test.ts',
  ':(exclude)*.test.tsx',
  ':(exclude)*.d.ts',
  ':(exclude)*/node_modules/*',
  ':(exclude)*/dist/*',
];

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: 'string', default: 'origin/daemon/droid' },
    shard: { type: 'string' },
    only: { type: 'string' },
    'in-place': { type: 'boolean', default: false },
  },
});
const mode = positionals[0];
const extra = positionals.slice(1);
if (mode !== 'changed' && mode !== 'full') {
  console.error('usage: bun scripts/mutation.ts changed|full [--base <ref>] [--shard k/n] [--only rust,zgx,droid] [--in-place] [-- tool args]');
  process.exit(2);
}
const only = (values.only?.split(',') ?? [...TARGETS]) as Target[];
for (const t of only) {
  if (!TARGETS.includes(t)) {
    console.error(`mutation: unknown target ${t} (rust, zgx, droid)`);
    process.exit(2);
  }
}
const shard = values.shard ? parseShard(values.shard) : undefined;
if (mode === 'changed' && shard) {
  console.error('mutation: --shard is for full runs');
  process.exit(2);
}

function parseShard(text: string): { k: number; n: number } {
  const m = /^(\d+)\/(\d+)$/.exec(text);
  const k = Number(m?.[1]);
  const n = Number(m?.[2]);
  if (!m || n < 1 || k < 1 || k > n) {
    console.error(`mutation: --shard wants k/n with 1 <= k <= n, got ${text}`);
    process.exit(2);
  }
  return { k, n };
}

function git(args: string[], okCodes = [0]): string {
  const r = Bun.spawnSync(['git', '-c', 'core.quotePath=false', ...args], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
  if (!okCodes.includes(r.exitCode)) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr.toString()}`);
  }
  return r.stdout.toString();
}

function run(cmd: string[], cwd: string, env: Record<string, string> = {}): number {
  console.log(`mutation: ${cmd.join(' ')}  (in ${cwd})`);
  const r = Bun.spawnSync(cmd, { cwd, stdout: 'inherit', stderr: 'inherit', env: { ...process.env, ...env } });
  return r.exitCode ?? 1;
}

/** Untracked files under the pathspecs, which `git diff` leaves out. */
function untracked(specs: string[]): string[] {
  return git(['ls-files', '--others', '--exclude-standard', '--', ...specs]).split('\n').filter(Boolean);
}

/**
 * The unified diff from the merge base to the working tree, untracked files
 * included as whole-file additions.
 */
function diffSince(base: string, specs: string[]): string {
  let diff = git(['diff', '--no-color', '--no-ext-diff', base, '--', ...specs]);
  for (const file of untracked(specs)) {
    diff += git(['diff', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', file], [0, 1]);
  }
  return diff;
}

/** cargo-mutants' exit codes: 0 all caught, 2 some missed, 3 some timed out, 4 the baseline failed. */
function cargoMutants(target: 'rust' | 'zgx', base: string | undefined): number {
  const out = join(OUT, target);
  mkdirSync(out, { recursive: true });
  const args = ['cargo', 'mutants', '--output', out];
  if (target === 'rust') args.push('--workspace');
  else args.push('--dir', join(ROOT, 'apps', 'zgx'));
  if (base) {
    let diff = diffSince(base, target === 'rust' ? RUST_SPECS : ZGX_SPECS);
    // cargo-mutants reads the diff's paths from its own workspace root.
    if (target === 'zgx') diff = diff.replaceAll(' a/apps/zgx/', ' a/').replaceAll(' b/apps/zgx/', ' b/');
    if (!diff.trim()) {
      console.log(`mutation: ${target}: no Rust changes since ${values.base}, nothing to mutate`);
      return 0;
    }
    const diffFile = join(OUT, `${target}.diff`);
    writeFileSync(diffFile, diff);
    args.push('--in-diff', diffFile);
  }
  if (shard) args.push('--shard', `${shard.k - 1}/${shard.n}`);
  if (values['in-place']) args.push('--in-place');
  return run([...args, ...extra], ROOT);
}

/** Changed line ranges per droid file, as Stryker's `file:start-end` mutate entries (relative to droid/). */
function droidChangedRanges(base: string): string[] {
  const entries: string[] = [];
  let file: string | undefined;
  for (const line of git(['diff', '--no-color', '--no-ext-diff', '-U0', base, '--', ...DROID_SPECS]).split('\n')) {
    const header = /^\+\+\+ b\/(.*)$/.exec(line);
    if (header) {
      file = header[1].replace(/^droid\//, '');
      continue;
    }
    if (line.startsWith('+++ /dev/null')) file = undefined;
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && file) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count > 0) entries.push(`${file}:${start}-${start + count - 1}`);
    }
  }
  for (const f of untracked(DROID_SPECS)) entries.push(f.replace(/^droid\//, ''));
  return entries;
}

function droidAllFiles(): string[] {
  const files = git(['ls-files', '--', ...DROID_SPECS])
    .split('\n')
    .filter(Boolean)
    .map((f) => f.replace(/^droid\//, ''))
    .sort();
  return shard ? files.filter((_, i) => i % shard.n === shard.k - 1) : files;
}

/** Stryker exits non-zero when the score is under thresholds.break (100: any survivor). */
function stryker(base: string | undefined): number {
  const mutate = base ? droidChangedRanges(base) : droidAllFiles();
  if (mutate.length === 0) {
    console.log(`mutation: droid: no source changes${base ? ` since ${values.base}` : ''}, nothing to mutate`);
    return 0;
  }
  const out = join(OUT, 'droid');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // The list goes through the environment: a full run's is longer than a Windows command line allows.
  const listFile = join(out, 'mutate.json');
  writeFileSync(listFile, JSON.stringify(mutate, null, 1));
  console.log(`mutation: droid: ${mutate.length} mutate entr${mutate.length === 1 ? 'y' : 'ies'} (${listFile})`);
  return run(['bun', 'x', 'stryker', 'run', 'stryker.config.mjs', ...extra], join(ROOT, 'droid'), {
    MUTATION_MUTATE_FILE: listFile,
    MUTATION_REPORT_DIR: out,
  });
}

const base = mode === 'changed' ? git(['merge-base', values.base!, 'HEAD']).trim() : undefined;
if (base) console.log(`mutation: changed since ${values.base} (merge base ${base.slice(0, 10)})`);

const failed: string[] = [];
for (const target of only) {
  const code = target === 'droid' ? stryker(base) : cargoMutants(target, base);
  if (code !== 0) failed.push(`${target} (exit ${code})`);
}
if (failed.length) {
  console.error(`mutation: survivors or failures in ${failed.join(', ')}; reports in ${OUT}`);
  process.exit(1);
}
console.log(`mutation: every mutant caught; reports in ${OUT}`);
