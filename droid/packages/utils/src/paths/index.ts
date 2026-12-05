/**
 * Whether a path follows the Windows convention, told by its root: a drive
 * letter followed by either separator, or a UNC `\\` prefix. Only such a
 * path reads a backslash as a separator; anywhere else it is a byte of a
 * file name.
 */
export function isWindowsPath(path: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path);
}

/**
 * Labels each of `paths` by the shortest trailing run of its segments that
 * tells it apart from every other path in `paths` and `among`: its last
 * segment alone, widened one segment at a time while another path ends in
 * the same segments or `reservedLabels` already holds the label. Segments
 * are compared whole, so `b/c` never collides with `ab/c`. `getSegments`
 * splits a path, at `/` only by default, and `getSeparator` gives the
 * separator its label joins segments with.
 */
export function getShortestUniquePathSuffixes(
  paths: readonly string[],
  {
    among = [],
    getSegments = (path) => path.split('/'),
    getSeparator = () => '/',
    reservedLabels,
  }: {
    among?: readonly string[];
    getSegments?: (path: string) => string[];
    getSeparator?: (path: string) => string;
    reservedLabels?: ReadonlySet<string>;
  } = {}
): Map<string, string> {
  const segmentsByPath = new Map<string, string[]>();
  for (const path of [...paths, ...among]) {
    if (!segmentsByPath.has(path)) segmentsByPath.set(path, getSegments(path));
  }
  // Segments never hold the separators they were split at, so joining
  // tails with `/` compares them segment by segment.
  const getTail = (segments: readonly string[], depth: number) =>
    segments.slice(-depth).join('/');
  // Counting each depth's tails once keeps labeling linear in the number of
  // paths; comparing every path with every other one stalled the sidebar for
  // seconds with thousands of project folders.
  const tailCountsByDepth = new Map<number, Map<string, number>>();
  const getTailCounts = (depth: number) => {
    let counts = tailCountsByDepth.get(depth);
    if (!counts) {
      counts = new Map();
      for (const segments of segmentsByPath.values()) {
        const tail = getTail(segments, depth);
        counts.set(tail, (counts.get(tail) ?? 0) + 1);
      }
      tailCountsByDepth.set(depth, counts);
    }
    return counts;
  };
  const labels = new Map<string, string>();
  for (const path of new Set(paths)) {
    const segments = segmentsByPath.get(path) ?? [];
    const separator = getSeparator(path);
    // The path's own tail is one of the counts, so another path shares it
    // only when the count is above one.
    const isTaken = (depth: number) =>
      reservedLabels?.has(segments.slice(-depth).join(separator)) === true ||
      (getTailCounts(depth).get(getTail(segments, depth)) ?? 0) > 1;
    let depth = 1;
    while (depth < segments.length && isTaken(depth)) depth++;
    labels.set(path, segments.slice(-depth).join(separator) || path);
  }
  return labels;
}
