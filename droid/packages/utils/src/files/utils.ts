import {
  DOCUMENT_EXTENSION_TO_MIME,
  MAX_DOCUMENT_FILE_SIZE,
  MAX_EXTRACTED_TEXT_BYTES,
  MAX_PDF_FILE_SIZE,
} from '@factory/common/documents';
import {
  ACCEPTED_IMAGE_TYPES,
  MAX_IMAGE_FILE_SIZE,
} from '@factory/common/images';
import {
  DocumentSourceType,
  type Base64ImageSource,
  type DocumentSource,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const CSV_MIME = 'text/csv';

interface CreateFileReferenceParams {
  file: File;
  location: 'in the session workspace' | 'on the local filesystem';
  mimeType: string;
  path: string;
}

const LOCAL_FILE_REFERENCE_PREFIX =
  'This attachment is a reference to a file on the local filesystem.\nPath: ';

export function createFileReference({
  file,
  location,
  mimeType,
  path,
}: CreateFileReferenceParams): DocumentSource {
  return {
    type: DocumentSourceType.Text,
    mediaType: 'text/plain',
    data: [
      `This attachment is a reference to a file ${location}.`,
      `Path: ${path}`,
      'Inspect the file directly at that path when its contents are needed.',
    ].join('\n'),
    name: file.name,
    mime: mimeType,
  };
}

/** Distinguishes serialized local-filesystem references from inline content and workspace references. */
export function isLocalFileReference(source: DocumentSource): boolean {
  return (
    source.type === DocumentSourceType.Text &&
    source.data.startsWith(LOCAL_FILE_REFERENCE_PREFIX)
  );
}

/**
 * Get the MIME type for a file.
 * Prefers the canonical MIME from our extension map when available, because
 * browsers can report non-standard types (e.g. "application/vnd.ms-excel"
 * instead of the OOXML type for .xlsx). Falls back to the browser-reported
 * type, then to extension-based lookup.
 */
export function getFileMimeType(file: File): string {
  const ext = `.${file.name.split('.').pop()?.toLowerCase()}`;
  const canonicalMime = DOCUMENT_EXTENSION_TO_MIME[ext];
  if (canonicalMime) return canonicalMime;
  if (file.type) return file.type;
  return '';
}

const VIDEO_FILE_EXTENSIONS = ['mp4', 'm4v', 'webm', 'mov', 'ogv'] as const;

const URL_WITH_AUTHORITY_PATTERN = /^(?:[a-z][a-z\d+.-]*:)?\/\//i;

function getUrlPathname(url: string): string {
  try {
    return new URL(url, 'https://base.invalid').pathname;
  } catch (error) {
    if (error instanceof TypeError) return url;
    throw error;
  }
}

/**
 * Whether a path or URL names a video a transcript or file preview can play.
 * A URL's query and fragment are not part of its file name. Video is a
 * client-side preview only: it is not a session artifact type, so the CLI
 * does not record it.
 */
export function isVideoFile(filePath: string): boolean {
  const lower = (
    URL_WITH_AUTHORITY_PATTERN.test(filePath)
      ? getUrlPathname(filePath)
      : filePath
  ).toLowerCase();
  return VIDEO_FILE_EXTENSIONS.some((ext) => lower.endsWith(`.${ext}`));
}

/**
 * Returns the maximum allowed size in bytes for the given attachment.
 * Images use the image cap; PDFs use a stricter cap so the daemon doesn't
 * have to fall back to text-only extraction at submit time; all other
 * documents use the document cap.
 *
 * Centralized here so the file-picker, drag-and-drop, and paste pipelines
 * all enforce the same limits.
 */
export function getMaxAttachmentSize(mimeType: string): number {
  if ((ACCEPTED_IMAGE_TYPES as readonly string[]).includes(mimeType)) {
    return MAX_IMAGE_FILE_SIZE;
  }
  if (mimeType === 'application/pdf') {
    return MAX_PDF_FILE_SIZE;
  }
  return MAX_DOCUMENT_FILE_SIZE;
}

/**
 * PDF magic bytes: `%PDF-` (0x25 0x50 0x44 0x46 0x2D).
 *
 * The browser-supplied MIME type and our extension fallback can both be
 * wrong (or hostile — a non-PDF renamed to .pdf), so we confirm the file
 * signature before treating it as `application/pdf`. This prevents
 * propagating non-PDF bytes as a PDF DocumentSource downstream.
 */
function hasPdfHeader(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d // -
  );
}

/** Lower-case hex SHA-256 of `bytes`. */
export async function sha256Hex(
  bytes: Uint8Array<ArrayBuffer>
): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

/** Base64 of raw bytes, encoded in chunks so a large file does not blow the call stack. */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** The raw bytes `uint8ArrayToBase64` encoded. */
export function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  // The native decoder is several times faster than the byte loop on a large
  // payload, such as an image decoded on the UI thread. Engines without it,
  // such as Node 22, take the loop. Both reject the same malformed input,
  // with a `SyntaxError` and an `InvalidCharacterError` respectively.
  if (typeof Uint8Array.fromBase64 === 'function') {
    return Uint8Array.fromBase64(base64);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function hasPdfSignature(file: File): Promise<boolean> {
  try {
    const headerBuffer = await file.slice(0, 5).arrayBuffer();
    return hasPdfHeader(new Uint8Array(headerBuffer));
  } catch (err) {
    logWarn(
      '[fileToDocumentSource] Could not read PDF header bytes; treating as non-PDF',
      { cause: err }
    );
    return false;
  }
}

/**
 * Converts an image file to Base64ImageSource format
 */
export async function fileToBase64(file: File): Promise<Base64ImageSource> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64String = reader.result as string;
      const base64Data = base64String.split(',')[1];
      if (base64Data === undefined) {
        reject(new MetaError('Invalid file data URL'));
        return;
      }
      resolve({
        type: 'base64',
        data: base64Data,
        mediaType: file.type as Base64ImageSource['mediaType'],
      });
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

/**
 * Reads a file as text string
 */
async function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(reader.result as string);
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsText(file);
  });
}

/**
 * Reads a file as base64 string (without data URL prefix)
 */
async function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const base64 = result.split(',')[1];
      if (base64 === undefined) {
        reject(new MetaError('Invalid file data URL'));
        return;
      }
      resolve(base64);
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

/**
 * Extracts text content from PDF bytes using unpdf, verifying the `%PDF-`
 * magic signature first. Lazy-loaded so callers that do not process PDFs
 * never initialize pdfjs.
 */
export async function extractPdfTextFromBytes(
  bytes: Uint8Array
): Promise<string> {
  if (!hasPdfHeader(bytes)) {
    throw new MetaError('Invalid PDF header');
  }
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(bytes);
  const result = await extractText(pdf, { mergePages: true });
  return result.text;
}

/**
 * Extracts text content from a PDF file using unpdf.
 * unpdf is lazy-loaded so a failure to initialize the lib does not prevent
 * the PDF from being attached as a Base64PDFSource (the model and daemon
 * can still consume the raw base64 data).
 */
async function extractTextFromPdf(file: File): Promise<string> {
  const arrayBuffer = await file.arrayBuffer();
  return extractPdfTextFromBytes(new Uint8Array(arrayBuffer));
}

/**
 * Extracts plain text from a DOCX file using mammoth (lazy-loaded)
 */
async function extractTextFromDocx(file: File): Promise<string> {
  const { extractRawText } = await import('mammoth');
  const arrayBuffer = await file.arrayBuffer();
  const result = await extractRawText({ arrayBuffer });
  return result.value;
}

/**
 * Returns true when the extracted text exceeds MAX_EXTRACTED_TEXT_BYTES.
 * Byte-accurate (not character count) because the limit exists to bound
 * serialized message payload size, and multi-byte characters inflate it.
 */
function isExtractedTextOverLimit(text: string): boolean {
  return new TextEncoder().encode(text).length > MAX_EXTRACTED_TEXT_BYTES;
}

/**
 * Converts a 2D array of cell values into a markdown table string
 */
export function arrayToMarkdownTable(rows: unknown[][]): string {
  const [headerRow] = rows;
  if (headerRow === undefined) return '';

  const header = headerRow.map((cell) => String(cell ?? ''));
  const separator = header.map(() => '---');
  const body = rows
    .slice(1)
    .map((row) => row.map((cell) => String(cell ?? '')));

  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${separator.join(' | ')} |`,
    ...body.map((row) => `| ${row.join(' | ')} |`),
  ];

  return lines.join('\n');
}

/**
 * Parses a spreadsheet (XLSX or CSV) into markdown tables using SheetJS (lazy-loaded).
 * All sheets are concatenated with sheet-name headers.
 */
async function extractTextFromSpreadsheet(file: File): Promise<string> {
  const XLSX = await import('xlsx');
  const arrayBuffer = await file.arrayBuffer();
  const workbook = XLSX.read(arrayBuffer, { type: 'array' });

  const sections = workbook.SheetNames.map((name) => {
    const sheet = workbook.Sheets[name];
    if (sheet === undefined) return '';
    const rows: unknown[][] = XLSX.utils.sheet_to_json(sheet, { header: 1 });
    if (rows.length === 0) return '';
    const table = arrayToMarkdownTable(rows);
    return workbook.SheetNames.length > 1 ? `## ${name}\n\n${table}` : table;
  }).filter(Boolean);

  return sections.join('\n\n');
}

/**
 * Converts a file to DocumentSource format.
 * For PDFs, the file is parsed to extract text content.
 * For DOCX files, text is extracted using mammoth.
 * For XLSX/CSV files, content is converted to markdown tables.
 * For other text files, the content is read directly.
 */
export async function fileToDocumentSource(
  file: File
): Promise<DocumentSource> {
  const mimeType = getFileMimeType(file);

  if (mimeType === 'application/pdf') {
    // Defense in depth: confirm the file actually starts with `%PDF-`
    // before treating it as a PDF. Browsers infer MIME from extension and
    // a renamed `.pdf` would otherwise be packaged as a PDF DocumentSource
    // and confuse downstream parsers/renderers.
    if (!(await hasPdfSignature(file))) {
      throw new MetaError(
        'File does not appear to be a valid PDF (missing %PDF- header)'
      );
    }
    // Match CLI behavior: always accept the PDF as long as we can base64
    // encode it. Text extraction is best-effort -- scanned/image-only PDFs
    // and unpdf init failures still yield a valid Base64PDFSource that the
    // daemon and model can consume natively.
    const base64Data = await readFileAsBase64(file);
    let parsedData: string | undefined;
    try {
      const parsedText = await extractTextFromPdf(file);
      const trimmed = parsedText.trim();
      // parsedData is best-effort supplementary text next to the native
      // base64 PDF, so an oversized extraction is dropped rather than
      // rejecting the attachment outright.
      if (trimmed.length > 0 && isExtractedTextOverLimit(parsedText)) {
        logWarn(
          '[fileToDocumentSource] PDF parsed text exceeds size limit; sending without parsedData'
        );
      } else {
        parsedData = trimmed.length > 0 ? parsedText : undefined;
      }
    } catch (err) {
      logWarn(
        '[fileToDocumentSource] PDF text extraction failed; sending without parsedData',
        { cause: err }
      );
    }

    return {
      type: DocumentSourceType.Base64,
      mediaType: 'application/pdf',
      name: file.name,
      data: base64Data,
      parsedData,
    };
  }

  if (mimeType === DOCX_MIME) {
    const textContent = await extractTextFromDocx(file);

    if (!textContent.trim()) {
      throw new MetaError('No readable text found in document');
    }

    if (isExtractedTextOverLimit(textContent)) {
      throw new MetaError('File contains too much data to attach.');
    }

    return {
      type: DocumentSourceType.Text,
      mediaType: 'text/plain',
      name: file.name,
      data: textContent,
      mime: DOCX_MIME,
    };
  }

  if (mimeType === XLSX_MIME || mimeType === CSV_MIME) {
    const textContent = await extractTextFromSpreadsheet(file);

    if (!textContent.trim()) {
      throw new MetaError('No readable data found in spreadsheet');
    }

    if (isExtractedTextOverLimit(textContent)) {
      throw new MetaError('File contains too much data to attach.');
    }

    return {
      type: DocumentSourceType.Text,
      mediaType: 'text/plain',
      name: file.name,
      data: textContent,
      mime: mimeType,
    };
  }

  // Text file - read content directly
  const textContent = await readFileAsText(file);

  if (isExtractedTextOverLimit(textContent)) {
    throw new MetaError('File contains too much data to attach.');
  }

  return {
    type: DocumentSourceType.Text,
    mediaType: 'text/plain',
    name: file.name,
    data: textContent,
    mime: mimeType,
  };
}
