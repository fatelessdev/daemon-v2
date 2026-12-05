import { join, relative, sep } from 'node:path';

import {
  ExternalImportItemStage,
  ExternalImportReasonCode,
  ExternalImportRootKind,
  ExternalImportSessionClass,
  ExternalImportSessionFlag,
  ExternalImportSource,
  ExternalImportFidelity,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import { ReadOutcomeKind, SessionLinkRelation } from '../../enums';
import { SourceReadRefusal } from '../../errors';
import { isCancellation, throwIfCancelled } from '../read-fs';
import {
  resolveDedupedRoots,
  resolveSourceRoot,
  resolveTestRoots,
  testRootOverride,
} from '../roots';
import {
  CLAUDE_CONFIG_DIR_ENV_VAR,
  HOUSEKEEPING_NAME_PARTS,
  LEVEL1_PART_BYTES,
  LEVEL1_WHOLE_FILE_BYTES,
  RECENT_WRITE_MS,
  REGISTRY_CACHE_MS,
} from './constants';
import { claudeKey, convertSession } from './convert';
import { CandidateKind } from './enums';
import { factsFromOutcome, factsFromSlices } from './facts';
import { LineParser, parseText } from './parse';
import { attemptRead, readDesktopManifests, readRegistry } from './side-files';

import type {
  Candidate,
  FactsReuse,
  ImporterHost,
  ListContext,
  ReadContext,
  ReadOutcome,
  SessionFacts,
  SourceAdapter,
  SourceEntryStat,
  SourceRoot,
} from '../../types';
import type { SourceReadRefusalReason } from '../types';
import type {
  DesktopManifest,
  ParsedFile,
  PlacedPath,
  SessionContext,
  SourceRow,
} from './types';

const SOURCE = ExternalImportSource.ClaudeCode;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OLD_SUBAGENT = /^agent-[0-9a-f]+$/i;
const TOUCH_EVERY_LINES = 2_000;

/** Classification steps 1 to 4: what a file is, from its place below the root. */
export function placePath(
  root: SourceRoot,
  path: string
): PlacedPath | undefined {
  const rel = relative(root.path, path).split(sep);
  if (rel[0] !== 'projects' || rel.length < 3) return undefined;
  const projectFolder = rel[1]!;
  const name = rel.at(-1)!;
  if (!name.endsWith('.jsonl')) return undefined;
  const stem = name.slice(0, -'.jsonl'.length);
  if (projectFolder.startsWith('ssh-')) {
    return { kind: CandidateKind.SshMirror, stem, projectFolder };
  }
  if (rel.length === 5 && rel[3] === 'subagents' && UUID.test(rel[2]!)) {
    return {
      kind: CandidateKind.Subagent,
      stem,
      projectFolder,
      parentSessionId: rel[2]!,
    };
  }
  if (rel.length !== 3) return undefined;
  if (OLD_SUBAGENT.test(stem)) {
    return { kind: CandidateKind.Subagent, stem, projectFolder };
  }
  return {
    kind: UUID.test(stem) ? CandidateKind.Session : CandidateKind.NotASession,
    stem,
    projectFolder,
  };
}

function isHousekeeping(name: string): boolean {
  return (
    name === 'resume-head.jsonl' ||
    name === 'journal.jsonl' ||
    HOUSEKEEPING_NAME_PARTS.some((part) => name.includes(part))
  );
}

function desktopDataFolder(host: ImporterHost): string {
  const home = host.homeDir();
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Claude');
  }
  if (process.platform === 'win32') {
    return join(
      host.env('APPDATA') ?? join(home, 'AppData', 'Roaming'),
      'Claude'
    );
  }
  return join(home, '.config', 'Claude');
}

/**
 * One file up to the size `stat` admitted against the session limit: rows a
 * running session appends while it is read are left for the next run.
 */
async function readWholeFile(
  host: ImporterHost,
  root: SourceRoot,
  path: string,
  stat: SourceEntryStat,
  ctx: ListContext
): Promise<{
  parsed: ParsedFile;
  endsWithLineFeed: boolean;
  mtimeMs: number;
  sizeBytes: number;
}> {
  const parser = new LineParser();
  let count = 0;
  for await (const line of host.readSource.readLines(root, path, {
    maxLineBytes: ctx.limits.maxLineBytes,
    maxBytes: stat.sizeBytes,
    signal: ctx.signal,
  })) {
    parser.add(line);
    count++;
    if (count % TOUCH_EVERY_LINES === 0) {
      ctx.deadline.touch();
      throwIfCancelled(ctx.signal);
    }
  }
  const last =
    stat.sizeBytes === 0
      ? undefined
      : await host.readSource.readFile(root, path, {
          maxBytes: 1,
          offset: stat.sizeBytes - 1,
        });
  const endsWithLineFeed = last === undefined || last[0] === 0x0a;
  return {
    parsed: parser.finish(endsWithLineFeed),
    endsWithLineFeed,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.sizeBytes,
  };
}

/** The rows of one id's files in one root, merged by uuid (identity case a). */
function mergeFiles(files: { parsed: ParsedFile; mtimeMs: number }[]): {
  parsed: ParsedFile;
  idConflicts: number;
} {
  const [primary, ...others] = files;
  const uuids = new Set<string>();
  const addUuids = (file: { parsed: ParsedFile }): void => {
    for (const { data } of file.parsed.rows) {
      if (typeof data.uuid === 'string') uuids.add(data.uuid);
    }
  };
  addUuids(primary!);
  // A file joins when it shares a row with any file already joined, so a
  // fragment linked to the newest one only through another fragment stays.
  const merged = [primary!];
  let rest = others;
  let grew = true;
  while (grew) {
    grew = false;
    const left: typeof rest = [];
    for (const file of rest) {
      if (
        file.parsed.rows.some(
          ({ data }) => typeof data.uuid === 'string' && uuids.has(data.uuid)
        )
      ) {
        merged.push(file);
        addUuids(file);
        grew = true;
      } else {
        left.push(file);
      }
    }
    rest = left;
  }
  merged.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const rows: SourceRow[] = [];
  let offset = 0;
  for (const { parsed } of merged) {
    for (const row of parsed.rows)
      rows.push({ line: offset + row.line, data: row.data });
    offset += parsed.rows.reduce(
      (most, row) => Math.max(most, row.line + 1),
      0
    );
  }
  return {
    parsed: {
      rows,
      nonEmptyLines: merged.reduce(
        (sum, { parsed }) => sum + parsed.nonEmptyLines,
        0
      ),
      unparseable: merged.reduce(
        (sum, { parsed }) => sum + parsed.unparseable,
        0
      ),
      tooLarge: merged.reduce((sum, { parsed }) => sum + parsed.tooLarge, 0),
      lastLineIgnored: merged.some(({ parsed }) => parsed.lastLineIgnored),
    },
    idConflicts: rest.length,
  };
}

/** A Desktop manifest's folders as session facts record them, '' for none. */
function manifestFolderValues(manifest: DesktopManifest | undefined): string {
  const cwd = manifest?.cwd;
  const originCwd = manifest?.originCwd;
  return cwd === undefined && originCwd === undefined
    ? ''
    : JSON.stringify([cwd ?? null, originCwd ?? null]);
}

/** The Claude Code adapter (plan section 4.1). */
export function createClaudeCodeAdapter(): SourceAdapter {
  let knownRoots: SourceRoot[] | undefined;
  let manifests: Promise<Map<string, DesktopManifest>> | undefined;
  const registries = new Map<
    string,
    { atMs: number; live: Promise<Set<string>> }
  >();
  // Files the read layer refused to measure while listing, by path.
  const refusedAtList = new Map<string, SourceReadRefusalReason>();

  async function findRoots(
    host: ImporterHost,
    extraRoots: string[]
  ): Promise<SourceRoot[]> {
    const override = testRootOverride(host, SOURCE);
    if (override !== undefined) {
      knownRoots = await resolveTestRoots(SOURCE, override);
      return knownRoots;
    }
    const wanted: { path: string; kind: ExternalImportRootKind }[] = [];
    const configured = host.env(CLAUDE_CONFIG_DIR_ENV_VAR)?.trim();
    if (configured) {
      const whole = await resolveSourceRoot({
        source: SOURCE,
        path: configured,
        kind: ExternalImportRootKind.Env,
      });
      if (whole) {
        wanted.push({ path: configured, kind: ExternalImportRootKind.Env });
      } else {
        const separator = process.platform === 'win32' ? /,/ : /[,:]/;
        for (const part of configured.split(separator)) {
          if (part.trim() !== '') {
            wanted.push({
              path: part.trim(),
              kind: ExternalImportRootKind.Env,
            });
          }
        }
      }
    }
    wanted.push({
      path: join(host.homeDir(), '.claude'),
      kind: ExternalImportRootKind.Default,
    });
    wanted.push({
      path: desktopDataFolder(host),
      kind: ExternalImportRootKind.Default,
    });
    for (const path of extraRoots)
      wanted.push({ path, kind: ExternalImportRootKind.Extra });
    knownRoots = await resolveDedupedRoots(SOURCE, wanted);
    return knownRoots;
  }

  function manifestsFor(
    host: ImporterHost
  ): Promise<Map<string, DesktopManifest>> {
    manifests ??= (async () =>
      readDesktopManifests(host, knownRoots ?? (await findRoots(host, []))))();
    return manifests;
  }

  // The registry describes processes on this computer only, so a root the
  // user added (a copy, another user's home) is not checked against it.
  function liveSessions(
    host: ImporterHost,
    root: SourceRoot
  ): Promise<Set<string>> {
    if (root.kind === ExternalImportRootKind.Extra)
      return Promise.resolve(new Set());
    const cached = registries.get(root.realPath);
    if (cached && host.now() - cached.atMs < REGISTRY_CACHE_MS)
      return cached.live;
    const live = readRegistry(host, root).then(
      (entries) =>
        new Set(
          entries.filter((entry) => entry.alive).map((entry) => entry.sessionId)
        )
    );
    registries.set(root.realPath, { atMs: host.now(), live });
    return live;
  }

  async function sessionContext(
    host: ImporterHost,
    candidate: Candidate,
    sessionId: string,
    file: { endsWithLineFeed: boolean; mtimeMs: number }
  ): Promise<SessionContext> {
    const manifest = (await manifestsFor(host)).get(sessionId);
    return {
      sessionId,
      readPath: candidate.path,
      mtimeMs: file.mtimeMs,
      nowMs: host.now(),
      endsWithLineFeed: file.endsWithLineFeed,
      liveInRegistry: (await liveSessions(host, candidate.root)).has(sessionId),
      ...(manifest ? { manifest } : {}),
    };
  }

  async function* listCandidates(
    root: SourceRoot,
    ctx: ListContext
  ): AsyncIterable<Candidate> {
    const { host } = ctx;
    const projects = join(root.path, 'projects');
    const found: Candidate[] = [];
    const refuse = (path: string, reason: SourceReadRefusalReason): void => {
      refusedAtList.set(path, reason);
      found.push({ source: SOURCE, root, path, sizeBytes: 0, mtimeMs: 0 });
    };
    /** A refusal other than cancellation or absence, or rethrows. */
    const refusalOf = (error: unknown): SourceReadRefusalReason | undefined => {
      const reason =
        error instanceof SourceReadRefusal ? error.reason : undefined;
      if (reason === undefined || reason === ExternalImportReasonCode.Cancelled)
        throw error;
      return reason === ExternalImportReasonCode.NotFound ? undefined : reason;
    };
    const measure = async (path: string, remote: boolean): Promise<void> => {
      throwIfCancelled(ctx.signal);
      try {
        const stat = await host.readSource.stat(root, path);
        if (!stat.isFile) return;
        found.push({
          source: SOURCE,
          root,
          path,
          sizeBytes: stat.sizeBytes,
          mtimeMs: stat.mtimeMs,
          ...(remote ? { remote: true } : {}),
        });
      } catch (error) {
        const reason = refusalOf(error);
        if (reason === undefined) return;
        logWarn('[ExternalImport] Claude Code file not measured', { reason });
        refuse(path, reason);
      } finally {
        ctx.deadline.touch();
      }
    };
    /** A folder below the projects folder that cannot be listed shows as a refused file. */
    const namesIn = async (folder: string): Promise<string[]> => {
      throwIfCancelled(ctx.signal);
      try {
        return await host.readSource.readDir(root, folder);
      } catch (error) {
        const reason = refusalOf(error);
        if (reason !== undefined) {
          logWarn('[ExternalImport] Claude Code folder not listed', { reason });
          refuse(folder, reason);
        }
        return [];
      } finally {
        ctx.deadline.touch();
      }
    };
    let projectNames: string[];
    try {
      projectNames = await host.readSource.readDir(root, projects);
    } catch (error) {
      if (refusalOf(error) === undefined) return;
      // An unreadable projects folder is a refused store, not an empty one.
      throw error;
    }
    for (const project of projectNames) {
      const folder = join(projects, project);
      const remote = project.startsWith('ssh-');
      for (const name of await namesIn(folder)) {
        if (isHousekeeping(name)) continue;
        if (name.endsWith('.jsonl')) {
          await measure(join(folder, name), remote);
        } else if (!remote && UUID.test(name)) {
          const subagents = join(folder, name, 'subagents');
          for (const file of await namesIn(subagents)) {
            if (file.endsWith('.jsonl') && !isHousekeeping(file)) {
              await measure(join(subagents, file), false);
            }
          }
        }
      }
    }
    const byId = new Map<string, Candidate[]>();
    const out: Candidate[] = [];
    for (const candidate of found) {
      const placed = placePath(root, candidate.path);
      if (
        placed?.kind !== CandidateKind.Session ||
        refusedAtList.has(candidate.path)
      ) {
        out.push(candidate);
        continue;
      }
      const group = byId.get(placed.stem);
      if (group) group.push(candidate);
      else byId.set(placed.stem, [candidate]);
    }
    for (const group of byId.values()) {
      group.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const [primary, ...rest] = group;
      out.push(
        rest.length === 0
          ? primary!
          : {
              ...primary!,
              groupPaths: rest.map((candidate) => candidate.path),
              sizeBytes: group.reduce(
                (sum, candidate) => sum + candidate.sizeBytes,
                0
              ),
            }
      );
    }
    out.sort((a, b) => b.mtimeMs - a.mtimeMs);
    yield* out;
  }

  function notOpened(placed: PlacedPath): SessionFacts {
    const facts: SessionFacts = {
      sourceSessionId: placed.parentSessionId
        ? `${placed.parentSessionId}:${placed.stem}`
        : placed.stem,
      class: ExternalImportSessionClass.User,
      fidelity: ExternalImportFidelity.Full,
      flags: [],
    };
    switch (placed.kind) {
      case CandidateKind.SshMirror:
        return {
          ...facts,
          flags: [ExternalImportSessionFlag.Remote],
          skip: { reason: ExternalImportReasonCode.SshMirrorNotRead },
        };
      case CandidateKind.Subagent:
        return {
          ...facts,
          class: ExternalImportSessionClass.Subagent,
          ...(placed.parentSessionId
            ? {
                links: [
                  {
                    relation: SessionLinkRelation.SubagentOf,
                    key: claudeKey(placed.parentSessionId),
                  },
                ],
              }
            : {}),
          skip: { reason: ExternalImportReasonCode.Subagent },
        };
      default:
        return {
          ...facts,
          skip: { reason: ExternalImportReasonCode.NotASession },
        };
    }
  }

  /** The files of one id, admitted against the session limit and merged. */
  async function readGroup(
    host: ImporterHost,
    candidate: Candidate,
    sessionId: string,
    ctx: ListContext
  ): Promise<
    | { parsed: ParsedFile; context: SessionContext; idConflicts: number }
    | { failed: ReadOutcome }
  > {
    const paths = [candidate.path, ...(candidate.groupPaths ?? [])];
    const stats: SourceEntryStat[] = [];
    for (const path of paths)
      stats.push(await host.readSource.stat(candidate.root, path));
    const total = stats.reduce((sum, stat) => sum + stat.sizeBytes, 0);
    if (total > ctx.limits.maxSessionBytes) {
      return {
        failed: {
          kind: ReadOutcomeKind.Fail,
          reason: ExternalImportReasonCode.TooLarge,
          stage: ExternalImportItemStage.Reading,
          detail: { sizeBytes: total, limitBytes: ctx.limits.maxSessionBytes },
        },
      };
    }
    const files: Awaited<ReturnType<typeof readWholeFile>>[] = [];
    for (const [index, path] of paths.entries()) {
      throwIfCancelled(ctx.signal);
      ctx.deadline.touch();
      files.push(
        await readWholeFile(host, candidate.root, path, stats[index]!, ctx)
      );
    }
    const { parsed, idConflicts } = mergeFiles(files);
    const context = await sessionContext(host, candidate, sessionId, {
      endsWithLineFeed: files.every((file) => file.endsWithLineFeed),
      mtimeMs: files.reduce((most, file) => Math.max(most, file.mtimeMs), 0),
    });
    return { parsed, context, idConflicts };
  }

  async function describe(
    candidate: Candidate,
    ctx: ListContext
  ): Promise<SessionFacts> {
    const { host } = ctx;
    const placed = placePath(candidate.root, candidate.path);
    const refused = refusedAtList.get(candidate.path);
    const fallback: SessionFacts = {
      sourceSessionId: placed?.stem ?? candidate.path,
      class: ExternalImportSessionClass.User,
      fidelity: ExternalImportFidelity.Full,
      flags: [],
    };
    if (refused !== undefined)
      return { ...fallback, skip: { reason: refused } };
    if (!placed)
      return {
        ...fallback,
        skip: { reason: ExternalImportReasonCode.NotASession },
      };
    if (placed.kind !== CandidateKind.Session) return notOpened(placed);
    try {
      // The newest file of a group may hold only rows copied from an older
      // one, so a group is described from the same merge its read uses.
      if (candidate.groupPaths !== undefined) {
        const group = await readGroup(host, candidate, placed.stem, ctx);
        if ('failed' in group)
          return factsFromOutcome(group.failed, [], placed.stem);
        return factsFromOutcome(
          convertSession(group.parsed, group.context),
          group.parsed.rows,
          placed.stem
        );
      }
      const { root, path } = candidate;
      const stat = await host.readSource.stat(root, path);
      if (stat.sizeBytes <= LEVEL1_WHOLE_FILE_BYTES) {
        const bytes = await host.readSource.readFile(root, path, {
          maxBytes: LEVEL1_WHOLE_FILE_BYTES,
        });
        const text = bytes.toString('utf8');
        const parsed = parseText(text);
        const endsWithLineFeed = bytes.length === 0 || text.endsWith('\n');
        const context = await sessionContext(host, candidate, placed.stem, {
          endsWithLineFeed,
          mtimeMs: stat.mtimeMs,
        });
        return factsFromOutcome(
          convertSession(parsed, context),
          parsed.rows,
          placed.stem
        );
      }
      const head = await host.readSource.readFile(root, path, {
        maxBytes: LEVEL1_PART_BYTES,
      });
      const tail = await host.readSource.readFile(root, path, {
        maxBytes: LEVEL1_PART_BYTES,
        offset: stat.sizeBytes - LEVEL1_PART_BYTES,
      });
      const tailText = tail.toString('utf8');
      const context = await sessionContext(host, candidate, placed.stem, {
        endsWithLineFeed: tailText.endsWith('\n'),
        mtimeMs: stat.mtimeMs,
      });
      return factsFromSlices({
        head: parseText(head.toString('utf8'), { dropLastLine: true }),
        tail: parseText(tailText, { dropFirstLine: true }),
        context,
      });
    } catch (error) {
      const reason =
        error instanceof SourceReadRefusal ? error.reason : undefined;
      if (reason === undefined || reason === ExternalImportReasonCode.Cancelled)
        throw error;
      logWarn('[ExternalImport] Claude Code file not described', { reason });
      return { ...fallback, skip: { reason } };
    }
  }

  /**
   * The facts of a session, with the Desktop manifest folders they were
   * made with, which `chooseFolder` takes the session's folder from.
   */
  async function describeWithSideFiles(
    candidate: Candidate,
    ctx: ListContext
  ): Promise<SessionFacts> {
    const facts = await describe(candidate, ctx);
    const placed = placePath(candidate.root, candidate.path);
    if (facts.skip || placed?.kind !== CandidateKind.Session) return facts;
    const manifest = (await manifestsFor(ctx.host)).get(placed.stem);
    return { ...facts, sideFileValues: manifestFolderValues(manifest) };
  }

  /**
   * Cached facts with the archived mark of the session's Desktop manifest
   * and the in-progress mark of the registry and the clock now. Described
   * again when the cached in-progress mark may have come from a write or a
   * registry entry since gone, or from a cut-off last line the cache does not
   * record, and when the manifest's folders are not the ones the facts were
   * made with.
   */
  async function prepareReuse(ctx: ListContext): Promise<FactsReuse> {
    const { host } = ctx;
    const manifestsNow = await manifestsFor(host);
    const liveByRoot = new Map<string, Set<string>>();
    for (const root of knownRoots ?? []) {
      throwIfCancelled(ctx.signal);
      liveByRoot.set(root.realPath, await liveSessions(host, root));
      ctx.deadline.touch();
    }
    return (candidate, cached) => {
      if (refusedAtList.has(candidate.path)) return undefined;
      // Only a session file is described without a skip, and its facts
      // carry its file name's id.
      if (cached.skip) return cached;
      const sessionId = cached.sourceSessionId;
      const liveNow = liveByRoot.get(candidate.root.realPath);
      if (!liveNow) return undefined;
      const live = liveNow.has(sessionId);
      const recent = host.now() - candidate.mtimeMs < RECENT_WRITE_MS;
      const wasInProgress = cached.flags.includes(
        ExternalImportSessionFlag.InProgressAtImport
      );
      if (wasInProgress && !live && !recent) return undefined;
      const manifest = manifestsNow.get(sessionId);
      if (cached.sideFileValues !== manifestFolderValues(manifest)) {
        return undefined;
      }
      const flags = cached.flags.filter(
        (flag): boolean =>
          flag !== ExternalImportSessionFlag.InProgressAtImport &&
          flag !== ExternalImportSessionFlag.Archived
      );
      if (manifest?.isArchived === true) {
        flags.unshift(ExternalImportSessionFlag.Archived);
      }
      if (wasInProgress || live || recent) {
        flags.unshift(ExternalImportSessionFlag.InProgressAtImport);
      }
      return { ...cached, flags };
    };
  }

  async function subagentsOf(
    host: ImporterHost,
    candidate: Candidate,
    sessionId: string
  ): Promise<{ path: string; agentId?: string }[]> {
    const out: { path: string; agentId?: string }[] = [];
    const paths = [candidate.path, ...(candidate.groupPaths ?? [])];
    for (const path of paths) {
      const folder = join(path, '..', sessionId, 'subagents');
      for (const name of (await attemptRead(
        host.readSource.readDir(candidate.root, folder)
      )) ?? []) {
        if (!name.endsWith('.jsonl') || isHousekeeping(name)) continue;
        const agentId = /^agent-(.+)\.jsonl$/.exec(name)?.[1];
        out.push({ path: join(folder, name), ...(agentId ? { agentId } : {}) });
      }
    }
    return out;
  }

  async function read(
    candidate: Candidate,
    ctx: ReadContext
  ): Promise<ReadOutcome> {
    const { host } = ctx;
    const placed = placePath(candidate.root, candidate.path);
    const refused = refusedAtList.get(candidate.path);
    if (refused !== undefined) {
      return {
        kind: ReadOutcomeKind.Fail,
        reason: refused,
        stage: ExternalImportItemStage.Reading,
      };
    }
    if (!placed || placed.kind !== CandidateKind.Session) {
      const facts = placed ? notOpened(placed) : undefined;
      return {
        kind: ReadOutcomeKind.Skip,
        reason: facts?.skip?.reason ?? ExternalImportReasonCode.NotASession,
        ...(facts ? { facts: { class: facts.class, flags: facts.flags } } : {}),
      };
    }
    try {
      const group = await readGroup(host, candidate, placed.stem, ctx);
      if ('failed' in group) return group.failed;
      const { parsed, context, idConflicts } = group;
      return convertSession(parsed, {
        ...context,
        subagents: await subagentsOf(host, candidate, placed.stem),
        ...(idConflicts > 0 ? { idConflicts } : {}),
      });
    } catch (error) {
      const reason =
        error instanceof SourceReadRefusal ? error.reason : undefined;
      if (reason === undefined || isCancellation(error, ctx.signal)) {
        throw error;
      }
      logWarn('[ExternalImport] Claude Code file not read', { reason });
      return {
        kind: ReadOutcomeKind.Fail,
        reason,
        stage: ExternalImportItemStage.Reading,
      };
    }
  }

  return {
    source: SOURCE,
    findRoots,
    listCandidates,
    describe: describeWithSideFiles,
    prepareReuse,
    read,
  };
}
