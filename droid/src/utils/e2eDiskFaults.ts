import fs from 'node:fs';
import path from 'node:path';

import { DiskBand } from '@factory/droid-sdk-core/computers';

/**
 * Disk-full fault injection for e2e suites. When FACTORY_E2E_DISK_FAULT_FILE
 * names a JSON control file, every write that would allocate space under one
 * of its `fullPaths` fails with ENOSPC, the way a filled volume fails it;
 * tests fill and free the volume mid-run by rewriting the file. Each injected
 * failure is appended to `<file>.hits` so a test can prove the fault reached
 * the writer it targets.
 * `statfs` reports zero headroom for `fullPaths` and 5 GiB of 100 GiB for
 * `lowPaths`, so admission and reminders use the real sampler and banding.
 * Every other path reads 30 GiB free. FACTORY_E2E_DISK_HEALTHY alone patches
 * only `statfs`, so the runner's own free space never changes a scenario and
 * no write is wrapped.
 *
 * The compiled binary binds named and namespace `fs` imports at link time, so
 * only calls made through the default export see these patches. Tests assert
 * on the hit log so a writer that stops going through it fails loudly rather
 * than passing with the disk never full.
 */

interface DiskFaultControl {
  fullPaths: string[];
  lowPaths?: string[];
}

type PathArg = fs.PathLike | number;

const controlFile = process.env.FACTORY_E2E_DISK_FAULT_FILE;
const assumeHealthy = process.env.FACTORY_E2E_DISK_HEALTHY === '1';

function volumeBand(target: string): DiskBand | undefined {
  if (!controlFile || !fs.existsSync(controlFile)) return undefined;
  // Tests replace the file whole (write, then rename), so a read never sees
  // it half-written.
  const { fullPaths, lowPaths = [] } = JSON.parse(
    fs.readFileSync(controlFile, 'utf8')
  ) as DiskFaultControl;
  const resolved = path.resolve(target);
  const matches = (roots: string[]) =>
    roots.some((root) => {
      const absolute = path.resolve(root);
      return (
        resolved === absolute || resolved.startsWith(`${absolute}${path.sep}`)
      );
    });
  return matches(fullPaths)
    ? DiskBand.Full
    : matches(lowPaths)
      ? DiskBand.Low
      : undefined;
}

// Captured before any patch below, so a recorded hit never reaches a wrapper.
const real = {
  appendFileSync: fs.appendFileSync,
  closeSync: fs.closeSync,
  copyFileSync: fs.copyFileSync,
  mkdirSync: fs.mkdirSync,
  openSync: fs.openSync,
  writeFileSync: fs.writeFileSync,
  writeSync: fs.writeSync,
  promises: {
    appendFile: fs.promises.appendFile,
    copyFile: fs.promises.copyFile,
    mkdir: fs.promises.mkdir,
    statfs: fs.promises.statfs,
    writeFile: fs.promises.writeFile,
  },
};

function recordHit(syscall: string, target: string): void {
  real.appendFileSync(
    `${controlFile}.hits`,
    `${JSON.stringify({ syscall, path: target })}\n`
  );
}

const pathOf = (target: fs.PathLike): string =>
  target instanceof URL ? target.pathname : target.toString();

if (controlFile || assumeHealthy) {
  Object.assign(fs.promises, {
    statfs: async (target: fs.PathLike) => {
      const stats = await real.promises.statfs(target);
      const resolved = pathOf(target);
      const band = volumeBand(resolved) ?? DiskBand.Ok;
      const full = band === DiskBand.Full;
      if (band !== DiskBand.Ok) recordHit('statfs', resolved);
      return {
        ...stats,
        bsize: 4096,
        blocks: (100 * 1024 ** 3) / 4096,
        bavail: full
          ? 0
          : ((band === DiskBand.Low ? 5 : 30) * 1024 ** 3) / 4096,
        files: 100_000,
        ffree: full ? 0 : 30_000,
      };
    },
  });
}

if (controlFile) {
  // Open descriptors by path: a descriptor opened before the volume filled
  // fails on its next write, as it would on a real disk.
  const descriptorPaths = new Map<number, string>();

  const targetPath = (target: PathArg): string | undefined =>
    typeof target === 'number' ? descriptorPaths.get(target) : pathOf(target);

  const failIfFull = (syscall: string, target: PathArg): void => {
    const resolved = targetPath(target);
    if (resolved === undefined || volumeBand(resolved) !== DiskBand.Full)
      return;
    recordHit(syscall, resolved);
    throw Object.assign(new Error('ENOSPC: no space left on device'), {
      errno: -28,
      code: 'ENOSPC',
      syscall,
      path: resolved,
    });
  };

  // Creating a directory that already exists allocates nothing.
  const failMkdirIfFull = (target: fs.PathLike): void => {
    if (!fs.existsSync(target)) failIfFull('mkdir', target);
  };

  const isEmptyWrite = (data: unknown, length: unknown): boolean =>
    typeof length === 'number'
      ? length === 0
      : typeof data === 'string'
        ? data.length === 0
        : ArrayBuffer.isView(data) && data.byteLength === 0;

  Object.assign(fs, {
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const descriptor = real.openSync(...args);
      const resolved = targetPath(args[0]);
      if (resolved !== undefined) descriptorPaths.set(descriptor, resolved);
      return descriptor;
    },
    closeSync: (descriptor: number) => {
      descriptorPaths.delete(descriptor);
      real.closeSync(descriptor);
    },
    writeSync: (descriptor: number, data: unknown, ...rest: unknown[]) => {
      if (!isEmptyWrite(data, rest[1])) failIfFull('write', descriptor);
      return (real.writeSync as (...args: unknown[]) => number)(
        descriptor,
        data,
        ...rest
      );
    },
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (!isEmptyWrite(args[1], undefined)) failIfFull('write', args[0]);
      real.writeFileSync(...args);
    },
    appendFileSync: (...args: Parameters<typeof fs.appendFileSync>) => {
      if (!isEmptyWrite(args[1], undefined)) failIfFull('write', args[0]);
      real.appendFileSync(...args);
    },
    mkdirSync: (...args: Parameters<typeof fs.mkdirSync>) => {
      failMkdirIfFull(args[0]);
      return real.mkdirSync(...args);
    },
    copyFileSync: (...args: Parameters<typeof fs.copyFileSync>) => {
      failIfFull('copyfile', args[1]);
      real.copyFileSync(...args);
    },
  });
  Object.assign(fs.promises, {
    writeFile: async (...args: Parameters<typeof fs.promises.writeFile>) => {
      if (typeof args[0] !== 'object' || args[0] instanceof URL) {
        if (!isEmptyWrite(args[1], undefined)) failIfFull('write', args[0]);
      }
      await real.promises.writeFile(...args);
    },
    appendFile: async (...args: Parameters<typeof fs.promises.appendFile>) => {
      if (typeof args[0] !== 'object' || args[0] instanceof URL) {
        if (!isEmptyWrite(args[1], undefined)) failIfFull('write', args[0]);
      }
      await real.promises.appendFile(...args);
    },
    mkdir: async (...args: Parameters<typeof fs.promises.mkdir>) => {
      failMkdirIfFull(args[0]);
      return await real.promises.mkdir(...args);
    },
    copyFile: async (...args: Parameters<typeof fs.promises.copyFile>) => {
      failIfFull('copyfile', args[1]);
      await real.promises.copyFile(...args);
    },
  });
}
