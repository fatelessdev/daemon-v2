import { visit } from 'unist-util-visit';

import { getMarkdownNodeText, parseMarkdown } from './markdown';

import type { HeadingSlugger, MarkdownHeading } from './types';

/**
 * The anchor slug for a heading's text, without the suffix for repeats.
 * Text with no letters or numbers, such as an emoji, gets `section`, because
 * an empty fragment links to the top of the doc.
 */
export function slugifyHeading(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .trim();

  return slug || 'section';
}

/**
 * Gives a repeated slug `-2`, `-3`, and so on, in the order headings are
 * slugged, skipping any suffix another heading's text already produced, so
 * each heading's anchor is unique.
 */
export function createHeadingSlugger(): HeadingSlugger {
  const used = new Set<string>();

  return {
    slug(text) {
      const base = slugifyHeading(text);
      let slug = base;
      for (let repeat = 2; used.has(slug); repeat++) slug = `${base}-${repeat}`;
      used.add(slug);

      return slug;
    },
  };
}

/**
 * Every heading in the document, in order, with its slug from
 * `createHeadingSlugger`.
 */
export function listHeadings(markdown: string): MarkdownHeading[] {
  const slugger = createHeadingSlugger();
  const headings: MarkdownHeading[] = [];
  visit(parseMarkdown(markdown), 'heading', (node) => {
    const text = getMarkdownNodeText(node);
    headings.push({
      slug: slugger.slug(text),
      text,
      depth: node.depth,
      offset: node.position?.start.offset ?? 0,
    });
  });

  return headings;
}
