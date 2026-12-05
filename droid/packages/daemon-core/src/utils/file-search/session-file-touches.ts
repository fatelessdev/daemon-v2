import * as path from 'path';

import { isFileEditToolName } from '@factory/utils/messages';

import {
  hasParentSegment,
  realpathThroughAncestors,
} from '../../server/handlers/canonical-path-safety';
import {
  positionOfMessage,
  readSessionIndex,
} from '../../server/handlers/session-messages-page';

import type { SessionFileTouches } from './types';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

const NO_TOUCHES: SessionFileTouches = {
  messageWrittenAt: undefined,
  reached: new Set(),
  failed: new Set(),
  removed: new Map(),
  unsettled: new Set(),
};

/** The later of a message's timestamps; a record without a readable one has none. */
function getWrittenAt(message: FactoryDroidMessage): number | undefined {
  const times = [message.createdAt, message.updatedAt].filter(Number.isFinite);
  return times.length > 0 ? Math.max(...times) : undefined;
}

/** The tool call a touched path came from. */
interface TouchingCall {
  toolUseId: string;
  toolName: string | undefined;
}

/**
 * The absolute path a settled touched path names, or undefined when it
 * names no one entry. Create, Edit, and ApplyPatch `path.resolve` a path
 * before writing, so theirs pin lexically, as does any spelling without a
 * `..` segment. A Read opens its path as written, so the kernel resolves a
 * `..` after any symlink before it, and only the kernel can say where that
 * went (`path.resolve` and `fs.realpathSync` collapse `..` lexically
 * first). That is asked once per call through `pinnedPaths`, near the
 * call's time: a symlink retargeted later sends a later call with the same
 * spelling elsewhere. Failing to place one says only that a component is
 * missing now, so a failure is asked again on the next request.
 */
async function pinTouchedPath(
  pinnedPaths: Map<string, Promise<string | undefined>>,
  cwd: string,
  call: TouchingCall,
  filePath: string
): Promise<string | undefined> {
  if (isFileEditToolName(call.toolName) || !hasParentSegment(filePath)) {
    return path.resolve(cwd, filePath);
  }
  const rawPath = path.isAbsolute(filePath)
    ? filePath
    : `${cwd}${path.sep}${filePath}`;
  const key = `${call.toolUseId}\0${rawPath}`;
  let pinned = pinnedPaths.get(key);
  if (pinned === undefined) {
    pinned = realpathThroughAncestors(rawPath).then((realPath) => {
      if (realPath !== undefined && !hasParentSegment(realPath)) {
        return realPath;
      }
      pinnedPaths.delete(key);
      return undefined;
    });
    pinnedPaths.set(key, pinned);
  }
  return await pinned;
}

/**
 * The files named by the tool calls in `messageId`'s own record and every
 * older one in the normalized transcript; a newer record's calls never count,
 * though it may hold the result of a counted call. A message the transcript
 * has not persisted yet is newer than everything in it, so every record
 * counts; a session with no transcript at all has touched nothing. The
 * message's own write time comes along, read from the same record.
 */
export async function readSessionFileTouches(params: {
  sessionId: string;
  sessionPath: string | undefined;
  messageId: string;
  cwd: string;
}): Promise<SessionFileTouches> {
  const { sessionId, sessionPath, messageId, cwd } = params;
  if (sessionPath === undefined) return NO_TOUCHES;
  const session = await readSessionIndex({ sessionId, sessionPath });
  if (session === undefined) return NO_TOUCHES;
  const { index } = session;
  const { entries } = session.history;
  const messagePosition = positionOfMessage(session.history, messageId) ?? -1;
  const message = entries[messagePosition]?.record.stub;
  const unanswered = new Set<string>();
  const reached = new Set<string>();
  const failed = new Set<string>();
  const removed = new Map<string, string | undefined>();
  const unsettled = new Set<string>();
  // Both lists run newest first: a touch's age counts the results from the
  // newest one back to its own.
  const settled: Array<{
    call: TouchingCall;
    filePath: string;
    into: Set<string>;
    age: number;
  }> = [];
  const removals: Array<{
    call: TouchingCall;
    source: string;
    destination: string | undefined;
    age: number;
  }> = [];
  // Entries are newest first, so the message's own record and the older ones
  // sit at or after its position.
  for (const { record } of entries.slice(Math.max(messagePosition, 0))) {
    for (const id of record.touches.calls) unanswered.add(id);
  }
  let resultAge = 0;
  for (const { record } of entries) {
    for (const result of [...record.touches.results].reverse()) {
      if (!unanswered.delete(result.toolUseId)) continue;
      resultAge += 1;
      const age = resultAge;
      const call: TouchingCall = {
        toolUseId: result.toolUseId,
        toolName: index.toolCalls.get(result.toolUseId)?.name,
      };
      for (const filePath of result.reached) {
        settled.push({ call, filePath, into: reached, age });
      }
      for (const filePath of result.failed) {
        settled.push({ call, filePath, into: failed, age });
      }
      for (const [source, destination] of result.removed) {
        removals.push({ call, source, destination, age });
      }
    }
  }
  for (const id of unanswered) {
    for (const filePath of index.toolCalls.get(id)?.paths ?? []) {
      unsettled.add(path.resolve(cwd, filePath));
    }
  }
  const pin = (call: TouchingCall, filePath: string) =>
    pinTouchedPath(index.pinnedPaths, cwd, call, filePath);
  const [pinnedSettled, pinnedRemovals] = await Promise.all([
    Promise.all(
      settled.map(async (touch) => ({
        ...touch,
        pinned: await pin(touch.call, touch.filePath),
      }))
    ),
    // A move's destination is also reached, so one that cannot be placed
    // is unsettled through that; its source then stands alone.
    Promise.all(
      removals.map(async (removal) => {
        const [pinnedSource, pinnedDestination] = await Promise.all([
          pin(removal.call, removal.source),
          removal.destination === undefined
            ? undefined
            : pin(removal.call, removal.destination),
        ]);
        return { ...removal, pinnedSource, pinnedDestination };
      })
    ),
  ]);
  const latestReachAge = new Map<string, number>();
  for (const { filePath, into, age, pinned } of pinnedSettled) {
    if (pinned === undefined) {
      unsettled.add(path.resolve(cwd, filePath));
      continue;
    }
    into.add(pinned);
    if (into === reached && !latestReachAge.has(pinned)) {
      latestReachAge.set(pinned, age);
    }
  }
  // A path's first removal here is its latest. A call that reached the path
  // after it found a file put back there, not the one that left.
  for (const removal of pinnedRemovals) {
    const { source, pinnedSource, pinnedDestination } = removal;
    if (pinnedSource === undefined) {
      unsettled.add(path.resolve(cwd, source));
      continue;
    }
    const reachedAge = latestReachAge.get(pinnedSource);
    if (
      removed.has(pinnedSource) ||
      (reachedAge !== undefined && reachedAge <= removal.age)
    ) {
      continue;
    }
    removed.set(pinnedSource, pinnedDestination);
  }
  return {
    messageWrittenAt: message && getWrittenAt(message),
    reached,
    failed,
    removed,
    unsettled,
  };
}
