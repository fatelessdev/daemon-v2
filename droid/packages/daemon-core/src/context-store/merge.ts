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

/** The hunks that turn `base` into `other`, from their longest common subsequence. */
function hunks(base: string[], other: string[]): Hunk[] {
  const n = base.length;
  const m = other.length;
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
      open ??= { start: i, end: i, with: [] };
      open.with.push(other[j]!);
      j++;
    } else {
      open ??= { start: i, end: i, with: [] };
      open.end = i + 1;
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
