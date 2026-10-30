import fs from 'node:fs';
import path from 'node:path';

import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { scriptLogPathSegment } from '@factory/utils/messages';
import { scrubSecrets } from '@factory/utils/secretScrubber';

import { REPL_SCRIPT_LOG_MAX_BYTES } from '@/repl/constants';
import type { ScriptLogReference } from '@/repl/types';
import { getArtifactsDir } from '@/utils/getArtifactsDir';

const SCRIPT_LOG_SUBDIRECTORY = 'scripts';

/** The directory holding one session's Script logs, one file per Script. */
export function scriptLogDirectory(sessionId: string): string {
  return path.join(
    getArtifactsDir(),
    SCRIPT_LOG_SUBDIRECTORY,
    scriptLogPathSegment(sessionId)
  );
}

/** Logs a live Script may still write to, across the process's sessions. */
const openLogs = new Set<string>();

/**
 * Remove the session's other logs that nothing points at any more, oldest
 * first, so its logs total at most `maxBytes`; returns what the removable
 * ones still total, the part a later prune could still free. A log a live
 * Script is writing or a retained result still names stays whatever it
 * costs: the marker a later text() may carry promises the whole result at
 * that path. `referenced` is read again for the first decision after each
 * removal, because another Script can retain a result while one is pending.
 * A log another Script's prune removed meanwhile is already gone.
 */
async function pruneOtherScriptLogs(params: {
  directory: string;
  keep: string;
  referenced: () => ReadonlySet<string>;
  maxBytes: number;
}): Promise<number> {
  const names = await fs.promises.readdir(params.directory);
  const files = (
    await Promise.all(
      names.map(async (name) => {
        const filePath = path.join(params.directory, name);
        if (filePath === params.keep) return [];
        try {
          const stat = await fs.promises.stat(filePath);
          return stat.isFile()
            ? [{ filePath, size: stat.size, mtimeMs: stat.mtimeMs }]
            : [];
        } catch (error) {
          if (getErrorCode(error) === 'ENOENT') return [];
          throw error;
        }
      })
    )
  )
    .flat()
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  // `referenced` cannot change while this prune runs synchronously, so one
  // snapshot serves until the next await lets another Script retain a result.
  let snapshot: ReadonlySet<string> | undefined;
  const isReferenced = (filePath: string) => {
    if (openLogs.has(filePath)) return true;
    snapshot ??= params.referenced();
    return snapshot.has(filePath);
  };
  const referencedBytes = files.reduce(
    (total, file) => (isReferenced(file.filePath) ? total + file.size : total),
    0
  );
  let removable = 0;
  for (const file of files) {
    if (isReferenced(file.filePath)) continue;
    if (referencedBytes + removable + file.size <= params.maxBytes) {
      removable += file.size;
    } else {
      await fs.promises.rm(file.filePath, { force: true });
      snapshot = undefined;
    }
  }
  return removable;
}

/**
 * The off-context record of one Script: every nested result it received,
 * whole, under its handle, written as readable lines, and every text() the
 * model's budget cut, whole, under `## text N`. The file is created by the
 * first section. Sections are scrubbed of secrets: only some direct tools
 * scrub their own results, and the log is a plain file a later Read or Grep
 * hands back. A write failure is logged and ends the record (the closing line
 * then names no log); the Script itself goes on. The log is open, and safe
 * from other Scripts' pruning, from construction until `close`.
 */
export class ScriptLog {
  private pending: Promise<void> = Promise.resolve();

  private readonly directory: string;

  private readonly filePath: string;

  private readonly maxBytes: number;

  private acceptedBytes = 0;

  /** What the session's other logs totalled at the last prune; unknown before the first write. */
  private otherBytes: number | undefined;

  private written = false;

  private writeFailed = false;

  private truncated = false;

  constructor(
    private readonly params: {
      sessionId: string;
      toolUseId: string;
      /**
       * The session's logs that retained results still point at; a read with
       * no side effects, which a prune reuses until its next await.
       */
      referenced: () => ReadonlySet<string>;
      maxBytes?: number;
    }
  ) {
    this.directory = scriptLogDirectory(params.sessionId);
    this.filePath = path.join(
      this.directory,
      `${scriptLogPathSegment(params.toolUseId)}.log`
    );
    this.maxBytes = params.maxBytes ?? REPL_SCRIPT_LOG_MAX_BYTES;
    openLogs.add(this.filePath);
  }

  /** The Script is over: its log is pruned like any other once nothing names it. */
  close(): void {
    openLogs.delete(this.filePath);
  }

  /** The log once a result is on disk and no write has failed. */
  get reference(): ScriptLogReference | undefined {
    return this.written && !this.writeFailed
      ? { path: this.filePath, truncated: this.truncated }
      : undefined;
  }

  /** A write failed: the record ended and nothing later is in the log. */
  get failed(): boolean {
    return this.writeFailed;
  }

  /**
   * Append one section, `heading` on its own line then `body`, and point
   * `pointer` at this file once the section is on disk; a pointer read before
   * `settled` resolves, or after a failed write, names no path. Appends are
   * serialized so concurrent nested calls land in handle order. Once a
   * section would take the log past its bound, it and every later one stay
   * out.
   */
  append(
    section: { heading: string; body: string },
    pointer: { logPath?: string }
  ): void {
    if (this.writeFailed || this.truncated) return;
    const text = scrubSecrets(`${section.heading}\n${section.body}\n\n`);
    const sectionBytes = Buffer.byteLength(text);
    if (this.acceptedBytes + sectionBytes > this.maxBytes) {
      this.truncated = true;
      return;
    }
    this.acceptedBytes += sectionBytes;
    const ownBytes = this.acceptedBytes;
    this.pending = this.pending.then(async () => {
      if (this.writeFailed) return;
      try {
        if (
          this.otherBytes === undefined ||
          this.otherBytes + ownBytes > this.maxBytes
        ) {
          await fs.promises.mkdir(this.directory, {
            recursive: true,
            mode: 0o700,
          });
          this.otherBytes = await pruneOtherScriptLogs({
            directory: this.directory,
            keep: this.filePath,
            referenced: this.params.referenced,
            maxBytes: this.maxBytes - ownBytes,
          });
        }
        await fs.promises.appendFile(this.filePath, text, { mode: 0o600 });
        this.written = true;
        pointer.logPath = this.filePath;
      } catch (error) {
        this.writeFailed = true;
        logWarn('[Script] log write failed; the closing line names no log', {
          sessionId: this.params.sessionId,
          toolUseId: this.params.toolUseId,
          path: this.filePath,
          cause: error,
        });
      }
    });
  }

  /** Resolve once every queued append has landed or failed. */
  settled(): Promise<void> {
    return this.pending;
  }
}
