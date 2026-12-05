import { isDeepStrictEqual } from 'node:util';

import { MetaError } from '@factory/logging/errors';

import { SANDBOX_POLICY_FILE_NAMES } from '@/sandbox/constants';
import { UserSettingsFileRequestKind } from '@/sandbox/enums';
import type { ProcessEnv } from '@/sandbox/types';
import {
  getChildControlChannel,
  type WholeProcessControlChannel,
} from '@/sandbox/wholeProcessControlChannel';
import { extractSandboxCandidate } from '@/sandbox/wholeProcessSandboxSettings';
import {
  parseStartupSettingsContent,
  readStartupSettingsFile,
} from '@/utils/startupSettingsFiles';

import type {
  UserSettingsFileWrite,
  UserSettingsFileWriteOutcome,
} from '@factory/runtime/settings';

const USER_SETTINGS_FILE_REQUEST_TIMEOUT_MS = 30_000;

/**
 * The one thing a sealed child may not do to a user settings file the seal
 * reads: change what the next whole-process seal reads from it. The seal
 * treats a malformed file as "no sandbox settings", so unreadable content is
 * a policy change too. Every other key (trusted folders, MCP servers, hook
 * preferences, session defaults, model fallbacks, custom models) is the
 * child's to write.
 */
async function assertSealProjectionUnchanged(
  write: UserSettingsFileWrite,
  currentPath: string
): Promise<void> {
  if (!SANDBOX_POLICY_FILE_NAMES.some((name) => name === write.file)) {
    return;
  }
  const proposed = parseStartupSettingsContent(write.content);
  if (proposed.status !== 'loaded') {
    throw new MetaError(
      'Sealed child proposed an unreadable user settings file',
      { name: write.file }
    );
  }
  const current = await readStartupSettingsFile(currentPath);
  const currentSandbox =
    current.status === 'loaded'
      ? extractSandboxCandidate(current.value)
      : undefined;
  if (
    !isDeepStrictEqual(extractSandboxCandidate(proposed.value), currentSandbox)
  ) {
    throw new MetaError(
      'Sealed child may not change the sandbox policy in user settings',
      { name: write.file }
    );
  }
}

/**
 * Supervisor-side handler for a sealed child's user-level settings commits.
 * settings.json, settings.local.json, hooks.json, and mcp.json sit on the
 * sandbox deny-write floor because the pre-auth seal reads the sandbox policy
 * from the settings files, so the child cannot commit its own trust
 * decisions, hook preferences, MCP edits, or session defaults; it asks the
 * supervisor instead. The frame is validated with the settings package's own
 * write schema for its kind (a file name, never a path) and held to the
 * seal's projection before it is applied through the process-local writer,
 * which in a sealed intermediate supervisor (a Task subagent's parent) is
 * itself the forwarding writer, so the commit climbs to the unsandboxed
 * root. That writer compares a guarded frame's `expected` at the rename, and
 * the outcome rides back as the response payload so the child can rebuild
 * its write. The request arrives over the inherited control fd, which
 * authenticates the child; no MAC is needed. The supervisor is off the
 * child's startup path, so it can afford the settings barrel for the schema.
 */
export async function handleWholeProcessUserSettingsFileRequest(
  kind: `${UserSettingsFileRequestKind}`,
  payload: unknown
): Promise<UserSettingsFileWriteOutcome> {
  const [
    {
      GuardedUserSettingsFileWriteRequestSchema,
      UserSettingsFileWriteRequestSchema,
    },
    { resolveUserSettingsFilePath, writeUserSettingsFile },
  ] = await Promise.all([
    import('@factory/runtime/settings'),
    import('@factory/runtime/settings/user-settings-files'),
  ]);
  const write = (
    kind === UserSettingsFileRequestKind.Guarded
      ? GuardedUserSettingsFileWriteRequestSchema
      : UserSettingsFileWriteRequestSchema
  ).parse(payload);
  await assertSealProjectionUnchanged(
    write,
    resolveUserSettingsFilePath(write.file)
  );
  return await writeUserSettingsFile(write);
}

/** Serves both commit kinds with the one handler; the kind picks the contract. */
export function serveWholeProcessUserSettingsFiles(
  channel: WholeProcessControlChannel
): void {
  for (const kind of Object.values(UserSettingsFileRequestKind)) {
    channel.registerHandler(kind, (payload) =>
      handleWholeProcessUserSettingsFileRequest(kind, payload)
    );
  }
}

/**
 * Routes the sealed child's user-level settings commits to its supervisor
 * over the inherited control fd. Awaited at the seal so no settings write can
 * run before the writer is in place. A refusal propagates to the caller as
 * the write's failure, exactly like a local EROFS would, so the trust prompt
 * and settings UI report it instead of believing the write landed. A write
 * prepared from a snapshot goes out as the guarded kind, so a supervisor
 * anywhere up the chain that predates the precondition refuses it instead of
 * committing it unconditionally.
 */
export async function installWholeProcessUserSettingsBroker(
  env: ProcessEnv
): Promise<void> {
  const channel = getChildControlChannel(env);
  if (!channel) {
    return;
  }
  const { setUserSettingsFileWriter } =
    await import('@factory/runtime/settings/user-settings-files');
  setUserSettingsFileWriter((write) =>
    channel.request<UserSettingsFileWriteOutcome>(
      write.expected === undefined
        ? UserSettingsFileRequestKind.Unguarded
        : UserSettingsFileRequestKind.Guarded,
      write,
      USER_SETTINGS_FILE_REQUEST_TIMEOUT_MS
    )
  );
}
