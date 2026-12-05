import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_TASK,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
import { estimateTextTokens } from '@factory/utils/llm';
import { stripSystemReminders, toolResultText } from '@factory/utils/messages';

import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type { DroidMessageEvent } from '@/services/types';

// Share of the child model's compaction limit the lead conversation may use,
// so the worker still has room to work before its own compaction triggers.
const LEAD_CONVERSATION_BUDGET_FRACTION = 0.6;

// The status line Script appends to each observation; it names the lead's
// own log file and run state, which say nothing about the work.
const SCRIPT_STATUS_FOOTER_PATTERN = /\n*\[Script [^\n]*\]\s*$/;
// Lead-directed lines of a Task result: the source-of-record preface, and an
// elapsed line, whose minutes a worker reads as time pressure on its own
// piece. An elapsed line that says the limit was reached stays, because it
// marks the report as possibly partial.
const LEAD_ONLY_TASK_RESULT_LINE_PATTERN =
  /^(Use this report as the source of record\.|elapsed: (?!.*limit reached)).*\n?/gm;

const LEAD_CONVERSATION_FORK_INTRO =
  "The lead's conversation up to this handoff follows, in order.";

const LEAD_CONVERSATION_RESUME_INTRO =
  "What the lead has said and run since your last report follows, in the same format as the `<lead_conversation>` block in your first task message. The `<lead_thinking>` blocks show the lead's progress updates and may include ideas it later dropped, so where they disagree with a later decision or with the follow-up instructions below, follow the later one. The follow-up instructions below are your assignment.";

// Stands in for the conversation when it cannot be rendered, so the worker
// knows its instruction was written for a reader that has the conversation.
const LEAD_CONVERSATION_UNAVAILABLE_NOTE =
  "The lead's conversation could not be attached to this task, so you have only the instruction below; if it is not enough to do the piece, report what you need to the lead.";

/** Names only the parts a condensed conversation actually kept. */
function condensedNote(kept: {
  summary: boolean;
  request: boolean;
  skippedLarge: boolean;
}): string {
  const parts = [
    ...(kept.summary ? ['a summary of earlier work'] : []),
    ...(kept.request ? ["the user's request"] : []),
    'the most recent items',
  ];
  const skipped = kept.skippedLarge
    ? ' Some recent items too large to fit are left out as well.'
    : '';
  return `The full conversation did not fit, so earlier items are left out. What follows is ${parts.join(', then ')}.${skipped} Re-read anything you need.`;
}

function truncateToTokens(text: string, maxTokens: number): string {
  const tokens = estimateTextTokens(text);
  if (tokens <= maxTokens) return text;
  const keep = Math.max(0, Math.floor((text.length * maxTokens) / tokens));
  return `${text.slice(0, keep)}\n[... truncated ...]`;
}

type PersistedMessage = DroidMessageEvent['message'];
type PersistedBlock = Exclude<PersistedMessage['content'], string>[number];

interface RenderedItem {
  text: string;
  tokens: number;
  isUserRequest: boolean;
}

/** Hook output and user-only rows (including Script's nested calls) never reach the model. */
function isSidebandMessage(message: PersistedMessage): boolean {
  return (
    message.hookEventName !== undefined ||
    message.visibility === MessageVisibility.UserOnly
  );
}

function blocksOf(message: PersistedMessage): PersistedBlock[] {
  return typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : message.content;
}

/**
 * The lead's own tool-result instructions (reminders, Task's preface,
 * Script's status line) address the lead, so the worker would read them as
 * orders to itself.
 */
function cleanToolResult(name: string, text: string): string {
  let cleaned = stripSystemReminders(text).trim();
  if (name === TOOL_LLM_ID_SCRIPT) {
    cleaned = cleaned.replace(SCRIPT_STATUS_FOOTER_PATTERN, '').trim();
  }
  if (name === TOOL_LLM_ID_TASK || name === TOOL_LLM_ID_SCRIPT) {
    // A Script that awaits a Task prints the same report lines.
    cleaned = cleaned.replace(LEAD_ONLY_TASK_RESULT_LINE_PATTERN, '').trim();
  }
  return cleaned;
}

function renderToolCall(name: string, input: Record<string, unknown>): string {
  // Programs and briefs read as written; JSON escaping would turn every
  // newline and quote into noise.
  if (name === TOOL_LLM_ID_SCRIPT && typeof input.script === 'string') {
    return `<tool_call name="${name}">\n${input.script}\n</tool_call>`;
  }
  if (typeof input.prompt === 'string') {
    const { prompt, ...rest } = input;
    const attributes = Object.entries(rest)
      .map(([key, value]) => ` ${key}=${JSON.stringify(value)}`)
      .join('');
    return `<tool_call name="${name}"${attributes}>\n${prompt}\n</tool_call>`;
  }
  return `<tool_call name="${name}">${JSON.stringify(input)}</tool_call>`;
}

function renderItem(text: string, isUserRequest = false): RenderedItem {
  return { text, tokens: estimateTextTokens(text), isUserRequest };
}

/**
 * Renders the lead's transcript as the items the lead's model saw, plus its
 * thinking as plain text (signed thinking cannot cross models, its text can).
 * Calls without a result yet, such as the call launching this hand-off, are
 * left out, as are results whose call is not rendered.
 */
function renderLeadItems(events: readonly DroidMessageEvent[]): RenderedItem[] {
  const settledToolUseIds = new Set<string>();
  for (const { message } of events) {
    if (isSidebandMessage(message)) continue;
    for (const block of blocksOf(message)) {
      if (block.type === 'tool_result')
        settledToolUseIds.add(block.tool_use_id);
    }
  }

  const toolNames = new Map<string, string>();
  const items: RenderedItem[] = [];
  for (const { message } of events) {
    if (isSidebandMessage(message)) continue;
    const isLead = message.role === 'assistant';
    for (const block of blocksOf(message)) {
      switch (block.type) {
        case 'text': {
          const text = stripSystemReminders(block.text);
          if (!text) break;
          items.push(
            isLead
              ? renderItem(`<lead>\n${text}\n</lead>`)
              : renderItem(`<user>\n${text}\n</user>`, true)
          );
          break;
        }
        case 'thinking': {
          const thinking = block.thinking.trim();
          if (thinking) {
            items.push(
              renderItem(`<lead_thinking>\n${thinking}\n</lead_thinking>`)
            );
          }
          break;
        }
        case 'tool_use':
          if (block.script_execution || !settledToolUseIds.has(block.id)) break;
          toolNames.set(block.id, block.name);
          items.push(renderItem(renderToolCall(block.name, block.input)));
          break;
        case 'tool_result': {
          const name = toolNames.get(block.tool_use_id);
          if (name === undefined) break;
          const status = block.is_error ? ' status="error"' : '';
          const output = cleanToolResult(
            name,
            block.model_content ??
              toolResultText(block.content, () => '[image]')
          );
          items.push(
            renderItem(
              `<tool_result name="${name}"${status}>\n${output}\n</tool_result>`
            )
          );
          break;
        }
        case 'image':
          items.push(renderItem('[image]', !isLead));
          break;
        case 'document':
          items.push(
            renderItem(
              `[document${block.source.name ? `: ${block.source.name}` : ''}]`,
              !isLead
            )
          );
          break;
        default:
          // redacted_thinking carries no readable text.
          break;
      }
    }
  }
  return items;
}

/**
 * Fits the items into `budgetTokens`. When the whole conversation is too
 * large, keeps the first user request, the latest compaction summary, and the
 * most recent items that still fit. The request and summary are truncated
 * when they alone would exceed the budget, and the summary takes at most half
 * of what the request leaves, so recent items keep room.
 */
function fitItemsToBudget(
  items: readonly RenderedItem[],
  compactionSummary: string | undefined,
  budgetTokens: number
): { texts: string[]; condensedNote?: string } {
  const total = items.reduce((sum, item) => sum + item.tokens, 0);
  if (total <= budgetTokens) {
    return { texts: items.map((item) => item.text) };
  }

  let remaining = budgetTokens;
  const requestIndex = items.findIndex((item) => item.isUserRequest);
  const request =
    requestIndex === -1
      ? undefined
      : truncateToTokens(items[requestIndex].text, remaining);
  if (request !== undefined) remaining -= estimateTextTokens(request);
  const summaryBudget = Math.floor(remaining / 2);
  const summary =
    compactionSummary && summaryBudget > 0
      ? truncateToTokens(
          `<summary>\n${compactionSummary}\n</summary>`,
          summaryBudget
        )
      : undefined;
  if (summary !== undefined) remaining -= estimateTextTokens(summary);

  // Walks back from the newest item. An item larger than half the room left
  // for recent items is skipped rather than ending the walk, so one huge tool
  // result does not cost every older item; any other item that does not fit
  // ends the walk, which keeps the kept items contiguous.
  const tailBudget = remaining;
  const tail: string[] = [];
  let skippedLarge = false;
  for (let i = items.length - 1; i > requestIndex; i--) {
    if (items[i].tokens <= remaining) {
      remaining -= items[i].tokens;
      tail.unshift(items[i].text);
    } else if (items[i].tokens > tailBudget / 2) {
      skippedLarge = true;
    } else {
      break;
    }
  }
  return {
    texts: [
      ...(summary !== undefined ? [summary] : []),
      ...(request !== undefined ? [request] : []),
      ...tail,
    ],
    condensedNote: condensedNote({
      summary: summary !== undefined,
      request: request !== undefined,
      skippedLarge,
    }),
  };
}

/**
 * Index of the first event after the lead message that issued
 * `previousToolUseId`, or of the Script call that ran it. Results of calls in
 * that message, including the worker's own report, then have no rendered call
 * and are left out.
 */
function findDeltaStart(
  events: readonly DroidMessageEvent[],
  previousToolUseId: string
): number | undefined {
  let anchorId = previousToolUseId;
  for (const { message } of events) {
    for (const block of blocksOf(message)) {
      if (block.type === 'tool_use' && block.id === previousToolUseId) {
        anchorId = block.script_execution?.outer_tool_use_id ?? anchorId;
      }
    }
  }
  const anchorIndex = events.findIndex(
    ({ message }) =>
      !isSidebandMessage(message) &&
      blocksOf(message).some(
        (block) => block.type === 'tool_use' && block.id === anchorId
      )
  );
  return anchorIndex === -1 ? undefined : anchorIndex + 1;
}

/**
 * Prompt lines carrying the lead's conversation for a worker: the whole
 * conversation for a new worker, or only what came after `previousToolUseId`
 * for a resumed one.
 */
function buildLeadConversationSection({
  events,
  previousToolUseId,
  compactionSummary,
  budgetTokens,
}: {
  events: readonly DroidMessageEvent[];
  /** The lead's Task call that last prompted this worker, on a resume. */
  previousToolUseId?: string;
  compactionSummary?: string;
  budgetTokens: number;
}): {
  lines: string[];
  itemCount: number;
  totalItems: number;
  condensed: boolean;
  anchorMissing: boolean;
} {
  const empty = {
    lines: [],
    itemCount: 0,
    totalItems: 0,
    condensed: false,
    anchorMissing: false,
  };
  let scope = events;
  if (previousToolUseId !== undefined) {
    const start = findDeltaStart(events, previousToolUseId);
    if (start === undefined) return { ...empty, anchorMissing: true };
    scope = events.slice(start);
  }
  const items = renderLeadItems(scope);
  if (items.length === 0) return empty;
  const { texts, condensedNote: note } = fitItemsToBudget(
    items,
    previousToolUseId === undefined ? compactionSummary : undefined,
    budgetTokens
  );
  return {
    lines: [
      '',
      previousToolUseId === undefined
        ? '## Lead conversation'
        : '## Lead conversation since your last report',
      previousToolUseId === undefined
        ? LEAD_CONVERSATION_FORK_INTRO
        : LEAD_CONVERSATION_RESUME_INTRO,
      ...(note ? [note] : []),
      '<lead_conversation>',
      ...texts,
      '</lead_conversation>',
    ],
    itemCount: texts.length,
    totalItems: items.length,
    condensed: note !== undefined,
    anchorMissing: false,
  };
}

/**
 * Reads the lead's transcript and renders it for a worker. When the transcript
 * cannot be read, or a resumed worker's previous call is not in it, the worker
 * gets a one-line note saying the conversation is missing, so it knows its
 * short instruction assumed context it does not have.
 */
export async function loadLeadConversationSection({
  leadSessionId,
  previousToolUseId,
  childModelId,
}: {
  leadSessionId: string | null | undefined;
  previousToolUseId?: string;
  childModelId: string;
}): Promise<string[]> {
  if (!leadSessionId) return [];
  const unavailable = ['', LEAD_CONVERSATION_UNAVAILABLE_NOTE];
  try {
    const sessionService = getSessionService();
    const [events, compaction] = await Promise.all([
      sessionService.getAllMessageEvents(leadSessionId),
      previousToolUseId === undefined
        ? sessionService.loadLatestCompactionSummary(leadSessionId)
        : null,
    ]);
    const budgetTokens = Math.floor(
      getSettingsService().getCompactionTokenLimitForModel(childModelId) *
        LEAD_CONVERSATION_BUDGET_FRACTION
    );
    const { lines, itemCount, totalItems, condensed, anchorMissing } =
      buildLeadConversationSection({
        events,
        previousToolUseId,
        compactionSummary: compaction?.summaryText,
        budgetTokens,
      });
    if (anchorMissing) {
      logWarn('[Tool] Lead conversation not attached', {
        baseSessionId: leadSessionId,
        reason: 'resume_anchor_missing',
        toolUseId: previousToolUseId,
        totalMessages: events.length,
      });
      return unavailable;
    }
    logInfo('[Tool] Rendered lead conversation for worker', {
      baseSessionId: leadSessionId,
      count: itemCount,
      totalCount: totalItems,
      truncated: condensed,
      maxInputTokens: budgetTokens,
    });
    return lines;
  } catch (error) {
    logWarn('[Tool] Lead conversation render failed', {
      baseSessionId: leadSessionId,
      reason: 'render_failed',
      error,
    });
    return unavailable;
  }
}
