import { ToolPayloadPolicy } from './enums';

import type {
  LocalSignalsRubricTranscriptPolicy,
  ToolPayloadOptions,
} from './types';

export const LOCAL_SIGNALS_DEGRADED_OUTCOME = 'degraded';

/**
 * How each Local Signals rubric wants its classifier window prepared. One
 * table for the CLI live path and the signals-async engine, so a rubric reads
 * the same transcript shape wherever it runs:
 * - `toolPayloads`: artifact attribution needs the PR URL / ticket key /
 *   commit hash that only the tool output names; the abbreviated transcript
 *   scored 61% recall on the session-attribution bench against 83% with
 *   payloads shown. Dialogue-judging rubrics keep the cheaper abbreviated form.
 * - `messageIds`: friction cites per-message ids in `relatedEventIds`.
 * - `issueTrackerContext`: only the tracker-attributing rubric is told which
 *   tracker the organization uses.
 */
export const LOCAL_SIGNALS_RUBRIC_TRANSCRIPT_POLICY: Readonly<
  Record<string, LocalSignalsRubricTranscriptPolicy>
> = {
  intent_completeness: {
    toolPayloads: true,
    messageIds: false,
    issueTrackerContext: true,
  },
  friction: {
    toolPayloads: false,
    messageIds: true,
    issueTrackerContext: false,
  },
  expertise: {
    toolPayloads: false,
    messageIds: false,
    issueTrackerContext: false,
  },
};

/**
 * Which rubrics ask for the multi-artifact arrays by default. Only the intent
 * rubric has PR / ticket slots to extend: on the session-attribution bench the
 * arrays took session-level PR recall from 68.5% to 88.9% and PR precision
 * from 78.8% to 100% at +1.5% tokens per call. The org's `multipleArtifacts`
 * config entry overrides it per rubric (`resolveRubricMultipleArtifacts`).
 */
export const LOCAL_SIGNALS_RUBRIC_MULTIPLE_ARTIFACTS: Readonly<
  Record<string, boolean>
> = {
  intent_completeness: true,
};

/**
 * The tool-payload exposure `serializeForClassifier` applies by default. Tuned
 * on the session-attribution bench for the `intent_completeness` rubric: it
 * recovers most of the artifact keys the abbreviated transcript misses at
 * roughly 1.2x the classifier input, where showing every payload costs over 2x
 * for no further recall.
 */
export const CLASSIFIER_TOOL_PAYLOADS: ToolPayloadOptions = {
  // 600 head + 600 tail keeps a `gh pr create` URL on the last line and a
  // commit subject on the first.
  clip: 1200,
  tools: {
    // Results dominate tool payload volume and the largest sources (Read,
    // Grep, WebSearch, Skill, FetchUrl) carry no artifact keys; leaving them
    // abbreviated is most of the cost difference against showing everything.
    '*': ToolPayloadPolicy.None,
    // Shell is where PR URLs and commit hashes surface; narrowed to VCS and
    // tracker commands by `commandFilter` below.
    Execute: ToolPayloadPolicy.Both,
    Bash: ToolPayloadPolicy.Both,
    // Subagent prompts and results carry the PR or ticket the delegate made.
    Task: ToolPayloadPolicy.Both,
    TaskOutput: ToolPayloadPolicy.Both,
    // The question and the answer both name what the user actually accepted.
    AskUser: ToolPayloadPolicy.Both,
    // Plans name a ticket only occasionally; shown only when one does.
    TodoWrite: ToolPayloadPolicy.Ids,
    // The URL is the artifact; the fetched page body is noise.
    FetchUrl: ToolPayloadPolicy.Input,
    automations_create: ToolPayloadPolicy.Input,
    // Backfills still read this name from persisted sessions.
    CreateAutomation: ToolPayloadPolicy.Input,
    // Tracker and VCS connector tools (`<slug>__…` and `<slug>___…` both start
    // with `<slug>__`): the request and the created or updated entity.
    'linear__*': ToolPayloadPolicy.Both,
    'jira__*': ToolPayloadPolicy.Both,
    'atlassian__*': ToolPayloadPolicy.Both,
    'github__*': ToolPayloadPolicy.Both,
    'githubenterprise__*': ToolPayloadPolicy.Both,
    'ghes__*': ToolPayloadPolicy.Both,
    'gitlab__*': ToolPayloadPolicy.Both,
    'gitlabselfhosted__*': ToolPayloadPolicy.Both,
    'gh__*': ToolPayloadPolicy.Both,
  },
  // `gh`, `linear` and `jira` must be invoked as a command (a subcommand
  // follows, nothing word-like precedes) so `echo gh` or `cat linear-dev.md`
  // does not qualify; `git` is anchored by its subcommand list instead.
  commandFilter:
    /(?<![\w/.@-])(?:gh|linear|jira)\s+[a-z][\w-]*|\bgit\b(?:\s+-C\s+\S+)?\s+(?:push|log|branch|rev-parse|status|commit|show|remote|fetch|pull|cherry-pick|rebase|merge|describe|ls-remote)\b|\bcurl\b.*(?:github|linear|atlassian)/,
  commandFilterPolicy: ToolPayloadPolicy.None,
  // Only the command line: Execute's summary/riskLevel/timeout add no artifacts.
  inputFields: { Execute: ['command'], Bash: ['command'] },
};
