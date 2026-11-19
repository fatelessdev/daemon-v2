// Which kept notes may be stale: for every Markdown file under docs/zgx that
// starts with front matter naming `checked` (the commit it was last checked
// against) and `sources` (the files or folders it describes), list the
// sources that changed or disappeared since that commit.
//
//   bun docs/zgx/reference/fresh.ts                 # against HEAD
//   bun docs/zgx/reference/fresh.ts --rev <branch>  # against another branch
//
// Prints FRESH, STALE (with the changed files) or BAD (no front matter is not
// an error; a broken one is) per file, and exits 1 if anything is STALE or BAD.
// Rules for these notes: docs/zgx/reference/README.md.

import { $ } from "bun";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = (await $`git rev-parse --show-toplevel`.text()).trim();
const revIndex = process.argv.indexOf("--rev");
const rev = revIndex > 0 ? process.argv[revIndex + 1] : "HEAD";

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return name.endsWith(".md") ? [path] : [];
  });
}

function frontMatter(text: string): { checked?: string; sources: string[] } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return undefined;
  const meta: { checked?: string; sources: string[] } = { sources: [] };
  let inSources = false;
  for (const line of match[1].split(/\r?\n/)) {
    const item = /^\s+-\s+(.+?)\s*$/.exec(line);
    if (inSources && item) {
      meta.sources.push(item[1].replace(/^["'`]|["'`]$/g, ""));
      continue;
    }
    inSources = /^sources:\s*$/.test(line);
    const checked = /^checked:\s*(\S+)/.exec(line);
    if (checked) meta.checked = checked[1];
  }
  return meta;
}

let failed = false;
for (const file of markdownFiles(join(root, "docs", "zgx"))) {
  const meta = frontMatter(readFileSync(file, "utf8"));
  if (!meta) continue;
  const name = relative(root, file).replaceAll("\\", "/");
  if (!meta.checked || meta.sources.length === 0) {
    console.log(`BAD    ${name}: front matter needs \`checked\` and \`sources\``);
    failed = true;
    continue;
  }
  const known = await $`git cat-file -e ${meta.checked}^{commit}`.nothrow().quiet();
  if (known.exitCode !== 0) {
    console.log(`BAD    ${name}: checked commit ${meta.checked} is not in this repository`);
    failed = true;
    continue;
  }
  const changed = (
    await $`git diff --name-status ${meta.checked} ${rev} -- ${meta.sources}`.nothrow().text()
  ).trim();
  const missing: string[] = [];
  for (const source of meta.sources) {
    const there = await $`git cat-file -e ${rev}:${source.replace(/\/$/, "")}`.nothrow().quiet();
    if (there.exitCode !== 0) missing.push(source);
  }
  if (!changed && missing.length === 0) {
    console.log(`FRESH  ${name}`);
    continue;
  }
  failed = true;
  console.log(`STALE  ${name} (checked ${meta.checked.slice(0, 10)}, against ${rev})`);
  for (const source of missing) console.log(`         gone: ${source}`);
  for (const line of changed.split("\n").filter(Boolean).slice(0, 40)) console.log(`         ${line}`);
}
process.exit(failed ? 1 : 0);
