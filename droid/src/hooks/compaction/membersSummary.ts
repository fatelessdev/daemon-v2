import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import { sendCompletion } from '@factory/droid-core/llms/client/sendMessage';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { resolveSummaryModel } from '@/hooks/compaction/Summarizer';
import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';
import { getSessionService } from '@/services/SessionService';

/** About 150 words, with room for languages that take more tokens per word. */
const MEMBERS_SUMMARY_MAX_OUTPUT_TOKENS = 400;

/** The longest summary kept; a longer one is cut at its last full sentence. */
const MEMBERS_SUMMARY_MAX_CHARS = 1_500;

/** The LLM proxy rejects a system prompt that does not start with the Droid prefix. */
const MEMBERS_SUMMARY_SYSTEM_PROMPT = `${YOU_ARE_DROID_SYSTEM_PROMPT} You write the short note people read when they join a shared Droid session that continues earlier work. They did not see the earlier conversation.

You are given a detailed summary of that earlier work, written for an AI agent. Rewrite it for the people joining:
- Say what the work is, what has been done, where it stands, and what is next.
- Use plain, friendly language and short sentences. Mention files or areas of the code only when that helps someone get oriented.
- At most 150 words. No headings. Short paragraphs or a few bullet points.
- Paraphrase. Never quote anyone's messages, and never copy text from files, commands, logs, or tool output.
- Leave out secrets and personal details: no API keys, tokens, passwords, credentials, URLs with credentials in them, email addresses, phone numbers, or similar.
- Do not comment on the person who shared the session or on how they worked.
- Write in the language the people in the conversation used. The detailed summary may be in English even when they wrote in another language; where it shows what they wrote, use that language.

Reply with the note only.`;

/**
 * `text` trimmed and, when longer than {@link MEMBERS_SUMMARY_MAX_CHARS},
 * cut after its last full sentence that fits, or at a word with an ellipsis
 * when no sentence ends early enough.
 */
export function capMembersSummary(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MEMBERS_SUMMARY_MAX_CHARS) return trimmed;
  const head = trimmed.slice(0, MEMBERS_SUMMARY_MAX_CHARS);
  let sentenceEnd = -1;
  for (const match of head.matchAll(/[.!?。！？](?=\s|$)/gu)) {
    sentenceEnd = match.index + match[0].length;
  }
  if (sentenceEnd >= MEMBERS_SUMMARY_MAX_CHARS / 3) {
    return head.slice(0, sentenceEnd).trimEnd();
  }
  const wordEnd = head.search(/\s+\S*$/u);
  return `${(wordEnd > 0 ? head.slice(0, wordEnd) : head.slice(0, -1)).trimEnd()}…`;
}

/**
 * Writes the short summary people joining a shared copy read first, from
 * the copy's handoff summary alone: the transcript never reaches this
 * prompt, so the note can hold nothing the handoff summary does not.
 * Uses the compaction model and payer, like the handoff summary.
 */
export async function summarizeForMembers({
  handoffSummary,
  sessionId,
}: {
  handoffSummary: string;
  sessionId: string;
}): Promise<string> {
  const { requestedModelId, customModelMaxOutputTokens } =
    resolveSummaryModel();
  const result = await sendCompletion(createOneShotSendMessageClient(), {
    providerRoutingOperation: {},
    systemPrompt: MEMBERS_SUMMARY_SYSTEM_PROMPT,
    userContent: `Detailed summary of the earlier work:\n\`\`\`\n${handoffSummary}\n\`\`\``,
    modelId: requestedModelId,
    maxTokensOverride: Math.min(
      MEMBERS_SUMMARY_MAX_OUTPUT_TOKENS,
      customModelMaxOutputTokens ?? MEMBERS_SUMMARY_MAX_OUTPUT_TOKENS
    ),
    reasoningEffort: ReasoningEffort.None,
    sessionId,
    isSpecMode: getSessionService().isSpecMode(),
  });
  const text = capMembersSummary(result.content);
  if (!text) {
    throw new MetaError('Members summary model response contained no text', {
      contextId: 'members_summary_no_text_content',
      modelId: requestedModelId,
    });
  }
  logInfo('[Compaction] Members summary written', {
    length: text.length,
    outputTokens: result.usage.outputTokens,
  });
  return text;
}
