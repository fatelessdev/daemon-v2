import { logWarn } from '@factory/logging';

import { decodeHtmlEntities } from '../text/markdown';
import {
  JSON_RENDER_TAG_CLOSE,
  JSON_RENDER_TAG_OPEN,
  SEGMENT_TYPE,
  VISUALIZATION_TAG_OPEN,
} from './constants';
import { jsonRenderSpecSchema } from './schemas';
import {
  findRegionsOutsideCode,
  readVisualizationRegion,
} from './visualizationRegions';

import type {
  CanonicalizeJsonRenderTagsResult,
  ContentSegment,
  JsonRenderSpec,
  SourceRange,
} from './types';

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

type RichRenderSegment = Exclude<
  ContentSegment,
  { type: typeof SEGMENT_TYPE.TEXT }
>;

/**
 * The region of the tag that opens at `start`, or undefined when the tag is
 * prose that mentions it. A <json-render> region holds JSON, its spec or
 * null when it does not parse. A <droid-visualization> region holds HTML;
 * one with no closing tag yet claims the rest of the content, so partial
 * HTML never shows as text.
 */
function readRichRenderRegion(
  content: string,
  start: number,
  logParseFailures: boolean
): (SourceRange & { segment: RichRenderSegment }) | undefined {
  if (content.startsWith(JSON_RENDER_TAG_OPEN, start)) {
    const innerStart = start + JSON_RENDER_TAG_OPEN.length;
    const closeIdx = content.indexOf(JSON_RENDER_TAG_CLOSE, innerStart);
    if (closeIdx === -1) return undefined;
    const spec = parseRegionSpec(content.slice(innerStart, closeIdx), {
      logParseFailures,
    });
    if (spec === undefined) return undefined;
    return {
      start,
      end: closeIdx + JSON_RENDER_TAG_CLOSE.length,
      // A spec that failed validation still claims its region, so the
      // attempted JSON doesn't leak as raw text.
      segment: spec
        ? { type: SEGMENT_TYPE.JSON_RENDER, spec }
        : { type: SEGMENT_TYPE.JSON_RENDER_ERROR },
    };
  }

  const region = readVisualizationRegion(content, start);
  if (region === undefined) return undefined;
  return {
    start,
    end: region.end,
    segment:
      region.html === undefined
        ? {
            type: SEGMENT_TYPE.VISUALIZATION_PENDING,
            partialHtml: region.partialHtml,
          }
        : { type: SEGMENT_TYPE.VISUALIZATION, html: region.html },
  };
}

/**
 * The <json-render> and <droid-visualization> regions of assistant message
 * content, in document order, each with the segment it renders as. A tag
 * inside a region belongs to that region, and a tag in a Markdown code
 * fence or code span is example code, part of the text.
 */
export function findRichRenderRegions(
  content: string,
  { logParseFailures = true }: { logParseFailures?: boolean } = {}
): Array<SourceRange & { segment: RichRenderSegment }> {
  return findRegionsOutsideCode(
    content,
    [JSON_RENDER_TAG_OPEN, VISUALIZATION_TAG_OPEN],
    (start) => readRichRenderRegion(content, start, logParseFailures)
  );
}

/**
 * Parse assistant message content, splitting on <json-render> and
 * <droid-visualization> tags. Returns text segments, parsed json-render specs,
 * and visualization fragments in document order. A tag nested inside another
 * region belongs to that region and is not parsed separately.
 * Gracefully skips false positives (e.g. backtick-quoted tag mentions).
 */
export function parseJsonRenderTags(content: string): ContentSegment[] {
  const regions = findRichRenderRegions(content);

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
  if (!content.includes(JSON_RENDER_TAG_OPEN)) return false;
  return findRichRenderRegions(content, { logParseFailures: false }).some(
    ({ segment }) =>
      segment.type === SEGMENT_TYPE.JSON_RENDER ||
      segment.type === SEGMENT_TYPE.JSON_RENDER_ERROR
  );
}

function isVisualizationSegment(segment: RichRenderSegment): boolean {
  return (
    segment.type === SEGMENT_TYPE.VISUALIZATION ||
    segment.type === SEGMENT_TYPE.VISUALIZATION_PENDING
  );
}

/**
 * Check if a string contains a <droid-visualization> region, including one
 * still streaming without its closing tag.
 */
export function hasVisualizationTags(content: string): boolean {
  if (!content.includes(VISUALIZATION_TAG_OPEN)) return false;
  return findRichRenderRegions(content, { logParseFailures: false }).some(
    ({ segment }) => isVisualizationSegment(segment)
  );
}

/**
 * Removes every <droid-visualization> region, including one still streaming,
 * so copied text keeps the prose around a visualization without its HTML.
 * Text on either side of a removed region is rejoined as separate paragraphs.
 */
export function stripVisualizationTags(content: string): string {
  if (!content.includes(VISUALIZATION_TAG_OPEN)) return content;
  const regions = findRichRenderRegions(content, {
    logParseFailures: false,
  }).filter(({ segment }) => isVisualizationSegment(segment));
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
  const title = decodeHtmlEntities(markup.replace(/<[^<>]*>/g, ''))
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
  if (!content.includes(JSON_RENDER_TAG_OPEN)) {
    return { content, canonicalizedCount: 0, failedCount: 0 };
  }

  // Visualization fragments and code are persisted byte-for-byte; a
  // json-render tag inside either is text, not a spec to rewrite.
  let canonicalizedCount = 0;
  let failedCount = 0;
  const parts: string[] = [];
  let cursor = 0;

  for (const region of findRichRenderRegions(content, {
    logParseFailures: false,
  })) {
    if (region.segment.type === SEGMENT_TYPE.JSON_RENDER_ERROR) {
      failedCount++;
      continue;
    }
    if (region.segment.type !== SEGMENT_TYPE.JSON_RENDER) continue;

    const canonicalInner = JSON.stringify(region.segment.spec);
    const currentInner = content.slice(
      region.start + JSON_RENDER_TAG_OPEN.length,
      region.end - JSON_RENDER_TAG_CLOSE.length
    );
    if (currentInner === canonicalInner) {
      continue;
    }

    canonicalizedCount++;
    parts.push(content.slice(cursor, region.start));
    parts.push(JSON_RENDER_TAG_OPEN, canonicalInner, JSON_RENDER_TAG_CLOSE);
    cursor = region.end;
  }

  if (canonicalizedCount === 0) {
    return { content, canonicalizedCount, failedCount };
  }

  parts.push(content.slice(cursor));
  return { content: parts.join(''), canonicalizedCount, failedCount };
}
