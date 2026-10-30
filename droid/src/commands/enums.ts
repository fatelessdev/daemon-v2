export enum ConnectionStatus {
  Connected = 'connected',
  NotConnected = 'not_connected',
  Error = 'error',
}

export enum OutputFormat {
  Text = 'text',
  Json = 'json',
  StreamJson = 'stream-json',
  StreamJsonrpc = 'stream-jsonrpc',
  Acp = 'acp',
  AcpDaemon = 'acp-daemon',
  Debug = 'debug',
}

export enum InputFormat {
  StreamJson = 'stream-json',
  StreamJsonrpc = 'stream-jsonrpc',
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

/** Video diff classification for incremental wiki refresh. */
export enum DiffClassification {
  Minor = 'minor',
  Major = 'major',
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
