import {
  ExternalImportFidelity,
  ExternalImportSessionClass,
  ExternalImportSessionFlag,
} from '@factory/droid-sdk-core/protocol/daemon';
import { isRecord } from '@factory/utils/json';

import {
  NormalizedMessageKind,
  NormalizedPartType,
  ReadOutcomeKind,
  SessionLinkRelation,
} from '../../enums';
import { sha256Hex } from '../../ids';
import { parseTimeMs, stringField } from '../fields';
import { INTERRUPT_TEXTS, RECENT_WRITE_MS } from './constants';
import {
  chooseFolder,
  chooseTitle,
  claudeKey,
  isAutomated,
  mapUserBlockText,
  ownConversationRows,
} from './convert';
import { truthy } from './parse';
import { blocksOf, messageOf } from './tree';

import type { ReadOutcome, SessionFacts, SessionLink } from '../../types';
import type { ParsedFile, SessionContext, SourceRow } from './types';

/** Facts from a full conversion, as the list shows them. */
export function factsFromOutcome(
  outcome: ReadOutcome,
  rows: readonly SourceRow[],
  sessionId: string
): SessionFacts {
  if (outcome.kind !== ReadOutcomeKind.Session) {
    return {
      sourceSessionId: sessionId,
      class:
        (outcome.kind === ReadOutcomeKind.Skip
          ? outcome.facts?.class
          : undefined) ?? ExternalImportSessionClass.User,
      fidelity: ExternalImportFidelity.Full,
      flags: [],
      skip: { reason: outcome.reason },
    };
  }
  const { session } = outcome;
  const firstPrompt = session.messages
    .flatMap((message) =>
      message.kind === NormalizedMessageKind.User
        ? [
            message.parts
              .map((part) =>
                part.type === NormalizedPartType.Text ? part.text : ''
              )
              .join(' ')
              .trim(),
          ]
        : []
    )
    .find((text) => text !== '' && !INTERRUPT_TEXTS.has(text));
  const firstRowId = ownConversationRows(rows, false)[0]?.data.uuid;
  return {
    sourceSessionId: session.sourceSessionId,
    class: session.class,
    title: session.title,
    ...(firstPrompt === undefined ? {} : { firstPrompt }),
    ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
    createdAtMs: session.createdAtMs,
    lastActivityAtMs: session.lastActivityAtMs,
    ...(typeof firstRowId === 'string' ? { firstRowId } : {}),
    ...(session.firstUserMessageSha256
      ? { firstUserMessageSha256: session.firstUserMessageSha256 }
      : {}),
    fidelity: session.fidelity,
    flags: session.flags,
    ...(session.links.length > 0 ? { links: session.links } : {}),
    ...(session.notes ? { notes: session.notes } : {}),
  };
}

function firstPromptOf(rows: readonly SourceRow[]): string | undefined {
  for (const row of rows) {
    const { data } = row;
    if (
      data.type !== 'user' ||
      truthy(data.isMeta) ||
      truthy(data.isSidechain)
    ) {
      continue;
    }
    if (truthy(data.isCompactSummary)) continue;
    const origin = data.origin;
    if (isRecord(origin) && origin.kind === 'task-notification') continue;
    const blocks = blocksOf(row);
    if (blocks.some((block) => block.type === 'tool_result')) continue;
    const inBlockList = Array.isArray(messageOf(row).content);
    const text = blocks
      .map((block) =>
        block.type === 'text' && typeof block.text === 'string'
          ? (mapUserBlockText(block.text, inBlockList) ?? '')
          : ''
      )
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text !== '' && !INTERRUPT_TEXTS.has(text)) return text;
  }
  return undefined;
}

/**
 * Provisional facts from the head and the tail of a large file. The head
 * gives the first own row and the first prompt; the tail gives the latest
 * title, folder and times and whether the last line is complete.
 */
export function factsFromSlices(input: {
  head: ParsedFile;
  tail: ParsedFile;
  context: SessionContext;
}): SessionFacts {
  const { head, tail, context } = input;
  const rows = [...head.rows, ...tail.rows];
  const ownHead = ownConversationRows(head.rows, false);
  const first = ownHead[0]?.data;
  const headTimes = ownHead
    .map(({ data }) => parseTimeMs(data.timestamp))
    .filter((time): time is number => time !== undefined);
  const allTimes = ownConversationRows(rows, false)
    .map(({ data }) => parseTimeMs(data.timestamp))
    .filter((time): time is number => time !== undefined);
  const tailTimed = ownConversationRows(tail.rows, false).some(
    ({ data }) => parseTimeMs(data.timestamp) !== undefined
  );
  const createdAtMs =
    headTimes.length > 0
      ? headTimes.reduce((least, time) => Math.min(least, time))
      : context.mtimeMs;
  // A tail sample with no timed row (one final row longer than the sample)
  // says nothing about recent activity, so the file time stands in for it.
  const lastActivityAtMs = Math.max(
    ...allTimes,
    ...(tailTimed ? [] : [context.mtimeMs])
  );
  const firstPrompt = firstPromptOf(head.rows);
  const fileUuids = new Set(
    rows
      .map(({ data }) => data.uuid)
      .filter((uuid): uuid is string => typeof uuid === 'string')
  );
  const title = chooseTitle({
    rows,
    fileUuids,
    firstUserText: firstPrompt,
    createdAtMs,
  });
  const { cwd } = chooseFolder({
    rows,
    ownRows: ownHead,
    manifest: context.manifest,
  });
  const links: SessionLink[] = [];
  const forked =
    first && isRecord(first.forkedFrom) ? first.forkedFrom : undefined;
  const forkedId = forked ? stringField(forked, 'sessionId') : undefined;
  if (forkedId !== undefined && forkedId !== context.sessionId) {
    links.push({
      relation: SessionLinkRelation.ForkedFrom,
      key: claudeKey(forkedId),
    });
  }
  const flags: ExternalImportSessionFlag[] = [];
  if (
    context.liveInRegistry ||
    context.nowMs - context.mtimeMs < RECENT_WRITE_MS ||
    !context.endsWithLineFeed ||
    tail.lastLineIgnored
  ) {
    flags.push(ExternalImportSessionFlag.InProgressAtImport);
  }
  if (context.manifest?.isArchived === true) {
    flags.push(ExternalImportSessionFlag.Archived);
  }
  const firstRowId = first ? stringField(first, 'uuid') : undefined;
  return {
    sourceSessionId: context.sessionId,
    class: isAutomated(first)
      ? ExternalImportSessionClass.Automated
      : ExternalImportSessionClass.User,
    title,
    ...(firstPrompt === undefined ? {} : { firstPrompt }),
    ...(cwd === undefined ? {} : { cwd }),
    createdAtMs,
    lastActivityAtMs,
    ...(firstRowId === undefined ? {} : { firstRowId }),
    ...(firstPrompt === undefined
      ? {}
      : { firstUserMessageSha256: sha256Hex(firstPrompt) }),
    fidelity: ExternalImportFidelity.Full,
    flags,
    ...(links.length > 0 ? { links } : {}),
  };
}
