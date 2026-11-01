import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';

/** A page's readable content as Markdown, with what surrounds it. */
export interface ReadablePage {
  title: string | null;
  markdown: string;
  /** Other pages on the same site the page links to. */
  sameSiteLinks: string[];
}

const MAX_HTML_NESTING_DEPTH = 512;
const MAX_SAME_SITE_LINKS = 30;
const VOID_HTML_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
const RAW_TEXT_HTML_ELEMENTS = new Set(['script', 'style', 'textarea', 'title']);

/**
 * Readability picks the article out of the page (no navigation, cookie bars
 * or footers) and Turndown writes it as Markdown, keeping headings, fenced
 * code and links. Links and images are made absolute first: a relative path
 * means nothing once the Markdown is read apart from the page.
 */
export function htmlToMarkdown(html: string, pageUrl: string): ReadablePage {
  assertSafeHtmlNesting(html);
  const { document } = parseHTML(html);
  let baseUrl = pageUrl;
  const baseHref = document.querySelector('base[href]')?.getAttribute('href');
  if (baseHref && URL.canParse(baseHref, pageUrl)) {
    baseUrl = new URL(baseHref, pageUrl).href;
  }
  for (const [selector, attribute] of [
    ['[href]', 'href'],
    ['img[src]', 'src'],
  ] as const) {
    for (const element of document.querySelectorAll(selector)) {
      const value = element.getAttribute(attribute);
      if (value && URL.canParse(value, baseUrl)) {
        element.setAttribute(attribute, new URL(value, baseUrl).href);
      }
    }
  }
  // Read before Readability, which rewrites the document in place.
  const sameSiteLinks = collectSameSiteLinks(document, pageUrl);
  const pageTitle = document.querySelector('title')?.textContent?.trim();
  const article = new Readability(document as unknown as Document).parse();
  const readableHtml = article?.content ?? document.body?.innerHTML ?? '';
  const markdown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
  })
    .remove(['script', 'style', 'noscript'])
    .turndown(readableHtml)
    .trim();
  return {
    title: article?.title?.trim() || pageTitle || null,
    markdown,
    sameSiteLinks,
  };
}

function collectSameSiteLinks(
  document: ReturnType<typeof parseHTML>['document'],
  pageUrl: string
): string[] {
  const page = new URL(pageUrl);
  const own = page.origin + page.pathname.replace(/\/$/, '');
  const links: string[] = [];
  for (const anchor of document.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href');
    if (!href || !URL.canParse(href)) continue;
    const target = new URL(href);
    if (target.hostname !== page.hostname) continue;
    const clean = target.origin + target.pathname.replace(/\/$/, '');
    if (clean !== own && !links.includes(clean)) links.push(clean);
    if (links.length >= MAX_SAME_SITE_LINKS) break;
  }
  return links;
}

/**
 * Readability recurses over the DOM; a page nested thousands deep would
 * overflow the stack, so it is refused before parsing.
 */
function assertSafeHtmlNesting(html: string): void {
  const stack: string[] = [];
  const tags = /<\/?([a-z][^\s/>]*)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tags.exec(html))) {
    const source = match[0];
    const name = match[1].toLowerCase();
    if (source.startsWith('</')) {
      const index = stack.lastIndexOf(name);
      if (index >= 0) stack.length = index;
      continue;
    }
    if (source.endsWith('/>') || VOID_HTML_ELEMENTS.has(name)) continue;
    if (RAW_TEXT_HTML_ELEMENTS.has(name)) {
      const closingTag = new RegExp(`</${name}\\s*>`, 'gi');
      closingTag.lastIndex = tags.lastIndex;
      if (closingTag.exec(html)) tags.lastIndex = closingTag.lastIndex;
      continue;
    }
    stack.push(name);
    if (stack.length > MAX_HTML_NESTING_DEPTH) {
      throw new Error(
        `The page's HTML nests deeper than ${MAX_HTML_NESTING_DEPTH} elements`
      );
    }
  }
}

/**
 * Keep the start (context) and the end (examples, API details) of a long
 * page, cut at line breaks, and say what was left out.
 */
export function fitToBudget(markdown: string, budget: number): string {
  if (markdown.length <= budget) return markdown;
  const tailBudget = Math.min(Math.floor(budget * 0.25), 12_000);
  const headBudget = budget - tailBudget;
  const head = cutAtLine(markdown.slice(0, headBudget), true);
  const tail = cutAtLine(markdown.slice(-tailBudget), false);
  const omitted = markdown.length - head.length - tail.length;
  const count = (n: number) => n.toLocaleString('en-US');
  const note =
    `[… ${count(omitted)} characters omitted of ${count(markdown.length)}. ` +
    'For a specific section, fetch a more specific URL, such as one of the ' +
    'pages listed below.]';
  return `${head}\n\n${note}\n\n${tail}`;
}

function cutAtLine(text: string, keepStart: boolean): string {
  if (keepStart) {
    const cut = text.lastIndexOf('\n');
    return cut > text.length / 2 ? text.slice(0, cut) : text;
  }
  const cut = text.indexOf('\n');
  return cut >= 0 && cut < text.length / 2 ? text.slice(cut + 1) : text;
}
