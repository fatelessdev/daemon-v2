/**
 * The single commit point for the settings files this package writes.
 *
 * The user-level trusted files (see `USER_SETTINGS_FILE_NAMES`) sit on the
 * sandbox deny-write floor, so a sealed whole-process child cannot commit
 * them itself: it installs a writer that forwards each commit to its
 * supervisor over the control channel, and the supervisor applies it here.
 * Every other settings file (project and folder levels) is inside the
 * writable workspace and commits locally regardless of the installed writer.
 *
 * Both sandbox endpoints import this module through its own package export,
 * so it must stay a leaf: no hierarchy, resolver, or manager imports.
 */
import * as path from 'path';

import { writeFileSync as writeFileAtomicSync } from 'atomically';

import { getFactoryDirName } from '@factory/utils/environment';

import {
  getFactoryHome,
  getFactoryHomeOperationalPath,
} from '../../../cli/src/home';
import { USER_SETTINGS_FILE_NAMES } from '../constants';

import type { UserSettingsFileWrite } from '../types';

type UserSettingsFileName = UserSettingsFileWrite['file'];

type UserSettingsFileWriter = (write: UserSettingsFileWrite) => Promise<void>;

/**
 * settings.json can hold BYOK API keys and mcp.json can hold server env
 * secrets, so every trusted file is committed owner-only.
 */
const USER_SETTINGS_FILE_MODE = 0o600;

/**
 * Local commits are synchronous so a caller's last-moment guard (an
 * ownership or deadline `commitCheck`) and the rename happen with no event-
 * loop yield between them. Only a forwarded commit yields, and the supervisor
 * that receives it re-checks the content before committing on its own
 * filesystem.
 */
function commitLocally(filePath: string, content: string): void {
  writeFileAtomicSync(filePath, content, { mode: USER_SETTINGS_FILE_MODE });
}

function isUserSettingsFileName(name: string): name is UserSettingsFileName {
  return (USER_SETTINGS_FILE_NAMES as readonly string[]).includes(name);
}

function getUserFactoryDir(factoryHome: string = getFactoryHome()): string {
  return path.join(factoryHome, getFactoryDirName());
}

/** Absolute path of a user-level trusted settings file. */
export function resolveUserSettingsFilePath(
  file: UserSettingsFileName,
  factoryHome?: string
): string {
  return path.join(getUserFactoryDir(factoryHome), file);
}

function toUserSettingsFileName(
  filePath: string
): UserSettingsFileName | undefined {
  const resolved = path.resolve(filePath);
  const file = path.basename(resolved);
  if (
    path.dirname(resolved) !== path.resolve(getUserFactoryDir()) ||
    !isUserSettingsFileName(file)
  ) {
    return undefined;
  }
  return file;
}

function toUserSettingsFileWrite(
  filePath: string,
  content: string
): UserSettingsFileWrite | undefined {
  const file = toUserSettingsFileName(filePath);
  return file === undefined ? undefined : { file, content };
}

/**
 * Where a read-modify-write of a settings file takes its lock. A user-level
 * trusted file sits on the sandbox deny-write floor, so its lock cannot be a
 * sibling: a sealed child holds the lock across the commit it forwards, and
 * the supervisor's own writers contend for that same lock, so both meet
 * under the always-writable operational `state/` root. Every other settings
 * file lives in a writable folder and locks beside itself.
 */
export function resolveSettingsFileLockPath(filePath: string): string {
  const file = toUserSettingsFileName(filePath);
  return file === undefined
    ? `${filePath}.lock`
    : getFactoryHomeOperationalPath('state', `${file}.lock`);
}

async function applyUserSettingsFileWrite(
  write: UserSettingsFileWrite
): Promise<void> {
  commitLocally(resolveUserSettingsFilePath(write.file), write.content);
}

let userSettingsFileWriter: UserSettingsFileWriter = applyUserSettingsFileWrite;

/**
 * Route user-level trusted file commits somewhere other than this process's
 * filesystem. The sealed whole-process child installs the supervisor-
 * forwarding writer here before any settings write can run.
 */
export function setUserSettingsFileWriter(
  writer: UserSettingsFileWriter
): void {
  userSettingsFileWriter = writer;
}

/**
 * Test-only helper restoring the local filesystem writer. Module state
 * survives across suites in one worker, so a suite that installs a writer
 * must restore the default in afterEach.
 */
export function _resetUserSettingsFileWriterForTests(): void {
  userSettingsFileWriter = applyUserSettingsFileWrite;
}

/**
 * Commits a user-level trusted file through the installed writer. The
 * supervisor calls this with the frame it validated, so in a sealed
 * intermediate supervisor (a Task subagent's parent) the commit climbs to
 * the unsandboxed root.
 */
export function writeUserSettingsFile(
  write: UserSettingsFileWrite
): Promise<void> {
  return userSettingsFileWriter(write);
}

/**
 * Atomically commits one settings file. User-level trusted files go through
 * the installed writer; everything else is written in place.
 */
export async function writeSettingsFile(
  filePath: string,
  content: string
): Promise<void> {
  const write = toUserSettingsFileWrite(filePath, content);
  if (write) {
    await writeUserSettingsFile(write);
    return;
  }
  commitLocally(filePath, content);
}
