import { MAX_READ_CITED_FILE_BYTES } from '@/entrypoints/pull-request/constants';
import { CoverageSide } from '@/entrypoints/pull-request/generate/enums';
import type {
  ChangeSide,
  PullRequestGit,
} from '@/entrypoints/pull-request/generate/types';
import { splitLines } from '@/entrypoints/pull-request/run';

/**
 * Files at the base and head revisions, read in batches under one byte
 * budget for the whole generation, as the validator reads them.
 */
export class RevisionFiles {
  /** Undefined for a missing file, else its lines when they were read. */
  private readonly cache = new Map<
    string,
    { lines: string[] | undefined } | undefined
  >();

  private readonly git: PullRequestGit;

  private readonly revisions: Record<ChangeSide, string>;

  private remainingBytes: number;

  constructor(
    git: PullRequestGit,
    revisions: Record<ChangeSide, string>,
    { budgetBytes = MAX_READ_CITED_FILE_BYTES }: { budgetBytes?: number } = {}
  ) {
    this.git = git;
    this.revisions = revisions;
    this.remainingBytes = budgetBytes;
  }

  async load(paths: Iterable<string>): Promise<void> {
    const wanted: Array<{ key: string; sha: string; path: string }> = [];
    for (const path of new Set(paths)) {
      for (const side of [CoverageSide.Old, CoverageSide.New] as const) {
        const key = `${side}:${path}`;
        if (this.cache.has(key)) continue;
        wanted.push({ key, sha: this.revisions[side], path });
      }
    }
    if (wanted.length === 0) return;
    const read = await this.git.readFiles(
      wanted.map(({ sha, path }) => ({ sha, path, read: true })),
      Math.max(0, this.remainingBytes)
    );
    for (const [index, { key }] of wanted.entries()) {
      const file = read[index];
      if (file?.content !== undefined) {
        this.remainingBytes -= Buffer.byteLength(file.content);
      }
      this.cache.set(
        key,
        file && {
          lines:
            file.content === undefined ? undefined : splitLines(file.content),
        }
      );
    }
  }

  /** Whether a loaded path names a file, or a submodule, at the side's revision. */
  has(side: ChangeSide, path: string): boolean {
    return this.cache.get(`${side}:${path}`) !== undefined;
  }

  /** A loaded file's lines; undefined when it is missing or was too large to read. */
  lines(side: ChangeSide, path: string): string[] | undefined {
    return this.cache.get(`${side}:${path}`)?.lines;
  }
}
