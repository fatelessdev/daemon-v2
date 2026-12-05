import { parsePullRequestDiff } from '@factory/utils/pull-requests';

import {
  FileCategory,
  FileStatus,
} from '@/entrypoints/pull-request/generate/enums';
import type {
  ChangeBlock,
  DiffFile,
  DiffHunk,
  DiffLine,
  InventoryFile,
} from '@/entrypoints/pull-request/generate/types';

import type {
  PullRequestParsedDiffFile,
  PullRequestParsedDiffHunk,
} from '@factory/utils/pull-requests';

const STATUS: Record<PullRequestParsedDiffFile['changeKind'], FileStatus> = {
  added: FileStatus.Added,
  deleted: FileStatus.Deleted,
  modified: FileStatus.Modified,
  renamed: FileStatus.Renamed,
};
const HUNK_CONTEXT = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@ ?(.*)$/;

function toDiffHunk(hunk: PullRequestParsedDiffHunk): DiffHunk {
  const [header = '', ...body] = hunk.raw.split('\n');
  // `raw` ends with a newline.
  body.pop();
  let oldNo = hunk.oldStart + (hunk.oldCount === 0 ? 1 : 0);
  let newNo = hunk.newStart + (hunk.newCount === 0 ? 1 : 0);
  const lines: DiffLine[] = [];
  for (const line of body) {
    if (line.startsWith('\\')) continue;
    const text = line.slice(1);
    if (line.startsWith('+')) {
      lines.push({ sign: '+', newNo, text });
      newNo += 1;
    } else if (line.startsWith('-')) {
      lines.push({ sign: '-', oldNo, text });
      oldNo += 1;
    } else {
      lines.push({ sign: ' ', oldNo, newNo, text });
      oldNo += 1;
      newNo += 1;
    }
  }
  return {
    oldStart: hunk.oldStart,
    oldCount: hunk.oldCount,
    newStart: hunk.newStart,
    newCount: hunk.newCount,
    context: HUNK_CONTEXT.exec(header)?.[1] ?? '',
    lines,
  };
}

/**
 * Parses `git diff` output with the validator's parser, adding each line's
 * text and numbers on both sides.
 */
export function parseDiff(diff: string): DiffFile[] {
  return parsePullRequestDiff(diff).map((file) => {
    const status = STATUS[file.changeKind];
    return {
      path: file.path,
      ...(file.previousPath !== undefined
        ? { oldPath: file.previousPath }
        : status === FileStatus.Added
          ? {}
          : { oldPath: file.path }),
      status,
      binary: file.header
        .split('\n')
        .some((line) => line.startsWith('Binary files')),
      hunks: file.hunks.map(toDiffHunk),
    };
  });
}

interface BlockRun {
  old: number[];
  new: number[];
  dels: string[];
  adds: string[];
  context: string;
}

/** Maximal runs of changed lines within each hunk. */
function blocksOf(file: DiffFile): BlockRun[] {
  const runs: BlockRun[] = [];
  for (const hunk of file.hunks) {
    let run: BlockRun | undefined;
    for (const line of hunk.lines) {
      if (line.sign === ' ') {
        if (run) runs.push(run);
        run = undefined;
        continue;
      }
      run ??= { old: [], new: [], dels: [], adds: [], context: hunk.context };
      if (line.sign === '-' && line.oldNo !== undefined) {
        run.old.push(line.oldNo);
        run.dels.push(line.text);
      } else if (line.sign === '+' && line.newNo !== undefined) {
        run.new.push(line.newNo);
        run.adds.push(line.text);
      }
    }
    if (run) runs.push(run);
  }
  return runs;
}

/** A run's first and last line; runs are contiguous on each side. */
function span(lines: readonly number[]): [number, number] | undefined {
  const first = lines[0];
  const last = lines[lines.length - 1];
  return first !== undefined && last !== undefined ? [first, last] : undefined;
}

const TEST_PATH =
  /(\.test\.|\.spec\.|_test\.|(^|\/)test_|(^|\/)__tests__\/|(^|\/)e2e\/|(^|\/)tests?\/)/;
const GENERATED_PATH =
  /((^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|go\.sum|Cargo\.lock|poetry\.lock|bun\.lockb?)$|\.snap$|\.min\.(js|css)$|(^|\/)__generated__\/|\.generated\.|(^|\/)dist\/)/;
const STORY_PATH = /\.stories\./;
const DOC_PATH = /(\.mdx?$|(^|\/)docs?\/|README)/;
const CONFIG_PATH =
  /(\.(json|ya?ml|toml|ini|cfg)$|(^|\/)\.github\/|Dockerfile|(^|\/)\.[a-z]+rc(\.[a-z]+)?$|tsconfig|eslint|oxlint|vitest\.config|jest\.config|(^|\/)infra\/|\.tf$)/;

/** A path's review category, by name alone. */
export function categoryOf(path: string): FileCategory {
  if (GENERATED_PATH.test(path)) return FileCategory.Generated;
  if (STORY_PATH.test(path)) return FileCategory.Stories;
  if (TEST_PATH.test(path)) return FileCategory.Test;
  if (DOC_PATH.test(path)) return FileCategory.Docs;
  if (CONFIG_PATH.test(path)) return FileCategory.Config;
  return FileCategory.Source;
}

/** Labels a parsed diff's files and blocks with the IDs claims use. */
export function buildInventory(
  files: readonly DiffFile[],
  prefix = 'F'
): InventoryFile[] {
  return files.map((file, index) => {
    const id = `${prefix}${index + 1}`;
    const blocks: ChangeBlock[] = blocksOf(file).map((run, blockIndex) => {
      const oldRange = span(run.old);
      const newRange = span(run.new);
      return {
        id: `${id}.${blockIndex + 1}`,
        ...(oldRange ? { oldRange } : {}),
        ...(newRange ? { newRange } : {}),
        dels: run.dels,
        adds: run.adds,
        context: run.context,
      };
    });
    return {
      id,
      path: file.path,
      ...(file.oldPath !== undefined && file.oldPath !== file.path
        ? { oldPath: file.oldPath }
        : {}),
      status: file.status,
      binary: file.binary,
      adds: blocks.reduce((sum, block) => sum + block.adds.length, 0),
      dels: blocks.reduce((sum, block) => sum + block.dels.length, 0),
      blocks,
      headerOnly: blocks.length === 0,
      cat: categoryOf(file.path),
    };
  });
}
