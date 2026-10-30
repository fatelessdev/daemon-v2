import { mathFromMarkdown } from 'mdast-util-math';
import { math } from 'micromark-extension-math-extended';

import {
  isLatexFenceLanguage,
  parseMarkdown as parseGfm,
  prepareMathMarkdown,
  unwrapMathDelimiters,
} from '@factory/utils/text';

import type { ParsedMarkdown } from '@/utils/markdown/types';

import type { Nodes, Parents } from 'mdast';

const MATH_EXTENSIONS = {
  extensions: [math()],
  mdastExtensions: [mathFromMarkdown()],
};

const restoreDollars = (value: string, placeholder: string) =>
  value.replaceAll(placeholder, '$');

/** Depth-first walk over an mdast tree; parent and index identify the slot. */
export function walkMarkdown(
  node: Nodes,
  visitor: (
    current: Nodes,
    currentParent: Parents | undefined,
    currentIndex: number
  ) => void,
  parent?: Parents,
  index = 0
): void {
  visitor(node, parent, index);
  if ('children' in node) {
    node.children.forEach((child, childIndex) => {
      walkMarkdown(child, visitor, node, childIndex);
    });
  }
}

/**
 * Parses chat Markdown into a standard mdast tree: GFM plus `$…$`, `$$…$$`,
 * `\(…\)`, and `\[…\]` math, with the shared currency and completion policy
 * applied. Completed `latex`/`tex`/`math` fences become display math nodes.
 */
export function parseMarkdown(markdown: string): ParsedMarkdown {
  const {
    completedOffsets,
    dollarPlaceholder,
    markdownSource,
    unfinishedDisplayOffset,
  } = prepareMathMarkdown(markdown);

  const root = parseGfm(markdownSource, MATH_EXTENSIONS);

  walkMarkdown(root, (node, parent, index) => {
    if (dollarPlaceholder) {
      if ('value' in node) {
        node.value = restoreDollars(node.value, dollarPlaceholder);
      }
      if ('url' in node) node.url = restoreDollars(node.url, dollarPlaceholder);
      if ('title' in node && node.title) {
        node.title = restoreDollars(node.title, dollarPlaceholder);
      }
      if ('alt' in node && node.alt) {
        node.alt = restoreDollars(node.alt, dollarPlaceholder);
      }
      if ('label' in node && node.label) {
        node.label = restoreDollars(node.label, dollarPlaceholder);
      }
    }
    if (
      node.type === 'code' &&
      node.lang &&
      isLatexFenceLanguage(node.lang) &&
      node.position?.end.offset !== undefined &&
      completedOffsets.has(node.position.end.offset) &&
      parent
    ) {
      parent.children[index] = {
        type: 'math',
        value: unwrapMathDelimiters(node.value),
        position: node.position,
      };
    }
  });

  if (unfinishedDisplayOffset === undefined) return { root };
  let unfinishedDisplayLine = 1;
  for (let offset = 0; offset < unfinishedDisplayOffset; offset++) {
    if (markdown[offset] === '\n') unfinishedDisplayLine++;
  }
  return { root, unfinishedDisplayLine };
}
