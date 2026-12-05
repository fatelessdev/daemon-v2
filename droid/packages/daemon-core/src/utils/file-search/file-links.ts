import * as fs from 'fs';
import * as path from 'path';

import { DaemonFileLinkKind } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { getErrorKind } from '@factory/utils/errors';
import {
  buildPathEndingIndex,
  findPathEndingMatches,
  isUnlinkablePath,
} from '@factory/utils/file-suggestions';

import {
  isPathOutsideCwd,
  realpathThroughAncestors,
} from '../../server/handlers/canonical-path-safety';
import { toPosixPath } from '../file-listing-utils';
import { loadRipgrepListing } from './ripgrep-listing';
import { readSessionFileTouches } from './session-file-touches';

import type { RipgrepListingLoad, SessionFileTouches } from './types';
import type {
  DaemonFileLink,
  DaemonResolveFileLinksResult,
} from '@factory/droid-sdk-core/protocol/daemon';

interface ResolveSessionFileLinksParams {
  sessionId: string;
  /** Absent until the transcript exists; a session without one has made no tool calls. */
  sessionPath: string | undefined;
  cwd: string;
  messageId: string;
  tokens: readonly string[];
  homedir: string;
  /** Answer only with entries whose real path stays inside `cwd`. */
  confineToCwd: boolean;
  resolveRipgrepPath: () => Promise<string>;
}

/** Shared by every token of one request; each source is loaded at most once. */
interface LinkContext {
  cwd: string;
  confineToCwd: boolean;
  getCanonicalCwd: () => Promise<string>;
  getTouches: () => Promise<SessionFileTouches>;
  getListing: () => Promise<RipgrepListingLoad>;
}

/** An entry on disk: the path that reached it and the real path it has. */
interface Entry {
  kind: DaemonFileLinkKind.File | DaemonFileLinkKind.Folder;
  target: string;
  realTarget: string;
}

type Hit = Entry | 'missing' | 'unknown';

const UNKNOWN: DaemonFileLink = { kind: DaemonFileLinkKind.Unknown };
const MISSING: DaemonFileLink = { kind: DaemonFileLinkKind.Missing };
const ambiguous = (count: number): DaemonFileLink => ({
  kind: DaemonFileLinkKind.Ambiguous,
  count,
});

/** A flag, `--`, or a lowercase subcommand: anything but a path. */
const COMMAND_WORD = /^(?:-{1,2}[A-Za-z0-9][\w-]*|--|[a-z0-9][a-z0-9_+-]*)$/;
const FILE_EXTENSION = /\.[A-Za-z][A-Za-z0-9]{0,15}$/;
const PATH_TAKING_COMMANDS = new Set([
  'bash',
  'bun',
  'bunx',
  'cargo',
  'cat',
  'code',
  'deno',
  'eslint',
  'git',
  'go',
  'head',
  'jest',
  'less',
  'node',
  'npm',
  'npx',
  'nvim',
  'oxlint',
  'pnpm',
  'prettier',
  'pytest',
  'python',
  'python3',
  'ruby',
  'sh',
  'tail',
  'ts-node',
  'tsc',
  'tsx',
  'uv',
  'vim',
  'vitest',
  'yarn',
  'zsh',
]);

function stripDotSlash(token: string): string {
  return token.replace(/^(?:\.\/)+/, '');
}

/**
 * The path a command line such as `node src/index.js` names: a known
 * path-taking command, flags or subcommands between, and a relative last
 * word that has a separator or an extension.
 */
function getCommandPathArgument(token: string): string | undefined {
  const [command = '', ...rest] = token.split(' ');
  const last = rest.at(-1);
  if (
    last === undefined ||
    !PATH_TAKING_COMMANDS.has(command) ||
    !rest.slice(0, -1).every((word) => COMMAND_WORD.test(word))
  ) {
    return undefined;
  }
  const argument = stripDotSlash(last);
  if (
    path.isAbsolute(argument) ||
    argument.startsWith('~') ||
    isUnlinkablePath(argument) ||
    !(argument.includes('/') || FILE_EXTENSION.test(argument))
  ) {
    return undefined;
  }
  return argument;
}

/**
 * The ways a token may spell a path: as written, without a leading copy of
 * the cwd folder name, with `~` expanded, and the path argument of a command
 * line.
 */
function getSpellings(token: string, cwd: string, homedir: string): string[] {
  const written = stripDotSlash(token);
  const spellings: string[] = [];
  if (written === '~' || written.startsWith('~/')) {
    spellings.push(homedir + written.slice(1));
  } else {
    spellings.push(written);
    const [first, ...rest] = written.split('/');
    if (!path.isAbsolute(written) && first === path.basename(cwd)) {
      // A bare cwd folder name spells the cwd; it stays in the list so
      // `resolveLiteral` answers missing instead of letting a looser source
      // answer.
      spellings.push(rest.join('/') || '.');
    }
  }
  const argument = getCommandPathArgument(token);
  if (argument !== undefined) spellings.push(argument);
  return [...new Set(spellings)];
}

/**
 * What `target` is on disk, following symlinks as the workspace file reader
 * does, and where. A path that could not be checked, or whose real path
 * cannot be read, is unknown, not missing, since it may still name the
 * entry. The failure is logged by kind only, since its message carries the
 * path.
 */
async function statTarget(target: string, wantsFolder: boolean): Promise<Hit> {
  try {
    const stats = await fs.promises.stat(target);
    let kind: Entry['kind'];
    if (stats.isDirectory()) kind = DaemonFileLinkKind.Folder;
    else if (stats.isFile() && !wantsFolder) kind = DaemonFileLinkKind.File;
    else return 'missing';
    return { kind, target, realTarget: await fs.promises.realpath(target) };
  } catch (error) {
    const reason = getErrorKind(error);
    if (reason === 'ENOENT' || reason === 'ENOTDIR') return 'missing';
    if (reason !== 'EACCES' && reason !== 'EPERM') {
      logWarn('[Daemon] File link check failed', { reason });
    }
    return 'unknown';
  }
}

/**
 * Whether a confined caller's target lies outside the cwd. It is answered
 * from where the target would be, the same whether or not it exists, so a
 * shared-session member learns nothing about what exists outside the cwd.
 * A target the walk cannot place, such as one under a dangling symlink,
 * counts as outside.
 */
async function isConfinedOutside(
  target: string,
  context: LinkContext
): Promise<boolean> {
  if (!context.confineToCwd) return false;
  const location = await realpathThroughAncestors(target);
  return (
    location === undefined ||
    isPathOutsideCwd(await context.getCanonicalCwd(), location)
  );
}

/**
 * The link for an entry that exists. An entry outside the cwd (a directory
 * symlink leaving it included) is absolute for the owner and unknown under
 * confinement: the token names it, so no other match may stand in for it. A
 * folder inside links by its real path relative to the real cwd; the cwd
 * itself is the workspace, not a link in it. `resolveLiteral` filters the
 * cwd out before it gets here, but a touched `Read .` reaches the cwd and
 * `resolveTouched` hands it over, so the check here stays.
 *
 * A file keeps the path as written: the workspace file reader opens it
 * through any symlink, and that is the path the message shows. A folder is
 * revealed in a file manager, which shows the real directory, so it links by
 * its real path.
 */
async function toLink(
  entry: Entry,
  context: LinkContext
): Promise<DaemonFileLink> {
  const { cwd, confineToCwd } = context;
  const { kind, target, realTarget } = entry;
  const canonicalCwd = await context.getCanonicalCwd();
  const outside = isPathOutsideCwd(canonicalCwd, realTarget);
  if (outside && confineToCwd) return UNKNOWN;
  if (kind === DaemonFileLinkKind.Folder) {
    if (realTarget === canonicalCwd) return MISSING;
    const folderPath = outside
      ? realTarget
      : toPosixPath(path.relative(canonicalCwd, realTarget));
    // Only a filesystem root already ends with a separator; the relative
    // path keeps POSIX separators, the absolute one the daemon's own.
    return {
      kind,
      path: folderPath.endsWith(path.sep) ? folderPath : `${folderPath}/`,
    };
  }
  return {
    kind,
    // Lexical, not real, so a symlinked file under the cwd stays relative.
    path: isPathOutsideCwd(cwd, target)
      ? target
      : toPosixPath(path.relative(cwd, target)),
  };
}

/**
 * The spellings that name an entry on disk. Several spellings naming one
 * real entry are that entry; several entries are ambiguous. The cwd is never
 * a link, so a spelling that names it neither competes with a child of the
 * same name nor lets a looser source answer instead.
 */
async function resolveLiteral(
  spellings: readonly string[],
  context: LinkContext
): Promise<DaemonFileLink | undefined> {
  const hits = await Promise.all(
    spellings.map((spelling) =>
      statTarget(path.resolve(context.cwd, spelling), spelling.endsWith('/'))
    )
  );
  if (hits.includes('unknown')) return UNKNOWN;
  const entries = hits.filter((hit): hit is Entry => hit !== 'missing');
  if (entries.length === 0) return undefined;
  const canonicalCwd = await context.getCanonicalCwd();
  const children = entries.filter((entry) => entry.realTarget !== canonicalCwd);
  const [child] = children;
  if (child === undefined) return MISSING;
  const count = new Set(children.map((entry) => entry.realTarget)).size;
  return count > 1 ? ambiguous(count) : await toLink(child, context);
}

/**
 * Touched paths equal to a spelling or ending with `/` + spelling. A spelling
 * ending in `/` names the same path as one without it; what that path is on
 * disk is weighed where the match is used.
 */
function matchTouched(
  touched: Iterable<string>,
  spellings: readonly string[],
  cwd: string
): Set<string> {
  const matches = new Set<string>();
  for (const written of spellings) {
    const spelling = written.replace(/\/+$/, '');
    const exact = path.resolve(cwd, spelling);
    // Touched paths use the daemon's separator; the spelling is POSIX.
    const ending = path.isAbsolute(spelling) ? undefined : `/${spelling}`;
    for (const filePath of touched) {
      if (
        filePath === exact ||
        (ending !== undefined && toPosixPath(filePath).endsWith(ending))
      ) {
        matches.add(filePath);
      }
    }
  }
  return matches;
}

/** The side of the cwd one pass over the touched files weighs. */
type TouchScope = 'insideCwd' | 'outsideCwd';

/**
 * The touched paths the spellings name on one side of the cwd, where a path
 * under the cwd or under its real path is inside. An unsettled match there
 * may be about to become the entry, or may be one that cannot be told apart
 * from it, so no other answer is safe. The candidates are the paths a call
 * reached or removed, whether or not they exist: a removed path is still the
 * one the message names. A removed source whose destination is itself among
 * the reached or removed matches is that destination: the move carried one
 * file from one spelling to the other, and on through each later move whose
 * destination the spellings also name, so the answer is always a path the
 * message spells, on the side where it ends up. Only when no call reached or
 * removed a match are the paths a call failed on the candidates: a denied
 * read still names its file, but a slip the agent corrected with a read that
 * worked does not outweigh that read. The message named one of the
 * candidates, so a single one is the answer and several are ambiguous. A
 * single one that is gone was there if a call reached or removed it; one
 * only failed calls named may never have existed, so it is unknown. Any
 * match keeps every later source from answering.
 */
async function resolveTouched(
  spellings: readonly string[],
  context: LinkContext,
  scope: TouchScope
): Promise<DaemonFileLink | undefined> {
  const { cwd } = context;
  const [touches, canonicalCwd] = await Promise.all([
    context.getTouches(),
    context.getCanonicalCwd(),
  ]);
  const inScope = (filePath: string): boolean =>
    (isPathOutsideCwd(cwd, filePath) &&
      isPathOutsideCwd(canonicalCwd, filePath)) ===
    (scope === 'outsideCwd');
  if ([...matchTouched(touches.unsettled, spellings, cwd)].some(inScope)) {
    return UNKNOWN;
  }
  const reached = matchTouched(touches.reached, spellings, cwd);
  const removed = matchTouched(touches.removed.keys(), spellings, cwd);
  const carriedTo = (filePath: string): string => {
    const visited = new Set<string>();
    let current = filePath;
    while (!visited.has(current)) {
      visited.add(current);
      const destination = touches.removed.get(current);
      if (
        destination === undefined ||
        !(reached.has(destination) || removed.has(destination))
      ) {
        break;
      }
      current = destination;
    }
    return current;
  };
  const candidatesAmong = (paths: Iterable<string>): Set<string> =>
    new Set([...paths].map(carriedTo).filter(inScope));
  const settled = candidatesAmong([...reached, ...removed]);
  const candidates =
    settled.size > 0
      ? settled
      : candidatesAmong(matchTouched(touches.failed, spellings, cwd));
  if (candidates.size > 1) return ambiguous(candidates.size);
  const [only] = candidates;
  if (only === undefined) return undefined;
  if (await isConfinedOutside(only, context)) return UNKNOWN;
  const wantsFolder = spellings.some((spelling) => spelling.endsWith('/'));
  const hit = await statTarget(only, wantsFolder);
  if (hit === 'unknown') return UNKNOWN;
  if (hit === 'missing') {
    return reached.has(only) || removed.has(only) ? MISSING : UNKNOWN;
  }
  return await toLink(hit, context);
}

/**
 * Listed files and folders whose cwd-relative path ends with a relative
 * spelling; a spelling ending in `/` names folders only. The listing is a
 * snapshot, so a single match is confirmed on disk before it links; one that
 * fails the check raced a change, and is unknown rather than missing because
 * the workspace at the time of the click is not the one that was listed. An
 * absolute spelling that is missing names nothing else.
 */
async function resolveListed(
  spellings: readonly string[],
  context: LinkContext
): Promise<DaemonFileLink | undefined> {
  const relative = spellings.filter((spelling) => !path.isAbsolute(spelling));
  if (relative.length === 0) return undefined;
  const load = await context.getListing();
  if (!load.ok || load.listing.truncated) return UNKNOWN;
  const { listing } = load;
  listing.pathEndingIndex ??= buildPathEndingIndex(listing.files);
  const index = listing.pathEndingIndex;
  const matches = new Set(
    relative.flatMap((spelling) => findPathEndingMatches(spelling, index))
  );
  const [match] = matches;
  if (match === undefined) return undefined;
  if (matches.size > 1) return ambiguous(matches.size);
  const kind = match.endsWith('/')
    ? DaemonFileLinkKind.Folder
    : DaemonFileLinkKind.File;
  const hit = await statTarget(
    path.resolve(context.cwd, match),
    kind === DaemonFileLinkKind.Folder
  );
  if (hit === 'missing' || hit === 'unknown' || hit.kind !== kind) {
    return UNKNOWN;
  }
  return await toLink(hit, context);
}

/**
 * One token, most certain source first: the entries on disk, the files the
 * session touched inside the cwd, the complete listing, then the files it
 * touched outside the cwd. A session that also touched copies of the cwd's
 * files in other checkouts or scratch folders still opens its own. A listing
 * that cannot answer, such as an incomplete one, says nothing about the
 * outside files, so they still answer before it is unknown. Each source
 * weighs every spelling of the token at once, so a spelling that exists is
 * never outranked by a looser match of another spelling.
 */
async function resolveToken(
  token: string,
  homedir: string,
  context: LinkContext
): Promise<DaemonFileLink> {
  // Only the daemon's own separator is rewritten: on POSIX a backslash is a
  // file-name byte, and rewriting it could open a different file.
  const posixToken = toPosixPath(token);
  if (isUnlinkablePath(posixToken)) return UNKNOWN;
  const spellings = getSpellings(posixToken, context.cwd, homedir);
  const outside = await Promise.all(
    spellings.map((spelling) =>
      isConfinedOutside(path.resolve(context.cwd, spelling), context)
    )
  );
  if (outside.includes(true)) return UNKNOWN;
  const fromCwd =
    (await resolveLiteral(spellings, context)) ??
    (await resolveTouched(spellings, context, 'insideCwd'));
  if (fromCwd !== undefined) return fromCwd;
  const listed = await resolveListed(spellings, context);
  if (listed !== undefined && listed.kind !== DaemonFileLinkKind.Unknown) {
    return listed;
  }
  return (
    (await resolveTouched(spellings, context, 'outsideCwd')) ??
    listed ??
    MISSING
  );
}

/**
 * Decide which entry each file link in a chat message opens. Every token
 * gets one decision in request order; a decision is a file or folder, an
 * ambiguity count, missing, or unknown when the answer cannot be trusted.
 * A decision rests only on a listing current as of the message's write
 * time (the bound `listFilesWithChangeTracking` defines): an earlier one
 * could miss an entry the message meant. A message the transcript does not
 * hold yet may have been written moments ago, so it takes the request time
 * instead.
 */
export async function resolveSessionFileLinks(
  params: ResolveSessionFileLinksParams
): Promise<DaemonResolveFileLinksResult> {
  const { sessionId, sessionPath, messageId, homedir, resolveRipgrepPath } =
    params;
  const requestedAt = Date.now();
  const cwd = path.resolve(params.cwd);
  let canonicalCwd: Promise<string> | undefined;
  let touches: Promise<SessionFileTouches> | undefined;
  let listing: Promise<RipgrepListingLoad> | undefined;
  const context: LinkContext = {
    cwd,
    confineToCwd: params.confineToCwd,
    getCanonicalCwd: () => {
      canonicalCwd ??= fs.promises.realpath(cwd);
      return canonicalCwd;
    },
    getTouches: () => {
      touches ??= readSessionFileTouches({
        sessionId,
        sessionPath,
        messageId,
        cwd,
      });
      return touches;
    },
    getListing: () => {
      listing ??= context.getTouches().then(({ messageWrittenAt }) =>
        loadRipgrepListing({
          cwd,
          showHidden: true,
          resolveRipgrepPath,
          scannedSince: messageWrittenAt ?? requestedAt,
        })
      );
      return listing;
    },
  };
  const links = await Promise.all(
    params.tokens.map((token) => resolveToken(token, homedir, context))
  );
  return { links };
}
