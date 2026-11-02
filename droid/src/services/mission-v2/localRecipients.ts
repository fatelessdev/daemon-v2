import { AsyncResource } from 'node:async_hooks';

import type { MessageSender } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Takes a mission message for a session this process runs itself: a `droid
 * exec` runner's own session, the way Daemon drives Droid. Resolves once the
 * message is queued, as the daemon's AddUserMessage does.
 */
export type LocalMissionRecipient = (message: {
  text: string;
  sender: MessageSender;
}) => Promise<void>;

const recipients = new Map<string, LocalMissionRecipient>();

/**
 * Registers the live host of `sessionId` in this process; returns the
 * unregister. Without it a message to an exec-hosted lead goes through the
 * process's daemon core, which loads a second copy of the session from disk
 * and runs the turn there: the exec client never sees it, and two hosts
 * write one transcript. Background Task completions avoid the same trap
 * with `registerLocalSessionTurnHost`.
 */
export function registerLocalMissionRecipient(
  sessionId: string,
  recipient: LocalMissionRecipient
): () => void {
  // Bound to the host's async context, as `registerLocalSessionTurnHost`
  // binds its hosts: the sender calls this from its own agent's scope, where
  // the session in scope is the sender's, not the recipient's.
  const bound: LocalMissionRecipient = AsyncResource.bind(recipient);
  recipients.set(sessionId, bound);
  return () => {
    if (recipients.get(sessionId) === bound) {
      recipients.delete(sessionId);
    }
  };
}

/** The live in-process host of `sessionId`, if this process runs it. */
export function getLocalMissionRecipient(
  sessionId: string
): LocalMissionRecipient | undefined {
  return recipients.get(sessionId);
}
