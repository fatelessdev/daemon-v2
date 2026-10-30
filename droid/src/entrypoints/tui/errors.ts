/**
 * Why a session resumed at launch on another machine didn't open, as its
 * message for the terminal. Its cause is the error behind it, a timeout
 * error at the deadline.
 */
export class RemoteResumeError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = 'RemoteResumeError';
    Object.setPrototypeOf(this, RemoteResumeError.prototype);
  }
}
