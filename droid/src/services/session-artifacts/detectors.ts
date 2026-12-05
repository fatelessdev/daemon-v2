import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { fetchUrlTool } from '@factory/droid-core/tools/definitions';
import { EXECUTE_CLI_TOOL_ID } from '@factory/droid-core/tools/definitions/cli/constants';
import {
  SessionArtifactAction,
  SessionArtifactKind,
  SessionArtifactProvider,
  SessionArtifactSource,
} from '@factory/droid-sdk-core/protocol/session';
import { logInfo, logWarn } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import { normalizeConnectorSlug } from '@factory/utils/connectors';
import {
  getKnownHostProvider,
  getRemoteHost,
  parsePullRequestRemote,
} from '@factory/utils/git';
import { isRecord } from '@factory/utils/json';
import { toolResultText } from '@factory/utils/messages';
import {
  createSessionArtifact,
  findUrlsInText,
  parseSessionArtifactPullRequest,
  parseSessionArtifactUrl,
  SELF_HOSTED_PULL_REQUEST_GIT_PROVIDERS,
} from '@factory/utils/sessionArtifacts';
import {
  dequoteShellWord,
  getExecuteExitCode,
  splitCommandsWithOperators,
} from '@factory/utils/shell';

import { getConfiguredRemoteUrl } from '@/services/git-operations';
import { detectConnectorRecordArtifacts } from '@/services/session-artifacts/connector-records';
import {
  INPUT_URL_FIELD_NAMES,
  TOOL_VERB_ACTIONS,
  TOOL_VERB_PATTERN,
} from '@/services/session-artifacts/constants';
import { ConnectorCallArtifactOutcome } from '@/services/session-artifacts/enums';
import {
  detectFileArtifacts,
  getFileWrites,
} from '@/services/session-artifacts/file-writes';
import { recordGitPushes } from '@/services/session-artifacts/git-push';
import type {
  OutputCandidate,
  RecordLink,
} from '@/services/session-artifacts/types';
import {
  closesTarget,
  collectJsonCandidates,
  firstString,
  firstUrlField,
  isErrorResult,
  parseJsonDocuments,
  reportsFailure,
  shallowestCandidates,
  splitJsonOutput,
  strongestPerId,
} from '@/services/session-artifacts/utils';
import { getSessionService } from '@/services/SessionService';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import {
  connectorToolNameFromId,
  getRegisteredConnectorTool,
} from '@/tools/executors/client/connectors/connector-tool-registry';

import type { FactoryTool } from '@factory/droid-core/tools/types';
import type { SessionArtifact } from '@factory/droid-sdk-core/protocol/session';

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
// Comments, reviews, and notes belong to an artifact; creating or deleting
// one changes that artifact rather than making a new one.
const SUB_RESOURCE_NOUN_PATTERN = /^(comment|review|note)$/i;

// Arguments run to the end of the line or the next shell operator, across
// backslash line continuations.
const GH_COMMAND_PATTERN =
  /(?:^|[\s;&|(/])gh\s+(pr|issue)\s+([a-z-]+)((?:[ \t]+(?:\\\r?\n[ \t]*)?[^\s;&|)]+)*)/g;
const GLAB_COMMAND_PATTERN =
  /(?:^|[\s;&|(/])glab\s+(mr|issue)\s+([a-z-]+)((?:[ \t]+(?:\\\r?\n[ \t]*)?[^\s;&|)]+)*)/g;
// Stream duplications (`2>&1`, `>&2`, `&>file`) are redirections, not the
// `&` and `&&` operators that end a command.
const STREAM_DUPLICATION_PATTERN = /\d*[<>]&(?:\d+|-)?|&>>?/g;
// A trailing `&` backgrounds the command, so the shell exits 0 at once.
const TRAILING_BACKGROUND_PATTERN = /(?<!&)&\s*$/;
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
// A value with a quoted part (left as `''`) or a shell expansion is unknown
// until the shell runs, so it names no repository.
const REPO_FLAG_PATTERN = /(?:^|\s)(?:-R|--repo)(?:\s+|=)([^\s'"$`]+)(?=\s|$)/;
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
// command substitution (`echo $(gh pr create)` still runs gh). The no-op `:`
// stands in for the command, which still sets the exit code.
const PRINTED_TEXT_PATTERN =
  /(^|[;&|(\n])[ \t]*(?:echo|printf)(?=[ \t]|$)[^;&|(\n]*/g;
// Only the header's title line: a page without a title can still have a
// `Title:` line in its body.
const FETCH_URL_TITLE_PATTERN = /^URL Content from: .*\nTitle: (.+)$/m;
const JIRA_ISSUE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const JIRA_REST_HOST_SUFFIX = '.atlassian.net';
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
// Linear's connector nests the tool's own arguments under `input`.
const NESTED_INPUT_FIELD_NAME = 'input';
const NOUN_FIRST_WRITE_METHOD_FIELD_NAME = 'method';
// `gh pr checks` exits 8 when a check is failing or pending; the read itself
// succeeded.
const GH_CHECKS_SUBCOMMAND = 'checks';
const GH_CHECKS_STATUS_EXIT_CODE = 8;
const CONNECTOR_APP_TO_PROVIDER: Readonly<
  Record<string, SessionArtifactProvider>
> = {
  github: SessionArtifactProvider.GitHub,
  gitlab: SessionArtifactProvider.GitLab,
  linear: SessionArtifactProvider.Linear,
  jira: SessionArtifactProvider.Jira,
  notion: SessionArtifactProvider.Notion,
};
// Notion's block-children tools answer with the blocks alone, each naming
// the page or block it sits in as its parent.
const NOTION_BLOCK_CHILDREN_CAPABILITY_PATTERN =
  /^(get|append)_block_children$/;
const NOTION_PAGE_PARENT_TYPE = 'page_id';
// A Notion page's title lives in whichever of its properties has this type.
const NOTION_TITLE_PROPERTY_TYPE = 'title';
const NOTION_PAGE_URL_PREFIX = 'https://www.notion.so/';
const CONNECTOR_CALL_ARTIFACTS_MESSAGE = 'Connector call session artifacts';
const GITHUB_HOST = 'github.com';
const GITLAB_HOST = 'gitlab.com';
const PROVIDER_DEFAULT_HOST: Readonly<
  Partial<Record<SessionArtifactProvider, string>>
> = {
  [SessionArtifactProvider.GitHub]: GITHUB_HOST,
  [SessionArtifactProvider.GitLab]: GITLAB_HOST,
};

interface DetectSessionArtifactsParams {
  /** Registry tool id (`execute-cli`, `fetch_url`, `connectors_*`). */
  toolId: string;
  /** The server and tool an MCP tool call reached. */
  mcpIdentity?: Pick<
    NonNullable<FactoryTool['mcpIdentity']>,
    'serverName' | 'toolName'
  >;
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
   * The session repository's `origin` remote. A `glab` invocation names a
   * merge request off gitlab.com only on the self-hosted instance this
   * names, since nothing else says a host runs GitLab.
   */
  repositoryRemoteUrl?: string;
  /**
   * Whether to record what readers released before the outputs panel cannot
   * parse: pages FetchUrl read as `link`s, documents and images the session
   * wrote as `file`s, and other connected apps' `record`s. Those readers
   * validate the whole artifact list, so one such entry would drop it.
   */
  includeOutputsPanelArtifacts?: boolean;
  /**
   * The connector catalog's `readOnly` for a connector tool, when the catalog
   * says. A read-only tool can only have viewed the record it names.
   */
  connectorReadOnly?: boolean;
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
  /** Whether the command's exit code shows this invocation failing; see {@link failureSetsExitCode}. */
  ownsExitCode: boolean;
  /**
   * The session repository's remote, when it names a self-hosted instance
   * this invocation's CLI serves; see {@link getSelfHostedRemoteUrl}.
   */
  selfHostedRemoteUrl?: string;
}

/**
 * Where a pull request invocation's output and arguments can name a request
 * off github.com and gitlab.com: on the self-hosted instance the session
 * repository is served from, under the provider of the CLI that reached it.
 */
interface SelfHostedInstance {
  provider: SessionArtifactProvider;
  remoteUrl: string;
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
 * Whether `url` is on the instance a repository's remote names. An HTTPS
 * remote names its web port too; any other names only the host.
 */
function isOnRepositoryRemote(url: URL, remoteUrl: string): boolean {
  if (getRemoteHost(remoteUrl) !== url.hostname) return false;
  return (
    !/^https:\/\//i.test(remoteUrl) ||
    (URL.canParse(remoteUrl) && new URL(remoteUrl).host === url.host)
  );
}

/**
 * The session repository's remote when it names a self-hosted instance of
 * a provider whose CLI also serves one, which that CLI then reaches unless
 * its `--repo` names another.
 */
function getSelfHostedRemoteUrl(
  provider: SessionArtifactProvider,
  remoteUrl: string | undefined
): string | undefined {
  const gitProvider = SELF_HOSTED_PULL_REQUEST_GIT_PROVIDERS.get(provider);
  const remote =
    gitProvider === undefined || remoteUrl === undefined
      ? null
      : parsePullRequestRemote(remoteUrl, gitProvider);
  return remote && getKnownHostProvider(remote.host) === null
    ? remoteUrl
    : undefined;
}

function getSelfHostedInstance({
  filter,
  selfHostedRemoteUrl,
}: Pick<CliInvocation, 'filter' | 'selfHostedRemoteUrl'>):
  | SelfHostedInstance
  | undefined {
  return filter.kind === SessionArtifactKind.PullRequest &&
    selfHostedRemoteUrl !== undefined
    ? { provider: filter.provider, remoteUrl: selfHostedRemoteUrl }
    : undefined;
}

/** The provider `url` names a self-hosted request under: `instance`'s, on it only. */
function getSelfHostedProvider(
  url: string,
  instance: SelfHostedInstance | undefined
): SessionArtifactProvider | undefined {
  return instance !== undefined &&
    URL.canParse(url) &&
    isOnRepositoryRemote(new URL(url), instance.remoteUrl)
    ? instance.provider
    : undefined;
}

function isArtifactUrl(url: string, selfHosted?: SelfHostedInstance): boolean {
  return (
    parseSessionArtifactUrl(url, {
      pullRequestProvider: getSelfHostedProvider(url, selfHosted),
    }) !== null
  );
}

/** The text of a Notion rich-text array, or undefined when it holds none. */
function notionPlainText(richText: unknown): string | undefined {
  if (!Array.isArray(richText)) return undefined;
  const text = richText
    .map((part) =>
      isRecord(part) && typeof part.plain_text === 'string'
        ? part.plain_text
        : ''
    )
    .join('');
  return text.trim() ? text : undefined;
}

/**
 * A Notion page's or database's title. Notion's API gives it as rich text
 * rather than a string: a database's `title`, and a page's property of type
 * `title`, which the database the page sits in may name anything.
 */
function notionTitleOfRecord(
  record: Record<string, unknown>
): string | undefined {
  const ownTitle = notionPlainText(record.title);
  if (ownTitle !== undefined || !isRecord(record.properties)) return ownTitle;
  const titleProperty = Object.values(record.properties).find(
    (property) =>
      isRecord(property) && property.type === NOTION_TITLE_PROPERTY_TYPE
  );
  return isRecord(titleProperty)
    ? notionPlainText(titleProperty.title)
    : undefined;
}

/** The record's own web URL, with a Notion record's title, which no plain title field holds. */
function artifactUrlOfRecord(
  record: Record<string, unknown>,
  selfHosted: SelfHostedInstance | undefined
): RecordLink | undefined {
  const url = firstUrlField(record, (candidate) =>
    isArtifactUrl(candidate, selfHosted)
  );
  if (url) {
    const title =
      parseSessionArtifactUrl(url)?.provider === SessionArtifactProvider.Notion
        ? notionTitleOfRecord(record)
        : undefined;
    return title === undefined ? { url } : { url, title };
  }
  const jiraUrl = jiraBrowseUrlFromRecord(record);
  return jiraUrl && isArtifactUrl(jiraUrl) ? { url: jiraUrl } : undefined;
}

function collectDocumentCandidates(
  documents: readonly unknown[],
  selfHosted: SelfHostedInstance | undefined
): OutputCandidate[] {
  return shallowestCandidates(
    documents.flatMap((document) => [
      ...collectJsonCandidates(document, 0, {
        includeLists: true,
        linkOf: (record) => artifactUrlOfRecord(record, selfHosted),
      }),
    ])
  );
}

/**
 * Candidates from a structured result, or from plain text when there is no
 * structure. Within JSON only the shallowest artifacts count, and a record
 * names a self-hosted request only on `selfHosted`.
 */
function collectCandidates(
  text: string,
  selfHosted?: SelfHostedInstance
): OutputCandidate[] {
  const candidates = collectDocumentCandidates(
    parseJsonDocuments(text),
    selfHosted
  );
  if (candidates.length > 0) return candidates;
  return findUrlsInText(text).map((url) => ({ url }));
}

/** The URLs that stand alone on their line, as `gh`/`glab` print a creation. */
function findStandaloneUrls(text: string): string[] {
  return text.split('\n').flatMap((line) => {
    const urls = findUrlsInText(line);
    return urls.length === 1 && urls[0] === line.trim() ? urls : [];
  });
}

/**
 * What a creation printed. `gh`/`glab` print the new request's URL on a
 * line of its own, and a JSON view joined to the command can add its title,
 * so both count, JSON first: JSON alone would lose the creation whenever
 * that view named another request. Beside JSON only a URL standing alone
 * counts, so a commit message or body linking another request is not taken
 * for a second creation.
 */
function collectCreationCandidates(
  text: string,
  selfHosted: SelfHostedInstance | undefined
): OutputCandidate[] {
  const { documents, plainText } = splitJsonOutput(text);
  const candidates = collectDocumentCandidates(documents, selfHosted);
  if (candidates.length === 0) {
    return findUrlsInText(text).map((url) => ({ url }));
  }
  return [
    ...candidates,
    ...findStandaloneUrls(plainText).map((url) => ({ url })),
  ];
}

function toArtifacts(
  candidates: readonly OutputCandidate[],
  filter: ArtifactFilter,
  toolCallId: string | undefined,
  max: number,
  selfHosted?: SelfHostedInstance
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
      pullRequestProvider: getSelfHostedProvider(candidate.url, selfHosted),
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

/**
 * The command with heredoc bodies, quoted strings, and printed text removed,
 * leaving only what the shell runs. A quoted string becomes the empty word
 * `''` rather than nothing, so a quoted command (`; "$cleanup"`) still runs.
 */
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
          ? "''"
          : shellPrefix + stripShellLiterals(dequoteShellWord(script))
    )
    .replace(PRINTED_TEXT_PATTERN, '$1:');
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
 * The number and repository an artifact names: its external id's, or, for a
 * request whose path outgrew an external id, its URL's.
 */
function artifactReference(
  artifact: Pick<SessionArtifact, 'externalId' | 'kind' | 'provider' | 'url'>
): { number?: number; repositoryPath?: string } {
  if (artifact.externalId !== undefined) {
    return {
      number: externalIdNumber(artifact.externalId),
      repositoryPath: repositoryPathOf(artifact.externalId),
    };
  }
  const pullRequest = parseSessionArtifactPullRequest(artifact);
  return pullRequest
    ? { number: pullRequest.number, repositoryPath: pullRequest.repositoryPath }
    : {};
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
  const matches = known.filter((artifact) => {
    if (filter.provider && artifact.provider !== filter.provider) return false;
    if (filter.kind && artifact.kind !== filter.kind) return false;
    const reference = artifactReference(artifact);
    return (
      reference.number === number &&
      (repositoryPath === undefined ||
        reference.repositoryPath?.toLowerCase() ===
          repositoryPath.toLowerCase())
    );
  });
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

/** The web host a remote names: an HTTPS remote's with its port, else its host. */
function getRemoteWebHost(remoteUrl: string): string | undefined {
  if (!/^https:\/\//i.test(remoteUrl)) {
    return getRemoteHost(remoteUrl) ?? undefined;
  }
  return URL.canParse(remoteUrl) ? new URL(remoteUrl).host : undefined;
}

/**
 * The host and repository a `-R`/`--repo` value (`[HOST/]OWNER/REPO`)
 * names. Without a host it names a repository on the instance the CLI
 * reaches by default, which glab takes from the checkout's own repository:
 * the self-hosted instance the session repository is served from, when it
 * is one, else gitlab.com.
 */
function parseRepositoryFlag({
  filter,
  repository,
  selfHostedRemoteUrl,
}: Pick<CliInvocation, 'filter' | 'repository' | 'selfHostedRemoteUrl'>):
  | { host: string; repositoryPath: string; onSelfHostedRemote: boolean }
  | undefined {
  if (!repository) return undefined;
  const segments = repository.split('/').filter(Boolean);
  const hasHost = segments.length > 2 && segments[0].includes('.');
  const onSelfHostedRemote = !hasHost && selfHostedRemoteUrl !== undefined;
  const host = hasHost
    ? segments[0].toLowerCase()
    : selfHostedRemoteUrl === undefined
      ? PROVIDER_DEFAULT_HOST[filter.provider]
      : getRemoteWebHost(selfHostedRemoteUrl);
  const repositoryPath = (hasHost ? segments.slice(1) : segments).join('/');
  return host && repositoryPath.includes('/')
    ? { host, repositoryPath, onSelfHostedRemote }
    : undefined;
}

/**
 * Where an invocation's number alone names a request: in the repository its
 * `--repo` names, else, from a self-hosted checkout, in the session
 * repository, since GitLab numbers merge requests per project, else in any
 * repository on its provider's own host.
 */
function getInvocationScope(invocation: CliInvocation): {
  isOnInstance: (url: URL) => boolean;
  repositoryPath?: string;
} {
  const { filter, selfHostedRemoteUrl } = invocation;
  const flagged = parseRepositoryFlag(invocation);
  if (
    selfHostedRemoteUrl !== undefined &&
    (!flagged || flagged.onSelfHostedRemote)
  ) {
    return {
      isOnInstance: (url) => isOnRepositoryRemote(url, selfHostedRemoteUrl),
      repositoryPath:
        flagged?.repositoryPath ??
        parsePullRequestRemote(
          selfHostedRemoteUrl,
          SELF_HOSTED_PULL_REQUEST_GIT_PROVIDERS.get(filter.provider)
        )?.repositoryPath,
    };
  }
  if (flagged) {
    return {
      isOnInstance: (url) => url.host === flagged.host,
      repositoryPath: flagged.repositoryPath,
    };
  }
  return {
    isOnInstance: (url) =>
      url.hostname === PROVIDER_DEFAULT_HOST[filter.provider],
  };
}

/**
 * URL for a numbered target: the repository comes from the `-R`/`--repo`
 * flag (`[HOST/]OWNER/REPO`), else from the session's own artifacts in
 * `repositoryPath`, when the invocation's scope names one, so a
 * `gh pr close 123` after `gh pr create` lands on the PR it created.
 */
function resolveNumberedTarget(
  number: number,
  invocation: CliInvocation,
  known: readonly SessionArtifact[],
  repositoryPath: string | undefined
): string | undefined {
  const { filter } = invocation;
  const flagged = parseRepositoryFlag(invocation);
  if (flagged) {
    return gitArtifactUrl(
      filter.provider,
      flagged.host,
      flagged.repositoryPath,
      filter.kind,
      number
    );
  }
  return knownArtifactByNumber(known, filter, number, repositoryPath)?.url;
}

/**
 * Whether an invocation that fails sets the command's exit code, given the
 * shell text after it: nothing pipes its output on, and no later command runs
 * once it fails. `&&` skips what it joins, pipelines included; `;`, a new
 * line, `||`, and `&` run a command whose status the shell exits with instead.
 */
function failureSetsExitCode(following: string): boolean {
  if (TRAILING_BACKGROUND_PATTERN.test(following)) return false;
  let inOwnPipeline = true;
  // `:` stands in for the invocation, so a new line right after it still
  // starts another command rather than continuing an operator.
  for (const { separator } of splitCommandsWithOperators(
    `:${following}`,
    false
  )) {
    if (separator === '&&') {
      inOwnPipeline = false;
    } else if (separator === '|') {
      if (inOwnPipeline) return false;
    } else if (separator !== '') {
      return false;
    }
  }
  return true;
}

/** Every `gh`/`glab` invocation in the command, with its action, target, and repo flag. */
function parseCliInvocations(
  rawCommand: string,
  repositoryRemoteUrl: string | undefined
): CliInvocation[] {
  const command = stripShellLiterals(rawCommand).replace(
    STREAM_DUPLICATION_PATTERN,
    ' '
  );
  const invocations: CliInvocation[] = [];
  for (const tool of CLI_TOOLS) {
    const selfHostedRemoteUrl = getSelfHostedRemoteUrl(
      tool.provider,
      repositoryRemoteUrl
    );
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
      invocations.push({
        filter,
        subcommand,
        target,
        repository,
        ownsExitCode: failureSetsExitCode(
          command.slice(match.index + match[0].length)
        ),
        ...(selfHostedRemoteUrl === undefined ? {} : { selfHostedRemoteUrl }),
      });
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
 * target, and a number resolves only against the session's artifacts on the
 * instance the invocation reached. When a later command set the exit code,
 * the output must name the target too.
 */
function resolveInvocationTarget(
  invocation: CliInvocation,
  text: string,
  exitCode: number | null,
  toolCallId: string | undefined,
  known: readonly SessionArtifact[]
): ResolvedTarget | undefined {
  const { filter, subcommand, target, ownsExitCode } = invocation;
  // A failed close, merge, or view did nothing to the target, and gh's error
  // text still names it (`Pull request o/r#5 is not mergeable`).
  const reportsCheckStatus =
    filter.provider === SessionArtifactProvider.GitHub &&
    subcommand === GH_CHECKS_SUBCOMMAND &&
    exitCode === GH_CHECKS_STATUS_EXIT_CODE;
  if (exitCode !== null && exitCode !== 0 && !reportsCheckStatus) {
    return undefined;
  }
  const scope = getInvocationScope(invocation);
  const knownOnInstance = known.filter(
    (artifact) =>
      URL.canParse(artifact.url) && scope.isOnInstance(new URL(artifact.url))
  );
  const selfHosted = getSelfHostedInstance(invocation);
  const candidates: OutputCandidate[] = [];
  const targetNumber =
    target === undefined ? undefined : NUMBER_TARGET_PATTERN.exec(target)?.[1];
  if (target !== undefined) {
    const url =
      targetNumber === undefined
        ? target
        : resolveNumberedTarget(
            Number(targetNumber),
            invocation,
            knownOnInstance,
            scope.repositoryPath
          );
    if (url) candidates.push({ url });
  }
  const argumentCandidates = candidates.length;
  // glab's `!N` names a target without its repository, so only its number
  // can be matched.
  const printedIids = new Set<number>();
  if (filter.provider === SessionArtifactProvider.GitHub) {
    for (const [, repositoryPath, number] of text.matchAll(
      GH_REFERENCE_PATTERN
    )) {
      const knownUrl = knownArtifactByNumber(
        knownOnInstance,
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
      printedIids.add(Number(number));
      const url = knownArtifactByNumber(
        knownOnInstance,
        filter,
        Number(number),
        scope.repositoryPath
      )?.url;
      if (url) candidates.push({ url });
    }
  }
  const fromOutput = collectCandidates(text, selfHosted);
  const jsonOutput = fromOutput.some(
    (candidate) => candidate.depth !== undefined
  );
  candidates.push(...(jsonOutput ? fromOutput : fromOutput.reverse()));
  const [artifact] = toArtifacts(
    candidates,
    filter,
    toolCallId,
    Number.POSITIVE_INFINITY,
    selfHosted
  ).filter(
    (candidate) =>
      targetNumber === undefined ||
      artifactReference(candidate).number === Number(targetNumber)
  );
  if (!artifact) return undefined;
  if (!ownsExitCode) {
    // The shell exited with a later command's status, so this invocation may
    // have failed (`glab mr view 8 -R g/p 2>&1 | head` exits 0 on an error);
    // only output that names the target shows it ran.
    const { number } = artifactReference(artifact);
    const printed = toArtifacts(
      candidates.slice(argumentCandidates),
      filter,
      toolCallId,
      Number.POSITIVE_INFINITY,
      selfHosted
    );
    if (
      !(number !== undefined && printedIids.has(number)) &&
      !printed.some((candidate) => candidate.id === artifact.id)
    ) {
      return undefined;
    }
  }
  // The filter above admits only the argument's number, so a numbered
  // argument named the artifact even when no URL resolved from it.
  if (targetNumber !== undefined) return { artifact, fromArgument: true };
  const [fromArgument] = toArtifacts(
    candidates.slice(0, argumentCandidates),
    filter,
    toolCallId,
    1,
    selfHosted
  );
  return { artifact, fromArgument: fromArgument?.id === artifact.id };
}

/**
 * What the `gh`/`glab` creations in a command made. The CLI prints the new
 * URL and nothing else identifies it, so each creation accounts for one URL
 * of its kind in the output, minus any URL another invocation named as its
 * argument (`gh pr create && gh pr view 7` did not create PR 7). More URLs of
 * a kind than creations of it cannot be told apart, so none count. Only a
 * command that exited 0 made anything: a failed one may just have printed an
 * existing request (`gh pr create` names the open PR when it refuses), so
 * its URLs count as views.
 */
function detectCliCreations(
  invocations: readonly CliInvocation[],
  text: string,
  exitCode: number | null,
  toolCallId: string | undefined,
  argumentIds: ReadonlySet<string>
): SessionArtifact[] {
  const creations = new Map<
    string,
    {
      filter: Required<ArtifactFilter>;
      count: number;
      selfHosted: SelfHostedInstance | undefined;
    }
  >();
  for (const invocation of invocations) {
    const { filter } = invocation;
    if (filter.action !== SessionArtifactAction.Create) continue;
    const key = `${filter.provider}:${filter.kind}`;
    const creation = creations.get(key);
    if (creation) creation.count += 1;
    else
      creations.set(key, {
        filter,
        count: 1,
        selfHosted: getSelfHostedInstance(invocation),
      });
  }
  if (creations.size === 0) return [];
  const action =
    exitCode === 0 ? SessionArtifactAction.Create : SessionArtifactAction.View;
  return [...creations.values()].flatMap(({ filter, count, selfHosted }) => {
    const printed = toArtifacts(
      collectCreationCandidates(text, selfHosted),
      { ...filter, action },
      toolCallId,
      Number.POSITIVE_INFINITY,
      selfHosted
    ).filter((artifact) => !argumentIds.has(artifact.id));
    return printed.length <= count ? printed : [];
  });
}

/**
 * Artifacts from a `gh`/`glab` command. Each invocation resolves its own
 * target and the results combine per artifact, strongest action first, so
 * `gh pr view 4 && gh pr close 5` yields a view and a close rather than one
 * of them. Creations follow {@link detectCliCreations}. The exit code is the
 * marker Execute appends last, so output that prints its own marker cannot
 * stand in for it.
 */
function detectExecuteArtifacts(
  invocations: readonly CliInvocation[],
  text: string,
  toolCallId: string | undefined,
  known: readonly SessionArtifact[]
): SessionArtifact[] {
  const exitCode = getExecuteExitCode(text);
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
  const artifacts = detectCliCreations(
    invocations,
    text,
    exitCode,
    toolCallId,
    argumentIds
  );
  for (const target of targets) artifacts.push(target.artifact);
  return strongestPerId(artifacts);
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

/**
 * Filter for an MCP tool call. The server name is user-chosen, so it only
 * sets the provider when it names one outright (`github`, `github-mcp`);
 * that lets a mutation whose result carries no URL be rebuilt from
 * `owner`/`repo`/number arguments the way connector calls are.
 */
function mcpFilter(
  {
    serverName,
    toolName,
  }: NonNullable<DetectSessionArtifactsParams['mcpIdentity']>,
  input: Record<string, unknown>
): ArtifactFilter | null {
  const action = classifyToolName(toolName, input);
  if (!action) return null;
  const app = /^[A-Za-z]+/.exec(serverName)?.[0].toLowerCase();
  const provider = app ? CONNECTOR_APP_TO_PROVIDER[app] : undefined;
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

function normalizeNotionId(id: string): string {
  return id.replaceAll('-', '').toLowerCase();
}

/**
 * The Notion page a block-children read or append acted on: the block the
 * call named, when every block its answer lists sits on it as on a page.
 * The children of a block within a page name that block, not a page.
 */
function detectNotionBlockChildrenArtifacts(
  capability: string,
  input: Record<string, unknown>,
  text: string,
  toolCallId: string | undefined
): SessionArtifact[] {
  const verb = NOTION_BLOCK_CHILDREN_CAPABILITY_PATTERN.exec(capability)?.[1];
  const blockId = input.block_id;
  if (verb === undefined || typeof blockId !== 'string') return [];
  const [document] = parseJsonDocuments(text);
  const blocks = isRecord(document) ? document.results : undefined;
  if (!Array.isArray(blocks) || blocks.length === 0) return [];
  const pageId = normalizeNotionId(blockId);
  const isOnPage = blocks.every(
    (block) =>
      isRecord(block) &&
      isRecord(block.parent) &&
      block.parent.type === NOTION_PAGE_PARENT_TYPE &&
      typeof block.parent.page_id === 'string' &&
      normalizeNotionId(block.parent.page_id) === pageId
  );
  if (!isOnPage) return [];
  return toArtifacts(
    [{ url: `${NOTION_PAGE_URL_PREFIX}${pageId}` }],
    {
      action: TOOL_VERB_ACTIONS[verb],
      provider: SessionArtifactProvider.Notion,
    },
    toolCallId,
    1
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
    mcpIdentity,
    toolInput,
    result,
    toolCallId,
    knownArtifacts = [],
    repositoryRemoteUrl,
    includeOutputsPanelArtifacts = false,
    connectorReadOnly,
  } = params;
  if (toolId === fetchUrlTool.id) {
    return detectFetchUrlArtifacts(
      toolInput,
      result,
      toolCallId,
      includeOutputsPanelArtifacts
    );
  }
  const text = toolResultText(result);
  if (includeOutputsPanelArtifacts) {
    const fileWrites = getFileWrites(toolId, toolInput, result, text);
    if (fileWrites.length > 0) {
      return detectFileArtifacts(fileWrites, toolCallId, knownArtifacts);
    }
  }
  if (toolId === EXECUTE_CLI_TOOL_ID) {
    const command = toolInput.command;
    if (typeof command !== 'string') return [];
    const invocations = parseCliInvocations(command, repositoryRemoteUrl);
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
    const parsed = parseConnectorToolName(connectorName);
    if (!parsed) return [];
    const provider = CONNECTOR_APP_TO_PROVIDER[parsed.app.toLowerCase()];
    if (
      provider === SessionArtifactProvider.Notion &&
      includeOutputsPanelArtifacts
    ) {
      const pages = detectNotionBlockChildrenArtifacts(
        parsed.capability,
        args,
        text,
        toolCallId
      );
      if (pages.length > 0) return pages;
    }
    if (!provider && includeOutputsPanelArtifacts) {
      const records = detectConnectorRecordArtifacts(
        {
          connector: normalizeConnectorSlug(parsed.app),
          capability: parsed.capability,
          readOnly: connectorReadOnly,
        },
        args,
        text,
        toolCallId,
        knownArtifacts
      );
      if (records.length > 0) return records;
    }
    // An app outside the taxonomy still gets URL-parsed: the parser only
    // recognizes supported providers, so nothing unsupported gets through.
    const action = classifyToolName(parsed.capability, args);
    filter = action ? { action, provider } : null;
  } else if (mcpIdentity) {
    filter = mcpFilter(mcpIdentity, args);
  }
  if (!filter) return [];
  if (filter.action === SessionArtifactAction.Create) {
    // Connectors and MCP servers report failures as ordinary results, which
    // can still echo records. A creation makes one record, so an answer that
    // carries several says nothing about which one it made.
    if (!text || isErrorResult(text)) return [];
    const created = toArtifacts(collectCandidates(text), filter, toolCallId, 2);
    return created.length === 1 ? created : [];
  }
  const candidates = text ? collectCandidates(text) : [];
  // Only fall back to the named input target when the call did not fail:
  // connectors report API errors as ordinary results.
  if (candidates.length === 0 && !reportsFailure(text)) {
    candidates.push(...candidatesFromInput(args, filter, knownArtifacts));
  }
  return toArtifacts(candidates, filter, toolCallId, 1);
}

type RecordSessionArtifactsParams = Omit<
  DetectSessionArtifactsParams,
  | 'knownArtifacts'
  | 'repositoryRemoteUrl'
  | 'includeOutputsPanelArtifacts'
  | 'connectorReadOnly'
> & {
  sessionId: string;
  /** The tool's working directory, where a `git push` it ran resolves its remote. */
  cwd?: string;
  /** Set when the call failed, with whether its error carries the tool's value. */
  failure?: { carriesValue: boolean };
};

function recordDetectedSessionArtifacts(
  params: RecordSessionArtifactsParams,
  repositoryRemoteUrl: string | undefined
): void {
  try {
    // A program's failure carries its value; a direct Execute call's text
    // ends with the exit code of a command that ran. Any other failure
    // happened before the tool did anything.
    if (
      params.failure &&
      !params.failure.carriesValue &&
      !(
        params.toolId === EXECUTE_CLI_TOOL_ID &&
        getExecuteExitCode(toolResultText(params.result) ?? '') !== null
      )
    ) {
      return;
    }
    if (
      params.toolId === EXECUTE_CLI_TOOL_ID &&
      typeof params.toolInput.command === 'string' &&
      params.cwd !== undefined
    ) {
      void recordGitPushes({
        sessionId: params.sessionId,
        command: params.toolInput.command,
        text: toolResultText(params.result) ?? '',
        cwd: params.cwd,
        toolCallId: params.toolCallId,
      });
    }
    const sessionService = getSessionService();
    const connectorName = connectorToolNameFromId(params.toolId);
    const includeOutputsPanelArtifacts = getFlag(
      FactoryFeatureFlags.OutputsPanel
    );
    const artifacts = detectSessionArtifacts({
      ...params,
      knownArtifacts: sessionService.getSessionArtifacts(),
      repositoryRemoteUrl,
      includeOutputsPanelArtifacts,
      connectorReadOnly:
        connectorName === null
          ? undefined
          : getRegisteredConnectorTool(connectorName)?.readOnly,
    });
    // Measures how often each connector tool's answers yield a record. The
    // name is the connector catalog's; the call's input and answer stay out.
    if (includeOutputsPanelArtifacts && connectorName !== null) {
      logInfo(CONNECTOR_CALL_ARTIFACTS_MESSAGE, {
        toolName: connectorName,
        outcome:
          artifacts.length > 0
            ? ConnectorCallArtifactOutcome.Recorded
            : ConnectorCallArtifactOutcome.None,
        count: artifacts.length,
      });
    }
    if (artifacts.length === 0) return;
    sessionService.recordSessionArtifacts(params.sessionId, artifacts, {
      // `gh`/`glab` and Factory's connectors report what the provider
      // answered; an MCP server's answer is whatever that server chose to say.
      subscribePullRequests:
        params.toolId === EXECUTE_CLI_TOOL_ID || connectorName !== null,
    });
  } catch (error) {
    logWarn('Failed to record session artifacts from tool result', {
      cause: error,
      sessionId: params.sessionId,
      toolId: params.toolId,
    });
  }
}

async function readRepositoryRemoteUrl(
  params: RecordSessionArtifactsParams
): Promise<string | undefined> {
  try {
    return (await getConfiguredRemoteUrl()) || undefined;
  } catch {
    // Outside a repository, or without an `origin`, no remote vouches for a
    // self-hosted instance, and every other artifact is still recorded. The
    // remote and git's output stay out of the log.
    logInfo('Could not read the configured origin for session artifacts', {
      sessionId: params.sessionId,
      toolId: params.toolId,
    });
    return undefined;
  }
}

/**
 * Each session's recordings still waiting on a remote lookup, or behind one.
 * A numbered action resolves against what the session recorded before it,
 * so results are recorded in the order they completed, however their
 * lookups settle.
 */
const pendingRecordings = new Map<string, Promise<void>>();

/**
 * Detects artifacts from a completed tool call and records them on the session.
 * Never throws: artifact tracking must not affect the tool result. A command
 * that runs a CLI also serving self-hosted instances is read against the
 * session repository's remote, which git is asked for, so its artifacts are
 * recorded once that answer arrives, and the session's later results are
 * recorded after them.
 */
export function recordSessionArtifactsFromToolResult(
  params: RecordSessionArtifactsParams
): void {
  const { command } = params.toolInput;
  const readsRemote =
    params.toolId === EXECUTE_CLI_TOOL_ID &&
    typeof command === 'string' &&
    parseCliInvocations(command, undefined).some(({ filter }) =>
      SELF_HOSTED_PULL_REQUEST_GIT_PROVIDERS.has(filter.provider)
    );
  const pending = pendingRecordings.get(params.sessionId);
  if (!readsRemote && pending === undefined) {
    recordDetectedSessionArtifacts(params, undefined);
    return;
  }
  // The lookup starts now; only the recording waits for the ones before it.
  const remoteUrl = readsRemote
    ? readRepositoryRemoteUrl(params)
    : Promise.resolve(undefined);
  const recording = (pending ?? Promise.resolve()).then(async () => {
    recordDetectedSessionArtifacts(params, await remoteUrl);
  });
  pendingRecordings.set(params.sessionId, recording);
  void recording.finally(() => {
    if (pendingRecordings.get(params.sessionId) === recording) {
      pendingRecordings.delete(params.sessionId);
    }
  });
}
