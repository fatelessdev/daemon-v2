export const SESSION_TAG_MISSION_ORCHESTRATOR = 'mission-orchestrator';
export const SESSION_TAG_MISSION_WORKER = 'mission-worker';
export const MISSION_SESSION_TAG = 'mission-session';
/** Wizard-derived machine label; it is the `target` value the orchestrator's model uses. */
export const MISSION_MACHINE_LABEL_MAX_LENGTH = 40;
export const MISSION_MACHINE_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;
/** Repos, resources and purpose of a machine, written by the user in the wizard. */
export const MISSION_MACHINE_DESCRIPTION_MAX_LENGTH = 2000;
/**
 * Reserved `target` label for the machine the orchestrator itself runs on.
 * That machine is never listed in the tag's `machines`, so the model needs a
 * fixed name to address it once another machine is the default target.
 * Derived labels that would equal it (ignoring case) get a numeric suffix.
 */
export const MISSION_ORCHESTRATOR_MACHINE_LABEL = 'orchestrator';
/**
 * Names of the Computers a Missions 2.0 run provisions from a template:
 * `mission-<sessionId>` for the orchestrator (the wizard) and
 * `mission-agent-<sessionId>` for an agent (the CLI); both ids are UUIDs.
 * Exact UUID forms, so a user's own `mission-control` machine never matches.
 * Only the one-time unlisting migration identifies mission Computers by name;
 * the idle Computer GC keeps an orchestrator by its `keepWhenIdle` field.
 */
export const MISSION_ORCHESTRATOR_COMPUTER_NAME_PATTERN =
  /^mission-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MISSION_AGENT_COMPUTER_NAME_PATTERN =
  /^mission-agent-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SESSION_TAG_SUBAGENT = 'subagent';
/** Every `droid exec` session, so automation stays out of the normal list. */
export const SESSION_TAG_EXEC = 'exec';
/**
 * Per-session app notification policy. `metadata.policy: 'silent'` suppresses
 * automatic sounds, native notifications, and unread badges, not session events.
 * Missing or unrecognized policies preserve the user's notification preferences.
 */
export const SESSION_TAG_NOTIFICATION_POLICY = 'notification-policy';
export const SESSION_TAG_BTW_FORK = 'btw-fork';
/**
 * A session kept out of cloud session sync and Local Signals: no remote
 * create, and no message, settings, title, artifact, status, archive or Local
 * Signals uploads. Model requests still go wherever the user's model and
 * runtime configuration send them. Unlike a `btw-fork` it is an ordinary,
 * listed session the user can resume.
 */
export const SESSION_TAG_LOCAL_ONLY = 'local-only';
export const SESSION_TAG_AUTOMATION = 'automation';
/**
 * Stamped by the backend on a session it starts on one of an Environment's
 * unlisted Computers. `metadata.environmentId` names that Environment, so
 * clients still group the session under it once the Computer is deleted or
 * when the viewer's Computers list leaves the Computer out.
 */
export const SESSION_TAG_SANDBOX_ENVIRONMENT = 'sandbox-environment';
export const SESSION_TAG_REMOTE_DELEGATIONS = 'remote-delegations';
/**
 * Marks a session started from an Agent Readiness signal's Remediate action.
 * `metadata.repoUrl` and `metadata.criterionId` name the signal and
 * `metadata.reportId` the report it was read from. Clients find a signal's
 * sessions by this tag on both local daemons and the backend, because the
 * remote launch path cannot set a readiness `sessionSource`.
 */
export const SESSION_TAG_READINESS_REMEDIATION = 'readiness-remediation';
export const SESSION_TAG_SOFTWARE_FACTORY_WORKSTREAM_CREATION =
  'software-factory-workstream-creation';
export const SESSION_TAG_SOFTWARE_FACTORY_TEAM_CREATION =
  'software-factory-team-creation';
export const SESSION_TAG_SOFTWARE_FACTORY_WORKER = 'software-factory-worker';
/** Task skill context only; does not confer a creation role or worker identity. */
export const SESSION_TAG_SOFTWARE_FACTORY_SUBAGENT =
  'software-factory-subagent';
/**
 * Stamped on every Task subagent under a Missions v2 session, at any depth, so
 * the whole Task tree stays on the computer of the mission session that
 * started it. Confers no mission role.
 */
export const SESSION_TAG_MISSION_V2_SUBAGENT = 'mission-v2-subagent';
/**
 * Stamped alongside `software-factory-worker` when the pool dispatches a
 * skills-template regeneration rather than a change. It exists because that
 * session has to re-run the builtin creation skill, which is otherwise offered
 * only to the interactive creation session; the worker tag it carries beside
 * this one is what keeps it grouped, filtered, and attributed like every other
 * worker run.
 */
export const SESSION_TAG_SOFTWARE_FACTORY_SKILLS_REGENERATION =
  'software-factory-skills-regeneration';
export const SESSION_TAG_SOFTWARE_FACTORY_REVIEW = 'software-factory-review';
export const SESSION_TAG_SOFTWARE_FACTORY_MANAGEMENT =
  'software-factory-management';
export const SESSION_TAG_SOFTWARE_FACTORY_AUTOMATION =
  'software-factory-automation';
export const SESSION_TAG_SOFTWARE_FACTORY_CHAT = 'software-factory-chat';
/** Routes a session launched from "Create dataset" to the dataset-create skill. */
export const SESSION_TAG_DATASET_CREATION = 'dataset-creation';
/**
 * Routes a session launched from "New version" to the dataset-update skill.
 * `metadata.baseReference` is the `factory:<name>@<version>` it builds on.
 */
export const SESSION_TAG_DATASET_UPDATE = 'dataset-update';
/**
 * Stamped by the evals harness on the `droid exec` session that attempts an
 * evaluation task. The value is duplicated as `EVAL_SESSION_TAG` in
 * `evals/packages/evals-core/src/factory_harness_common/droid_settings.py`.
 */
export const SESSION_TAG_EVALUATION_TRIAL = 'evaluation-trial';
/** Supplies pull request context to a review chat session. */
export const SESSION_TAG_PULL_REQUEST_REVIEW = 'pull-request-review';
/** Identifies sessions launched by the CI pull request risk judge. */
export const SESSION_TAG_RISK_ASSESSMENT = 'riskAssessment';
/**
 * Marks a session that runs a code or security review. droid-action stamps
 * it on every `droid exec` of its review pipeline, with the pass, platform
 * and pull request in `metadata`. The builtin review skills add it the first
 * time one of them runs, with `metadata.source` of
 * `CODE_REVIEW_SOURCE_BUILTIN_SKILL` and `metadata.skill` naming the skill,
 * so a review run outside droid-action is attributed as one without reading
 * the session's messages. A tag already on the session is kept as is.
 */
export const SESSION_TAG_CODE_REVIEW = 'code-review';
export const CODE_REVIEW_SOURCE_BUILTIN_SKILL = 'builtin-skill';

/**
 * Prefix of the original deterministic Software Factory chat session id seed,
 * `${prefix}${organizationId}:${userId}`, hashed with `uuidv5(seed, uuidv5.URL)`
 * by both the frontend (to open the chat) and the backend (to recognize the
 * caller's own chat without a session lookup). Kept here so the two sides
 * cannot drift. Clearing chat adds a nonce to the seed and stores the new
 * session id in the user's organization profile.
 */
export const SOFTWARE_FACTORY_CHAT_SESSION_ID_SEED_PREFIX = 'sf-chat:';

/**
 * Every Software Factory chat session id is a UUID v5: the deterministic id
 * above and every cleared-chat id are both `uuidv5` outputs. The backend
 * resolves connector requests to the chat's delegation service account only
 * for ids matching this pattern, so a client may share caller-identity
 * connector state only across session ids that do not match it.
 */
export const SOFTWARE_FACTORY_CHAT_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Stamped alongside `remote-delegations` when the backend spine enrolls a
 * delegation in the lifecycle-events pipeline. Metadata carries the
 * delegation `surface` and `delegationId`, which the daemon echoes on every
 * `POST /api/remote-delegations/events` envelope so the backend can resolve
 * the delegationState record without a session doc. Write-once at creation;
 * the daemon posts lifecycle events for tagged sessions independently of the
 * org's cloud-session-sync setting.
 */
export const SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE =
  'remoteDelegationLifecycle';
