/**
 * Mission Decomposition Prompts
 *
 * Bootstrap prompts for orchestrator and worker sessions in mission decomposition.
 * These are minimal prompts that kick off the built-in skills.
 */

import {
  MISSION_ORCHESTRATOR_MACHINE_LABEL,
  MissionMachineTargetKind,
  MissionV2SessionKind,
} from '@factory/common/session';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import { assertNever } from '@factory/utils/errors';
import { findMissionMachine } from '@factory/utils/mission';

import type { Feature } from '@/services/mission/types';
import {
  MISSION_ORCHESTRATOR_SYSTEM_PROMPT,
  SKILL_NAME_MISSION_WORKER_BASE,
  VALIDATION_SKILL_NAMES,
} from '@/skills/builtin/constants';
import { resolveWebLookupPlaceholders } from '@/skills/builtin/loadBuiltinSkill';

import type {
  MissionMachine,
  MissionV2SessionTagMetadata,
} from '@factory/common/session';
import type { WorkerHandoff } from '@factory/droid-core/tools/definitions';

/**
 * System prompt for orchestrator sessions.
 * Contains the full orchestrator context directly (not as a skill).
 */
export function getOrchestratorSystemPrompt(): string {
  return resolveWebLookupPlaceholders(MISSION_ORCHESTRATOR_SYSTEM_PROMPT);
}

export function getMissionApprovalReminder(missionDir: string): string {
  return `${SYSTEM_REMINDER_START}
The mission has been approved. You must now author mission artifacts in ${missionDir}:
- ${missionDir}/architecture.md
- ${missionDir}/validation-contract.md (derive assertions from the approved outcome; use bounded area/cross-area review where useful)
- ${missionDir}/validation-state.json (initialize with all assertion IDs as "pending")
- ${missionDir}/features.json (each leaf feature has "fulfills" claiming assertion IDs)
- ${missionDir}/AGENTS.md
- ${missionDir}/skills/
- ${missionDir}/services.yaml
- ${missionDir}/init.sh
- ${missionDir}/library/

These artifacts implement the approved plan; their creation does not authorize broader deliverables or stronger assurance requirements. Reviewer suggestions are not user approval. Ask before adopting a material scope change, and preserve explicitly approved rigor.

After these artifacts are authored, call StartMissionRun to begin execution.
${SYSTEM_REMINDER_END}`;
}

function formatWorkerHandoffSummaries(workerHandoffs: WorkerHandoff[]): string {
  if (workerHandoffs.length === 0) {
    return '';
  }

  const summaries = workerHandoffs
    .map(
      (handoff) => `- Feature ID: ${handoff.featureId}
  Result: ${handoff.resultState}
  Implemented: ${handoff.whatWasImplemented}
  Discovered issues: ${handoff.discoveredIssuesCount}
  Unfinished work items: ${handoff.unfinishedWorkCount}
  Handoff file: ${handoff.handoffFile}`
    )
    .join('\n');

  return `\nCompleted features since the last review:
${summaries}\n`;
}

/**
 * System reminder when mission is paused.
 * Tells the orchestrator how to resume execution and, when relevant,
 * provides context about the interrupted worker and in-progress feature.
 */
export function getMissionPausedReminder(
  interruptedWorkerSessionId?: string | null,
  inProgressFeature?: Pick<
    Feature,
    'id' | 'description' | 'milestone' | 'skillName'
  > | null,
  workerHandoffs: WorkerHandoff[] = []
): string {
  const featureContext = inProgressFeature
    ? `\nIn-progress feature when paused:
- ID: ${inProgressFeature.id}
- Description: ${inProgressFeature.description}
- Milestone: ${inProgressFeature.milestone ?? 'none'}
- Skill: ${inProgressFeature.skillName}\n`
    : '';
  const handoffSummaries = formatWorkerHandoffSummaries(workerHandoffs);
  const pausedContext = interruptedWorkerSessionId
    ? `The mission was paused while worker session "${interruptedWorkerSessionId}" was in progress.`
    : 'The mission was paused between workers.';
  const resumeInstructions = interruptedWorkerSessionId
    ? `Calling start_mission_run will resume the current paused worker from where it left off.

IMPORTANT: The resumed worker picks up mid-session with the context it already has; nothing that happened while it was paused (e.g. updates to shared state files) reaches it on its own. If anything needs to be communicated to the current worker, pass messageToWorker to start_mission_run: state it directly and name any files the worker must reread.

Calling start_mission_run with restartFeature=true will discard the paused worker and restart the in-progress feature from scratch with a new worker.

To run a different feature first, insert it at the top of features.json and call start_mission_run. The runner will revert the in-progress feature to pending, run the inserted feature, then later re-run the preempted feature from scratch with a new worker.`
    : `Calling start_mission_run will continue the mission.`;

  return `${SYSTEM_REMINDER_START}
${pausedContext}
${featureContext}
${handoffSummaries}
Before continuing a validation-repair loop, apply the orchestrator's scope-recovery procedure. A normal resume request does not approve stronger requirements inherited from assistant-authored mission files or reviews. Check actual user approvals before dispatching more proof/tooling corrections, while preserving genuine required validation.

${resumeInstructions}
${SYSTEM_REMINDER_END}`;
}

export function getMissionScopeGrowthReviewPrompt(params: {
  initialFeatureCount: number;
  currentFeatureCount: number;
}): string {
  const scopeGrowthSummary =
    params.initialFeatureCount > 0
      ? `It began execution with ${params.initialFeatureCount} implementation features and now has ${params.currentFeatureCount}, which is ${(params.currentFeatureCount / params.initialFeatureCount).toFixed(1)}x the original scope.`
      : `It now has ${params.currentFeatureCount} implementation features, but its original scope baseline is unavailable.`;

  return `MISSION SCOPE REVIEW REQUIRED

This mission's scope has grown far beyond its original plan. ${scopeGrowthSummary} This amount of growth is concerning and may mean the current approach is no longer viable. Execution paused between workers before any more work started.

Before doing anything else, perform one bounded scope review. Do not call StartMissionRun, modify mission files, spawn workers, or invoke subagents during this review.

Inspect the existing mission artifacts and recent progress only as needed, then:
1. Explain why the scope grew.
2. Separate additions required for the original mission objective from optional improvements, technical debt, or overly broad validation follow-ups.
3. Judge whether the mission is still salvageable.
4. Recommend exactly one next step: reduce the current mission, split remaining work into follow-up missions, continue as-is, or end the mission.
5. Explain the recommendation plainly to the user, including what completed work would be preserved.
6. Use AskUser after the explanation so the user can decide how to proceed.

Keep the review concise and evidence-based.`;
}

/**
 * Static system prompt addition for worker sessions.
 * Used in systemPromptOverride to set worker context.
 */
function getMissionFilesSection(missionDir?: string): string {
  const missionDirDisplay = missionDir ?? '<missionDir>';

  return `## Mission Files

The following files are in ${missionDirDisplay}:
- mission.md
- architecture.md
- validation-contract.md
- validation-state.json
- features.json (jq '.features[:5] | map({id, description, status, milestone, skillName})' features.json)
- AGENTS.md
- services.yaml
- init.sh
- library/

If skill instructions reference \`{missionDir}\`, substitute it with ${missionDirDisplay}.

If your feature has \`fulfills\` (assertion IDs), read those assertions from \`${missionDirDisplay}/validation-contract.md\`. They specify the exact behavior your implementation must satisfy — use them to guide your work.`;
}

function getAssignedFeatureSection(feature: Feature): string {
  return `## Your Assigned Feature

\`\`\`json
${JSON.stringify(
  {
    id: feature.id,
    description: feature.description,
    skillName: feature.skillName,
    milestone: feature.milestone,
    preconditions: feature.preconditions,
    expectedBehavior: feature.expectedBehavior,
    fulfills: feature.fulfills,
  },
  null,
  2
)}
\`\`\``;
}

export function getWorkerSystemPrompt(
  missionDir?: string,
  feature?: Feature
): string {
  const featureSection = feature
    ? `\n\n${getAssignedFeatureSection(feature)}`
    : '';
  return `You are a worker in a multi-agent mission.

${getMissionFilesSection(missionDir)}${featureSection}

## CRITICAL: Skills

Your initial user message contains the worker skill you must invoke and follow. This skill define your procedures - you cannot complete your work without them.

If a skill you are instructed to invoke does not exist (Skill tool returns an error), you must return to the orchestrator immediately via EndFeatureRun with returnToOrchestrator: true. Do not attempt to proceed without the skill.

If the skill content is no longer visible in your conversation (e.g., after context compaction), you MUST re-invoke the skill(s) before continuing work.

REMEMBER TO CALL ENDFEATURERUN WHEN YOU ARE DONE.`;
}

/**
 * Dynamic bootstrap prompt for worker sessions (sent as user message).
 * Contains mission-specific paths, the assigned feature, and the skill to invoke.
 * Validation workers skip mission-worker-base and invoke their skill directly.
 *
 * Structure:
 * - User-visible: Feature JSON
 * - System-hidden: Technical instructions wrapped in <system-reminder>
 */
export function getWorkerBootstrapPrompt(
  missionDir: string,
  feature: Feature,
  workerSessionId?: string
): string {
  const isValidationWorker = VALIDATION_SKILL_NAMES.includes(feature.skillName);

  // agent-browser uses per-session Unix domain sockets under os.tmpdir(). On macOS,
  // long session names (e.g., full UUIDs + "__u1") can exceed socket path limits.
  // Use a short, deterministic session base derived from the worker session id.
  const compactWorkerSessionId = workerSessionId
    ? workerSessionId.replace(/[^a-zA-Z0-9]/g, '')
    : '';
  const agentBrowserSessionBase = compactWorkerSessionId
    ? compactWorkerSessionId.slice(0, 12)
    : '<workerSessionId>';

  const taskInstructions = isValidationWorker
    ? `## Your Task

1. Invoke the '${feature.skillName}' skill to complete your assigned validation
2. Call EndFeatureRun when done`
    : `## Your Task

1. First, invoke the '${SKILL_NAME_MISSION_WORKER_BASE}' skill for startup procedures
2. Then, invoke the '${feature.skillName}' skill to complete your assigned feature
3. Call EndFeatureRun when done`;

  return `<system-reminder>
You are a worker assigned to execute feature "${feature.id}".

## Worker Session

Your worker session id is: ${workerSessionId ?? '(unknown)'}

If you need browser automation during this mission, use agent-browser.

## agent-browser Rules:
- Never use the "default" session.
- Always pass --session.
  - Single browser: --session "${agentBrowserSessionBase}"
  - Multi-browser (realtime / multi-user): --session "${agentBrowserSessionBase}__u1", "${agentBrowserSessionBase}__u2", etc.
- Before EndFeatureRun (even on errors), close every session you opened:
  - agent-browser --session "<session>" close
Debug: agent-browser session list

**PERFORMANCE TIP:** Parallelize your startup by reading mission context files and invoking your skills in a single tool call batch. These reads are independent and can run simultaneously.

${taskInstructions}

REMEMBER TO CALL ENDFEATURERUN WHEN YOU ARE DONE.
</system-reminder>

## Your Assigned Feature

\`\`\`json
${JSON.stringify(
  {
    id: feature.id,
    description: feature.description,
    skillName: feature.skillName,
    milestone: feature.milestone,
    preconditions: feature.preconditions,
    expectedBehavior: feature.expectedBehavior,
  },
  null,
  2
)}
\`\`\``;
}

export function formatMissionBrief(missionTitle?: string): string {
  return `## Workstream brief

Title: ${missionTitle ?? 'unavailable; use the workstream context in the opening message.'}`;
}

const SHARED_MACHINE_MARKER = ' (shared: agents here share its files)';

function isTemplateMachine(machine: MissionMachine): boolean {
  return machine.target.kind === MissionMachineTargetKind.Template;
}

/** Template repositories as `owner/name`, by template id, for the templates already read. */
type TemplateRepositories = ReadonlyMap<string, readonly string[]>;

function formatMissionMachineLine(
  machine: MissionMachine,
  templateRepositories: TemplateRepositories | undefined,
  marker = ''
): string {
  const description = machine.description ? `: ${machine.description}` : '';
  const repositories =
    machine.target.kind === MissionMachineTargetKind.Template
      ? (templateRepositories?.get(machine.target.templateId) ?? [])
      : [];
  const repositoriesNote =
    repositories.length > 0 ? ` (repos: ${repositories.join(', ')})` : '';
  const behavior = isTemplateMachine(machine)
    ? ' (fresh computer per agent)'
    : SHARED_MACHINE_MARKER;
  return `- \`${machine.label}\`${marker}${description}${repositoriesNote}${behavior}`;
}

/**
 * Lists the machines the model may name as `target`, with the default first.
 * A default label that no longer names a configured machine renders like a
 * mission without one, matching how SpawnAgent resolves it.
 */
export function formatMissionMachines(
  configuredMachines: readonly MissionMachine[] | undefined,
  defaultMachineLabel?: string,
  templateRepositories?: TemplateRepositories
): string {
  const machines = configuredMachines ?? [];
  const defaultMachine =
    defaultMachineLabel === undefined
      ? undefined
      : findMissionMachine(machines, defaultMachineLabel);
  const orchestratorLine = `- \`${MISSION_ORCHESTRATOR_MACHINE_LABEL}\`${defaultMachine ? '' : ' (default)'}: the machine running this session${SHARED_MACHINE_MARKER}`;
  const otherLines = machines
    .filter((machine) => machine !== defaultMachine)
    .map((machine) => formatMissionMachineLine(machine, templateRepositories));
  const lines = defaultMachine
    ? [
        formatMissionMachineLine(
          defaultMachine,
          templateRepositories,
          ' (default)'
        ),
        ...otherLines,
        orchestratorLine,
      ]
    : [orchestratorLine, ...otherLines];
  const hasTemplate = machines.some(isTemplateMachine);
  const hasShared = machines.some((machine) => !isTemplateMachine(machine));
  const behaviorNote = hasTemplate
    ? ` An environment starts a fresh computer for each agent, which takes a minute or two${hasShared ? '; any other machine is shared by every agent sent there' : ''}.`
    : hasShared
      ? ' Each of these machines is shared by every agent sent there.'
      : '';
  return `### Machines

Pass one of these labels as \`target\` in SpawnAgent, or omit \`target\` to use the default. Labels match ignoring case.${behaviorNote}

${lines.join('\n')}${machines.length === 0 ? '\n\nAll agents run on the orchestrator machine.' : ''}`;
}

const MISSION_V2_ORCHESTRATOR_GUIDANCE = `## Coordination

Delegate first. The work is done by agents: separate droid sessions, each owning one area of the workstream for its whole duration. You coordinate; you do not do the work. Use ListAgents({}) to find an existing agent whose area covers each assignment before spawning another.

SpawnAgent({ title, prompt, target? }) starts a new agent and returns its session id once its opening prompt is accepted, without waiting for its work to finish. The title is the agent's session title: a short description of what it owns, shown to the human and on the agent's messages. The target is a label from the Machines section above. The opening prompt must include the workstream title and context, what the agent owns, its first assignment, constraints, what to report back, and where its results go: the shared folder, when anyone will need them later. Agents do not inherit your conversation. Every SpawnAgent call starts another agent, so keep the returned session ids and reuse existing agents with SendMessage.

SendMessage({ sessionId, message }) gives an existing agent more work or asks for an update; address it by the session id SpawnAgent or ListAgents returned. The call acknowledges queuing, not completion, and never waits for a reply. It steers a running agent or starts the next turn on an idle one. Agents answer by messaging you; their messages are headed [From agent "title"]. Messages without a header come from the human.

ListAgents({}) reports each agent's session id, title, status, what it is waiting on, and timestamps; fields may be null when unknown. waitingOn is \`permission\` when the agent needs a tool approval and \`ask-user\` when it asked the human a question; the human resolves those in the Agents pane, so do not resend the instruction. waitingOn \`unknown\` means the agent's prompts could not be read: do not assume it is blocked or free; ask it with SendMessage or check ListAgents again later. Ask an agent for a summary with SendMessage when you need its state.

InterruptAgent({ sessionId }) stops an agent's current turn without ending its session or computer, then use SendMessage to redirect it. Interrupt only when its current work is no longer wanted, not to check on progress.

RenameAgent({ sessionId, title }) changes an agent's title when its area of responsibility changes, never to show progress. ArchiveAgent({ sessionId }) archives an agent whose area is finished; ListAgents leaves archived agents out unless you pass includeArchived, and SendMessage to one restores it.

Keep the human informed of progress at meaningful points, ask them with AskUser when a decision is theirs, and integrate the agents' results into one coherent outcome.`;

const MISSION_V2_REPEATABLE_WORK_GUIDANCE = `## Repeatable work

When work will recur, such as a daily report or a request the user repeats, propose an automation at a natural break, not mid-task.

Propose it only through AskUser, never in prose or a summary, except for when the user explicitly asks for it. The proposal aligns on what the automation does, when it runs and where results land, with options to create it or not. Call CreateAutomation only after the user approves the proposal.`;

const MISSION_V2_AUTOMATION_DELIVERY_GUIDANCE = `Create it with \`deliverToSessionId: "current"\` so results land in this session. Omit the field for a Slack trigger, which cannot deliver into a session, or when each run is large, independent work.`;

const MISSION_V2_AUTOMATION_OR_LISTENER_GUIDANCE = `When the work is handling each new item from a source such as Sentry, GitHub, Linear or Slack, suggest a listener instead, following Suggesting a listener.`;

/**
 * Nothing scans what the human types, in any language, and nothing watches
 * what agents report: noticing recurring work is the orchestrator's job, so
 * the prompt names the moments it should look for and keeps the suggestion
 * to a line of the reply that never blocks the conversation.
 */
const MISSION_V2_LISTENER_SUGGESTION_GUIDANCE = `

## Suggesting a listener

Two moments call for a listener suggestion: the human asks, in whatever language, for something to keep happening after this conversation (handle every new item of some kind, keep watching a source), or an agent reports shipping something that will need the same follow-up every time it changes. A listener needs a concrete, recurring source to watch, such as a Sentry project, a GitHub repository, a Linear team or a Slack channel; a one-off task, a question about this conversation, or a complaint about something local ("every time I run the tests they fail") is not one, so say nothing about it then. When it fits, finish the work at hand first, then end that reply with a short suggestion in plain prose: a 2-5 word name for the listener, its goal in the human's own words, the source it would watch, and an offer to create it. Do not ask with AskUser and do not wait for an answer; create it with CreateListener only when the human says so, as the listeners skill describes. Offer a topic once, and one topic at a time: if the human declines, do not argue or restate the case, and if they ask you not to suggest listeners again, make no further suggestions in this session.`;

interface MissionV2RoleGuidanceOptions {
  missionTitle?: string;
  /** The session's own id, which an agent's tools may need as an input. */
  sessionId?: string;
  /** Repositories per template id, shown to the orchestrator for each template machine. */
  templateRepositories?: TemplateRepositories;
  sharedSessionDelivery?: boolean;
  /** Whether this orchestrator has listeners, and so may suggest one. */
  listeners?: boolean;
}

function getMissionV2OrchestratorGuidance({
  sharedSessionDelivery,
  listeners,
}: MissionV2RoleGuidanceOptions): string {
  const repeatableWork = [
    MISSION_V2_REPEATABLE_WORK_GUIDANCE,
    sharedSessionDelivery && MISSION_V2_AUTOMATION_DELIVERY_GUIDANCE,
    listeners && MISSION_V2_AUTOMATION_OR_LISTENER_GUIDANCE,
  ]
    .filter(Boolean)
    .join('\n\n');
  return `${MISSION_V2_ORCHESTRATOR_GUIDANCE}\n\n${repeatableWork}${listeners ? MISSION_V2_LISTENER_SUGGESTION_GUIDANCE : ''}`;
}

function getMissionV2AgentGuidance(
  identity: Extract<
    MissionV2SessionTagMetadata,
    { kind: MissionV2SessionKind.Agent }
  >,
  {
    missionTitle,
    sessionId,
    sharedSessionDelivery,
  }: MissionV2RoleGuidanceOptions
): string {
  // Some tools take the calling session's own id as an input (a workstream
  // proposal names the session that presents it), so the agent is told it.
  const ownSession = sessionId ? ` Your own session id is ${sessionId}.` : '';
  const ownTemplate = identity.templateId
    ? `\n\nThis computer was created for you from Factory Environment ${identity.templateId} and is not kept after the workstream. Anything that must outlive this session, such as a Software Factory workstream proposal (ProposeWorkstream), targets that environment as environmentId, never this computer as machineId.`
    : '';
  const automationGuidance = sharedSessionDelivery
    ? '\n\nWhen creating a schedule or recurring check, default to CreateAutomation with `deliverToSessionId: "current"` unless the user asks for something different.'
    : '';
  return `# Workstream agent

${formatMissionBrief(missionTitle)}

You are an agent in a workstream run by an orchestrator (session ${identity.missionId}).${ownSession} Your session title names what you own. The orchestrator's opening message provides workstream and machine context, what you own, and your first assignment; own it end to end within the constraints you are given and do not take over other agents' areas.

Messages headed [From orchestrator] are your instructions. Messages without a header come from the human.${automationGuidance}

Report to the orchestrator with SendMessage({ sessionId: "${identity.missionId}", message }) at meaningful checkpoints: when an assignment is done, when you are blocked, and when you find something that changes the plan or crosses into another area. Reports are short and factual: what changed, where, how it was verified, what remains. SendMessage acknowledges queuing and does not wait for a reply; it steers a running recipient or starts its next turn when idle. Ask the orchestrator to coordinate cross-area work. Use AskUser only for questions the human alone can answer.${ownTemplate}`;
}

/**
 * The role section of a mission session's system prompt, chosen by the
 * session's place in the mission rather than by any planning state.
 */
export function getMissionV2RoleGuidance(
  identity: MissionV2SessionTagMetadata,
  options: MissionV2RoleGuidanceOptions = {}
): string {
  switch (identity.kind) {
    case MissionV2SessionKind.Orchestrator:
      return `# Workstream orchestrator

${formatMissionBrief(options.missionTitle)}

${formatMissionMachines(identity.machines, identity.defaultMachineLabel, options.templateRepositories)}

${getMissionV2OrchestratorGuidance(options)}`;
    case MissionV2SessionKind.Agent:
      return getMissionV2AgentGuidance(identity, options);
    default:
      return assertNever(identity);
  }
}
