/**
 * How long a refusing process stays up for its client, from the refusal to
 * stdout taking the answer to the client's first request: a peer that holds
 * stdin open without sending one, or never reads the answer, would otherwise
 * keep it alive.
 */
export const REFUSE_FIRST_REQUEST_TIMEOUT_MS = 5_000;
