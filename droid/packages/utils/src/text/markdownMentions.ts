import { mathFromMarkdown } from 'mdast-util-math';
import { toString } from 'mdast-util-to-string';
import { math } from 'micromark-extension-math-extended';

import {
  findLinkedMention,
  MAX_AGENT_MESSAGE_MENTIONS,
  mentionUrlId,
  MessageContentBlockType,
  stripMentionLinks,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { tryParseJson } from '../json';
import { findRichRenderRegions } from '../jsonRender/parseJsonRenderTags';
import { getChatSyntaxExtensions, preprocessMarkdown } from './chatMarkdown';
import { getMarkdownPlainText, parseMarkdown } from './markdown';
import { prepareMathMarkdown } from './mathMarkdown';

import type { MentionLink, MentionLinkOccurrence } from './types';
import type {
  AgentMentionRoster,
  ContentBlock,
  FactoryDroidMessage,
  MentionableMember,
  MessageMention,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import type { Link, Nodes, Parents, Root } from 'mdast';

/** The text a link's label reads, images left out. */
function labelText(link: Link): string {
  return toString(link, { includeImageAlt: false });
}

/**
 * Whether `node` mentions a person as a reply writes one (`formatMention`):
 * an inline link to a `mention:` URL whose label opens with the text `@`
 * and reads `@` and a character other than a space. Any other node is not a
 * mention, whatever its URL: a reference or an image, and an autolink, whose
 * label is its URL.
 */
function isMentionLink(node: Nodes): node is MentionLink {
  if (node.type !== 'link' || mentionUrlId(node.url) === undefined) {
    return false;
  }
  const [first] = node.children;
  return (
    first?.type === 'text' &&
    first.value.startsWith('@') &&
    /^@\s*\S/.test(labelText(node))
  );
}

function collectMentionLinks(
  parent: Parents,
  found: MentionLinkOccurrence[]
): void {
  // A footnote definition shows only where a reference pulls it in, and a
  // table drops the cells past its header's columns.
  if (parent.type === 'footnoteDefinition') return;
  if (parent.type === 'table') {
    for (const row of parent.children) {
      for (const cell of row.children.slice(0, parent.align?.length)) {
        collectMentionLinks(cell, found);
      }
    }
    return;
  }
  for (const child of parent.children) {
    if (isMentionLink(child)) found.push({ link: child, parent });
    else if ('children' in child) collectMentionLinks(child, found);
  }
}

/**
 * The mention links (`isMentionLink`) a transcript shows of the chat
 * Markdown `root`, in reading order. The one reading of who a reply
 * mentions: what it commits and what the transcript chips.
 */
export function findMentionLinks(root: Root): MentionLinkOccurrence[] {
  const found: MentionLinkOccurrence[] = [];
  collectMentionLinks(root, found);
  return found;
}

/** `text` split around its rich-render tags, which hold no mentions. */
function splitRichRender(text: string): { prose: string[]; tags: string[] } {
  const prose: string[] = [];
  const tags: string[] = [];
  let cursor = 0;
  for (const region of findRichRenderRegions(text, {
    logParseFailures: false,
  })) {
    prose.push(text.slice(cursor, region.start));
    tags.push(text.slice(region.start, region.end));
    cursor = region.end;
  }
  prose.push(text.slice(cursor));
  return { prose, tags };
}

/** Chat Markdown parsed as a transcript parses it. */
function parseChatProse(prose: string): Root {
  const { markdownSource } = prepareMathMarkdown(
    preprocessMarkdown(prose, true).markdown
  );
  const chat = getChatSyntaxExtensions();
  return parseMarkdown(markdownSource, {
    extensions: [math(), ...chat.extensions],
    mdastExtensions: [mathFromMarkdown(), ...chat.mdastExtensions],
  });
}

/**
 * The people a committed assistant reply mentions: the first
 * {@link MAX_AGENT_MESSAGE_MENTIONS} distinct members of `roster` its text
 * blocks link to (`findMentionLinks`), in reading order, as the roster names
 * them. Undefined when it mentions none. A link to anyone else stays in the
 * text and notifies nobody; transcripts show it as plain text.
 */
export function commitAgentMentions(
  content: readonly ContentBlock[],
  roster: AgentMentionRoster
): MessageMention[] | undefined {
  const mentions: MessageMention[] = [];
  for (const block of content) {
    if (block.type !== MessageContentBlockType.Text) continue;
    for (const prose of splitRichRender(block.text).prose) {
      for (const { link } of findMentionLinks(parseChatProse(prose))) {
        const member = findLinkedMention(link.url, roster.members);
        if (
          !member ||
          mentions.some(({ userId }) => userId === member.userId)
        ) {
          continue;
        }
        mentions.push({ userId: member.userId, name: member.name });
        if (mentions.length === MAX_AGENT_MESSAGE_MENTIONS) return mentions;
      }
    }
  }
  return mentions.length > 0 ? mentions : undefined;
}

/**
 * The words a reader sees in an assistant reply's prose, on one line
 * (`getMarkdownPlainText`), its rich-render cards left out: what an inbox
 * row quotes of the reply.
 */
export function getReplyPlainText(content: readonly ContentBlock[]): string {
  return content
    .flatMap((block) =>
      block.type === MessageContentBlockType.Text
        ? splitRichRender(block.text).prose.map((prose) =>
            getMarkdownPlainText(prose)
          )
        : []
    )
    .filter(Boolean)
    .join(' ');
}

/**
 * The people `text`'s mention links name: each link's id and its label's
 * text after the `@`. Only for text Factory wrote with `formatMention`, such
 * as a members note, whose labels read exactly the names; a reply's people
 * are its roster's, whatever its labels say.
 */
export function readMentionLinkMembers(text: string): MentionableMember[] {
  return findMentionLinks(parseChatProse(text)).map(({ link }) => ({
    // `encodeMentionId` spelled the id, so it decodes.
    userId: decodeURIComponent(mentionUrlId(link.url) ?? ''),
    name: labelText(link).slice(1),
  }));
}

/**
 * An assistant reply's `text` with each mention link spelled as
 * `formatMention` spells one reduced to its label as written
 * (`stripMentionLinks`): for surfaces that show a reply without a
 * transcript's chips, such as copies, terminals and other apps. It reads the
 * spelling, not Markdown, so a mention link in code reads as its label too;
 * rich-render tags and a reply that is one JSON object, which is data and
 * not prose, stay as written.
 */
export function mentionsToText(text: string): string {
  // Structured output is stored as one whole JSON object (`{` first).
  if (text.trimStart().startsWith('{') && tryParseJson(text) !== undefined) {
    return text;
  }
  const { prose, tags } = splitRichRender(text);
  return prose
    .map((part, index) => stripMentionLinks(part) + (tags[index] ?? ''))
    .join('');
}

/**
 * Assistant `message` with the mention links of its text and its thinking,
 * which carries its visible progress, reduced to their labels
 * (`mentionsToText`), for a surface outside Factory that shows them.
 */
export function messageMentionsToText<
  Message extends Pick<FactoryDroidMessage, 'content'>,
>(message: Message): Message {
  return {
    ...message,
    content: message.content.map((block) => {
      switch (block.type) {
        case MessageContentBlockType.Text:
          return { ...block, text: mentionsToText(block.text) };
        case MessageContentBlockType.Thinking:
          return { ...block, thinking: mentionsToText(block.thinking) };
        default:
          return block;
      }
    }),
  };
}
