import fs from 'node:fs';
import path from 'node:path';

/**
 * Disk-full fault injection for e2e suites. When FACTORY_E2E_DISK_FAULT_FILE
 * names a JSON control file, every write that would allocate space under one
 * of its `fullPaths` fails with ENOSPC, the way a filled volume fails it;
 * tests fill and free the volume mid-run by rewriting the file. Each injected
 * failure is appended to `<file>.hits` so a test can prove the fault reached
 * the writer it targets.
 *
 * The compiled binary binds named and namespace `fs` imports at link time, so
 * only calls made through the default export see these patches. Tests assert
 * on the hit log so a writer that stops going through it fails loudly rather
 * than passing with the disk never full.
 */

interface DiskFaultControl {
  fullPaths: string[];
}

type PathArg = fs.PathLike | number;

const controlFile = process.env.FACTORY_E2E_DISK_FAULT_FILE;

function fullRoots(): string[] {
  if (!controlFile || !fs.existsSync(controlFile)) return [];
  // Tests replace the file whole (write, then rename), so a read never sees
  // it half-written.
  const { fullPaths } = JSON.parse(
    fs.readFileSync(controlFile, 'utf8')
  ) as DiskFaultControl;
  return fullPaths.map((root) => path.resolve(root));
}

function isOnFullVolume(target: string): boolean {
  const resolved = path.resolve(target);
  return fullRoots().some(
    (root) => resolved === root || resolved.startsWith(`${root}${path.sep}`)
  );
}

if (controlFile) {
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
      writeFile: fs.promises.writeFile,
    },
  };
  const hitsFile = `${controlFile}.hits`;
  // Open descriptors by path: a descriptor opened before the volume filled
  // fails on its next write, as it would on a real disk.
  const descriptorPaths = new Map<number, string>();

  const targetPath = (target: PathArg): string | undefined =>
    typeof target === 'number'
      ? descriptorPaths.get(target)
      : target instanceof URL
        ? target.pathname
        : target.toString();

  const failIfFull = (syscall: string, target: PathArg): void => {
    const resolved = targetPath(target);
    if (resolved === undefined || !isOnFullVolume(resolved)) return;
    real.appendFileSync(
      hitsFile,
      `${JSON.stringify({ syscall, path: resolved })}\n`
    );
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
