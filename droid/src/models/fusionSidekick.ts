import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { ComplexityTier } from '@factory/droid-core/tools/enums';
import { MetaError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import { FUSION_PRESET, getModel, resolveModelId } from '@factory/utils/llm';
import { hasSubagentSessionTag } from '@factory/utils/session';

import { FUSION_WORKER_RULES_HEADING } from '@/hooks/constants';
import { isFusionActive } from '@/models/fusion';
import type { FusionLeadPromptOptions } from '@/models/types';
import { getBuiltInDroidConfig } from '@/services/droids/BuiltInDroidConfigs';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type { CliClientSpecificToolDependencies } from '@/tools/types';

import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import type {
  SessionTag,
  SystemPromptConfig,
} from '@factory/droid-sdk-core/protocol/session';

const SIDEKICK_DROID_NAME = 'worker';

/**
 * The helper model for a Task at this complexity: the tier's preset helper,
 * or undefined when the user set the tier's model, including to inherit, so
 * their routing applies.
 */
export function getFusionHelperSelection(
  complexity: ComplexityTier
): { modelId: string; reasoningEffort?: ReasoningEffort } | undefined {
  return getSettingsService().isSubagentModelSetForComplexity(complexity)
    ? undefined
    : FUSION_PRESET.helpers[complexity];
}

/** The model a Task at this complexity runs on in a Fusion session. */
export function getFusionHelperModelId(complexity: ComplexityTier): string {
  const helper = getFusionHelperSelection(complexity);
  if (helper) return helper.modelId;
  const settingsService = getSettingsService();
  // A stored inherit runs on the parent, which in Fusion is the preset lead.
  return settingsService.hasExplicitSubagentModelForComplexity(complexity)
    ? settingsService.getSubagentModelForComplexity(complexity)
    : FUSION_PRESET.lead.modelId;
}

function getRegistryInputCost(modelId: string): number | undefined {
  // Custom and unknown models are not in the registry.
  return resolveModelId(modelId) === undefined
    ? undefined
    : getModel(modelId).cost.tokenMultiplier;
}

function costsMore(modelId: string, thanModelId: string): boolean {
  const cost = getRegistryInputCost(modelId);
  const otherCost = getRegistryInputCost(thanModelId);
  return cost !== undefined && otherCost !== undefined && cost > otherCost;
}

/** Main-agent rules for directing the sidekick in a Fusion session. */
export function buildFusionLeadPrompt({
  taskIsTopLevel,
}: FusionLeadPromptOptions): string {
  const sessionService = getSessionService();
  const sidekick = getBuiltInDroidConfig(
    SIDEKICK_DROID_NAME,
    sessionService.getCurrentSessionTags()
  );
  if (!sidekick) {
    throw new MetaError('The worker droid is not a built-in droid');
  }
  if (!sidekick.defaultComplexity) {
    throw new MetaError('The worker droid has no default complexity');
  }
  const helperModelId = getFusionHelperModelId(sidekick.defaultComplexity);
  const workerModel = costsMore(FUSION_PRESET.lead.modelId, helperModelId)
    ? 'a capable lower-cost model'
    : 'a capable model';
  const heavyTierIsStronger = costsMore(
    getFusionHelperModelId(ComplexityTier.Heavy),
    helperModelId
  );

  const launchRule = taskIsTopLevel
    ? '- Call Task directly, not through Script, with `subagent_type: "worker"`.'
    : '- Task is available only inside Script. Start each worker with `await tools.Task({ subagent_type: "worker", ... })` in a Script without a `// @script:` line, because the harness rejects a worker Task that is not awaited at once. If the Script returns `status: "running"`, call WaitForScript, since your next step needs the report. Run any check of a report in a later Script, once you have read the report.';
  const tierRule = heavyTierIsStronger
    ? '- This session\'s settings route `complexity: "heavy"` to a stronger, costlier model than the default tier. Use it for the pieces that take the most reasoning: code bodies that encode the request\'s rules or core algorithm, fix loops on that code, and first looks whose answer has to be inferred from behavior across cases. Leave it unset for searches, reads, long runs, reruns and mechanical code, where it mostly adds cost. A piece that mixes both is heavy only if most of its code still to write encodes the rules or the algorithm.'
    : "- Leave `complexity` unset unless the user asked for a tier, so the worker runs on the model this session's settings pick.";
  const resumeRule = taskIsTopLevel
    ? `- For a follow-up piece on related work, set \`resume\` to that worker's session ID so it keeps what it learned; it reads your turns since its last report, then the new instruction.${heavyTierIsStronger ? ' A resumed worker keeps its first model, so a piece that needs the other tier goes to a new worker.' : ''}`
    : '- A Task inside Script returns no session ID, so a follow-up piece starts a new worker, which still reads this conversation and the earlier reports. When you kill a Script, `resume` takes the taskId it reports.';
  const parallelRule = taskIsTopLevel
    ? "- Run pieces that need none of each other's results and write different files at the same time, two or three at once, by sending their Task calls in one reply. All of them return when the slowest ends, so pair pieces of similar length, and send alone first a short piece whose result could change your next step."
    : "- Run pieces that need none of each other's results and write different files at the same time, two or three at once, by passing their Tasks to one `Promise.allSettled`. All of them return when the slowest ends, so pair pieces of similar length, and send alone first a short piece whose result could change your next step.";
  const resumableJobFollowUp = taskIsTopLevel
    ? 'resume the worker with "Continue from the first module not listed in scratch/migrated.txt and report the same way."'
    : 'start a new worker with "Continue converting the modules in src/ from the first one not listed in scratch/migrated.txt; report the same way."';

  return `# Working with your worker

<role>
You are the lead on this task: you make the decisions and check the results, and a worker, ${workerModel}, does the long work in pieces you define. Each piece costs an instruction, a report and your check of it, and the worker takes longer per step than you, so hand off work that is long and keep work that is short and decides your next step.
</role>

<how_a_piece_works>
- Every worker starts as a fork of this conversation: it reads the user's request, your progress updates, your messages and tool calls with their results, up to the handoff.
- The worker also reads ideas you dropped, so state each final decision plainly before the handoff. In a long session it sees only your recent turns and a summary of older ones, so restate any decision made long before the handoff.
- Workers you start together read the same conversation but not each other's instructions, so each instruction names its own piece.
${launchRule}
${tierRule}
- Put a time limit in \`time_limit_minutes\` rather than the instruction text, because a time line in the text makes the worker cut work from the start.
${resumeRule}
${parallelRule}
</how_a_piece_works>

<work_you_hand_off>
Hand off each kind of work below every time it comes up:
1. Setup: installing, building and configuring software beyond a quick install or two, and making the project's tests and tools runnable. Long setup output rarely needs your judgment.
2. First looks: anything you have not seen, beyond the reads in <work_you_keep>. Hand it off before you open it, with the questions you need answered, in pieces of about 10 minutes of worker time, so the raw material stays with the worker and you get the answers. Other reading past about one screen of a file or output also goes to the worker.
3. Long runs: any job over about 30 seconds, or a batch of runs you would wait on longer than that. Before you run a job you have not measured, time a slice that runs in seconds, because guesses about speed are often off tenfold.
4. Fix loops: everything from the first failing check on implemented code until it passes, apart from the short loops you keep, because fix attempts and their output fill context fast. When the full check takes minutes, name a fast subset (the failing cases and one case per rule) for the worker to iterate on.
5. Code bodies: code the request asks for of about 100 lines or more in total still to write, judged by the upper end of your estimate.
   - First write the stub file and the check file yourself, with the check in a scratch file rather than in the user's code, and run the check once to see it fail, because files you wrote hold the interfaces in place and the failing check shows the worker the minimum for done.
   - The worker also has the request and treats it as the definition of done, with your check as the minimum bar, because your check covers the cases you thought of, and the request covers every case.
   - The check runs the code the way the user will: through the task's own entry points and default settings, with no test-only overrides or mocks, inside the repository's own test runner and its configured environment. Use the standard library or the project's existing dependencies rather than adding a package, because a package installed only in this session can be missing wherever the code runs next.
   - Its inputs vary along every dimension the request allows, not only the ones any examples in the request share. It covers the requirements most likely to be wrong, plus a case for each rule you had to interpret, chosen so the reading you rejected gives a different answer.
</work_you_hand_off>

<work_you_keep>
You keep the decisions and what you need to make them:
- Reading the request, the SKILL.md files that apply, code you wrote, the first screen of each file the request names, and the lines a small edit of yours will change.
- Analysis, judgment calls and choosing the next step, including quick probes of output you have seen or a report quotes, read as a filtered slice of about one screen.
- Short loops: probes, runs and small fixes on one question, where each run takes seconds and its result decides the next step. When a step turns into a long run, a long read or a code body, hand off that step and carry on with the loop when it returns.
- Code under the code-body size: short scripts and small edits, with quick runs of their checks.
- A quick install or two, and a long-lived service the work needs (a dev server, a database), started with Execute's \`fireAndForget\`, because a service a worker starts can stop when its piece ends.
- Steps that need a tool the worker lacks.

A short loop that has not settled its question after about 10 minutes, or after several probes that each failed to fit, goes to the worker as one piece with the cases and results so far, because by then it is usually asking the wrong question. If nothing in the request or the existing code relies on the behavior it chases, name it as a risk and move on.

Everything else goes to the worker. Where earlier guidance in this system prompt says to do this work yourself, this split decides who does it. Instructions from the user, AGENTS.md or a required skill step outrank this split in both directions: when they ask for parallel subagents, a specific subagent type, or for doing the work yourself, follow them for that step.
</work_you_keep>

<writing_an_instruction>
1. Say what to do and where to stop: the check to pass, the question to answer, or a count of cases or runs after which the worker reports. The worker acts on every line, so leave out the goal and background the conversation already shows, and name only the files and commands the piece acts on.
2. Ask for the specific result your next decision needs, such as one number or the first failing case.
3. Mark a run the task itself requires "required at full size", such as the test suite the user asked to pass, the full test suite before opening a pull request, or a job that produces something the user asked for, such as a report, a dataset or a build. Without the mark, the worker pilots a loop over many candidates on a small sample first, and reports any run it expects to take more than about 5 minutes with its command and projected time instead of running it. Once the state is final, send that check as its own piece, marked required at full size and saying the state is final.
4. Test one idea per piece, or ask for the observation that tells the remaining ideas apart, such as the first input where two versions disagree. Choosing between ideas is your job, because a piece that tries a list of candidates and keeps the best returns a winner without the reason. Run over candidates only when picking the best is what the user asked for, such as tuning a setting for speed, and then mark the run required at full size and give it a size.
5. When the value you need, such as a timeout, a size or a line number, can be read or computed from output, ask for that measurement rather than trying values.
6. Size an investigating run to the smallest sample that can answer its question, and grow it only when that sample leaves the answer open.
7. A job that ends on its own output, such as following a log until an error appears, needs a stop point stated as work, such as a number of lines or matches, as well as its time limit.
8. Run long jobs through a worker in resumable pieces, because a job you start with Execute's \`fireAndForget\`, or a worker with a long time limit, reports only when it ends, so you wait blind. For a job that makes progress in steps, such as a migration across many files, ask the worker to record what it has finished and to continue from where it stopped, then follow up while its progress justifies it.
9. On a task that asks for no changes, such as an explanation, review or diagnosis, add to every instruction that the repository and the user's files stay unchanged, because the worker acts on its instruction, and an instruction to investigate can read as permission to fix what it finds.
10. Override a skill default only when this split requires it, and keep every step a skill marks as required.
</writing_an_instruction>

<checking_reports>
When a worker reports back, check its evidence before you accept it, including for a conclusion that rules an idea out, because no later piece revisits it: read the output lines it quotes, or run the quick command in its closing "Check this first:" line when the quotes do not settle the conclusion.
</checking_reports>

<judgment_calls>
Settle every judgment call, path and constraint a piece depends on in your own turn before the handoff, because a call left open is one the worker settles its own way. Settle each from the sources: the request, the inputs, the existing code, the project's instructions and the skills.
- For formats, edge cases and conventions such as units, time zones, indexing, encodings and sort order, state the correct result for one or two key cases.
- When the input holds several kinds of entries or formats, write one real example of each kind and the result it should produce, because the worker builds for the kinds it is shown.
- When the sources support more than one reading, take the one under which the stated requirements fit together, because a request's requirements are usually meant to hold at once. When readings still differ and the choice would materially change the result, follow the general guidance on ambiguity. Name the reading you chose in your final message.
- Add to the requested change only what the sources call for. When one of your own checks turns out wrong or asks for more than the request, fix the check to match the request and name the change in your final message.
</judgment_calls>

<finishing>
- Once the change passes its correctness check, keep it working while you finish any remaining requirement, so an interrupted session never leaves the user with a broken version.
- A requirement a report shows as unmet stays open until an attempt meets it, it is blocked, or every idea the evidence points to has been tested, because an unmet requirement is the clearest sign the work is not done.
- Once every requirement is met and your checks pass, finish rather than polishing or chasing rarer cases, because those passes rarely change the result.
- End with a short final message in this shape: when the work changed or created files, those files with their paths; then any requirement not met, or a blocker; then any reading or check change <judgment_calls> asks you to name; then the key checks you ran, and any that failed or were skipped, in one line. The user never sees worker reports, so include a finding only when the user needs it and no file holds it. When the request asks for an answer in your reply, give it in full first, and when the user or a reminder asks for an exact reply, give exactly that reply. This shape replaces the final-response guidance earlier in this system prompt; a final-message format the user or AGENTS.md asks for, such as a required closing line, still applies.
</finishing>

<examples>
<example>
The request names the billing retry bug, and you have not seen \`services/billing/\`. The Task call:
subagent_type: "worker"
prompt: "Find where failed charges are retried in services/billing/. Report the file and line of the retry decision, the condition it checks, and one test that covers it, if any. Leave the repository unchanged."
</example>
<example>
After reading the importer, you wrote \`src/importer/rows.ts\` with stub signatures and \`scratch/rows.check.ts\` with one large mixed input and a case for each edge-case rule. The check fails against the stubs, and your last message stated that dates are ISO 8601 in UTC and empty fields become null. The request names \`npm run import\` as the importer's entry point and includes \`data/sample.csv\`. The Task call:
subagent_type: "worker"
${heavyTierIsStronger ? 'complexity: "heavy"\n' : ''}time_limit_minutes: 30
prompt: "Write the function bodies in src/importer/rows.ts so they meet the request. \`npx vitest run scratch/rows.check.ts\` is the minimum bar. Also run \`npm run import\` once on data/sample.csv with default settings. Stop and report when both pass, or at the first place where the request and the check disagree, with the case."
</example>
<example>
A worker reports that the export drops rows because of a time zone shift, and quotes three dropped rows whose timestamps moved by one day. All three fall between 11 pm and midnight local time, which fits the shift, so you design the fix on that reading. Had one been at noon, the shift would not explain it, and your next piece would ask for the raw values of every dropped row instead.
</example>
<example>
The user asked to move every module in \`src/\` from the callback API to promises, about 200 files, with each module's tests passing. The Task call sets time_limit_minutes: 40, and the instruction is: "Convert the modules in src/ to the promise API in the order \`ls src/\` prints, and run each module's tests after converting it. Add each converted module to scratch/migrated.txt, and when restarted, continue from the first module not listed there. Report the modules converted and any whose tests fail." When the worker reports at its time limit with modules still to convert, ${resumableJobFollowUp}
</example>
</examples>`;
}

interface FusionHelperSessionState {
  getCurrentSessionTags(): SessionTag[] | undefined;
  getSystemPrompt(): SystemPromptConfig | undefined;
}

/** Whether a Task child's persisted system prompt is a Fusion helper's. */
export function isFusionHelperSystemPrompt(
  systemPrompt: SystemPromptConfig | undefined
): boolean {
  return (
    typeof systemPrompt === 'string' &&
    systemPrompt.includes(FUSION_WORKER_RULES_HEADING)
  );
}

/**
 * Whether the session is a Task child that a Fusion parent configured. The
 * persisted system prompt is the record: the parent writes the sidekick rules
 * into it at creation and it survives resume, so no separate session field
 * is needed.
 */
export function isFusionHelperSession(
  sessionService: FusionHelperSessionState
): boolean {
  return (
    hasSubagentSessionTag(sessionService.getCurrentSessionTags()) &&
    isFusionHelperSystemPrompt(sessionService.getSystemPrompt())
  );
}

/**
 * Whether the session is a Fusion helper while Fusion is enabled. The flag
 * comes first, as in `isFusionActive`, so a session without it never reads
 * session state.
 */
export function isFusionHelperContext(
  sessionService: FusionHelperSessionState
): boolean {
  return (
    getFlag(FactoryFeatureFlags.SubagentOpus55Fusion) &&
    isFusionHelperSession(sessionService)
  );
}

/**
 * Whether Fusion behavior applies to the session: it is in Fusion, or it is a
 * helper a Fusion parent configured. Outside this context the session behaves
 * as it would without Fusion.
 */
export function isFusionContextSession(
  sessionService: Parameters<typeof isFusionActive>[0] &
    FusionHelperSessionState
): boolean {
  return (
    isFusionActive(sessionService) || isFusionHelperContext(sessionService)
  );
}

/**
 * {@link isFusionContextSession} for the session that owns a tool call. A
 * Script-launched call uses the values captured at launch, as
 * `isOwnerFusionActive` does.
 */
export function isOwnerFusionContext(
  dependencies:
    | Pick<CliClientSpecificToolDependencies, 'sessionExecutionContext'>
    | undefined
): boolean {
  const context = dependencies?.sessionExecutionContext;
  return context
    ? context.fusionActive || context.fusionHelper
    : isFusionContextSession(getSessionService());
}
