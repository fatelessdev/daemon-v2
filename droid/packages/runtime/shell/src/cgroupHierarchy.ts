import path from 'node:path';

import { CgroupVersion } from './enums';

import type { Mount } from './types';

/** mountinfo writes space, tab, newline, and backslash as octal escapes. */
function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8))
  );
}

/** Every group of `MOUNTINFO_LINE` and `CGROUP_MEMBERSHIP_LINE` takes part in a match. */
const group = (line: RegExpExecArray, index: number) => line[index] ?? '';

function isBelow(directory: string, ancestor: string): boolean {
  return (
    directory !== ancestor &&
    directory.startsWith(ancestor === '/' ? '/' : `${ancestor}/`)
  );
}

/**
 * The mounts in `/proc/self/mountinfo` that a path can reach. mountinfo also
 * lists covered mounts, and not in stacking order: `mount --move` keeps a
 * moved mount's place. A mount stacked on another names it as its parent, so
 * only the top of a stack is reached, and only when the mount the stack
 * stands in is reached and no sibling covers a directory above it.
 */
export function reachableMounts(lines: readonly RegExpExecArray[]): Mount[] {
  const mounts = lines.map((line): Mount => ({
    id: group(line, 1),
    parent: group(line, 2),
    root: unescapeMountField(group(line, 3)),
    mountPoint: unescapeMountField(group(line, 4)),
    fstype: group(line, 5),
    superOptions: group(line, 6).split(','),
  }));
  const byId = new Map(mounts.map((mount) => [mount.id, mount]));
  const children = Map.groupBy(mounts, (mount) => mount.parent);
  // The namespace's root mount can name itself as its parent.
  const parentOf = (mount: Mount) => {
    const parent = byId.get(mount.parent);
    return parent === mount ? undefined : parent;
  };
  const bottomOf = (mount: Mount): Mount => {
    const parent = parentOf(mount);
    return parent?.mountPoint === mount.mountPoint ? bottomOf(parent) : mount;
  };
  const reached = (mount: Mount): boolean => {
    const bottom = bottomOf(mount);
    const container = parentOf(bottom);
    return (
      !children
        .get(mount.id)
        ?.some(
          (child) => child !== mount && child.mountPoint === mount.mountPoint
        ) &&
      !children
        .get(bottom.parent)
        ?.some((sibling) => isBelow(bottom.mountPoint, sibling.mountPoint)) &&
      (container === undefined || reached(container))
    );
  };
  return mounts.filter(reached);
}

/**
 * The hierarchy that governs `controller` for this process, and its cgroup
 * there. A v1 membership naming the controller wins over the unified v2
 * hierarchy, which a hybrid host lists too.
 */
export function controllerCgroup(
  memberships: readonly RegExpExecArray[],
  controller: string
): { version: CgroupVersion; path: string } | undefined {
  const entries = memberships.map((line) => ({
    v1: group(line, 2).split(',').includes(controller),
    v2: group(line, 1) === '0' && group(line, 2) === '',
    path: group(line, 3),
  }));
  const v1 = entries.some((entry) => entry.v1);
  const cgroup = entries.find((entry) => (v1 ? entry.v1 : entry.v2))?.path;
  const version = v1 ? CgroupVersion.V1 : CgroupVersion.V2;
  return cgroup === undefined ? undefined : { version, path: cgroup };
}

/**
 * Whether `mount` shows the hierarchy `controller` lives in. A v1 controller
 * can share a mount with others (as in `cpu,cpuacct`), under any directory
 * name, so its super options name it, never its path.
 */
export function isControllerMount(
  mount: Mount,
  version: CgroupVersion,
  controller: string
): boolean {
  return version === CgroupVersion.V1
    ? mount.fstype === 'cgroup' && mount.superOptions.includes(controller)
    : mount.fstype === 'cgroup2';
}

/**
 * The directories of `cgroup` and its ancestors, innermost first, through
 * every one of `controllerMounts` that reaches them, and whether one reaches
 * the hierarchy's root. A container mounts a subtree of the host's
 * hierarchy, so directories come from the mounts, never a fixed path. A
 * narrow mount must not hide an ancestor's tighter limit that a wider mount
 * reaches.
 */
export function cgroupLevels(
  cgroup: string,
  controllerMounts: readonly Mount[]
): { levels: Array<[string, string]>; rootVisible: boolean } {
  // Each cgroup in the hierarchy, keyed by its path there, at the first
  // directory that reaches it.
  const levels = new Map<string, string>();
  for (const mount of controllerMounts) {
    // Inside a cgroup namespace, a mount made outside it shows a root above
    // the namespace (`/../..`), which no path from here can be resolved in.
    if (mount.root.split('/').includes('..')) continue;
    const relative = path.posix.relative(mount.root, cgroup);
    if (relative.startsWith('..')) continue;

    const segments = relative.split('/').filter((segment) => segment !== '');
    for (let depth = segments.length; depth >= 0; depth -= 1) {
      const prefix = segments.slice(0, depth);
      const level = path.posix.join(mount.root, ...prefix);
      if (!levels.has(level))
        levels.set(level, path.posix.join(mount.mountPoint, ...prefix));
    }
  }
  return {
    // Every level is an ancestor of the cgroup, so a longer path is deeper.
    levels: [...levels].toSorted(([a], [b]) => b.length - a.length),
    rootVisible: levels.has('/'),
  };
}

/**
 * The cgroup a directory is: the innermost reachable cgroup mount holding
 * it, and its path in that mount's hierarchy.
 */
export function locateCgroupDirectory(
  directory: string,
  mounts: readonly Mount[]
): { mount: Mount; path: string } | undefined {
  const holder = mounts
    .filter(
      (mount) =>
        (mount.fstype === 'cgroup' || mount.fstype === 'cgroup2') &&
        !mount.root.split('/').includes('..') &&
        (directory === mount.mountPoint || isBelow(directory, mount.mountPoint))
    )
    .toSorted((a, b) => b.mountPoint.length - a.mountPoint.length)
    .at(0);
  return holder === undefined
    ? undefined
    : {
        mount: holder,
        path: path.posix.join(
          holder.root,
          path.posix.relative(holder.mountPoint, directory)
        ),
      };
}
