/** Why a launch that asked for fullscreen runs in scrollback. */
export enum TuiDisplayFallback {
  /** The fullscreen gate is off. */
  Unavailable = 'unavailable',
  /** The terminal can't report the mouse, which fullscreen relies on. */
  NoMouse = 'no_mouse',
}

/** The kinds of notice a display that stays in scrollback shows. */
export enum TuiDisplayNotice {
  /** A launch that asked for fullscreen runs in scrollback. */
  Fallback = 'tui-display-fallback',
  /** A switch to fullscreen mid-session stays in scrollback. */
  NoMouse = 'tui-display-no-mouse',
}

/** What asking the chat for a display did. */
export enum TuiDisplaySwitch {
  Switched = 'switched',
  /** It was already shown; the choice is saved over `--tui`. */
  Unchanged = 'unchanged',
  /** The terminal can't report the mouse; nothing changed or saved. */
  NoMouse = 'no_mouse',
  /** Mission Control holds the screen; nothing changed or saved. */
  Busy = 'busy',
}

export enum ConnectionStatus {
  Connected = 'connected',
  NotConnected = 'not_connected',
  Error = 'error',
}

export enum LoopIntervalParseFailureReason {
  InvalidFormat = 'invalid_format',
  TooShort = 'too_short',
  TooLong = 'too_long',
}

export enum ApiKeyValidationFailureReason {
  ApiKeyRejected = 'api_key_rejected',
  FactoryApiUnavailable = 'factory_api_unavailable',
  FactoryApiValidationFailed = 'factory_api_validation_failed',
}

export enum SlashCommandMenuGroup {
  Configs = 'configs',
  Info = 'info',
  Session = 'session',
  BuiltInCommands = 'built_in_commands',
  FactorySkills = 'factory_skills',
  CustomSkills = 'custom_skills',
  CustomCommands = 'custom_commands',
  PluginCommands = 'plugin_commands',
}

/** Registry ownership and precedence for executable slash commands. */
export enum SlashCommandSource {
  Builtin = 'builtin',
  Skill = 'skill',
  Custom = 'custom',
}

/**
 * How a slash-command submission dispatches, decided by `slashBusyPolicy.ts`
 * from the command's `busyBehavior` and the running state (architecture §6).
 */
export enum SlashBusyDispatch {
  /** Execute now: fall through to normal dispatch (pane over the live stream,
   *  or a tiny side effect + receipt). */
  RunNow = 'run-now',
  /** A conversation/session mutator was submitted mid-run — ask before
   *  interrupting the turn ("stop the current run and run /new?"), then run the
   *  command on the now-idle agent, or restore the input on decline. */
  ConfirmInterrupt = 'confirm-interrupt',
  /** A compression asked for while one runs (from any client): report only. */
  AlreadyCompressing = 'already-compressing',
  /** Regular message semantics (Enter steers, Ctrl+Enter queues). */
  SteerOrQueue = 'steer-or-queue',
  /** Interrupt the run now (`/quit`). */
  Interrupt = 'interrupt',
  /** A known command that may only run when the agent is idle was submitted
   *  mid-run — surface an explicit receipt, never queue and never silent-drop. */
  RejectBusy = 'reject-busy',
  /** No command owns this input mid-run — surface an explicit error receipt,
   *  never a silent drop. */
  ErrorUnknown = 'error-unknown',
}

/**
 * Which session a slash command acts on. A host that shows a session other
 * than the main chat's (a Workstream Control tab) decides from it where the
 * command runs.
 */
export enum SlashCommandSessionScope {
  /** The session whose composer took it; a tab runs it against its own session. */
  Session = 'session',
  /** This app or account, whichever session shows; runs in the host. */
  App = 'app',
  /** Starts or replaces the main chat's conversation; runs there. */
  Conversation = 'conversation',
  /** Runs only in the main chat, on its own session. */
  MainChat = 'main-chat',
  /** Resolves to a prompt the session expands itself. */
  Prompt = 'prompt',
}
