/**
 * Read-only checks of the Factory home folder. Nothing here writes, changes
 * a mode, or follows a symlink.
 */
import path from 'path';

import * as Effect from 'effect/Effect';

import {
  DiagnosticStatus,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';

import { commandFailureReason } from '@/entrypoints/doctor/checks/installation';
import { DoctorCategory } from '@/entrypoints/doctor/enums';
import type { FileReadError } from '@/entrypoints/doctor/errors';
import { failAfter, withDuration } from '@/entrypoints/doctor/probe';
import { DoctorHost } from '@/entrypoints/doctor/services';

const OWNERSHIP_ID = 'filesystem.ownership';
const OWNERSHIP_LABEL = 'File ownership';
/** How many entry names the row lists before `…`. */
const LISTED_ENTRY_NAMES = 3;
const PASSWD_PATH = '/etc/passwd';

/**
 * One file system read. A successful read returns an owner uid (`lstat`) or
 * the names in a directory (`readdir`). A path that is gone (ENOENT) is not a
 * finding. `reason` is the error code, or `broken link`.
 */
type PathRead<TUidOrNames extends number | readonly string[]> =
  | {
      readonly kind: 'read';
      readonly path: string;
      readonly value: TUidOrNames;
    }
  | { readonly kind: 'missing'; readonly path: string }
  | {
      readonly kind: 'unreadable';
      readonly path: string;
      readonly reason: string;
    };

type Unreadable = Extract<
  PathRead<number | readonly string[]>,
  { kind: 'unreadable' }
>;

interface OtherOwner {
  readonly path: string;
  readonly uid: number;
}

function classifyRead<TUidOrNames extends number | readonly string[]>(
  filePath: string,
  read: Effect.Effect<TUidOrNames, FileReadError>
): Effect.Effect<PathRead<TUidOrNames>> {
  return read.pipe(
    Effect.map((value): PathRead<TUidOrNames> => ({
      kind: 'read',
      path: filePath,
      value,
    })),
    Effect.catchTag('FileReadError', (error) =>
      Effect.succeed<PathRead<TUidOrNames>>(
        error.code === 'ENOENT'
          ? { kind: 'missing', path: filePath }
          : {
              kind: 'unreadable',
              path: filePath,
              reason: error.code ?? 'unknown',
            }
      )
    )
  );
}

function ownershipRow(
  status: DiagnosticStatus,
  detail: string,
  data?: DiagnosticResult['data']
): DiagnosticResult {
  return {
    category: DoctorCategory.Filesystem,
    id: OWNERSHIP_ID,
    label: OWNERSHIP_LABEL,
    status,
    detail,
    data,
  };
}

/** User names by uid from passwd lines; comments and malformed lines are skipped. */
export function parseUserNames(passwd: string): ReadonlyMap<number, string> {
  const names = new Map<number, string>();
  for (const line of passwd.split(/\r?\n/)) {
    const [name, , uid] = line.split(':');
    if (
      !name ||
      name.startsWith('#') ||
      uid === undefined ||
      !/^\d+$/.test(uid)
    )
      continue;

    if (!names.has(Number(uid))) names.set(Number(uid), name);
  }
  return names;
}

function entryCount(count: number): string {
  return `${count} ${count === 1 ? 'entry' : 'entries'}`;
}

function listNames(paths: readonly string[]): string {
  const names = paths
    .slice(0, LISTED_ENTRY_NAMES)
    .map((entry) => path.basename(entry));
  return paths.length > LISTED_ENTRY_NAMES
    ? `${names.join(', ')}, …`
    : names.join(', ');
}

/** `~/.factory owned by root`, `3 entries in ~/.factory owned by root (a, b, c)`. */
function describeOtherOwners(
  home: string,
  others: readonly OtherOwner[],
  ownerName: (uid: number) => string
): string {
  const owners = [...new Set(others.map(({ uid }) => ownerName(uid)))].join(
    ', '
  );
  const entries = others.flatMap((other) =>
    other.path === home ? [] : [other.path]
  );
  const names = entries.length > 0 ? ` (${listNames(entries)})` : '';

  if (entries.length === others.length) {
    return `${entryCount(entries.length)} in ${home} owned by ${owners}${names}`;
  }

  if (entries.length === 0) return `${home} owned by ${owners}`;

  return `${home} and ${entryCount(entries.length)} owned by ${owners}${names}`;
}

/** `can't read ~/.factory/logs (EACCES)`, `can't read 2 entries in ~/.factory (EACCES)`. */
function describeUnreadable(
  home: string,
  unreadable: readonly Unreadable[]
): string {
  const reasons = [...new Set(unreadable.map(({ reason }) => reason))].join(
    ', '
  );
  const [only] = unreadable;

  return unreadable.length === 1 && only
    ? `can't read ${only.path} (${reasons})`
    : `can't read ${entryCount(unreadable.length)} in ${home} (${reasons})`;
}

/**
 * Compares the owner of the Factory home folder, and of each entry directly
 * inside it, with the user doctor runs as, and checks that the user can read
 * the entries it owns.
 */
const checkFileOwnership = Effect.fn('checkFileOwnership')(function* () {
  const host = yield* DoctorHost;
  const info = yield* host.info;
  const { uid } = info;

  // Node has no uid on Windows, and Windows file owners are not uids.
  if (uid === undefined) {
    return ownershipRow(DiagnosticStatus.Skip, 'not checked on Windows');
  }

  const home = info.factoryDir;
  const homeOwner = yield* classifyRead(home, host.ownerUid(home));

  if (homeOwner.kind === 'missing') {
    return ownershipRow(DiagnosticStatus.Skip, `${home} does not exist`);
  }

  if (homeOwner.kind === 'unreadable') {
    return ownershipRow(
      DiagnosticStatus.Warn,
      describeUnreadable(home, [homeOwner]),
      { path: home, uid }
    );
  }

  const listing = yield* classifyRead(home, host.listDirectory(home));
  const entryOwners = yield* Effect.forEach(
    listing.kind === 'read' ? listing.value.toSorted() : [],
    (name) => {
      const entry = path.join(home, name);

      // Another user's entry is already a finding; only the user's own
      // entries also need to be readable.
      return classifyRead(entry, host.ownerUid(entry)).pipe(
        Effect.flatMap((owner) =>
          owner.kind === 'read' && owner.value === uid
            ? host.readable(entry).pipe(
                Effect.as(owner),
                Effect.catchTag('FileReadError', (error) =>
                  Effect.succeed<PathRead<number>>({
                    kind: 'unreadable',
                    path: entry,
                    // lstat just found the entry, so a missing file here is
                    // the target of a symlink.
                    reason:
                      error.code === 'ENOENT'
                        ? 'broken link'
                        : (error.code ?? 'unknown'),
                  })
                )
              )
            : Effect.succeed(owner)
        )
      );
    }
  );
  const others = [homeOwner, ...entryOwners].flatMap((read) =>
    read.kind === 'read' && read.value !== uid
      ? [{ path: read.path, uid: read.value }]
      : []
  );
  const unreadable = [listing, ...entryOwners].filter(
    (read): read is Unreadable => read.kind === 'unreadable'
  );
  const entries = entryOwners.filter((read) => read.kind !== 'missing').length;

  if (others.length === 0 && unreadable.length === 0) {
    return ownershipRow(
      DiagnosticStatus.Pass,
      entries === 0
        ? `${home} owned by you`
        : `${home} and ${entryCount(entries)} owned by you`,
      { path: home, uid, entries }
    );
  }

  // A name is only a label; without the account list the row shows the uid.
  const userNames =
    others.length === 0
      ? new Map<number, string>()
      : yield* host.readTextFile(PASSWD_PATH).pipe(
          Effect.map(parseUserNames),
          Effect.catchTag('FileReadError', () =>
            Effect.succeed(new Map<number, string>())
          )
        );
  const ownerName = (owner: number) => userNames.get(owner) ?? `uid ${owner}`;
  const ownerLabel = (owner: number) =>
    userNames.has(owner)
      ? `${ownerName(owner)} (uid ${owner})`
      : `uid ${owner}`;

  const findings: string[] = [];

  if (others.length > 0)
    findings.push(describeOtherOwners(home, others, ownerName));

  if (unreadable.length > 0)
    findings.push(describeUnreadable(home, unreadable));

  return ownershipRow(DiagnosticStatus.Warn, findings.join('; '), {
    path: home,
    uid,
    entries,
    ...Object.fromEntries(
      [
        ...others.map((other) => `${other.path}: ${ownerLabel(other.uid)}`),
        ...unreadable.map(
          (read) => `${read.path}: can't read (${read.reason})`
        ),
      ].map((finding, index) => [`entry ${index + 1}`, finding])
    ),
  });
});

export const runFilesystemChecks = Effect.fn('runFilesystemChecks')(function* (
  ctx: DiagnosticContext
) {
  const ownership = yield* checkFileOwnership().pipe(
    failAfter(ctx.timeoutMs, OWNERSHIP_LABEL),
    Effect.catchTag('ProbeTimeout', (timeout) =>
      Effect.succeed(
        ownershipRow(
          DiagnosticStatus.Warn,
          commandFailureReason(timeout, ctx.timeoutMs)
        )
      )
    ),
    withDuration
  );
  return [ownership];
});
