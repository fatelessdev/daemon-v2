import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { ExternalImportReasonCode } from '@factory/droid-sdk-core/protocol/daemon';
import { tryParseJson } from '@factory/utils/json';

import { SourceReadRefusal } from '../../errors';
import { throwIfCancelled } from '../read-fs';
import {
  CURSOR_FIRST_PROMPT_CHARS,
  CURSOR_META_MAX_BYTES,
  CURSOR_TRUST_FILE_MAX_BYTES,
} from './constants';
import { CursorFileKind } from './enums';
import { createTranscriptParser } from './lines';
import { ChatMetaFileSchema, WorkspaceTrustedFileSchema } from './schemas';
import { cursorSlug, idsNamedIn, normalizeForComparison } from './text';

import type {
  ImporterHost,
  ListContext,
  SourceEntryStat,
  SourceRoot,
} from '../../types';
import type { SourceReadRefusalReason } from '../types';
import type {
  CursorChatIndex,
  CursorChatMeta,
  CursorFileDigest,
  CursorListedFile,
  CursorParsedTranscript,
  CursorParseOptions,
  CursorRootListing,
  CursorScanEntry,
} from './types';

async function statEntry(
  host: ImporterHost,
  root: SourceRoot,
  path: string
): Promise<SourceEntryStat | { refused: ExternalImportReasonCode }> {
  try {
    return await host.readSource.stat(root, path);
  } catch (error) {
    if (error instanceof SourceReadRefusal) return { refused: error.reason };
    throw error;
  }
}

async function listNames(
  host: ImporterHost,
  root: SourceRoot,
  path: string
): Promise<string[] | { refused: SourceReadRefusalReason }> {
  try {
    return await host.readSource.readDir(root, path);
  } catch (error) {
    if (error instanceof SourceReadRefusal) return { refused: error.reason };
    throw error;
  }
}

function stemOf(name: string): string {
  return name.replace(/\.(jsonl|txt)$/, '');
}

/**
 * The transcript names below one data folder: each project folder's
 * `agent-transcripts/` in its three layouts, legacy `.txt` names and
 * `.workspace-trusted` files. Lists and measures; opens nothing.
 */
export async function listCursorRoot(
  host: ImporterHost,
  root: SourceRoot,
  ctx: ListContext
): Promise<CursorRootListing> {
  const listing: CursorRootListing = {
    root,
    transcripts: [],
    legacy: [],
    subagentFolders: [],
    refused: [],
    trustFiles: new Map(),
  };
  const projectsDir = join(root.path, 'projects');
  const projects = await listNames(host, root, projectsDir);
  if (!Array.isArray(projects)) {
    if (projects.refused === ExternalImportReasonCode.NotFound) return listing;
    // An unreadable projects folder is a refused store, not an empty one.
    throw new SourceReadRefusal(projects.refused);
  }

  const add = (
    kind: CursorFileKind,
    entry: {
      path: string;
      projectFolder: string;
      name: string;
      parentId?: string;
    },
    found: SourceEntryStat | { refused: ExternalImportReasonCode }
  ): void => {
    const base = {
      root,
      path: entry.path,
      projectFolder: entry.projectFolder,
      stem: stemOf(entry.name),
      ...(entry.parentId === undefined ? {} : { parentId: entry.parentId }),
    };
    if ('refused' in found) {
      if (found.refused === ExternalImportReasonCode.NotFound) return;
      listing.refused.push({
        ...base,
        kind: CursorFileKind.Refused,
        sizeBytes: 0,
        mtimeMs: 0,
        refused: found.refused,
      });
      return;
    }
    const file = {
      ...base,
      kind,
      sizeBytes: found.sizeBytes,
      mtimeMs: found.mtimeMs,
    };
    if (kind === CursorFileKind.Legacy) listing.legacy.push(file);
    else if (kind === CursorFileKind.SubagentFolder) {
      listing.subagentFolders.push(file);
    } else listing.transcripts.push(file);
  };

  for (const projectFolder of projects) {
    throwIfCancelled(ctx.signal);
    ctx.deadline.touch();
    const projectDir = join(projectsDir, projectFolder);
    const inProject = await listNames(host, root, projectDir);
    if (!Array.isArray(inProject)) {
      add(
        CursorFileKind.Refused,
        { path: projectDir, projectFolder, name: projectFolder },
        inProject
      );
      continue;
    }
    if (inProject.includes('.workspace-trusted')) {
      listing.trustFiles.set(
        projectFolder,
        join(projectDir, '.workspace-trusted')
      );
    }
    if (!inProject.includes('agent-transcripts')) continue;
    const transcriptsDir = join(projectDir, 'agent-transcripts');
    const names = await listNames(host, root, transcriptsDir);
    if (!Array.isArray(names)) {
      add(
        CursorFileKind.Refused,
        { path: transcriptsDir, projectFolder, name: 'agent-transcripts' },
        names
      );
      continue;
    }
    for (const name of names) {
      throwIfCancelled(ctx.signal);
      ctx.deadline.touch();
      const path = join(transcriptsDir, name);
      const found = await statEntry(host, root, path);
      if ('refused' in found || found.isFile) {
        if (name.endsWith('.jsonl') || 'refused' in found) {
          add(CursorFileKind.Flat, { path, projectFolder, name }, found);
        } else if (name.endsWith('.txt')) {
          add(CursorFileKind.Legacy, { path, projectFolder, name }, found);
        }
        continue;
      }
      if (!found.isDirectory) continue;
      const inner = await listNames(host, root, path);
      if (!Array.isArray(inner)) {
        add(CursorFileKind.Refused, { path, projectFolder, name }, inner);
        continue;
      }
      for (const extension of ['jsonl', 'txt']) {
        const fileName = `${name}.${extension}`;
        if (!inner.includes(fileName)) continue;
        const filePath = join(path, fileName);
        add(
          extension === 'jsonl' ? CursorFileKind.Nested : CursorFileKind.Legacy,
          { path: filePath, projectFolder, name: fileName },
          await statEntry(host, root, filePath)
        );
      }
      if (!inner.includes('subagents')) continue;
      const subagentsDir = join(path, 'subagents');
      const children = await listNames(host, root, subagentsDir);
      if (!Array.isArray(children)) {
        add(
          CursorFileKind.Refused,
          { path: subagentsDir, projectFolder, name: 'subagents' },
          children
        );
        continue;
      }
      for (const child of children) {
        throwIfCancelled(ctx.signal);
        ctx.deadline.touch();
        const childPath = join(subagentsDir, child);
        const childFound = await statEntry(host, root, childPath);
        const entry = {
          path: childPath,
          projectFolder,
          name: child,
          parentId: name,
        };
        if ('refused' in childFound)
          add(CursorFileKind.Refused, entry, childFound);
        else if (childFound.isDirectory) {
          add(CursorFileKind.SubagentFolder, entry, childFound);
        } else if (childFound.isFile && child.endsWith('.jsonl')) {
          add(CursorFileKind.Subagent, entry, childFound);
        }
      }
    }
  }
  return listing;
}

function acceptMeta(
  value: unknown,
  chatId: string,
  bucket: string | undefined
): CursorChatMeta | undefined {
  const parsed = ChatMetaFileSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const { createdAtMs, updatedAtMs, title, cwd } = parsed.data;
  return {
    chatId,
    ...(bucket === undefined ? {} : { bucket }),
    createdAtMs,
    ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
    ...(title !== undefined && title.trim() !== '' ? { title } : {}),
    ...(cwd !== undefined && cwd.trim() !== '' ? { cwd } : {}),
    isSubagent: parsed.data.isSubagent === true,
    hasConversation: parsed.data.hasConversation === true,
  };
}

/**
 * Accepted CLI `meta.json` files below each config folder, at both depths
 * (`chats/<md5>/<id>/` and `chats/<id>/`), by chat id.
 */
export async function readCursorChatIndex(
  host: ImporterHost,
  configRoots: readonly SourceRoot[],
  ctx: ListContext
): Promise<CursorChatIndex> {
  const index: CursorChatIndex = { byId: new Map() };
  const read = async (
    root: SourceRoot,
    path: string,
    chatId: string,
    bucket: string | undefined
  ): Promise<void> => {
    let bytes: Buffer;
    try {
      bytes = await host.readSource.readFile(root, path, {
        maxBytes: CURSOR_META_MAX_BYTES + 1,
      });
    } catch (error) {
      if (error instanceof SourceReadRefusal) return;
      throw error;
    }
    const meta =
      bytes.length > CURSOR_META_MAX_BYTES
        ? undefined
        : acceptMeta(tryParseJson(bytes.toString('utf8')), chatId, bucket);
    if (!meta) return;
    const metas = index.byId.get(chatId);
    if (metas) metas.push(meta);
    else index.byId.set(chatId, [meta]);
  };
  for (const root of configRoots) {
    const chatsDir = join(root.path, 'chats');
    const buckets = await listNames(host, root, chatsDir);
    if (!Array.isArray(buckets)) continue;
    for (const bucket of buckets) {
      throwIfCancelled(ctx.signal);
      ctx.deadline.touch();
      const bucketDir = join(chatsDir, bucket);
      const inner = await listNames(host, root, bucketDir);
      if (!Array.isArray(inner)) continue;
      if (inner.includes('meta.json')) {
        await read(root, join(bucketDir, 'meta.json'), bucket, undefined);
      }
      for (const chatId of inner) {
        if (chatId === 'meta.json') continue;
        throwIfCancelled(ctx.signal);
        ctx.deadline.touch();
        const found = await statEntry(host, root, join(bucketDir, chatId));
        if ('refused' in found || !found.isDirectory) continue;
        await read(root, join(bucketDir, chatId, 'meta.json'), chatId, bucket);
      }
    }
  }
  return index;
}

/**
 * The metadata of a transcript's chat id. One chat resumed in another folder
 * has a file per folder, so the one whose working directory gives the
 * transcript's project folder name is preferred.
 */
export function metaFor(
  index: CursorChatIndex,
  file: CursorListedFile
): CursorChatMeta | undefined {
  const metas = index.byId.get(file.stem) ?? [];
  return (
    metas.find(
      (meta) =>
        meta.cwd !== undefined && cursorSlug(meta.cwd) === file.projectFolder
    ) ?? metas[0]
  );
}

/**
 * `workspacePath` of a `.workspace-trusted` file; trust itself is never read.
 * Undefined when the file is gone or holds no path; any other refusal,
 * cancellation included, is thrown for the caller to tell apart.
 */
export async function readWorkspaceTrustedPath(
  host: ImporterHost,
  root: SourceRoot,
  path: string
): Promise<string | undefined> {
  let bytes: Buffer;
  try {
    bytes = await host.readSource.readFile(root, path, {
      maxBytes: CURSOR_TRUST_FILE_MAX_BYTES,
    });
  } catch (error) {
    if (
      error instanceof SourceReadRefusal &&
      error.reason === ExternalImportReasonCode.NotFound
    ) {
      return undefined;
    }
    throw error;
  }
  const parsed = WorkspaceTrustedFileSchema.safeParse(
    tryParseJson(bytes.toString('utf8'))
  );
  return parsed.success ? parsed.data.workspacePath : undefined;
}

async function parseOnce(
  host: ImporterHost,
  root: SourceRoot,
  path: string,
  sizeBytes: number,
  ctx: ListContext,
  options: CursorParseOptions
): Promise<CursorParsedTranscript> {
  const parser = createTranscriptParser(options);
  let pending: string | undefined;
  let hasPending = false;
  let count = 0;
  // Only the size admitted before the read: lines appended meanwhile are
  // read, if at all, by the re-read the changed size calls for.
  for await (const line of host.readSource.readLines(root, path, {
    maxLineBytes: ctx.limits.maxLineBytes,
    maxBytes: sizeBytes,
    signal: ctx.signal,
  })) {
    if (hasPending) parser.push(pending);
    pending = line;
    hasPending = true;
    count += 1;
    if (count % 500 === 0) ctx.deadline.touch();
  }
  let truncated = false;
  if (hasPending && sizeBytes > 0) {
    const last = await host.readSource.readFile(root, path, {
      maxBytes: 1,
      offset: sizeBytes - 1,
    });
    // A last line with no newline is still being written.
    truncated = last.length !== 1 || last[0] !== 0x0a;
    if (!truncated) parser.push(pending);
  }
  return parser.finish(truncated);
}

/**
 * Reads a transcript with its size and modification time checked before and
 * after: Cursor rewrites in place, so a changed file is read once more after
 * a pause, and a second change gives up.
 */
export async function readTranscriptStable(
  host: ImporterHost,
  root: SourceRoot,
  path: string,
  ctx: ListContext,
  options: CursorParseOptions,
  rereadDelayMs: number
): Promise<
  | { parsed: CursorParsedTranscript; stat: SourceEntryStat }
  | { failed: ExternalImportReasonCode; sizeBytes?: number }
> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    throwIfCancelled(ctx.signal);
    const before = await host.readSource.stat(root, path);
    if (!before.isFile) return { failed: ExternalImportReasonCode.Unreadable };
    if (before.sizeBytes > ctx.limits.maxSessionBytes) {
      return {
        failed: ExternalImportReasonCode.TooLarge,
        sizeBytes: before.sizeBytes,
      };
    }
    const parsed = await parseOnce(
      host,
      root,
      path,
      before.sizeBytes,
      ctx,
      options
    );
    const after = await host.readSource.stat(root, path);
    if (
      after.sizeBytes === before.sizeBytes &&
      after.mtimeMs === before.mtimeMs
    ) {
      return { parsed, stat: before };
    }
    if (attempt === 0 && rereadDelayMs > 0) {
      await sleep(rereadDelayMs, undefined, { signal: ctx.signal });
    }
  }
  return { failed: ExternalImportReasonCode.SourceChangedDuringRead };
}

/** Why a parsed file cannot be a session, if it cannot. */
function contentSkip(
  parsed: CursorParsedTranscript
): ExternalImportReasonCode | undefined {
  if (parsed.rowCount > 0) return undefined;
  // Only known lines, or none, is empty; unknown lines without a message
  // line may be messages in a new shape.
  return parsed.unknownLines > 0 && parsed.conversationLines === 0
    ? ExternalImportReasonCode.UnknownFormat
    : ExternalImportReasonCode.Empty;
}

/** The cacheable digest of a parse: hashes, counts and ids, no text. */
export function digestOf(
  parsed: CursorParsedTranscript,
  stat: SourceEntryStat
): CursorScanEntry {
  const namedIds = new Set(parsed.namedIds);
  for (const id of parsed.namedIds)
    for (const inner of idsNamedIn(id)) namedIds.add(inner);
  const skip = contentSkip(parsed);
  const digest: CursorFileDigest = {
    sizeBytes: stat.sizeBytes,
    mtimeMs: stat.mtimeMs,
    messageLineCount: parsed.messageLineCount,
    linesSha256: parsed.linesSha256,
    ...(parsed.lineSha256s ? { lineSha256s: parsed.lineSha256s } : {}),
    ...(parsed.firstUserMessageSha256 === undefined
      ? {}
      : { firstUserMessageSha256: parsed.firstUserMessageSha256 }),
    firstUserComparable: parsed.firstUserComparable,
    delegationPromptSha256s: parsed.delegations.flatMap((call) =>
      call.promptSha256 === undefined ? [] : [call.promptSha256]
    ),
    namedIds: [...namedIds],
    ...(parsed.sideChat ? { sideChat: parsed.sideChat } : {}),
    claudeCodeHint: parsed.claudeCodeHint,
    ...(parsed.firstTimeMs === undefined
      ? {}
      : { firstTimeMs: parsed.firstTimeMs }),
    ...(parsed.lastTimeMs === undefined
      ? {}
      : { lastTimeMs: parsed.lastTimeMs }),
    truncatedLastLine: parsed.truncatedLastLine,
    ...(skip ? { skip } : {}),
  };
  const firstPrompt =
    parsed.firstUserText === undefined
      ? undefined
      : normalizeForComparison(parsed.firstUserText).slice(
          0,
          CURSOR_FIRST_PROMPT_CHARS
        );
  return { digest, ...(firstPrompt ? { firstPrompt } : {}) };
}

/** A digest for a file that could not be read at list time. */
export function failedDigest(
  file: CursorListedFile,
  reason: ExternalImportReasonCode
): CursorScanEntry {
  return {
    digest: {
      sizeBytes: file.sizeBytes,
      mtimeMs: file.mtimeMs,
      messageLineCount: 0,
      linesSha256: '',
      firstUserComparable: false,
      delegationPromptSha256s: [],
      namedIds: [],
      claudeCodeHint: false,
      truncatedLastLine: false,
      skip: reason,
    },
  };
}
