export enum WorkstreamLayoutKind {
  TooSmall = 'too-small',
  Narrow = 'narrow',
  Wide = 'wide',
}

export enum WorkstreamControlKeyAction {
  None = 'none',
  /** Open Workstream Control, or close it when it is open. */
  Toggle = 'toggle',
  /** Cycle the Auto/Spec interaction mode instead. */
  ModeToggle = 'mode-toggle',
}

/** Whether the Overview can show a participant's transcript, and why not. */
export enum WorkstreamSessionStatus {
  Ready = 'ready',
  Loading = 'loading',
  /** Its computer isn't connected yet. */
  Connecting = 'connecting',
  /** Its computer is paused; opening the agent wakes it. */
  Asleep = 'asleep',
  /** Its machine can't be reached from here. */
  Unreachable = 'unreachable',
  Failed = 'failed',
  /** Archived, and no stored transcript can show it. */
  Archived = 'archived',
}

/** Whether the workstream is at work, waits on the user, or rests. */
export enum WorkstreamRunState {
  Running = 'running',
  Waiting = 'waiting',
  Idle = 'idle',
}

/** Which side of the Overview takes the keys. */
export enum WorkstreamFocus {
  /** The orchestrator pane's composer. */
  Composer = 'composer',
  /** The sidebar's tabs. */
  Sidebar = 'sidebar',
}

/** The sidebar's tabs, in the order they show. */
export enum WorkstreamSidebarTab {
  /** The agents by what they need from the user, over their pull requests. */
  Overview = 'overview',
  /** Every agent, with keys to group, stop, rename and archive them. */
  Agents = 'agents',
  /** Every pull request, with the selected one's checks, reviews and files under them. */
  PullRequests = 'pull-requests',
}

/** What a mouse report over the Overview lands on. */
export enum WorkstreamMouseTarget {
  None = 'none',
  /** The left pane outside its tabs, chat and composer. */
  Orchestrator = 'orchestrator',
  /** The left pane's tab row. */
  LeftTabs = 'left-tabs',
  LeadChat = 'lead-chat',
  /** The row under the chat, which counts the rows below a scrolled-back chat. */
  LeadChatNewer = 'lead-chat-newer',
  Composer = 'composer',
  /** The sidebar outside its tab row and lists. */
  Sidebar = 'sidebar',
  /** The sidebar's tab row. */
  SidebarTabs = 'sidebar-tabs',
  Agents = 'agents',
  PullRequests = 'pull-requests',
  /** The PRs tab's details of the selected pull request, under its list. */
  PullRequestDetails = 'pull-request-details',
}

/** A pane border the mouse can drag to resize the panes beside it. */
export enum WorkstreamBorder {
  /** Between the orchestrator pane and the sidebar: the sidebar's width. */
  Split = 'split',
  /** Between the Overview's agents and pull requests: the agents' rows. */
  Agents = 'agents',
  /** Between the PRs tab's list and the selected one's details: the list's rows. */
  PullRequestList = 'pull-request-list',
}

/** Where a slash command typed to a tab's session goes. */
export enum LeadSlashCommandRoute {
  /** To the session as typed: it expands it. */
  Expand = 'expand',
  /** To the session as a plain message: no command here knows it. */
  Text = 'text',
  /** Into this TUI's chat, once Workstream Control has closed. */
  Chat = 'chat',
  /** Workstream Control's own Help, over it, as its key opens. */
  Help = 'help',
  /** Run here against the tab's session, its panes over Workstream Control. */
  Session = 'session',
  /** Refused: it acts on this TUI's own chat, or the session can't take it. */
  Unavailable = 'unavailable',
}

export enum WorkstreamPullRequestClickKind {
  None = 'none',
  /** On the row's number: opens the pull request. */
  Open = 'open',
  /** Elsewhere on the row: highlights it. */
  Highlight = 'highlight',
}

/** A section of the PRs tab's details, which folds to its heading. */
export enum WorkstreamPullRequestSection {
  Checks = 'checks',
  Reviews = 'reviews',
  Files = 'files',
}

/** Where a read of the PRs tab's details stands for one section. */
export enum WorkstreamPullRequestReadKind {
  /** Not read yet, or being read for the first time. */
  Loading = 'loading',
  Read = 'read',
  Failed = 'failed',
}

/** How a check shows in the PRs tab's details, in the order they list. */
export enum WorkstreamPullRequestCheckKind {
  Failed = 'failed',
  Canceled = 'canceled',
  Running = 'running',
  Queued = 'queued',
  Passed = 'passed',
  /** Neutral and skipped checks, which list as one row counting them. */
  Skipped = 'skipped',
}

/** How much of when a check finished its row in the PRs tab's details has room for. */
export enum WorkstreamPullRequestCheckTime {
  /** "finished 3m ago". */
  Finished = 'finished',
  /** "3m ago". */
  Ago = 'ago',
  Hidden = 'hidden',
}

/** Which of the PRs tab's detail sections one read reads, and what it reads them as of. */
export enum WorkstreamPullRequestReadGroup {
  /** The checks and reviews, as of everything the list's read says moves with them. */
  Activity = 'activity',
  /** The changed files, as of the head commit. */
  Files = 'files',
}

/** The color a segment of the PRs tab's details draws in, resolved as it draws. */
export enum WorkstreamPullRequestTone {
  Emphasis = 'emphasis',
  Primary = 'primary',
  Secondary = 'secondary',
  Tertiary = 'tertiary',
  Ghost = 'ghost',
  Success = 'success',
  Failure = 'failure',
  Warning = 'warning',
  Additions = 'additions',
  Deletions = 'deletions',
}

/** What a click on part of the PRs tab's details does. */
export enum WorkstreamPullRequestDetailActionKind {
  /** Folds or opens a section. */
  Fold = 'fold',
  /** Opens a page in the browser. */
  Open = 'open',
}

/** What a left click on Workstream Control's Overview does. */
export enum WorkstreamClickKind {
  None = 'none',
  /** The header's notice: shows the next session waiting on the user. */
  ShowWaiting = 'show-waiting',
  /** An agents list row: selects it and does what Enter does there. */
  Agent = 'agent',
  /** An agent's pull request in the agents list: selects it and opens the request. */
  AgentPullRequest = 'agent-pull-request',
  PullRequest = 'pull-request',
  /** A row of the PRs tab's list: selects it, opening it on its number. */
  PullRequestsTabRow = 'pull-requests-tab-row',
  /** A section heading or link in the PRs tab's details. */
  PullRequestDetail = 'pull-request-detail',
  Tab = 'tab',
  SidebarTab = 'sidebar-tab',
  Link = 'link',
  /** A pull request's number cited in the chat, an agent's row or its details: opens the request. */
  PullRequestReference = 'pull-request-reference',
  /** A tool call or long prompt in the chat: opens or folds it. */
  Fold = 'fold',
  /** The chat's line counting newer rows: jumps to the newest. */
  JumpNewest = 'jump-newest',
  /** An option or button of the prompt shown in the composer's place: acts as Enter on it. */
  Prompt = 'prompt',
}

export enum WorkstreamAgentsMouseActionKind {
  None = 'none',
  Scroll = 'scroll',
  Activate = 'activate',
  /** On an agent's pull request: selects the agent and opens the request. */
  OpenPullRequest = 'open-pull-request',
}

/** How the orchestrator's composer shows its queue in the rows it has. */
export enum LeadQueueFitKind {
  /** Each group's entries, as many as fit. */
  List = 'list',
  /** One row counting the queued messages. */
  Summary = 'summary',
  /** No row to spare. */
  Hidden = 'hidden',
}

/** What a click on a pane's tab row does. */
export enum WorkstreamTabHitKind {
  None = 'none',
  Show = 'show',
  Close = 'close',
}

/** What a left pane tab holds in place of a chat. */
export enum WorkstreamLeftItemKind {
  Task = 'task',
  File = 'file',
}

/** What closing a left pane tab did. */
export enum LeftTabCloseResult {
  Closed = 'closed',
  /** The orchestrator's tab, which never closes. */
  Pinned = 'pinned',
  /** No open tab has the key. */
  Unknown = 'unknown',
}

/** What an inactive tab's dot says it has new. */
export enum PaneTabDot {
  /** Activity since the user last had it on screen. */
  Activity = 'activity',
  /** A prompt waiting on the user. */
  Waiting = 'waiting',
}

/** What Esc does in the orchestrator's composer once its menus are closed. */
export enum LeadComposerEscape {
  /** Stops the orchestrator's running turn. */
  StopTurn = 'stop-turn',
  /** Moves the keys to the sidebar, with nothing typed to lose sight of. */
  FocusSidebar = 'focus-sidebar',
  /** Left to the composer, so a double Esc clears a draft without leaving. */
  None = 'none',
}

/** How the left pane answers the prompt its tab waits on. */
export enum AnswerCardKind {
  /**
   * With the main chat's own component for it, in the composer's place.
   */
  Prompt = 'prompt',
  /**
   * Queued questions, which the agent goes on without, once their form is
   * hidden: a line over the composer says they wait, and the composer keeps
   * the keys.
   */
  Queued = 'queued',
  /**
   * A prompt the roster says the tab's agent waits on that its session
   * hasn't listed yet: a line over the composer says it loads, and the
   * composer keeps the keys.
   */
  Loading = 'loading',
}

/** The main chat's component the left pane answers a prompt with. */
export enum AnswerCardHostedKind {
  /** BatchToolConfirmationMessage, for a permission. */
  Confirmation = 'confirmation',
  /** OptionsPicker, for a picker. */
  Picker = 'picker',
  /** AskUserConfirmation, for questions the agent waits on. */
  AskUser = 'ask-user',
  /** The main chat's queued AskUser form, for the session on screen. */
  QueuedAskUser = 'queued-ask-user',
  /**
   * QueuedAskUserForm, for queued sets the main chat doesn't show: another
   * agent's, or a subagent's.
   */
  QueuedSets = 'queued-sets',
}

/** How the answer to the prompt the left pane shows is getting to the daemon. */
export enum AnswerCardSendKind {
  /** Not answered yet. */
  Idle = 'idle',
  /** Sent or being sent, until the daemon resolves the prompt. */
  Sending = 'sending',
  /** It couldn't be sent, so the prompt can be answered again. */
  Failed = 'failed',
}
