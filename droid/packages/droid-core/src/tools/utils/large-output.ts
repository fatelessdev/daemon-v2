import * as fs from 'fs';
import path from 'path';

import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { scrubSecrets } from '@factory/utils/secretScrubber';

import { MODEL_RESULT_BUDGET_BYTES, SCRUB_CONTEXT_BYTES } from './constants';
import { stripBOM } from './file-encoding';

import type { FactoryTool } from '../types';
import type { BoundedOutput } from './types';
import type { ToolResultBlock } from '@factory/droid-sdk-core/protocol/sessionV2';

const OUTPUT_SUBDIR = 'tool-outputs';

/** UTF-8 continuation bytes are 0b10xxxxxx: 0x80 through 0xBF. */
function isUtf8Continuation(encoded: Buffer, index: number): boolean {
  if (index >= encoded.length) return false;
  const byte = encoded.readUInt8(index);
  return byte >= 0x80 && byte < 0xc0;
}

/** Largest `end <= limit` such that `encoded[0, end)` ends on a code point boundary. */
export function codePointEnd(encoded: Buffer, limit: number): number {
  let end = Math.max(0, Math.min(limit, encoded.length));
  while (end > 0 && isUtf8Continuation(encoded, end)) end -= 1;
  return end;
}

/** Smallest `start >= limit` such that `encoded[start, ...)` starts on a code point boundary. */
export function codePointStart(encoded: Buffer, limit: number): number {
  let start = Math.max(0, limit);
  while (isUtf8Continuation(encoded, start)) start += 1;
  return start;
}

/**
 * `text` whole when it fits `maxBytes` of UTF-8, else its longest prefix
 * within them that ends on a code point boundary, marked `truncated`. For
 * a value the model edits by its exact text, where `boundText`'s cut out
 * of the middle would not do.
 */
export function prefixWithinBytes(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  const encoded = Buffer.from(text, 'utf8');
  if (encoded.byteLength <= maxBytes) return { text, truncated: false };
  return {
    text: encoded.subarray(0, codePointEnd(encoded, maxBytes)).toString('utf8'),
    truncated: true,
  };
}

/** The one notice every cut carries. */
export function cutNotice(
  cutBytes: number,
  totalBytes: number,
  whole: string
): string {
  return `[... ${cutBytes} bytes cut from the middle of ${totalBytes}; whole output: ${whole}]`;
}

const NOTICE_SEPARATOR = '\n\n';

/**
 * How many bytes of an over-budget output to keep at each end. The notice and
 * its two separators count against the budget; `cutBytes <= totalBytes`, so
 * rendering the notice with `totalBytes` in both slots is an upper bound on
 * its length. The rendered text is within `max(budget, byteLength(notice))`:
 * a budget too small for the notice keeps nothing else and the notice alone
 * is returned. The odd kept byte goes to the tail: the head says what the
 * output is, the tail how it ended.
 */
function splitBudget(
  totalBytes: number,
  budget: number,
  whole: string
): { headBytes: number; tailBytes: number } {
  const noticeBytes =
    Buffer.byteLength(cutNotice(totalBytes, totalBytes, whole)) +
    2 * NOTICE_SEPARATOR.length;
  const kept = Math.max(0, Math.min(budget - noticeBytes, totalBytes));
  const headBytes = Math.floor(kept / 2);
  return { headBytes, tailBytes: kept - headBytes };
}

function renderBounded(
  head: string,
  tail: string,
  cutBytes: number,
  totalBytes: number,
  whole: string
): BoundedOutput {
  const text = [head, cutNotice(cutBytes, totalBytes, whole), tail]
    .filter((part) => part !== '')
    .join(NOTICE_SEPARATOR);
  return { text, cutBytes, totalBytes };
}

/**
 * In-memory text: whole when it fits `budget`, else head + notice + tail
 * within `budget` (the notice alone when `budget` cannot hold it), cut at code
 * point boundaries. `whole` names where the whole output lives; the caller
 * renders that pointer.
 */
export function boundText(
  text: string,
  budget: number,
  whole: string
): BoundedOutput {
  const encoded = Buffer.from(text);
  const totalBytes = encoded.length;
  if (totalBytes <= budget) return { text, cutBytes: 0, totalBytes };
  const { headBytes, tailBytes } = splitBudget(totalBytes, budget, whole);
  const headEnd = codePointEnd(encoded, headBytes);
  const tailStart = codePointStart(encoded, totalBytes - tailBytes);
  return renderBounded(
    encoded.subarray(0, headEnd).toString('utf8'),
    encoded.subarray(tailStart).toString('utf8'),
    tailStart - headEnd,
    totalBytes,
    whole
  );
}

/** Longest UTF-8 sequence; read past a cut so the boundary walk sees the lead byte. */
const UTF8_MAX_SEQUENCE_BYTES = 4;

function decodedBytes(encoded: Buffer, start: number, end: number): number {
  return Buffer.byteLength(encoded.subarray(start, end).toString('utf8'));
}

/**
 * Largest `end <= limit` on a code point boundary whose decoded prefix is
 * within `maxBytes`. Invalid bytes decode to U+FFFD (3 bytes each), so file
 * bytes overstate what fits; valid UTF-8 fits at the first probe. The search
 * runs over raw positions and keeps the best aligned fit apart from them: a
 * probe that aligns back onto a known fit must not discard the positions
 * past it. The fit is checked at every candidate, so the bound holds even
 * where decoding is not monotone in the prefix length.
 */
function fittingPrefixEnd(
  encoded: Buffer,
  limit: number,
  maxBytes: number
): number {
  let hi = codePointEnd(encoded, limit);
  if (decodedBytes(encoded, 0, hi) <= maxBytes) return hi;
  let lo = 0;
  let best = 0;
  while (lo <= hi) {
    const probe = Math.floor((lo + hi) / 2);
    const candidate = codePointEnd(encoded, probe);
    if (decodedBytes(encoded, 0, candidate) <= maxBytes) {
      best = Math.max(best, candidate);
      lo = probe + 1;
    } else {
      hi = candidate - 1;
    }
  }
  return best;
}

/** Smallest `start >= limit` on a code point boundary whose decoded suffix is within `maxBytes`. */
function fittingSuffixStart(
  encoded: Buffer,
  limit: number,
  maxBytes: number
): number {
  let lo = codePointStart(encoded, limit);
  if (decodedBytes(encoded, lo, encoded.length) <= maxBytes) return lo;
  let hi = encoded.length;
  let best = encoded.length;
  while (lo <= hi) {
    const probe = Math.floor((lo + hi) / 2);
    const candidate = codePointStart(encoded, probe);
    if (decodedBytes(encoded, candidate, encoded.length) <= maxBytes) {
      best = Math.min(best, candidate);
      hi = probe - 1;
    } else {
      lo = candidate + 1;
    }
  }
  return best;
}

/**
 * `length` bytes of the file at `position`, fewer only at the end of the
 * file. One positional read may return fewer bytes than asked, on a regular
 * file too, so the range is filled until it is complete or a read returns
 * nothing.
 */
export async function readFileRange(
  handle: fs.promises.FileHandle,
  position: number,
  length: number
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      length - filled,
      position + filled
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

const NEWLINE_BYTE = 0x0a;

/**
 * `head + tail` scrubbed as one string, masking the union of what each
 * side's own scrub and the joint scrub find, so joining only adds masks.
 * Joining lets a recognizer see a span that crosses the join, but it can
 * also let an exemption (a data URI's base64 run) swallow text the tail's
 * own scrub recognises. `scrubSecrets` replaces code units one for one and
 * keeps newlines, so the three results align with the original index by
 * index.
 */
function scrubJoined(head: string, tail: string): string {
  const joined = head + tail;
  const joint = scrubSecrets(joined);
  const apart = scrubSecrets(head) + scrubSecrets(tail);
  const masked = joined.split('');
  for (let i = 0; i < masked.length; i += 1) {
    if (joint[i] !== masked[i] || apart[i] !== masked[i]) masked[i] = '*';
  }
  return masked.join('');
}

/**
 * Head and tail of a file from the buffers that hold them (`tail` starts at
 * file offset `tailOffset` and runs to the end), each sized by decoded bytes
 * and scrubbed after the cut. A tail that does not start the file begins at
 * its first whole line: a partial first line may have its key in the omitted
 * middle, where no scrubber can classify it (a tail with no newline is kept
 * whole). Head and tail are then scrubbed together (`scrubJoined`), each
 * with the context read past its cut, so a secret whose recognisable span
 * crosses the cut (an envelope opened in the head and closed in the tail) is
 * seen whole; `scrubSecrets` replaces code units one for one, so slicing
 * each side back out of the joined result is exact.
 */
function renderFileBounded(
  head: Buffer,
  tail: Buffer,
  tailOffset: number,
  split: { headBytes: number; tailBytes: number },
  totalBytes: number,
  whole: string
): BoundedOutput {
  const headEnd = fittingPrefixEnd(head, split.headBytes, split.headBytes);
  let tailStart =
    tailOffset +
    fittingSuffixStart(
      tail,
      totalBytes - split.tailBytes - tailOffset,
      split.tailBytes
    );
  if (tailStart > 0) {
    const newline = tail.indexOf(NEWLINE_BYTE, tailStart - tailOffset);
    if (newline !== -1) tailStart = tailOffset + newline + 1;
  }
  const decodedHead = head.subarray(0, headEnd).toString('utf8');
  const decodedTail = tail.subarray(tailStart - tailOffset).toString('utf8');
  const contextEnd = codePointEnd(
    head,
    Math.min(head.length, headEnd + SCRUB_CONTEXT_BYTES)
  );
  const contextStart = codePointStart(
    tail,
    Math.max(0, tailStart - tailOffset - SCRUB_CONTEXT_BYTES)
  );
  const scrubbed = scrubJoined(
    head.subarray(0, contextEnd).toString('utf8'),
    tail.subarray(contextStart).toString('utf8')
  );
  // The head starts the file, so a byte-order mark its writer put there
  // (Windows PowerShell's UTF-8 does) is at its front; it is a file byte, so
  // it stays in the counts, but it is not output.
  return renderBounded(
    stripBOM(scrubbed.slice(0, decodedHead.length)),
    decodedTail === '' ? '' : scrubbed.slice(-decodedTail.length),
    tailStart - headEnd,
    totalBytes,
    whole
  );
}

/**
 * `boundFile` over one snapshot of `handle` sized `totalBytes`, or undefined
 * when a range came back short: the file is no longer that size.
 */
async function boundSnapshot(
  handle: fs.promises.FileHandle,
  totalBytes: number,
  budget: number,
  whole: string
): Promise<BoundedOutput | undefined> {
  if (totalBytes <= budget) {
    const encoded = await readFileRange(handle, 0, totalBytes);
    if (encoded.length < totalBytes) return undefined;
    const text = encoded.toString('utf8');
    if (Buffer.byteLength(text) <= budget) {
      return { text: stripBOM(scrubSecrets(text)), cutBytes: 0, totalBytes };
    }
    return renderFileBounded(
      encoded,
      encoded,
      0,
      splitBudget(totalBytes, budget, whole),
      totalBytes,
      whole
    );
  }
  const split = splitBudget(totalBytes, budget, whole);
  const headLength = Math.min(
    totalBytes,
    split.headBytes + UTF8_MAX_SEQUENCE_BYTES + SCRUB_CONTEXT_BYTES
  );
  const tailReadStart = Math.max(
    0,
    totalBytes - split.tailBytes - UTF8_MAX_SEQUENCE_BYTES - SCRUB_CONTEXT_BYTES
  );
  const headBuffer = await readFileRange(handle, 0, headLength);
  const tailBuffer = await readFileRange(
    handle,
    tailReadStart,
    totalBytes - tailReadStart
  );
  if (
    headBuffer.length < headLength ||
    tailBuffer.length < totalBytes - tailReadStart
  ) {
    return undefined;
  }
  return renderFileBounded(
    headBuffer,
    tailBuffer,
    tailReadStart,
    split,
    totalBytes,
    whole
  );
}

/**
 * A one-off truncation gets a fresh snapshot; a file being rewritten under
 * the reader does not get an invented tail.
 */
const SNAPSHOT_ATTEMPTS = 3;

/**
 * A file: the same contract as `boundText`, the rendered text within
 * `max(budget, byteLength(notice))` UTF-8 bytes after decoding, so a file
 * whose raw size fits but whose invalid bytes do not is bounded too, with
 * `cutBytes` and the notice's counts in file bytes. The size and the reads
 * come from one handle on `filePath`, so the counts describe the bytes that
 * were read. Over budget, the file is read in two ranges totalling at most
 * `budget + 2 * SCRUB_CONTEXT_BYTES` plus a few boundary bytes, so a file
 * within that may be read whole; I/O is bounded by the budget, not by the
 * file. The snapshot is consistent against append-only writers and against
 * shrink. Bytes appended after the size was taken are not read: the result
 * is the output as of that snapshot, a prefix of a live capture, not a
 * drained final capture. A range that comes back short means the file
 * shrank or was replaced under the reader; the snapshot is taken again from
 * the handle, and after `SNAPSHOT_ATTEMPTS` short snapshots the read fails
 * rather than describe bytes that were not there. A same-size rewrite
 * between the head and tail reads is not detected: detecting it would mean
 * reading or hashing the whole file, which this reader exists to avoid.
 * Head and tail are scrubbed after the cut as one string
 * (`renderFileBounded`); a secret whose entire recognisable context lies in
 * the omitted middle is not in the result at all.
 */
export async function boundFile(
  filePath: string,
  budget: number,
  whole: string
): Promise<BoundedOutput> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    for (let attempt = 1; ; attempt += 1) {
      const { size } = await handle.stat();
      const bounded = await boundSnapshot(handle, size, budget, whole);
      if (bounded) return bounded;
      if (attempt === SNAPSHOT_ATTEMPTS) {
        throw new MetaError('Output file changed while being read', {
          path: filePath,
          attempt,
        });
      }
    }
  } finally {
    await handle.close();
  }
}

function sanitizeSegment(segment: string): string {
  const safe = segment.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 200);
  return safe.length > 0 ? safe : 'unknown';
}

function setSecureDirectoryPermissionsSync(dirPath: string): void {
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch (error) {
    logException(error, 'Failed to set directory permissions');
  }
}

function setSecureFilePermissionsSync(filePath: string): void {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (error) {
    logException(error, 'Failed to set file permissions');
  }
}

/** Persist exact tool output as a private artifact and return its absolute path. */
async function writeToolOutputArtifact(params: {
  content: string;
  toolId: string;
  toolCallId: string;
  extension: 'json' | 'log';
}): Promise<string> {
  const baseDir = path.join(getFactoryHome(), getFactoryDirName(), 'artifacts');
  const outputDir = path.join(baseDir, OUTPUT_SUBDIR);
  try {
    await fs.promises.mkdir(baseDir, { recursive: true });
    await fs.promises.mkdir(outputDir, { recursive: true });

    setSecureDirectoryPermissionsSync(baseDir);
    setSecureDirectoryPermissionsSync(outputDir);

    const timestamp = Date.now().toString().slice(-8);
    const stem = `${sanitizeSegment(params.toolId)}-${sanitizeSegment(params.toolCallId)}-${timestamp}`;
    // One call can be bounded more than once within a millisecond; exclusive
    // create keeps each payload in its own file, across processes too.
    for (let attempt = 1; ; attempt += 1) {
      const suffix = attempt === 1 ? '' : `-${attempt}`;
      const filePath = path.join(
        outputDir,
        `${stem}${suffix}.${params.extension}`
      );
      try {
        await fs.promises.writeFile(filePath, params.content, {
          encoding: 'utf8',
          mode: 0o600,
          flag: 'wx',
        });
        setSecureFilePermissionsSync(filePath);
        return filePath;
      } catch (error) {
        if (getErrorCode(error) === 'EEXIST') continue;
        throw error;
      }
    }
  } catch (error) {
    throw new MetaError('Failed to persist tool output artifact', {
      cause: error,
      toolId: params.toolId,
      toolCallId: params.toolCallId,
    });
  }
}

/**
 * Write the whole as an artifact and name it; a failed write is logged and
 * the notice says the output was not kept.
 */
async function keepWhole(
  value: string,
  ctx: { toolId: string; toolCallId: string }
): Promise<string> {
  try {
    return await writeToolOutputArtifact({
      content: value,
      toolId: ctx.toolId,
      toolCallId: ctx.toolCallId,
      extension: 'log',
    });
  } catch (error) {
    logException(error, '[large-output] Failed to persist tool output');
    return 'not kept (artifact write failed)';
  }
}

/** A tool's model-facing result budget: its declared tier, else the default. */
export function modelResultBudget(
  tool: Pick<FactoryTool, 'modelResultBudgetBytes'> | undefined
): number {
  return tool?.modelResultBudgetBytes ?? MODEL_RESULT_BUDGET_BYTES;
}

/**
 * The seam every direct model result crosses: a result within the tool's
 * budget passes through unchanged; an over-budget one keeps its head and tail
 * around one notice naming where the whole output lives. `whole` is the
 * tool's own pointer (a Read with offset/limit, a terminal log), or a lookup
 * asked only for an over-budget result, which names a copy that already
 * exists (a Script's log section); without either, the whole is written as
 * an artifact and the notice names it. An over-budget result is scrubbed
 * once, so the model's copy and the artifact agree. `reservedBytes` is what
 * the caller wraps around the result after the seam (an error envelope); it
 * comes out of the budget so the stored text fits.
 */
export async function boundModelResult(
  value: string,
  ctx: {
    toolId: string;
    toolCallId: string;
    tool?: Pick<FactoryTool, 'modelResultBudgetBytes'>;
    whole?: string | (() => Promise<string | undefined>);
    reservedBytes?: number;
  }
): Promise<string> {
  const budget = modelResultBudget(ctx.tool) - (ctx.reservedBytes ?? 0);
  if (Buffer.byteLength(value) <= budget) return value;
  const scrubbed = scrubSecrets(value);
  const named = typeof ctx.whole === 'function' ? await ctx.whole() : ctx.whole;
  const whole = named ?? (await keepWhole(scrubbed, ctx));
  return boundText(scrubbed, budget, whole).text;
}

/**
 * The seam for a result of any shape: a string crosses `boundModelResult`;
 * content blocks cross it through the text they carry, joined as
 * `formatMcpResult` joins text parts and bounded with the tool's budget.
 * Within budget the blocks pass through as they are. Over it, one text block
 * holds the bounded text where the first text block stood, the media blocks
 * stay in order, and the other text blocks go: their text is in the whole the
 * notice names.
 */
export async function boundResultContent(
  content: NonNullable<ToolResultBlock['content']>,
  ctx: Parameters<typeof boundModelResult>[1]
): Promise<NonNullable<ToolResultBlock['content']>> {
  if (typeof content === 'string') return boundModelResult(content, ctx);
  const joined = content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n');
  const bounded = await boundModelResult(joined, ctx);
  if (bounded === joined) return content;
  let placed = false;
  return content.flatMap((block): typeof content => {
    if (block.type !== 'text') return [block];
    if (placed) return [];
    placed = true;
    return [{ ...block, text: bounded }];
  });
}
