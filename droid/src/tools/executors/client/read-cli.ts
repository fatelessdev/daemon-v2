import { constants as bufferConstants } from 'buffer';
import fs from 'fs/promises';
import path from 'path';

import mime from 'mime';

import { ToolExecutionErrorType } from '@factory/common/session';
import { ReadCliParams } from '@factory/droid-core/tools/definitions';
import {
  DEFAULT_READ_LIMIT,
  MAX_IMAGE_SIZE_BYTES,
  MAX_PDF_PAGES,
  MAX_PDF_SIZE_BYTES,
  SUPPORTED_IMAGE_TYPES,
  SUPPORTED_PDF_TYPES,
} from '@factory/droid-core/tools/definitions/cli/constants';
import {
  formatBytes,
  REPL_RESULT_MAX_BYTES,
} from '@factory/droid-core/tools/definitions/cli/script';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import {
  FileEncoding,
  decodeBufferWithMetadata,
  detectEncoding,
} from '@factory/droid-core/tools/utils';
import {
  codePointEnd,
  codePointStart,
  readFileRange,
} from '@factory/droid-core/tools/utils/large-output';
import {
  DocumentBlock,
  DocumentSourceType,
  ImageBlock,
  MessageContentBlockType,
  TextBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { scrubToolOutputForSession } from '@/sandbox/hackbotAirgap';

import {
  normalizeMacScreenshotPath,
  observeFile,
  observeStat,
  trackReadFile,
  readFileWithMetadata,
} from '@/agent/file-edit/utils';
import { ToolResultContent } from '@/hooks/types';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';
import { queueDynamicContext } from '@/utils/dynamicContextDiscovery';
import {
  compressImageForLLM,
  isDecodableImageMediaType,
} from '@/utils/images/compressForLLM';
import { HIGH_QUALITY_IMAGE_COMPRESSION } from '@/utils/images/constants';
import { DecodableImageMediaType } from '@/utils/images/enums';
import { formatSecretRedactionReminder } from '@/utils/systemReminderUtils';
import { outlineFileLines, truncateFileLines } from '@/utils/truncate';

import type { FileReadMetadata } from '@factory/droid-core/tools/utils';

const MIB = 1024 * 1024;
const SCRUB_CONTEXT_LINES = 100;
/**
 * A text file over this size is never loaded whole: a Read scans it in chunks
 * for the requested lines and loads only them and their scrub context, so
 * memory stays bounded by the lines returned.
 */
const LARGE_TEXT_FILE_BYTES = 8 * MIB;
const SCAN_CHUNK_BYTES = MIB;
/**
 * Bytes of requested lines a direct Read of a large file may load. The
 * model's budget cuts whatever loads, so a larger window costs only memory
 * and scrub time; a program's Read is held to the Script result cap instead.
 */
const DIRECT_READ_WINDOW_MAX_BYTES = 5 * MIB;
/**
 * Bytes of a large file read on each side of the requested lines for scrub
 * context; only the requested lines count against the read limit. Real
 * private key blocks are a few KiB even when wrapped one character a line, so
 * this always reaches the BEGIN marker of a block the requested lines are in.
 */
const SCRUB_CONTEXT_BYTES = 256 * 1024;
const LF = 0x0a;
const CR = 0x0d;
// The labels the scrubber masks (privateKeyPattern in
// secretScrubber/constants.ts); certificates and public keys are not secrets.
const PRIVATE_KEY_BEGIN =
  /-----BEGIN (?:(?:(?:DSA|EC|OPENSSH|RSA|SSH2 ENCRYPTED) )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g;

interface LineWindow {
  /** Decoded, LF-normalized lines from `contentOffset`, context included. */
  metadata: FileReadMetadata;
  /** The first requested line, 0-based, with a negative offset resolved. */
  startLine: number;
  contentOffset: number;
  totalLines: number;
  /** Whether the context was cut short of the file's start. */
  contextCut: boolean;
}

/**
 * Calls `onLineStart` with the index just past each line break in `bytes`,
 * counting CRLF, LF and a lone CR as one break each, as normalizeToLF does,
 * until it returns true. A CR that ends `bytes` is left pending for the bytes
 * after it to decide.
 */
function forEachLineStart(
  bytes: Buffer,
  onLineStart: (index: number) => boolean
): { stopped: boolean; pendingCR: boolean } {
  let lf = bytes.indexOf(LF);
  let cr = bytes.indexOf(CR);
  while (lf !== -1 || cr !== -1) {
    if (cr !== -1 && (lf === -1 || cr < lf)) {
      if (cr === bytes.length - 1) {
        return { stopped: false, pendingCR: true };
      }
      if (bytes[cr + 1] !== LF && onLineStart(cr + 1)) {
        return { stopped: true, pendingCR: false };
      }
      cr = bytes.indexOf(CR, cr + 1);
    } else {
      if (onLineStart(lf + 1)) {
        return { stopped: true, pendingCR: false };
      }
      lf = bytes.indexOf(LF, lf + 1);
    }
  }
  return { stopped: false, pendingCR: false };
}

/**
 * Counts the file's lines (as `split('\n')` would after normalizeToLF) and
 * finds the byte offsets where lines `startLine` and `endLine` start, or the
 * file's size for a line past the end, holding one chunk in memory at a time.
 * With `stopAtEndLine` the scan ends once line `endLine` starts, and
 * `totalLines` is then only a lower bound (`endLine + 1`). The scan also ends
 * once the bytes from line `startLine` pass `maxWindowBytes`, with `endByte`
 * then only a lower bound.
 */
async function scanLines(
  handle: fs.FileHandle,
  size: number,
  startLine: number,
  endLine: number,
  abortSignal: AbortSignal | undefined,
  stopAtEndLine = false,
  maxWindowBytes = Infinity
): Promise<{ totalLines: number; startByte: number; endByte: number }> {
  let startByte = startLine === 0 ? 0 : size;
  let endByte = endLine === 0 ? 0 : size;
  let line = 0;
  const lineStart = (at: number) => {
    line++;
    if (line === startLine) {
      startByte = at;
    }
    if (line === endLine) {
      endByte = at;
      return stopAtEndLine;
    }
    return false;
  };
  const chunk = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
  let pendingCR = false;
  for (let position = 0; ;) {
    if (abortSignal?.aborted) {
      throw new ToolAbortError();
    }
    const { bytesRead } = await handle.read(
      chunk,
      0,
      SCAN_CHUNK_BYTES,
      position
    );
    if (bytesRead === 0) {
      break;
    }
    const view = chunk.subarray(0, bytesRead);
    if (pendingCR && view[0] !== LF && lineStart(position)) {
      return { totalLines: line + 1, startByte, endByte };
    }
    const scan = forEachLineStart(view, (i) => lineStart(position + i));
    if (scan.stopped) {
      return { totalLines: line + 1, startByte, endByte };
    }
    pendingCR = scan.pendingCR;
    position += bytesRead;
    if (
      line >= startLine &&
      line < endLine &&
      position - startByte > maxWindowBytes
    ) {
      return { totalLines: line + 1, startByte, endByte: position };
    }
  }
  if (pendingCR) {
    lineStart(size);
  }
  return { totalLines: line + 1, startByte, endByte };
}

/**
 * The requested lines of a file too large to load whole, with up to
 * `SCRUB_CONTEXT_BYTES` on each side, read without holding more than that and
 * one chunk. Line breaks are found by their bytes, so UTF-16 is refused.
 */
async function readLineWindow(
  filePath: string,
  size: number,
  offset: number,
  limit: number,
  abortSignal: AbortSignal | undefined,
  programmaticExecution: boolean
): Promise<LineWindow | { error: string }> {
  const sizeMiB = (size / MIB).toFixed(1);
  const handle = await observeFile(filePath, fs.open);
  try {
    const head = await readFileRange(handle, 0, 4096);
    if (detectEncoding(head) !== FileEncoding.Utf8) {
      return {
        error: `${filePath} is ${sizeMiB} MiB of UTF-16 text, too large to read by line; convert it to UTF-8 (for example with iconv) and read the copy`,
      };
    }

    let startLine = offset;
    let fileTotalLines: number | undefined;
    if (offset < 0) {
      ({ totalLines: fileTotalLines } = await scanLines(
        handle,
        size,
        -1,
        -1,
        abortSignal
      ));
      startLine = Math.max(0, fileTotalLines + offset);
    }
    // A Script Read shows no "of N total lines" reminder, and a lower bound
    // past the window still ends the selection at `startLine + limit`, so it
    // need not scan the rest of the file; nor need a Read whose negative
    // offset already counted the lines.
    const maxWindowBytes = programmaticExecution
      ? REPL_RESULT_MAX_BYTES
      : DIRECT_READ_WINDOW_MAX_BYTES;
    const scan = await scanLines(
      handle,
      size,
      startLine,
      startLine + limit,
      abortSignal,
      programmaticExecution || fileTotalLines !== undefined,
      maxWindowBytes
    );
    const { startByte, endByte } = scan;
    const totalLines = fileTotalLines ?? scan.totalLines;
    if (endByte - startByte > maxWindowBytes) {
      return {
        error: `Read of ${filePath} (${sizeMiB} MiB) would load over ${maxWindowBytes / MIB} MiB for the requested lines, the limit for a file this large; request fewer lines with offset and limit, or inspect very long lines with Execute (for example head -c or cut -c)`,
      };
    }
    if (startLine >= totalLines) {
      return {
        metadata: await decodeBufferWithMetadata(Buffer.alloc(0)),
        startLine,
        contentOffset: startLine,
        totalLines,
        contextCut: false,
      };
    }

    // One byte more than the context on each side, to tell whether the
    // context's first byte is the LF of a CRLF and whether its last byte ends
    // a character.
    const readFrom = Math.max(0, startByte - SCRUB_CONTEXT_BYTES - 1);
    const readTo = Math.min(size, endByte + SCRUB_CONTEXT_BYTES + 1);
    const bytes = await readFileRange(handle, readFrom, readTo - readFrom);
    const start = startByte - readFrom;
    // Cut the context on whole characters, so the window decodes as UTF-8,
    // and not between a CR and its LF, which would add a line.
    let from = Math.min(codePointStart(bytes, readFrom === 0 ? 0 : 1), start);
    if (
      from > 0 &&
      from < start &&
      bytes[from] === LF &&
      bytes[from - 1] === CR
    ) {
      from++;
    }
    const to = Math.max(
      codePointEnd(bytes, readTo === size ? bytes.length : bytes.length - 1),
      endByte - readFrom
    );
    let contextLines = 0;
    const before = forEachLineStart(bytes.subarray(from, start), () => {
      contextLines++;
      return false;
    });
    // A CR just before a line start is a lone CR, so a break.
    if (before.pendingCR) {
      contextLines++;
    }

    return {
      metadata: await decodeBufferWithMetadata(bytes.subarray(from, to)),
      startLine,
      contentOffset: startLine - contextLines,
      totalLines,
      contextCut: readFrom + from > 0,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Whether `text` leaves a private key block open: a BEGIN marker with no END
 * marker after it. The scrubber masks a block only when it sees both.
 */
function opensKeyBlock(text: string): boolean {
  let lastBegin = -1;
  for (const match of text.matchAll(PRIVATE_KEY_BEGIN)) {
    lastBegin = match.index;
  }
  return lastBegin > text.lastIndexOf('-----END');
}

/**
 * The edge of a range's scrub context: the line `SCRUB_CONTEXT_LINES` non-blank
 * lines away from `from`, stepping by `step`, as an index into `lines` (an
 * exclusive end when stepping forward). Blank lines do not count because the
 * secret patterns' `\s` also matches a line break, so a name and its value can
 * sit any number of blank lines apart (see secretScrubber/constants.ts); every
 * other part of a match (name, quote, operator, value) spans a few lines at
 * most.
 */
function scrubContextEdge(
  lines: readonly string[],
  from: number,
  step: 1 | -1
): number {
  let line = from;
  for (
    let counted = 0;
    counted < SCRUB_CONTEXT_LINES && line >= 0 && line < lines.length;
    line += step
  ) {
    if (/\S/.test(lines[line]!)) {
      counted++;
    }
  }
  return step === 1 ? line : line + 1;
}

/**
 * A program's Read returns the file whole and the per-call cap refuses any
 * result past it after the file has been read and scrubbed; this names the
 * file and the way around it instead.
 */
function oversizedScriptRead(
  filePath: string,
  bytes: number
): DraftToolFeedback<ToolResultContent> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.InvalidParameterLLMError,
    llmError: `Read of ${filePath} is ${formatBytes(bytes)}, over the ${REPL_RESULT_MAX_BYTES / MIB} MiB Script result limit; read it in slices with offset and limit`,
    userError: 'File too large for one Script Read',
  };
}

/**
 * What the model reads after a text read, in order: the range or outline
 * notice, then the redaction notice when scrubbing changed the text. A read
 * past the end selects no line and carries nothing; a selected blank line
 * still names its range, which is how the model tells the two apart.
 */
function readReminders(
  text: string,
  note: string | undefined,
  redacted: boolean
): string[] | undefined {
  const reminders = [
    ...(note === undefined ? [] : [note]),
    ...(redacted ? [formatSecretRedactionReminder()] : []),
  ];
  const selectedLine = text !== '' || note !== undefined;
  return selectedLine && reminders.length > 0 ? reminders : undefined;
}

// pdf.js (bundled by unpdf) rejects encrypted/password-protected PDFs with a
// PasswordException before any content is available. Detecting this lets the
// caller emit a clear error instead of an un-sendable document block that would
// poison the conversation on every subsequent turn.
function isPdfPasswordError(error: unknown): boolean {
  return error instanceof Error && error.name === 'PasswordException';
}

type PdfPageCountResult =
  | { status: 'ok'; pageCount: number }
  | { status: 'password-protected' }
  | { status: 'unreadable' };

type PdfTextResult =
  | { status: 'ok'; text: string }
  | { status: 'password-protected' }
  | { status: 'unreadable' };

async function getPdfPageCount(buffer: Buffer): Promise<PdfPageCountResult> {
  try {
    const { getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    return { status: 'ok', pageCount: pdf.numPages };
  } catch (error) {
    if (isPdfPasswordError(error)) {
      return { status: 'password-protected' };
    }
    logWarn('[Tool] PDF page count extraction failed', { cause: error });
    return { status: 'unreadable' };
  }
}

async function extractPdfText(buffer: Buffer): Promise<PdfTextResult> {
  try {
    const { getDocumentProxy, extractText } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const result = await extractText(pdf, { mergePages: true });
    const text = result.text.trim();
    return text ? { status: 'ok', text } : { status: 'unreadable' };
  } catch (error) {
    if (isPdfPasswordError(error)) {
      return { status: 'password-protected' };
    }
    logWarn('[Tool] PDF text extraction failed, will use raw content', {
      cause: error,
    });
    return { status: 'unreadable' };
  }
}

/**
 * Throws what `fs.readFile(filePath)` would throw, without buffering the
 * file: open and first-read errors, and, for a file at or past the buffer
 * limit, the ENOMEM Bun raises before allocating. The read takes no position,
 * as readFile's does not, so a pipe reads instead of failing with ESPIPE.
 */
async function failLikeReadFile(filePath: string, size: number): Promise<void> {
  if (size >= bufferConstants.MAX_LENGTH) {
    await fs.readFile(filePath);
    return;
  }
  const handle = await fs.open(filePath, 'r');
  try {
    await handle.read(Buffer.alloc(1), 0, 1);
  } finally {
    await handle.close();
  }
}

export class ReadCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ToolResultContent | ImageBlock,
  never,
  ReadCliParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: ReadCliParams
  ): AsyncGenerator<DraftToolFeedback<ToolResultContent | ImageBlock>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    // The schema's defaults are applied here, not by a parser: the executor
    // receives the model's raw arguments, and an absent range parameter is
    // itself a signal (see the outline gate below).
    const {
      file_path: filePath,
      line_numbers: includeLineNumbers = false,
      image_quality: imageQuality = 'default',
    } = parameters;
    // The schema accepts fractions; truncating selects the lines `slice` did.
    const offset = Math.trunc(parameters.offset ?? 1);
    const limit = Math.trunc(
      parameters.limit ??
        (dependencies.programmaticExecution
          ? Number.POSITIVE_INFINITY
          : DEFAULT_READ_LIMIT)
    );
    const zeroBasedOffset = offset > 0 ? offset - 1 : offset;

    if (!filePath) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'file_path is required and must be a string',
        userError: 'Invalid file path provided',
      };
      return;
    }

    // Validate that the path is absolute
    if (!path.isAbsolute(filePath)) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'file_path must be an absolute path, not a relative path',
        userError: 'File path must be absolute',
      };
      return;
    }

    // Validate limit parameter (offset can be negative to read from end)
    if (limit <= 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'limit must be a positive number',
        userError: 'Invalid limit parameter',
      };
      return;
    }

    const resolveFilePath = async (candidatePath: string): Promise<string> => {
      try {
        await observeFile(candidatePath, fs.access);
        return candidatePath;
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error as NodeJS.ErrnoException).code === 'ENOENT'
        ) {
          // macOS screenshots: replace space before AM/PM with non-breaking space
          const correctedPath = normalizeMacScreenshotPath(candidatePath);

          if (correctedPath !== candidatePath) {
            try {
              await observeFile(correctedPath, fs.access);
              return correctedPath;
            } catch {
              // Fall through to throw the original error
            }
          }
        }

        throw error;
      }
    };

    await getSpaceSyncService().refreshForRead([filePath]);

    try {
      const resolvedFilePath = await resolveFilePath(filePath);

      // Check file type
      const mimeType = mime.getType(resolvedFilePath);
      const isImage = mimeType?.startsWith('image/');
      const isPdf = SUPPORTED_PDF_TYPES.includes(
        mimeType as (typeof SUPPORTED_PDF_TYPES)[number]
      );

      // Special handling: treat SVG files as text, not images
      const isSvg = mimeType === 'image/svg+xml';
      const shouldProcessAsImage = isImage && !isSvg;
      const stats = await observeStat(resolvedFilePath);

      if (isPdf && mimeType) {
        // PDF handling: return as DocumentBlock for native provider support
        const buffer = await observeFile<Buffer>(resolvedFilePath, fs.readFile);
        const baseName = path.basename(resolvedFilePath);

        await trackReadFile(resolvedFilePath, dependencies.toolCallId, stats);

        // Encrypted PDFs cannot be sent to the model as a document block: the
        // provider rejects them, and the un-sendable block would otherwise stay
        // in history and re-fail every subsequent turn until the user clears it.
        const passwordProtectedError: DraftToolFeedback<ToolResultContent> = {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: `Cannot read PDF: ${baseName} is password-protected/encrypted, so it cannot be sent to the model. Ask the user for a decrypted/unprotected copy of the PDF.`,
          userError: 'PDF is password-protected',
        };

        if (stats.size <= MAX_PDF_SIZE_BYTES) {
          // Check page count — Anthropic limits PDFs to MAX_PDF_PAGES pages
          const pageCountResult = await getPdfPageCount(buffer);

          if (pageCountResult.status === 'password-protected') {
            yield passwordProtectedError;
            return;
          }

          const pageCount =
            pageCountResult.status === 'ok' ? pageCountResult.pageCount : null;

          const extracted = await extractPdfText(buffer);

          if (pageCount !== null && pageCount > MAX_PDF_PAGES) {
            // Too many pages for native PDF support — fall back to text extraction
            if (extracted.status === 'password-protected') {
              yield passwordProtectedError;
              return;
            }

            if (extracted.status === 'ok') {
              const header = `PDF file: ${baseName} (${pageCount} pages, exceeds ${MAX_PDF_PAGES}-page limit for native PDF support — showing extracted text)`;
              const { text: before, note } = truncateFileLines(
                `${header}\n\n${extracted.text}`,
                zeroBasedOffset,
                limit,
                { programmaticExecution: dependencies.programmaticExecution }
              );
              const scrubbed = scrubToolOutputForSession(before);

              yield {
                type: DraftToolFeedbackType.Result,
                isError: false,
                value: scrubbed,
                llmReminders: readReminders(
                  scrubbed,
                  note,
                  scrubbed !== before
                ),
              };
            } else {
              yield {
                type: DraftToolFeedbackType.Result,
                isError: true,
                errorType: ToolExecutionErrorType.ToolInternalError,
                llmError: `Failed to read PDF: ${baseName} has ${pageCount} pages which exceeds the ${MAX_PDF_PAGES}-page limit, and text extraction failed. The file may be scanned/image-based. Try asking the user to provide a shorter document or specific page ranges.`,
                userError: `PDF has ${pageCount} pages (max ${MAX_PDF_PAGES} for native support) and text extraction failed`,
              };
            }
          } else {
            // Small enough for native PDF support
            const blocks: Array<TextBlock | DocumentBlock> = [
              {
                type: MessageContentBlockType.Text,
                text: `PDF file: ${baseName} (${(stats.size / 1024).toFixed(1)} KB, ${Math.ceil((stats.size / 1024 / 1024) * 100) / 100} MB)`,
              },
              {
                type: MessageContentBlockType.Document,
                source: {
                  type: DocumentSourceType.Base64,
                  mediaType: 'application/pdf',
                  data: buffer.toString('base64'),
                  name: baseName,
                  ...(extracted.status === 'ok'
                    ? { parsedData: scrubToolOutputForSession(extracted.text) }
                    : {}),
                  path: resolvedFilePath,
                },
              },
            ];

            yield {
              type: DraftToolFeedbackType.Result,
              isError: false,
              value: blocks,
            };
          }
        } else {
          // Oversized PDF: fall back to text extraction
          const extracted = await extractPdfText(buffer);

          if (extracted.status === 'password-protected') {
            yield passwordProtectedError;
            return;
          }

          const sizeMB = (stats.size / (1024 * 1024)).toFixed(2);
          const limitMB = MAX_PDF_SIZE_BYTES / (1024 * 1024);

          if (extracted.status === 'ok') {
            const header = `PDF file: ${baseName} (${sizeMB}MB, exceeds ${limitMB}MB native limit — showing extracted text)`;
            const { text: before, note } = truncateFileLines(
              `${header}\n\n${extracted.text}`,
              zeroBasedOffset,
              limit,
              { programmaticExecution: dependencies.programmaticExecution }
            );
            const scrubbed = scrubToolOutputForSession(before);

            yield {
              type: DraftToolFeedbackType.Result,
              isError: false,
              value: scrubbed,
              llmReminders: readReminders(scrubbed, note, scrubbed !== before),
            };
          } else {
            yield {
              type: DraftToolFeedbackType.Result,
              isError: true,
              errorType: ToolExecutionErrorType.ToolInternalError,
              llmError: `Failed to read PDF: ${baseName} (${sizeMB}MB). Could not extract text from this file — it may be scanned/image-based or corrupted. Try converting it to text first using an external tool, or use a smaller PDF (under ${limitMB}MB) for native support.`,
              userError: `Failed to extract text from PDF (${sizeMB}MB)`,
            };
          }
        }
      } else if (shouldProcessAsImage && mimeType) {
        // A GIF reaches the model as its first frame in PNG: providers accept
        // still GIFs at best.
        if (!isDecodableImageMediaType(mimeType)) {
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.InvalidParameterLLMError,
            llmError: `Unsupported image type: ${mimeType}. Supported types: ${Object.values(DecodableImageMediaType).join(', ')}`,
            userError: 'Unsupported image format',
          };
          return;
        }

        // Validate size (5MB limit for Claude)
        if (stats.size > MAX_IMAGE_SIZE_BYTES) {
          await observeFile(resolvedFilePath, (target) =>
            failLikeReadFile(target, stats.size)
          );
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.InvalidParameterLLMError,
            llmError: `Image file exceeds ${MAX_IMAGE_SIZE_BYTES / (1024 * 1024)}MB size limit. File size: ${(stats.size / (1024 * 1024)).toFixed(2)}MB`,
            userError: `Image file too large (max ${MAX_IMAGE_SIZE_BYTES / (1024 * 1024)}MB)`,
          };
          return;
        }

        // Read image as buffer
        const buffer = await observeFile<Buffer>(resolvedFilePath, fs.readFile);

        // Track that this file has been read
        await trackReadFile(resolvedFilePath, dependencies.toolCallId, stats);

        // Compress image before sending to LLM
        const compressed = await compressImageForLLM(
          buffer,
          mimeType,
          imageQuality === 'high' ? HIGH_QUALITY_IMAGE_COMPRESSION : undefined
        );

        const mediaType = (compressed.contentType ||
          mimeType) as (typeof SUPPORTED_IMAGE_TYPES)[number];

        const imageBlock: ImageBlock = {
          type: MessageContentBlockType.Image,
          source: {
            type: 'base64',
            mediaType,
            data: compressed.buffer.toString('base64'),
          },
        };

        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          // Script's image() accepts one image block, so a nested Read returns
          // the block itself and `image(await tools.Read(...))` works directly.
          value: dependencies.programmaticExecution
            ? imageBlock
            : [
                {
                  type: MessageContentBlockType.Text,
                  text: `Image file: ${path.basename(resolvedFilePath)} (original size: ${(stats.size / 1024).toFixed(1)} KB). Image quality: ${imageQuality}`,
                },
                imageBlock,
              ],
        };
      } else {
        // A range parameter (either one: some models page with limit alone)
        // is a request for lines; a program searches and slices text, so it
        // gets the body. Line numbers are opt-in because they cost about two
        // tokens a line.
        const requestedRange =
          parameters.offset !== undefined || parameters.limit !== undefined;
        const { size } = stats;
        if (
          dependencies.programmaticExecution &&
          !requestedRange &&
          size > REPL_RESULT_MAX_BYTES
        ) {
          yield oversizedScriptRead(resolvedFilePath, size);
          return;
        }

        const lineWindow =
          size > LARGE_TEXT_FILE_BYTES
            ? await readLineWindow(
                resolvedFilePath,
                size,
                zeroBasedOffset,
                limit,
                dependencies.abortSignal,
                dependencies.programmaticExecution ?? false
              )
            : undefined;
        if (lineWindow && 'error' in lineWindow) {
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.InvalidParameterLLMError,
            llmError: lineWindow.error,
            userError: 'File too large to read these lines',
          };
          return;
        }

        // Regular text file handling
        // Use metadata-aware read: detects encoding from BOM, strips BOM,
        // normalizes CRLF to LF so the LLM always sees clean LF content.
        const readResult: Awaited<ReturnType<typeof readFileWithMetadata>> =
          lineWindow?.metadata ??
          (await readFileWithMetadata(resolvedFilePath));
        if (readResult.error) {
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.ToolInternalError,
            llmError: readResult.error,
            userError: 'Failed to read file',
          };
          return;
        }

        const content = readResult.content!;

        // Track that this file has been read with toolCallId
        await trackReadFile(resolvedFilePath, dependencies.toolCallId, stats);

        // An outline needs every line, so a file too large to load whole
        // opens at its first lines instead.
        const wantsOutline =
          !dependencies.programmaticExecution && !requestedRange && !lineWindow;
        // Secret matching over a whole large file takes seconds, so a range
        // scrubs only its lines plus context, enough for a credential split
        // across lines. A private key block can run past that context, so a
        // file small enough to load that contains one is scrubbed whole.
        let unscrubbed = content;
        let window: { contentOffset: number; totalLines: number } | undefined;
        let maskWhole = false;
        if (
          lineWindow ||
          (requestedRange && !content.includes('-----BEGIN '))
        ) {
          const lines = content.split('\n');
          const base = lineWindow?.contentOffset ?? 0;
          // -1 means the last line, as in truncateFileLines.
          const startLine =
            lineWindow?.startLine ??
            (zeroBasedOffset < 0
              ? Math.max(0, lines.length + zeroBasedOffset)
              : zeroBasedOffset);
          const first = Math.min(startLine - base, lines.length);
          const contentOffset = scrubContextEdge(lines, first - 1, -1);
          unscrubbed = lines
            .slice(contentOffset, scrubContextEdge(lines, first + limit, 1))
            .join('\n');
          window = {
            contentOffset: base + contentOffset,
            totalLines: lineWindow?.totalLines ?? lines.length,
          };
          // The scrubber cannot mask lines inside a private key block unless
          // it sees both markers, nor a value whose name lies before a blank
          // run longer than the context bytes, so those windows are masked.
          // A block opening after the requested lines does not affect them.
          maskWhole =
            lineWindow !== undefined &&
            (opensKeyBlock(lines.slice(0, first).join('\n')) ||
              (opensKeyBlock(lines.slice(first, first + limit).join('\n')) &&
                opensKeyBlock(unscrubbed)) ||
              (lineWindow.contextCut &&
                contentOffset === 0 &&
                !/\S/.test(lines[0] ?? '')));
        }
        // Scrubbed before windowing or numbering: a rule anchored to the
        // start of a line (docker-env) misses `12→ENV ...`. Masking keeps every
        // character and newline, so offsets and line counts are unchanged.
        const scrubbed = maskWhole
          ? unscrubbed.replace(/[^\n]/g, '*')
          : scrubToolOutputForSession(unscrubbed);
        const outline = wantsOutline
          ? outlineFileLines(scrubbed, resolvedFilePath)
          : null;
        const { text: value, note } =
          outline ??
          truncateFileLines(
            scrubbed,
            lineWindow?.startLine ?? zeroBasedOffset,
            limit,
            {
              includeLineNumbers,
              programmaticExecution: dependencies.programmaticExecution,
              ...window,
            }
          );
        const llmReminders = readReminders(
          value,
          note,
          scrubbed !== unscrubbed
        );
        // Sized as the per-call cap sizes a result, by the text the program
        // receives, so a program that asked for too much meets this guidance
        // and not the cap's refusal.
        if (dependencies.programmaticExecution) {
          const bytes = Buffer.byteLength(value);
          if (bytes > REPL_RESULT_MAX_BYTES) {
            yield oversizedScriptRead(resolvedFilePath, bytes);
            return;
          }
        }

        await queueDynamicContext({
          touchedDirs: [path.dirname(resolvedFilePath)],
          scopedAllowReadPaths: dependencies.sandboxScopedReadPaths,
        });

        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value,
          llmReminders,
          whole: `Read ${resolvedFilePath} with offset/limit`,
        };
      }
    } catch (error) {
      if (error instanceof ToolAbortError) {
        throw error;
      }
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `Error reading file: ${errorMessage}`,
        userError: 'Failed to read file',
      };
    }
  }
}
