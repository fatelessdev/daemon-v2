import {
  ContextCategoryColorKey,
  ContextMapBlockKind,
  ContextMapItemCompaction,
  type ContextMap,
  type ContextMapBlock,
  type GetContextBreakdownResult,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
  type ContentBlock,
  type FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { approxTokensFromChars } from '@factory/utils/llm';
import { isSessionTurnUserMessage } from '@factory/utils/session';

import { isUnifiedToolsReminder } from '@/agent/deferredTools';
import { assembleRequestHistory } from '@/agent/requestAssembly';
import {
  classifySystemReminder,
  escapeRegex,
  splitSystemReminders,
} from '@/commands/contextUtils';
import {
  isInjectedSummaryMessage,
  resolveSummarySuffixStart,
  summaryEnvironmentText,
} from '@/hooks/compaction/CompactionManager';
import type { LastSummaryMeta } from '@/hooks/compaction/types';
import { SYSTEM_INSTRUCTIONS_BLOCK_ID } from '@/services/constants';
import { isAvailableSkillsReminder } from '@/skills/availableSkillsReminder';
import { isAvailableSubagentsReminder } from '@/tools/descriptions/taskToolDescription';
import { SKIPPED_GUIDELINE_NOTE_PREFIX } from '@/utils/constants';
import { measureContentBlockChars } from '@/utils/contextMeasurement';
import { ContextPartName, GuidelineTag } from '@/utils/enums';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { isHookContextRow } from '@/utils/messageUtils';
import {
  getStartupGuidelineBlocks,
  isPersonalInstructionsBlock,
  renderBlock,
} from '@/utils/systemInfo';
import {
  isTrustedReminderMessage,
  lastReminderTextMatching,
} from '@/utils/systemReminderUtils';
import type {
  CompactionPair,
  MeasuredBlock,
  MeasuredItem,
  RequestSource,
  SystemInfo,
  SystemReminder,
  SystemReminderKind,
} from '@/utils/types';

const CONVERSATION_ORDER = [
  ContextMapBlockKind.Environment,
  ContextMapBlockKind.Instructions,
  ContextMapBlockKind.Skills,
  ContextMapBlockKind.Agents,
  ContextMapBlockKind.Summary,
  ContextMapBlockKind.User,
  ContextMapBlockKind.Assistant,
  ContextMapBlockKind.Thinking,
  ContextMapBlockKind.ToolUse,
];

const BLOCK_LABELS: Partial<Record<ContextMapBlockKind, string>> = {
  [ContextMapBlockKind.Environment]: 'Environment',
  [ContextMapBlockKind.Instructions]: 'Instructions',
  [ContextMapBlockKind.Skills]: 'Skills',
  [ContextMapBlockKind.Agents]: 'Custom agents',
  [ContextMapBlockKind.Summary]: 'Summary',
  [ContextMapBlockKind.User]: 'User prompts',
  [ContextMapBlockKind.Assistant]: 'Assistant',
  [ContextMapBlockKind.Thinking]: 'Thinking',
};

/** The legacy category each block kind counts toward. */
const KIND_CATEGORIES: Readonly<
  Record<ContextMapBlockKind, ContextCategoryColorKey>
> = {
  [ContextMapBlockKind.System]: ContextCategoryColorKey.SystemPrompt,
  [ContextMapBlockKind.Tools]: ContextCategoryColorKey.SystemTools,
  [ContextMapBlockKind.Mcp]: ContextCategoryColorKey.McpTools,
  [ContextMapBlockKind.Environment]: ContextCategoryColorKey.UserInfo,
  [ContextMapBlockKind.Instructions]: ContextCategoryColorKey.AgentsMd,
  [ContextMapBlockKind.Agents]: ContextCategoryColorKey.CustomAgents,
  [ContextMapBlockKind.Skills]: ContextCategoryColorKey.Skills,
  [ContextMapBlockKind.Summary]: ContextCategoryColorKey.Messages,
  [ContextMapBlockKind.User]: ContextCategoryColorKey.Messages,
  [ContextMapBlockKind.Assistant]: ContextCategoryColorKey.Messages,
  [ContextMapBlockKind.Thinking]: ContextCategoryColorKey.Messages,
  [ContextMapBlockKind.ToolUse]: ContextCategoryColorKey.Messages,
};

const CATEGORY_NAMES: Readonly<Record<ContextCategoryColorKey, string>> = {
  [ContextCategoryColorKey.SystemPrompt]: 'System prompt',
  [ContextCategoryColorKey.SystemTools]: 'System tools',
  [ContextCategoryColorKey.McpTools]: 'MCP tools',
  [ContextCategoryColorKey.UserInfo]: 'User info',
  [ContextCategoryColorKey.AgentsMd]: 'AGENTS.md',
  [ContextCategoryColorKey.CustomAgents]: 'Custom agents',
  [ContextCategoryColorKey.Skills]: 'Skills',
  [ContextCategoryColorKey.Messages]: 'Messages',
};

const TOOL_INPUT_LABEL_KEYS = [
  'file_path',
  'path',
  'command',
  'pattern',
  'query',
  'url',
  'skill',
  'description',
  'prompt',
];

// Each instruction file opens with its path (`## /repo/AGENTS.md` from discovery,
// `% cat <path>` from the environment block or the personal instructions block)
// on the line right above its wrapped content or its not-loaded note. Requiring that line keeps
// `git status --branch`'s `## main...origin/main` out.
const INSTRUCTION_FILE_HEADING = new RegExp(
  `^(?:## |% cat )(.+)\\n(?:<(${Object.values(GuidelineTag).join('|')})>|${escapeRegex(SKIPPED_GUIDELINE_NOTE_PREFIX)})`,
  'gm'
);

/**
 * The instruction files a reminder carries, in order. `wrapGuidelineContent`
 * escapes guideline tags inside file content, so a file's wrapped content
 * ends at the first close tag of its kind, and the next heading is sought
 * only past it. Text written before that escaping splits the same way unless
 * a file's own text closes its tag and then forges a file heading.
 */
function instructionFiles(text: string): { label: string; start: number }[] {
  const files: { label: string; start: number }[] = [];
  INSTRUCTION_FILE_HEADING.lastIndex = 0;
  for (
    let heading = INSTRUCTION_FILE_HEADING.exec(text);
    heading;
    heading = INSTRUCTION_FILE_HEADING.exec(text)
  ) {
    files.push({ label: heading[1], start: heading.index });
    const tag = heading[2];
    const end = text.indexOf(
      tag ? `</${tag}>` : '\n',
      INSTRUCTION_FILE_HEADING.lastIndex
    );
    INSTRUCTION_FILE_HEADING.lastIndex = end === -1 ? text.length : end;
  }
  return files;
}

/**
 * A measured block as the map sends it: each item's chars approximated as
 * tokens, items that round to none dropped, and the block itself dropped when
 * no item is left.
 */
export function toBlock(block: MeasuredBlock): ContextMapBlock | undefined {
  const items = block.items
    .map(({ chars, ...item }) => ({
      ...item,
      tokens: approxTokensFromChars(chars),
    }))
    .filter((item) => item.tokens > 0);
  return items.length > 0 ? { ...block, items } : undefined;
}

/**
 * The system prompt's map blocks from its block texts: the prompt, and the
 * personal instruction files its personal instructions block carries, under
 * Instructions. A file runs from its heading to the next one or to the end
 * of the block; every other block is prompt, whatever it quotes.
 */
export function systemPromptBlocks(
  blockTexts: readonly string[]
): ContextMapBlock[] {
  let promptChars = 0;
  const files: MeasuredItem[] = [];
  for (const text of blockTexts) {
    const starts = isPersonalInstructionsBlock(text)
      ? instructionFiles(text)
      : [];
    promptChars += starts[0]?.start ?? text.length;
    starts.forEach(({ label, start }, i) => {
      files.push({
        label,
        chars: (starts[i + 1]?.start ?? text.length) - start,
      });
    });
  }
  return [
    toBlock({
      id: ContextMapBlockKind.System,
      label: 'System prompt',
      kind: ContextMapBlockKind.System,
      items: [{ label: 'System prompt', chars: promptChars }],
    }),
    toBlock({
      id: SYSTEM_INSTRUCTIONS_BLOCK_ID,
      label: ContextPartName.PersonalInstructions,
      kind: ContextMapBlockKind.Instructions,
      items: files,
    }),
  ].filter((block): block is ContextMapBlock => block !== undefined);
}

/** What a block holds. */
export function blockTokens(block: ContextMapBlock): number {
  return block.items.reduce((sum, item) => sum + item.tokens, 0);
}

/** What a list of blocks holds. */
export function mapTokens(blocks: readonly ContextMapBlock[]): number {
  return blocks.reduce((sum, block) => sum + blockTokens(block), 0);
}

/** The legacy category totals: what the window holds now, by bucket. */
export function categoriesFromMap(
  blocks: readonly ContextMapBlock[]
): GetContextBreakdownResult['categories'] {
  return Object.values(ContextCategoryColorKey).map((colorKey) => ({
    name: CATEGORY_NAMES[colorKey],
    colorKey,
    tokens: mapTokens(
      blocks.filter((block) => KIND_CATEGORIES[block.kind] === colorKey)
    ),
  }));
}

/**
 * The first line with text, whole: two items that share a long prefix keep
 * apart, and only the painter clips a name to the room it has.
 */
function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((l) =>
        l
          .replace(/^[#>\s]+/, '')
          .replace(/\s+/g, ' ')
          .trim()
      )
      .find((l) => l.length > 0) ?? ''
  );
}

/** The input field that best names a tool call. */
export function toolInputLabel(input: Record<string, unknown>): string {
  const isString = (value: unknown): value is string =>
    typeof value === 'string';
  return firstLine(
    TOOL_INPUT_LABEL_KEYS.map((key) => input[key]).find(isString) ??
      Object.values(input).find(isString) ??
      JSON.stringify(input)
  );
}

interface ReminderItem {
  kind: SystemReminderKind;
  label: string;
  /** The span of the reminder the item is. */
  text: string;
}

/**
 * A reminder's items: one per instruction file it carries, plus its lead-in
 * under the reminder's own kind (the environment block's system info). A
 * discovery reminder's lead-in only frames its files, so it counts with the
 * first one.
 */
function reminderItems(
  reminder: SystemReminder,
  kind: SystemReminderKind
): ReminderItem[] {
  const { text } = reminder;
  const starts = instructionFiles(text);
  const framing =
    kind === ContextMapBlockKind.Instructions && starts.length > 0;
  const files = starts.map(({ label, start }, i): ReminderItem => ({
    kind: ContextMapBlockKind.Instructions,
    label,
    text: text.slice(framing && i === 0 ? 0 : start, starts[i + 1]?.start),
  }));
  if (framing) return files;
  return [
    {
      kind,
      label: firstLine(reminder.body),
      text: text.slice(0, starts[0]?.start),
    },
    ...files,
  ];
}

/**
 * A summary's environment block, split by the startup files its stored system
 * info lists. The block's text is frozen when the summary is written and can
 * predate guideline tag escaping, so it is measured from that list, never
 * parsed. Each file is the span of the text where its block sits as the
 * reminder sends it (reminder tags escaped), taken in the text's order, which
 * need not be the list's: builds that rendered personal files in this block
 * put them after every project file. Files the text lacks or that overlap an
 * earlier span are skipped, so the files never outgrow the text: system info
 * regenerated after an incompatible load can list files the text lacks.
 */
function summaryEnvironmentItems(
  reminder: SystemReminder,
  systemInfo: SystemInfo | undefined
): ReminderItem[] {
  const spans = (systemInfo ? getStartupGuidelineBlocks(systemInfo) : [])
    .map((block) => {
      const rendered = escapeUserMessageSystemTags(renderBlock(block));
      return { block, rendered, start: reminder.text.indexOf(rendered) };
    })
    .filter(({ start }) => start !== -1)
    .sort((a, b) => a.start - b.start);
  const files: ReminderItem[] = [];
  let environment = '';
  let cursor = 0;
  for (const { block, rendered, start } of spans) {
    if (start < cursor) continue;
    environment += reminder.text.slice(cursor, start);
    cursor = start + rendered.length;
    files.push({
      kind: ContextMapBlockKind.Instructions,
      label: block.cmd.replace(/^cat /, ''),
      text: rendered,
    });
  }
  return [
    {
      kind: ContextMapBlockKind.Environment,
      label: firstLine(reminder.body),
      text: environment + reminder.text.slice(cursor),
    },
    ...files,
  ];
}

/**
 * A text block's reminders and the text around them. Only a CLI-authored
 * carrier holds real reminders: anywhere else a reminder tag is quoted text.
 */
function splitTrustedReminders(
  text: string,
  trusted: boolean
): { reminders: SystemReminder[]; rest: string } {
  return trusted ? splitSystemReminders(text) : { reminders: [], rest: text };
}

function isHumanTurn(message: FactoryDroidMessage): boolean {
  const trusted = isTrustedReminderMessage(message);
  return (
    isSessionTurnUserMessage(message) &&
    !isHookContextRow(message) &&
    message.content.some(
      (block) =>
        block.type === MessageContentBlockType.Image ||
        block.type === MessageContentBlockType.Document ||
        (block.type === MessageContentBlockType.Text &&
          splitTrustedReminders(block.text, trusted).rest.trim().length > 0)
    )
  );
}

/**
 * The catalogs request assembly re-attaches: the last trusted copy of each,
 * which a request sends after its summary in a row minted for that request
 * alone.
 */
const STABLE_REMINDER_MATCHERS = [
  isUnifiedToolsReminder,
  isAvailableSkillsReminder,
  isAvailableSubagentsReminder,
];

/** The request the agent loop assembles from `source` between turns. */
function assembleRequest({
  history,
  summary,
}: RequestSource): FactoryDroidMessage[] {
  return assembleRequestHistory({
    rawHistory: history,
    lastSummary: summary,
    reminders: STABLE_REMINDER_MATCHERS.flatMap((matches) => {
      const text = lastReminderTextMatching(history, matches);
      return text ? [text] : [];
    }),
    preserveTrailingAssistantMessages: true,
  });
}

/** A measured item and the block it files under. */
interface MeasuredEntry {
  kind: ContextMapBlockKind;
  /** The tool or summary whose block it joins instead of its kind's. */
  group?: string;
  item: MeasuredItem;
  /** What the item is (see {@link itemKey}); none in a summary. */
  key?: string;
}

/**
 * What an item is: a tool call by its id, a copy of a catalog request
 * assembly re-attaches by its text in no row, any other text block by its
 * row and text, any other block by its row and type. Only text blocks
 * enter or leave a row between requests (collapsed or pruned reminders,
 * appended notes); any other block opens the row's one prose or thinking
 * item, and a transcript keeps a PDF without its payload.
 */
function itemKey(message: FactoryDroidMessage, block: ContentBlock): string {
  if (block.type === MessageContentBlockType.ToolUse)
    return JSON.stringify([block.id]);
  if (block.type === MessageContentBlockType.ToolResult)
    return JSON.stringify([block.toolUseId]);
  if (block.type !== MessageContentBlockType.Text)
    return JSON.stringify([message.id, block.type]);
  const reattached =
    isTrustedReminderMessage(message) &&
    STABLE_REMINDER_MATCHERS.some((matches) => matches(block.text));
  return JSON.stringify([reattached ? null : message.id, block.text]);
}

/** The entries as map blocks, in conversation order. */
function toBlocks(entries: readonly MeasuredEntry[]): ContextMapBlock[] {
  const blocks = new Map<string, MeasuredBlock>();
  for (const { kind, group, item } of entries) {
    const id = group === undefined ? kind : `${kind}:${group}`;
    const block = blocks.get(id);
    if (block) block.items.push(item);
    else
      blocks.set(id, {
        id,
        kind,
        label: group ?? BLOCK_LABELS[kind] ?? kind,
        items: [item],
      });
  }
  return [...blocks.values()]
    .sort(
      (a, b) =>
        CONVERSATION_ORDER.indexOf(a.kind) - CONVERSATION_ORDER.indexOf(b.kind)
    )
    .flatMap((block) => toBlock(block) ?? []);
}

/**
 * The conversation's share of the map: every item the next request carries,
 * each tagged with its human turn. Given the pair of requests the latest
 * compaction told apart, the window it found is measured as well, from the
 * stored history alone. What the compaction kept is what the produced
 * request carries after its summary, item by item: before the compaction an
 * item it does not carry was summarized, and after it an item it did not
 * carry is added. Items match by {@link itemKey}: within their row, but for
 * a re-attached catalog, which matches by its text. A summary is never carried,
 * so the replaced request's is summarized and the latest is added.
 */
export function measureConversation({
  history,
  latest,
  compaction,
}: {
  history: readonly FactoryDroidMessage[];
  latest?: LastSummaryMeta;
  /** The requests `latest` replaced and produced. */
  compaction?: CompactionPair;
}): ContextMap {
  const stored = compaction?.replaced.history ?? [];
  const storedIds = new Set(stored.map((message) => message.id));
  // Numbered over the whole session: the stored history runs from the
  // session start, and after a reload the live history holds only the
  // retained suffix, so a turn keeps its number across views and compactions.
  const numbered = compaction
    ? [
        ...stored,
        ...history.slice(
          history.findLastIndex((message) => storedIds.has(message.id)) + 1
        ),
      ]
    : history;
  const turns = new Map<string, number>();
  let humanTurns = 0;
  for (const message of numbered) {
    if (isHumanTurn(message)) humanTurns += 1;
    turns.set(message.id, humanTurns);
  }

  const measureRequest = (
    source: RequestSource,
    summaryLabel: ContextPartName
  ): MeasuredEntry[] => {
    const entries: MeasuredEntry[] = [];
    const toolItems = new Map<string, MeasuredItem>();
    let turn = 0;

    for (const message of assembleRequest(source)) {
      const summary = isInjectedSummaryMessage(message)
        ? source.summary
        : undefined;
      // What the request assembled sits in the turn of what precedes it; a
      // summary sits in its anchor's.
      turn = turns.get((summary ? summary.anchorId : message.id) ?? '') ?? turn;
      const messageTurn = turn || undefined;
      const environmentText = summary && summaryEnvironmentText(summary);
      // A summary is CLI-built, so the environment block it carries is real.
      const trusted =
        summary !== undefined || isTrustedReminderMessage(message);
      const proseKind = summary
        ? ContextMapBlockKind.Summary
        : message.role === MessageRole.User
          ? ContextMapBlockKind.User
          : ContextMapBlockKind.Assistant;
      const proseGroup = summary && summaryLabel;
      let prose: MeasuredItem | undefined;
      let thinking: MeasuredItem | undefined;

      for (const block of message.content) {
        /** Opens an empty item for `block` under its kind's block, or `group`'s. */
        const collect = (
          kind: ContextMapBlockKind,
          label: string,
          group?: string
        ): MeasuredItem => {
          const item = { label, chars: 0, turn: messageTurn };
          const key = summary ? undefined : itemKey(message, block);
          entries.push({ kind, group, item, key });
          return item;
        };
        switch (block.type) {
          case MessageContentBlockType.Text: {
            // Only the summary's own environment block holds its startup
            // files; a reminder quoted in the summary prose is measured like
            // any other.
            const isSummaryEnvironment =
              environmentText !== undefined && block.text === environmentText;
            const { reminders, rest } = splitTrustedReminders(
              block.text,
              trusted
            );
            for (const reminder of reminders) {
              const kind = classifySystemReminder(reminder.body);
              if (!kind) continue;
              const items = isSummaryEnvironment
                ? summaryEnvironmentItems(reminder, summary?.systemInfo)
                : reminderItems(reminder, kind);
              for (const item of items)
                collect(item.kind, item.label).chars += item.text.length;
            }
            if (rest.length === 0) break;
            // Each summary is its own block, so the one a phase shows keeps
            // its name.
            prose ??= collect(
              proseKind,
              proseGroup ?? firstLine(rest),
              proseGroup
            );
            prose.chars += rest.length;
            break;
          }
          case MessageContentBlockType.Thinking:
          case MessageContentBlockType.RedactedThinking:
            thinking ??= collect(
              ContextMapBlockKind.Thinking,
              block.type === MessageContentBlockType.Thinking
                ? firstLine(block.thinking)
                : ContextPartName.RedactedThinking
            );
            thinking.chars += measureContentBlockChars(block);
            break;
          case MessageContentBlockType.ToolUse: {
            const call = collect(
              ContextMapBlockKind.ToolUse,
              toolInputLabel(block.input),
              block.name
            );
            call.chars += measureContentBlockChars(block);
            toolItems.set(block.id, call);
            break;
          }
          case MessageContentBlockType.ToolResult: {
            const call =
              toolItems.get(block.toolUseId) ??
              collect(
                ContextMapBlockKind.ToolUse,
                ContextPartName.OrphanResult,
                ContextPartName.OrphanTool
              );
            call.chars += measureContentBlockChars(block);
            break;
          }
          default:
            prose ??= collect(proseKind, block.type, proseGroup);
            prose.chars += measureContentBlockChars(block);
        }
      }
    }
    return entries;
  };

  const next = measureRequest(
    { history, summary: latest },
    ContextPartName.CompactionSummary
  );
  const compactedAt = Date.parse(latest?.createdAt ?? '');
  if (!latest || !compaction || Number.isNaN(compactedAt)) {
    return { blocks: toBlocks(next) };
  }

  const produced = measureRequest(
    compaction.produced,
    ContextPartName.CompactionSummary
  );
  const carried = new Set(produced.flatMap(({ key }) => key ?? []));
  const unlessCarried =
    (tag: ContextMapItemCompaction) =>
    (entry: MeasuredEntry): MeasuredEntry =>
      entry.key !== undefined && carried.has(entry.key)
        ? entry
        : { ...entry, item: { ...entry.item, compaction: tag } };
  return {
    blocks: toBlocks(next.map(unlessCarried(ContextMapItemCompaction.Added))),
    compaction: {
      createdAt: compactedAt,
      // The rows the replaced request sent, split as request assembly splits
      // them, so an anchor it cannot resolve folds nothing here too.
      removedCount: resolveSummarySuffixStart(
        compaction.replaced.history.slice(
          resolveSummarySuffixStart(
            compaction.replaced.history,
            compaction.replaced.summary
          )
        ),
        compaction.produced.summary
      ),
      before: toBlocks(
        measureRequest(
          compaction.replaced,
          ContextPartName.EarlierCompactionSummary
        ).map(unlessCarried(ContextMapItemCompaction.Summarized))
      ),
      producedTokens: produced.reduce(
        (sum, { item }) => sum + approxTokensFromChars(item.chars),
        0
      ),
    },
  };
}
