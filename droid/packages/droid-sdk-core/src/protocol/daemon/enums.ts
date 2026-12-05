// TODO: Consolidate with MachineConnectionType from @factory/common/session
export enum MachineType {
  Local = 'local',
  Ephemeral = 'ephemeral',
  Computer = 'computer',
}

export enum DesktopDaemonTransportMode {
  Ipc = 'ipc',
  WebSocket = 'websocket',
}

export enum DesktopDaemonDisconnectReason {
  ProcessExit = 'process_exit',
  ProcessStopped = 'process_stopped',
}

export enum ComputerProviderType {
  Byom = 'byom',
  E2B = 'e2b',
}

export enum MachineConnectionType {
  Workspace = 'workspace',
  TUI = 'tui',
  Computer = 'computer',
  Bridge = 'bridge',
  WorkspaceLegacy = 'workspace-legacy',
}

export enum TerminalStatus {
  CONNECTING = 'connecting',
  CONNECTED = 'connected',
  DISCONNECTED = 'disconnected',
  ERROR = 'error',
}

export enum RelayAuthResponseType {
  AuthOk = 'relay.auth_ok',
  AuthError = 'relay.auth_error',
}

export enum RelayAuthErrorCode {
  ComputerAlreadyConnected = 'computer_already_connected',
  Unauthorized = 'unauthorized',
  ServiceUnavailable = 'service_unavailable',
  RateLimited = 'rate_limited',
  /** The computer's organization belongs to another Factory region. */
  WrongRegion = 'wrong_region',
}

/** What a failed relay handshake means for trying again. */
export enum RelayFailureDisposition {
  /** Transient: another attempt can succeed. */
  Retry = 'retry',
  /** A verdict that no amount of waiting changes. */
  Terminal = 'terminal',
  /**
   * Another daemon holds the computer. A daemon that just restarted may wait
   * briefly for the relay to notice its own previous socket died; every other
   * peer treats this as terminal.
   */
  BoundedRetry = 'bounded_retry',
}

export enum RelayAuthMethod {
  AUTHENTICATE = 'relay.authenticate',
}

/** A cloud import cannot take ownership of an occupied local destination. */
export enum DaemonConfigImportBlockedReason {
  DestinationOccupied = 'destination_occupied',
  DestinationOwnedByAnotherItem = 'destination_owned_by_another_item',
}

/** Content-free config-items error.data.reason values. Unknown future reasons use generic recovery. */
export enum DaemonConfigSyncFailureReason {
  InvalidInput = 'invalid_input',
  InvalidPayload = 'invalid_payload',
  UnsafePath = 'unsafe_path',
  LocalChanged = 'local_changed',
  InvalidRecord = 'invalid_record',
  UpgradeRequired = 'upgrade_required',
  ServerUpgradeRequired = 'server_upgrade_required',
  StorageUnavailable = 'storage_unavailable',
  PolicyDenied = 'policy_denied',
  SettingsUnavailable = 'settings_unavailable',
  SettingsChanged = 'settings_changed',
  PluginUnavailable = 'plugin_unavailable',
  Disabled = 'disabled',
  ConsentRequired = 'consent_required',
  AuthenticationRequired = 'authentication_required',
  ScopeChanged = 'scope_changed',
  Expired = 'expired',
  RemoteChanged = 'remote_changed',
  RemoteUnavailable = 'remote_unavailable',
  RequestFailed = 'request_failed',
  OperationFailed = 'operation_failed',
}
