/**
 * Enums for the `droid doctor` diagnostics command.
 */
export enum DoctorCategory {
  Configuration = 'configuration',
  Environment = 'environment',
  Proxy = 'proxy',
  Certificates = 'certificates',
  Connectivity = 'connectivity',
  Auth = 'auth',
  Daemon = 'daemon',
  Inference = 'inference',
  Exec = 'exec',
  Mcp = 'mcp',
  System = 'system',
  Binaries = 'binaries',
  Updates = 'updates',
  Filesystem = 'filesystem',
  Git = 'git',
  CustomModels = 'custom-models',
}

/** A binary the CLI bundles and extracts on first use; the suffix of its check id. */
export enum BundledBinary {
  Ripgrep = 'ripgrep',
  AgentBrowser = 'agent-browser',
  ScriptRuntime = 'script-runtime',
  Keytar = 'keytar',
  ApplySeccomp = 'apply-seccomp',
  WxcExec = 'wxc-exec',
  Sqlite = 'sqlite',
}

/** Why the MCP check did not connect to any server. */
export enum McpProbeSkipReason {
  OrgPolicyUnavailable = 'org-policy-unavailable',
}

/** Why the MCP check did not connect to one configured server. */
export enum McpServerSkipReason {
  BlockedByPolicy = 'blocked-by-policy',
  FolderUntrusted = 'folder-untrusted',
}

/** Whether a diagnostic worker's whole process tree was confirmed gone. */
export enum WorkerCleanup {
  Confirmed = 'confirmed',
  TimedOut = 'timed-out',
  Unconfirmed = 'unconfirmed',
}

export enum FactoryApiReachability {
  Reachable = 'reachable',
  Degraded = 'degraded',
  Unreachable = 'unreachable',
  /**
   * An answer came over plain HTTP, which a proxy or other intermediary on
   * the path can give in the host's place.
   */
  Unverified = 'unverified',
  Unknown = 'unknown',
}
