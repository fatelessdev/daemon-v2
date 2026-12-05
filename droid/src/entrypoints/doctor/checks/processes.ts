import path from 'path';

import * as Effect from 'effect/Effect';

import {
  DiagnosticStatus,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import {
  CGROUP_MEMBERSHIP_LINE,
  CgroupVersion,
  MOUNTINFO_LINE,
  cgroupLevels,
  controllerCgroup,
  isControllerMount,
  reachableMounts,
  type Mount,
} from '@factory/runtime/shell';

import {
  PROCESS_HEADROOM_FAIL,
  PROCESS_HEADROOM_WARN,
  PROCESS_LIMIT_ID,
  PROCESS_LIMIT_LABEL,
  PROCESS_ZOMBIES_WARN,
} from '@/entrypoints/doctor/constants';
import { DoctorCategory } from '@/entrypoints/doctor/enums';
import { FileReadError } from '@/entrypoints/doctor/errors';
import { DoctorHost } from '@/entrypoints/doctor/services';

const CAP_SYS_PTRACE = 19;
const CAP_SYS_ADMIN = 21;
const CAP_SYS_RESOURCE = 24;

/**
 * Each namespace type doctor tells apart: the link the kernel gives its
 * initial namespace (PROC_*_INIT_INO in include/linux/proc_ns.h), and an
 * entry the same build option (CONFIG_USER_NS, CONFIG_PID_NS, CONFIG_CGROUPS)
 * adds beside the link (fs/proc/base.c and fs/proc/namespaces.c), whose
 * absence shows the type is compiled out. pid_for_children pairs with the pid
 * link only from Linux 4.12, which added it.
 */
const NAMESPACE = {
  user: { init: 'user:[4026531837]', sibling: '/proc/self/uid_map' },
  pid: { init: 'pid:[4026531836]', sibling: '/proc/self/ns/pid_for_children' },
  cgroup: { init: 'cgroup:[4026531835]', sibling: '/proc/self/cgroup' },
} as const;

/** A cap on processes and threads, and how much of it is in use. */
interface ProcessLimit {
  readonly kind: 'cgroup pids.max' | 'ulimit -u';
  /** The cgroup file, or the user, the limit applies to. */
  readonly scope: string;
  /** Threads the kernel surely charges against the limit. */
  readonly used: number;
  /** Threads it may charge too, which doctor cannot attribute. */
  readonly possible: number;
  readonly max: number;
  /** Doctor cannot see every thread the limit counts, so use can be higher. */
  readonly lowerBound: boolean;
}

/** One fact the row reports, with the advice that answers it. */
interface Finding {
  readonly status: DiagnosticStatus;
  readonly detail: string;
  readonly remediation?: string;
}

/**
 * A missing file reads as `undefined` only when `absent` shows, from the
 * kernel's own entries, that the feature behind it is not there.
 */
const readIfFeature = <A, R, RA>(
  read: Effect.Effect<A, FileReadError, R>,
  absent: Effect.Effect<boolean, FileReadError, RA>
) =>
  read.pipe(
    Effect.catchIf(
      (error) => error.code === 'ENOENT',
      (error) =>
        Effect.flatMap(absent, (gone) =>
          gone ? Effect.succeed(undefined) : Effect.fail(error)
        )
    )
  );

// lstat, through ownerUid, sees the entry itself: a link such as
// pid_for_children can be present while its target is not.
const missing = (file: string) =>
  Effect.flatMap(DoctorHost, (host) => host.ownerUid(file)).pipe(
    Effect.as(false),
    Effect.catchIf(
      (error) => error.code === 'ENOENT',
      () => Effect.succeed(true)
    )
  );

/** Doctor's namespace link, or `undefined` where the type is compiled out. */
const namespaceLink = (kind: keyof typeof NAMESPACE) =>
  Effect.flatMap(DoctorHost, (host) =>
    readIfFeature(
      host.readLink(`/proc/self/ns/${kind}`),
      missing(NAMESPACE[kind].sibling)
    )
  );

/** Without the namespace type, every process shares the initial one. */
const initialNamespace = (kind: keyof typeof NAMESPACE, link?: string) =>
  link === undefined || link === NAMESPACE[kind].init;

// Kernel text in any shape but the one written there fails the check like
// an unreadable file, so it never becomes a count, a limit, or an absence.
const invalid = (file: string) =>
  Effect.fail(new FileReadError({ path: file, code: 'EINVAL', cause: null }));

const read = (file: string) =>
  Effect.flatMap(DoctorHost, (host) => host.readTextFile(file));

const decode = (file: string, text: string, shape: RegExp) => {
  const match = shape.exec(text);
  return match === null ? invalid(file) : Effect.succeed(match);
};

const readAs = (file: string, shape: RegExp) =>
  Effect.flatMap(read(file), (text) => decode(file, text, shape));

// The kernel writes no integer wider than u64's 20 digits; more are no count.
const count = (file: string, text: string) =>
  /^\d{1,20}\n?$/.test(text) ? Effect.succeed(Number(text)) : invalid(file);

const readCount = (file: string) =>
  Effect.flatMap(read(file), (text) => count(file, text));

/** LF-terminated records, each in `shape`; an empty file has none. */
const readLines = (file: string, shape: RegExp) =>
  Effect.flatMap(read(file), (text) => {
    const lines = text.split('\n');
    return lines.pop() === ''
      ? Effect.forEach(lines, (line) => decode(file, line, shape))
      : invalid(file);
  });

// The kernel delimits status values with LF; any other byte is data.
const STATUS =
  /^Name:\t([^\n]*)\n(?:[^\n]*\n)*?State:\t(\S)[^\n]*\n(?:[^\n]*\n)*?PPid:\t(\d+)\n(?:[^\n]*\n)*?Uid:\t(\d+)\t/;
const SELF_STATUS =
  /\nUid:\t(\d+)\t(\d+)\t(\d+)\t(\d+)\n(?:[^\n]*\n)*?CapEff:\t([0-9a-f]+)\n/;
const CONTROLLERS = /^(?:[a-z_]+(?: [a-z_]+)*)?\n?$/;
const LIMITS = '/proc/self/limits';
const RELEASE = '/proc/sys/kernel/osrelease';

/**
 * Whether `/proc` hides processes this user cannot ptrace, which includes
 * its own non-dumpable ones (`hidepid` in Documentation/filesystems/proc.rst).
 */
function procHidesProcesses(mounts: readonly Mount[]): boolean {
  const hidepid = mounts
    .find((mount) => mount.mountPoint === '/proc' && mount.fstype === 'proc')
    ?.superOptions.find((option) => option.startsWith('hidepid='))
    ?.slice('hidepid='.length);
  return hidepid !== undefined && hidepid !== '0' && hidepid !== 'off';
}

/**
 * The pids controller's directories for this process and its ancestors,
 * innermost first, and whether one reaches the hierarchy's root.
 */
function pidsCgroupHierarchy(
  lines: readonly RegExpExecArray[],
  mounts: readonly Mount[]
) {
  const cgroup = controllerCgroup(lines, 'pids');
  if (cgroup === undefined) return undefined;
  return {
    version: cgroup.version,
    ...cgroupLevels(
      cgroup.path,
      mounts.filter((mount) => isControllerMount(mount, cgroup.version, 'pids'))
    ),
  } as const;
}

/**
 * A cgroup level's pids limit, if it sets one. The root cgroup has no pids
 * files (CFTYPE_NOT_ON_ROOT in kernel/cgroup/pids.c), and a cgroup v2 level
 * has them only when its cgroup.controllers lists pids.
 */
const pidsLimit = (directory: string, version: CgroupVersion) =>
  Effect.gen(function* () {
    const file = (name: string) => path.posix.join(directory, name);
    const max = yield* readIfFeature(
      readAs(file('pids.max'), /^(max|\d+)\n?$/),
      version === CgroupVersion.V1
        ? Effect.succeed(false)
        : Effect.map(
            readAs(file('cgroup.controllers'), CONTROLLERS),
            ([controllers]) => !controllers.split(/\s/).includes('pids')
          )
    );
    if (max === undefined || max[1] === 'max') return undefined;
    return {
      kind: 'cgroup pids.max',
      scope: file('pids.max'),
      used: yield* readCount(file('pids.current')),
      possible: 0,
      max: yield* count(file('pids.max'), max[1]),
      lowerBound: false,
    } satisfies ProcessLimit;
  });

/**
 * The enforced pids limits doctor can read, and whether some are hidden: a
 * container in its own cgroup namespace, or with a subtree mounted, cannot
 * read limits set above it, such as Kubernetes' podPidsLimit, and covered
 * mounts hide every level they would show.
 */
const cgroupLimits = (mounts: readonly Mount[]) =>
  Effect.gen(function* () {
    const namespace = yield* namespaceLink('cgroup');
    if (namespace === undefined) return { limits: [], cgroupsHidden: false };

    const initialCgroup = initialNamespace('cgroup', namespace);
    const memberships = yield* readLines(
      '/proc/self/cgroup',
      CGROUP_MEMBERSHIP_LINE
    );
    const hierarchy = pidsCgroupHierarchy(memberships, mounts);
    if (hierarchy === undefined)
      return { limits: [], cgroupsHidden: !initialCgroup };

    const limits = yield* Effect.forEach(
      // Only from the initial cgroup namespace is `/` the root cgroup.
      hierarchy.levels.filter(([level]) => !(initialCgroup && level === '/')),
      ([, directory]) => pidsLimit(directory, hierarchy.version),
      { concurrency: 4 }
    );
    return {
      limits: limits.filter((limit) => limit !== undefined),
      cgroupsHidden: !initialCgroup || !hierarchy.rootVisible,
    };
  });

/** A process doctor can see, from its threads' `/proc/<pid>/task/<tid>/status`. */
interface VisibleProcess {
  readonly pid: number;
  readonly name: string;
  readonly parent: number;
  readonly zombie: boolean;
  /**
   * The real uid of each thread, which RLIMIT_NPROC charges thread by
   * thread: a raw setresuid changes one thread's credentials, not the
   * leader's, so the leader's uid does not speak for the group.
   */
  readonly threadUids: readonly number[];
}

/**
 * A process or thread can exit between a listing and a read, and `hidepid`
 * can deny the read.
 */
const observe = <A, R>(attempt: Effect.Effect<A, FileReadError, R>) =>
  attempt.pipe(
    Effect.catchIf(
      (error) => error.code === 'ENOENT' || error.code === 'ESRCH',
      () => Effect.succeed('exited' as const)
    ),
    Effect.catchIf(
      (error) => error.code === 'EACCES',
      () => Effect.succeed('denied' as const)
    )
  );

/**
 * Every process doctor can see, and whether that is every process in this
 * PID namespace: `hidepid` hides processes from the listing, or denies
 * reading their threads.
 */
const visibleProcesses = (mounts: readonly Mount[]) =>
  Effect.gen(function* () {
    const host = yield* DoctorHost;
    const entries = yield* host.listDirectory('/proc');
    const listings = yield* Effect.forEach(
      entries.filter((entry) => /^\d+$/.test(entry)),
      (pid) =>
        observe(
          Effect.map(host.listDirectory(`/proc/${pid}/task`), (tids) =>
            tids.map((tid) => ({ pid: Number(pid), tid: Number(tid) }))
          )
        ),
      { concurrency: 16 }
    );
    const tasks = yield* Effect.forEach(
      listings.flatMap((listing) =>
        typeof listing === 'string' ? [] : listing
      ),
      (task) =>
        observe(
          Effect.gen(function* () {
            const file = `/proc/${task.pid}/task/${task.tid}/status`;
            const [, name, state, parent, uid] = yield* readAs(file, STATUS);
            return {
              ...task,
              name,
              parent: yield* count(file, parent),
              uid: yield* count(file, uid),
              zombie: state === 'Z',
            };
          })
        ),
      { concurrency: 16 }
    );
    const processes = [
      ...Map.groupBy(
        tasks.filter((task) => typeof task === 'object'),
        (task) => task.pid
      ),
    ].flatMap(([pid, threads]): VisibleProcess[] => {
      const leader = threads.find((thread) => thread.tid === pid);
      return leader === undefined
        ? []
        : [
            {
              pid,
              name: leader.name,
              parent: leader.parent,
              zombie: leader.zombie,
              threadUids: threads.map((thread) => thread.uid),
            },
          ];
    });
    return {
      processes,
      complete:
        !procHidesProcesses(mounts) &&
        ![...listings, ...tasks].includes('denied'),
    };
  });

const NO_CHARGE = { used: 0, possible: 0, otherNamespace: false };

/**
 * The visible threads RLIMIT_NPROC charges to this user at doctor's level,
 * thread by thread. Without `ownerNamespace`, it charges a thread to its
 * uid. From Linux 5.14 it charges a thread to its uid in its own user
 * namespace and above that to each namespace's owner (create_user_ns in
 * kernel/user_namespace.c), which no link shows. Another uid's link in
 * another namespace reads without CAP_SYS_PTRACE only where doctor's
 * effective uid owns it or a namespace above it (cap_capable in
 * security/commoncap.c), so `linkShowsOwner` holds only when that uid is
 * also the real uid the kernel charges. Such a namespace's non-dumpable tasks
 * of other uids deny their links, so it marks the count incomplete. A denied
 * link can hide a namespace this user owns, so every thread behind it may
 * count, whatever its uid.
 */
const chargedThreads = (
  uid: number,
  ownerNamespace: string | undefined,
  linkShowsOwner: boolean,
  processes: readonly VisibleProcess[]
) =>
  Effect.gen(function* () {
    const host = yield* DoctorHost;
    const charges = yield* Effect.forEach(
      processes,
      (visible) => {
        const own = visible.threadUids.filter((id) => id === uid).length;
        const foreign = visible.threadUids.length - own;
        if (ownerNamespace === undefined)
          return Effect.succeed({ ...NO_CHARGE, used: own });
        return host.readLink(`/proc/${visible.pid}/ns/user`).pipe(
          Effect.map((link) =>
            link === ownerNamespace
              ? { ...NO_CHARGE, used: own }
              : linkShowsOwner
                ? { used: foreign, possible: own, otherNamespace: true }
                : { ...NO_CHARGE, possible: own + foreign }
          ),
          Effect.catchIf(
            (error) => error.code === 'EACCES',
            () => Effect.succeed({ ...NO_CHARGE, possible: own + foreign })
          ),
          // A process can exit between the listing and the read.
          Effect.catchIf(
            (error) => error.code === 'ENOENT' || error.code === 'ESRCH',
            () => Effect.succeed(NO_CHARGE)
          )
        );
      },
      { concurrency: 16 }
    );
    return {
      used: charges.reduce((total, charge) => total + charge.used, 0),
      possible: charges.reduce((total, charge) => total + charge.possible, 0),
      otherNamespace: charges.some((charge) => charge.otherNamespace),
    };
  });

/** From Linux 5.14, limits saved by outer user namespaces still apply. */
const OUTER_LIMITS_HIDDEN: Finding = {
  status: DiagnosticStatus.Warn,
  detail: 'outer user namespace limits are not visible',
  remediation: `This user namespace is also held to the ulimit -u in force when it and each user namespace above it were made, which no file shows. Check ulimit -u where the outermost one was made, such as for the container runtime on the host.`,
};

/** Global root is exempt, and it shows as the overflow uid where unmapped. */
const USER_LIMIT_UNKNOWN: Finding = {
  status: DiagnosticStatus.Warn,
  detail: 'cannot tell whether ulimit -u applies',
  remediation: `Doctor runs as the overflow uid, which every user not mapped into this user namespace shows as, including root on the host, whom ulimit -u does not limit. Run doctor as a mapped user to check this limit.`,
};

/**
 * RLIMIT_NPROC counts every thread of the user, across the whole machine,
 * and from Linux 5.14 those in user namespaces it owns. Outside the initial
 * PID namespace, as in a container, or with processes hidden by `hidepid`,
 * doctor cannot see them all, so the count is a lower bound. It is one too
 * when doctor's uids differ, since links then show ownership by the wrong
 * uid, or when this user may own another user namespace.
 *
 * From Linux 5.14, a user namespace's threads are also held to the limit in
 * force when each namespace above it was made (is_rlimit_overlimit in
 * kernel/ucount.c), whatever ulimit -u is here: raising the soft limit needs
 * no privilege and leaves those limits where they were, and no file shows
 * them. Outside the initial user namespace, the overflow uid shows for every
 * user not mapped there, global root included (from_kuid_munged in
 * kernel/user_namespace.c), so doctor cannot tell whether the limit applies.
 */
const userLimit = (
  uid: number | undefined,
  scan: { processes: readonly VisibleProcess[]; complete: boolean }
) =>
  Effect.gen(function* () {
    if (uid === undefined) return { limits: [], findings: [] };

    const host = yield* DoctorHost;
    const [
      limits,
      userNamespace,
      pidNamespace,
      selfStatus,
      release,
      overflow,
      rootOwner,
    ] = yield* Effect.all([
      readAs(LIMITS, /^Max processes +(unlimited|\d+) /m),
      namespaceLink('user'),
      namespaceLink('pid'),
      readAs('/proc/self/status', SELF_STATUS),
      readAs(RELEASE, /^(\d+)\.(\d+)/),
      readCount('/proc/sys/kernel/overflowuid'),
      host.ownerUid(RELEASE),
    ]);
    const max =
      limits[1] === 'unlimited' ? undefined : yield* count(LIMITS, limits[1]);
    const capabilities = BigInt(`0x${selfStatus[5]}`);
    const has = (capability: number) =>
      (capabilities / 2n ** BigInt(capability)) % 2n === 1n;
    const initialUser = initialNamespace('user', userNamespace);
    const identified = initialUser || uid !== overflow;
    // The kernel exempts global root, in any user namespace it is mapped
    // into, and holders of CAP_SYS_RESOURCE or CAP_SYS_ADMIN in the initial
    // user namespace (copy_process in kernel/fork.c). /proc/sys files belong
    // to global root, and any uid but the overflow uid maps to one user, so
    // an owner equal to it is that root.
    const exempt =
      rootOwner === uid ||
      (initialUser && (has(CAP_SYS_RESOURCE) || has(CAP_SYS_ADMIN)));
    if (identified && exempt) return { limits: [], findings: [] };

    // From Linux 5.14, RLIMIT_NPROC charges each thread to its uid in its own
    // user namespace and to the owner of every user namespace above it
    // (ucounts in kernel/ucount.c). Without user namespaces, or before 5.14,
    // the kernel charges every thread to its uid.
    const major = yield* count(RELEASE, release[1]);
    const minor = yield* count(RELEASE, release[2]);
    const ownerNamespace =
      major > 5 || (major === 5 && minor >= 14) ? userNamespace : undefined;
    const outerHidden = ownerNamespace !== undefined && !initialUser;
    if (!identified)
      return {
        limits: [],
        findings: max !== undefined || outerHidden ? [USER_LIMIT_UNKNOWN] : [],
      };
    const findings = outerHidden ? [OUTER_LIMITS_HIDDEN] : [];
    if (max === undefined) return { limits: [], findings };

    const uniform = new Set(selfStatus.slice(1, 5)).size === 1;
    const charge = yield* chargedThreads(
      uid,
      ownerNamespace,
      uniform && !has(CAP_SYS_PTRACE),
      scan.processes
    );
    const limit: ProcessLimit = {
      kind: 'ulimit -u',
      scope: `uid ${uid}`,
      used: charge.used,
      possible: charge.possible,
      max,
      lowerBound:
        !initialNamespace('pid', pidNamespace) ||
        !scan.complete ||
        (ownerNamespace !== undefined && !uniform) ||
        charge.otherNamespace,
    };
    return { limits: [limit], findings };
  });

/**
 * The parent holding the most zombies, once it holds PROCESS_ZOMBIES_WARN.
 * Each zombie keeps its process slot until it is reaped, but one snapshot
 * cannot tell a parent that never reaps from one that reaps late. Parents
 * outside this PID namespace show as PPid 0, so their zombies count
 * together, with no PID doctor could name.
 */
function zombieHolder(processes: readonly VisibleProcess[]) {
  const held = new Map<number, number>();
  for (const visible of processes)
    if (visible.zombie)
      held.set(visible.parent, (held.get(visible.parent) ?? 0) + 1);
  const [pid, zombies] = [...held].reduce(
    (most, entry) => (entry[1] > most[1] ? entry : most),
    [0, 0]
  );
  if (zombies < PROCESS_ZOMBIES_WARN) return undefined;
  if (pid === 0) return { pid: null, name: null, zombies };

  const name = processes.find((visible) => visible.pid === pid)?.name ?? null;
  return { pid, name, zombies };
}

const SEVERITY: readonly DiagnosticStatus[] = [
  DiagnosticStatus.Pass,
  DiagnosticStatus.Warn,
  DiagnosticStatus.Fail,
];

const worse = (a: DiagnosticStatus, b: DiagnosticStatus) =>
  SEVERITY.indexOf(b) > SEVERITY.indexOf(a) ? b : a;

interface RatedLimit {
  readonly limit: ProcessLimit;
  readonly status: DiagnosticStatus;
  readonly headroom: number;
}

/**
 * Only threads the kernel surely charges can fail a limit, and only a
 * complete count with room for every thread it may charge passes one. The
 * headroom is the least room the limit may have, so the binding limit is the
 * one that may run out first.
 */
function rate(limit: ProcessLimit): RatedLimit {
  const headroom = limit.max - limit.used - limit.possible;
  const status =
    limit.max - limit.used < PROCESS_HEADROOM_FAIL
      ? DiagnosticStatus.Fail
      : headroom < PROCESS_HEADROOM_WARN || limit.lowerBound
        ? DiagnosticStatus.Warn
        : DiagnosticStatus.Pass;
  return { limit, status, headroom };
}

/**
 * The binding limit. Advice to free or add slots answers a crowded limit,
 * and outranks advice on a count doctor cannot complete, which would only
 * show the limit more crowded.
 */
function limitFinding(binding: RatedLimit | undefined): Finding {
  if (binding === undefined)
    return {
      status: DiagnosticStatus.Pass,
      detail: 'No visible process limit',
    };
  const { limit, status, headroom } = binding;
  const possible =
    limit.possible > 0 ? `, up to ${limit.possible} more possible` : '';
  const advice = [
    headroom < PROCESS_HEADROOM_WARN
      ? `Droid, its tools, and subagents each need free process and thread slots; with fewer than ${PROCESS_HEADROOM_FAIL} free, Droid can crash at startup. Stop stale or zombie processes, or raise the container pids limit or ulimit -u.`
      : limit.lowerBound
        ? `Doctor cannot see every thread ulimit -u counts for this user: some run outside this PID namespace, are hidden by /proc's hidepid, or run in a user namespace this user may own, whose processes of other uids doctor cannot always read. Count this user's threads on the host as root to see the full use.`
        : undefined,
    limit.possible > 0
      ? `Doctor cannot tell whether ${limit.possible} of the threads it sees count against ulimit -u, because it cannot tell whether this user owns the user namespace they run in.`
      : undefined,
  ].filter((text) => text !== undefined);
  return {
    status,
    detail: `${limit.lowerBound ? 'at least ' : ''}${limit.used} of ${limit.max} in use (${limit.kind})${possible}`,
    ...(advice.length === 0 ? {} : { remediation: advice.join(' ') }),
  };
}

function zombieFinding({
  pid,
  name,
  zombies,
}: NonNullable<ReturnType<typeof zombieHolder>>): Finding {
  if (pid === null)
    return {
      status: DiagnosticStatus.Warn,
      detail: `${zombies} zombies held by parents outside this PID namespace`,
      remediation: `Each zombie keeps its process slot until its parent reaps it, and ${zombies} have parents outside this PID namespace, which doctor cannot name. If they remain when droid doctor runs again, their parent is not reaping: find it on the host and restart it.`,
    };
  const holder = `PID ${pid}${name ? ` (${name})` : ''}`;
  return {
    status: DiagnosticStatus.Warn,
    detail: `${zombies} zombies held by ${holder}`,
    remediation: `Each zombie keeps its process slot until its parent reaps it, and ${holder} holds ${zombies}. If it still holds them when droid doctor runs again, it is not reaping: restart it or its container, and start containers with an init that reaps orphans, such as tini or Kubernetes shareProcessNamespace.`,
  };
}

/** Limits doctor cannot read leave a passing result unproven. */
const CGROUPS_HIDDEN: Finding = {
  status: DiagnosticStatus.Warn,
  detail: 'some cgroup pids limits are not visible',
  remediation: `Doctor cannot read the pids limit of every cgroup it belongs to, such as one set above a container, like Kubernetes podPidsLimit, or one under a covered cgroup mount. Compare pids.current with pids.max for this cgroup and its parents on the host.`,
};

function result(status: DiagnosticStatus, detail: string): DiagnosticResult {
  return {
    category: DoctorCategory.System,
    id: PROCESS_LIMIT_ID,
    label: PROCESS_LIMIT_LABEL,
    status,
    detail,
  };
}

/**
 * Compares the process and thread limits Linux enforces with their use, and
 * names the parent holding the most zombies. When no slot is free, Droid
 * cannot start a thread or a process, which shows up as EAGAIN or a Bun
 * "SystemResources" crash at startup.
 */
export const processLimitCheck = Effect.gen(function* () {
  const host = yield* DoctorHost;
  const { platform, uid } = yield* host.info;
  if (platform !== 'linux')
    return result(
      DiagnosticStatus.Skip,
      'Process limits are read on Linux only.'
    );

  const mountinfo = yield* readLines('/proc/self/mountinfo', MOUNTINFO_LINE);
  const mounts = reachableMounts(mountinfo);
  const [{ limits: cgroup, cgroupsHidden }, scan] = yield* Effect.all(
    [cgroupLimits(mounts), visibleProcesses(mounts)],
    { concurrency: 'unbounded' }
  );
  const user = yield* userLimit(uid, scan);
  const limits = [...cgroup, ...user.limits];
  const zombies = zombieHolder(scan.processes);
  // The report truncates details, so the detail names only the binding limit.
  const binding = limits
    .map(rate)
    .toSorted(
      (a, b) =>
        SEVERITY.indexOf(b.status) - SEVERITY.indexOf(a.status) ||
        a.headroom - b.headroom
    )
    .at(0);
  const others = [
    ...(zombies === undefined ? [] : [zombieFinding(zombies)]),
    ...(cgroupsHidden ? [CGROUPS_HIDDEN] : []),
    ...user.findings,
  ];
  if (binding === undefined && others.length === 0)
    return result(DiagnosticStatus.Pass, 'No process or thread limit applies.');

  const findings = [limitFinding(binding), ...others];
  const status = findings
    .map((finding) => finding.status)
    .reduce(worse, DiagnosticStatus.Pass);
  return {
    ...result(status, findings.map((finding) => finding.detail).join('; ')),
    ...(status === DiagnosticStatus.Pass
      ? {}
      : {
          remediation: findings
            .flatMap((finding) => finding.remediation ?? [])
            .join(' '),
        }),
    data: {
      limits: limits.map((limit) => ({ ...limit })),
      cgroupsHidden,
      ...(zombies === undefined ? {} : { zombies }),
    },
  };
});
