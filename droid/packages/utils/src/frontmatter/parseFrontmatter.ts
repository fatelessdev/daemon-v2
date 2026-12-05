import * as yaml from 'js-yaml';

import { MAX_OUTPUT_STYLE_PROMPT_BYTES } from '@factory/common/settings';
import { logWarnOnce } from '@factory/logging';

import { hash32 } from '../session-search/hash32';
import { parseYamlLikeFallback } from './parseYamlLikeFallback';

import type {
  OutputStyleDefinition,
  OutputStyleId,
  OutputStyleSettings,
  OutputStyleSource,
} from '@factory/common/settings';

interface ParseOutputStyleContentOptions {
  content: string;
  fallbackName: string;
  id: OutputStyleId;
  filePath: string;
  source: OutputStyleSource;
  transformBody?: (body: string) => string;
}

function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function promptByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function normalizeOutputStyleContent(content: string): string {
  return content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/**
 * Parse markdown frontmatter with YAML, falling back to line-by-line parser.
 * Handles both Unix (\n) and Windows (\r\n) line endings.
 *
 * Malformed files are re-parsed constantly (skill/droid hierarchy passes
 * re-load on every settings resolution), so degraded-parse warnings dedupe
 * per process, keyed by `opts.dedupeKey` (pass the file path for stable
 * process-local identity) or by content hash for pathless callers. The key is
 * never emitted as log metadata because file paths can contain user data.
 */
export function parseFrontmatter(
  content: string,
  opts?: { dedupeKey?: string }
): {
  metadata: Record<string, unknown>;
  body: string;
} {
  // Support both \n and \r\n line endings
  const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
  const match = frontmatterRegex.exec(content);

  if (match?.[1] === undefined) {
    return { metadata: {}, body: content };
  }

  const frontmatterContent = match[1];
  const body = content.substring(match[0].length);
  const dedupeKey = opts?.dedupeKey ?? `#${hash32(content)}`;

  // First try standard YAML parsing
  try {
    const parsed = yaml.load(frontmatterContent);
    if (typeof parsed === 'object' && parsed !== null) {
      return { metadata: parsed as Record<string, unknown>, body };
    }
  } catch (error) {
    logWarnOnce(
      `frontmatter-yaml-fallback:${dedupeKey}`,
      'YAML parsing failed, trying fallback parser',
      { errorName: error instanceof Error ? error.name : 'unknown' }
    );
  }

  // Fallback to line-by-line parser for malformed YAML
  // (e.g., descriptions with unquoted colons or escaped newlines)
  try {
    const metadata = parseYamlLikeFallback(frontmatterContent);
    return { metadata, body };
  } catch (error) {
    logWarnOnce(
      `frontmatter-unparsable:${dedupeKey}`,
      'Failed to parse frontmatter',
      { errorName: error instanceof Error ? error.name : 'unknown' }
    );
    return { metadata: {}, body: content };
  }
}

/**
 * Parses a Claude Code-compatible output-style Markdown file into prompt-ready
 * settings data. Claude-only and unknown frontmatter fields are ignored.
 */
export function parseOutputStyleContent({
  content,
  fallbackName,
  id,
  filePath,
  source,
  transformBody,
}: ParseOutputStyleContentOptions): OutputStyleSettings {
  const normalized = normalizeOutputStyleContent(content);
  const { metadata, body } = parseFrontmatter(normalized, {
    dedupeKey: filePath,
  });
  const name = optionalTrimmedString(metadata.name) ?? fallbackName;
  const description = optionalTrimmedString(metadata.description);
  const promptBody = transformBody ? transformBody(body.trim()) : body.trim();
  const shared = {
    id,
    name,
    description,
    filePath,
    source,
  };

  if (!promptBody) {
    return {
      definitions: [],
      issues: [
        {
          ...shared,
          code: 'empty-body',
          message: 'Output style must have a non-empty Markdown body.',
        },
      ],
    };
  }

  const promptSection = `# Output style: ${name}\n\n${promptBody}`;
  const actualBytes = promptByteLength(promptSection);
  if (actualBytes > MAX_OUTPUT_STYLE_PROMPT_BYTES) {
    return {
      definitions: [],
      issues: [
        {
          ...shared,
          code: 'prompt-too-large',
          // eslint-disable-next-line factory/require-explicit-locale -- English validation message shared with the CLI.
          message: `Output style adds ${actualBytes.toLocaleString('en-US')} bytes to the system prompt; maximum is ${MAX_OUTPUT_STYLE_PROMPT_BYTES.toLocaleString('en-US')}.`,
          actualBytes,
          maxBytes: MAX_OUTPUT_STYLE_PROMPT_BYTES,
        },
      ],
    };
  }

  const definition: OutputStyleDefinition = {
    ...shared,
    promptSection,
  };
  return { definitions: [definition], issues: [] };
}
