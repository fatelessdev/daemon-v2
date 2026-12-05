import {
  MessageContentBlockType,
  serializeConversation,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { scrubSecrets } from '../secretScrubber';
import { CLASSIFIER_TOOL_PAYLOADS } from './constants';
import { ToolPayloadPolicy } from './enums';

import type {
  SerializeForClassifierOptions,
  ToolPayloadOptions,
} from './types';
import type {
  ContentBlock,
  FactoryDroidMessage,
  ToolResultBlock,
  ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * PR URLs, `owner/repo#n`, tracker URLs, and bare `ABC-123` keys. The stoplist
 * drops ubiquitous non-ticket prefixes (`UTF-8`, `SHA-256`, `ISO-8601`) so the
 * `Ids` policy is not satisfied by an encoding name.
 */
const IDENTIFIER_RE =
  /https?:\/\/(?:www\.)?(?:github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+|gitlab\.com\/[\w./-]+?\/-\/merge_requests\/\d+)|linear\.app\/[^\s/]+\/issue\/[A-Za-z][A-Za-z0-9]*-\d+|atlassian\.net\/browse\/[A-Za-z][A-Za-z0-9_]*-\d+|(?<![\w/@.-])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d{1,7}\b|(?<![\w/#-])[A-Z][A-Z0-9]{1,9}-\d{1,6}(?![\w-])/g;
const BARE_KEY_RE = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;
// Every entry has at least the two chars `BARE_KEY_RE` requires before the
// dash; a shorter one could never match.
const KEY_STOPLIST = new Set([
  'UTF',
  'SHA',
  'ISO',
  'RFC',
  'GPT',
  'HTTP',
  'HTTPS',
  'TLS',
  'SSL',
  'AES',
  'RSA',
  'CVE',
  'MD',
  'IPV',
  'ES',
  'PR',
  'TS',
  'MR',
  'ID',
]);

/** Whether `text` names a PR or tracker ticket (see `IDENTIFIER_RE`). */
function hasIdentifier(text: string): boolean {
  for (const match of text.matchAll(IDENTIFIER_RE)) {
    const candidate = match[0];
    if (
      BARE_KEY_RE.test(candidate) &&
      KEY_STOPLIST.has(candidate.slice(0, candidate.indexOf('-')))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Keeps the head and tail of a block longer than `cap`, each half the cap,
 * around a marker naming how much was removed. A block of exactly `cap` chars
 * is returned unchanged.
 *
 * Composed with `join` for the reason `clampClassifierTranscript` documents: a
 * `+` over two slices of a long text is a rope that pins the whole text.
 */
function clipText(text: string, cap: number): string {
  if (text.length <= cap) return text;
  // A cap that cannot bound anything keeps only the marker, as it does in
  // `clampClassifierTranscript`: with a NaN cap the slice bounds are NaN too,
  // so the "clip" would come back longer than the text it replaced.
  if (!(cap > 0)) return `…[${text.length} chars clipped]…`;
  const head = Math.floor(cap / 2);
  const tail = cap - head;
  return [
    text.slice(0, head),
    `…[${text.length - cap} chars clipped]…`,
    text.slice(text.length - tail),
  ].join('');
}

/**
 * A shown payload as the classifier receives it. Tool inputs (a `curl -H
 * 'Authorization: …'` command) and MCP results are never scrubbed at capture
 * the way shell output is, and the classifier may run on a model the user did
 * not pick, so every revealed payload is scrubbed here. Scrubbing precedes
 * clipping so a token the clip seam would split is still recognized whole.
 */
function renderPayload(text: string, cap: number): string {
  return clipText(scrubSecrets(text), cap);
}

// Mirrors the un-abbreviated `tool_result` branch of
// `packages/droid-sdk-core/src/protocol/sessionV2/serializeConversation.ts`,
// including rendering document blocks as `[Image]`; that branch is private to
// the serializer and the abbreviated path never reaches it.
function toolResultText(block: ToolResultBlock): string {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) {
    return block.content
      .map((part) =>
        part.type === MessageContentBlockType.Text ? part.text : '[Image]'
      )
      .join('\n');
  }
  return '';
}

function longestPrefixMatch<T>(
  entries: Readonly<Record<string, T>>,
  name: string
): T | undefined {
  let best: { length: number; value: T } | undefined;
  for (const [pattern, value] of Object.entries(entries)) {
    if (pattern === '*' || !pattern.endsWith('*')) continue;
    const prefix = pattern.slice(0, -1);
    if (name.startsWith(prefix) && (!best || prefix.length > best.length)) {
      best = { length: prefix.length, value };
    }
  }
  return best?.value;
}

/** Exact tool name, then the longest `prefix*` entry, then `*`, else `None`. */
function resolveToolPolicy(
  tools: Readonly<Record<string, ToolPayloadPolicy>>,
  name: string
): ToolPayloadPolicy {
  return (
    tools[name] ??
    longestPrefixMatch(tools, name) ??
    tools['*'] ??
    ToolPayloadPolicy.None
  );
}

/** The `inputFields` entry for a tool; undefined keeps every field. */
function inputFieldsFor(
  fields: Readonly<Record<string, readonly string[]>>,
  name: string
): readonly string[] | undefined {
  return fields[name] ?? longestPrefixMatch(fields, name);
}

/** The input JSON the model sees: every field, or only `inputFields[tool]`. */
function serializedInput(
  block: ToolUseBlock,
  fields: Readonly<Record<string, readonly string[]>>
): string {
  const keep = inputFieldsFor(fields, block.name);
  if (!keep) return JSON.stringify(block.input);
  const picked: Record<string, unknown> = {};
  for (const key of keep) {
    if (Object.hasOwn(block.input, key)) picked[key] = block.input[key];
  }
  return JSON.stringify(picked);
}

function toolUsePolicy(
  block: ToolUseBlock,
  options: ToolPayloadOptions
): ToolPayloadPolicy {
  const base = resolveToolPolicy(options.tools, block.name);
  if (base === ToolPayloadPolicy.None) return base;
  const { command } = block.input;
  if (
    options.commandFilter &&
    typeof command === 'string' &&
    !options.commandFilter.test(command)
  ) {
    return options.commandFilterPolicy;
  }
  return base;
}

/**
 * Whether `policy` shows `part`. `textFor` is read only by `Ids`, so the
 * abbreviated majority of blocks never pays to flatten a result or stringify
 * an input.
 */
function includesPart(
  policy: ToolPayloadPolicy,
  part: ToolPayloadPolicy.Input | ToolPayloadPolicy.Result,
  textFor: () => string
): boolean {
  switch (policy) {
    case ToolPayloadPolicy.Both:
      return true;
    case ToolPayloadPolicy.None:
      return false;
    case ToolPayloadPolicy.Ids:
      return hasIdentifier(textFor());
    case ToolPayloadPolicy.Input:
    case ToolPayloadPolicy.Result:
      return policy === part;
    default: {
      const exhaustive: never = policy;
      return exhaustive;
    }
  }
}

interface ToolUseDecision {
  name: string;
  policy: ToolPayloadPolicy;
}

/**
 * The payload rendering of a selected tool block, or undefined for a block
 * that should keep `serializeConversation`'s abbreviated form. The bracket
 * markers deliberately match the abbreviated `[Tool: Name]` prefix: the
 * `TOOL_CALL:` / `TOOL_RESULT:` markers of the un-abbreviated serializer made
 * DeepSeek lose track of which role was speaking (5 role-confusion rows and 3
 * timeouts on the bench; 0 with brackets).
 */
function renderToolPayload(
  block: ContentBlock,
  decisions: ReadonlyMap<string, ToolUseDecision>,
  options: ToolPayloadOptions
): string | undefined {
  switch (block.type) {
    case MessageContentBlockType.ToolUse: {
      const policy = decisions.get(block.id)?.policy ?? ToolPayloadPolicy.None;
      if (
        !includesPart(policy, ToolPayloadPolicy.Input, () =>
          JSON.stringify(block.input)
        )
      ) {
        return undefined;
      }
      const shown = serializedInput(block, options.inputFields);
      return `[Tool: ${block.name}] input=${renderPayload(shown, options.clip)}`;
    }
    case MessageContentBlockType.ToolResult: {
      const use = decisions.get(block.toolUseId);
      const policy =
        use?.policy ?? options.tools['*'] ?? ToolPayloadPolicy.None;
      if (
        !includesPart(policy, ToolPayloadPolicy.Result, () =>
          toolResultText(block)
        )
      ) {
        return undefined;
      }
      const content = renderPayload(toolResultText(block), options.clip);
      return use
        ? `[Tool result: ${use.name}] ${content}`
        : `[Tool result] ${content}`;
    }
    default:
      return undefined;
  }
}

/**
 * Replaces each tool block the policy selects with a text block carrying its
 * rendered payload; returns the same message object when nothing is selected.
 * Text blocks pass through `serializeConversation` verbatim, which is what
 * lets everything else (headers, ids, thinking, images) stay owned there.
 */
function revealToolPayloads(
  message: FactoryDroidMessage,
  decisions: ReadonlyMap<string, ToolUseDecision>,
  options: ToolPayloadOptions
): FactoryDroidMessage {
  if (!Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map((block): ContentBlock => {
    const text = renderToolPayload(block, decisions, options);
    if (text === undefined) return block;
    changed = true;
    return { type: MessageContentBlockType.Text, text };
  });
  return changed ? { ...message, content } : message;
}

/**
 * Policy per tool_use id across the whole window, so a tool_result inherits
 * the policy of the call it answers. A result whose call lies outside the
 * window (the incremental tail can start on a user message of results) has no
 * entry and falls back to `*`, which keeps unlisted tools abbreviated.
 */
function decideToolUses(
  messages: readonly FactoryDroidMessage[],
  options: ToolPayloadOptions
): ReadonlyMap<string, ToolUseDecision> {
  const decisions = new Map<string, ToolUseDecision>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== MessageContentBlockType.ToolUse) continue;
      decisions.set(block.id, {
        name: block.name,
        policy: toolUsePolicy(block, options),
      });
    }
  }
  return decisions;
}

/**
 * Serializes a classifier window like `serializeConversation(window,
 * { abbreviateTools: true, includeMessageIds, neutralLabels })`, except that
 * tool_use and tool_result blocks selected by `toolPayloads` render with their
 * payload: `[Tool: Name] input=<json>` and `[Tool result: Name] <content>`.
 * Unselected tool blocks, and everything else, are left to
 * `serializeConversation`, so with every policy `None` the output is
 * byte-identical to the abbreviated transcript.
 *
 * Use for rubrics that must recover artifacts (PR URLs, ticket keys, commit
 * hashes) from tool output; keep `serializeConversation` for rubrics that
 * judge the dialogue alone. Shared between the CLI live path and the backend
 * backfill engine, like `computeWindowMetrics`, so a rubric reads the same
 * transcript on both.
 */
export function serializeForClassifier(
  messages: readonly FactoryDroidMessage[],
  {
    includeMessageIds,
    neutralLabels,
    toolPayloads = CLASSIFIER_TOOL_PAYLOADS,
  }: SerializeForClassifierOptions
): string {
  const decisions = decideToolUses(messages, toolPayloads);
  const revealed = messages.map((message) =>
    revealToolPayloads(message, decisions, toolPayloads)
  );
  return serializeConversation(revealed, {
    abbreviateTools: true,
    includeMessageIds,
    neutralLabels,
  });
}
