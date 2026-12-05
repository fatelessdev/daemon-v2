const CHECK_IN_OPENING =
  'This is a one-time check-in, sent because the workstream has been quiet for 24 hours; it is not from the user. Reflect on the work so far, then follow up on threads that deserve more thought or work, such as open questions, agents that may be stuck, unfinished tasks or results worth a closer look, and do what clearly falls within what the user asked for.';

const CHECK_IN_CLOSING =
  "If the workstream went nowhere or nothing is worth the user's time, end your turn without doing anything.";

/**
 * The message a workstream orchestrator receives once the workstream has gone
 * quiet after a human message.
 */
export const CHECK_IN_MESSAGE = `${CHECK_IN_OPENING} End with one short note to the user: what you did and one concrete suggestion. ${CHECK_IN_CLOSING}`;

/**
 * The check-in for an orchestrator whose replies the user does not see, as
 * its session tag sets: it reaches the user only through MessageUser.
 */
export const CHECK_IN_MESSAGE_TOOL_MESSAGING = `${CHECK_IN_OPENING} If something is worth the user's time, send one short note with MessageUser: what you did and one concrete suggestion. ${CHECK_IN_CLOSING}`;

export const CHECK_IN_DELAY_MS = 24 * 60 * 60 * 1000;
