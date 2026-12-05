import {
  CATEGORY_RANK,
  MAX_PATCH_LINE_CHARS,
  NEW_PATCH_BUDGET_TOKENS,
  PACK_MAX_CHARS,
  PATCH_LEGEND,
} from '@/entrypoints/pull-request/generate/constants';
import {
  buildInventory,
  parseDiff,
} from '@/entrypoints/pull-request/generate/diff';
import {
  FileCategory,
  FileStatus,
} from '@/entrypoints/pull-request/generate/enums';
import type {
  DiffFile,
  FittedFiles,
  InventoryFile,
  ModelPack,
  PullRequestGit,
} from '@/entrypoints/pull-request/generate/types';
import {
  charLength,
  estimateTokens,
  rightAlign,
  sliceChars,
} from '@/entrypoints/pull-request/generate/utils';

const TEST_TITLE_LINE =
  /^\s*((describe|it|test|suite|context)(\.[a-zA-Z]+)*\s*\(|func Test|def test_|class Test)/;
const DECLARATION_LINE =
  /^\s*(export\s+)?(default\s+)?(async\s+)?(function|class|interface|type|enum|const|let|def|func|struct|impl|module|resource|variable)\b/;
const STATUS_NAMES: Record<FileStatus, string> = {
  A: 'added',
  D: 'deleted',
  M: 'modified',
  R: 'renamed',
};

/** Deleted files above this many estimated tokens only get outlines. */
const MAX_DELETED_PATCH_TOKENS = 1500;
const OMITTED_NOTE =
  '(patch omitted for size; its blocks are listed under Changed files)';
const HEADER_ONLY_NOTE =
  '(no line changes: rename, mode change, binary, or empty file; claim it as a whole file)';

export function trimLine(text: string): string {
  return charLength(text) <= MAX_PATCH_LINE_CHARS
    ? text
    : `${sliceChars(text, MAX_PATCH_LINE_CHARS)} …`;
}

/**
 * A three-line-context patch with numbered lines and `[block]` labels taken
 * from the one-line-context inventory the validator counts.
 */
export function renderPatch(patch: DiffFile, file: InventoryFile): string {
  const byOld = new Map<number, string>();
  const byNew = new Map<number, string>();
  for (const block of file.blocks) {
    if (block.oldRange) byOld.set(block.oldRange[0], block.id);
    if (block.newRange) byNew.set(block.newRange[0], block.id);
  }
  const out: string[] = [];
  for (const hunk of patch.hunks) {
    out.push(
      `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@ ${hunk.context}`.trimEnd()
    );
    let inRun = false;
    for (const line of hunk.lines) {
      if (line.sign === ' ') {
        inRun = false;
        out.push(` ${rightAlign(line.newNo ?? '', 5)}| ${trimLine(line.text)}`);
        continue;
      }
      if (!inRun) {
        const label =
          line.sign === '-'
            ? byOld.get(line.oldNo ?? 0)
            : byNew.get(line.newNo ?? 0);
        out.push(`[${label ?? '?'}]`);
        inRun = true;
      }
      out.push(
        line.sign === '-'
          ? `-${rightAlign(line.oldNo ?? '', 5)}| ${trimLine(line.text)}`
          : `+${rightAlign(line.newNo ?? '', 5)}| ${trimLine(line.text)}`
      );
    }
  }
  return out.join('\n');
}

function outlineFile(file: InventoryFile): string {
  return file.blocks
    .map((block) => {
      const range: string[] = [];
      if (block.oldRange) {
        range.push(`old ${block.oldRange[0]}-${block.oldRange[1]}`);
      }
      if (block.newRange) {
        range.push(`new ${block.newRange[0]}-${block.newRange[1]}`);
      }
      let head = `[${block.id}] ${range.join(', ')} (+${block.adds.length} -${block.dels.length})`;
      if (block.context) {
        head += ` in \`${sliceChars(block.context.trim(), 100)}\``;
      }
      const source = block.adds.length > 0 ? block.adds : block.dels;
      const picks =
        file.cat === FileCategory.Test
          ? source
              .filter((line) => TEST_TITLE_LINE.test(line))
              .map((line) => line.trim())
              .slice(0, 12)
          : source
              .filter((line) => DECLARATION_LINE.test(line))
              .map((line) => line.trim())
              .slice(0, 4);
      if (picks.length > 0) {
        head += `\n      ${picks.map(trimLine).join('\n      ')}`;
      }
      return head;
    })
    .join('\n');
}

function compactOutline(file: InventoryFile): string {
  const { blocks } = file;
  const picks = blocks
    .flatMap((block) => (block.adds.length > 0 ? block.adds : block.dels))
    .filter((line) => DECLARATION_LINE.test(line))
    .slice(0, 2)
    .map((line) => trimLine(line.trim()));
  const first = blocks[0]?.id ?? file.id;
  const last = blocks[blocks.length - 1]?.id ?? file.id;
  const label =
    blocks.length > 1
      ? `[${first}]..[${last}] ${blocks.length} blocks`
      : `[${first}]`;
  return picks.length > 0 ? `${label}: ${picks.join(' | ')}` : label;
}

function omittedBody(file: InventoryFile, level: number): string {
  if (level === 0) {
    return `(patch omitted for size; block outline follows)\n${outlineFile(file)}`;
  }
  if (level === 1) {
    return `(patch omitted for size; compact outline) ${compactOutline(file)}`;
  }
  return OMITTED_NOTE;
}

function displayName(file: { path: string; oldPath?: string }): string {
  return file.oldPath !== undefined
    ? `${file.oldPath} -> ${file.path}`
    : file.path;
}

function fileHeader(file: InventoryFile): string {
  return `## ${file.id} ${displayName(file)} (${STATUS_NAMES[file.status]}, +${file.adds} -${file.dels}, ${file.cat}${file.binary ? ', binary' : ''})`;
}

/**
 * Joins per-file sections, shrinking outlines of omitted files and then
 * dropping full patches, latest-budgeted first, until the text fits.
 */
export function fitFiles({
  files,
  full,
  renderFull,
  headerOnlyNote,
  maxChars,
  dropOrder = [],
}: {
  files: readonly InventoryFile[];
  full: ReadonlySet<string>;
  renderFull: (file: InventoryFile) => string;
  headerOnlyNote: string;
  maxChars?: number;
  dropOrder?: readonly string[];
}): FittedFiles {
  const shown = new Set(full);
  const render = (level: number) =>
    files
      .map((file) => {
        const body = file.headerOnly
          ? headerOnlyNote
          : shown.has(file.id)
            ? renderFull(file)
            : omittedBody(file, level);
        return `${fileHeader(file)}\n${body}\n`;
      })
      .join('\n');
  let level = 0;
  let droppedPatches = 0;
  if (maxChars === undefined) {
    return { text: render(level), full: shown, level, droppedPatches };
  }
  let length = charLength(render(level));
  while (length > maxChars && level < 2) {
    level += 1;
    length = charLength(render(level));
  }
  // At level 2 an omitted patch reads as one fixed note, so each drop
  // changes the length by a known amount.
  const byId = new Map(files.map((file) => [file.id, file]));
  const droppable = dropOrder.filter(
    (id) => shown.has(id) && byId.get(id)?.headerOnly === false
  );
  while (length > maxChars) {
    const drop = droppable.pop();
    const file = drop === undefined ? undefined : byId.get(drop);
    if (!file) break;
    length += charLength(OMITTED_NOTE) - charLength(renderFull(file));
    shown.delete(file.id);
    droppedPatches += 1;
  }
  return { text: render(level), full: shown, level, droppedPatches };
}

/**
 * A file's key among a diff's patches: a type change lists its path twice,
 * deleted and then added.
 */
export function patchKey(file: { status: FileStatus; path: string }): string {
  return `${file.status}:${file.path}`;
}

/**
 * One row per changed file. With `carried`, the block and file IDs the
 * previous walkthrough still owns, each row counts what is left to place.
 */
export function inventoryTable(
  inventory: readonly InventoryFile[],
  carried?: ReadonlySet<string>
): string {
  return inventory
    .map((file) => {
      const count = file.blocks.length;
      const blocks =
        count > 1
          ? `blocks ${file.id}.1-${count}`
          : count === 1
            ? `block ${file.id}.1`
            : 'header-only (claim whole file)';
      let extra = '';
      if (carried) {
        let unassigned = file.blocks.filter(
          (block) => !carried.has(block.id)
        ).length;
        if (file.headerOnly && !carried.has(file.id)) unassigned = 1;
        extra =
          unassigned > 0 ? `  unassigned: ${unassigned}` : '  (all carried)';
      }
      return `${rightAlign(file.id, 4)} ${file.status} ${displayName(file)}  +${file.adds} -${file.dels}  [${file.cat}]  ${blocks}${extra}`;
    })
    .join('\n');
}

/** Three-line-context patches of a revision range, by {@link patchKey}. */
export async function readPatches(
  git: PullRequestGit,
  from: string,
  to: string,
  paths?: readonly string[]
): Promise<Map<string, DiffFile>> {
  const files = parseDiff(
    await git.diff(from, to, { contextLines: 3, ...(paths ? { paths } : {}) })
  );
  return new Map(files.map((file) => [patchKey(file), file]));
}

/**
 * Full numbered patches in priority order until the token budget is spent,
 * outlines for the rest, all fitted under `maxChars`.
 */
export async function renderPatches({
  git,
  from,
  to,
  inventory,
  budgetTokens,
  maxChars,
}: {
  git: PullRequestGit;
  from: string;
  to: string;
  inventory: readonly InventoryFile[];
  budgetTokens: number;
  maxChars?: number;
}): Promise<FittedFiles> {
  const patches = await readPatches(git, from, to);
  const rendered = new Map<string, string>();
  const costs = new Map<string, number>();
  for (const file of inventory) {
    const patch = patches.get(patchKey(file));
    // Generated files never get a full patch.
    const text =
      patch && file.blocks.length > 0 && file.cat !== FileCategory.Generated
        ? renderPatch(patch, file)
        : '';
    rendered.set(file.id, text);
    costs.set(file.id, estimateTokens(text));
  }
  const cost = (file: InventoryFile) => costs.get(file.id) ?? 0;
  const order = [...inventory].sort(
    (a, b) => CATEGORY_RANK[a.cat] - CATEGORY_RANK[b.cat] || cost(a) - cost(b)
  );
  const full = new Set<string>();
  const budgeted: string[] = [];
  let spent = 0;
  for (const file of order) {
    const fileCost = cost(file);
    if (file.cat === FileCategory.Generated) continue;
    if (
      file.status === FileStatus.Deleted &&
      fileCost > MAX_DELETED_PATCH_TOKENS
    )
      continue;
    if (spent + fileCost <= budgetTokens) {
      full.add(file.id);
      spent += fileCost;
      budgeted.push(file.id);
    }
  }
  return fitFiles({
    files: inventory,
    full,
    renderFull: (file) => rendered.get(file.id) ?? '',
    headerOnlyNote: HEADER_ONLY_NOTE,
    ...(maxChars !== undefined ? { maxChars } : {}),
    dropOrder: budgeted,
  });
}

const PACKAGE_SCRIPT_LINE = /^\s*"([^"\s]+)"\s*:\s*"([^"]+)"\s*,?\s*$/;
const VERSION_SPEC =
  /^(\^|~|>|<|=|\*|\d|workspace:|file:|npm:|link:|git\+|https?:|latest$)/;
const CLI_FILE =
  /(^|\/)(cli|commands?|bin)(\/|\.[cm]?[jt]sx?$|\.py$)|(^|\/)[\w-]*-cli\.[jt]sx?$/;
const ROUTE_FILE =
  /(^|\/)app\/.*\/(route|page)\.[jt]sx?$|(^|\/)pages\/[^/].*\.[jt]sx?$/;
const SUBCOMMAND_CALL = /\.command\(\s*['"`]([\w:.-]+)/;
const HTTP_ROUTE_CALL =
  /\b(?:app|router|server|route)s?\.(get|post|put|patch|delete)\(\s*['"`](\/[^'"`]*)/;
const MAX_ENTRY_POINT_HINTS = 15;

/**
 * New package scripts, CLI files and subcommands, routes, and pages found by
 * pattern: candidates the model must decide as product changes.
 */
export function findEntryPointHints(
  inventory: readonly InventoryFile[]
): string[] {
  const hints: string[] = [];
  for (const file of inventory) {
    if (file.cat === FileCategory.Test || file.cat === FileCategory.Stories)
      continue;
    if (file.cat === FileCategory.Generated) continue;
    const adds = file.blocks.flatMap((block) => block.adds);
    if (file.path.endsWith('package.json')) {
      for (const line of adds) {
        const match = PACKAGE_SCRIPT_LINE.exec(line);
        const command = match?.[2];
        if (
          match &&
          command !== undefined &&
          !VERSION_SPEC.test(command) &&
          (command.includes('/') || command.includes(' '))
        ) {
          hints.push(
            `${file.id} ${file.path} adds script \`${match[1]}\`: ${sliceChars(command, 120)}`
          );
        }
      }
      continue;
    }
    if (file.cat !== FileCategory.Source) continue;
    if (file.status === FileStatus.Added && CLI_FILE.test(file.path)) {
      hints.push(`${file.id} adds CLI file ${file.path}`);
    }
    if (file.status === FileStatus.Added && ROUTE_FILE.test(file.path)) {
      hints.push(`${file.id} adds route or page ${file.path}`);
    }
    for (const line of adds) {
      const command = SUBCOMMAND_CALL.exec(line);
      if (command) {
        hints.push(
          `${file.id} ${file.path} registers command \`${command[1]}\``
        );
      }
      const route = HTTP_ROUTE_CALL.exec(line);
      if (route) {
        hints.push(
          `${file.id} ${file.path} adds ${route[1]?.toUpperCase()} ${route[2]}`
        );
      }
    }
  }
  return [...new Set(hints)].slice(0, MAX_ENTRY_POINT_HINTS);
}

export function renderEntryPointHints(hints: readonly string[]): string {
  if (hints.length === 0) return '';
  return [
    '# Entry point signals',
    'A script found these new entry points. Decide each one under the Product changes rules: a new command, script, endpoint, or page that people run or call is a product change for them, even when only operators or internal staff use it. Signals that belong to one new command or API family are one product change, not one each.',
    ...hints.map((hint) => `- ${hint}`),
    '',
  ].join('\n');
}

/** The pack for a pull request without a previous walkthrough. */
export async function buildNewPack({
  git,
  prUrl,
  baseSha,
  headSha,
}: {
  git: PullRequestGit;
  prUrl: string;
  baseSha: string;
  headSha: string;
}): Promise<ModelPack> {
  const inventory = buildInventory(
    parseDiff(await git.diff(baseSha, headSha, { contextLines: 1 }))
  );
  const changedLines = inventory.reduce(
    (sum, file) => sum + file.adds + file.dels,
    0
  );
  const hints = findEntryPointHints(inventory);
  const head = [
    '# Pull request',
    `prUrl: ${prUrl}`,
    `baseSha: ${baseSha}`,
    `headSha: ${headSha}`,
    `Changed files: ${inventory.length}, changed lines: ${changedLines} (additions plus deletions)`,
    '',
    '# Changed files',
    inventoryTable(inventory),
    '',
    renderEntryPointHints(hints),
    '# Patches',
    PATCH_LEGEND,
    '',
  ].join('\n');
  const maxChars = PACK_MAX_CHARS - charLength(head) - 1;
  // Every file section holds at least its header line and three newlines.
  // When those alone overflow, only the outline-free pack can result, so
  // the patches are not read.
  const minimumChars = inventory.reduce(
    (sum, file) => sum + charLength(fileHeader(file)) + 3,
    -1
  );
  const fit =
    minimumChars > maxChars
      ? fitFiles({
          files: inventory,
          full: new Set(),
          renderFull: () => '',
          headerOnlyNote: HEADER_ONLY_NOTE,
          maxChars,
        })
      : await renderPatches({
          git,
          from: baseSha,
          to: headSha,
          inventory,
          budgetTokens: NEW_PATCH_BUDGET_TOKENS,
          maxChars,
        });
  return { text: `${head}\n${fit.text}`, inventory, fit, hints };
}
