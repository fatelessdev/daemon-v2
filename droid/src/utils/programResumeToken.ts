import { createHash } from 'node:crypto';

/**
 * Custody of the OSC 7577 token the terminal put in this process's startup
 * environment. The token never leaves this module: callers only get the mac
 * of a report body. https://www.superlogical.com/rex/docs/build/program-resume
 */

let token: string | undefined;

/**
 * Moves the token out of the environment into this module, so no child this
 * process starts inherits it. The process entry calls it before anything else.
 */
export function takeProgramResumeToken(): void {
  token = process.env.OSC7577_TOKEN;
  // eslint-disable-next-line no-restricted-syntax -- runs at process entry, before any agent or child exists.
  delete process.env.OSC7577_TOKEN;
}

/** The mac of a report body, or undefined when no token is held. */
export function programResumeMac(body: string): string | undefined {
  return token === undefined
    ? undefined
    : createHash('sha256').update(`${body}:${token}`).digest('hex');
}

/** Forgets the token, so nothing can be reported afterwards. */
export function dropProgramResumeToken(): void {
  token = undefined;
}
