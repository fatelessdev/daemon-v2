import * as fs from 'fs';
import { isIP } from 'net';
import * as path from 'path';

import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';

import { isRedirectHttpStatus } from '@factory/utils/api';
import { toClassifiedError } from '@factory/utils/settings';

import {
  ARCHIVE_LIMITS,
  CLAUDE_PLUGIN_DIR,
  FACTORY_PLUGIN_DIR,
} from './constants';
import { ArchiveFailureReason } from './enums';
import { ArchiveInstallError } from './errors';

import type { DownloadArchiveOptions } from './types';

const METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

function parseIPv4(address: string): number[] | null {
  const parts = address.split('.').map(Number);
  return parts.length === 4 && parts.every((p) => p >= 0 && p <= 255)
    ? parts
    : null;
}

function isBlockedIPv4([a, b, c, d]: number[]): boolean {
  return (
    a === 0 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    // Alibaba Cloud's metadata service lives outside link-local space.
    (a === 100 && b === 100 && c === 100 && d === 200)
  );
}

function isBlockedIPv6(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;
  // AWS's IPv6 metadata endpoint.
  if (lower.startsWith('fd00:ec2::')) return true;
  // IPv4-mapped, IPv4-compatible, and NAT64 (64:ff9b::/96) forms embed an
  // IPv4 address; WHATWG URL parsing always yields the hex form.
  const [, high, low] =
    /^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower) ??
    [];
  if (high === undefined || low === undefined) return false;
  const hi = parseInt(high, 16);
  const lo = parseInt(low, 16);
  return isBlockedIPv4([
    Math.floor(hi / 256),
    hi % 256,
    Math.floor(lo / 256),
    lo % 256,
  ]);
}

/** The URL's host without IPv6 brackets or a trailing DNS dot, which resolves to the same host. */
export function normalizedHost(url: URL): string {
  return url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
}

/**
 * Normalize a `pluginTokenHosts` binding the way `normalizedHost` normalizes
 * a download URL. Settings reads keep bindings verbatim, so anything that is
 * not a bare host (a URL, a path, a port) yields `undefined` and never matches.
 */
export function normalizedBindingHost(value: string): string | undefined {
  const trimmed = value.trim();
  const host =
    trimmed.includes(':') && !trimmed.startsWith('[')
      ? `[${trimmed}]`
      : trimmed;
  // URL parsing drops a default `:443`, so a port after the brackets is refused here.
  if (host.startsWith('[') && !host.endsWith(']')) return undefined;
  if (!URL.canParse(`https://${host}`)) return undefined;
  const url = new URL(`https://${host}`);
  return url.host === url.hostname && `https://${url.host}/` === url.href
    ? normalizedHost(url)
    : undefined;
}

/**
 * Reject URLs the download must never reach: anything but https, embedded
 * credentials, and loopback, link-local, or cloud-metadata hosts. Private
 * ranges stay allowed because internal artifact registries live there.
 *
 * Only literal addresses are checked; a public name that resolves to a
 * blocked address (DNS rebinding) is a known residual risk.
 */
export function assertAllowedArchiveUrl(value: string): URL {
  if (!URL.canParse(value)) {
    throw new ArchiveInstallError(
      ArchiveFailureReason.InvalidUrl,
      'The archive URL is invalid.'
    );
  }
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new ArchiveInstallError(
      ArchiveFailureReason.InvalidUrl,
      'Archive URLs must use https:// and cannot embed credentials.'
    );
  }
  const host = normalizedHost(url);
  const family = isIP(host);
  const ipv4 = family === 4 ? parseIPv4(host) : null;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    METADATA_HOSTNAMES.has(host) ||
    (ipv4 && isBlockedIPv4(ipv4)) ||
    (family === 6 && isBlockedIPv6(host))
  ) {
    throw new ArchiveInstallError(
      ArchiveFailureReason.BlockedHost,
      "Archive URLs can't point at this computer or at a link-local or cloud metadata address."
    );
  }
  return url;
}

async function readBodyWithLimit(response: Response): Promise<Uint8Array> {
  const maxBytes = ARCHIVE_LIMITS.maxDownloadBytes;
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new ArchiveInstallError(
      ArchiveFailureReason.TooLarge,
      "The plugin archive is larger than Droid allows. Contact the plugin's publisher."
    );
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ArchiveInstallError(
        ArchiveFailureReason.TooLarge,
        "The plugin archive is larger than Droid allows. Contact the plugin's publisher."
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Download an archive, following redirects by hand so every hop is
 * re-validated and configured headers never leave the original origin.
 */
export async function downloadArchive(
  value: string,
  options: DownloadArchiveOptions = {}
): Promise<Uint8Array> {
  const timeout = AbortSignal.timeout(ARCHIVE_LIMITS.downloadTimeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;

  const origin = assertAllowedArchiveUrl(value).origin;
  let current = value;
  for (let hop = 0; ; hop++) {
    const url = assertAllowedArchiveUrl(current);
    const sameOrigin = url.origin === origin;
    const response = await fetch(url.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: sameOrigin ? { ...options.headers } : {},
    });

    if (isRedirectHttpStatus(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) {
        throw new ArchiveInstallError(
          ArchiveFailureReason.HttpError,
          "The archive server returned a broken redirect. Contact the plugin's publisher."
        );
      }
      if (hop >= ARCHIVE_LIMITS.maxRedirects) {
        throw new ArchiveInstallError(
          ArchiveFailureReason.TooManyRedirects,
          'The archive download was redirected too many times.'
        );
      }
      current = new URL(location, url).toString();
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new ArchiveInstallError(
        ArchiveFailureReason.HttpError,
        response.status === 401
          ? `The archive server refused the download (HTTP ${response.status}). Check the plugin's credentials.`
          : `The archive download failed (HTTP ${response.status}). Try again later, or contact the plugin's publisher.`
      );
    }
    return await readBodyWithLimit(response);
  }
}

/**
 * Validate a zip entry name and return its path relative to the extraction
 * root (null for the root itself), or throw. Backslashes are rejected rather
 * than reinterpreted because they are separators on Windows and literal
 * characters elsewhere.
 */
function toSafeEntryPath(name: string): string | null {
  if (
    name.includes('\\') ||
    name.includes('\0') ||
    name.startsWith('/') ||
    /^[A-Za-z]:/.test(name)
  ) {
    throw new ArchiveInstallError(
      ArchiveFailureReason.UnsafeEntry,
      "The archive contains an unsafe file path. Contact the plugin's publisher."
    );
  }
  const segments = name.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.includes('..')) {
    throw new ArchiveInstallError(
      ArchiveFailureReason.UnsafeEntry,
      "The archive contains an unsafe file path. Contact the plugin's publisher."
    );
  }
  return segments.length === 0 ? null : segments.join('/');
}

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_HOST_UNIX = 3;
// Feeding fflate small slices bounds each inflated chunk (about 1 KiB of
// deflate input per MiB of output), so size limits run before a large
// allocation instead of after inflating a whole entry.
const UNZIP_PUSH_SLICE_BYTES = 4096;

const hasBit = (value: number, bit: number) =>
  Math.floor(value / bit) % 2 === 1;

const incompleteArchive = () =>
  new ArchiveInstallError(
    ArchiveFailureReason.InvalidArchive,
    'The archive is incomplete or is not a zip file.'
  );

/**
 * Read the central directory, which streaming unzip never checks: its entry
 * count proves the archive was not cut off after a complete entry, and it
 * holds the Unix modes that mark entries executable.
 */
function readCentralDirectory(data: Uint8Array): {
  entryCount: number;
  executables: Set<string>;
} {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const executables = new Set<string>();
  const floor = Math.max(0, data.byteLength - 22 - 0xffff);
  let eocd = data.byteLength - 22;
  while (eocd >= floor && view.getUint32(eocd, true) !== ZIP_EOCD_SIGNATURE) {
    eocd--;
  }
  if (eocd < floor) throw incompleteArchive();
  const entryCount = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  for (let i = 0; i < entryCount; i++) {
    if (
      offset + 46 > data.byteLength ||
      view.getUint32(offset, true) !== ZIP_CENTRAL_SIGNATURE
    )
      throw incompleteArchive();
    const utf8 = hasBit(view.getUint16(offset + 8, true), 0x800);
    const nameLength = view.getUint16(offset + 28, true);
    const nameBytes = data.subarray(offset + 46, offset + 46 + nameLength);
    const mode = Math.floor(view.getUint32(offset + 38, true) / 0x10000);
    const executable = [0o100, 0o10, 0o1].some((bit) => hasBit(mode, bit));
    if (view.getUint8(offset + 5) === ZIP_HOST_UNIX && executable) {
      executables.add(
        utf8
          ? new TextDecoder().decode(nameBytes)
          : String.fromCharCode(...nameBytes)
      );
    }
    offset +=
      46 +
      nameLength +
      view.getUint16(offset + 30, true) +
      view.getUint16(offset + 32, true);
  }
  return { entryCount, executables };
}

/**
 * Extract a zip into an empty `destDir`, enforcing entry-count, per-file,
 * total-size, and compression-ratio limits on the bytes actually inflated
 * rather than on sizes the archive declares.
 *
 * Every entry is written as a plain directory or regular file: a zip symlink
 * becomes a small file holding its target text, so nothing in the archive can
 * point outside `destDir`.
 */
export function extractZipArchive(data: Uint8Array, destDir: string): void {
  const root = path.resolve(destDir);
  const maxTotal = Math.min(
    ARCHIVE_LIMITS.maxTotalBytes,
    data.byteLength * ARCHIVE_LIMITS.maxCompressionRatio
  );
  let entries = 0;
  let total = 0;
  const openFiles = new Set<number>();
  // Every path written, parent directories included, so a deep entry cannot
  // create far more filesystem nodes than the entry limit allows.
  const created = new Set<string>();
  const claim = (relative: string) => {
    for (
      let p = relative;
      p !== '.' && !created.has(p);
      p = path.posix.dirname(p)
    ) {
      created.add(p);
      if (created.size > ARCHIVE_LIMITS.maxEntries) {
        throw new ArchiveInstallError(
          ArchiveFailureReason.ExtractionLimit,
          `The plugin archive has more than ${ARCHIVE_LIMITS.maxEntries.toLocaleString('en-US')} files. Contact the plugin's publisher.`
        );
      }
    }
  };
  const { entryCount, executables } = readCentralDirectory(data);

  // fflate runs these callbacks synchronously inside `push`, so a throw here
  // aborts the whole extraction.
  const unzip = new Unzip((file) => {
    entries++;
    if (entries > ARCHIVE_LIMITS.maxEntries) {
      throw new ArchiveInstallError(
        ArchiveFailureReason.ExtractionLimit,
        `The plugin archive has more than ${ARCHIVE_LIMITS.maxEntries.toLocaleString('en-US')} files. Contact the plugin's publisher.`
      );
    }
    const relative = toSafeEntryPath(file.name);
    if (relative === null) return;
    const target = path.resolve(root, relative);
    if (!target.startsWith(root + path.sep)) {
      throw new ArchiveInstallError(
        ArchiveFailureReason.UnsafeEntry,
        "The archive contains an unsafe file path. Contact the plugin's publisher."
      );
    }
    claim(relative);
    if (file.name.endsWith('/')) {
      fs.mkdirSync(target, { recursive: true });
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // `wx` refuses to follow or overwrite anything already at the path,
    // including a duplicate entry name.
    const fd = fs.openSync(
      target,
      'wx',
      executables.has(file.name) ? 0o755 : 0o644
    );
    openFiles.add(fd);
    let fileBytes = 0;
    file.ondata = (err, chunk, final) => {
      if (err) {
        // UnzipInflate catches a throw from this callback and hands it back
        // here as `err`, so a limit violation must survive the round trip.
        if (err instanceof ArchiveInstallError) throw err;
        throw new ArchiveInstallError(
          ArchiveFailureReason.InvalidArchive,
          "The plugin archive is damaged. Try again, or contact the plugin's publisher."
        );
      }
      fileBytes += chunk.byteLength;
      total += chunk.byteLength;
      if (fileBytes > ARCHIVE_LIMITS.maxFileBytes || total > maxTotal) {
        throw new ArchiveInstallError(
          ArchiveFailureReason.ExtractionLimit,
          "The plugin archive unpacks to more than Droid allows. Contact the plugin's publisher."
        );
      }
      fs.writeSync(fd, chunk);
      if (final) {
        openFiles.delete(fd);
        fs.closeSync(fd);
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  unzip.register(UnzipPassThrough);

  try {
    let offset = 0;
    do {
      const end = offset + UNZIP_PUSH_SLICE_BYTES;
      unzip.push(data.subarray(offset, end), end >= data.byteLength);
      offset = end;
    } while (offset < data.byteLength);
  } catch (error) {
    if (error instanceof ArchiveInstallError) throw error;
    throw new ArchiveInstallError(
      ArchiveFailureReason.InvalidArchive,
      'The archive could not be extracted. Only standard zip files are supported.',
      toClassifiedError(error, 'Zip extraction failed')
    );
  } finally {
    for (const fd of openFiles) fs.closeSync(fd);
  }
  if (entries === 0) {
    throw new ArchiveInstallError(
      ArchiveFailureReason.InvalidArchive,
      'The archive is empty or is not a zip file.'
    );
  }
  if (entries !== entryCount) throw incompleteArchive();
}

const PLUGIN_MANIFEST_DIRS = [FACTORY_PLUGIN_DIR, CLAUDE_PLUGIN_DIR];
const PLUGIN_ROOT_MARKERS = [
  ...PLUGIN_MANIFEST_DIRS,
  'skills',
  'commands',
  'agents',
  'droids',
  'hooks',
  'output-styles',
  'mcp.json',
  '.mcp.json',
];
const IGNORED_TOP_LEVEL = new Set(['__MACOSX', '.DS_Store']);

async function listTopLevel(dir: string): Promise<fs.Dirent[]> {
  return (await fs.promises.readdir(dir, { withFileTypes: true })).filter(
    (entry) => !IGNORED_TOP_LEVEL.has(entry.name)
  );
}

/**
 * The plugin may sit at the top of the zip or one directory down, which is
 * what "Compress folder" tools and GitHub source archives produce. A sole
 * directory holding a plugin manifest is the root whatever its name, because
 * a wrapper can share a name with a content marker such as `hooks`.
 */
export async function resolveArchivePluginRoot(
  extractDir: string
): Promise<string> {
  const entries = await listTopLevel(extractDir);
  const [only] = entries;
  const wrapper =
    entries.length === 1 && only?.isDirectory()
      ? path.join(extractDir, only.name)
      : undefined;
  if (
    wrapper !== undefined &&
    (await listTopLevel(wrapper)).some(
      (entry) =>
        entry.isDirectory() && PLUGIN_MANIFEST_DIRS.includes(entry.name)
    )
  ) {
    return wrapper;
  }
  if (entries.some((entry) => PLUGIN_ROOT_MARKERS.includes(entry.name))) {
    return extractDir;
  }
  return wrapper ?? extractDir;
}
