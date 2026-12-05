import { join, resolve } from 'node:path';

import {
  ExternalImportFidelity,
  ExternalImportItemStage,
  ExternalImportReasonCode,
  ExternalImportRootKind,
  ExternalImportSessionClass,
  ExternalImportSessionFlag,
  ExternalImportSource,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import {
  InProgressMark,
  NormalizedMessageKind,
  NormalizedPartType,
  ReadOutcomeKind,
  SessionLinkRelation,
} from '../../enums';
import { SourceReadRefusal } from '../../errors';
import { isoDay } from '../../normalize/normalize';
import { isCancellation, throwIfCancelled } from '../read-fs';
import {
  resolveDedupedRoots,
  resolveTestRoots,
  testRootOverride,
} from '../roots';
import { childrenOf, classifyTranscript, decideGroup } from './classify';
import {
  CURSOR_BUSY_WINDOW_MS,
  CURSOR_CLOUD_STEM_PREFIXES,
  CURSOR_CONFIG_DIR_ENV,
  CURSOR_DATA_DIR_ENV,
  CURSOR_FALLBACK_TITLE_PREFIX,
  CURSOR_FINGERPRINT_KIND,
  CURSOR_REREAD_DELAY_MS,
  CURSOR_SOURCE_STORE,
  CURSOR_TASK_RESULT_PREFIX,
  XDG_CONFIG_HOME_ENV,
} from './constants';
import {
  CursorFileKind,
  CursorGroupRole,
  CursorNoteCode,
  CursorSourceRelation,
  RecordedPathState,
} from './enums';
import { recordedPathState, recoverFolder } from './folders';
import {
  digestOf,
  failedDigest,
  listCursorRoot,
  metaFor,
  readCursorChatIndex,
  readTranscriptStable,
  readWorkspaceTrustedPath,
} from './scan';
import { normalizeForComparison } from './text';

import type {
  Candidate,
  ImporterHost,
  ListContext,
  NormalizedMessage,
  NormalizedSession,
  ReadContext,
  ReadOutcome,
  SessionFacts,
  SessionLink,
  SessionNote,
  SourceFingerprint,
  SourceRoot,
  ToolResultPart,
} from '../../types';
import type {
  CursorAdapterOptions,
  CursorChatMeta,
  CursorClassification,
  CursorDigestCacheEntry,
  CursorFileDigest,
  CursorFolderResult,
  CursorGroupDecision,
  CursorListedFile,
  CursorParsedTranscript,
  CursorRootListing,
  CursorRowDraft,
  CursorScan,
  CursorSourceAdapter,
} from './types';

const SOURCE = ExternalImportSource.Cursor;

function isCloudStem(stem: string): boolean {
  return CURSOR_CLOUD_STEM_PREFIXES.some((prefix) => stem.startsWith(prefix));
}

function addToIndex(
  index: Map<string, CursorListedFile[]>,
  key: string | undefined,
  file: CursorListedFile
): void {
  if (key === undefined) return;
  const list = index.get(key) ?? [];
  // A file's entries are added one after another, so a repeat can only be
  // the last one; searching the whole list would be quadratic in a common key.
  if (list.at(-1) !== file) list.push(file);
  index.set(key, list);
}

function uniqueFlags(
  flags: readonly ExternalImportSessionFlag[]
): ExternalImportSessionFlag[] {
  return [...new Set(flags)];
}

/** An id for an entry that is listed and counted but is not a session of its own. */
function entryId(file: CursorListedFile, scanOrder: number): string {
  return `${file.stem}@${file.projectFolder}~${file.kind}~${scanOrder}`;
}

/**
 * Row times: a row's own time, never lower than the row before; rows without
 * one follow the row before by a millisecond, and rows before the first timed
 * row follow the session's creation.
 */
function assignTimes(
  rows: readonly CursorRowDraft[],
  creationMs: number
): { lastAtMs: number | undefined; synthetic: boolean } {
  let previous: number | undefined;
  let synthetic = true;
  for (const row of rows) {
    if (row.ownAtMs !== undefined) synthetic = false;
    const floor = previous === undefined ? creationMs : previous + 1;
    const atMs = Math.max(row.ownAtMs ?? floor, floor);
    row.message.atMs = atMs;
    previous = atMs;
  }
  return { lastAtMs: previous, synthetic };
}

function sessionTimes(input: {
  meta: CursorChatMeta | undefined;
  firstTimeMs: number | undefined;
  lastTimeMs: number | undefined;
  mtimeMs: number;
}): { createdAtMs: number; lastActivityAtMs: number; fromFile: boolean } {
  const { meta, firstTimeMs, lastTimeMs, mtimeMs } = input;
  const stored = meta?.createdAtMs;
  const createdAtMs =
    stored !== undefined && firstTimeMs !== undefined
      ? Math.min(stored, firstTimeMs)
      : (stored ?? firstTimeMs ?? mtimeMs);
  const lastActivityAtMs = Math.max(
    meta?.updatedAtMs ?? mtimeMs,
    lastTimeMs ?? 0,
    createdAtMs
  );
  return {
    createdAtMs,
    lastActivityAtMs,
    fromFile: stored === undefined && firstTimeMs === undefined,
  };
}

function titleOf(input: {
  meta: CursorChatMeta | undefined;
  firstUserText: string | undefined;
  createdAtMs: number;
  decision: CursorGroupDecision | undefined;
  projectFolder: string;
}): string {
  const base =
    input.meta?.title ??
    (input.firstUserText === undefined
      ? undefined
      : normalizeForComparison(input.firstUserText)) ??
    `${CURSOR_FALLBACK_TITLE_PREFIX}${isoDay(input.createdAtMs) ?? ''}`;
  return input.decision?.role === CursorGroupRole.SecondCopy
    ? `${base} (second copy, Cursor project folder ${input.projectFolder})`
    : base;
}

function sessionNotes(input: {
  file: CursorListedFile;
  digest: CursorFileDigest;
  classification: CursorClassification;
  decision: CursorGroupDecision | undefined;
  parsed?: CursorParsedTranscript;
  filled?: number;
  timesFromFile?: boolean;
}): SessionNote[] {
  const { file, digest, classification, decision, parsed } = input;
  const notes: SessionNote[] = [];
  if (classification.sideChat && digest.sideChat) {
    const parent = classification.links.find(
      (link) => link.relation === SessionLinkRelation.ForkedFrom
    );
    notes.push({
      code: CursorNoteCode.SideChat,
      count: digest.sideChat.inheritedMessages,
      ...(parent ? { relatedKey: parent.key } : {}),
    });
  }
  if (decision?.role === CursorGroupRole.SecondCopy && decision.primaryKey) {
    notes.push({
      code: CursorNoteCode.SecondCopy,
      relatedKey: decision.primaryKey,
    });
  }
  if (isCloudStem(file.stem))
    notes.push({ code: CursorNoteCode.CloudTranscript });
  if (digest.claudeCodeHint) {
    notes.push({ code: CursorNoteCode.ProbablyContinuedFromClaudeCode });
  }
  if (!parsed) return notes;
  if (
    parsed.lastTurnStatus === 'aborted' ||
    parsed.lastTurnStatus === 'error'
  ) {
    notes.push({ code: CursorNoteCode.Interrupted });
  }
  if (input.filled) {
    notes.push({ code: CursorNoteCode.TaskResultsFilled, count: input.filled });
  }
  if (input.timesFromFile) notes.push({ code: CursorNoteCode.TimesFromFile });
  const counts: [CursorNoteCode, number][] = [
    [CursorNoteCode.UnreadTimestamps, parsed.unreadTimestamps],
    [CursorNoteCode.EmptyUserLinesSkipped, parsed.emptyUserLines],
    [CursorNoteCode.ErrorLinesSkipped, parsed.errorLines],
  ];
  for (const [code, count] of counts)
    if (count > 0) notes.push({ code, count });
  return notes;
}

function relationTo(
  fingerprint: SourceFingerprint | undefined,
  parsed: CursorParsedTranscript
): CursorSourceRelation | undefined {
  if (fingerprint?.kind !== CURSOR_FINGERPRINT_KIND) return undefined;
  if (
    parsed.messageLineCount === fingerprint.messageCount &&
    parsed.linesSha256 === fingerprint.value
  ) {
    return CursorSourceRelation.Same;
  }
  return parsed.messageLineCount > fingerprint.messageCount &&
    parsed.prefixSha256 === fingerprint.value
    ? CursorSourceRelation.Grew
    : CursorSourceRelation.Diverged;
}

/**
 * The Cursor transcript adapter (first release: transcripts and plain-file
 * metadata, no database). One instance serves one discovery at a time:
 * `findRoots` starts a new list-time pass, and the per-file digests are kept
 * while each file's size and modification time stay.
 */
export function createCursorAdapter(
  options: CursorAdapterOptions = {}
): CursorSourceAdapter {
  const rereadDelayMs = options.rereadDelayMs ?? CURSOR_REREAD_DELAY_MS;
  let roots: SourceRoot[] = [];
  let configRoots: SourceRoot[] = [];
  let listingsPromise: Promise<CursorRootListing[]> | undefined;
  // Roots of the current pass whose store could not be listed; the others
  // stay listed, so one unreadable root leaves the source available.
  let refusedRoots = new Map<string, SourceReadRefusal>();
  let scanPromise: Promise<CursorScan> | undefined;
  // The callers waiting on the current scan.
  let scanWaiters = new Set<{ touch(): void }>();
  let probeCache = new Map<string, Promise<string | undefined>>();
  const digestCache = new Map<string, CursorDigestCacheEntry>();
  // Keyed by the listings of one pass, so a new pass never sees an old index.
  const listedByPath = new WeakMap<
    CursorRootListing[],
    Map<string, CursorListedFile>
  >();

  function startPlan(): void {
    listingsPromise = undefined;
    scanPromise = undefined;
    probeCache = new Map();
  }

  function knowRoot(root: SourceRoot): void {
    if (roots.some((other) => other.realPath === root.realPath)) return;
    roots = [...roots, root];
    if (!configRoots.some((other) => other.realPath === root.realPath)) {
      configRoots = [...configRoots, root];
    }
    startPlan();
  }

  async function listings(ctx: ListContext): Promise<CursorRootListing[]> {
    listingsPromise ??= (async () => {
      const result: CursorRootListing[] = [];
      const refused = new Map<string, SourceReadRefusal>();
      refusedRoots = refused;
      for (const root of roots) {
        try {
          result.push(await listCursorRoot(ctx.host, root, ctx));
        } catch (error) {
          if (
            !(error instanceof SourceReadRefusal) ||
            isCancellation(error, ctx.signal)
          ) {
            throw error;
          }
          logWarn('[ExternalImport] Cursor root not listed', {
            reason: error.reason,
          });
          refused.set(root.realPath, error);
        }
      }
      return result;
    })();
    try {
      return await listingsPromise;
    } catch (error) {
      listingsPromise = undefined;
      throw error;
    }
  }

  async function prefixOf(
    ctx: ListContext,
    file: CursorListedFile,
    count: number
  ): Promise<string | undefined> {
    try {
      const result = await readTranscriptStable(
        ctx.host,
        file.root,
        file.path,
        ctx,
        { keepRows: false, keepLineHashes: false, prefixCount: count },
        rereadDelayMs
      );
      return 'parsed' in result ? result.parsed.prefixSha256 : undefined;
    } catch (error) {
      if (
        error instanceof SourceReadRefusal &&
        !isCancellation(error, ctx.signal)
      ) {
        return undefined;
      }
      throw error;
    }
  }

  async function digestFor(
    ctx: ListContext,
    file: CursorListedFile,
    lineHashes: boolean
  ): Promise<CursorDigestCacheEntry['entry']> {
    const cached = digestCache.get(file.path);
    if (
      cached &&
      cached.sizeBytes === file.sizeBytes &&
      cached.mtimeMs === file.mtimeMs &&
      (cached.lineHashes || !lineHashes)
    ) {
      return cached.entry;
    }
    try {
      const result = await readTranscriptStable(
        ctx.host,
        file.root,
        file.path,
        ctx,
        { keepRows: false, keepLineHashes: lineHashes },
        rereadDelayMs
      );
      if ('failed' in result) return failedDigest(file, result.failed);
      const entry = digestOf(result.parsed, result.stat);
      digestCache.set(file.path, {
        sizeBytes: result.stat.sizeBytes,
        mtimeMs: result.stat.mtimeMs,
        lineHashes,
        entry,
      });
      return entry;
    } catch (error) {
      if (
        error instanceof SourceReadRefusal &&
        !isCancellation(error, ctx.signal)
      ) {
        return failedDigest(file, error.reason);
      }
      throw error;
    }
  }

  async function buildScan(ctx: ListContext): Promise<CursorScan> {
    const found = await listings(ctx);
    const chats = await readCursorChatIndex(ctx.host, configRoots, ctx);
    const scan: CursorScan = {
      listings: found,
      chats,
      byPath: new Map(),
      entries: new Map(),
      groups: new Map(),
      rootOrder: new Map(roots.map((root, index) => [root.realPath, index])),
      promptOwners: new Map(),
      firstMessageOwners: new Map(),
      namedBy: new Map(),
      metaFolders: [],
      trusted: new Map(),
    };
    for (const listing of found) {
      for (const file of [
        ...listing.transcripts,
        ...listing.legacy,
        ...listing.subagentFolders,
        ...listing.refused,
      ]) {
        scan.byPath.set(file.path, file);
      }
      for (const file of listing.transcripts)
        addToIndex(scan.groups, file.stem, file);
    }
    // Every transcript of every root, whatever the window: the side-chat
    // test and the subagent index need whole files.
    for (const listing of found) {
      for (const file of listing.transcripts) {
        throwIfCancelled(ctx.signal);
        ctx.deadline.touch();
        const grouped = (scan.groups.get(file.stem)?.length ?? 0) > 1;
        const entry = await digestFor(ctx, file, grouped);
        scan.entries.set(file.path, entry);
        const { digest } = entry;
        if (digest.skip) continue;
        for (const sha of digest.delegationPromptSha256s) {
          addToIndex(scan.promptOwners, sha, file);
        }
        addToIndex(
          scan.firstMessageOwners,
          digest.firstUserMessageSha256,
          file
        );
        for (const id of digest.namedIds) addToIndex(scan.namedBy, id, file);
      }
    }
    for (const metas of chats.byId.values()) {
      for (const meta of metas) {
        if (
          meta.cwd !== undefined &&
          (await recordedPathState(meta.cwd, ctx.host.homeDir())) ===
            RecordedPathState.Present
        ) {
          scan.metaFolders.push(resolve(meta.cwd));
        }
      }
    }
    return scan;
  }

  async function ensureScan(ctx: ListContext): Promise<CursorScan> {
    if (!scanPromise) scanWaiters = new Set();
    const waiters = scanWaiters;
    const waiter = { touch: () => ctx.deadline.touch() };
    waiters.add(waiter);
    // Each caller has its own deadline, and the scan is shared: its progress
    // is progress for every caller waiting on it.
    scanPromise ??= buildScan({
      ...ctx,
      deadline: {
        touch: () => {
          for (const other of waiters) other.touch();
        },
      },
    });
    try {
      return await scanPromise;
    } catch (error) {
      scanPromise = undefined;
      throw error;
    } finally {
      waiters.delete(waiter);
    }
  }

  async function folderOf(
    ctx: ListContext,
    scan: CursorScan,
    file: CursorListedFile
  ): Promise<CursorFolderResult> {
    const listing = scan.listings.find(
      (entry) => entry.root.realPath === file.root.realPath
    );
    const trustPath = listing?.trustFiles.get(file.projectFolder);
    let workspaceTrustedPath: string | undefined;
    if (trustPath !== undefined) {
      let read = scan.trusted.get(trustPath);
      if (!read) {
        read = readWorkspaceTrustedPath(ctx.host, file.root, trustPath);
        scan.trusted.set(trustPath, read);
      }
      const reading = read;
      workspaceTrustedPath = await reading.catch((error: unknown) => {
        // A failed read is not a missing hint: the next folder lookup tries again.
        if (scan.trusted.get(trustPath) === reading) {
          scan.trusted.delete(trustPath);
        }
        if (
          isCancellation(error, ctx.signal) ||
          !(error instanceof SourceReadRefusal)
        ) {
          throw error;
        }
        logWarn('[ExternalImport] Cursor workspace hint could not be read', {
          reason: error.reason,
        });
        return undefined;
      });
    }
    const known = new Set(await ctx.knownFolders());
    for (const folder of scan.metaFolders) known.add(folder);
    const meta = metaFor(scan.chats, file);
    return recoverFolder({
      homeDir: ctx.host.homeDir(),
      projectFolder: file.projectFolder,
      cloud: isCloudStem(file.stem),
      ...(meta ? { meta } : {}),
      ...(workspaceTrustedPath === undefined ? {} : { workspaceTrustedPath }),
      knownFolders: known,
      probeCache,
    });
  }

  /** Entries that are named and counted, never opened. */
  function notASession(
    file: CursorListedFile
  ): ExternalImportReasonCode | undefined {
    if (file.kind === CursorFileKind.Legacy)
      return ExternalImportReasonCode.LegacyFormat;
    if (file.kind === CursorFileKind.SubagentFolder) {
      return ExternalImportReasonCode.NotASession;
    }
    if (file.kind === CursorFileKind.Refused) {
      return file.refused ?? ExternalImportReasonCode.Unreadable;
    }
    return undefined;
  }

  async function lookup(
    candidate: Candidate,
    ctx: ListContext
  ): Promise<CursorListedFile | undefined> {
    knowRoot(candidate.root);
    const all = await listings(ctx);
    let byPath = listedByPath.get(all);
    if (!byPath) {
      byPath = new Map();
      for (const listing of all) {
        for (const files of [
          listing.transcripts,
          listing.legacy,
          listing.subagentFolders,
          listing.refused,
        ]) {
          for (const file of files) {
            if (!byPath.has(file.path)) byPath.set(file.path, file);
          }
        }
      }
      listedByPath.set(all, byPath);
    }
    return byPath.get(candidate.path);
  }

  function skippedFacts(
    file: CursorListedFile,
    scan: CursorScan | undefined,
    reason: ExternalImportReasonCode,
    extra: Partial<SessionFacts> = {}
  ): SessionFacts {
    const order = scan?.rootOrder.get(file.root.realPath) ?? 0;
    return {
      sourceSessionId: extra.sourceSessionId ?? entryId(file, order),
      class: ExternalImportSessionClass.User,
      fidelity: ExternalImportFidelity.TranscriptOnly,
      flags: [],
      ...extra,
      skip: { reason },
    };
  }

  /**
   * The file that stands for `file`'s session, with its group decision: the
   * file itself, or the longest file it is merged into. A merged copy stands
   * for its session too, so a date window that holds only the copy still
   * lists the conversation. Otherwise the skip that keeps a file from being
   * a session.
   */
  async function groupOf(
    ctx: ListContext,
    scan: CursorScan,
    file: CursorListedFile
  ): Promise<
    | { file: CursorListedFile; decision: CursorGroupDecision }
    | ExternalImportReasonCode
  > {
    const decisions = await decideGroup(
      file.stem,
      scan,
      ctx.ledger,
      (other, count) => prefixOf(ctx, other, count)
    );
    const decision = decisions.get(file.path);
    if (!decision) return ExternalImportReasonCode.NotFound;
    if (decision.role === CursorGroupRole.Conflict) {
      return ExternalImportReasonCode.IdConflict;
    }
    if (decision.role !== CursorGroupRole.Merged) return { file, decision };
    const head = decisions.get(decision.readFile.path);
    return head
      ? { file: decision.readFile, decision: head }
      : ExternalImportReasonCode.NotFound;
  }

  /** Whether every other file of `file`'s stem failed its list-time read. */
  function noOtherCopyReadable(
    scan: CursorScan,
    file: CursorListedFile
  ): boolean {
    return (scan.groups.get(file.stem) ?? []).every(
      (other) =>
        other === file ||
        scan.entries.get(other.path)?.digest.skip !== undefined
    );
  }

  function inProgress(
    ctx: ListContext,
    mtimeMs: number,
    truncatedLastLine: boolean
  ): boolean {
    return (
      truncatedLastLine || ctx.host.now() - mtimeMs < CURSOR_BUSY_WINDOW_MS
    );
  }

  /** Delegation results filled from the one subagent transcript a call's prompt matches. */
  async function fillDelegations(
    ctx: ListContext,
    scan: CursorScan,
    file: CursorListedFile,
    parsed: CursorParsedTranscript
  ): Promise<{ rows: CursorRowDraft[]; filled: number; waiting: number }> {
    const childOf = new Map<string, CursorListedFile>();
    const callsPerChild = new Map<string, number>();
    for (const call of parsed.delegations) {
      if (call.promptSha256 === undefined) continue;
      const children = (
        scan.firstMessageOwners.get(call.promptSha256) ?? []
      ).filter(
        (other) =>
          other.stem !== file.stem &&
          other.root.realPath === file.root.realPath &&
          scan.entries.get(other.path)?.digest.firstUserComparable === true &&
          !scan.entries.get(other.path)?.digest.sideChat
      );
      for (const child of children) {
        callsPerChild.set(child.path, (callsPerChild.get(child.path) ?? 0) + 1);
      }
      const [only, ...more] = children;
      if (only && more.length === 0) childOf.set(call.sourceCallId, only);
    }
    const results = new Map<string, ToolResultPart[]>();
    let filled = 0;
    let waiting = 0;
    for (const call of parsed.delegations) {
      const child = childOf.get(call.sourceCallId);
      if (!child || callsPerChild.get(child.path) !== 1) continue;
      let text: string | undefined;
      try {
        const read = await readTranscriptStable(
          ctx.host,
          child.root,
          child.path,
          ctx,
          { keepRows: false, keepLineHashes: false },
          rereadDelayMs
        );
        // The scan may be older than the child: a child rewritten since
        // then no longer answers this call.
        const answering =
          'parsed' in read &&
          read.parsed.firstUserComparable &&
          read.parsed.firstUserMessageSha256 === call.promptSha256 &&
          !read.parsed.sideChat
            ? read.parsed
            : undefined;
        text = answering?.lastAssistantText;
        if (answering && text === undefined) waiting += 1;
      } catch (error) {
        // An unreadable child leaves the call with the normal placeholder.
        if (
          error instanceof SourceReadRefusal &&
          !isCancellation(error, ctx.signal)
        ) {
          continue;
        }
        throw error;
      }
      if (text === undefined) continue;
      const list = results.get(call.messageKey) ?? [];
      list.push({
        type: NormalizedPartType.ToolResult,
        sourceCallId: call.sourceCallId,
        text: `${CURSOR_TASK_RESULT_PREFIX}\n${text}`,
      });
      results.set(call.messageKey, list);
      filled += 1;
    }
    const rows: CursorRowDraft[] = [];
    for (const row of parsed.rows) {
      rows.push(row);
      const filledHere = results.get(row.message.key);
      if (filledHere && row.message.kind === NormalizedMessageKind.Assistant) {
        rows.push({
          message: {
            kind: NormalizedMessageKind.ToolResults,
            key: `${row.message.key}:r`,
            atMs: 0,
            results: filledHere,
          },
        });
      }
    }
    return { rows, filled, waiting };
  }

  return {
    source: SOURCE,
    // A Cursor session's facts also come from its chat index and sibling
    // transcripts, so one file's size and time do not pin them.
    usesFileFactsCache: false,

    async findRoots(host: ImporterHost, extraRoots: string[]) {
      const override = testRootOverride(host, SOURCE);
      if (override !== undefined) {
        roots = await resolveTestRoots(SOURCE, override);
        configRoots = roots;
        startPlan();
        return roots;
      }
      const home = host.homeDir();
      const dataDir = host.env(CURSOR_DATA_DIR_ENV);
      const extras = extraRoots.map((path) => ({
        path,
        kind: ExternalImportRootKind.Extra,
      }));
      roots = await resolveDedupedRoots(SOURCE, [
        ...(dataDir
          ? [{ path: dataDir, kind: ExternalImportRootKind.Env }]
          : []),
        // The editor writes here whatever CURSOR_DATA_DIR says.
        { path: join(home, '.cursor'), kind: ExternalImportRootKind.Default },
        ...extras,
      ]);
      const configDir = host.env(CURSOR_CONFIG_DIR_ENV);
      const xdg = host.env(XDG_CONFIG_HOME_ENV);
      const config = configDir
        ? { path: configDir, kind: ExternalImportRootKind.Env }
        : xdg
          ? { path: join(xdg, 'cursor'), kind: ExternalImportRootKind.Env }
          : {
              path: join(home, '.cursor'),
              kind: ExternalImportRootKind.Default,
            };
      // The config folder holds only the CLI's chat metadata, so one that
      // cannot be reached leaves the transcripts importable without it.
      configRoots = await resolveDedupedRoots(SOURCE, [
        config,
        ...extras,
      ]).catch((error: unknown) => {
        if (!(error instanceof SourceReadRefusal)) throw error;
        logWarn('[ExternalImport] Cursor config folder not reachable', {
          reason: error.reason,
        });
        return [];
      });
      startPlan();
      return roots;
    },

    async *listCandidates(root: SourceRoot, ctx: ListContext) {
      knowRoot(root);
      const all = await listings(ctx);
      const refusal = refusedRoots.get(root.realPath);
      if (refusal) throw refusal;
      const listing = all.find(
        (entry) => entry.root.realPath === root.realPath
      );
      if (!listing) return;
      const stems = new Map<string, string[]>();
      for (const other of all) {
        for (const file of other.transcripts) {
          const paths = stems.get(file.stem);
          if (paths) paths.push(file.path);
          else stems.set(file.stem, [file.path]);
        }
      }
      const candidate = (file: CursorListedFile): Candidate => {
        const groupPaths = (stems.get(file.stem) ?? []).filter(
          (path) => path !== file.path
        );
        return {
          source: SOURCE,
          root,
          path: file.path,
          ...(file.kind !== CursorFileKind.Legacy && groupPaths.length > 0
            ? { groupPaths }
            : {}),
          sizeBytes: file.sizeBytes,
          mtimeMs: file.mtimeMs,
          ...(isCloudStem(file.stem) ? { remote: true } : {}),
        };
      };
      for (const file of listing.transcripts) {
        ctx.deadline.touch();
        yield candidate(file);
      }
      // A `.txt` beside a `.jsonl` of the same id is ignored.
      for (const file of listing.legacy)
        if (!stems.has(file.stem)) yield candidate(file);
      for (const file of listing.subagentFolders) yield candidate(file);
      for (const file of listing.refused) yield candidate(file);
    },

    async describe(
      candidate: Candidate,
      ctx: ListContext
    ): Promise<SessionFacts> {
      const listed = await lookup(candidate, ctx);
      if (!listed) {
        return {
          sourceSessionId: candidate.path,
          class: ExternalImportSessionClass.User,
          fidelity: ExternalImportFidelity.TranscriptOnly,
          flags: [],
          skip: { reason: ExternalImportReasonCode.NotFound },
        };
      }
      const early = notASession(listed);
      if (early) return skippedFacts(listed, undefined, early);
      const scan = await ensureScan(ctx);
      const own = scan.entries.get(listed.path);
      if (!own)
        return skippedFacts(listed, scan, ExternalImportReasonCode.NotFound);
      if (own.digest.skip) {
        // While another copy of the conversation can be read, this one is
        // listed under an id of its own, so it cannot take the session's row.
        return skippedFacts(
          listed,
          scan,
          own.digest.skip,
          noOtherCopyReadable(scan, listed)
            ? { sourceSessionId: listed.stem }
            : {}
        );
      }
      const group = await groupOf(ctx, scan, listed);
      if (typeof group === 'string') return skippedFacts(listed, scan, group);
      const { file, decision } = group;
      const entry = scan.entries.get(file.path) ?? own;
      const classification = await classifyTranscript(
        file,
        entry.digest,
        scan,
        (other, count) => prefixOf(ctx, other, count)
      );
      const evidence = classification.evidence
        ? { subagentEvidence: classification.evidence }
        : {};
      if (classification.notSelectable) {
        return skippedFacts(file, scan, ExternalImportReasonCode.Subagent, {
          sourceSessionId: decision.sourceSessionId,
          class: ExternalImportSessionClass.Subagent,
          links: classification.links,
          ...evidence,
        });
      }
      const meta = metaFor(scan.chats, file);
      const folder = await folderOf(ctx, scan, file);
      const times = sessionTimes({
        meta,
        firstTimeMs: entry.digest.firstTimeMs,
        lastTimeMs: entry.digest.lastTimeMs,
        mtimeMs: file.mtimeMs,
      });
      const links: SessionLink[] = [...classification.links];
      if (decision.primaryKey) {
        links.push({
          relation: SessionLinkRelation.ForkedFrom,
          key: decision.primaryKey,
        });
      }
      const notes = sessionNotes({
        file,
        digest: entry.digest,
        classification,
        decision,
      });
      return {
        sourceSessionId: decision.sourceSessionId,
        class: classification.class,
        title: titleOf({
          meta,
          firstUserText: entry.firstPrompt,
          createdAtMs: times.createdAtMs,
          decision,
          projectFolder: file.projectFolder,
        }),
        ...(entry.firstPrompt ? { firstPrompt: entry.firstPrompt } : {}),
        ...(folder.cwd ? { cwd: folder.cwd } : {}),
        createdAtMs: times.createdAtMs,
        lastActivityAtMs:
          file === listed
            ? times.lastActivityAtMs
            : Math.max(times.lastActivityAtMs, listed.mtimeMs),
        ...(entry.digest.firstUserMessageSha256
          ? { firstUserMessageSha256: entry.digest.firstUserMessageSha256 }
          : {}),
        fidelity: ExternalImportFidelity.TranscriptOnly,
        flags: uniqueFlags([
          ...folder.flags,
          ...(inProgress(ctx, file.mtimeMs, entry.digest.truncatedLastLine)
            ? [ExternalImportSessionFlag.InProgressAtImport]
            : []),
        ]),
        ...(links.length > 0 ? { links } : {}),
        ...evidence,
        ...(notes.length > 0 ? { notes } : {}),
      };
    },

    async read(candidate: Candidate, ctx: ReadContext): Promise<ReadOutcome> {
      const skip = (
        reason: ExternalImportReasonCode,
        facts?: Partial<SessionFacts>
      ): ReadOutcome => ({
        kind: ReadOutcomeKind.Skip,
        reason,
        ...(facts ? { facts } : {}),
      });
      const fail = (
        reason: ExternalImportReasonCode,
        detail?: Record<string, number>
      ): ReadOutcome => ({
        kind: ReadOutcomeKind.Fail,
        reason,
        stage: ExternalImportItemStage.Reading,
        ...(detail ? { detail } : {}),
      });
      try {
        const listed = await lookup(candidate, ctx);
        if (!listed) return fail(ExternalImportReasonCode.NotFound);
        const early = notASession(listed);
        if (early) return skip(early);
        const scan = await ensureScan(ctx);
        let group = await groupOf(ctx, scan, listed);
        if (
          group === ExternalImportReasonCode.NotFound &&
          scan.entries.get(listed.path)?.digest.skip !== undefined &&
          noOtherCopyReadable(scan, listed)
        ) {
          // The list-time read failed and no other file stands for the
          // session: the full read tries again and reports its own outcome.
          group = {
            file: listed,
            decision: {
              role: CursorGroupRole.Primary,
              sourceSessionId: listed.stem,
              readFile: listed,
            },
          };
        }
        if (typeof group === 'string') {
          return group === ExternalImportReasonCode.NotFound
            ? fail(group)
            : skip(group);
        }
        const { file, decision } = group;
        const recorded = ctx.ledgerEntry?.sourceFingerprint;
        const result = await readTranscriptStable(
          ctx.host,
          file.root,
          file.path,
          ctx,
          {
            keepRows: true,
            keepLineHashes: false,
            ...(recorded?.kind === CURSOR_FINGERPRINT_KIND
              ? { prefixCount: recorded.messageCount }
              : {}),
          },
          rereadDelayMs
        );
        if ('failed' in result) {
          return fail(
            result.failed,
            result.sizeBytes === undefined
              ? undefined
              : {
                  sizeBytes: result.sizeBytes,
                  limitBytes: ctx.limits.maxSessionBytes,
                }
          );
        }
        const { parsed, stat } = result;
        const { digest } = digestOf(parsed, stat);
        if (digest.skip) return skip(digest.skip);

        const relation = relationTo(recorded, parsed);
        if (
          relation === CursorSourceRelation.Diverged &&
          ctx.host.now() - stat.mtimeMs < CURSOR_BUSY_WINDOW_MS
        ) {
          // Most likely read between two chunks of a rewrite.
          return skip(ExternalImportReasonCode.SourceBusy);
        }
        const classification = await classifyTranscript(
          file,
          digest,
          scan,
          (other, count) => prefixOf(ctx, other, count)
        );
        const evidence = classification.evidence
          ? { subagentEvidence: classification.evidence }
          : {};
        if (classification.notSelectable) {
          return skip(ExternalImportReasonCode.Subagent, {
            sourceSessionId: decision.sourceSessionId,
            class: ExternalImportSessionClass.Subagent,
            links: classification.links,
            ...evidence,
          });
        }

        const meta = metaFor(scan.chats, file);
        const folder = await folderOf(ctx, scan, file);
        const { rows, filled, waiting } = await fillDelegations(
          ctx,
          scan,
          file,
          parsed
        );
        const times = sessionTimes({
          meta,
          firstTimeMs: parsed.firstTimeMs,
          lastTimeMs: parsed.lastTimeMs,
          mtimeMs: stat.mtimeMs,
        });
        const assigned = assignTimes(rows, times.createdAtMs);
        const inProgressNow = inProgress(
          ctx,
          stat.mtimeMs,
          parsed.truncatedLastLine
        );
        const links: SessionLink[] = [...classification.links];
        if (decision.primaryKey) {
          links.push({
            relation: SessionLinkRelation.ForkedFrom,
            key: decision.primaryKey,
          });
        }
        const notes = sessionNotes({
          file,
          digest,
          classification,
          decision,
          parsed,
          filled,
          timesFromFile: times.fromFile,
        });
        const subagents = childrenOf(
          file,
          digest.delegationPromptSha256s,
          digest.namedIds,
          scan
        );
        const messages: NormalizedMessage[] = rows.map((row) => row.message);
        const session: NormalizedSession = {
          source: SOURCE,
          sourceSessionId: decision.sourceSessionId,
          title: titleOf({
            meta,
            firstUserText: parsed.firstUserText,
            createdAtMs: times.createdAtMs,
            decision,
            projectFolder: file.projectFolder,
          }),
          ...(folder.cwd ? { cwd: folder.cwd } : {}),
          ...(folder.originalCwd ? { originalCwd: folder.originalCwd } : {}),
          createdAtMs: times.createdAtMs,
          lastActivityAtMs: Math.max(
            times.lastActivityAtMs,
            assigned.lastAtMs ?? 0
          ),
          class: classification.class,
          fidelity: ExternalImportFidelity.TranscriptOnly,
          sourceStore: CURSOR_SOURCE_STORE,
          readPath: file.path,
          folderSource: folder.folderSource,
          ...(folder.sourceProjectFolderName
            ? { sourceProjectFolderName: folder.sourceProjectFolderName }
            : {}),
          flags: uniqueFlags([
            ...folder.flags,
            ...(inProgressNow
              ? [ExternalImportSessionFlag.InProgressAtImport]
              : []),
            // A child yet to answer can answer with the parent's file
            // unchanged; a partial import is read again on every listing.
            ...(parsed.unknownLines > 0 || waiting > 0
              ? [ExternalImportSessionFlag.Partial]
              : []),
            ...(assigned.synthetic
              ? [ExternalImportSessionFlag.SyntheticTimes]
              : []),
          ]),
          ...(inProgressNow
            ? { inProgressMark: InProgressMark.InProgressAtImport }
            : {}),
          links,
          ...(digest.firstUserMessageSha256
            ? { firstUserMessageSha256: digest.firstUserMessageSha256 }
            : {}),
          ...(subagents.length > 0 ? { subagents } : {}),
          ...evidence,
          ...(notes.length > 0 ? { notes } : {}),
          messages,
          fingerprint: {
            kind: CURSOR_FINGERPRINT_KIND,
            value: parsed.linesSha256,
            messageCount: parsed.messageLineCount,
            ...(relation === undefined
              ? {}
              : {
                  extra: {
                    relation,
                    ...(parsed.prefixSha256 === undefined
                      ? {}
                      : { prefixSha256: parsed.prefixSha256 }),
                  },
                }),
          },
          loss: parsed.loss,
        };
        return { kind: ReadOutcomeKind.Session, session };
      } catch (error) {
        if (
          error instanceof SourceReadRefusal &&
          !isCancellation(error, ctx.signal)
        ) {
          return fail(error.reason);
        }
        throw error;
      }
    },

    async summarize(ctx: ListContext) {
      const scan = await ensureScan(ctx);
      const stems = new Set(scan.groups.keys());
      let oldestTranscriptMs: number | undefined;
      for (const [path, entry] of scan.entries) {
        const file = scan.byPath.get(path);
        if (!file || entry.digest.skip) continue;
        const createdAtMs = entry.digest.firstTimeMs ?? file.mtimeMs;
        oldestTranscriptMs = Math.min(
          oldestTranscriptMs ?? createdAtMs,
          createdAtMs
        );
      }
      let chatsWithoutTranscript = 0;
      for (const [chatId, metas] of scan.chats.byId) {
        if (!stems.has(chatId) && metas.some((meta) => meta.hasConversation))
          chatsWithoutTranscript += 1;
      }
      return {
        ...(oldestTranscriptMs === undefined ? {} : { oldestTranscriptMs }),
        chatsWithoutTranscript,
      };
    },
  };
}
