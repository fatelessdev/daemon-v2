/**
 * Mission Control text utilities.
 */

import { getMarkdownPlainText, parseMarkdown } from '@factory/utils/text';

import { wrapText as wrapDisplayText } from '@/components/chat/wrapText';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { Nodes } from 'mdast';

/** Truncate text with ellipsis if it exceeds maxLength */
export function truncateWithEllipsis(text: string, maxLength: number): string {
  const sanitized = String(text ?? '').replace(/[\r\n]+/g, ' ');
  if (sanitized.length <= maxLength) {
    return sanitized;
  }
  if (maxLength <= 3) {
    return sanitized.slice(0, maxLength);
  }
  return `${sanitized.slice(0, maxLength - 1)}…`;
}

/**
 * Format timestamp for Workers list display.
 * - Same calendar day as `now`: show HH:MM local time
 * - Different calendar day: show MM/DD (zero-padded)
 *
 * Accepts an optional `now` parameter for deterministic testing.
 */
export function formatStartTime(
  isoTimestamp: string | undefined,
  now?: Date
): string {
  if (!isoTimestamp) {
    return '-';
  }
  try {
    const date = new Date(isoTimestamp);
    if (Number.isNaN(date.getTime())) {
      return '-';
    }
    const today = now ?? new Date();
    const isSameDay =
      date.getFullYear() === today.getFullYear() &&
      date.getMonth() === today.getMonth() &&
      date.getDate() === today.getDate();

    if (isSameDay) {
      const hours = date.getHours().toString().padStart(2, '0');
      const minutes = date.getMinutes().toString().padStart(2, '0');
      return `${hours}:${minutes}`;
    }

    // Different day: show MM/DD (zero-padded, 1-indexed month)
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    return `${month}/${day}`;
  } catch {
    return '-';
  }
}

/**
 * Wrap text to fit within a given width, breaking at word boundaries.
 * Returns an array of lines.
 */
export function wrapText(text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let currentLine = '';

  for (const word of words) {
    if (currentLine.length === 0) {
      currentLine = word;
    } else if (currentLine.length + 1 + word.length <= maxWidth) {
      currentLine = `${currentLine} ${word}`;
    } else {
      lines.push(currentLine);
      currentLine = word;
    }
  }

  if (currentLine.length > 0) {
    lines.push(currentLine);
  }

  return lines.length > 0 ? lines : [''];
}

type MarkdownBlock = ReturnType<typeof parseMarkdown>['children'][number];

/** URLs this long and longer read as their host and last path segment. */
const LONG_URL_LENGTH = 40;

function shortenLongUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s<>()[\]]+/g, (url) => {
    if (url.length < LONG_URL_LENGTH) return url;
    const [host = '', ...path] = url.replace(/^https?:\/\//, '').split('/');
    const last = path.filter(Boolean).at(-1);
    return last ? `${host}/…/${last}` : host;
  });
}

/**
 * Markdown as the plain paragraphs a reader sees, for rows that can't style
 * it: headings and paragraphs each become one, line breaks inside a paragraph
 * start a new one (as the chat renders them), list items at any depth start
 * with `• `, code blocks keep their lines, rules drop, links keep their text,
 * and long URLs shorten to their host and last segment.
 */
function getMarkdownParagraphs(markdown: string): string[] {
  const plain = (node: Nodes): string => {
    // A link reads as its label's parsed children: an autolink the parser
    // found in plain text has no source span to slice.
    if (node.type === 'link' || node.type === 'linkReference') {
      return node.children
        .map((child) => (child.type === 'text' ? child.value : plain(child)))
        .join('');
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    return start === undefined || end === undefined
      ? ''
      : getMarkdownPlainText(markdown.slice(start, end));
  };
  const blockParagraphs = (node: MarkdownBlock): string[] => {
    switch (node.type) {
      case 'thematicBreak':
      case 'definition':
        return [];
      case 'code':
        return node.value.split('\n').filter((line) => line.trim() !== '');
      case 'list':
        return node.children.flatMap((item) =>
          item.children.flatMap((child, index) =>
            blockParagraphs(child).map((text, line) =>
              index === 0 && line === 0 && child.type !== 'list'
                ? `• ${text}`
                : text
            )
          )
        );
      case 'paragraph': {
        const lines = [''];
        for (const child of node.children) {
          if (child.type === 'break') {
            lines.push('');
          } else if (child.type === 'text') {
            child.value.split('\n').forEach((part, index) => {
              if (index > 0) lines.push('');
              lines[lines.length - 1] += part;
            });
          } else {
            lines[lines.length - 1] += plain(child);
          }
        }
        return lines
          .map((line) => shortenLongUrls(line.replace(/\s+/g, ' ').trim()))
          .filter(Boolean);
      }
      default: {
        const text = shortenLongUrls(plain(node));
        return text ? [text] : [];
      }
    }
  };
  return parseMarkdown(markdown).children.flatMap(blockParagraphs);
}

/**
 * Markdown as {@link getMarkdownParagraphs} reads it, with control sequences
 * and styling stripped and whitespace runs (tabs included) collapsed, wrapped
 * to `width` cells; empty paragraphs drop.
 */
export function wrapMarkdownParagraphs(
  markdown: string,
  width: number
): string[] {
  return (
    getMarkdownParagraphs(markdown)
      .map((paragraph) =>
        sanitizeTerminalDisplayText(paragraph, { stripSgr: true })
          .replace(/\s+/g, ' ')
          .trim()
      )
      .filter(Boolean)
      // wrapText keeps the break's whitespace for editors; here it would push
      // continuation lines off a hanging indent.
      .flatMap((paragraph) =>
        wrapDisplayText(paragraph, width).map((line) => line.trim())
      )
  );
}

/**
 * Drops every item of the lowest `dropRank` at once, rank by rank, until
 * `fits` accepts what is left. Unranked items always stay.
 */
export function dropLowestRanked<T extends { dropRank?: number }>(
  items: readonly T[],
  fits: (kept: readonly T[]) => boolean
): T[] {
  let kept = [...items];
  while (!fits(kept)) {
    const ranks = kept.flatMap((item) =>
      item.dropRank === undefined ? [] : [item.dropRank]
    );
    if (ranks.length === 0) break;
    const lowest = Math.min(...ranks);
    kept = kept.filter((item) => item.dropRank !== lowest);
  }
  return kept;
}
