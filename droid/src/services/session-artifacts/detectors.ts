import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { fetchUrlTool } from '@factory/droid-core/tools/definitions';
import { EXECUTE_CLI_TOOL_ID } from '@factory/droid-core/tools/definitions/cli/constants';
import {
  SessionArtifactAction,
  SessionArtifactKind,
  SessionArtifactProvider,
  SessionArtifactSource,
} from '@factory/droid-sdk-core/protocol/session';
import { logWarn } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import { toolResultText } from '@factory/utils/messages';
import {
  createSessionArtifact,
  findUrlsInText,
  isStrongerSessionArtifactAction,
  parseSessionArtifactUrl,
} from '@factory/utils/sessionArtifacts';
import { dequoteShellWord } from '@factory/utils/shell';

import { getSessionService } from '@/services/SessionService';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import { connectorToolNameFromId } from '@/tools/executors/client/connectors/connector-tool-registry';

import type { SessionArtifact } from '@factory/droid-sdk-core/protocol/session';

/**
 * Upper bound on artifacts a single tool call may contribute. A creation call
 * yields one artifact; anything beyond a handful is a listing or an echo of
 * the input, not something the session made.
 */
const SESSION_ARTIFACTS_PER_TOOL_CALL_MAX = 5;

// MCP registry ids are built inline as `mcp_<server>_<tool>` (McpService).
const MCP_TOOL_ID_PREFIX = 'mcp_';
/**
 * Verbs that say what a connector or MCP tool does to its target. MCP servers
 * are third-party and name tools in snake_case, camelCase, or kebab-case
 * (`create_pull_request`, `createJiraIssue`, `notion-create-pages`), so the
 * verb is matched at a word boundary in any of those spellings.
 */
const TOOL_VERB_PATTERN =
  /(?:^|[_-])(create|add|update|edit|patch|reopen|approve|assign|comment|close|merge|delete|archive|trash|get|read|fetch|view|retrieve)(?=[A-Z_-]|$)/g;
/**
 * The artifact (or part of one) a tool name ends with. A read-only facet
 * after the noun (`get_pull_request_diff`, `get_pull_request_files`) still
 * addresses that one artifact. Notion links a database like a page, so
 * `create_database` makes an artifact too.
 */
const TOOL_NOUN_PATTERN =
  /^[A-Za-z_-]*?(pull[_-]?request|merge[_-]?request|issue|page|database|comment|review|note)(s?)([_-](?:diff|files|status|checks|details|branch))?$/i;
/**
 * GitHub's MCP server consolidates its tools as `<noun>_read` / `<noun>_write`
 * and takes the operation as a `method` argument (`pull_request_read` with
 * `get_diff`, `issue_write` with `update`).
 */
const NOUN_FIRST_TOOL_PATTERN =
  /(?:^|[_-])(pull[_-]?request|issue|page)(?:[_-](review|comment))?[_-](read|write)$/i;
// Verbs and subcommands map to actions by the lifecycle-state rule on
// `SessionArtifactAction`: only close, merge, and delete change the state;
// reopen, ready, approve, lock, and the like leave the artifact open and so
// count as updates.
const TOOL_VERB_ACTIONS: Readonly<Record<string, SessionArtifactAction>> = {
  create: SessionArtifactAction.Create,
  add: SessionArtifactAction.Update,
  update: SessionArtifactAction.Update,
  edit: SessionArtifactAction.Update,
  patch: SessionArtifactAction.Update,
  reopen: SessionArtifactAction.Update,
  approve: SessionArtifactAction.Update,
  assign: SessionArtifactAction.Update,
  comment: SessionArtifactAction.Update,
  close: SessionArtifactAction.Close,
  merge: SessionArtifactAction.Merge,
  delete: SessionArtifactAction.Delete,
  archive: SessionArtifactAction.Delete,
  trash: SessionArtifactAction.Delete,
  get: SessionArtifactAction.View,
  read: SessionArtifactAction.View,
  fetch: SessionArtifactAction.View,
  view: SessionArtifactAction.View,
  retrieve: SessionArtifactAction.View,
};
// Comments, reviews, and notes belong to an artifact; creating or deleting
// one changes that artifact rather than making a new one.
const SUB_RESOURCE_NOUN_PATTERN = /^(comment|review|note)$/i;

// Arguments run to the end of the line or the next shell operator, across
// backslash line continuations.
const GH_COMMAND_PATTERN =
  /(?:^|[\s;&|(/])gh\s+(pr|issue)\s+([a-z-]+)((?:[ \t]+(?:\\\r?\n[ \t]*)?[^\s;&|)]+)*)/g;
const GLAB_COMMAND_PATTERN =
  /(?:^|[\s;&|(/])glab\s+(mr|issue)\s+([a-z-]+)((?:[ \t]+(?:\\\r?\n[ \t]*)?[^\s;&|)]+)*)/g;
const EXIT_CODE_PATTERN = /\[Process exited with code (\d+)\]/;
const GH_SUBCOMMAND_ACTIONS: Readonly<Record<string, SessionArtifactAction>> = {
  create: SessionArtifactAction.Create,
  edit: SessionArtifactAction.Update,
  comment: SessionArtifactAction.Update,
  review: SessionArtifactAction.Update,
  ready: SessionArtifactAction.Update,
  reopen: SessionArtifactAction.Update,
  lock: SessionArtifactAction.Update,
  unlock: SessionArtifactAction.Update,
  pin: SessionArtifactAction.Update,
  unpin: SessionArtifactAction.Update,
  'update-branch': SessionArtifactAction.Update,
  close: SessionArtifactAction.Close,
  merge: SessionArtifactAction.Merge,
  delete: SessionArtifactAction.Delete,
  view: SessionArtifactAction.View,
  diff: SessionArtifactAction.View,
  checks: SessionArtifactAction.View,
};
const GLAB_SUBCOMMAND_ACTIONS: Readonly<Record<string, SessionArtifactAction>> =
  {
    create: SessionArtifactAction.Create,
    update: SessionArtifactAction.Update,
    note: SessionArtifactAction.Update,
    approve: SessionArtifactAction.Update,
    revoke: SessionArtifactAction.Update,
    reopen: SessionArtifactAction.Update,
    rebase: SessionArtifactAction.Update,
    subscribe: SessionArtifactAction.Update,
    unsubscribe: SessionArtifactAction.Update,
    close: SessionArtifactAction.Close,
    merge: SessionArtifactAction.Merge,
    delete: SessionArtifactAction.Delete,
    view: SessionArtifactAction.View,
    diff: SessionArtifactAction.View,
  };
// `gh` confirms state changes as `✓ Closed pull request owner/repo#123 (title)`
// without printing a URL, so the reference is the only handle on the target.
const GH_REFERENCE_PATTERN =
  /(?:pull request|issue) ([\w.-]+\/[\w.-]+)#(\d+)\b/gi;
// `glab` confirms with the bare iid: `✓ Merge request !42 closed`.
const GLAB_REFERENCE_PATTERN = /(?:^|[\s(])!(\d+)\b/g;
const REPO_FLAG_PATTERN = /(?:^|\s)(?:-R|--repo)(?:\s+|=)([^\s]+)/;
const NUMBER_TARGET_PATTERN = /^#?(\d+)$/;
// Heredoc bodies and quoted strings are data, not commands: a script piped
// through `node - <<'EOF'` or an `rg "gh pr create"` search must not count.
const HEREDOC_PATTERN = /<<-?\s*(["']?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g;
// A heredoc fed to a shell interpreter is still shell, so its body stays.
// The heredoc feeds the last command before `<<` on its line.
const SHELL_INTERPRETER_PATTERN = /(?:^|[\s;&|(/])(?:ba|z|da)?sh(?=\s|$)/;
const COMMAND_SEPARATOR_PATTERN = /[;&|(]/;
const QUOTED_STRING_SOURCE = String.raw`"(?:[^"\\]|\\.)*"|'[^']*'`;
const QUOTED_STRING_PATTERN = new RegExp(QUOTED_STRING_SOURCE, 'g');
// The script a shell runs through -c (`bash -lc '…'`, `sh -c "…"`) is shell
// too: it keeps its body, stripped of its own literals. The shell must be the
// command (after any assignments, `env`/`exec`/`nohup`/`time`/`timeout N`,
// control words like `then`, or a path), not an argument (`echo bash -c …`).
// The script is the whole word, so `'\''` joins stay in. Only the last `c` of
// the option cluster is free to vary, which keeps a long run of letters from
// backtracking.
const SHELL_SCRIPT_PREFIX_SOURCE = String.raw`(?:^|[;&|(\n])[ \t]*(?:(?:\w+=[^\s;&|(]*|env|exec|nohup|time|timeout[ \t]+[^\s;&|(]+|if|elif|while|until|then|do|else|!|\{)[ \t]+)*(?:[^\s;&|(]*\/)?(?:ba|z|da)?sh(?:[ \t]+--?[A-Za-z][\w-]*)*[ \t]+-[A-Za-z]*c[A-Za-bd-z]*[ \t]+`;
// One left-to-right pass sees each quoted string once, so a string quoted
// inside another (`echo "bash -c 'gh …'"`) stays data.
const QUOTED_STRING_OR_SHELL_SCRIPT_PATTERN = new RegExp(
  String.raw`(${SHELL_SCRIPT_PREFIX_SOURCE})((?:${QUOTED_STRING_SOURCE})(?:${QUOTED_STRING_SOURCE}|\\.|[^\s;&|<>()'"\\])*)|${QUOTED_STRING_SOURCE}`,
  'g'
);
// So are the words `echo` and `printf` print, up to the next command or a
// command substitution (`echo $(gh pr create)` still runs gh).
const PRINTED_TEXT_PATTERN =
  /(^|[;&|(\n])[ \t]*(?:echo|printf)(?=[ \t]|$)[^;&|(\n]*/g;
// Only the header's title line: a page without a title can still have a
// `Title:` line in its body.
const FETCH_URL_TITLE_PATTERN = /^URL Content from: .*\nTitle: (.+)$/m;
const ERROR_TEXT_PATTERN = /^\s*(?:error|failed)\b/i;
const JIRA_ISSUE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const JIRA_REST_HOST_SUFFIX = '.atlassian.net';
const URL_FIELD_NAMES = [
  'url',
  'html_url',
  'htmlUrl',
  'web_url',
  'webUrl',
  'permalink',
  'link',
] as const;
const TITLE_FIELD_NAMES = ['title', 'name', 'summary'] as const;
// Input fields that name the target of a connector or MCP mutation or read.
const INPUT_URL_FIELD_NAMES = [
  'url',
  'pull_request_url',
  'pullRequestUrl',
  'issue_url',
  'issueUrl',
  'page_url',
  'pageUrl',
  'link',
] as const;
const INPUT_OWNER_FIELD_NAMES = ['owner', 'org', 'organization'] as const;
const INPUT_REPO_FIELD_NAMES = ['repo', 'repository'] as const;
const INPUT_PULL_NUMBER_FIELD_NAMES = [
  'pull_number',
  'pullNumber',
  'pr_number',
  'prNumber',
  'merge_request_iid',
  'mergeRequestIid',
] as const;
const INPUT_ISSUE_NUMBER_FIELD_NAMES = [
  'issue_number',
  'issueNumber',
  'issue_iid',
  'issueIid',
] as const;
const INPUT_NUMBER_FIELD_NAMES = ['number', 'iid'] as const;
const INPUT_IDENTIFIER_FIELD_NAMES = [
  'id',
  'issue_id',
  'issueId',
  'identifier',
  'key',
  'issue_key',
  'issueKey',
  'page_id',
  'pageId',
] as const;
// GitHub closes through `update_*` with `state: "closed"`; GitLab through
// `state_event: "close"`. Both are closes, not edits.
const INPUT_STATE_FIELD_NAMES = ['state', 'state_event', 'stateEvent'] as const;
const CLOSING_STATE_PATTERN = /^close[d]?$/i;
// Linear's connector nests the tool's own arguments under `input`.
const NESTED_INPUT_FIELD_NAME = 'input';
const NOUN_FIRST_WRITE_METHOD_FIELD_NAME = 'method';
// `gh pr checks` exits 8 when a check is failing or pending; the read itself
// succeeded.
const GH_CHECKS_SUBCOMMAND = 'checks';
const GH_CHECKS_STATUS_EXIT_CODE = '8';
const JSON_WALK_MAX_DEPTH = 4;
const CONNECTOR_APP_TO_PROVIDER: Readonly<
  Record<string, SessionArtifactProvider>
> = {
  github: SessionArtifactProvider.GitHub,
  gitlab: SessionArtifactProvider.GitLab,
  linear: SessionArtifactProvider.Linear,
  jira: SessionArtifactProvider.Jira,
  notion: SessionArtifactProvider.Notion,
};
const GITHUB_HOST = 'github.com';
const GITLAB_HOST = 'gitlab.com';
const PROVIDER_DEFAULT_HOST: Readonly<
  Partial<Record<SessionArtifactProvider, string>>
> = {
  [SessionArtifactProvider.GitHub]: GITHUB_HOST,
  [SessionArtifactProvider.GitLab]: GITLAB_HOST,
};

interface DetectSessionArtifactsParams {
  /** Registry tool id (`execute-cli`, `fetch_url`, `connectors_*`, `mcp_*`). */
  toolId: string;
  toolInput: Record<string, unknown>;
  /** Resolved successful tool result: a string or content blocks. */
  result: unknown;
  toolCallId?: string;
  /**
   * Artifacts already on the session. Commands that address a target by
   * number alone (`gh pr close 123`) resolve against these.
   */
  knownArtifacts?: readonly SessionArtifact[];
  /**
   * Whether FetchUrl records a page outside the supported integrations as a
   * `link`. Readers released before links existed reject a list holding one.
   */
  includeWebLinks?: boolean;
}

interface OutputCandidate {
  url: string;
  title?: string;
  /** Nesting depth within a JSON result; absent for URLs found in plain text. */
  depth?: number;
}

interface ArtifactFilter {
  action: SessionArtifactAction;
  provider?: SessionArtifactProvider;
  kind?: SessionArtifactKind;
}

/** One `gh`/`glab` invocation found in an Execute command. */
interface CliInvocation {
  filter: Required<ArtifactFilter>;
  subcommand: string;
  /** Positional target when it is a number or URL; branch names are skipped. */
  target?: string;
  /** `[HOST/]OWNER/REPO` from `-R`/`--repo`, when given. */
  repository?: string;
}

interface CliTool {
  pattern: RegExp;
  provider: SessionArtifactProvider;
  pullRequestSubcommand: string;
  actions: Readonly<Record<string, SessionArtifactAction>>;
}

const CLI_TOOLS: readonly CliTool[] = [
  {
    pattern: GH_COMMAND_PATTERN,
    provider: SessionArtifactProvider.GitHub,
    pullRequestSubcommand: 'pr',
    actions: GH_SUBCOMMAND_ACTIONS,
  },
  {
    pattern: GLAB_COMMAND_PATTERN,
    provider: SessionArtifactProvider.GitLab,
    pullRequestSubcommand: 'mr',
    actions: GLAB_SUBCOMMAND_ACTIONS,
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function firstString(
  record: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function firstNumber(
  record: Record<string, unknown>,
  keys: readonly string[]
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    const number = typeof value === 'string' ? Number(value) : value;
    if (
      typeof number === 'number' &&
      Number.isSafeInteger(number) &&
      number > 0
    ) {
      return number;
    }
  }
  return undefined;
}

/**
 * Jira's REST create response carries no browse URL, only the issue `key`
 * and a `self` link into the REST API. Rebuild the browse URL from those.
 */
function jiraBrowseUrlFromRecord(
  record: Record<string, unknown>
): string | undefined {
  const key = record.key;
  const self = record.self;
  if (typeof key !== 'string' || !JIRA_ISSUE_KEY_PATTERN.test(key)) {
    return undefined;
  }
  if (typeof self !== 'string' || !URL.canParse(self)) return undefined;
  const host = new URL(self).hostname.toLowerCase();
  if (!host.endsWith(JIRA_REST_HOST_SUFFIX)) return undefined;
  return `https://${host}/browse/${key}`;
}

/**
 * The record's own web URL. GitHub's REST payloads put the API endpoint in
 * `url` and the page in `html_url`, so every URL field is tried rather than
 * just the first one present.
 */
function artifactUrlOfRecord(
  record: Record<string, unknown>
): string | undefined {
  for (const key of URL_FIELD_NAMES) {
    const value = record[key];
    if (typeof value === 'string' && parseSessionArtifactUrl(value)) {
      return value;
    }
  }
  const jiraUrl = jiraBrowseUrlFromRecord(record);
  return jiraUrl && parseSessionArtifactUrl(jiraUrl) ? jiraUrl : undefined;
}

/**
 * Walks a parsed JSON result and pairs each artifact URL with the title of
 * the object it lives on, so a PR's `html_url` gets that PR's `title` rather
 * than an unrelated string elsewhere in the payload.
 */
function collectJsonCandidates(
  value: unknown,
  depth: number,
  into: OutputCandidate[]
): void {
  if (depth > JSON_WALK_MAX_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) collectJsonCandidates(item, depth + 1, into);
    return;
  }
  if (!isRecord(value)) return;
  const url = artifactUrlOfRecord(value);
  if (url) {
    into.push({ url, title: firstString(value, TITLE_FIELD_NAMES), depth });
  }
  for (const nested of Object.values(value)) {
    if (typeof nested === 'object' && nested !== null) {
      collectJsonCandidates(nested, depth + 1, into);
    }
  }
}

/**
 * Parses the result as one JSON document, or failing that, each JSON line
 * within it: `gh pr create ... && gh pr view --json` prints the PR URL and
 * then a JSON object carrying its title.
 */
function parseJsonDocuments(text: string): unknown[] {
  const whole = parseJson(text);
  if (whole !== undefined) return [whole];
  const documents: unknown[] = [];
  for (const line of text.split('\n')) {
    const parsed = parseJson(line);
    if (parsed !== undefined) documents.push(parsed);
  }
  return documents;
}

/**
 * Candidates from a structured result, or from plain text when there is no
 * structure. Within JSON only the shallowest artifacts count: a response
 * nests related records (parent issue, linked PR, project) deeper than the
 * record it is about, and those were not touched by this call.
 */
function collectCandidates(text: string): OutputCandidate[] {
  const jsonCandidates: OutputCandidate[] = [];
  for (const document of parseJsonDocuments(text)) {
    collectJsonCandidates(document, 0, jsonCandidates);
  }
  if (jsonCandidates.length > 0) {
    const shallowest = Math.min(
      ...jsonCandidates.map((candidate) => candidate.depth ?? 0)
    );
    return jsonCandidates.filter((candidate) => candidate.depth === shallowest);
  }
  return findUrlsInText(text).map((url) => ({ url }));
}

function toArtifacts(
  candidates: readonly OutputCandidate[],
  filter: ArtifactFilter,
  toolCallId: string | undefined,
  max = SESSION_ARTIFACTS_PER_TOOL_CALL_MAX
): SessionArtifact[] {
  const artifacts: SessionArtifact[] = [];
  const seen = new Set<string>();
  const createdAt = new Date().toISOString();
  for (const candidate of candidates) {
    const artifact = createSessionArtifact({
      url: candidate.url,
      title: candidate.title,
      action: filter.action,
      source: SessionArtifactSource.Tool,
      toolCallId,
      createdAt,
    });
    if (!artifact || seen.has(artifact.id)) continue;
    if (filter.provider && artifact.provider !== filter.provider) continue;
    if (filter.kind && artifact.kind !== filter.kind) continue;
    seen.add(artifact.id);
    artifacts.push(artifact);
    if (artifacts.length >= max) break;
  }
  return artifacts;
}

/** The command with heredoc bodies, quoted strings, and printed text removed, leaving only what the shell runs. */
function stripShellLiterals(command: string): string {
  return command
    .replace(
      HEREDOC_PATTERN,
      (heredoc: string, _quote, _word, offset: number) => {
        const lineStart = command.lastIndexOf('\n', offset) + 1;
        const recipient =
          command
            .slice(lineStart, offset)
            .replace(QUOTED_STRING_PATTERN, '')
            .split(COMMAND_SEPARATOR_PATTERN)
            .at(-1) ?? '';
        return SHELL_INTERPRETER_PATTERN.test(recipient) ? heredoc : '';
      }
    )
    .replace(
      QUOTED_STRING_OR_SHELL_SCRIPT_PATTERN,
      (
        _match: string,
        shellPrefix: string | undefined,
        script: string | undefined
      ) =>
        shellPrefix === undefined || script === undefined
          ? ''
          : shellPrefix + stripShellLiterals(dequoteShellWord(script))
    )
    .replace(PRINTED_TEXT_PATTERN, '$1');
}

/** The number in a `owner/repo#123`, `group/project!42`, `FAC-123`, or `PROJ-9` external id. */
function externalIdNumber(externalId: string | undefined): number | undefined {
  const match = /[#!-](\d+)$/.exec(externalId ?? '');
  return match ? Number(match[1]) : undefined;
}

function repositoryPathOf(externalId: string | undefined): string | undefined {
  const match = /^(.+)[#!]\d+$/.exec(externalId ?? '');
  return match?.[1];
}

/**
 * The one known artifact of this provider and kind carrying `number`, when
 * the session has touched exactly one such artifact. A repository path
 * narrows the match when the reference carried one.
 */
function knownArtifactByNumber(
  known: readonly SessionArtifact[],
  filter: ArtifactFilter,
  number: number,
  repositoryPath?: string
): SessionArtifact | undefined {
  const matches = known.filter(
    (artifact) =>
      (!filter.provider || artifact.provider === filter.provider) &&
      (!filter.kind || artifact.kind === filter.kind) &&
      externalIdNumber(artifact.externalId) === number &&
      (repositoryPath === undefined ||
        repositoryPathOf(artifact.externalId)?.toLowerCase() ===
          repositoryPath.toLowerCase())
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function knownArtifactByExternalId(
  known: readonly SessionArtifact[],
  filter: ArtifactFilter,
  externalId: string
): SessionArtifact | undefined {
  const normalized = externalId.replaceAll('-', '').toLowerCase();
  return known.find(
    (artifact) =>
      (!filter.provider || artifact.provider === filter.provider) &&
      (!filter.kind || artifact.kind === filter.kind) &&
      artifact.externalId !== undefined &&
      (artifact.externalId.toLowerCase() === externalId.toLowerCase() ||
        artifact.externalId.replaceAll('-', '').toLowerCase() === normalized)
  );
}

/** Web URL of a request or issue on a GitHub or GitLab host. */
function gitArtifactUrl(
  provider: SessionArtifactProvider,
  host: string,
  repositoryPath: string,
  kind: SessionArtifactKind,
  number: number
): string {
  const isGitHub = provider === SessionArtifactProvider.GitHub;
  const segment =
    kind === SessionArtifactKind.PullRequest
      ? isGitHub
        ? 'pull'
        : '-/merge_requests'
      : isGitHub
        ? 'issues'
        : '-/issues';
  return `https://${host}/${repositoryPath}/${segment}/${number}`;
}

/**
 * URL for a numbered target: the repository comes from the `-R`/`--repo`
 * flag (`[HOST/]OWNER/REPO`), else from the session's own artifacts so a
 * `gh pr close 123` after `gh pr create` lands on the PR it created.
 */
function resolveNumberedTarget(
  number: number,
  filter: Required<ArtifactFilter>,
  repository: string | undefined,
  known: readonly SessionArtifact[]
): string | undefined {
  if (repository) {
    const segments = repository.split('/').filter(Boolean);
    const hasHost = segments.length > 2 && segments[0].includes('.');
    const host = hasHost
      ? segments[0].toLowerCase()
      : PROVIDER_DEFAULT_HOST[filter.provider];
    const repositoryPath = (hasHost ? segments.slice(1) : segments).join('/');
    if (host && repositoryPath.includes('/')) {
      return gitArtifactUrl(
        filter.provider,
        host,
        repositoryPath,
        filter.kind,
        number
      );
    }
  }
  return knownArtifactByNumber(known, filter, number)?.url;
}

/** Every `gh`/`glab` invocation in the command, with its action, target, and repo flag. */
function parseCliInvocations(rawCommand: string): CliInvocation[] {
  const command = stripShellLiterals(rawCommand);
  const invocations: CliInvocation[] = [];
  for (const tool of CLI_TOOLS) {
    for (const match of command.matchAll(tool.pattern)) {
      const [, noun, subcommand, rest = ''] = match;
      const action = tool.actions[subcommand];
      if (!action) continue;
      const filter: Required<ArtifactFilter> = {
        action,
        provider: tool.provider,
        kind:
          noun === tool.pullRequestSubcommand
            ? SessionArtifactKind.PullRequest
            : SessionArtifactKind.Issue,
      };
      const repository = REPO_FLAG_PATTERN.exec(rest)?.[1];
      let target: string | undefined;
      if (action !== SessionArtifactAction.Create) {
        target = rest
          .split(/\s+/)
          .filter(Boolean)
          .find(
            (token) =>
              NUMBER_TARGET_PATTERN.test(token) || /^https?:\/\//.test(token)
          );
      }
      invocations.push({ filter, subcommand, target, repository });
    }
  }
  return invocations;
}

/** The artifact a non-create invocation addressed, and whether its argument named it. */
interface ResolvedTarget {
  artifact: SessionArtifact;
  fromArgument: boolean;
}

/**
 * The one existing artifact a non-create invocation acted on, taken from the
 * first of: a URL argument, a numbered argument resolved through `--repo` or
 * the session's own artifacts, the `owner/repo#N` or `!N` confirmation the
 * CLI prints, and finally the last matching URL in the output (`gh pr view`
 * ends with one). When the argument named a number, only that number is
 * accepted, so a URL quoted in a PR body or diff never stands in for the
 * target.
 */
function resolveInvocationTarget(
  invocation: CliInvocation,
  text: string,
  exitCode: string | undefined,
  toolCallId: string | undefined,
  known: readonly SessionArtifact[]
): ResolvedTarget | undefined {
  const { filter, subcommand, target, repository } = invocation;
  // A failed close, merge, or view did nothing to the target, and gh's error
  // text still names it (`Pull request o/r#5 is not mergeable`).
  const reportsCheckStatus =
    filter.provider === SessionArtifactProvider.GitHub &&
    subcommand === GH_CHECKS_SUBCOMMAND &&
    exitCode === GH_CHECKS_STATUS_EXIT_CODE;
  if (exitCode !== undefined && exitCode !== '0' && !reportsCheckStatus) {
    return undefined;
  }
  const candidates: OutputCandidate[] = [];
  const targetNumber =
    target === undefined ? undefined : NUMBER_TARGET_PATTERN.exec(target)?.[1];
  if (target !== undefined) {
    const url =
      targetNumber === undefined
        ? target
        : resolveNumberedTarget(
            Number(targetNumber),
            filter,
            repository,
            known
          );
    if (url) candidates.push({ url });
  }
  const argumentCandidates = candidates.length;
  if (filter.provider === SessionArtifactProvider.GitHub) {
    for (const [, repositoryPath, number] of text.matchAll(
      GH_REFERENCE_PATTERN
    )) {
      const knownUrl = knownArtifactByNumber(
        known,
        filter,
        Number(number),
        repositoryPath
      )?.url;
      candidates.push({
        url:
          knownUrl ??
          gitArtifactUrl(
            filter.provider,
            GITHUB_HOST,
            repositoryPath,
            filter.kind,
            Number(number)
          ),
      });
    }
  } else {
    for (const [, number] of text.matchAll(GLAB_REFERENCE_PATTERN)) {
      const url = knownArtifactByNumber(known, filter, Number(number))?.url;
      if (url) candidates.push({ url });
    }
  }
  const fromOutput = collectCandidates(text);
  const jsonOutput = fromOutput.some(
    (candidate) => candidate.depth !== undefined
  );
  candidates.push(...(jsonOutput ? fromOutput : fromOutput.reverse()));
  const [artifact] = toArtifacts(
    candidates,
    filter,
    toolCallId,
    Number.POSITIVE_INFINITY
  ).filter(
    (candidate) =>
      targetNumber === undefined ||
      externalIdNumber(candidate.externalId) === Number(targetNumber)
  );
  if (!artifact) return undefined;
  const [fromArgument] = toArtifacts(
    candidates.slice(0, argumentCandidates),
    filter,
    toolCallId,
    1
  );
  return { artifact, fromArgument: fromArgument?.id === artifact.id };
}

/**
 * Artifacts from a `gh`/`glab` command. Each invocation resolves its own
 * target and the results combine per artifact, strongest action first, so
 * `gh pr view 4 && gh pr close 5` yields a view and a close rather than one
 * of them. Creations keep the URL-in-output rule (the CLI prints the new URL
 * and nothing else identifies it), minus any URL another invocation named as
 * its argument: `gh pr create && gh pr view 7` did not create PR 7.
 */
function detectExecuteArtifacts(
  invocations: readonly CliInvocation[],
  text: string,
  toolCallId: string | undefined,
  known: readonly SessionArtifact[]
): SessionArtifact[] {
  const exitCode = EXIT_CODE_PATTERN.exec(text)?.[1];
  const targets: ResolvedTarget[] = [];
  for (const invocation of invocations) {
    if (invocation.filter.action === SessionArtifactAction.Create) continue;
    const target = resolveInvocationTarget(
      invocation,
      text,
      exitCode,
      toolCallId,
      known
    );
    if (target) targets.push(target);
  }
  const argumentIds = new Set(
    targets
      .filter((target) => target.fromArgument)
      .map((target) => target.artifact.id)
  );
  const byId = new Map<string, SessionArtifact>();
  const record = (artifact: SessionArtifact): void => {
    const existing = byId.get(artifact.id);
    if (
      !existing ||
      isStrongerSessionArtifactAction(artifact.action, existing.action)
    ) {
      byId.set(artifact.id, artifact);
    }
  };
  for (const invocation of invocations) {
    if (invocation.filter.action !== SessionArtifactAction.Create) continue;
    for (const artifact of toArtifacts(
      collectCandidates(text),
      invocation.filter,
      toolCallId
    )) {
      if (!argumentIds.has(artifact.id)) record(artifact);
    }
  }
  for (const target of targets) record(target.artifact);
  return [...byId.values()];
}

function closesTarget(input: Record<string, unknown>): boolean {
  const state = firstString(input, INPUT_STATE_FIELD_NAMES);
  return state !== undefined && CLOSING_STATE_PATTERN.test(state);
}

/** `pull_request_read` / `issue_write` style names, where `method` carries the verb. */
function classifyNounFirstToolName(
  name: string,
  input: Record<string, unknown>
): SessionArtifactAction | null {
  const match = NOUN_FIRST_TOOL_PATTERN.exec(name);
  if (!match) return null;
  const [, , subResource, operation] = match;
  if (operation.toLowerCase() === 'read') return SessionArtifactAction.View;
  const method = input[NOUN_FIRST_WRITE_METHOD_FIELD_NAME];
  const action =
    typeof method === 'string' ? TOOL_VERB_ACTIONS[method.toLowerCase()] : null;
  if (action === SessionArtifactAction.Create && !subResource) return action;
  return closesTarget(input)
    ? SessionArtifactAction.Close
    : SessionArtifactAction.Update;
}

/**
 * What a connector capability or MCP tool does to an artifact, or null when
 * the name does not describe such an operation (listings, searches, labels,
 * branches). Of the verbs in the name, the last one followed by an artifact
 * noun wins: an MCP server whose own name contains a verb must not mislabel
 * every tool it serves, and `comment` in `add_issue_comment` is the noun.
 */
function classifyToolName(
  name: string,
  input: Record<string, unknown>
): SessionArtifactAction | null {
  let verb: string | undefined;
  let noun: RegExpExecArray | null = null;
  for (const match of name.matchAll(TOOL_VERB_PATTERN)) {
    const remainder = name.slice((match.index ?? 0) + match[0].length);
    const candidate = TOOL_NOUN_PATTERN.exec(remainder);
    if (candidate) {
      verb = match[1].toLowerCase();
      noun = candidate;
    }
  }
  if (!verb || !noun) return classifyNounFirstToolName(name, input);
  const action = TOOL_VERB_ACTIONS[verb];
  const isSubResource = SUB_RESOURCE_NOUN_PATTERN.test(noun[1]);
  const isPlural = noun[2] !== '';
  const hasFacet = noun[3] !== undefined;
  switch (action) {
    case SessionArtifactAction.Create:
    case SessionArtifactAction.Delete:
      if (hasFacet) return null;
      return isSubResource ? SessionArtifactAction.Update : action;
    case SessionArtifactAction.View:
      // `get_issues` lists; `get_issue_comments` reads one issue's comments.
      return isPlural && !isSubResource ? null : action;
    case SessionArtifactAction.Update:
      return closesTarget(input) ? SessionArtifactAction.Close : action;
    default:
      return action;
  }
}

/**
 * The call's own arguments. Connector schemas that wrap them in a single
 * `input` object are flattened, with the nested fields winning.
 */
function toolArguments(
  toolInput: Record<string, unknown>
): Record<string, unknown> {
  const nested = toolInput[NESTED_INPUT_FIELD_NAME];
  return isRecord(nested) ? { ...toolInput, ...nested } : toolInput;
}

/** Filter for a connector `app__capability` name, or null when it does not act on an artifact. */
function connectorFilter(
  name: string,
  input: Record<string, unknown>
): ArtifactFilter | null {
  const parsed = parseConnectorToolName(name);
  if (!parsed) return null;
  const action = classifyToolName(parsed.capability, input);
  if (!action) return null;
  // An app outside the taxonomy still gets URL-parsed: the parser only
  // recognizes supported providers, so nothing unsupported gets through.
  return {
    action,
    provider: CONNECTOR_APP_TO_PROVIDER[parsed.app.toLowerCase()],
  };
}

/**
 * Filter for an `mcp_<server>_<tool>` id. The server segment is user-chosen,
 * so it only sets the provider when it names one outright (`mcp_github_...`);
 * that lets a mutation whose result carries no URL be rebuilt from
 * `owner`/`repo`/number arguments the way connector calls are.
 */
function mcpFilter(
  toolId: string,
  input: Record<string, unknown>
): ArtifactFilter | null {
  const name = toolId.slice(MCP_TOOL_ID_PREFIX.length);
  const action = classifyToolName(name, input);
  if (!action) return null;
  const server = /^[A-Za-z]+/.exec(name)?.[0].toLowerCase();
  const provider = server ? CONNECTOR_APP_TO_PROVIDER[server] : undefined;
  return provider ? { action, provider } : { action };
}

/**
 * The target a connector or MCP call named in its input, for mutations whose
 * result does not echo the record (`merge_pull_request` answers with a sha).
 */
function candidatesFromInput(
  input: Record<string, unknown>,
  filter: ArtifactFilter,
  known: readonly SessionArtifact[]
): OutputCandidate[] {
  const url = firstString(input, INPUT_URL_FIELD_NAMES);
  if (url && parseSessionArtifactUrl(url)) return [{ url }];
  const owner = firstString(input, INPUT_OWNER_FIELD_NAMES);
  const repo = firstString(input, INPUT_REPO_FIELD_NAMES);
  const pullNumber = firstNumber(input, INPUT_PULL_NUMBER_FIELD_NAMES);
  const issueNumber = firstNumber(input, INPUT_ISSUE_NUMBER_FIELD_NAMES);
  const number =
    pullNumber ?? issueNumber ?? firstNumber(input, INPUT_NUMBER_FIELD_NAMES);
  const kind =
    filter.kind ??
    (pullNumber !== undefined
      ? SessionArtifactKind.PullRequest
      : issueNumber !== undefined
        ? SessionArtifactKind.Issue
        : undefined);
  if (number !== undefined) {
    const repositoryPath = repo
      ? repo.includes('/')
        ? repo
        : owner
          ? `${owner}/${repo}`
          : undefined
      : undefined;
    const host = filter.provider
      ? PROVIDER_DEFAULT_HOST[filter.provider]
      : undefined;
    if (filter.provider && host && kind && repositoryPath) {
      return [
        {
          url: gitArtifactUrl(
            filter.provider,
            host,
            repositoryPath,
            kind,
            number
          ),
        },
      ];
    }
    // Without a provider (an MCP server with an arbitrary name) the URL
    // cannot be rebuilt, but the session's own artifacts can still identify
    // the target when exactly one carries this number and repository.
    const knownUrl = knownArtifactByNumber(
      known,
      { ...filter, kind },
      number,
      repositoryPath
    )?.url;
    if (knownUrl) return [{ url: knownUrl }];
  }
  const identifier = firstString(input, INPUT_IDENTIFIER_FIELD_NAMES);
  if (identifier) {
    const knownUrl = knownArtifactByExternalId(known, filter, identifier)?.url;
    if (knownUrl) return [{ url: knownUrl }];
  }
  return [];
}

/** Whether a connector or MCP result reports failure rather than a record. */
function isErrorResult(text: string): boolean {
  if (ERROR_TEXT_PATTERN.test(text)) return true;
  return parseJsonDocuments(text).some(
    (document) =>
      isRecord(document) &&
      ('error' in document || 'errors' in document || document.isError === true)
  );
}

function detectFetchUrlArtifacts(
  input: Record<string, unknown>,
  result: unknown,
  toolCallId: string | undefined,
  includeWebLinks: boolean
): SessionArtifact[] {
  const url = input.url;
  if (typeof url !== 'string') return [];
  const title =
    typeof result === 'string'
      ? FETCH_URL_TITLE_PATTERN.exec(result)?.[1]
      : undefined;
  const artifact = createSessionArtifact({
    url,
    title,
    action: SessionArtifactAction.View,
    source: SessionArtifactSource.Tool,
    toolCallId,
    // The fetched URL is the page itself, so any public page can count.
    includeWebLinks,
  });
  return artifact ? [artifact] : [];
}

/**
 * Deterministically extracts the artifacts a successful tool call acted on
 * and what it did to them. Only calls whose name or command says they target
 * an artifact are inspected: listings and searches mention plenty of URLs
 * the session did nothing to.
 */
export function detectSessionArtifacts(
  params: DetectSessionArtifactsParams
): SessionArtifact[] {
  const {
    toolId,
    toolInput,
    result,
    toolCallId,
    knownArtifacts = [],
    includeWebLinks = false,
  } = params;
  if (toolId === fetchUrlTool.id) {
    return detectFetchUrlArtifacts(
      toolInput,
      result,
      toolCallId,
      includeWebLinks
    );
  }
  const text = toolResultText(result);
  if (toolId === EXECUTE_CLI_TOOL_ID) {
    const command = toolInput.command;
    if (typeof command !== 'string') return [];
    const invocations = parseCliInvocations(command);
    if (invocations.length === 0) return [];
    return detectExecuteArtifacts(
      invocations,
      text,
      toolCallId,
      knownArtifacts
    );
  }
  const connectorName = connectorToolNameFromId(toolId);
  const args = toolArguments(toolInput);
  let filter: ArtifactFilter | null = null;
  if (connectorName !== null) {
    filter = connectorFilter(connectorName, args);
  } else if (toolId.startsWith(MCP_TOOL_ID_PREFIX)) {
    filter = mcpFilter(toolId, args);
  }
  if (!filter) return [];
  if (filter.action === SessionArtifactAction.Create) {
    if (!text) return [];
    return toArtifacts(collectCandidates(text), filter, toolCallId);
  }
  const candidates = text ? collectCandidates(text) : [];
  // Only fall back to the named input target when the call did not fail:
  // connectors report API errors as ordinary results.
  if (candidates.length === 0 && !isErrorResult(text)) {
    candidates.push(...candidatesFromInput(args, filter, knownArtifacts));
  }
  return toArtifacts(candidates, filter, toolCallId, 1);
}

/**
 * Detects artifacts from a completed tool call and records them on the session.
 * Never throws: artifact tracking must not affect the tool result.
 */
export function recordSessionArtifactsFromToolResult(
  params: Omit<
    DetectSessionArtifactsParams,
    'knownArtifacts' | 'includeWebLinks'
  > & {
    sessionId: string;
  }
): void {
  try {
    const sessionService = getSessionService();
    const artifacts = detectSessionArtifacts({
      ...params,
      knownArtifacts: sessionService.getSessionArtifacts(),
      includeWebLinks: getFlag(FactoryFeatureFlags.OutputsPanel),
    });
    if (artifacts.length === 0) return;
    sessionService.recordSessionArtifacts(params.sessionId, artifacts);
  } catch (error) {
    logWarn('Failed to record session artifacts from tool result', {
      cause: error,
      sessionId: params.sessionId,
      toolId: params.toolId,
    });
  }
}
