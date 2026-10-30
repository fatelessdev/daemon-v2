import { logWarn } from '@factory/logging';

import {
  SEGMENT_TYPE,
  VISUALIZATION_TAG_CLOSE,
  VISUALIZATION_TAG_OPEN,
} from './constants';
import { jsonRenderSpecSchema } from './schemas';
import { decodeHtmlEntities } from '../text/markdown';

import type {
  CanonicalizeJsonRenderTagsResult,
  ContentSegment,
  JsonRenderSpec,
} from './types';

const TAG_OPEN = '<json-render>';
const TAG_CLOSE = '</json-render>';

/**
 * Heuristic: does the inner content of a tag pair look like a JSON object
 * (as opposed to natural-language text that happens to mention the tag)?
 * We trim and check for a leading '{' — LLM-generated specs always start
 * with an object literal, while backtick-quoted tag references or
 * descriptions like "this" or "not valid json" never do.
 */
function looksLikeJsonSpec(inner: string): boolean {
  return inner.trimStart().startsWith('{');
}

/**
 * Attempt to repair truncated JSON by appending missing closing braces/brackets.
 * LLMs sometimes omit trailing delimiters when the output is long.
 */
function repairTruncatedJson(str: string): string {
  const stack: Array<'{' | '['> = [];
  let inString = false;
  let escape = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    const top = stack[stack.length - 1];
    if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' && top === '{') stack.pop();
    else if (ch === ']' && top === '[') stack.pop();
  }

  let out = str;
  while (stack.length > 0) {
    out += stack.pop() === '{' ? '}' : ']';
  }
  return out;
}

function tryParseJson(
  str: string,
  { logFailure }: { logFailure: boolean }
): { parsed: unknown } | { error: unknown } {
  try {
    return { parsed: JSON.parse(str) };
  } catch (err) {
    if (logFailure) {
      logWarn('Failed to parse JSON render spec', { cause: err });
    }
    return { error: err };
  }
}

function tryParseSpec(
  jsonStr: string,
  { logParseFailures = true }: { logParseFailures?: boolean } = {}
): JsonRenderSpec | null {
  const trimmed = jsonStr.trim();
  const attempts = [
    trimmed,
    // LLMs may insert literal newlines inside JSON string values.
    trimmed.replace(/\n/g, ' '),
  ];
  const candidates = attempts.flatMap((attempt) => [
    attempt,
    repairTruncatedJson(attempt),
  ]);

  for (const [index, candidate] of candidates.entries()) {
    const result = tryParseJson(candidate, {
      logFailure: logParseFailures && index === candidates.length - 1,
    });
    if ('error' in result) continue;

    const parsed = jsonRenderSpecSchema.safeParse(result.parsed);
    if (parsed.success) return parsed.data;
  }

  return null;
}

function tryParseSpecQuietly(jsonStr: string): JsonRenderSpec | null {
  return tryParseSpec(jsonStr, { logParseFailures: false });
}

function parseRegionSpec(
  inner: string,
  { logParseFailures }: { logParseFailures: boolean }
): JsonRenderSpec | null | undefined {
  if (!looksLikeJsonSpec(inner)) return undefined;
  return logParseFailures ? tryParseSpec(inner) : tryParseSpecQuietly(inner);
}

function isJsonRenderRegion(
  spec: JsonRenderSpec | null | undefined
): spec is JsonRenderSpec | null {
  return spec !== undefined;
}

/**
 * Find all <json-render>...</json-render> regions in the content.
 * Returns both successfully-parsed specs (spec !== null) and regions that
 * look like intended spec blocks but failed to parse (spec === null).
 * False positives (e.g. backtick-quoted tag mentions with non-JSON inner
 * content) are still skipped.
 */
function findJsonRenderRegions(
  content: string,
  { logParseFailures = true }: { logParseFailures?: boolean } = {}
): Array<{ start: number; end: number; spec: JsonRenderSpec | null }> {
  const regions: Array<{
    start: number;
    end: number;
    spec: JsonRenderSpec | null;
  }> = [];
  let searchFrom = 0;

  while (searchFrom < content.length) {
    const openIdx = content.indexOf(TAG_OPEN, searchFrom);
    if (openIdx === -1) break;

    const closeIdx = content.indexOf(TAG_CLOSE, openIdx + TAG_OPEN.length);
    if (closeIdx === -1) break;

    const inner = content.slice(openIdx + TAG_OPEN.length, closeIdx);
    const spec = parseRegionSpec(inner, { logParseFailures });

    if (spec) {
      regions.push({
        start: openIdx,
        end: closeIdx + TAG_CLOSE.length,
        spec,
      });
      searchFrom = closeIdx + TAG_CLOSE.length;
    } else if (isJsonRenderRegion(spec)) {
      // The inner content looks like an attempted JSON spec that failed
      // validation — claim the region so it doesn't leak as raw text.
      regions.push({
        start: openIdx,
        end: closeIdx + TAG_CLOSE.length,
        spec: null,
      });
      searchFrom = closeIdx + TAG_CLOSE.length;
    } else {
      searchFrom = openIdx + TAG_OPEN.length;
    }
  }

  return regions;
}

interface VisualizationRegion {
  start: number;
  end: number;
  /** Undefined while the closing tag has not arrived. */
  html: string | undefined;
  /** The inner HTML received so far. */
  partialHtml: string;
}

/**
 * A real visualization body is an HTML fragment, so after trimming it is
 * empty (still streaming) or starts with `<`. Prose that mentions the tag,
 * such as a backtick-quoted reference, never does.
 */
function looksLikeVisualizationBody(inner: string): boolean {
  const trimmed = inner.trimStart();
  return trimmed.length === 0 || trimmed.startsWith('<');
}

const CODE_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

interface CodeFence {
  char: string;
  length: number;
  info: string;
}

function readCodeFence(line: string): CodeFence | undefined {
  const match = CODE_FENCE_PATTERN.exec(line);
  const run = match?.[1];
  const info = match?.[2] ?? '';
  if (run === undefined) return undefined;
  // A backtick fence's info string cannot itself contain backticks.
  if (run.startsWith('`') && info.includes('`')) return undefined;
  return { char: run.charAt(0), length: run.length, info };
}

/**
 * The end of the Markdown fenced code block containing `index`, scanning
 * lines from `from`, or undefined when `index` is outside every fence. An
 * unclosed fence runs to the end of the content, as in CommonMark.
 */
function fencedCodeBlockEnd(
  content: string,
  from: number,
  index: number
): number | undefined {
  let lineStart = from;
  if (lineStart > 0 && content[lineStart - 1] !== '\n') {
    const newline = content.indexOf('\n', lineStart);
    if (newline === -1 || newline >= index) return undefined;
    lineStart = newline + 1;
  }

  let open: CodeFence | undefined;
  while (open !== undefined || lineStart <= index) {
    const newline = content.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? content.length : newline;
    const fence = readCodeFence(content.slice(lineStart, lineEnd));
    if (open === undefined) {
      open = fence;
    } else if (
      fence !== undefined &&
      fence.char === open.char &&
      fence.length >= open.length &&
      fence.info.trim() === ''
    ) {
      if (lineStart > index) return lineEnd;
      open = undefined;
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }

  return open === undefined ? undefined : content.length;
}

/**
 * Find every <droid-visualization>...</droid-visualization> region. An opened
 * tag with no closing tag claims the rest of the content as a pending region
 * so partial HTML never leaks into the transcript as text. Tags inside a
 * Markdown code fence are example code and stay part of the text.
 */
function findVisualizationRegions(content: string): VisualizationRegion[] {
  const regions: VisualizationRegion[] = [];
  let searchFrom = 0;

  while (searchFrom < content.length) {
    const openIdx = content.indexOf(VISUALIZATION_TAG_OPEN, searchFrom);
    if (openIdx === -1) break;

    const fenceEnd = fencedCodeBlockEnd(content, searchFrom, openIdx);
    if (fenceEnd !== undefined) {
      searchFrom = fenceEnd;
      continue;
    }

    const innerStart = openIdx + VISUALIZATION_TAG_OPEN.length;
    const closeIdx = content.indexOf(VISUALIZATION_TAG_CLOSE, innerStart);
    const inner =
      closeIdx === -1
        ? content.slice(innerStart)
        : content.slice(innerStart, closeIdx);

    if (!looksLikeVisualizationBody(inner)) {
      searchFrom = innerStart;
      continue;
    }

    if (closeIdx === -1) {
      regions.push({
        start: openIdx,
        end: content.length,
        html: undefined,
        partialHtml: inner,
      });
      break;
    }

    const end = closeIdx + VISUALIZATION_TAG_CLOSE.length;
    regions.push({
      start: openIdx,
      end,
      html: inner.trim(),
      partialHtml: inner,
    });
    searchFrom = end;
  }

  return regions;
}

/**
 * Sorts regions by position and drops any that overlap an earlier one, so a
 * region owns every tag written inside it (a json-render tag in a fragment,
 * or a visualization tag in a json-render string value).
 */
function keepOutermostRegions<T extends { start: number; end: number }>(
  regions: readonly T[]
): T[] {
  const kept: T[] = [];
  for (const region of [...regions].sort((a, b) => a.start - b.start)) {
    const previous = kept.at(-1);
    if (previous !== undefined && region.start < previous.end) continue;
    kept.push(region);
  }
  return kept;
}

/**
 * Parse assistant message content, splitting on <json-render> and
 * <droid-visualization> tags. Returns text segments, parsed json-render specs,
 * and visualization fragments in document order. A tag nested inside another
 * region belongs to that region and is not parsed separately.
 * Gracefully skips false positives (e.g. backtick-quoted tag mentions).
 */
export function parseJsonRenderTags(content: string): ContentSegment[] {
  const visualizationRegions = content.includes(VISUALIZATION_TAG_OPEN)
    ? findVisualizationRegions(content)
    : [];
  const regions = keepOutermostRegions<{
    start: number;
    end: number;
    segment: ContentSegment;
  }>([
    ...findJsonRenderRegions(content).map((region) => ({
      start: region.start,
      end: region.end,
      segment: region.spec
        ? { type: SEGMENT_TYPE.JSON_RENDER, spec: region.spec }
        : { type: SEGMENT_TYPE.JSON_RENDER_ERROR },
    })),
    ...visualizationRegions.map((region) => ({
      start: region.start,
      end: region.end,
      segment:
        region.html === undefined
          ? {
              type: SEGMENT_TYPE.VISUALIZATION_PENDING,
              partialHtml: region.partialHtml,
            }
          : { type: SEGMENT_TYPE.VISUALIZATION, html: region.html },
    })),
  ]);

  if (regions.length === 0) {
    return content.length > 0 ? [{ type: SEGMENT_TYPE.TEXT, content }] : [];
  }

  const segments: ContentSegment[] = [];
  let cursor = 0;

  for (const region of regions) {
    if (region.start > cursor) {
      const textBefore = content.slice(cursor, region.start);
      if (textBefore.trim().length > 0) {
        segments.push({ type: SEGMENT_TYPE.TEXT, content: textBefore });
      }
    }

    segments.push(region.segment);
    cursor = region.end;
  }

  if (cursor < content.length) {
    const remaining = content.slice(cursor);
    if (remaining.trim().length > 0) {
      segments.push({ type: SEGMENT_TYPE.TEXT, content: remaining });
    }
  }

  return segments;
}

/**
 * Check if a string contains any valid <json-render> blocks.
 * More accurate than a simple substring check - verifies that at least
 * one tag pair contains parseable JSON with the expected spec structure.
 */
export function hasJsonRenderTags(content: string): boolean {
  if (!content.includes(TAG_OPEN)) return false;
  return findJsonRenderRegions(content, { logParseFailures: false }).length > 0;
}

/**
 * Check if a string contains a <droid-visualization> region, including one
 * still streaming without its closing tag.
 */
export function hasVisualizationTags(content: string): boolean {
  if (!content.includes(VISUALIZATION_TAG_OPEN)) return false;
  return findVisualizationRegions(content).length > 0;
}

/**
 * Removes every <droid-visualization> region, including one still streaming,
 * so copied text keeps the prose around a visualization without its HTML.
 * Text on either side of a removed region is rejoined as separate paragraphs.
 */
export function stripVisualizationTags(content: string): string {
  if (!content.includes(VISUALIZATION_TAG_OPEN)) return content;
  const visualizationRegions = findVisualizationRegions(content);
  if (visualizationRegions.length === 0) return content;

  const regions = keepOutermostRegions([
    ...(content.includes(TAG_OPEN)
      ? findJsonRenderRegions(content, { logParseFailures: false })
      : []
    ).map(({ start, end }) => ({ start, end, visualization: false })),
    ...visualizationRegions.map(({ start, end }) => ({
      start,
      end,
      visualization: true,
    })),
  ]).filter((region) => region.visualization);
  if (regions.length === 0) return content;

  const pieces: string[] = [];
  let cursor = 0;
  for (const region of regions) {
    pieces.push(content.slice(cursor, region.start));
    cursor = region.end;
  }
  pieces.push(content.slice(cursor));

  const lastIndex = pieces.length - 1;
  return pieces
    .map((piece, index) => {
      const trimmedStart = index > 0 ? piece.trimStart() : piece;
      return index < lastIndex ? trimmedStart.trimEnd() : trimmedStart;
    })
    .filter((piece) => piece.trim().length > 0)
    .join('\n\n');
}

const VISUALIZATION_TITLE_PATTERN =
  /<([a-z][a-z0-9]*)\b[^>]*\bclass\s*=\s*["'][^"']*\bvis-title\b[^"']*["'][^>]*>([\s\S]*?)<\/\1\s*>/i;

/**
 * The plain text of a visualization fragment's first `vis-title` element,
 * once its closing tag has arrived, so a partly streamed title is never shown.
 * Parsed without a DOM so the terminal can read it too.
 */
export function readVisualizationTitle(html: string): string | undefined {
  const markup = VISUALIZATION_TITLE_PATTERN.exec(html)?.[2];
  if (markup === undefined) return undefined;
  const title = decodeHtmlEntities(markup.replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
  return title || undefined;
}

/**
 * Rewrite every parseable <json-render> region so its inner content is the
 * canonical `JSON.stringify` of the validated spec. Applying this once when a
 * message finishes streaming means downstream renderers never depend on the
 * fragile repair heuristics again: a spec that parses here parses forever.
 * Unrecoverable regions are left byte-identical. Returns the original string
 * reference when nothing changed.
 */
export function canonicalizeJsonRenderTags(
  content: string
): CanonicalizeJsonRenderTagsResult {
  if (!content.includes(TAG_OPEN)) {
    return { content, canonicalizedCount: 0, failedCount: 0 };
  }

  // Visualization fragments are persisted byte-for-byte; a json-render tag
  // inside one is fragment text, not a spec to rewrite.
  const visualizationRegions = content.includes(VISUALIZATION_TAG_OPEN)
    ? findVisualizationRegions(content)
    : [];
  const regions = keepOutermostRegions([
    ...findJsonRenderRegions(content, { logParseFailures: false }),
    ...visualizationRegions.map(({ start, end }) => ({
      start,
      end,
      spec: undefined,
    })),
  ]).filter((region) => region.spec !== undefined);
  let canonicalizedCount = 0;
  let failedCount = 0;
  const parts: string[] = [];
  let cursor = 0;

  for (const region of regions) {
    if (!region.spec) {
      failedCount++;
      continue;
    }

    const canonicalInner = JSON.stringify(region.spec);
    const currentInner = content.slice(
      region.start + TAG_OPEN.length,
      region.end - TAG_CLOSE.length
    );
    if (currentInner === canonicalInner) {
      continue;
    }

    canonicalizedCount++;
    parts.push(content.slice(cursor, region.start));
    parts.push(TAG_OPEN, canonicalInner, TAG_CLOSE);
    cursor = region.end;
  }

  if (canonicalizedCount === 0) {
    return { content, canonicalizedCount, failedCount };
  }

  parts.push(content.slice(cursor));
  return { content: parts.join(''), canonicalizedCount, failedCount };
}
