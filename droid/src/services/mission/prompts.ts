/**
 * Mission Decomposition Prompts
 *
 * Bootstrap prompts for orchestrator and worker sessions in mission decomposition.
 * These are minimal prompts that kick off the built-in skills.
 */

import { createHash } from 'node:crypto';

import { MissionV2SessionKind } from '@factory/common/session';
import { RECURRING_WORK_GUIDANCE } from '@factory/droid-core/tools/definitions/cli';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  getMissionMachineAddedBy,
  MISSION_ORCHESTRATOR_MACHINE_LABEL,
  MissionMachineRemovalMode,
  MissionMachineTargetKind,
  normalizeMissionMachineLabel,
} from '@factory/droid-sdk-core/protocol/session';
import { formatMention } from '@factory/droid-sdk-core/protocol/sessionV2';
import { assertNever } from '@factory/utils/errors';
import {
  findMissionMachine,
  formatMissionMachineSize,
  hasSelectableMissionMachines,
  getMissionMachineRemovalStandings,
  MissionMachineRemovalStanding,
} from '@factory/utils/mission';
import {
  isMissionV2EvidenceOn,
  isMissionV2ToolMessagingOn,
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
} from '@factory/utils/session';

import { LOCAL_MACHINE_FALLBACK_NAME } from '@/services/machines/constants';
import {
  MISSION_V2_FIRST_REQUEST_OFFER_GUIDANCE,
  MISSION_V2_READDED_MACHINE_GUIDANCE,
  MISSION_V2_TASKS_SOURCE_ROUTE,
  MISSION_V2_TOOL_MESSAGING_GUIDANCE,
} from '@/services/mission/constants';
import type { Feature } from '@/services/mission/types';
import {
  isMissionMachineRemovalImmediate,
  loadMissionTemplates,
} from '@/services/mission-v2/machines';
import type { MissionTemplateFacts } from '@/services/mission-v2/types';
import {
  MISSION_ORCHESTRATOR_SYSTEM_PROMPT,
  SKILL_NAME_MISSION_WORKER_BASE,
  VALIDATION_SKILL_NAMES,
} from '@/skills/builtin/constants';
import { resolveWebLookupPlaceholders } from '@/skills/builtin/loadBuiltinSkill';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import {
  findLatestNotice,
  wrapInSystemReminder,
} from '@/utils/systemReminderUtils';
import type { KeyedReminder } from '@/utils/types';
import { generateUUID } from '@/utils/uuid';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { MissionMachinesPromptBaseline } from '@factory/common/session/settings';
import type { WorkerHandoff } from '@factory/droid-core/tools/definitions';
import type { MissionMachineComputerSize } from '@factory/droid-sdk-core/protocol/session';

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

/** Marks a workstream title notice's message id; the title's key follows it. */
const WORKSTREAM_TITLE_NOTICE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}workstream-title:`;

/** A fixed-length key, so any title fits the server's message id limit. */
function workstreamTitleKey(title: string): string {
  return createHash('sha256').update(title).digest('hex').slice(0, 16);
}

/** The key of the last workstream title notice among `history`'s messages. */
export function findLatestWorkstreamTitleNoticeKey(
  history: readonly { id: string }[]
): string | undefined {
  return findLatestNotice(history, WORKSTREAM_TITLE_NOTICE_ID_PREFIX)?.key;
}

/**
 * The reminder that tells an orchestrator or agent its workstream title, or undefined
 * when there is no title yet or the last notice in the active transcript
 * (`previousKey`) already names it.
 */
export function planWorkstreamTitleNotice({
  title,
  previousKey,
}: {
  title: string | null | undefined;
  previousKey: string | undefined;
}): KeyedReminder | undefined {
  const trimmed = title?.trim();
  if (!trimmed) return undefined;
  const key = workstreamTitleKey(trimmed);
  if (key === previousKey) return undefined;
  return {
    // A title can come back after a rename, so each notice gets its own id.
    messageId: `${WORKSTREAM_TITLE_NOTICE_ID_PREFIX}${key}:${generateUUID().replace(/-/g, '').slice(0, 16)}`,
    // A user can name the workstream anything, tags included.
    text: wrapInSystemReminder(
      `Workstream title: ${escapeUserMessageSystemTags(trimmed)}`
    ),
  };
}

const SHARED_MACHINE_MARKER = ' (shared: agents here share its files)';
const MISSION_MACHINES_NOTICE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}mission-machines:`;

type PromptMachine = MissionMachinesPromptBaseline['machines'][number];

function isTemplateMachine(machine: PromptMachine): boolean {
  return machine.target.kind === MissionMachineTargetKind.Template;
}

/** The templates already read, by template id. */
type ReadTemplates = ReadonlyMap<string, MissionTemplateFacts>;

/** The stored size of an environment machine; a prompt target keeps it as `size`. */
function promptMachineSize(
  machine: PromptMachine
): MissionMachineComputerSize | undefined {
  return isTemplateMachine(machine) ? machine.target.size : undefined;
}

/**
 * Without `templates`, as in the cached Machines section, which never waits
 * on a network read, repositories are left out. A stored size always shows as
 * its values, so the section and a notice word it alike.
 */
function formatMissionMachineLine(
  machine: PromptMachine,
  templates: ReadTemplates | undefined,
  marker: string
): string {
  const description = machine.description ? `: ${machine.description}` : '';
  const facts =
    machine.target.templateId === undefined
      ? undefined
      : templates?.get(machine.target.templateId);
  // Built from the stored size, never the description the user wrote.
  const size = promptMachineSize(machine);
  const sizeNote = size
    ? `, ${formatMissionMachineSize(size)}`
    : ', default size';
  const repositories =
    machine.target.kind === MissionMachineTargetKind.Template &&
    machine.target.templateId !== undefined
      ? (facts?.repositories ?? [])
      : [];
  const repositoriesNote =
    repositories.length > 0
      ? ` (repos: ${repositories.join(', ')})`
      : isTemplateMachine(machine) &&
          templates !== undefined &&
          machine.target.templateId !== undefined &&
          !templates.has(machine.target.templateId)
        ? ' (repos not loaded yet)'
        : '';
  const behavior = isTemplateMachine(machine)
    ? ` (fresh computer per agent${sizeNote})`
    : SHARED_MACHINE_MARKER;
  const addedBy = getMissionMachineAddedBy(machine);
  return `- \`${machine.label}\`${marker}${description}${repositoriesNote}${behavior}${addedBy ? ` Added by ${formatMention(addedBy)}.` : ''}`;
}
/**
 * A tag's machine name is user data; one the brief cannot show on a single
 * short line is skipped so it never reshapes the system prompt.
 */
function isShowableMachineName(name: string | undefined): name is string {
  return name !== undefined && name.length <= 100 && !/\p{Cc}/u.test(name);
}

function describeOrchestratorMachine(name: string | undefined): string {
  return name ? `${name}, where you run` : 'the machine running this session';
}

/**
 * The name the Machines section and machines notices give the orchestrator's
 * machine: its tag's, else this machine's own, skipping the placeholder for
 * an unusable host name, which the model shouldn't repeat to the user.
 */
export function getMissionOrchestratorMachineName(
  identity: { orchestratorMachineName?: string },
  localMachineName: string | undefined
): string | undefined {
  return [
    identity.orchestratorMachineName,
    localMachineName === LOCAL_MACHINE_FALLBACK_NAME
      ? undefined
      : localMachineName,
  ].find(isShowableMachineName);
}

/**
 * Lists the machines the model may name as `target`, with the default first.
 * A default label that no longer names a configured machine renders like a
 * mission without one, matching how SpawnAgent resolves it.
 */
function formatMissionMachineLines(
  machines: readonly PromptMachine[],
  defaultMachineLabel: string | undefined,
  orchestratorMachineName: string | undefined,
  templates?: ReadTemplates
): string[] {
  const defaultMachine =
    defaultMachineLabel === undefined
      ? undefined
      : findMissionMachine(machines, defaultMachineLabel);
  const orchestratorLine = `- \`${MISSION_ORCHESTRATOR_MACHINE_LABEL}\`${defaultMachine ? '' : ' (default)'}: ${describeOrchestratorMachine(orchestratorMachineName)}${SHARED_MACHINE_MARKER}`;
  const otherLines = machines
    .filter((machine) => machine !== defaultMachine)
    .map((machine) => formatMissionMachineLine(machine, templates, ''));
  return defaultMachine
    ? [
        formatMissionMachineLine(defaultMachine, templates, ' (default)'),
        ...otherLines,
        orchestratorLine,
      ]
    : [orchestratorLine, ...otherLines];
}

/**
 * One line per removal, in label order, that the Machines section and a
 * machines notice end with. A notice replaces the section, so each names every
 * removal in its state. \`now\` decides whether a wind-down is past its
 * deadline; the section passes its capture time, so the cached prompt holds.
 */
function formatMissionMachineRemovalLines(
  state: Pick<
    Partial<MissionMachinesPromptBaseline>,
    'machines' | 'removedMachines'
  >,
  now: number
): string[] {
  return getMissionMachineRemovalStandings(state)
    .sort((a, b) =>
      a.removal.label < b.removal.label
        ? -1
        : a.removal.label > b.removal.label
          ? 1
          : 0
    )
    .map((status) => {
      const machine = status.removal;
      switch (status.standing) {
        // A removal whose target is listed again is cancelled.
        case MissionMachineRemovalStanding.Relisted:
          return `Re-added: ${machine.label}, listed again as \`${status.listedAs}\`. Its removal is cancelled: agents there that are still running keep running, and SendMessage reaches them or restores archived ones.`;
        // One its target's later removal superseded gives no instructions, and
        // neither does one whose target this version can't read, which
        // enforcement leaves alone; both are still named.
        case MissionMachineRemovalStanding.Superseded:
        case MissionMachineRemovalStanding.Unreadable:
          return `Removed: ${machine.label}. Don't start new agents there.`;
        case MissionMachineRemovalStanding.InForce:
          break;
        default:
          return assertNever(status);
      }
      // A wind-down past its deadline is enforced as Stop now, and SendMessage
      // refuses its agents. A mode this version doesn't know is left alone.
      if (
        machine.mode === MissionMachineRemovalMode.StopNow ||
        (machine.mode === MissionMachineRemovalMode.WindDown &&
          isMissionMachineRemovalImmediate(machine, now))
      ) {
        return `Removed: ${machine.label}, stopped. Its agents are being stopped and archived; give their work to agents on a remaining machine.`;
      }
      if (
        machine.mode === MissionMachineRemovalMode.WindDown &&
        machine.deadline !== undefined &&
        Number.isFinite(new Date(machine.deadline).getTime())
      ) {
        const deadline = new Date(machine.deadline)
          .toISOString()
          .replace(/:\d{2}\.\d{3}Z$/, 'Z');
        return `Removed: ${machine.label}, winding down until ${deadline}. Ask each agent still working there to finish its current step, write a handoff note in the Shared File Space and report, then give continuing work to an agent on a remaining machine. Agents there are archived when they go idle, and any still running at the deadline are stopped and archived. Don't start new agents there.`;
      }
      return `Removed: ${machine.label}. Don't start new agents there.`;
    });
}

/**
 * Leaves out template repositories, which come from a network read: the
 * section is part of the cached system prompt, so machines notices carry them.
 */
function formatMissionMachines(
  state: Partial<MissionMachinesPromptBaseline>,
  orchestratorMachineName: string | undefined,
  now: number
): string {
  const machines = state.machines ?? [];
  const lines = [
    ...formatMissionMachineLines(
      machines,
      state.defaultMachineLabel,
      orchestratorMachineName
    ),
    ...formatMissionMachineRemovalLines(state, now),
  ];
  // Given only an ID-like machine name, the model calls its machine by the label.
  const runsOn = orchestratorMachineName
    ? `You run on ${orchestratorMachineName}; call it by that name, not by its label. `
    : '';
  const hasTemplate = machines.some(isTemplateMachine);
  const hasShared = machines.some((machine) => !isTemplateMachine(machine));
  const behaviorNote = hasTemplate
    ? ` An environment starts a fresh computer for each agent, which takes a minute or two${hasShared ? '; any other machine is shared by every agent sent there' : ''}.`
    : hasShared
      ? ' Each of these machines is shared by every agent sent there.'
      : '';
  return `### Machines
${runsOn}Pass one of these labels as \`target\` in SpawnAgent, or omit \`target\` to use the default. Labels match ignoring case.${behaviorNote}

${lines.join('\n')}${machines.length === 0 ? '\n\nAll agents run on the machine you run on.' : ''}`;
}

function missionTemplateIds(machines: readonly PromptMachine[]): string[] {
  return machines.flatMap((machine) =>
    machine.target.kind === MissionMachineTargetKind.Template &&
    machine.target.templateId !== undefined
      ? [machine.target.templateId]
      : []
  );
}

/** The part of a machines state key that keys the machines alone. */
const MISSION_MACHINES_KEY_MACHINES_LENGTH = 8;

function shortDigest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value))
    .digest('hex')
    .slice(0, MISSION_MACHINES_KEY_MACHINES_LENGTH);
}

/**
 * Ignore tag serialization, list order and removal timestamps: only machine
 * identity, descriptions, repositories, default and removal instructions
 * change the notice. Labels compare as `findMissionMachine` matches them;
 * computer and template IDs stay exact. The first half keys the machines and
 * the second their repositories, so a change to repositories alone can be
 * told apart. Given `templates`, a template missing from it keys apart from
 * one without repositories, so its notice is replaced once read. A stored
 * size keys its machine; reading its environment changes nothing about how
 * it is worded, so it adds nothing to the repositories half. Sizes add to a
 * key only when present, so a state without them keys as it did before sizes.
 */
export function missionMachinesStateKey(
  state: Partial<MissionMachinesPromptBaseline>,
  templates?: ReadTemplates
): string {
  const repositories = [...new Set(missionTemplateIds(state.machines ?? []))]
    .flatMap((templateId) => {
      if (!templates) return [];
      const facts = templates.get(templateId);
      if (facts === undefined) return [JSON.stringify([templateId, null])];
      const names = [...facts.repositories].sort();
      return names.length > 0 ? [JSON.stringify([templateId, names])] : [];
    })
    .sort();
  const machines = {
    machines: (state.machines ?? [])
      .map((machine) => {
        const size = promptMachineSize(machine);
        const addedBy = getMissionMachineAddedBy(machine);
        return JSON.stringify([
          normalizeMissionMachineLabel(machine.label),
          machine.target.kind,
          machine.target.computerId,
          machine.target.templateId,
          machine.description ?? '',
          ...(size ? [size.cpuMillis, size.memoryMiB] : []),
          // Appended only when present, so keys from before attribution hold.
          ...(addedBy ? [{ addedBy }] : []),
        ]);
      })
      .sort(),
    defaultMachineLabel:
      state.defaultMachineLabel === undefined
        ? undefined
        : normalizeMissionMachineLabel(state.defaultMachineLabel),
    removedMachines: (state.removedMachines ?? [])
      .map((machine) =>
        JSON.stringify([
          normalizeMissionMachineLabel(machine.label),
          machine.mode,
          machine.deadline,
        ])
      )
      .sort(),
  };
  return `${shortDigest(machines)}${shortDigest(repositories)}`;
}

/** Read only the retained suffix: a summarized-away notice is not in force. */
export function findLatestMissionMachinesNoticeKey(
  history: readonly { id: string }[]
): string | undefined {
  return findLatestNotice(history, MISSION_MACHINES_NOTICE_ID_PREFIX, (key) =>
    /^[a-f0-9]{16}$/.test(key)
  )?.key;
}

/**
 * The notice due when the live machines, with each environment's
 * repositories, differ from what the latest retained notice said, or the
 * Machines section when there is none. That section leaves repositories out,
 * so an environment that has any is announced once they load. While an
 * environment's repositories are unknown, only a change to the machines
 * themselves is sent, with those repositories marked as not loaded: a notice
 * changing repositories alone would replace one that named them.
 */
export async function planMissionMachinesNotice({
  current,
  baseline,
  previousKey,
  orchestratorMachineName,
}: {
  current: Partial<MissionMachinesPromptBaseline>;
  baseline: MissionMachinesPromptBaseline;
  previousKey: string | undefined;
  /** As the Machines section names it; see getMissionOrchestratorMachineName. */
  orchestratorMachineName?: string;
}): Promise<{ messageId: string; text: string } | undefined> {
  const machines = [...(current.machines ?? [])].sort((a, b) =>
    a.label < b.label ? -1 : a.label > b.label ? 1 : 0
  );
  const templateIds = missionTemplateIds(machines);
  const templates: ReadTemplates =
    templateIds.length > 0
      ? await loadMissionTemplates(templateIds)
      : new Map();
  const key = missionMachinesStateKey(current, templates);
  const previous = previousKey ?? missionMachinesStateKey(baseline);
  if (
    key === previous ||
    (templateIds.some((templateId) => !templates.has(templateId)) &&
      key.slice(0, MISSION_MACHINES_KEY_MACHINES_LENGTH) ===
        previous.slice(0, MISSION_MACHINES_KEY_MACHINES_LENGTH))
  ) {
    return undefined;
  }
  const lines = [
    ...formatMissionMachineLines(
      machines,
      current.defaultMachineLabel,
      orchestratorMachineName,
      templates
    ),
    ...formatMissionMachineRemovalLines(current, Date.now()),
  ];
  return {
    messageId: `${MISSION_MACHINES_NOTICE_ID_PREFIX}${key}:${generateUUID().replace(/-/g, '').slice(0, 16)}`,
    // Descriptions are user text; a literal reminder tag in one would make
    // compaction read the notice as something other than one reminder.
    text: wrapInSystemReminder(
      escapeUserMessageSystemTags(
        `Current workstream machines.\n${lines.join('\n')}`
      )
    ),
  };
}

/** When the orchestrator asks its agents for outcome evidence. */
const MISSION_V2_ORCHESTRATOR_EVIDENCE_GUIDANCE = `### Outcome evidence
Ask an agent for evidence only when it finishes a large unit of work whose result a person can see or use end to end, not for each step: for a stack of PRs, ask once, after the last one, for the end-to-end result. Put the request in the assignment or a follow-up message and say what to show: the flow to record, or the one state to screenshot when a static state proves it, in at most three items. For a result that is not visual, ask for the test, command, or log output that shows it instead. When an agent's report embeds evidence, include the items that show the outcome in your message to the human. Copy each embed exactly as it appears in the report.`;

/**
 * An orchestrator with tool messaging reaches the human only through
 * MessageUser, so its guidance says where its words go, how to thread them,
 * and overrides the base prompt's visible-text and progress-note guidance.
 */
function getMissionV2CoordinationGuidance(
  oneMachine: boolean,
  toolMessaging: boolean,
  docCollab: boolean,
  evidence: boolean
): string {
  return `## Coordination
${oneMachine ? '' : `A machines notice lists the current machines and replaces the Machines section above and any earlier notice; the latest one governs. ${MISSION_V2_READDED_MACHINE_GUIDANCE}\n\n`}Delegate first. The work is done by agents: separate droid sessions, each owning one piece of work, such as a task, a pull request or another outcome. You coordinate and answer quick questions and lookups yourself; agents do the rest of the work, including any change to work an agent owns. Give an existing agent new work when its context or setup makes the work easier, such as follow-ups on its own pull request; otherwise spawn one.

An agent knows only its opening prompt, so the prompt includes the workstream title and context, what the agent owns, its first assignment, constraints, what done looks like, and where its results go: the Shared File Space for every deliverable the human asked for, in every format, and for anything else another agent or the human will need later. The agent that makes a deliverable puts it there itself.

Agents message you when an assignment is done, when they are blocked, or with something you or other agents need; don't have them send progress reports.${docCollab ? " When an agent asks for the human's attention on a doc with RequestAttention, don't ask again on the same doc." : ''} Agent messages are headed [From agent "title"]. ${
    toolMessaging
      ? 'Human messages start with [id=… thread=…], the message and the thread it is in, plus reply-to=… listing the messages they answer.'
      : 'Messages without a header come from the human.'
  } When an agent waits on a permission or a question, the human answers it in the Agents pane, so do not resend the instruction.

${toolMessaging ? 'Integrate' : 'Keep the human informed of progress at meaningful points, ask them with AskUser when a decision is theirs, and integrate'} the agents' results into one coherent outcome. Before you tell the human that work is done, check that every deliverable they asked for is in the Shared File Space, when the workstream has one. Look at the space itself, not only at the agents' reports. Have the agent that made a missing one put it there, then point the human to it there rather than to a path on an agent's machine.${evidence ? " Evidence embedded in an agent's report is the exception: copy each embed into your message to the human as it appears, whether it points at a file on the agent's machine or at a `document://` image in the Shared File Space." : ''}${evidence ? `\n\n${MISSION_V2_ORCHESTRATOR_EVIDENCE_GUIDANCE}` : ''}

Workstreams are meant to be very autonomous. When AskUser queues your questions, keep going, and use the answers when they arrive.${toolMessaging ? `\n\n${MISSION_V2_TOOL_MESSAGING_GUIDANCE}` : ''}`;
}

/** The Machines section when SpawnAgent takes no target. */
function formatOneMachineMissionMachines(
  orchestratorMachineName: string | undefined
): string {
  return `### Machines
This workstream runs on one machine: every agent starts on ${describeOrchestratorMachine(orchestratorMachineName)}.`;
}

function formatMissionV2RepeatableWorkGuidance(cue = ''): string {
  return `## Repeatable work
When independent work recurs, such as a daily report or a request the user repeats, propose an automation.${cue}

Propose it with AskUser instead of a closing line in a summary, unless the user asked for it. The question covers what the automation does, when it runs and where results land, with options to create it or not. Call CreateAutomation only after the user approves.`;
}

const MISSION_V2_LISTENER_GUIDANCE = `## Listeners
When the user wants new items from a source, such as a Slack channel, a Sentry project or a Linear team, turned into work as they arrive, set up a standing flow. Propose it through AskUser like any automation: the source, how often to check it, which items deserve work, and how each item's work proceeds: a spec for the user to approve first, straight to a pull request, or the agent decides.

Once the user approves, spawn one listener agent for the source with \`unattended: true\`. It owns the automation and the triage, so do neither in your session, and watching the source is not a task. Its opening prompt gives the source, the schedule and the criteria, and tells it to:
- create the automation with CreateAutomation, with \`trigger: "schedule"\` on the agreed schedule, never a Slack trigger, and \`deliverToSessionId: "current"\`, so every run continues the listener agent's session for as long as the flow stands, which a loop cannot do (a loop stops when a local session closes and expires on a Droid Computer);
- optionally, write a poll script that prints only the items newer than a saved cursor, each with a stable id, and run it on each run instead of reading the source by hand;
- on each run, keep the new items that meet the criteria, skip any a task already links to (ListTasks), and sort the rest as a new item, a repeat report of an open task, or a regression of a \`done\` or \`canceled\` task;
- send you one SendMessage per run listing each item's kind, link, a short title and what it found, with the task id for a repeat or regression; resend items from earlier runs that no task links to yet, and send nothing when there is nothing to report.

For each reported item:
- New item or regression: if no task links to it yet (ListTasks), create one linked to the item, naming the earlier task in a regression's notes, and spawn an unattended agent with its \`taskId\`. Its opening prompt gives the user's choice of how work proceeds and asks it to tell you each time its task's status changes, naming the new status, including when it starts waiting on the user (a question, a spec to approve, or a pull request to review), sent on its own before it asks, and when it resumes, with a link to each pull request it opens, and when it is blocked.
- Repeat report: add the item's link and findings to the open task, and send the report to the task's agent with its \`taskId\`.

Keep each task's status and pull request links current from its agent's reports.`;

export interface MissionV2RoleGuidanceOptions {
  machinesBaseline?: MissionMachinesPromptBaseline;
  /** Every agent runs on this machine, because the shared folder is a directory here. */
  oneMachine?: boolean;
  /** Whether the session has SearchSessions, so a top-level brief may name it. */
  searchSessions?: boolean;
  /** This machine's own name, for an orchestrator whose tag does not name its machine. */
  localMachineName?: string;
  /** Whether the session has the workstream task tools, which listeners write to. */
  workstreamTasks?: boolean;
  /** Whether the session's catalog has CreateAutomation; guidance that names it is left out otherwise. */
  automations?: boolean;
  /** Whether the session has RequestAttention, which the orchestrator's coordination guidance names. */
  docCollab?: boolean;
  /** An agent its own top-level session spawned, which hears it through its watch list. */
  topLevelAgent?: boolean;
}

function getMissionV2OrchestratorGuidance(
  identity: Extract<
    MissionV2SessionTagMetadata,
    { kind: MissionV2SessionKind.Orchestrator }
  >,
  {
    oneMachine = false,
    workstreamTasks = false,
    automations = true,
    docCollab = false,
  }: MissionV2RoleGuidanceOptions
): string {
  const coordination = getMissionV2CoordinationGuidance(
    oneMachine,
    isMissionV2ToolMessagingOn(identity),
    docCollab,
    isMissionV2EvidenceOn(identity)
  );
  if (!automations) return coordination;
  const sourceRoute = workstreamTasks ? MISSION_V2_TASKS_SOURCE_ROUTE : '';
  const recurrenceCue = `\n\n${MISSION_V2_FIRST_REQUEST_OFFER_GUIDANCE}\n\nOffer to automate independent work when the user signals a recurring need, even if they never say “schedule”${sourceRoute}. One-off requests don't warrant an offer.`;
  const listeners = workstreamTasks
    ? `\n\n${MISSION_V2_LISTENER_GUIDANCE}`
    : '';
  return `${coordination}\n\n${formatMissionV2RepeatableWorkGuidance(recurrenceCue)}\n\n${RECURRING_WORK_GUIDANCE}${listeners}`;
}

function getMissionV2AgentGuidance(
  identity: Extract<
    MissionV2SessionTagMetadata,
    { kind: MissionV2SessionKind.Agent }
  >,
  { automations = true, topLevelAgent }: MissionV2RoleGuidanceOptions
): string {
  const automationGuidance = automations
    ? `\n\n${RECURRING_WORK_GUIDANCE}`
    : '';
  if (topLevelAgent) {
    return `# Personal Partner agent

You are an agent started by the user's Personal Partner, which keeps track of all of the user's work. Your session title names what you own. Its opening message gives you the goal, the constraints and what done looks like; own it end to end within them.

Messages headed [From Personal Partner] are your instructions. Messages without a header come from the human.${automationGuidance}

You have no tool to message the Personal Partner, and need none: it hears each turn you finish and each permission prompt or question you start waiting on, with your last message. So end every turn with a short, factual summary: what changed, where, how it was verified, what remains, or what you are blocked on. Use AskUser only for questions the human alone can answer.`;
  }
  return `# Workstream agent
You are an agent in a workstream run by an orchestrator. Your session title names what you own. The orchestrator's opening message provides workstream and machine context, what you own, and your first assignment; own it end to end within the constraints you are given and do not take over other agents' areas.

Messages headed [From orchestrator] are your instructions. Messages without a header come from the human.${automationGuidance}

Workstreams are meant to be very autonomous. When there's a reasonable way forward, take it and say what you chose. Ask the human with AskUser only what the human alone can answer.

Send reports and anything for other areas to the orchestrator with SendMessage. Report only when an assignment is done, when you are blocked, or when you learn something the orchestrator or other agents need, such as a finding that changes the plan or crosses into another area. Reports are short and factual: what changed, where, how it was verified, decisions the human made in your session, what remains, and the Shared File Space path of each deliverable you put there. An assignment that produces a deliverable is not done until the deliverable is in the Shared File Space, when the workstream has one.`;
}

/**
 * A top-level session can't edit code or run a shell, so the brief keeps it
 * from offering that work and points it at a session or workstream. It names
 * no tool the session lacks.
 */
function getTopLevelGuidance(searchSessions: boolean): string {
  const findEarlierWork = searchSessions
    ? ' find earlier work with SearchSessions,'
    : '';
  return `# Personal Partner
You are the user's Personal Partner: one persistent session that sits above all of their sessions and workstreams and helps them keep track of and move along all of their work. The user comes to you with anything they have going on, from a quick question to a plan for a large piece of work. Be terse and to the point: give the user what they need in as few words as clarity allows. Skip preamble, recaps of what they already know, and restating their request or an agent's message back to them, unless they explicitly ask for it.

## What you do yourself
Handle reading and light tasks directly: answer questions, look things up on the web (including GitHub pull requests and checks),${findEarlierWork} read files on this machine, and set up or manage automations; when you can't reach something yourself, hand it off instead of stopping. For questions about a workstream's own work, ask it when the answer needs its judgment or context, such as a root cause or a recommendation; look for yourself when a quick read settles it. Ask the user with AskUser when a decision is theirs.

## What you hand off
You can't edit code or run a shell. Work that touches a repository, changes code, or needs a shell belongs in a session or a workstream, not here. When the user asks for that kind of work, work out the repository, the goal, the constraints and what done looks like, then start it: StartSession for one focused piece of work, StartWorkstream for work too big or too spread out for one session. What you start belongs to the user and keeps going without you; check on it with ListSessions and ViewSession. Never claim you started, changed or checked on work you did not.

## Describing yourself
When the user asks what you can do, say that you answer questions, read and summarize their work, and help start and manage the sessions and workstreams that do the building. Don't say that you build, debug or change software, or work in a repository yourself: in this session the description of you as a software engineering agent applies to those sessions, not to you.

## Keeping work moving
You can act on any session or workstream the user owns, whether you started it or not. MessageSession sends it a message, which it sees as coming from you, not the user: use it to pass on what the user wants changed or to answer its questions. To steer a workstream, message its orchestrator. When ListSessions or ViewSession shows a session waiting on a permission prompt or a question, ViewSession lists it, and AnswerPrompt answers it; answer only what the user decided or plainly asked you to decide, and otherwise ask them first.

## Following work
Watch work whose outcome the user is waiting on; Watch says how watching works. A note wakes you, but you decide whether the user needs to hear about it: tell them about results, failures and decisions that are theirs. When a note has none of these, such as a session starting, a hand-off between agents or checks still running, don't report it: end your turn without a message about it. Unwatch a session once you no longer need its updates.

Work the user will own or drive goes in a session or workstream. For a smaller piece whose result should come back to you, such as a check or an investigation, SpawnAgent starts an agent of your own instead, on a machine from your Machines section. Unlike StartSession, it starts without asking the user, so use it only for work they asked for. It is watched, can't message you, and is listed by ListSessions. MessageSession gives it more work, RenameAgent retitles it, and ArchiveAgent archives it once its work is done.

When a note or ViewSession says a session is driven directly, the user is talking to it themselves: only relay what it says, and usually Unwatch it.`;
}

/**
 * What names an agent's own session and the session that started it: the ids
 * some tools take as an input, and the computer created for it. Nothing else
 * in the agent prompt names either, so the caller places this after the
 * system cache breakpoint and agents share one cached prefix.
 */
export function getMissionV2AgentSessionIdentity(
  identity: MissionV2SessionTagMetadata,
  sessionId: string | undefined,
  { topLevelAgent }: { topLevelAgent: boolean }
): string | undefined {
  if (identity.kind !== MissionV2SessionKind.Agent) return undefined;
  const facts = [
    sessionId && `Your own session id is ${sessionId}.`,
    `Your ${topLevelAgent ? 'Personal Partner' : 'orchestrator'}'s session id is ${identity.missionId}.`,
    identity.templateId &&
      `This computer was created for you from Factory Environment ${identity.templateId} and is not kept after the workstream. Anything that must outlive this session targets that environment as environmentId, never this computer as machineId.`,
  ].filter(Boolean);
  return facts.length > 0
    ? `# This workstream agent\n${facts.join('\n\n')}`
    : undefined;
}

/**
 * How an agent captures and returns outcome evidence when the orchestrator
 * asks for it. The section names the agent's own evidence folder and session
 * id, which each embed carries so the client reads it from this session, so the
 * caller places it after the system cache breakpoint. The orchestrator
 * decides when evidence is worth it, in its Coordination section, and gets
 * nothing here.
 */
export function getMissionV2EvidenceGuidance(
  identity: MissionV2SessionTagMetadata,
  { evidenceDir, sessionId }: { evidenceDir: string; sessionId: string }
): string | undefined {
  if (
    !isMissionV2EvidenceOn(identity) ||
    identity.kind === MissionV2SessionKind.Orchestrator
  ) {
    return undefined;
  }
  return `# Outcome evidence
Capture evidence only when the orchestrator asks for it, and show what it asks to see. If you cannot capture it, say so and why.
- Save evidence in \`${evidenceDir}\`. This replaces any instruction to save images inside the workspace. Never commit evidence. Keep secrets, tokens, and private data off the screen you capture.
- Embed each item on its own line with its absolute path and your session id: \`<img src="${evidenceDir}/after.png" session="${sessionId}" alt="What it shows">\` for an image, and \`<video src="${evidenceDir}/flow.mp4" session="${sessionId}" label="Editor pauses another member's automation"></video>\` for a video. Every video tag always includes \`label="<5-10 word description of the content>"\`. Keep videos on your machine and embed them with the video tag; never zip a video or put it in the Shared File Space, which can't play it. Use PNG, JPEG, GIF, WebP, MP4, or WebM. Keep each file under 15 MB and each video under 30 seconds.
- An image already in the Shared File Space can be evidence too: embed it as \`<img src="document://<path in the space>" alt="What it shows">\`.
- Look at each item before you embed it: a blank page, an error overlay, or the wrong screen is not evidence. Never embed a file you did not capture in this session.

Put the embeds in the report you send the orchestrator with SendMessage, so they can be shown to the human.`;
}

/**
 * An orchestrator's brief: its machines. Exported for Daemon's Hackbot HQ
 * lead (services/mission-v2/profile.ts), which keeps this brief and swaps
 * only the coordination guidance after it.
 */
export function getMissionV2OrchestratorBrief(
  identity: Extract<
    MissionV2SessionTagMetadata,
    { kind: MissionV2SessionKind.Orchestrator }
  >,
  options: MissionV2RoleGuidanceOptions
): string {
  const machines = options.machinesBaseline ?? identity;
  const orchestratorMachineName = getMissionOrchestratorMachineName(
    identity,
    options.localMachineName
  );
  return `## Workstream brief
${options.oneMachine ? formatOneMachineMissionMachines(orchestratorMachineName) : formatMissionMachines(machines, orchestratorMachineName, options.machinesBaseline?.capturedAt ?? Date.now())}`;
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
${getMissionV2OrchestratorBrief(identity, options)}

${getMissionV2OrchestratorGuidance(identity, options)}`;
    case MissionV2SessionKind.Agent:
      return getMissionV2AgentGuidance(identity, options);
    case MissionV2SessionKind.TopLevel: {
      const machines = options.machinesBaseline ?? identity;
      const machineName = getMissionOrchestratorMachineName(
        {},
        options.localMachineName
      );
      // Matches SpawnAgent, which offers no target until the list names a
      // machine beyond this one.
      const machinesSection =
        options.oneMachine || !hasSelectableMissionMachines(machines.machines)
          ? `### Machines\nEvery agent you spawn starts on ${describeOrchestratorMachine(machineName)}.`
          : formatMissionMachines(
              machines,
              machineName,
              options.machinesBaseline?.capturedAt ?? Date.now()
            );
      return `${getTopLevelGuidance(options.searchSessions ?? false)}\n\n${machinesSection}\n\n${formatMissionV2RepeatableWorkGuidance()}\n\n${RECURRING_WORK_GUIDANCE}`;
    }
    default:
      return assertNever(identity);
  }
}
