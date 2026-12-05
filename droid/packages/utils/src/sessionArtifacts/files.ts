import {
  SESSION_ARTIFACT_URL_MAX_LENGTH,
  SessionArtifactKind,
  SessionArtifactProvider,
} from '@factory/droid-sdk-core/protocol/session';
import {
  getFilePathIdentity,
  isWindowsDrivePath,
} from '@factory/droid-sdk-core/protocol/tools';

import { SESSION_FILE_TYPES } from './constants';

import type { ParsedSessionArtifactUrl, SessionFileTypeId } from './types';

const WINDOWS_DRIVE_URL_PATH_PATTERN = /^\/[A-Za-z]:\//;

/** The document or image type of `filePath`, by extension. */
export function getSessionFileType(
  filePath: string
): SessionFileTypeId | undefined {
  const lower = filePath.toLowerCase();
  return SESSION_FILE_TYPES.find((type) =>
    type.extensions.some((extension) => lower.endsWith(`.${extension}`))
  )?.id;
}

/**
 * The `file://` URL of an absolute POSIX or Windows drive path, or undefined
 * for a relative path or a network share. Each segment is percent-encoded so
 * a `%`, `#`, or `?` in a name survives the round trip.
 */
export function getSessionFileUrl(filePath: string): string | undefined {
  const isWindowsPath = isWindowsDrivePath(filePath);
  if (!isWindowsPath && !filePath.startsWith('/')) return undefined;
  const pathname = isWindowsPath
    ? `/${filePath.replaceAll('\\', '/')}`
    : filePath;
  if (pathname.startsWith('//')) return undefined;
  const encoded = pathname
    .split('/')
    .map((segment) => encodeURIComponent(segment).replaceAll('%3A', ':'))
    .join('/');
  return `file://${encoded}`;
}

/**
 * The absolute path a `file://` URL names, with a Windows drive path given
 * back in backslashes. Undefined for any other URL, or one naming a host.
 */
function getSessionFilePath(raw: string): string | undefined {
  if (!raw.startsWith('file:') || !URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  if (url.protocol !== 'file:' || url.host !== '') return undefined;
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (error) {
    // A stray `%` that starts no escape names no path.
    if (error instanceof URIError) return undefined;
    throw error;
  }
  if (pathname.includes('\0')) return undefined;
  return WINDOWS_DRIVE_URL_PATH_PATTERN.test(pathname)
    ? pathname.slice(1).replaceAll('/', '\\')
    : pathname;
}

/**
 * A document or image the session wrote, addressed by its `file://` URL and
 * identified by its path. Other files, and paths too long for the record,
 * are not artifacts.
 */
export function parseSessionFileUrl(
  raw: string
): ParsedSessionArtifactUrl | null {
  const filePath = getSessionFilePath(raw);
  if (!filePath || !getSessionFileType(filePath)) return null;
  const url = getSessionFileUrl(filePath);
  if (!url || url.length > SESSION_ARTIFACT_URL_MAX_LENGTH) return null;
  return {
    id: `${SessionArtifactProvider.Local}:${getFilePathIdentity(filePath)}`,
    url,
    provider: SessionArtifactProvider.Local,
    kind: SessionArtifactKind.File,
    filePath,
  };
}
