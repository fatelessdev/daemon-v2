import { formatShellCommand } from '../git';
import { sanitizeTerminalText } from './terminal';

import type {
  DocCommentAttribution,
  DocThread,
  ThreadPlacement,
} from '@factory/droid-sdk-core/protocol/context';

/** Resolved beats Outdated: a resolved thread needs no action wherever its text went. */
export function threadStatus(
  thread: Pick<DocThread, 'resolvedAt'>,
  placement: ThreadPlacement
): 'resolved' | 'outdated' | 'open' {
  if (thread.resolvedAt) return 'resolved';

  if (placement.state === 'outdated') return 'outdated';

  return 'open';
}

/**
 * The doc's current Markdown at a found thread, else the Markdown saved with
 * it: after an edit the saved text may no longer be in the doc, and an agent
 * passes the quote to an edit as is.
 */
export function threadQuote(
  thread: Pick<DocThread, 'anchor'>,
  placement: ThreadPlacement
): string | null {
  if (placement.state === 'found') return placement.text;

  return thread.anchor?.sourceText ?? null;
}

/**
 * Comments are untrusted and the block gets pasted into terminals, where an
 * escape sequence could rewrite the screen or end a bracketed paste early.
 * Each field is cleaned on its own, so an unterminated sequence can only
 * swallow the rest of that field. Tabs stay, so a quote still matches the
 * doc source an edit targets.
 */
function clean(text: string): string {
  return sanitizeTerminalText(text, { stripSgr: true, preserveTabs: true });
}

function escapeXmlText(text: string): string {
  return clean(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeXmlAttribute(value: string): string {
  return escapeXmlText(value).replaceAll('"', '&quot;');
}

function xmlAttributes(attributes: [string, string][]): string {
  return attributes
    .map(([name, value]) => ` ${name}="${escapeXmlAttribute(value)}"`)
    .join('');
}

/** ISO 8601 in UTC to the second, as agents read it. */
function utcSeconds(timestamp: string): string {
  return new Date(timestamp).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The line after an agent's thread blocks: the command that answers a thread, with the full space id. */
export function docCommentReplyLine({
  baseUrl,
  spaceId,
  threadId = '<thread id>',
}: {
  baseUrl?: string;
  spaceId: string;
  threadId?: string;
}): string {
  const host =
    baseUrl === undefined
      ? ''
      : ` ${formatShellCommand(['--base-url', baseUrl])}`;

  return `Reply with: droid space comment reply ${clean(spaceId)} ${clean(threadId)}${host} --text "…"`;
}

/** People by their login email, agents by their session. */
export function docCommentAuthorLabel(author: DocCommentAttribution): string {
  if (author.sessionId) return `agent ${author.sessionId}`;

  return author.email ?? author.userId;
}

/**
 * One thread as the `<doc-comment-thread>` block that Copy thread, Send to
 * orchestrator and the CLI's agent output share. An Outdated
 * thread gets no line, and a deleted reply is left out while a deleted first
 * comment stays as a placeholder. Authors read as `authorLabel` names them,
 * by default as `docCommentAuthorLabel` does.
 */
export function formatDocCommentThread({
  authorLabel = docCommentAuthorLabel,
  placement,
  thread,
}: {
  authorLabel?: (author: DocCommentAttribution) => string;
  placement: ThreadPlacement;
  thread: DocThread;
}): string {
  const attributes: [string, string][] = [['id', thread.id]];

  if (thread.doc.kind === 'space')
    attributes.push(['space', thread.doc.spaceId]);

  attributes.push(
    ['path', thread.documentPath],
    ['version', thread.documentVersion],
    ['status', threadStatus(thread, placement)]
  );

  if (placement.state === 'found')
    attributes.push(['line', String(placement.line)]);

  const quote = threadQuote(thread, placement) ?? '';

  const lines = [
    `<doc-comment-thread${xmlAttributes(attributes)}>`,
    quote === '' ? '  <quote/>' : `  <quote>${escapeXmlText(quote)}</quote>`,
  ];

  thread.comments.forEach((comment, index) => {
    if (comment.deletedAt) {
      if (index === 0) {
        lines.push(
          `  <comment${xmlAttributes([
            ['id', comment.id],
            ['deleted', 'true'],
          ])}/>`
        );
      }

      return;
    }

    const commentAttributes = xmlAttributes([
      ['id', comment.id],
      ['author', authorLabel(comment.author)],
      ['createdAt', utcSeconds(comment.createdAt)],
    ]);

    lines.push(
      `  <comment${commentAttributes}>${escapeXmlText(comment.body)}</comment>`
    );
  });
  lines.push('</doc-comment-thread>');

  return lines.join('\n');
}
