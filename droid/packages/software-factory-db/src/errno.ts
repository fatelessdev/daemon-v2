import { getErrorCode } from '@factory/utils/errors/errorCode';

/**
 * Bun's fetch can send a request on a pooled keep-alive socket the server has
 * already closed. Matching either the code or the message keeps the check
 * independent of how a given Bun build shapes the error.
 */
function isClosedSocketError(error: unknown): boolean {
  return (
    getErrorCode(error) === 'ECONNRESET' ||
    (error instanceof Error &&
      error.message.includes('socket connection was closed unexpectedly'))
  );
}

/**
 * Sends a request a second time, once, when the first attempt failed on a
 * closed socket. The server may still have received the first attempt, so only
 * pass requests that are safe to repeat.
 *
 * The retry asks for a new connection: after an idle stretch the pool can hold
 * several sockets the server already closed, so a second pooled send can fail
 * the same way.
 */
export async function retryOnceOnClosedSocket<T>(
  send: (init: { keepalive?: false }) => Promise<T>
): Promise<T> {
  try {
    return await send({});
  } catch (error) {
    if (isClosedSocketError(error)) return await send({ keepalive: false });
    throw error;
  }
}
