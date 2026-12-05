import fs from 'node:fs';
import path from 'node:path';

import { ProtocolError, TimeoutError } from '@factory/droid-sdk';
import { DaemonSessionEventAdmission } from '@factory/droid-sdk-core/protocol/daemon';
import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import {
  mayContainJsonString,
  mergeAgentTurnOutcomeRecord,
  openTranscriptForRead,
  parseTranscriptMessageRecord,
  parseTranscriptRecord,
  readSessionOrganizationIdFromHandle,
  SessionPathReadError,
  SessionTranscriptDeadlineError,
  visitTranscriptRecordBuffersReverseFromHandle,
} from '@factory/runtime/session-paths';
import { projectTranscriptMessageRecord } from '@factory/runtime/session-paths/turn';
import { isErrnoException } from '@factory/utils/errors';
import { isUnsupportedDirectoryFsyncErrno } from '@factory/utils/errors/errorCode';
import { isSessionTurnUserMessage } from '@factory/utils/session';

import type { AdmissibleSessionEvent } from './types';
import type { DroidClient } from '@factory/droid-sdk';
import type { DecidedSessionEventAdmission } from '@factory/droid-sdk-core/protocol/daemon';
import type { AgentTurnOutcomeRecord } from '@factory/runtime/session-paths';

/**
 * How long one read of a transcript may take, from before the file is
 * looked up. A read that runs out throws, so it is never taken for a
 * transcript that holds nothing and never opens the session. This bounds
 * the daemon's own work; the daemon cannot see how long its caller still
 * waits.
 */
const READ_DEADLINE_MS = 5_000;

/**
 * Flushes a directory, so the entries that name its files outlast a power
 * loss. Best effort where the platform cannot open or flush a directory.
 */
async function flushDirectory(directory: string): Promise<void> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(directory, fs.constants.O_RDONLY);
    await handle.sync();
  } catch (error) {
    if (isUnsupportedDirectoryFsyncErrno(error)) return;
    throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * Reads what the transcript holds under a message id: the prompt row with
 * that id, else a turn receipt for it. Newest first, since a row just taken
 * sits at the tail, and back to the start of the file when nothing decides
 * sooner. Nothing is remembered from one read to the next, so an answer is
 * about the file the session path names when the read opens it.
 *
 * `Recorded` is a row that opens a turn and whose text is the message's
 * text, which is all a worker stores of a text prompt; any other row under
 * the id is a `Conflict`. A row or receipt under the id that cannot be read
 * is no answer, and no sign that the transcript holds nothing either: the
 * read throws, as the transcript's own reader does for a damaged receipt,
 * unless a row under the id that can be read decides instead.
 *
 * An answer is given only to a caller who may see the file it was read
 * from, as that file's own summary names its organization: a claim puts
 * another file in the transcript's place, so the summary checked is read
 * through the handle the answer was read through.
 *
 * An answer is flushed to disk before it is returned, through the handle it
 * was read from, so the file flushed is the file read. The session appends
 * its prompt rows without flushing them, so one read back here may exist
 * only in the page cache, where a power loss would take it after it was
 * answered. A retitle or a claim takes the transcript's place with a flushed
 * copy of every row and never rewrites the file in place, so the row read
 * is on disk in whichever file the path names after the flush. The
 * transcript's directory is flushed after the file, so the entry that names
 * the file is on disk with it: a row flushed into a file a power loss
 * leaves unnamed is as lost as one never flushed.
 */
async function readTranscriptAdmission(
  sessionPath: string | null,
  { messageId, text }: AdmissibleSessionEvent,
  deadlineAtMs: number,
  assertVisible: (organizationId: string | undefined) => Promise<void>
): Promise<DecidedSessionEventAdmission | undefined> {
  if (sessionPath === null) return undefined;
  let handle: fs.promises.FileHandle;
  try {
    handle = await openTranscriptForRead(sessionPath, { flushable: true });
  } catch (error) {
    // A transcript that has not been written yet holds nothing.
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    // The id as JSON writes it, so most records are refused from their bytes.
    const quotedId = Buffer.from(JSON.stringify(messageId));
    let admission: DecidedSessionEventAdmission | undefined;
    let holdsDamagedRecord = false;
    // The receipts under the id, folded by the rule of the transcript's own
    // reader: one that cannot be read, or two that differ, close nothing.
    // A row under the id decides before any receipt does, so the fold's
    // error is held until the scan ends without one.
    let receipt: AgentTurnOutcomeRecord | SessionPathReadError | undefined;
    await visitTranscriptRecordBuffersReverseFromHandle(
      handle,
      (record, { terminated }) => {
        if (!mayContainJsonString(record, quotedId)) return;
        const value = parseTranscriptRecord(record);
        if (value === undefined) {
          // Only a damaged line that spells the id is taken to be under it:
          // any other may have been any record.
          holdsDamagedRecord ||= terminated && record.includes(quotedId);
          return;
        }
        if (typeof value !== 'object' || value === null || !('type' in value)) {
          return;
        }
        if (
          value.type === 'message' &&
          'id' in value &&
          value.id === messageId
        ) {
          const row = parseTranscriptMessageRecord(value);
          const stored = row && projectTranscriptMessageRecord(row);
          if (!stored) {
            throw new SessionPathReadError(
              'Session message under an admitted id cannot be read'
            );
          }
          const texts = stored.content.flatMap((block) =>
            block.type === MessageContentBlockType.Text ? [block.text] : []
          );
          admission =
            isSessionTurnUserMessage(stored) &&
            texts.length === 1 &&
            texts[0] === text
              ? DaemonSessionEventAdmission.Recorded
              : DaemonSessionEventAdmission.Conflict;
          return false;
        }
        if (
          value.type === 'agent_turn_outcome' &&
          'turnId' in value &&
          value.turnId === messageId
        ) {
          if (receipt instanceof SessionPathReadError) return;
          try {
            receipt = mergeAgentTurnOutcomeRecord(receipt, value);
          } catch (error) {
            if (error instanceof SessionPathReadError) {
              receipt = error;
              return;
            }
            throw error;
          }
        }
      },
      { deadlineAtMs }
    );
    if (admission === undefined) {
      if (holdsDamagedRecord) {
        throw new SessionPathReadError(
          'Session record under an admitted id cannot be read'
        );
      }
      if (receipt instanceof SessionPathReadError) throw receipt;
      if (receipt !== undefined) admission = DaemonSessionEventAdmission.Closed;
    }
    if (admission !== undefined) {
      await assertVisible(await readSessionOrganizationIdFromHandle(handle));
      await handle.sync();
      await flushDirectory(path.dirname(sessionPath));
    }
    return admission;
  } finally {
    await handle.close();
  }
}

/**
 * Answers what a session's transcript on disk holds under an event's id
 * and, when it holds nothing and `handOver` is set, hands the event to the
 * session's worker. The worker's answer decides only between `Taken` and
 * `Unrecorded`: a worker acknowledges an event it has only queued in
 * memory, which a Stop, a close or its exit drops.
 *
 * A transcript that already decides the id is answered without opening the
 * session or sending, so a resend after a lost answer starts nothing. A
 * call without `handOver` only reads. Any other event is sent once, under
 * its id, which the worker admits at most once while it holds it, and the
 * call answers without reading again or waiting for a turn: `Unrecorded`
 * when the worker refuses the event, and `Taken` when it acknowledges it or
 * gives no answer in time. A worker that has not answered may hold the
 * event all the same, and a Stop drops what it holds without spending the
 * id, so a caller told `Unrecorded` would hand the event over again and
 * bring it back after that Stop. Told `Taken`, it only reads from then on.
 *
 * `findTranscript` names the session's transcript by the daemon's session
 * directory rules, or null while it has none. `openSession` connects the
 * session's worker, and its rejection is this call's: what an unknown or
 * unloadable session means is the caller's to say. A transcript that cannot
 * be read rejects the call too, before the session is opened.
 *
 * `assertVisible` is given the organization the file an answer was read
 * from is claimed for, undefined for none, before that answer is returned,
 * and throws when the caller may not see it; its throw is this call's.
 *
 * `assertDeliverable` throws once the session takes no new event, which is
 * also the caller's to say, and its throw is this call's too. It is asked
 * before the session is opened, and again once it is open, in the step that
 * hands the event to the worker's transport: opening can take as long as
 * loading a session does, and the session can stop taking events meanwhile.
 * The transport queues the event and writes it to the worker later, and an
 * event already handed over is not taken back.
 */
export async function admitSessionEvent({
  event,
  handOver,
  findTranscript,
  assertVisible,
  assertDeliverable,
  openSession,
}: {
  event: AdmissibleSessionEvent;
  handOver: boolean;
  findTranscript: () => string | null;
  assertVisible: (organizationId: string | undefined) => Promise<void>;
  assertDeliverable: () => void;
  openSession: () => Promise<DroidClient>;
}): Promise<DaemonSessionEventAdmission> {
  const deadlineAtMs = Date.now() + READ_DEADLINE_MS;
  const decided = await readTranscriptAdmission(
    findTranscript(),
    event,
    deadlineAtMs,
    assertVisible
  );
  if (decided) return decided;
  // A missing or empty transcript is answered by one open or stat that no
  // check of the bound follows, so a miss is held to it here, before it
  // becomes a send.
  if (Date.now() >= deadlineAtMs) throw new SessionTranscriptDeadlineError();
  if (!handOver) return DaemonSessionEventAdmission.Unrecorded;

  assertDeliverable();
  const worker = await openSession();
  // Nothing may be awaited from here to the send, which hands the event to
  // the worker's transport before it first yields. The transport queues it.
  assertDeliverable();
  try {
    await worker.admitSessionEvent(event);
  } catch (error) {
    // A code says an answer arrived, not that the worker refused: the client
    // throws the worker's error answer, and its own rejection of an
    // acknowledgement it could not read, as the same coded ProtocolError.
    logWarn('[Daemon] Session worker did not acknowledge an event', {
      messageId: event.messageId,
      code:
        error instanceof ProtocolError &&
        typeof error.metadata?.code === 'number'
          ? error.metadata.code
          : undefined,
      cause: error,
    });
    return error instanceof TimeoutError
      ? DaemonSessionEventAdmission.Taken
      : DaemonSessionEventAdmission.Unrecorded;
  }
  return DaemonSessionEventAdmission.Taken;
}
