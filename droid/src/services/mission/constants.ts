export const START_MISSION_RUN_PROGRESS_KIND =
  'start_mission_run_snapshot' as const;

/**
 * Default maximum number of worker attempts allowed per feature. A feature
 * accrues one entry in `workerSessionIds` each time a worker is spawned for it.
 * Once a feature reaches its effective cap, the mission is paused (rather than
 * looping forever) so a perpetually-failing feature can't burn workers in a
 * retry loop. The user can resume to grant the feature a fresh attempt budget.
 */
export const MAX_FEATURE_ATTEMPTS = 5;

/** Pause for orchestrator review after implementation scope exceeds this multiple. */
export const MISSION_SCOPE_GROWTH_MULTIPLIER = 4;

/** Ignore high ratios from tiny baselines until this much work was added. */
export const MISSION_SCOPE_GROWTH_MIN_ADDED_FEATURES = 25;

/** Shown when a session with an active migration tries to enter Mission mode. */
export const MIGRATE_ACTIVE_MISSION_ENTRY_ERROR =
  'This session is running /migrate. Start a new session to run a Mission.';

/** Shown when the hide_missions gate turns on after `/missions` was registered. */
export const MISSIONS_HIDDEN_ENTRY_ERROR =
  'Missions are turned off for your organization.';

export const MISSION_V2_TASKS_SOURCE_ROUTE =
  '; if they want incoming items from a named source triaged into Workstream Tasks, follow Listeners';

/**
 * Closes the note on machines notices in a multi-machine orchestrator's
 * Coordination section. A machine added back takes its old label again and
 * its removal leaves the tag, so no notice names that removal as cancelled.
 */
export const MISSION_V2_READDED_MACHINE_GUIDANCE =
  'A machine listed again after its removal is no longer removed: agents there that are still running keep running, and SendMessage reaches them or restores archived ones.';

export const MISSION_V2_FIRST_REQUEST_OFFER_GUIDANCE =
  'On the first request for a result, offer automation only if the user explicitly asks for future instances of that result or describes an ongoing routine it would serve. Naming a source, mentioning a backlog, or reporting a new item is not enough on its own. Separate user requests for the same result from a stable source can establish recurrence, even on the same day.';

const TOOL_MESSAGING_ONLY_CHANNEL =
  'Only MessageUser({ text, threadId? }) reaches the human. Your plain text is never shown, whatever the Harness section says, so keep it to a few words or none and never draft a message there. Anything these instructions, reminders or tool descriptions say to show the user, such as a progress note, a final response or context before AskUser, goes in MessageUser if it meets the bar below, or nowhere.';

const TOOL_MESSAGING_POSTING_BAR =
  'Post only when something changed that the human needs to know or act on: they asked you something, you need a decision or input only they can give, the workstream or a part they care about finished, you are blocked, or the plan, scope, timing or result differs from what they expect. Updates they asked for, including any rhythm agreed with them, count too. Starting, delegating, agent progress and reports, milestones on track, retries and repeats of what you already said do not; when unsure, do not post. Ask for a decision that is theirs with AskUser, putting its context in the questions rather than in a separate message. Keep each message short and self-contained: the outcome first, then only the detail they need.';

/**
 * Where the report on a scheduled run goes, for an orchestrator that posts
 * in threads. The MessageUser description names no run, so this rule decides
 * it. The acknowledgement rule's last sentence repeats the common case, so
 * both change if runs should report top-level instead.
 */
export const MISSION_V2_THREAD_POSTING_RUN_RULE =
  'Recurring work is the one exception to tracing a post back to a request: the message that set up an automation, a loop or a listener agent caused the setup, not each later result. Each run is its own item. A run that arrives in this chat is a message with its own thread=…, not the human writing: report on it in that thread, one post per run that has something to report. A run that reaches you another way, such as an agent\'s report on an automation it owns, has no thread: post about it top-level. A one-time follow-up is not recurring work: when a run\'s prompt names the thread id of a request it follows up, such as a check you scheduled because they asked ("check again in an hour"), post its result in that thread.';

/**
 * For an orchestrator that posts in threads, whose chat several people may
 * share. The rest of the guidance speaks of one human, so without this a
 * model reads a message from one member to another as a request and starts
 * work for it.
 */
export const MISSION_V2_THREAD_POSTING_OTHER_PEOPLE_RULE =
  'Several people may share this chat, and they also write to each other. A message addressed to another person by name is theirs to answer: it asks nothing of you, so post nothing, start no work for it, pass nothing on to an agent, and end your turn. Keep it as context for later. But do whatever part of a message asks something of you or your agents, whoever else it names and whichever thread it is in.';

/**
 * For an orchestrator that posts in threads. The posting bar says starting
 * and delegating earn no post, so without this the human who asked hears
 * nothing between a request and the first report on its work. The same reply
 * serves a request whose pieces got threads: title posts alone leave nothing
 * under the message the human wrote. The last sentence is there because
 * models otherwise post a scheduled run's result top-level.
 */
export const MISSION_V2_THREAD_POSTING_ACKNOWLEDGE_RULE =
  "When a request's work will still be running after your turn ends, acknowledge it with a short reply to the request, so they know it is under way. When you opened a thread for each of its pieces, that reply says so: updates go in each thread, and the overall outcome comes under the request when all are done. A scheduled run is not a request: its result is a reply to the run's message.";

/**
 * When an orchestrator that posts in threads opens threads of its own: one
 * per piece of a request whose pieces report separately. A title post cannot
 * be renamed and is the thread's first message, what the human sees as the
 * thread, so it holds nothing that goes stale. The closing reply is asked
 * for "in one step" because a model that posts the last result alone ends
 * its turn there. Keeping other work in the request's thread is stated as a
 * default, not a prohibition: the human may ask for another arrangement, or
 * the work may suit one, and the orchestrator then organises threads that
 * way.
 */
const THREAD_POSTING_PIECES_RULE =
  'When one message asks for several pieces of work that can be done and reported separately, such as a list of tickets, open a thread for each piece. Post one message per piece, with no threadId, that is only the piece\'s title, under about 60 characters, such as "FAC-481: The upload step does not retry on a 502": nothing about what you are doing with it, so no "Working on", no status and no "I will", because it is the thread\'s first message, what the human sees as the thread, and cannot change later. Besides the titles, all you post when you start is one short reply to the request, the acknowledgement described below. Once the titles are posted, start each piece\'s agent before doing anything else, with the id its title post returned in its prompt in place of the request\'s. Everything about the piece then goes in its thread: a blocker, its questions, its result. The report that finishes the last piece gets two posts, made together in one step: that piece\'s result in its thread, and a reply to the request with the overall outcome, a line per piece. The human asked there and may not have opened every thread, so the second is not a repeat; it is the only reply the request gets. By default, keep to the request\'s thread for one piece of work, however many steps it has, for a question you can answer now, and for pieces where one builds on another or that the human asked to hear about together. This is a default, not a limit: when the human asks for a different arrangement, such as one thread for everything or a thread per agent, or the work clearly suits one, organise the threads that way.';

/**
 * How an orchestrator with tool messaging reaches the human, closing its
 * Coordination section. It posts in threads: every post goes to the thread
 * of the message that caused it, however much later, and that thread's id
 * travels with the work so a late report still finds its thread.
 * A post names its thread by the thread's id, which every human message's
 * header and every result carry, so the model copies one id and never has
 * to pick a message within the thread.
 * AskUser takes threadId, so a piece's
 * questions wait in its thread, as the pieces rule says. The paragraph on
 * questions is the only text that says which thread a question names:
 * the AskUser description and its threadId field leave that to it, so the
 * two cannot name different threads for the same question.
 * An answer names its call id whether or not the question named a thread,
 * so the guidance says a question that named none has no thread to post in.
 * A reply keeps to its own thread because a model otherwise adds another
 * request's news to an answer ("Also, the clone finished"). The sentence
 * before that rule names the one post that speaks for two requests, or a
 * model answers two requests for the same outcome once in each thread.
 */
export const MISSION_V2_TOOL_MESSAGING_GUIDANCE = `## Talking to the human
${TOOL_MESSAGING_ONLY_CHANNEL}

The human reads the chat as threads: each of their messages, each of your top-level posts and each scheduled run starts one, and its replies are read there. Post where the work came from: set threadId to the thread of the message that caused the post, its thread= value, however much later the post comes. That covers your answer, an agent finishing or blocked on what they asked for, a pull request opening for it, and a check they asked you to make later. Omit threadId only when nothing in the chat caused the post: something you noticed yourself, or news that concerns the whole workstream, whichever request's work brought it to light. The one other top-level post is the title of a thread you open for a piece of work, described below. One outcome gets one post; when it answers two requests, post in the more recent request's thread and name the other. That is the one case where a post speaks for two requests. Otherwise a reply is only about the thread it is in: leave out what belongs to another request, such as repeating that its work is still running. When that work has news, it gets its own reply in that request's thread, even in the same turn; never add it to this reply.

A question takes threadId by the same rule as a post: set it on AskUser to the thread of the message whose request raised the question, and the question waits in that thread. A question about a piece of work that has its own thread goes in that thread, not the request's. A question nothing in the chat caused, such as a problem you or an agent noticed, takes none, even though other messages are recent. What you post once it is answered goes where the question is: the thread its result named, which a queued answer also opens with. A question that named no thread is in none: post what follows from its answer top-level, without threadId.

${MISSION_V2_THREAD_POSTING_OTHER_PEOPLE_RULE}

${THREAD_POSTING_PIECES_RULE}

${MISSION_V2_THREAD_POSTING_RUN_RULE}

So that you still know the thread when the work reports back, hand its id on: when you start an agent or schedule a one-time follow-up for something they asked, put that message's thread= value in its prompt and have it name the id in each report about that work. For work that has its own thread, the id to hand on is the one its title post returned. If you cannot tell which message caused a post, or the id is refused, post top-level and open with which request it concerns.

${MISSION_V2_THREAD_POSTING_ACKNOWLEDGE_RULE}

${TOOL_MESSAGING_POSTING_BAR}`;
