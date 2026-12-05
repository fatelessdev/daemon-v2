import { ExternalImportLossCode } from '@factory/droid-sdk-core/protocol/daemon';
import { isRecord, tryParseJson } from '@factory/utils/json';

import {
  NormalizedMarker,
  NormalizedMessageKind,
  NormalizedPartType,
} from '../../enums';
import { sha256Hex } from '../../ids';
import { addLoss } from '../../normalize/normalize';
import { arrayField, numberField, objectField, stringField } from '../fields';
import {
  CODEX_COPIED_TURN_PREFIX,
  CODEX_IGNORED_EVENT_TYPES,
  CODEX_IGNORED_LINE_TYPES,
  CODEX_IGNORED_RESPONSE_ITEM_TYPES,
  CODEX_REQUEST_WRAPPER,
} from './constants';
import { CodexStepKind } from './enums';

import type {
  ImagePart,
  LossCounts,
  NormalizedMessage,
  TextPart,
  ToolCallPart,
  ToolResultPart,
} from '../../types';
import type {
  CodexCopyTimes,
  CodexFlattened,
  CodexImageOutcome,
  CodexImages,
  CodexOpenRow,
  CodexOutputContent,
  CodexRecord,
  CodexStep,
  CodexUserText,
} from './types';

const MEDIA_TYPES: Readonly<Record<string, ImagePart['mediaType']>> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/gif': 'image/gif',
  'image/webp': 'image/webp',
};
const KEY_HASH_CHARS = 16;

type ToolResultsMessage = Extract<
  NormalizedMessage,
  { kind: NormalizedMessageKind.ToolResults }
>;

/** An image named by a URL: `data:` URLs in a supported format are kept; others are never fetched. */
function imageFromUrl(url: unknown): CodexImageOutcome {
  if (typeof url !== 'string') return ExternalImportLossCode.ImageDropped;
  if (!url.startsWith('data:')) {
    return ExternalImportLossCode.ImageUrlNotFetched;
  }
  const comma = url.indexOf(',');
  const [mime = '', ...params] = url
    .slice(5, comma < 0 ? undefined : comma)
    .toLowerCase()
    .split(';');
  const mediaType = Object.hasOwn(MEDIA_TYPES, mime)
    ? MEDIA_TYPES[mime]
    : undefined;
  if (comma < 0 || !params.includes('base64') || !mediaType) {
    return ExternalImportLossCode.ImageDropped;
  }
  return {
    type: NormalizedPartType.Image,
    mediaType,
    base64: url.slice(comma + 1),
  };
}

function collectImages(outcomes: readonly CodexImageOutcome[]): CodexImages {
  const images: ImagePart[] = [];
  let urls = 0;
  let dropped = 0;
  for (const outcome of outcomes) {
    if (outcome === ExternalImportLossCode.ImageUrlNotFetched) urls += 1;
    else if (outcome === ExternalImportLossCode.ImageDropped) dropped += 1;
    else images.push(outcome);
  }
  return { images, urls, dropped };
}

/** The format of a base64 image without a URL, from its first bytes. */
function sniffMediaType(base64: string): ImagePart['mediaType'] | undefined {
  const head = Buffer.from(base64.slice(0, 24), 'base64');
  if (head[0] === 0x89 && head.subarray(1, 4).toString('latin1') === 'PNG') {
    return 'image/png';
  }
  if (head[0] === 0xff && head[1] === 0xd8) return 'image/jpeg';
  if (head.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

function stripRequestWrapper(text: string): string {
  const trimmed = text.trimStart();
  return trimmed.startsWith(CODEX_REQUEST_WRAPPER)
    ? trimmed.slice(CODEX_REQUEST_WRAPPER.length).trimStart()
    : text;
}

function partText(part: unknown): string | undefined {
  return isRecord(part) ? stringField(part, 'text') : undefined;
}

function callInput(args: unknown): unknown {
  if (typeof args !== 'string') return args ?? {};
  const parsed = tryParseJson(args);
  return isRecord(parsed) ? parsed : args;
}

function outputContent(output: unknown, loss: LossCounts): CodexOutputContent {
  if (typeof output === 'string') return { text: output, images: [] };
  if (output === undefined || output === null) return { text: '', images: [] };
  if (Array.isArray(output)) {
    const texts: string[] = [];
    const outcomes: CodexImageOutcome[] = [];
    for (const part of output) {
      if (!isRecord(part)) continue;
      const type = part.type;
      if (type === 'input_text' || type === 'output_text' || type === 'text') {
        texts.push(stringField(part, 'text') ?? '');
      } else if (type === 'input_image' && part.image_url !== undefined) {
        outcomes.push(imageFromUrl(part.image_url));
      } else if (type === 'input_image') {
        outcomes.push(ExternalImportLossCode.ImageDropped);
      } else if (type === 'input_audio') {
        addLoss(loss, ExternalImportLossCode.AudioDropped);
      } else {
        addLoss(loss, ExternalImportLossCode.Other);
      }
    }
    const images = collectImages(outcomes);
    addLoss(loss, ExternalImportLossCode.ImageUrlNotFetched, images.urls);
    addLoss(loss, ExternalImportLossCode.ImageDropped, images.dropped);
    return { text: texts.join('\n'), images: images.images };
  }
  if (isRecord(output)) {
    const inner =
      output.content === undefined
        ? { text: JSON.stringify(output), images: [] }
        : outputContent(output.content, loss);
    return output.success === false ? { ...inner, isError: true } : inner;
  }
  return { text: JSON.stringify(output), images: [] };
}

function userStep(
  record: CodexRecord,
  position: number,
  payload: Record<string, unknown>
): CodexStep {
  const outcomes: CodexImageOutcome[] = [];
  let text: string;
  let localImages = 0;
  let audio = 0;
  if (payload.type === 'user_message') {
    text = stringField(payload, 'message') ?? '';
    outcomes.push(...arrayField(payload, 'images').map(imageFromUrl));
    localImages = arrayField(payload, 'local_images').length;
  } else {
    const texts: string[] = [];
    for (const part of arrayField(
      objectField(payload, 'item') ?? {},
      'content'
    )) {
      if (!isRecord(part)) continue;
      if (part.type === 'text') {
        texts.push(stringField(part, 'text') ?? '');
      } else if (part.type === 'image') {
        outcomes.push(imageFromUrl(part.image_url ?? part.url));
      } else if (part.type === 'local_image') {
        localImages += 1;
      } else if (part.type === 'audio' || part.type === 'local_audio') {
        audio += 1;
      } else if (part.type === 'skill' || part.type === 'mention') {
        const name = stringField(part, 'name');
        if (name) texts.push(`$${name}`);
      }
    }
    text = texts.join('\n');
  }
  return {
    kind: CodexStepKind.User,
    atMs: record.atMs,
    position,
    text: stripRequestWrapper(text),
    ...collectImages(outcomes),
    localImages,
    audio,
    identity: JSON.stringify(payload),
  };
}

function eventStep(
  record: CodexRecord,
  position: number,
  loss: LossCounts
): CodexStep | undefined {
  const { payload } = record;
  const type = stringField(payload, 'type') ?? '';
  const base = { atMs: record.atMs, position };
  switch (type) {
    case 'user_message':
      return userStep(record, position, payload);
    case 'item_completed':
      return objectField(payload, 'item')?.type === 'UserMessage'
        ? userStep(record, position, payload)
        : undefined;
    case 'task_started':
    case 'turn_started': {
      const startedAt = numberField(payload, 'started_at');
      const turnId = stringField(payload, 'turn_id');
      return {
        kind: CodexStepKind.TurnStart,
        ...base,
        ...(turnId === undefined ? {} : { turnId }),
        ...(startedAt === undefined ? {} : { startedAtMs: startedAt * 1000 }),
      };
    }
    case 'task_complete':
    case 'turn_complete':
    case 'turn_aborted': {
      const completedAt = numberField(payload, 'completed_at');
      return {
        kind: CodexStepKind.TurnEnd,
        ...base,
        ...(completedAt === undefined
          ? {}
          : { completedAtMs: completedAt * 1000 }),
      };
    }
    case 'thread_rolled_back':
      return {
        kind: CodexStepKind.Rollback,
        ...base,
        turns: Math.max(0, Math.floor(numberField(payload, 'num_turns') ?? 0)),
      };
    case 'thread_name_updated': {
      const name = stringField(payload, 'thread_name')?.trim();
      return name
        ? { kind: CodexStepKind.ThreadName, ...base, name }
        : undefined;
    }
    default:
      if (!CODEX_IGNORED_EVENT_TYPES.has(type)) {
        addLoss(loss, ExternalImportLossCode.UnknownRowType);
      }
      return undefined;
  }
}

function callId(
  payload: Record<string, unknown>,
  position: number
): { id: string; recorded: boolean } {
  const recorded = stringField(payload, 'call_id');
  if (recorded) return { id: recorded, recorded: true };
  return {
    id: stringField(payload, 'id') ?? `position-${position}`,
    recorded: false,
  };
}

function callStep(
  base: { atMs: number; position: number },
  part: Omit<ToolCallPart, 'type'>,
  extra: { server?: boolean; result?: CodexOutputContent } = {}
): CodexStep {
  return {
    kind: CodexStepKind.Call,
    ...base,
    part: { type: NormalizedPartType.ToolCall, ...part },
    server: extra.server ?? false,
    ...(extra.result ? { result: extra.result } : {}),
  };
}

function responseItemStep(
  record: CodexRecord,
  position: number,
  loss: LossCounts
): CodexStep | undefined {
  const { payload } = record;
  const type = stringField(payload, 'type') ?? '';
  const base = { atMs: record.atMs, position };
  switch (type) {
    case 'message': {
      const role = payload.role;
      const content = arrayField(payload, 'content');
      if (role === 'assistant') {
        const text = content
          .filter(
            (part) =>
              isRecord(part) &&
              (part.type === 'output_text' || part.type === 'text')
          )
          .map((part) => partText(part) ?? '')
          .join('');
        return { kind: CodexStepKind.AssistantText, ...base, text };
      }
      if (role !== 'user') return undefined;
      const outcomes = content.flatMap((part) =>
        isRecord(part) && part.type === 'input_image'
          ? [imageFromUrl(part.image_url)]
          : []
      );
      return {
        kind: CodexStepKind.ModelUserMessage,
        ...base,
        ...collectImages(outcomes),
      };
    }
    case 'reasoning': {
      const summary = arrayField(payload, 'summary').map(partText);
      const content = arrayField(payload, 'content').map(partText);
      const text = [...summary, ...content]
        .filter((part): part is string => part !== undefined && part !== '')
        .join('\n');
      const encrypted = stringField(payload, 'encrypted_content');
      return {
        kind: CodexStepKind.Reasoning,
        ...base,
        text,
        encrypted: encrypted !== undefined && encrypted !== '',
      };
    }
    case 'function_call': {
      const namespace = stringField(payload, 'namespace');
      return callStep(base, {
        sourceCallId: callId(payload, position).id,
        name: stringField(payload, 'name') ?? '',
        ...(namespace ? { namespace } : {}),
        input: callInput(payload.arguments),
      });
    }
    case 'custom_tool_call':
      return callStep(base, {
        sourceCallId: callId(payload, position).id,
        name: stringField(payload, 'name') ?? '',
        input: payload.input ?? '',
      });
    case 'local_shell_call':
      return callStep(base, {
        sourceCallId: callId(payload, position).id,
        name: 'local_shell',
        input: payload.action ?? {},
      });
    case 'tool_search_call': {
      const id = callId(payload, position);
      return callStep(
        base,
        {
          sourceCallId: id.id,
          name: 'tool_search',
          input: payload.arguments ?? {},
        },
        { server: !id.recorded && payload.execution === 'server' }
      );
    }
    case 'web_search_call': {
      const action = payload.action ?? {};
      return callStep(
        base,
        {
          sourceCallId: callId(payload, position).id,
          name: 'web_search',
          input: action,
        },
        {
          result: {
            text: JSON.stringify({ status: payload.status ?? null, action }),
            images: [],
          },
        }
      );
    }
    case 'image_generation_call': {
      const revisedPrompt = stringField(payload, 'revised_prompt');
      const generated = stringField(payload, 'result');
      const images: ImagePart[] = [];
      if (generated) {
        const mediaType = sniffMediaType(generated);
        if (mediaType) {
          images.push({
            type: NormalizedPartType.Image,
            mediaType,
            base64: generated,
          });
        } else {
          addLoss(loss, ExternalImportLossCode.ImageDropped);
        }
      }
      return callStep(
        base,
        {
          sourceCallId: callId(payload, position).id,
          name: 'image_generation',
          input: revisedPrompt ? { revised_prompt: revisedPrompt } : {},
        },
        {
          result: {
            text: JSON.stringify({ status: payload.status ?? null }),
            images,
          },
        }
      );
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const id = stringField(payload, 'call_id');
      return {
        kind: CodexStepKind.Output,
        ...base,
        ...(id ? { callId: id } : {}),
        server: false,
        ...outputContent(payload.output, loss),
      };
    }
    case 'tool_search_output': {
      const id = stringField(payload, 'call_id');
      return {
        kind: CodexStepKind.Output,
        ...base,
        ...(id ? { callId: id } : {}),
        server: !id && payload.execution === 'server',
        text: JSON.stringify(payload.tools ?? []),
        images: [],
      };
    }
    default:
      if (!CODEX_IGNORED_RESPONSE_ITEM_TYPES.has(type)) {
        addLoss(loss, ExternalImportLossCode.UnknownRowType);
      }
      return undefined;
  }
}

function toStep(
  record: CodexRecord,
  position: number,
  loss: LossCounts
): CodexStep | undefined {
  const base = { atMs: record.atMs, position };
  switch (record.type) {
    case 'event_msg':
      return eventStep(record, position, loss);
    case 'response_item':
      return responseItemStep(record, position, loss);
    case 'compacted': {
      const summary = stringField(record.payload, 'message')?.trim();
      return {
        kind: CodexStepKind.Compacted,
        ...base,
        ...(summary ? { summary } : {}),
      };
    }
    case 'turn_context': {
      const model = stringField(record.payload, 'model');
      const effort =
        stringField(record.payload, 'effort') ??
        stringField(record.payload, 'reasoning_effort');
      const cwd = stringField(record.payload, 'cwd');
      return {
        kind: CodexStepKind.TurnContext,
        ...base,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(cwd ? { cwd } : {}),
      };
    }
    case 'session_meta':
      return undefined;
    default:
      if (!CODEX_IGNORED_LINE_TYPES.has(record.type)) {
        addLoss(loss, ExternalImportLossCode.UnknownRowType);
      }
      return undefined;
  }
}

/**
 * Flattening steps 3 and 4: a USER record identical to the record directly
 * before it is dropped, then each rollback removes its Nth-from-last real
 * user message and everything after it. Counting user messages, not turns,
 * works without turn records and gives a legacy file and its migrated form
 * the same history.
 */
function liveSteps(steps: readonly CodexStep[]): CodexStep[] {
  const live: CodexStep[] = [];
  let previous: CodexStep | undefined;
  for (const step of steps) {
    const before = previous;
    previous = step;
    if (
      step.kind === CodexStepKind.User &&
      before?.kind === CodexStepKind.User &&
      before.position === step.position - 1 &&
      before.identity === step.identity
    ) {
      continue;
    }
    if (step.kind !== CodexStepKind.Rollback) {
      live.push(step);
      continue;
    }
    if (step.turns === 0) continue;
    const users = live.flatMap((entry, index) =>
      entry.kind === CodexStepKind.User ? [index] : []
    );
    if (users.length === 0) continue;
    live.length =
      users.length >= step.turns
        ? (users[users.length - step.turns] ?? 0)
        : (users[0] ?? 0);
  }
  return live;
}

function imageHashes(images: readonly ImagePart[] | undefined): string[] {
  return (images ?? []).map((image) =>
    sha256Hex(Buffer.from(image.base64, 'base64'))
  );
}

/** The canonical content a message key hashes; never times or line numbers. */
function canonicalContent(message: NormalizedMessage): unknown {
  switch (message.kind) {
    case NormalizedMessageKind.User:
      return message.parts.map((part) =>
        part.type === NormalizedPartType.Text
          ? ['t', part.text]
          : ['i', imageHashes([part])]
      );
    case NormalizedMessageKind.Assistant:
      return message.parts.map((part) => {
        if (part.type === NormalizedPartType.Text) return ['t', part.text];
        if (part.type === NormalizedPartType.Reasoning) return ['r', part.text];
        return [
          'c',
          part.namespace ?? '',
          part.name,
          part.input,
          part.sourceCallId,
        ];
      });
    case NormalizedMessageKind.ToolResults:
      return message.results.map((result) => [
        result.sourceCallId,
        result.text,
        imageHashes(result.images),
        // Only when set, so the keys of results without a status stay as they were.
        ...(result.isError === true ? [true] : []),
      ]);
    default:
      return [message.marker];
  }
}

const KEY_LABELS: Readonly<Record<NormalizedMessageKind, string>> = {
  [NormalizedMessageKind.User]: 'user',
  [NormalizedMessageKind.Assistant]: 'assistant',
  [NormalizedMessageKind.ToolResults]: 'tool_result',
  [NormalizedMessageKind.Marker]: 'marker',
};

/**
 * The key of each row: its position among the emitted rows, its kind, and a
 * hash of its content. Appending turns leaves earlier keys alone, equal rows
 * get different keys, and a legacy file and its migrated form agree.
 */
function withKeys(messages: readonly NormalizedMessage[]): NormalizedMessage[] {
  return messages.map((message, index) => ({
    ...message,
    key: `${index}:${KEY_LABELS[message.kind]}:${sha256Hex(JSON.stringify(canonicalContent(message))).slice(0, KEY_HASH_CHARS)}`,
  }));
}

/**
 * A thread's rebuilt history as rows of the intermediate form: user text
 * from the UI events, assistant text, reasoning, calls and outputs from the
 * model items, so nothing appears twice.
 */
export function flattenCodexHistory(
  records: readonly CodexRecord[],
  options: { copy: boolean }
): CodexFlattened {
  const loss: LossCounts = {};
  const steps: CodexStep[] = [];
  records.forEach((record, position) => {
    const step = toStep(record, position, loss);
    if (step) steps.push(step);
  });
  const live = liveSteps(steps);

  const messages: NormalizedMessage[] = [];
  const users: CodexUserText[] = [];
  const summaries: { text: string; afterIndex: number }[] = [];
  const answered = new Set<string>();
  const copyTimes: CodexCopyTimes = { copiedTurns: 0, startedAtValues: [] };
  const copyHasStartTimes =
    options.copy &&
    live.some(
      (step) =>
        step.kind === CodexStepKind.TurnStart &&
        step.turnId?.startsWith(CODEX_COPIED_TURN_PREFIX) === true &&
        step.startedAtMs !== undefined
    );
  let open: CodexOpenRow | undefined;
  // A row closed by later output while some of its calls had no result yet,
  // with its results message: a parallel call's output can still follow.
  let awaiting: { row: CodexOpenRow; message: ToolResultsMessage } | undefined;
  let modelUser: CodexImages | undefined;
  let inCopiedTurn = false;
  let inNativeTurn = false;
  let nativeTurns = false;
  let turnStartedAtMs: number | undefined;
  let lastRowAtMs: number | undefined;
  let threadName: string | undefined;
  let sourceModel: string | undefined;
  let turnContextCwd: string | undefined;
  let firstAtMs: number | undefined;
  let lastAtMs: number | undefined;

  const rowTime = (step: CodexStep): number => {
    const atMs =
      copyHasStartTimes && inCopiedTurn
        ? (turnStartedAtMs ?? lastRowAtMs ?? step.atMs)
        : step.atMs;
    lastRowAtMs = atMs;
    return atMs;
  };

  const resultsOf = (row: CodexOpenRow): ToolResultPart[] =>
    row.calls.flatMap(({ part }) => {
      const result = row.results.get(part.sourceCallId);
      return result ? [result] : [];
    });

  /** Emits the open row; `byOutput` when later output closes it, not a turn boundary. */
  const close = (byOutput = false): void => {
    if (!byOutput) awaiting = undefined;
    if (!open) return;
    const row = open;
    open = undefined;
    if (row.parts.length > 0) {
      messages.push({
        kind: NormalizedMessageKind.Assistant,
        key: '',
        atMs: row.atMs,
        parts: row.parts,
      });
    }
    const results = resultsOf(row);
    if (results.length > 0) {
      const message: ToolResultsMessage = {
        kind: NormalizedMessageKind.ToolResults,
        key: '',
        atMs: row.resultsAtMs ?? row.atMs,
        results,
      };
      messages.push(message);
      if (
        byOutput &&
        row.calls.some(
          ({ part, server }) => !server && !row.results.has(part.sourceCallId)
        )
      ) {
        awaiting = { row, message };
      }
    }
  };

  const openRow = (step: CodexStep): CodexOpenRow => {
    if (open && open.results.size > 0) close(true);
    open ??= {
      atMs: rowTime(step),
      parts: [],
      calls: [],
      results: new Map(),
    };
    return open;
  };

  const attach = (
    row: CodexOpenRow,
    sourceCallId: string,
    content: CodexOutputContent,
    atMs: number
  ): void => {
    row.results.set(sourceCallId, {
      type: NormalizedPartType.ToolResult,
      sourceCallId,
      text: content.text,
      ...(content.isError ? { isError: true } : {}),
      ...(content.images.length > 0 ? { images: content.images } : {}),
    });
    row.resultsAtMs ??= atMs;
    answered.add(sourceCallId);
  };

  for (const step of live) {
    firstAtMs ??= step.atMs;
    lastAtMs = step.atMs;
    if (
      options.copy &&
      !inCopiedTurn &&
      step.kind !== CodexStepKind.TurnStart
    ) {
      copyTimes.nativeLastAtMs = step.atMs;
    }
    switch (step.kind) {
      case CodexStepKind.User: {
        close();
        let images = step.images;
        if (images.length > 0) {
          addLoss(loss, ExternalImportLossCode.ImageUrlNotFetched, step.urls);
          addLoss(loss, ExternalImportLossCode.ImageDropped, step.dropped);
        } else if (modelUser && modelUser.images.length > 0) {
          images = modelUser.images;
          addLoss(
            loss,
            ExternalImportLossCode.ImageUrlNotFetched,
            modelUser.urls
          );
          addLoss(loss, ExternalImportLossCode.ImageDropped, modelUser.dropped);
        } else {
          addLoss(
            loss,
            ExternalImportLossCode.LocalImageNotRead,
            step.localImages
          );
          addLoss(
            loss,
            ExternalImportLossCode.ImageUrlNotFetched,
            Math.max(step.urls, modelUser?.urls ?? 0)
          );
          addLoss(
            loss,
            ExternalImportLossCode.ImageDropped,
            Math.max(step.dropped, modelUser?.dropped ?? 0)
          );
        }
        modelUser = undefined;
        addLoss(loss, ExternalImportLossCode.AudioDropped, step.audio);
        const parts: (TextPart | ImagePart)[] = [
          ...images,
          ...(step.text === ''
            ? []
            : [{ type: NormalizedPartType.Text, text: step.text } as const]),
        ];
        if (parts.length === 0 && step.audio === 0) break;
        if (parts.length > 0) {
          messages.push({
            kind: NormalizedMessageKind.User,
            key: '',
            atMs: rowTime(step),
            parts,
          });
        }
        if (inNativeTurn) nativeTurns = true;
        users.push({
          text: step.text,
          hasImages: images.length > 0,
          hasAudio: step.audio > 0,
        });
        break;
      }
      case CodexStepKind.ModelUserMessage:
        modelUser = step;
        break;
      case CodexStepKind.TurnStart: {
        close();
        modelUser = undefined;
        inNativeTurn =
          step.turnId?.startsWith(CODEX_COPIED_TURN_PREFIX) !== true;
        inCopiedTurn = options.copy && !inNativeTurn;
        turnStartedAtMs = inCopiedTurn ? step.startedAtMs : undefined;
        if (inCopiedTurn) {
          copyTimes.copiedTurns += 1;
          if (step.startedAtMs !== undefined) {
            copyTimes.startedAtValues.push(step.startedAtMs);
          }
        } else if (options.copy) {
          copyTimes.nativeLastAtMs = step.atMs;
        }
        break;
      }
      case CodexStepKind.TurnEnd:
        close();
        modelUser = undefined;
        if (inCopiedTurn && step.completedAtMs !== undefined) {
          copyTimes.lastCompletedAtMs = step.completedAtMs;
        }
        break;
      case CodexStepKind.AssistantText:
        if (step.text === '') break;
        if (inNativeTurn) nativeTurns = true;
        openRow(step).parts.push({
          type: NormalizedPartType.Text,
          text: step.text,
        });
        break;
      case CodexStepKind.Reasoning:
        if (step.encrypted) {
          addLoss(loss, ExternalImportLossCode.EncryptedReasoningDropped);
        }
        if (step.text === '') break;
        openRow(step).parts.push({
          type: NormalizedPartType.Reasoning,
          text: step.text,
        });
        break;
      case CodexStepKind.Call: {
        if (inNativeTurn) nativeTurns = true;
        const row = openRow(step);
        row.parts.push(step.part);
        row.calls.push({ part: step.part, server: step.server });
        if (step.result) {
          attach(row, step.part.sourceCallId, step.result, rowTime(step));
        }
        break;
      }
      case CodexStepKind.Output: {
        let row = open;
        let target: string | undefined;
        const calls = (candidate: CodexOpenRow | undefined): boolean =>
          candidate?.calls.some(
            (call) => call.part.sourceCallId === step.callId
          ) === true;
        if (step.server) {
          target = row?.calls.filter((call) => call.server).at(-1)
            ?.part.sourceCallId;
        } else if (step.callId !== undefined && calls(row)) {
          target = step.callId;
        } else if (step.callId !== undefined && calls(awaiting?.row)) {
          row = awaiting?.row;
          target = step.callId;
        }
        if (!row || target === undefined || answered.has(target)) {
          addLoss(loss, ExternalImportLossCode.ResultWithoutCallDropped);
          break;
        }
        attach(row, target, step, rowTime(step));
        if (awaiting && row === awaiting.row) {
          awaiting.message.results = resultsOf(awaiting.row);
        }
        break;
      }
      case CodexStepKind.Compacted:
        close();
        messages.push({
          kind: NormalizedMessageKind.Marker,
          key: '',
          atMs: rowTime(step),
          marker: NormalizedMarker.CompactedInSource,
        });
        if (step.summary) {
          summaries.push({
            text: step.summary,
            afterIndex: messages.length - 1,
          });
        }
        break;
      case CodexStepKind.TurnContext:
        inNativeTurn = true;
        if (step.model) {
          sourceModel = step.effort
            ? `${step.model} (${step.effort})`
            : step.model;
        }
        turnContextCwd ??= step.cwd;
        break;
      case CodexStepKind.ThreadName:
        threadName = step.name;
        break;
      default:
        break;
    }
  }
  close();

  const keyed = withKeys(messages);
  return {
    messages: keyed,
    loss,
    users,
    ...(threadName === undefined ? {} : { threadName }),
    ...(sourceModel === undefined ? {} : { sourceModel }),
    ...(turnContextCwd === undefined ? {} : { turnContextCwd }),
    ...(firstAtMs === undefined ? {} : { firstAtMs }),
    ...(lastAtMs === undefined ? {} : { lastAtMs }),
    copyTimes,
    sourceSummaries: summaries.map((summary) => ({
      text: summary.text,
      afterMessageKey: keyed[summary.afterIndex]?.key ?? '',
    })),
    nativeTurns,
  };
}
