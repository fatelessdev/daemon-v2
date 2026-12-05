export const SESSION_TAG_MISSION_ORCHESTRATOR = 'mission-orchestrator';
export const SESSION_TAG_MISSION_WORKER = 'mission-worker';
export const MISSION_SESSION_TAG = 'mission-session';
/**
 * Names of the Computers a Missions 2.0 run provisions from a template:
 * `mission-<sessionId>` for the orchestrator (the wizard) and
 * `mission-agent-<sessionId>` for an agent (the CLI); both ids are UUIDs.
 * Exact UUID forms, so a user's own `mission-control` machine never matches.
 * Only the one-time unlisting migration identifies mission Computers by name;
 * the idle Computer GC asks Prem whether a live orchestrator runs on one.
 */
export const MISSION_ORCHESTRATOR_COMPUTER_NAME_PATTERN =
  /^mission-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MISSION_AGENT_COMPUTER_NAME_PATTERN =
  /^mission-agent-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Prefix of an agent's Computer name, which ends with the agent's session id. */
export const MISSION_AGENT_COMPUTER_NAME_PREFIX = 'mission-agent-';
export const SESSION_TAG_SUBAGENT = 'subagent';
/** Every `droid exec` session, so automation stays out of the normal list. */
export const SESSION_TAG_EXEC = 'exec';
/**
 * Per-session app notification policy. `metadata.policy: 'silent'` suppresses
 * automatic sounds, native notifications, and unread badges, not session events.
 * Missing or unrecognized policies preserve the user's notification preferences.
 */
export const SESSION_TAG_NOTIFICATION_POLICY = 'notification-policy';
/**
 * Per-session ambient mode override, stamped at creation from the creator's
 * ambient defaults and copied onto workstream agents. `metadata.mode: 'off'`
 * makes Droid answer every message. Missing or unrecognized modes follow the
 * org's `multiplayer_ambient_mode` config; the tag can never turn ambient on.
 */
export const SESSION_TAG_AMBIENT_MODE = 'ambient-mode';
export const SESSION_TAG_BTW_FORK = 'btw-fork';
/**
 * A session kept out of cloud session sync and Local Signals: no remote
 * create, and no message, settings, title, artifact, status, archive or Local
 * Signals uploads. Model requests still go wherever the user's model and
 * runtime configuration send them. Unlike a `btw-fork` it is an ordinary,
 * listed session the user can resume.
 */
export const SESSION_TAG_LOCAL_ONLY = 'local-only';
/**
 * Read-only permission policy: every permission prompt is cancelled instead of
 * forwarded, so no approver can widen what the session may do. Stamped on
 * read-only subagents and on /btw side-chat forks; promoting a side chat
 * removes it together with `btw-fork`.
 */
export const SESSION_TAG_READ_ONLY = 'read-only';
export const SESSION_TAG_AUTOMATION = 'automation';
/**
 * Stamped by the backend on a session it starts on one of an Environment's
 * unlisted Computers. `metadata.environmentId` names that Environment, so
 * clients still group the session under it once the Computer is deleted or
 * when the viewer's Computers list leaves the Computer out.
 */
export const SESSION_TAG_SANDBOX_ENVIRONMENT = 'sandbox-environment';
/** Forks may copy the tag, but metadata.sessionId still names the original setup session. */
export const SESSION_TAG_ENVIRONMENT_SETUP = 'factory-environment-setup';
/**
 * Marks a session that works for an automation run without being the run:
 * a Task subagent or a Mission agent the run spawned, at any depth. The
 * file-tool guard on `memory/` and the memory tools' lookup of the run's
 * own automation treat it as the run named by `metadata.automationId` (and
 * `metadata.automationUuid` when known); `metadata.runSessionId` is the run
 * session it works for. Deliberately not the `automation` tag itself, which would
 * list the session as a run in run history and state backfill.
 */
export const SESSION_TAG_AUTOMATION_RUN_CONTEXT = 'automation-run-context';
export const SESSION_TAG_REMOTE_DELEGATIONS = 'remote-delegations';
/**
 * Marks a session started from an Agent Readiness signal's Remediate action.
 * `metadata.repoUrl` and `metadata.criterionId` name the signal and
 * `metadata.reportId` the report it was read from. Clients find a signal's
 * sessions by this tag on both local daemons and the backend, because the
 * remote launch path cannot set a readiness `sessionSource`.
 */
export const SESSION_TAG_READINESS_REMEDIATION = 'readiness-remediation';
export const SESSION_TAG_SOFTWARE_FACTORY_WORKER = 'software-factory-worker';
/**
 * Stamped on every Task subagent under a Missions v2 session, at any depth, so
 * the whole Task tree gets the workstream guidance, such as its PR-comment
 * rules. Confers no mission role.
 */
export const SESSION_TAG_MISSION_V2_SUBAGENT = 'mission-v2-subagent';
export const SESSION_TAG_SOFTWARE_FACTORY_REVIEW = 'software-factory-review';
export const SESSION_TAG_SOFTWARE_FACTORY_AUTOMATION =
  'software-factory-automation';
/**
 * Marked sessions the retired dataset chat launched from "Create dataset".
 * Nothing stamps it anymore; it stays so those persisted sessions keep their
 * evaluation classification and sidebar label.
 */
export const SESSION_TAG_DATASET_CREATION = 'dataset-creation';
/**
 * Marked sessions the retired dataset chat launched from "New version", with
 * `metadata.baseReference` naming the `factory:<name>@<version>` base.
 * Nothing stamps it anymore; kept for the same reason as
 * `SESSION_TAG_DATASET_CREATION`.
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
