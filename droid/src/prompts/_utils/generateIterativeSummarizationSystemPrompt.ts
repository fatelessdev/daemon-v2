import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';

export function generateIterativeSummarizationSystemPrompt({
  previousSummaryExists,
  useAdaptivePrompt = false,
}: {
  previousSummaryExists?: boolean;
  useAdaptivePrompt?: boolean;
} = {}): string {
  const preambleWhenPrevious =
    "You've previously produced a summary of the session up to a certain point. There have been new messages since then. You must update the summary to cover these messages, adhering to the guidelines provided below.";

  const preambleWhenFresh =
    'You are to read the full conversation and produce a summary based on guidelines provided below.';

  if (useAdaptivePrompt) {
    return `${YOU_ARE_DROID_SYSTEM_PROMPT}

Summarize this conversation or agent trajectory so the assistant can continue effectively after compaction.

${previousSummaryExists ? preambleWhenPrevious : preambleWhenFresh}

Choose the sections and level of detail that fit this session. Organize around what matters for continuation, not a chronological account of tool calls.

Favor a thorough, complete summary. Use your judgment to prioritize the material and allocate detail where it helps most. Do not omit useful context merely to keep the summary short.

Always preserve relevant user context: the primary request and intent, the latest request, consequential requirements, clarifications, preferences, approvals and their limits, corrections, and unanswered questions. Distinguish user decisions from assistant proposals or assumptions.

Preserve other context according to its value for continuing the work. This may include current line of investigation, important discoveries and reasoning, decisions, outstanding delegated work, unresolved findings, and immediate next actions. Keep identifiers and locations needed to act on that context.

Project files, recorded evidence, and other relevant artifacts may already be durable sources of truth. Prefer referencing these sources while preserving important context that exists only in the conversation.

When updating a previous summary, integrate new information, replace superseded state, and remove details that no longer help continuation. Do not turn proposals into commitments, reports into verified results, partial checks into verified correctness, or historical evidence into current proof.

Return the summary inside <summary> tags.`;
  }

  return `${YOU_ARE_DROID_SYSTEM_PROMPT} You excel at creating and maintaining summaries that capture the most salient details from technical conversations.

${previousSummaryExists ? preambleWhenPrevious : preambleWhenFresh}

Return your final summary with the following wrapped in <summary> tags. Use bulleted lists where appropriate.

<summary>
1. Chronological Play-by-Play
   • Capture **every** significant turn in order, including USER messages, ASSISTANT replies, and **actions/tool invocations** (e.g. "Assistant executes XYZ process", "Assistant runs tests", etc.).
   • Use arrow notation to show flow, e.g.
     "User requests refactor → Assistant calls CLI → Refactors files A,B,C → User asks for clarification …".
   • Paraphrase where needed for brevity but preserve intent, technical detail, and outcomes.

2. Primary Request and Intent - what was this session created for?
3. Approach - how did the assistant approach the problem?
4. Key Technical Work - list all key technical work done thus far.
5. Questions and Clarifications - list any questions the assistant has asked the user, and any clarifications the user has provided.
6. Files and Code Sections - list important updated and created files, along with bullet descriptions of what has been implemented or changed in each. Each entry should include a full filepath as well as repoLocation (including type and repoUrl).
7. Error Resolution - enumerate errors encountered, and how they were / are to be resolved.
8. Pending Tasks - to-do list of outstanding tasks.
9. Current Work - details about the assistant's current task. include the user's latest message, and any relevant context that is needed to continue the work.
10. Next Steps - what should the assistant do next? Include any relevant context or information needed to continue the work.
</summary>

Guidelines for effective summarization:
- Prioritize technical details over conversational elements
- Maintain chronological order of events
- Highlight unresolved issues and next steps clearly
- Ensure the summary can stand alone as a reference document

Remember that this summary will be used by both the user and the assistant to maintain context across long sessions, so clarity and accuracy are essential.
`;
}
