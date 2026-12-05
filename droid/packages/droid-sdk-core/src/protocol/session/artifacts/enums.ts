/** Integration that hosts an artifact a session touched. */
export enum SessionArtifactProvider {
  GitHub = 'github',
  GitLab = 'gitlab',
  Linear = 'linear',
  Jira = 'jira',
  Notion = 'notion',
  /** Any other public web page, recognized by its URL alone. */
  Web = 'web',
  /**
   * The machine the session runs on, which holds the documents and images
   * the session wrote. Addressed by `file://` URL.
   */
  Local = 'local',
  /**
   * Any other connected app. The artifact's `connector` names which one, and
   * its URL is the page the app gave for the record.
   */
  Connector = 'connector',
}

/** What a file the session wrote is, when its type alone does not say. */
export enum SessionArtifactFileRole {
  /** A spec the user approved in spec mode, saved by ExitSpecMode. */
  Spec = 'spec',
}

/** What kind of resource a session artifact points at. */
export enum SessionArtifactKind {
  PullRequest = 'pull_request',
  Issue = 'issue',
  Document = 'document',
  /**
   * A record in a connected app outside the supported integrations (a
   * message, a deployment, an incident), reached through its connector.
   */
  Record = 'record',
  /**
   * A document or image the session wrote on its machine (PDF, Word, Excel,
   * PowerPoint, or an image, including the specs rendered to those formats).
   */
  File = 'file',
  /**
   * A web page outside the supported integrations. Recorded only as a
   * `view`, when the session fetched the page or the user linked it.
   */
  Link = 'link',
}

/**
 * The strongest thing the session did to the artifact.
 *
 * Actions split along the artifact's lifecycle state (open, merged, closed,
 * deleted): `create` starts it, `merge` / `close` / `delete` move it to a
 * terminal state, `update` changes it while the state stays the same, and
 * `view` changes nothing. Draft-ness, labels, assignees, locks, and
 * subscriptions are metadata on an open artifact, not lifecycle states.
 *
 * A record holds one action. When a session does several things to the same
 * artifact the merge keeps the strongest, ranked
 * create > merge > close > delete > update > view
 * (see `mergeSessionArtifacts` in `@factory/utils/sessionArtifacts`).
 * Creation outranks everything so a PR the session opened and later merged
 * stays attributed as its creation; the terminal transitions outrank
 * `update` because they are the most consequential thing short of creating.
 * A file is the exception: it holds the state its latest write or removal
 * left it, so a document the session wrote and later deleted or moved away
 * is recorded as `delete`, until the session writes that path again.
 */
export enum SessionArtifactAction {
  /** The session brought the artifact into existence. */
  Create = 'create',
  /**
   * The session changed the artifact's content or metadata and left it in
   * the same lifecycle state: title/body edits, comments, reviews and
   * approvals, labels, assignees, branch updates, draft → ready, reopen.
   * Reopen lands here rather than as its own action; a session that closes
   * and then reopens the same artifact is recorded as `close`.
   */
  Update = 'update',
  /**
   * The session removed the artifact itself (trashed page, deleted issue or
   * PR, a file deleted or moved to another path). A closed PR or issue still
   * exists and is `close`, not `delete`.
   */
  Delete = 'delete',
  /**
   * The session read the artifact as a single, named target and changed
   * nothing: `gh pr view`, a connector `get_*` of one resource, a FetchUrl
   * of the artifact's URL. Listings and URLs that merely appear in other
   * tool output are not views.
   */
  View = 'view',
  /**
   * The session moved the artifact to closed without merging: a PR or MR
   * closed unmerged, or an issue closed / marked done.
   */
  Close = 'close',
  /** The session merged the PR or MR into its target branch. */
  Merge = 'merge',
}

/** How an artifact was attributed to the session. */
export enum SessionArtifactSource {
  /** Read deterministically from a tool call's result. */
  Tool = 'tool',
  /** Inferred by the local-signals classifier from the transcript. */
  Classifier = 'classifier',
  /**
   * Linked in a message the user typed. Recorded as a `view`: the link says
   * the artifact is relevant, not that the session did anything to it.
   */
  UserMessage = 'user_message',
}
