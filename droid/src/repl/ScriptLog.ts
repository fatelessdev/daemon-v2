import fs from 'node:fs';
import path from 'node:path';

import { logWarn } from '@factory/logging';
import { pruneScriptLogs } from '@factory/runtime/cli';
import { scriptLogPathSegment } from '@factory/utils/messages';
import { scrubToolOutputForSession } from '@/sandbox/hackbotAirgap';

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
 * One section as the log writes it, scrubbed of secrets: the heading on its
 * own line, the body, a blank line.
 */
export function logSectionText(section: {
  heading: string;
  body: string;
}): string {
  return scrubToolOutputForSession(`${section.heading}\n${section.body}\n\n`);
}

/**
 * The off-context record of one Script: every nested result it received,
 * whole, under its handle, written as readable lines, and every text() the
 * model's budget cut, whole, under `## text N`. The file is created by the
 * first section. Sections are scrubbed of secrets: only some direct tools
 * scrub their own results, and the log is a plain file a later Read or Grep
 * hands back. A write failure is logged and ends the record (the closing line
 * then names no log); the Script itself goes on. A section the bound has no
 * room for stays out, and the row that names the section says so; later
 * sections that fit still land, so one oversized result does not cost the log
 * every text() and result after it. The log is open, and safe from other
 * Scripts' pruning, from construction until `close`.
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

  /** A section stayed out at the bound. */
  private incomplete = false;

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
      ? { path: this.filePath, incomplete: this.incomplete }
      : undefined;
  }

  /**
   * Append one section, `heading` on its own line then `body`, and point
   * `pointer` at this file once the section is on disk; a pointer read before
   * `settled` resolves, or after a failed write, names no path. Appends are
   * serialized so concurrent nested calls land in handle order. A section
   * that would take the log past its bound stays out; a later one that fits
   * lands. Whether the log took the section is decided here, synchronously,
   * so a notice written before the section lands can already say so.
   */
  append(
    section: { heading: string; body: string },
    pointer: { logPath?: string; logEnd?: number }
  ): boolean {
    if (this.writeFailed) return false;
    const text = logSectionText(section);
    const sectionBytes = Buffer.byteLength(text);
    if (this.acceptedBytes + sectionBytes > this.maxBytes) {
      this.incomplete = true;
      return false;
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
          this.otherBytes = await pruneScriptLogs({
            directory: this.directory,
            protection: () => {
              let referenced: ReadonlySet<string> | undefined;
              return (filePath) => {
                if (openLogs.has(filePath)) return true;
                referenced ??= this.params.referenced();
                return referenced.has(filePath);
              };
            },
            keep: this.filePath,
            maxBytes: this.maxBytes - ownBytes,
          });
        }
        await fs.promises.appendFile(this.filePath, text, { mode: 0o600 });
        this.written = true;
        pointer.logPath = this.filePath;
        pointer.logEnd = ownBytes;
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
    return true;
  }

  /**
   * How a notice names where a section's whole lives: the section in this
   * log when `append` took it and no write has failed, or why it is not there.
   */
  whole(heading: string, accepted: boolean): string {
    if (accepted && !this.writeFailed) return `${heading} in ${this.filePath}`;
    return this.writeFailed
      ? 'not kept (log write failed)'
      : 'not in the log (log full)';
  }

  /** Resolve once every queued append has landed or failed. */
  settled(): Promise<void> {
    return this.pending;
  }
}
