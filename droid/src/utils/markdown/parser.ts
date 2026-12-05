import { mathFromMarkdown } from 'mdast-util-math';
import { math } from 'micromark-extension-math-extended';

import {
  isLatexFenceLanguage,
  isUnclosedFence,
  parseMarkdown as parseGfm,
  prepareMathMarkdown,
  replaceMarkdownVideoTags,
  unwrapMathDelimiters,
} from '@factory/utils/text';

import type { ParsedMarkdown } from '@/utils/markdown/types';

import type { Definition, Nodes, Parents, RootContent } from 'mdast';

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

/** Link reference definitions by identifier; the first definition wins. */
export function collectDefinitions(
  nodes: readonly RootContent[]
): ReadonlyMap<string, Definition> {
  const definitions = new Map<string, Definition>();
  for (const node of nodes) {
    walkMarkdown(node, (child) => {
      if (child.type === 'definition' && !definitions.has(child.identifier)) {
        definitions.set(child.identifier, child);
      }
    });
  }
  return definitions;
}

/**
 * Parses chat Markdown into a standard mdast tree: GFM plus `$…$`, `$$…$$`,
 * `\(…\)`, and `\[…\]` math, with the shared currency and completion policy
 * applied. Completed `latex`/`tex`/`math` fences and paragraphs holding only
 * a `$$…$$` formula become display math nodes.
 */
export function parseMarkdown(markdown: string): ParsedMarkdown {
  const {
    completedOffsets,
    dollarPlaceholder,
    markdownSource,
    unfinishedDisplayOffset,
  } = prepareMathMarkdown(markdown);

  const root = parseGfm(markdownSource, MATH_EXTENSIONS);
  replaceMarkdownVideoTags(root);
  let unfinishedFenceLine: number | undefined;

  walkMarkdown(root, (node, parent, index) => {
    // An unclosed fence runs to the end of the document.
    if (
      node.type === 'code' &&
      node.position?.end.offset === markdownSource.length &&
      node.position.start.offset !== undefined &&
      isUnclosedFence(
        markdownSource.slice(node.position.start.offset),
        node.value
      )
    ) {
      unfinishedFenceLine = node.position.start.line;
    }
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
    // `$$…$$` alone in a paragraph is display math, as `\[…\]` already is.
    if (
      node.type === 'paragraph' &&
      node.children.length === 1 &&
      node.children[0]?.type === 'inlineMath' &&
      node.children[0].position?.start.offset !== undefined &&
      markdownSource.startsWith('$$', node.children[0].position.start.offset) &&
      parent
    ) {
      parent.children[index] = {
        type: 'math',
        value: node.children[0].value,
        position: node.position,
      };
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

  return {
    root,
    unfinishedDisplayOffset,
    ...(unfinishedFenceLine !== undefined && { unfinishedFenceLine }),
  };
}
