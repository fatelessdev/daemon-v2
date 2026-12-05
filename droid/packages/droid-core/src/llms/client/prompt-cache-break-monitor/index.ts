import { createHash } from 'node:crypto';

import { logWarn } from '@factory/logging';

import type { PromptCacheBreakMonitorInput } from '../types';
import type { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';

interface PromptCacheSegmentInput {
  label: string;
  value: unknown;
}

/**
 * What a session's baseline keeps of each prompt segment: enough to compare
 * the next request against, never the prompt text itself.
 */
interface PromptCacheSegmentSnapshot {
  label: string;
  /** Text segments may grow in place when they end the previous request. */
  isText: boolean;
  length: number;
  hash: string;
}

interface PromptCacheRequestSnapshot {
  assistantMessageId: string;
  providerPath: string;
  modelId: string;
  apiProvider?: ApiProvider;
  segments: PromptCacheSegmentSnapshot[];
}

interface PromptCachePrefixResult {
  isPrefix: boolean;
  firstMismatchIndex?: number;
}

const NON_PROMPT_REQUEST_KEYS = new Set([
  'frequency_penalty',
  'generationConfig',
  'include',
  'inferenceConfig',
  'max_completion_tokens',
  'max_output_tokens',
  'max_tokens',
  'metadata',
  'model',
  'n',
  'parallel_tool_calls',
  'presence_penalty',
  'prompt_cache_key',
  'prompt_cache_retention',
  'reasoning',
  'reasoning_effort',
  'safety_identifier',
  'service_tier',
  'stop',
  'stop_sequences',
  'store',
  'stream',
  'stream_options',
  'temperature',
  'tool_choice',
  'top_k',
  'top_p',
  'user',
]);
/**
 * Bedrock Converse carries Claude's Anthropic request fields in
 * `additionalModelRequestFields`, beside generation settings. These two are
 * rendered into the prompt, as they are on the Anthropic Messages request.
 * https://platform.claude.com/docs/en/build-with-claude/prompt-caching#what-invalidates-the-cache
 */
const PROMPT_ADDITIONAL_MODEL_REQUEST_KEYS = ['output_config', 'thinking'];
const APPENDABLE_PROMPT_REQUEST_KEYS = new Set([
  'contents',
  'input',
  'messages',
]);
// A process serving more sessions than this drops the least recently used
// baselines, and each dropped session's next break goes unreported.
const MAX_MONITORED_SESSIONS = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePromptCacheValue(
  value: unknown,
  seen = new WeakSet<object>()
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizePromptCacheValue(item, seen));
  }

  if (!isRecord(value)) {
    return value;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  // Code-unit key order: this runs on every outgoing request over every tool
  // schema, and locale collation costs several milliseconds to initialize.
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const nestedValue = value[key];
    if (key === 'cache_control' || nestedValue === undefined) continue;
    const normalizedValue = normalizePromptCacheValue(nestedValue, seen);
    if (key === '__proto__') {
      // Plain assignment would set the prototype instead of an own property.
      Object.defineProperty(normalized, key, {
        value: normalizedValue,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      normalized[key] = normalizedValue;
    }
  }
  seen.delete(value);
  return normalized;
}

function stringifyPromptCacheSegment(value: unknown): string {
  try {
    return JSON.stringify(normalizePromptCacheValue(value));
  } catch (error) {
    logWarn(
      '[Prompt-Caching] Failed to serialize prompt segment for prefix check',
      { cause: error }
    );
    return '{}';
  }
}

function hashPromptCacheText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/** A segment of the request being recorded, before its text is dropped. */
interface PromptCacheSegment extends PromptCacheSegmentSnapshot {
  value: string;
}

function createPromptCacheSegment(
  segment: PromptCacheSegmentInput
): PromptCacheSegment {
  const isText = typeof segment.value === 'string';
  const value = isText
    ? (segment.value as string)
    : stringifyPromptCacheSegment(segment.value);
  return {
    label: segment.label,
    isText,
    value,
    length: value.length,
    hash: hashPromptCacheText(value),
  };
}

function toPromptCacheSegmentSnapshot({
  label,
  isText,
  length,
  hash,
}: PromptCacheSegment): PromptCacheSegmentSnapshot {
  return { label, isText, length, hash };
}

function getSegmentObjectWithoutKey(
  value: Record<string, unknown>,
  omittedKey: string
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== omittedKey)
  );
}

function getSingleTextBlockValue(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length !== 1) {
    return undefined;
  }

  const block = value[0];
  if (!isRecord(block) || typeof block.text !== 'string') {
    return undefined;
  }
  if (
    typeof block.type === 'string' &&
    !['input_text', 'output_text', 'text'].includes(block.type)
  ) {
    return undefined;
  }

  const promptKeys = Object.keys(block).filter(
    (key) => key !== 'cache_control'
  );
  return promptKeys.every((key) => key === 'type' || key === 'text')
    ? block.text
    : undefined;
}

function getPromptSegmentRoleSuffix(value: unknown): string {
  if (typeof value !== 'object' || value === null || !('role' in value)) {
    return '';
  }

  const role = (value as { role?: unknown }).role;
  return typeof role === 'string' ? `.${role}` : '';
}

function promptStructuredSegments(
  labelPrefix: string,
  value: unknown
): PromptCacheSegmentInput[] {
  if (value == null) {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      promptStructuredSegments(
        `${labelPrefix}.${index}${getPromptSegmentRoleSuffix(item)}`,
        item
      )
    );
  }

  if (typeof value !== 'object') {
    return [{ label: labelPrefix, value }];
  }

  const record = value as Record<string, unknown>;
  const singleTextContent = getSingleTextBlockValue(record.content);
  if (singleTextContent !== undefined) {
    return [
      {
        label: `${labelPrefix}.metadata`,
        value: getSegmentObjectWithoutKey(record, 'content'),
      },
      { label: `${labelPrefix}.content`, value: singleTextContent },
    ];
  }

  const nestedPromptKey = Array.isArray(record.content)
    ? 'content'
    : Array.isArray(record.parts)
      ? 'parts'
      : undefined;

  if (nestedPromptKey) {
    return [
      {
        label: `${labelPrefix}.metadata`,
        value: getSegmentObjectWithoutKey(record, nestedPromptKey),
      },
      ...promptStructuredSegments(
        `${labelPrefix}.${nestedPromptKey}`,
        record[nestedPromptKey]
      ),
    ];
  }

  if (typeof record.content === 'string') {
    return [
      {
        label: `${labelPrefix}.metadata`,
        value: getSegmentObjectWithoutKey(record, 'content'),
      },
      { label: `${labelPrefix}.content`, value: record.content },
    ];
  }

  if (typeof record.text === 'string') {
    return [
      {
        label: `${labelPrefix}.metadata`,
        value: getSegmentObjectWithoutKey(record, 'text'),
      },
      { label: `${labelPrefix}.text`, value: record.text },
    ];
  }

  return [{ label: labelPrefix, value }];
}

function isDeferredTool(tool: unknown): tool is Record<string, unknown> {
  return isRecord(tool) && tool.defer_loading === true;
}

function deferredToolDefinitions(tools: unknown): Map<string, unknown> {
  const definitions = new Map<string, unknown>();
  if (!Array.isArray(tools)) return definitions;
  for (const tool of tools) {
    if (isDeferredTool(tool) && typeof tool.name === 'string') {
      definitions.set(tool.name, tool);
    }
  }
  return definitions;
}

/**
 * Anthropic and OpenAI keep `defer_loading: true` tools out of the rendered
 * prompt prefix until tool search loads them later in the conversation, so
 * which deferred tools a request lists leaves the cache intact.
 * https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching
 * https://developers.openai.com/api/docs/guides/tools-tool-search
 * Whether it lists any does change the prefix: production Anthropic sessions
 * cache a different tools+system prefix with and without the deferred
 * placeholder. One marker segment stands in for all of them.
 */
function collapseDeferredTools(tools: unknown[]): unknown[] {
  const renderedTools = tools.filter((tool) => !isDeferredTool(tool));
  return renderedTools.length === tools.length
    ? tools
    : [...renderedTools, { defer_loading: true }];
}

/**
 * Anthropic renders a loaded deferred tool where history references it,
 * expanding each `tool_reference` block from the request's definitions, so
 * the definition is compared at the reference rather than in `tools`.
 * https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
 */
function expandToolReferences(
  value: unknown,
  definitions: ReadonlyMap<string, unknown>
): unknown {
  if (Array.isArray(value)) {
    let expanded: unknown[] | undefined;
    value.forEach((item, index) => {
      const expandedItem = expandToolReferences(item, definitions);
      if (expandedItem !== item) {
        expanded ??= [...value];
        expanded[index] = expandedItem;
      }
    });
    return expanded ?? value;
  }
  if (!isRecord(value)) return value;
  if (value.type === 'tool_reference' && typeof value.tool_name === 'string') {
    const definition = definitions.get(value.tool_name);
    return definition === undefined ? value : { ...value, definition };
  }
  const content = expandToolReferences(value.content, definitions);
  return content === value.content ? value : { ...value, content };
}

function promptRequestSegments(
  labelPrefix: string,
  request: unknown
): PromptCacheSegmentInput[] {
  if (!isRecord(request)) {
    return promptStructuredSegments(labelPrefix, request);
  }

  const { additionalModelRequestFields, ...promptFields } = request;
  if (isRecord(additionalModelRequestFields)) {
    for (const key of PROMPT_ADDITIONAL_MODEL_REQUEST_KEYS) {
      promptFields[key] = additionalModelRequestFields[key];
    }
  }
  const deferredTools = deferredToolDefinitions(request.tools);
  return Object.entries(promptFields)
    .filter(
      ([key, value]) => !NON_PROMPT_REQUEST_KEYS.has(key) && value != null
    )
    .sort(([leftKey], [rightKey]) => {
      const leftRank = APPENDABLE_PROMPT_REQUEST_KEYS.has(leftKey) ? 1 : 0;
      const rightRank = APPENDABLE_PROMPT_REQUEST_KEYS.has(rightKey) ? 1 : 0;
      return leftRank - rightRank || leftKey.localeCompare(rightKey);
    })
    .flatMap(([key, value]) =>
      promptStructuredSegments(
        `${labelPrefix}.${key}`,
        key === 'tools' && Array.isArray(value)
          ? collapseDeferredTools(value)
          : APPENDABLE_PROMPT_REQUEST_KEYS.has(key) && deferredTools.size > 0
            ? expandToolReferences(value, deferredTools)
            : value
      )
    );
}

function promptSegmentMatchesPrefix(
  previousSegment: PromptCacheSegmentSnapshot,
  currentSegment: PromptCacheSegment,
  allowTextPrefix: boolean
): boolean {
  if (
    previousSegment.label !== currentSegment.label ||
    previousSegment.isText !== currentSegment.isText
  ) {
    return false;
  }

  if (allowTextPrefix && currentSegment.isText) {
    return (
      currentSegment.length >= previousSegment.length &&
      hashPromptCacheText(
        currentSegment.value.slice(0, previousSegment.length)
      ) === previousSegment.hash
    );
  }

  return (
    currentSegment.length === previousSegment.length &&
    currentSegment.hash === previousSegment.hash
  );
}

function isPromptCacheRequestPrefix(
  previousSegments: PromptCacheSegmentSnapshot[],
  currentSegments: PromptCacheSegment[]
): PromptCachePrefixResult {
  for (const [index, previousSegment] of previousSegments.entries()) {
    const currentSegment = currentSegments[index];
    if (
      !currentSegment ||
      !promptSegmentMatchesPrefix(
        previousSegment,
        currentSegment,
        index === previousSegments.length - 1
      )
    ) {
      return { isPrefix: false, firstMismatchIndex: index };
    }
  }

  return { isPrefix: true };
}

interface SegmentMismatchDescription {
  // The request key the first divergent segment belongs to (e.g. 'system',
  // 'tools', 'messages'), parsed from the segment label after the provider
  // path. Lets a query split front/structural breaks from tail growth.
  mismatchRegion: string;
  mismatchKind: 'segment_changed' | 'segment_missing';
  // True when the divergence is BEFORE the previous request's last item
  // (message / input item), i.e. a stable-prefix (front) segment changed
  // rather than the trailing message being edited, replaced, or appended.
  // This is the runaway-cache-write signal.
  isStablePrefixMismatch: boolean;
  isTailSegmentMismatch: boolean;
  // Char length + short digest of the differing segment values, emitted ONLY
  // for structural (system/tools) regions. User-content regions
  // (messages/contents/input) can carry user text, tool results, or file
  // contents, so we never emit size or digest for them: a deterministic hash
  // is brute-forceable/correlatable from logs and CMEK-encrypted orgs expect
  // this data to be opaque to the platform. Undefined for user-content regions.
  previousSegmentLength?: number;
  currentSegmentLength?: number;
  previousSegmentHash?: string;
  currentSegmentHash?: string;
  // How many non-appendable (structural) segments differ across the two
  // requests, so a single log line conveys whether one or many front
  // segments broke.
  stablePrefixMismatchCount: number;
}

// The leading developer item (Responses) or system message (Chat Completions)
// carries the system prompt, so it is structural like Anthropic's `system`.
const SYSTEM_PROMPT_ITEM_LABEL =
  /^(?:input|messages)\.0\.(?:developer|system)\./;

function getSegmentRegion(label: string, providerPath: string): string {
  const prefix = `${providerPath}.`;
  const rest = label.startsWith(prefix) ? label.slice(prefix.length) : label;
  if (SYSTEM_PROMPT_ITEM_LABEL.test(rest)) return 'system';
  return rest.split('.')[0] || 'other';
}

/**
 * The prompt item (message / input item / content entry) a segment belongs
 * to, e.g. `messages.4` for `openai_chat.messages.4.user.metadata`. Only
 * appendable regions are itemised; structural regions return undefined.
 */
function getSegmentItemKey(
  label: string,
  providerPath: string
): string | undefined {
  const prefix = `${providerPath}.`;
  const rest = label.startsWith(prefix) ? label.slice(prefix.length) : label;
  const [region, index] = rest.split('.');
  if (
    region === undefined ||
    !APPENDABLE_PROMPT_REQUEST_KEYS.has(region) ||
    index === undefined
  ) {
    return undefined;
  }
  return `${region}.${index}`;
}

function segmentsDiffer(
  previous: PromptCacheSegmentSnapshot,
  current: PromptCacheSegmentSnapshot | undefined
): boolean {
  return (
    !current ||
    previous.label !== current.label ||
    previous.length !== current.length ||
    previous.hash !== current.hash
  );
}

function countStablePrefixMismatches(
  previousSegments: PromptCacheSegmentSnapshot[],
  currentSegments: PromptCacheSegmentSnapshot[],
  providerPath: string
): number {
  let count = 0;
  for (const [index, previousSegment] of previousSegments.entries()) {
    const region = getSegmentRegion(previousSegment.label, providerPath);
    if (APPENDABLE_PROMPT_REQUEST_KEYS.has(region)) {
      continue;
    }
    if (segmentsDiffer(previousSegment, currentSegments[index])) {
      count++;
    }
  }
  return count;
}

function describeSegmentMismatch(
  previousSegments: PromptCacheSegmentSnapshot[],
  currentSegments: PromptCacheSegmentSnapshot[],
  firstMismatchIndex: number,
  providerPath: string
): SegmentMismatchDescription {
  const previousSegment = previousSegments[firstMismatchIndex];
  const currentSegment = currentSegments[firstMismatchIndex];
  const labelForRegion = previousSegment?.label ?? currentSegment?.label ?? '';
  const mismatchRegion = getSegmentRegion(labelForRegion, providerPath);
  // User-content regions may carry user text, tool results, or file contents;
  // never emit their size or digest (CMEK-opaque, brute-forceable from logs).
  // Each side is checked on its own: the segments at one index can sit in
  // different regions, such as a system prompt against a user's input.
  const structural = (segment: PromptCacheSegmentSnapshot | undefined) =>
    segment &&
    !APPENDABLE_PROMPT_REQUEST_KEYS.has(
      getSegmentRegion(segment.label, providerPath)
    )
      ? segment
      : undefined;
  const previousStructural = structural(previousSegment);
  const currentStructural = structural(currentSegment);
  // A message is several segments (`metadata`, then its content), so a
  // replaced or edited trailing message diverges on its first segment, not
  // the request's last one. Every segment before that message still matches
  // and the cached prefix through the preceding message is intact, so the
  // boundary for "tail" is the previous request's last item, not its last
  // segment.
  const lastPreviousItemKey = getSegmentItemKey(
    previousSegments[previousSegments.length - 1]?.label ?? '',
    providerPath
  );
  const previousItemKey = getSegmentItemKey(
    previousSegment?.label ?? '',
    providerPath
  );
  const currentItemKey = getSegmentItemKey(
    currentSegment?.label ?? '',
    providerPath
  );
  const isTailSegmentMismatch =
    lastPreviousItemKey === undefined
      ? firstMismatchIndex === previousSegments.length - 1
      : previousItemKey === lastPreviousItemKey &&
        (currentSegment === undefined ||
          currentItemKey === lastPreviousItemKey);

  return {
    mismatchRegion,
    mismatchKind:
      currentSegment === undefined ? 'segment_missing' : 'segment_changed',
    isStablePrefixMismatch: !isTailSegmentMismatch,
    isTailSegmentMismatch,
    previousSegmentLength: previousStructural?.length,
    currentSegmentLength: currentStructural?.length,
    previousSegmentHash: previousStructural?.hash,
    currentSegmentHash: currentStructural?.hash,
    stablePrefixMismatchCount: countStablePrefixMismatches(
      previousSegments,
      currentSegments,
      providerPath
    ),
  };
}

/**
 * Why `current` cannot reuse the cache entry `previous` wrote, or undefined
 * when it extends it.
 */
function describePromptCacheBreak(
  previous: PromptCacheRequestSnapshot,
  current: PromptCacheRequestSnapshot & { segments: PromptCacheSegment[] }
) {
  const context = {
    previousAssistantMessageId: previous.assistantMessageId,
    previousModelId: previous.modelId,
    providerPath: current.providerPath,
    previousProviderPath: previous.providerPath,
    previousApiProvider: previous.apiProvider,
    previousSegmentCount: previous.segments.length,
    currentSegmentCount: current.segments.length,
  };
  if (
    previous.providerPath !== current.providerPath ||
    previous.modelId !== current.modelId ||
    previous.apiProvider !== current.apiProvider
  ) {
    return { ...context, reason: 'destination_changed' };
  }

  const prefixResult = isPromptCacheRequestPrefix(
    previous.segments,
    current.segments
  );
  if (prefixResult.isPrefix) {
    return undefined;
  }

  const firstMismatchIndex = prefixResult.firstMismatchIndex ?? 0;
  return {
    ...context,
    reason: 'prefix_mismatch',
    firstMismatchIndex,
    previousSegmentLabel: previous.segments[firstMismatchIndex]?.label,
    currentSegmentLabel: current.segments[firstMismatchIndex]?.label,
    ...describeSegmentMismatch(
      previous.segments,
      current.segments,
      firstMismatchIndex,
      current.providerPath
    ),
  };
}

export function createPromptCacheBreakMonitor() {
  const lastRequestsBySession = new Map<string, PromptCacheRequestSnapshot>();

  return {
    /**
     * The session's history was rewritten on purpose, so its next request
     * starts a new prefix. A destination change is still a cold cache, so the
     * destination stays to compare against.
     */
    resetPrefix(sessionId: string): void {
      const previous = lastRequestsBySession.get(sessionId);
      if (previous) {
        lastRequestsBySession.set(sessionId, { ...previous, segments: [] });
      }
    },

    recordOutgoingRequest({
      sessionId,
      assistantMessageId,
      providerPath,
      modelId,
      apiProvider,
      request,
    }: PromptCacheBreakMonitorInput): void {
      try {
        const previousSnapshot = lastRequestsBySession.get(sessionId);
        const currentRequest = {
          assistantMessageId,
          providerPath,
          modelId,
          apiProvider,
          segments: promptRequestSegments(providerPath, request).map(
            createPromptCacheSegment
          ),
        };

        const value =
          previousSnapshot &&
          describePromptCacheBreak(previousSnapshot, currentRequest);
        if (value) {
          logWarn(
            '[Prompt-Caching] Outgoing request is not append-only; prompt cache may be broken',
            {
              sessionId,
              assistantMessageId,
              modelId,
              apiProvider,
              name: 'prompt_cache_miss_detected',
              type: 'llm_prompt_cache',
              value,
            }
          );
        }

        lastRequestsBySession.delete(sessionId);
        lastRequestsBySession.set(sessionId, {
          ...currentRequest,
          segments: currentRequest.segments.map(toPromptCacheSegmentSnapshot),
        });
        if (lastRequestsBySession.size > MAX_MONITORED_SESSIONS) {
          const oldestSessionId = lastRequestsBySession.keys().next().value;
          if (oldestSessionId !== undefined) {
            lastRequestsBySession.delete(oldestSessionId);
          }
        }
      } catch (error) {
        logWarn(
          '[Prompt-Caching] Prompt cache break monitor failed to record request',
          { cause: error }
        );
      }
    },
  };
}

/**
 * The process's one baseline per session. Clients come and go within a
 * session (a new agent loop per turn), and a turn-start break is only visible
 * against the previous turn's last request.
 */
export const promptCacheBreakMonitor = createPromptCacheBreakMonitor();
