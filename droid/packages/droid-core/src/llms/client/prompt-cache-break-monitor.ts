import { createHash } from 'node:crypto';

import { logWarn } from '@factory/logging';

import type {
  PromptCacheBreakMonitorInput,
  PromptCachePrefixResult,
  PromptCacheRequestSnapshot,
  PromptCacheSegmentInput,
  PromptCacheSegmentSnapshot,
} from './types';

const NON_PROMPT_REQUEST_KEYS = new Set([
  'additionalModelRequestFields',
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
  'thinking',
  'tool_choice',
  'top_k',
  'top_p',
  'user',
]);
const APPENDABLE_PROMPT_REQUEST_KEYS = new Set([
  'contents',
  'input',
  'messages',
]);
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

function createPromptCacheSegmentSnapshot(
  segment: PromptCacheSegmentInput
): PromptCacheSegmentSnapshot {
  if (typeof segment.value === 'string') {
    return {
      label: segment.label,
      textValue: segment.value,
    };
  }

  return {
    label: segment.label,
    serializedValue: stringifyPromptCacheSegment(segment.value),
  };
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

function promptRequestSegments(
  labelPrefix: string,
  request: unknown
): PromptCacheSegmentInput[] {
  if (!isRecord(request)) {
    return promptStructuredSegments(labelPrefix, request);
  }

  return Object.entries(request)
    .filter(
      ([key, value]) => !NON_PROMPT_REQUEST_KEYS.has(key) && value != null
    )
    .sort(([leftKey], [rightKey]) => {
      const leftRank = APPENDABLE_PROMPT_REQUEST_KEYS.has(leftKey) ? 1 : 0;
      const rightRank = APPENDABLE_PROMPT_REQUEST_KEYS.has(rightKey) ? 1 : 0;
      return leftRank - rightRank || leftKey.localeCompare(rightKey);
    })
    .flatMap(([key, value]) =>
      promptStructuredSegments(`${labelPrefix}.${key}`, value)
    );
}

function promptSegmentMatchesPrefix(
  previousSegment: PromptCacheSegmentSnapshot,
  currentSegment: PromptCacheSegmentSnapshot,
  allowTextPrefix: boolean
): boolean {
  if (previousSegment.label !== currentSegment.label) {
    return false;
  }

  if (
    previousSegment.textValue !== undefined &&
    currentSegment.textValue !== undefined
  ) {
    return allowTextPrefix
      ? currentSegment.textValue.startsWith(previousSegment.textValue)
      : currentSegment.textValue === previousSegment.textValue;
  }

  return previousSegment.serializedValue === currentSegment.serializedValue;
}

function isPromptCacheRequestPrefix(
  previousSegments: PromptCacheSegmentSnapshot[],
  currentSegments: PromptCacheSegmentSnapshot[]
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

function getSegmentRegion(label: string, providerPath: string): string {
  const prefix = `${providerPath}.`;
  const rest = label.startsWith(prefix) ? label.slice(prefix.length) : label;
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

function getSegmentValue(
  segment: PromptCacheSegmentSnapshot | undefined
): string | undefined {
  return segment?.textValue ?? segment?.serializedValue;
}

function getSegmentValueLength(
  segment: PromptCacheSegmentSnapshot | undefined
): number | undefined {
  const value = getSegmentValue(segment);
  return value === undefined ? undefined : value.length;
}

function hashSegmentValue(
  segment: PromptCacheSegmentSnapshot | undefined
): string | undefined {
  const value = getSegmentValue(segment);
  if (value === undefined) {
    return undefined;
  }
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function segmentsDiffer(
  previous: PromptCacheSegmentSnapshot,
  current: PromptCacheSegmentSnapshot | undefined
): boolean {
  if (!current || previous.label !== current.label) {
    return true;
  }
  return getSegmentValue(previous) !== getSegmentValue(current);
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
  const isUserContentRegion =
    APPENDABLE_PROMPT_REQUEST_KEYS.has(mismatchRegion);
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
    previousSegmentLength: isUserContentRegion
      ? undefined
      : getSegmentValueLength(previousSegment),
    currentSegmentLength: isUserContentRegion
      ? undefined
      : getSegmentValueLength(currentSegment),
    previousSegmentHash: isUserContentRegion
      ? undefined
      : hashSegmentValue(previousSegment),
    currentSegmentHash: isUserContentRegion
      ? undefined
      : hashSegmentValue(currentSegment),
    stablePrefixMismatchCount: countStablePrefixMismatches(
      previousSegments,
      currentSegments,
      providerPath
    ),
  };
}

export function createPromptCacheBreakMonitor() {
  const lastRequestsBySession = new Map<string, PromptCacheRequestSnapshot>();

  return {
    resetSession(sessionId: string): void {
      lastRequestsBySession.delete(sessionId);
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
        const destinationChanged = previousSnapshot
          ? previousSnapshot.providerPath !== providerPath ||
            previousSnapshot.modelId !== modelId ||
            previousSnapshot.apiProvider !== apiProvider
          : false;

        const currentSnapshot: PromptCacheRequestSnapshot = {
          assistantMessageId,
          providerPath,
          modelId,
          apiProvider,
          segments: promptRequestSegments(providerPath, request).map(
            createPromptCacheSegmentSnapshot
          ),
        };

        if (previousSnapshot && !destinationChanged) {
          const prefixResult = isPromptCacheRequestPrefix(
            previousSnapshot.segments,
            currentSnapshot.segments
          );

          if (!prefixResult.isPrefix) {
            const firstMismatchIndex = prefixResult.firstMismatchIndex ?? 0;
            const value = {
              previousAssistantMessageId: previousSnapshot.assistantMessageId,
              previousModelId: previousSnapshot.modelId,
              providerPath,
              previousProviderPath: previousSnapshot.providerPath,
              previousApiProvider: previousSnapshot.apiProvider,
              reason: 'prefix_mismatch',
              previousSegmentCount: previousSnapshot.segments.length,
              currentSegmentCount: currentSnapshot.segments.length,
              firstMismatchIndex,
              previousSegmentLabel:
                previousSnapshot.segments[firstMismatchIndex]?.label,
              currentSegmentLabel:
                currentSnapshot.segments[firstMismatchIndex]?.label,
              ...describeSegmentMismatch(
                previousSnapshot.segments,
                currentSnapshot.segments,
                firstMismatchIndex,
                providerPath
              ),
            };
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
        }

        lastRequestsBySession.delete(sessionId);
        lastRequestsBySession.set(sessionId, currentSnapshot);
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
