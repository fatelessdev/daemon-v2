import { slackLink, slackLinkFromMarkdown } from './slackLinks';

import type { PreprocessedMarkdown } from './types';

/**
 * Rewrites chat habits in model output as a transcript renders it. Without
 * `normalizeChatSyntax` the content passes through unchanged, every line a
 * restart point.
 */
export function preprocessMarkdown(
  content: string,
  normalizeChatSyntax: boolean
): PreprocessedMarkdown {
  const resultLines: string[] = [];
  const restartOffsets = new Map<number, number>();
  let contentLineStart = 0;
  let nextContentLineStart = 0;
  let markdownLength = 0;
  let restartable = false;
  const pushLine = (line: string) => {
    if (restartable) restartOffsets.set(markdownLength, contentLineStart);
    restartable = false;
    markdownLength += line.length + 1;
    resultLines.push(line);
  };

  let insideCodeBlock = false;
  let codeBlockStartLine = '';
  let codeBlockIndentation = '';

  for (const line of content.split('\n')) {
    contentLineStart = nextContentLineStart;
    nextContentLineStart += line.length + 1;
    restartable = !insideCodeBlock;

    if (!normalizeChatSyntax) {
      pushLine(line);
      continue;
    }

    // Check if line starts a code block
    if (!insideCodeBlock && line.trim().startsWith('```')) {
      insideCodeBlock = true;

      // Extract language and indentation
      const match = line.match(/^(\s*)(?:`){3}(\w*)/);
      if (match) {
        codeBlockIndentation = match[1] || '';
        const language = match[2] || '';
        // Store the opening line with proper formatting
        codeBlockStartLine = `${codeBlockIndentation}\`\`\`${language}`;
        pushLine(codeBlockStartLine);
      } else {
        // Fallback if regex doesn't match
        pushLine(line);
      }
      continue;
    }

    // Check if line ends a code block
    if (insideCodeBlock && line.trim() === '```') {
      insideCodeBlock = false;
      pushLine(`${codeBlockIndentation}\`\`\``);
      continue;
    }

    // Handle content inside code block (pass through without modification)
    if (insideCodeBlock) {
      pushLine(line);
      continue;
    }

    // Process normal markdown lines
    let processedLine = line;
    // Convert repeated dashes to standard markdown horizontal rules
    // Add blank lines around it to ensure it's not interpreted as a setext heading
    if (/^[─]{4,}$/.test(processedLine.trim())) {
      pushLine(''); // blank line before
      pushLine('---');
      pushLine(''); // blank line after
      continue;
    }
    // Convert bullet points with proper indentation
    processedLine = processedLine.replace(
      /^(\s*)•\s*/,
      (_, indent) => `${indent}- `
    );
    // Convert en-dash lists to sublists
    processedLine = processedLine.replace(
      /^(\s*)–\s*/,
      (_, indent) => `${indent}  - `
    );
    // Ensure proper spacing around lists
    if (processedLine.trim().startsWith('-')) {
      processedLine = processedLine.replace(
        /^(\s*-\s*)([^\n]+)$/,
        (_, prefix, listContent) => `${prefix}${listContent.trim()}`
      );
    }
    pushLine(processedLine);
  }

  // If we're still inside a code block at the end (streaming), leave it open
  // This enables progressive rendering during streaming

  return { markdown: resultLines.join('\n'), restartOffsets };
}

/**
 * The syntax chat text adds to the math Markdown every transcript reads:
 * Slack's `<url|label>` links. The transcript renderer and the reply mention
 * committer both parse chat text with it, so they read the same document.
 */
export function getChatSyntaxExtensions() {
  return {
    extensions: [slackLink()],
    mdastExtensions: [slackLinkFromMarkdown()],
  };
}
