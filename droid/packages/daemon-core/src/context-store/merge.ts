/**
 * The line merge behind an `auto` document write (`merge: 'auto'`): changes
 * made since the writer's `expectedVersion` and the writer's own changes are
 * both kept when they touch different lines; touching the same lines is a
 * conflict. An identical change on both sides is taken once.
 */

/** Lines with their line endings kept, so a merge rejoins byte for byte. */
function lines(text: string): string[] {
  return text === '' ? [] : text.split(/(?<=\n)/);
}

/** A change to `base`: lines `[start, end)` replaced by `with`. */
interface Hunk {
  start: number;
  end: number;
  with: string[];
}

/**
 * The most table cells one diff may use (16 MB of counters). A body can be
 * 256 KB, so two rewritten documents of short lines would otherwise ask for
 * more than a gigabyte inside the daemon; past this the write is a conflict,
 * which the writer already handles by reading the document again.
 */
const MAX_DIFF_CELLS = 4_000_000;

/**
 * The hunks that turn `base` into `other`, from the longest common
 * subsequence of the lines between their shared start and end; `undefined`
 * when that middle is too large to compare.
 */
function hunks(wholeBase: string[], wholeOther: string[]): Hunk[] | undefined {
  let head = 0;
  const shortest = Math.min(wholeBase.length, wholeOther.length);
  while (head < shortest && wholeBase[head] === wholeOther[head]) head++;
  let tail = 0;
  while (
    tail < shortest - head &&
    wholeBase[wholeBase.length - 1 - tail] === wholeOther[wholeOther.length - 1 - tail]
  ) {
    tail++;
  }
  const base = wholeBase.slice(head, wholeBase.length - tail);
  const other = wholeOther.slice(head, wholeOther.length - tail);
  const n = base.length;
  const m = other.length;
  if ((n + 1) * (m + 1) > MAX_DIFF_CELLS) return undefined;
  // lcs[i][j]: common length of base[i..] and other[j..].
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] =
        base[i] === other[j]
          ? lcs[i + 1]![j + 1]! + 1
          : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: Hunk | undefined;
  const close = () => {
    if (open) out.push(open);
    open = undefined;
  };
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === other[j]) {
      close();
      i++;
      j++;
    } else if (j < m && (i === n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      open ??= { start: head + i, end: head + i, with: [] };
      open.with.push(other[j]!);
      j++;
    } else {
      open ??= { start: head + i, end: head + i, with: [] };
      open.end = head + i + 1;
      i++;
    }
  }
  close();
  return out;
}

function same(a: Hunk, b: Hunk): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.with.length === b.with.length &&
    a.with.every((line, k) => line === b.with[k])
  );
}

/** Whether two hunks touch the same lines (two inserts at one place do). */
function overlaps(a: Hunk, b: Hunk): boolean {
  if (a.start === b.start) return true;
  return a.start < b.end && b.start < a.end;
}

/** The merged text, or `undefined` when the two sides changed the same lines. */
export function mergeText(base: string, local: string, remote: string): string | undefined {
  if (local === remote) return local;
  if (local === base) return remote;
  if (remote === base) return local;
  const from = lines(base);
  const mine = hunks(from, lines(local));
  const theirs = hunks(from, lines(remote));
  if (!mine || !theirs) return undefined;
  const chosen: Hunk[] = [];
  for (const hunk of mine) {
    const clash = theirs.find((other) => overlaps(hunk, other));
    if (clash && !same(hunk, clash)) return undefined;
    chosen.push(hunk);
  }
  for (const hunk of theirs) {
    if (!mine.some((other) => same(hunk, other))) chosen.push(hunk);
  }
  chosen.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: string[] = [];
  let at = 0;
  for (const hunk of chosen) {
    merged.push(...from.slice(at, hunk.start), ...hunk.with);
    at = hunk.end;
  }
  merged.push(...from.slice(at));
  return merged.join('');
}
