import { basename, isAbsolute, join } from 'node:path';

import {
  ExternalImportFidelity,
  ExternalImportLossCode,
  ExternalImportReasonCode,
  ExternalImportRootKind,
  ExternalImportSessionClass,
  ExternalImportSessionFlag,
  ExternalImportSource,
  ExternalImportItemStage,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import {
  InProgressMark,
  ReadOutcomeKind,
  SessionLinkRelation,
} from '../../enums';
import { SourceReadRefusal } from '../../errors';
import { sessionKeyOf, sha256Hex } from '../../ids';
import { isoDay } from '../../normalize/normalize';
import { normalizeForComparison } from '../cursor/text';
import { isCancellation, throwIfCancelled } from '../read-fs';
import {
  isWindowsNetworkPath,
  resolveDedupedRoots,
  testRootOverride,
} from '../roots';
import {
  CODEX_AUDIO_ONLY_TITLE,
  CODEX_DEFAULT_HOME_NAME,
  CODEX_FALLBACK_TITLE_PREFIX,
  CODEX_FINGERPRINT_KIND,
  CODEX_FIRST_PROMPT_CHARS,
  CODEX_HOME_ENV_VAR,
  CODEX_IMAGE_ONLY_TITLE,
  CODEX_IMPORT_LIST_FILE,
  CODEX_IN_PROGRESS_WINDOW_MS,
  CODEX_LIST_HEAD_RECORDS,
  CODEX_MAX_HISTORY_CHAIN,
  CODEX_SESSION_INDEX_FILE,
  CODEX_SOURCE_STORE,
  CODEX_TITLE_MAX_CHARS,
} from './constants';
import {
  comparableCopyText,
  copyListingOf,
  copyOriginOf,
  readCodexImportList,
} from './copies';
import {
  CodexFirstLineKind,
  CodexImportListState,
  CodexSessionFolder,
} from './enums';
import { CodexReadFailure } from './errors';
import {
  idsFromName,
  listCodexRoot,
  listedFileFor,
  migrationJournalExists,
  readRolloutFile,
  readSessionIndex,
} from './files';
import { flattenCodexHistory } from './flatten';
import {
  byNewestFile,
  mergeLoss,
  readCurrentFile,
  rebuildHistory,
} from './history';
import {
  clientClass,
  copySigns,
  helperThreadClass,
  isCopy,
  lastTurnOpen,
} from './records';

import type {
  Candidate,
  CopyListing,
  FactsReuse,
  ImporterHost,
  ListContext,
  LossCounts,
  ReadOutcome,
  SessionFacts,
  SessionLink,
  SourceRoot,
} from '../../types';
import type {
  CodexCopyOrigin,
  CodexFileRead,
  CodexFlattened,
  CodexImportList,
  CodexImportRecord,
  CodexListedFile,
  CodexRecord,
  CodexRootListing,
  CodexSessionMeta,
  CodexSourceAdapter,
  CodexUserText,
} from './types';

function failureReason(error: unknown): ExternalImportReasonCode | undefined {
  if (error instanceof SourceReadRefusal || error instanceof CodexReadFailure) {
    return error.reason;
  }
  return undefined;
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

function codexKey(threadId: string): SessionLink['key'] {
  return sessionKeyOf(ExternalImportSource.Codex, threadId);
}

function fallbackTitle(createdAtMs: number): string {
  return `${CODEX_FALLBACK_TITLE_PREFIX}${isoDay(createdAtMs) ?? ''}`;
}

/** The first real user message, cleaned for a copy, as title, prompt and hash. */
function firstUser(
  users: readonly CodexUserText[],
  copy: boolean,
  tool: CodexCopyOrigin['tool']
): { text: string; sha256?: string } | undefined {
  for (const user of users) {
    const comparable = copy
      ? comparableCopyText(user.text, tool)
      : normalizeForComparison(user.text);
    if (comparable !== '')
      return { text: comparable, sha256: sha256Hex(comparable) };
    if (!copy && user.hasImages) return { text: CODEX_IMAGE_ONLY_TITLE };
    if (!copy && user.hasAudio) return { text: CODEX_AUDIO_ONLY_TITLE };
  }
  return undefined;
}

function folderOf(cwd: string | undefined): {
  cwd?: string;
  originalCwd?: string;
} {
  if (cwd === undefined) return {};
  return isAbsolute(cwd) && !isWindowsNetworkPath(cwd)
    ? { cwd }
    : { originalCwd: cwd };
}

function helperLinks(meta: CodexSessionMeta): SessionLink[] {
  return meta.parentThreadId
    ? [
        {
          relation: SessionLinkRelation.SubagentOf,
          key: codexKey(meta.parentThreadId),
        },
      ]
    : [];
}

function baseFlags(file: CodexListedFile): ExternalImportSessionFlag[] {
  return file.folder === CodexSessionFolder.Archived
    ? [ExternalImportSessionFlag.Archived]
    : [];
}

function sessionClassOf(
  copy: boolean,
  meta: CodexSessionMeta
): ExternalImportSessionClass {
  return copy
    ? ExternalImportSessionClass.ImportedFromOtherTool
    : clientClass(meta);
}

/** The title Codex or its import ledger gave the thread, if any. */
function namedTitle(input: {
  titles: ReadonlyMap<string, string>;
  threadId: string;
  flat: CodexFlattened;
  copy: boolean;
  record: CodexImportRecord | undefined;
}): string | undefined {
  return (
    input.titles.get(input.threadId) ??
    input.flat.threadName ??
    (input.copy ? input.record?.title : undefined)
  );
}

function threadLinks(
  meta: CodexSessionMeta,
  origin: CodexCopyOrigin
): SessionLink[] {
  return [
    ...(meta.forkedFromId
      ? [
          {
            relation: SessionLinkRelation.ForkedFrom,
            key: codexKey(meta.forkedFromId),
          },
        ]
      : []),
    ...(origin.key
      ? [
          {
            relation: SessionLinkRelation.CopyOf,
            key: origin.key,
            ...(origin.path ? { originPath: origin.path } : {}),
          },
        ]
      : []),
  ];
}

function fidelityOf(
  copy: boolean,
  flat: CodexFlattened
): ExternalImportFidelity {
  return copy && !flat.nativeTurns
    ? ExternalImportFidelity.TranscriptOnly
    : ExternalImportFidelity.Full;
}

function copyListingFact(
  copy: boolean,
  ownRecord: CodexImportRecord | undefined
): { copyListing?: CopyListing } {
  return copy ? { copyListing: copyListingOf(ownRecord) } : {};
}

/**
 * The Codex adapter: rollouts below each Codex home, grouped by thread,
 * classified by their first line and Codex's own import ledger, rebuilt
 * across `history_base` chains and flattened into the intermediate form.
 */
export function createCodexAdapter(): CodexSourceAdapter {
  const listings = new Map<string, CodexRootListing>();
  const importLists = new Map<
    string,
    { stamp: string; value: Promise<CodexImportList> }
  >();
  const sessionIndexes = new Map<
    string,
    { stamp: string; value: Promise<Map<string, string>> }
  >();
  const unusableLists = new Set<string>();

  async function stampOf(
    host: ImporterHost,
    root: SourceRoot,
    name: string
  ): Promise<string> {
    try {
      const entry = await host.readSource.stat(root, join(root.path, name));
      return `${entry.sizeBytes}:${entry.mtimeMs}`;
    } catch (error) {
      if (
        error instanceof SourceReadRefusal &&
        error.reason !== ExternalImportReasonCode.Cancelled
      ) {
        return error.reason;
      }
      throw error;
    }
  }

  async function importListFor(
    host: ImporterHost,
    root: SourceRoot
  ): Promise<CodexImportList> {
    const stamp = await stampOf(host, root, CODEX_IMPORT_LIST_FILE);
    let cached = importLists.get(root.realPath);
    if (!cached || cached.stamp !== stamp) {
      cached = {
        stamp,
        value: readCodexImportList(host, root).then((list) => {
          if (list.state === CodexImportListState.Unusable) {
            unusableLists.add(root.realPath);
            logWarn('[ExternalImport] Codex import list not usable', {
              reason: ExternalImportReasonCode.CodexImportListUnreadable,
            });
          } else {
            unusableLists.delete(root.realPath);
          }
          return list;
        }),
      };
      importLists.set(root.realPath, cached);
    }
    try {
      return await cached.value;
    } catch (error) {
      importLists.delete(root.realPath);
      throw error;
    }
  }

  async function sessionIndexFor(
    host: ImporterHost,
    root: SourceRoot,
    signal: AbortSignal
  ): Promise<Map<string, string>> {
    const stamp = await stampOf(host, root, CODEX_SESSION_INDEX_FILE);
    let cached = sessionIndexes.get(root.realPath);
    if (!cached || cached.stamp !== stamp) {
      cached = { stamp, value: readSessionIndex(host, root, signal) };
      sessionIndexes.set(root.realPath, cached);
    }
    try {
      return await cached.value;
    } catch (error) {
      sessionIndexes.delete(root.realPath);
      throw error;
    }
  }

  async function listingFor(
    root: SourceRoot,
    ctx: ListContext
  ): Promise<CodexRootListing> {
    const known = listings.get(root.realPath);
    if (known) return known;
    const listing = await listCodexRoot(ctx.host, root, ctx);
    listings.set(root.realPath, listing);
    return listing;
  }

  async function headOf(
    listing: CodexRootListing,
    threadId: string,
    ctx: ListContext
  ): Promise<CodexFileRead | undefined> {
    const files = listing.byThread.get(threadId);
    const file = files ? [...files].sort(byNewestFile)[0] : undefined;
    if (!file) return undefined;
    try {
      return await readRolloutFile(ctx.host, file, ctx, {
        maxRecords: CODEX_LIST_HEAD_RECORDS,
      });
    } catch (error) {
      if (!isCancellation(error, ctx.signal) && failureReason(error)) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Walks `forked_from_id` up from a fork until a thread Codex's ledger
   * lists. Reports whether any parent looked like a copy, and the record
   * that serves the fork; the walk ends at a missing thread, at a thread
   * without a parent, or at a thread met twice.
   */
  async function forkParents(
    listing: CodexRootListing,
    selfId: string,
    meta: CodexSessionMeta,
    importList: CodexImportList,
    ctx: ListContext
  ): Promise<{ copy: boolean; record?: CodexImportRecord }> {
    const visited = new Set<string>([selfId]);
    let copy = false;
    let id = meta.forkedFromId;
    while (
      id !== undefined &&
      !visited.has(id) &&
      visited.size <= CODEX_MAX_HISTORY_CHAIN
    ) {
      visited.add(id);
      const record = importList.byThread.get(id);
      if (record) return { copy: true, record };
      const head = await headOf(listing, id, ctx);
      if (!head?.meta) break;
      if (isCopy(copySigns(head.records, id, importList))) copy = true;
      id = head.meta.forkedFromId;
    }
    return { copy };
  }

  /**
   * Whether a thread is a copy of another tool's session, and the ledger
   * records that say so: its own, or for a fork the parent's that serves it.
   * The list and the full read classify with this alike.
   */
  async function classifyCopy(
    listing: CodexRootListing,
    threadId: string,
    meta: CodexSessionMeta,
    records: readonly CodexRecord[],
    importList: CodexImportList,
    ctx: ListContext
  ): Promise<{
    copy: boolean;
    record: CodexImportRecord | undefined;
    ownRecord: CodexImportRecord | undefined;
  }> {
    let copy = isCopy(copySigns(records, threadId, importList));
    const ownRecord = importList.byThread.get(threadId);
    let record = ownRecord;
    if (meta.forkedFromId && !record && (copy || meta.historyBase)) {
      const parents = await forkParents(
        listing,
        threadId,
        meta,
        importList,
        ctx
      );
      // A fork by reference holds only its own lines: the parent says whether it is a copy.
      if (meta.historyBase && parents.copy) copy = true;
      if (copy) record = parents.record;
    }
    return { copy, record, ownRecord };
  }

  function skipFacts(
    sourceSessionId: string,
    reason: ExternalImportReasonCode,
    extra: Partial<SessionFacts> = {}
  ): SessionFacts {
    return {
      sourceSessionId,
      class: ExternalImportSessionClass.User,
      fidelity: ExternalImportFidelity.Full,
      flags: [],
      ...extra,
      skip: { reason },
    };
  }

  async function describeFile(
    candidate: Candidate,
    listing: CodexRootListing,
    file: CodexListedFile,
    ctx: ListContext
  ): Promise<SessionFacts> {
    const { host } = ctx;
    const fallbackId = file.threadId ?? basename(file.path);
    const head = await readRolloutFile(host, file, ctx, {
      maxRecords: CODEX_LIST_HEAD_RECORDS,
    });
    const { meta } = head;
    if (head.firstLine !== CodexFirstLineKind.SessionMeta || !meta) {
      return skipFacts(
        fallbackId,
        head.firstLine === CodexFirstLineKind.Legacy
          ? ExternalImportReasonCode.LegacyFormat
          : ExternalImportReasonCode.NotASession
      );
    }
    const threadId = meta.id ?? file.threadId;
    if (!threadId)
      return skipFacts(fallbackId, ExternalImportReasonCode.NotASession);
    const flags = baseFlags(file);
    const helper = helperThreadClass(meta);
    if (helper?.skipReason) {
      return skipFacts(threadId, helper.skipReason, {
        class: helper.class,
        flags,
        links: helperLinks(meta),
      });
    }
    const importList = await importListFor(host, candidate.root);
    const { copy, record, ownRecord } = await classifyCopy(
      listing,
      threadId,
      meta,
      head.records,
      importList,
      ctx
    );
    const origin = record ? copyOriginOf(record.sourcePath) : {};
    const flat = flattenCodexHistory(head.records, { copy });
    const first = firstUser(flat.users, copy, origin.tool);
    const createdAtMs = meta.timestampMs ?? flat.firstAtMs ?? candidate.mtimeMs;
    const titles = await sessionIndexFor(host, candidate.root, ctx.signal);
    const title =
      namedTitle({ titles, threadId, flat, copy, record }) ??
      first?.text ??
      fallbackTitle(createdAtMs);
    const facts: SessionFacts = {
      sourceSessionId: threadId,
      class: sessionClassOf(copy, meta),
      title: cut(title, CODEX_TITLE_MAX_CHARS),
      sideFileValues: titles.get(threadId) ?? '',
      ...(first
        ? { firstPrompt: cut(first.text, CODEX_FIRST_PROMPT_CHARS) }
        : {}),
      ...folderOf(meta.cwd ?? flat.turnContextCwd),
      createdAtMs,
      lastActivityAtMs: Math.max(candidate.mtimeMs, createdAtMs),
      ...(first?.sha256 ? { firstUserMessageSha256: first.sha256 } : {}),
      fidelity: fidelityOf(copy, flat),
      flags,
      links: threadLinks(meta, origin),
      ...copyListingFact(copy, ownRecord),
      ...(head.stoppedEarly ? { headOnly: true } : {}),
    };
    // A fork by reference has its first messages in its base; the full read decides.
    if (!first && !meta.historyBase && !head.stoppedEarly) {
      return { ...facts, skip: { reason: ExternalImportReasonCode.Empty } };
    }
    return facts;
  }

  async function describe(
    candidate: Candidate,
    ctx: ListContext
  ): Promise<SessionFacts> {
    const listing = await listingFor(candidate.root, ctx);
    const file = listedFileFor(
      listing,
      candidate.root,
      candidate.path,
      candidate
    );
    const facts = await describeFile(candidate, listing, file, ctx);
    const reason = facts.skip?.reason;
    if (
      reason !== ExternalImportReasonCode.Empty &&
      reason !== ExternalImportReasonCode.NotASession
    ) {
      return facts;
    }
    // The newest file by time can be one only touched or restored, while the
    // full read takes the file whose last line is newest: another file of
    // the thread that holds a conversation keeps it listed.
    const others = (listing.byThread.get(file.threadId ?? file.path) ?? [])
      .filter((other) => other.path !== file.path)
      .sort(byNewestFile);
    for (const other of others) {
      try {
        const otherFacts = await describeFile(candidate, listing, other, ctx);
        if (!otherFacts.skip) return otherFacts;
      } catch (error) {
        if (!isCancellation(error, ctx.signal) && failureReason(error)) {
          continue;
        }
        throw error;
      }
    }
    return facts;
  }

  async function read(
    candidate: Candidate,
    ctx: ListContext
  ): Promise<ReadOutcome> {
    const { host } = ctx;
    const listing = await listingFor(candidate.root, ctx);
    const primary = listedFileFor(
      listing,
      candidate.root,
      candidate.path,
      candidate
    );
    const nameThreadId = primary.threadId;
    const files = listing.byThread.get(nameThreadId ?? primary.path) ?? [
      primary,
    ];
    if (
      nameThreadId !== undefined &&
      (await migrationJournalExists(host, candidate.root, nameThreadId))
    ) {
      return {
        kind: ReadOutcomeKind.Skip,
        reason: ExternalImportReasonCode.SourceBusy,
      };
    }
    const current = await readCurrentFile(host, files, ctx);
    const { meta } = current;
    if (current.firstLine !== CodexFirstLineKind.SessionMeta || !meta) {
      return {
        kind: ReadOutcomeKind.Skip,
        reason:
          current.firstLine === CodexFirstLineKind.Legacy
            ? ExternalImportReasonCode.LegacyFormat
            : ExternalImportReasonCode.NotASession,
      };
    }
    const threadId = meta.id ?? current.file.threadId;
    if (!threadId) {
      return {
        kind: ReadOutcomeKind.Skip,
        reason: ExternalImportReasonCode.NotASession,
      };
    }
    if (
      threadId !== nameThreadId &&
      (await migrationJournalExists(host, candidate.root, threadId))
    ) {
      return {
        kind: ReadOutcomeKind.Skip,
        reason: ExternalImportReasonCode.SourceBusy,
      };
    }
    const helper = helperThreadClass(meta);
    if (helper?.skipReason) {
      return {
        kind: ReadOutcomeKind.Skip,
        reason: helper.skipReason,
        facts: {
          sourceSessionId: threadId,
          class: helper.class,
          links: helperLinks(meta),
        },
      };
    }
    const history = await rebuildHistory(host, current, listing, ctx);
    const importList = await importListFor(host, candidate.root);
    const { copy, record, ownRecord } = await classifyCopy(
      listing,
      threadId,
      meta,
      history.records,
      importList,
      ctx
    );
    const origin = record ? copyOriginOf(record.sourcePath) : {};
    const flat = flattenCodexHistory(history.records, { copy });
    const first = firstUser(flat.users, copy, origin.tool);
    const sessionClass = sessionClassOf(copy, meta);
    if (!first) {
      return {
        kind: ReadOutcomeKind.Skip,
        reason: ExternalImportReasonCode.Empty,
        facts: { sourceSessionId: threadId, class: sessionClass },
      };
    }

    const loss: LossCounts = { ...history.loss };
    mergeLoss(loss, flat.loss);
    const flags = baseFlags(current.file);
    if (history.baseMissing) {
      flags.push(ExternalImportSessionFlag.Partial);
      mergeLoss(loss, { [ExternalImportLossCode.BaseFileMissing]: 1 });
    }
    const lineCreatedAtMs =
      meta.timestampMs ?? flat.firstAtMs ?? current.file.mtimeMs;
    let createdAtMs = lineCreatedAtMs;
    let lastActivityAtMs = flat.lastAtMs ?? lineCreatedAtMs;
    const { copyTimes } = flat;
    if (copy && copyTimes.startedAtValues.length > 0) {
      createdAtMs = copyTimes.startedAtValues[0] ?? createdAtMs;
      const copiedLast =
        copyTimes.lastCompletedAtMs ??
        copyTimes.startedAtValues.at(-1) ??
        createdAtMs;
      lastActivityAtMs = Math.max(
        copiedLast,
        copyTimes.nativeLastAtMs ?? copiedLast
      );
    }
    lastActivityAtMs = Math.max(lastActivityAtMs, createdAtMs);
    if (copy) {
      const startedAt = copyTimes.startedAtValues;
      if (
        startedAt.length === 0 ||
        origin.tool === ExternalImportSource.Cursor ||
        (!record &&
          copyTimes.copiedTurns >= 2 &&
          startedAt.length === copyTimes.copiedTurns &&
          startedAt.every((value) => value === startedAt[0]))
      ) {
        flags.push(ExternalImportSessionFlag.SyntheticTimes);
      }
    }
    const inProgress =
      lastTurnOpen(history.records) &&
      host.now() - (current.lastAtMs ?? 0) < CODEX_IN_PROGRESS_WINDOW_MS;
    if (inProgress) flags.push(ExternalImportSessionFlag.InProgressAtImport);

    const titles = await sessionIndexFor(host, candidate.root, ctx.signal);
    const title =
      namedTitle({ titles, threadId, flat, copy, record }) ?? first.text;
    const keys = flat.messages.map((message) => message.key);
    return {
      kind: ReadOutcomeKind.Session,
      session: {
        source: ExternalImportSource.Codex,
        sourceSessionId: threadId,
        title: cut(title, CODEX_TITLE_MAX_CHARS),
        ...folderOf(meta.cwd ?? flat.turnContextCwd),
        createdAtMs,
        lastActivityAtMs,
        class: sessionClass,
        fidelity: fidelityOf(copy, flat),
        sourceStore: CODEX_SOURCE_STORE,
        readPath: current.file.path,
        flags,
        ...(inProgress
          ? { inProgressMark: InProgressMark.InProgressAtImport }
          : {}),
        links: threadLinks(meta, origin),
        ...copyListingFact(copy, ownRecord),
        ...(flat.sourceModel ? { sourceModel: flat.sourceModel } : {}),
        ...(flat.sourceSummaries.length > 0
          ? { sourceSummaries: flat.sourceSummaries }
          : {}),
        ...(first.sha256 ? { firstUserMessageSha256: first.sha256 } : {}),
        messages: flat.messages,
        fingerprint: {
          kind: CODEX_FINGERPRINT_KIND,
          value: sha256Hex(JSON.stringify(keys)),
          messageCount: keys.length,
          extra: {
            rolloutId: current.file.rolloutId ?? null,
            historyMode: meta.historyMode ?? 'legacy',
            files: history.files.map((file) => ({
              logicalName: file.logicalName,
              name: basename(file.path),
              sizeBytes: file.sizeBytes,
              mtimeMs: file.mtimeMs,
            })),
          },
        },
        loss,
      },
    };
  }

  /**
   * Cached facts while what they took from the source's other files holds.
   * Described again: a thread whose session_index.jsonl name is not the one
   * its title was made with, and one Codex's import ledger may classify
   * differently now: one the ledger lists, one classified a copy, and,
   * while the ledger lists any thread, a fork, whose parents it may list.
   */
  async function prepareReuse(ctx: ListContext): Promise<FactsReuse> {
    const sides = new Map<
      string,
      { importList: CodexImportList; titles: Map<string, string> }
    >();
    for (const { root } of listings.values()) {
      throwIfCancelled(ctx.signal);
      sides.set(root.realPath, {
        importList: await importListFor(ctx.host, root),
        titles: await sessionIndexFor(ctx.host, root, ctx.signal),
      });
      ctx.deadline.touch();
    }
    return (candidate, cached) => {
      const side = sides.get(candidate.root.realPath);
      const threadId = cached.sourceSessionId;
      if (
        !side ||
        side.importList.byThread.has(threadId) ||
        cached.class === ExternalImportSessionClass.ImportedFromOtherTool ||
        (side.importList.byThread.size > 0 &&
          cached.links?.some(
            (link) => link.relation === SessionLinkRelation.ForkedFrom
          ))
      ) {
        return undefined;
      }
      if (
        cached.title !== undefined &&
        cached.sideFileValues !== (side.titles.get(threadId) ?? '')
      ) {
        return undefined;
      }
      return cached;
    };
  }

  return {
    source: ExternalImportSource.Codex,

    async findRoots(host, extraRoots) {
      const override = testRootOverride(host, ExternalImportSource.Codex);
      if (override) {
        return resolveDedupedRoots(
          ExternalImportSource.Codex,
          override.map((path) => ({
            path,
            kind: ExternalImportRootKind.TestOverride,
          }))
        );
      }
      const fromEnv = host.env(CODEX_HOME_ENV_VAR);
      return resolveDedupedRoots(ExternalImportSource.Codex, [
        ...(fromEnv
          ? [{ path: fromEnv, kind: ExternalImportRootKind.Env }]
          : []),
        {
          path: join(host.homeDir(), CODEX_DEFAULT_HOME_NAME),
          kind: ExternalImportRootKind.Default,
        },
        ...extraRoots.map((path) => ({
          path,
          kind: ExternalImportRootKind.Extra,
        })),
      ]);
    },

    async *listCandidates(root, ctx) {
      const listing = await listCodexRoot(ctx.host, root, ctx);
      listings.set(root.realPath, listing);
      for (const files of listing.byThread.values()) {
        throwIfCancelled(ctx.signal);
        ctx.deadline.touch();
        const [primary, ...rest] = [...files].sort(byNewestFile);
        if (!primary) continue;
        yield {
          source: ExternalImportSource.Codex,
          root,
          path: primary.path,
          ...(rest.length > 0
            ? { groupPaths: rest.map((file) => file.path) }
            : {}),
          sizeBytes: files.reduce((total, file) => total + file.sizeBytes, 0),
          mtimeMs: Math.max(...files.map((file) => file.mtimeMs)),
        };
      }
    },

    async describe(candidate, ctx) {
      try {
        return await describe(candidate, ctx);
      } catch (error) {
        const reason = failureReason(error);
        if (!isCancellation(error, ctx.signal) && reason) {
          return skipFacts(
            idsFromName(basename(candidate.path)).threadId ??
              basename(candidate.path),
            reason
          );
        }
        throw error;
      }
    },

    prepareReuse,

    async read(candidate, ctx) {
      try {
        return await read(candidate, ctx);
      } catch (error) {
        const reason = failureReason(error);
        if (!isCancellation(error, ctx.signal) && reason) {
          const verdict =
            error instanceof CodexReadFailure ? error.verdict : undefined;
          return {
            kind: ReadOutcomeKind.Fail,
            reason,
            stage: ExternalImportItemStage.Reading,
            ...(verdict ? { detail: { verdict } } : {}),
          };
        }
        throw error;
      }
    },

    async summarize(ctx) {
      for (const listing of listings.values()) {
        throwIfCancelled(ctx.signal);
        await importListFor(ctx.host, listing.root);
      }
      return {
        notices:
          unusableLists.size > 0
            ? [ExternalImportReasonCode.CodexImportListUnreadable]
            : [],
      };
    },
  };
}
