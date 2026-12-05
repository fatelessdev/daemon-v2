import { SessionArtifactAction } from '@factory/droid-sdk-core/protocol/session';

/**
 * Verbs that say what a connector or MCP tool does to its target. MCP servers
 * are third-party and name tools in snake_case, camelCase, or kebab-case
 * (`create_pull_request`, `createJiraIssue`, `notion-create-pages`), so the
 * verb is matched at a word boundary in any of those spellings.
 */
export const TOOL_VERB_PATTERN =
  /(?:^|[_-])(create|add|append|post|send|upload|update|edit|patch|reopen|approve|assign|comment|close|cancel|merge|delete|archive|trash|get|read|fetch|view|retrieve)(?=[A-Z_-]|$)/g;

// Verbs and subcommands map to actions by the lifecycle-state rule on
// `SessionArtifactAction`: only close, merge, and delete change the state;
// reopen, ready, approve, lock, and the like leave the artifact open and so
// count as updates.
export const TOOL_VERB_ACTIONS: Readonly<
  Record<string, SessionArtifactAction>
> = {
  create: SessionArtifactAction.Create,
  post: SessionArtifactAction.Create,
  send: SessionArtifactAction.Create,
  upload: SessionArtifactAction.Create,
  add: SessionArtifactAction.Update,
  append: SessionArtifactAction.Update,
  update: SessionArtifactAction.Update,
  edit: SessionArtifactAction.Update,
  patch: SessionArtifactAction.Update,
  reopen: SessionArtifactAction.Update,
  approve: SessionArtifactAction.Update,
  assign: SessionArtifactAction.Update,
  comment: SessionArtifactAction.Update,
  close: SessionArtifactAction.Close,
  // A canceled run or deployment stops for good, the way a closed issue does.
  cancel: SessionArtifactAction.Close,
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

// Input fields that name the target of a connector or MCP mutation or read.
export const INPUT_URL_FIELD_NAMES = [
  'url',
  'pull_request_url',
  'pullRequestUrl',
  'issue_url',
  'issueUrl',
  'page_url',
  'pageUrl',
  'link',
] as const;
