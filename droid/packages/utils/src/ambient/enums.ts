export enum AmbientVerdict {
  Respond = 'respond',
  Silent = 'silent',
}

/**
 * What is being decided: a reply in a conversation Droid is in, or a
 * top-level message nobody tagged Droid in (proactive).
 */
export enum AmbientDecisionKind {
  Thread = 'thread',
  Proactive = 'proactive',
}

/** Whether the votes on an answer Droid asked for feedback on could be read. */
export enum AmbientFeedbackState {
  Read = 'read',
  /** The answer is gone. */
  Deleted = 'deleted',
  /** The surface refused or failed the read. */
  Unreadable = 'unreadable',
}

export enum AmbientDecisionSource {
  Rule = 'rule',
  Model = 'model',
  /** The model step failed, so the surface's current behavior applies. */
  Fallback = 'fallback',
}

export enum AmbientReason {
  SurfaceOff = 'surface_off',
  Mentioned = 'mentioned',
  NotInThread = 'not_in_thread',
  Idle = 'idle',
  FromDroid = 'from_droid',
  /** Workstream: the agent's notice that its turn failed. */
  AgentTurnFailed = 'agent_turn_failed',
  /** Workstream: the agent list could not be read. */
  RosterUnavailable = 'roster_unavailable',
  /** Workstream: no other agent is working, so nothing else would wake the orchestrator. */
  NoAgentsWorking = 'no_agents_working',
  /** Workstream: a deferred message has waited as long as it may. */
  DeferralDeadline = 'deferral_deadline',
  /** Workstream: as many messages are deferred as may be. */
  DeferralCap = 'deferral_cap',
  /** Workstream: the same agent's identical message is already deferred. */
  Duplicate = 'duplicate',
  /** Workstream: the model read the message as a finished result, which always wakes. */
  DoneResult = 'done_result',
  /** Workstream: the model judged the orchestrator needs to act now. */
  ModelWake = 'model_wake',
  /** Workstream: the model judged the message can wait for the next turn. */
  ModelDefer = 'model_defer',
  FromBot = 'from_bot',
  MentionsOthers = 'mentions_others',
  TooShort = 'too_short',
  Stale = 'stale',
  ModelForDroid = 'model_for_droid',
  ModelNotForDroid = 'model_not_for_droid',
  /** Proactive: an open question Droid can answer. */
  ModelCanAnswer = 'model_can_answer',
  /** Proactive: not an open question or request for information. */
  ModelNotQuestion = 'model_not_question',
  /** Proactive: an open question Droid cannot answer from what it can reach. */
  ModelCannotAnswer = 'model_cannot_answer',
  ModelTimeout = 'model_timeout',
  ModelError = 'model_error',
  ModelRefusal = 'model_refusal',
  ModelMalformed = 'model_malformed',
  ModelUnavailable = 'model_unavailable',
}

/** What an agent's message to the orchestrator mainly reports, as the model reads it. */
export enum WorkstreamMessageKind {
  Progress = 'progress',
  Done = 'done',
  Question = 'question',
  Blocker = 'blocker',
  Error = 'error',
  Other = 'other',
}

/** Who wrote a message in an orchestrator's conversation. */
export enum WorkstreamSpeaker {
  Person = 'person',
  Agent = 'agent',
  Orchestrator = 'orchestrator',
}

export enum AmbientParticipantKind {
  Person = 'person',
  Bot = 'bot',
  Droid = 'droid',
}
