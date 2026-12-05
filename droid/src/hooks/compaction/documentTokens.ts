import { inflateSync } from 'node:zlib';

import { MAX_PDF_PAGES } from '@factory/droid-core/tools/definitions/cli/constants';
import {
  DocumentBlock,
  DocumentSourceType,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { estimateTextTokens } from '@factory/utils/llm';

import { modelSupportsPDFs } from '@/models/config';

// Native PDF token cost is driven by extracted text and rendered pages, not
// the base64 request encoding. The repository's attachment calibration puts a
// 3 MiB, 30-40 page PDF at roughly 90K-180K tokens, so use the conservative
// end of that range when parsed text is unavailable.
const APPROX_NATIVE_PDF_BYTES_PER_TOKEN = 18;
const APPROX_NATIVE_PDF_TOKENS_PER_PAGE = 4500;
const MAX_PDF_OBJECT_STREAM_BYTES = 4 * 1024 * 1024;
const nativePdfPageCountCache = new WeakMap<DocumentBlock, number>();

function base64DecodedLength(data: string): number {
  const paddingBytes = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - paddingBytes);
}

/**
 * Page count from the PDF objects visible in `decoded`: individual page
 * objects, or the page tree's `/Count` when the pages themselves are elsewhere.
 */
function estimatePdfPageCountFromObjects(decoded: string): number {
  const pageObjects = decoded.match(/\/Type\s*\/Page(?!s)\b/g)?.length ?? 0;
  let pageTreeCount = 0;
  for (const match of decoded.matchAll(/\/Count\s+(\d+)/g)) {
    pageTreeCount = Math.max(pageTreeCount, Number(match[1]));
  }
  return Math.max(pageObjects, pageTreeCount);
}

/**
 * Page count from the compressed object streams in `decoded`. The scan
 * passes over the file once: a message carries whatever file its sender
 * made, and reading on from every `<<`, or from every stream dictionary to
 * an `endstream` they share, takes time quadratic in the file's size.
 */
function estimatePdfPageCountFromObjectStreams(decoded: string): number {
  let pageCount = 0;
  let remainingObjectStreamBytes = MAX_PDF_OBJECT_STREAM_BYTES;
  const streamKeyword = />>\s*stream\r?\n/y;
  let position = 0;
  for (
    let dictionaryStart = decoded.indexOf('<<');
    dictionaryStart >= 0;
    dictionaryStart = decoded.indexOf('<<', position)
  ) {
    // A stream's dictionary ends at the first `>>`, so when no stream
    // follows that `>>`, none follows any `<<` before it either.
    const dictionaryEnd = decoded.indexOf('>>', dictionaryStart + 2);
    if (dictionaryEnd < 0) break;
    streamKeyword.lastIndex = dictionaryEnd;
    const keyword = streamKeyword.exec(decoded);
    if (!keyword) {
      position = dictionaryEnd + 2;
      continue;
    }
    const streamStart = dictionaryEnd + keyword[0].length;
    position = streamStart;
    const dictionary = decoded.slice(dictionaryStart, dictionaryEnd);
    if (
      !/\/Type\s*\/ObjStm\b/.test(dictionary) ||
      !/\/FlateDecode\b/.test(dictionary)
    ) {
      continue;
    }
    const streamEnd = decoded.indexOf('endstream', streamStart);
    // No stream after this one ends either.
    if (streamEnd < 0) break;
    position = streamEnd;
    if (remainingObjectStreamBytes === 0) return MAX_PDF_PAGES;
    try {
      const inflated = inflateSync(
        Buffer.from(decoded.slice(streamStart, streamEnd), 'latin1'),
        { maxOutputLength: remainingObjectStreamBytes }
      ).toString('latin1');
      remainingObjectStreamBytes -= inflated.length;
      pageCount = Math.max(
        pageCount,
        estimatePdfPageCountFromObjects(inflated)
      );
      if (pageCount >= MAX_PDF_PAGES) return MAX_PDF_PAGES;
    } catch {
      // A valid but unsupported or oversized object stream may hide every
      // page object. Fall back to the provider page cap rather than undercount.
      return MAX_PDF_PAGES;
    }
  }
  return pageCount;
}

/**
 * Page count of a native PDF, capped at the provider page limit. Page objects
 * may live inside compressed object streams, which are inflated up to a byte
 * cap; a stream that cannot be read is assumed to hide the maximum.
 */
function estimateNativePdfPageCount(document: DocumentBlock): number {
  const cached = nativePdfPageCountCache.get(document);
  if (cached !== undefined) return cached;

  const decoded = Buffer.from(document.source.data, 'base64').toString(
    'latin1'
  );
  let pageCount = estimatePdfPageCountFromObjects(decoded);
  if (pageCount < MAX_PDF_PAGES) {
    pageCount = Math.max(
      pageCount,
      estimatePdfPageCountFromObjectStreams(decoded)
    );
  }
  pageCount = Math.min(MAX_PDF_PAGES, pageCount);
  nativePdfPageCountCache.set(document, pageCount);
  return pageCount;
}

/**
 * Tokens of a document's text alone: the file for a text document, the
 * extracted text for a PDF. A lower bound for every model, since native PDF
 * input also renders pages.
 */
export function estimateDocumentTextTokens(document: DocumentBlock): number {
  const { source } = document;
  const text =
    source.type === DocumentSourceType.Text
      ? source.data
      : (source.parsedData ?? '');
  return estimateTextTokens(text) + estimateTextTokens(source.name ?? '');
}

/**
 * Tokens a document block costs the model. Text documents and PDFs sent to a
 * model without native PDF support cost their (extracted) text; native PDFs
 * cost the larger of their rendered content, rendered pages, and extracted
 * text. `modelId` is the registry model whose capabilities apply, when known.
 */
export function estimateDocumentTokens(
  document: DocumentBlock,
  modelId: string | undefined
): number {
  const { source } = document;
  if (
    source.type === DocumentSourceType.Text ||
    (modelId && !modelSupportsPDFs(modelId))
  ) {
    return estimateDocumentTextTokens(document);
  }
  const metadataTokens = estimateTextTokens(source.name ?? '');

  const renderedContentTokens = Math.ceil(
    base64DecodedLength(source.data) / APPROX_NATIVE_PDF_BYTES_PER_TOKEN
  );
  const renderedPageTokens =
    estimateNativePdfPageCount(document) * APPROX_NATIVE_PDF_TOKENS_PER_PAGE;
  const extractedTextTokens = source.parsedData
    ? estimateTextTokens(source.parsedData)
    : 0;
  return (
    Math.max(renderedContentTokens, renderedPageTokens, extractedTextTokens) +
    metadataTokens
  );
}
