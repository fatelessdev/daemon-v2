// Each value space below is a const object plus a same-named literal-union
// type, not an enum: callers pass the bare value or the matching member of the
// canonical enum in packages/logging/src/tracing/enums.ts, which this
// dependency-constrained SDK cannot import, and an enum would reject both.
// TypeScript requires the two halves of such a pair in one module.

type ClientUiSurface =
  | 'backend'
  | 'cli_acp'
  | 'cli_exec'
  | 'cli_tui'
  | 'daemon'
  | 'desktop'
  | 'ios'
  | 'relay'
  | 'sdk'
  | 'web';
const ClientUiSurface = {
  Backend: 'backend',
  CliAcp: 'cli_acp',
  CliExec: 'cli_exec',
  CliTui: 'cli_tui',
  Daemon: 'daemon',
  Desktop: 'desktop',
  Ios: 'ios',
  Relay: 'relay',
  Sdk: 'sdk',
  Web: 'web',
} satisfies Record<string, ClientUiSurface>;

type FactoryDaemonTransport =
  | 'in_process'
  | 'ipc'
  | 'ws_direct'
  | 'ws_localhost'
  | 'ws_relay';
const FactoryDaemonTransport = {
  InProcess: 'in_process',
  Ipc: 'ipc',
  WsDirect: 'ws_direct',
  WsLocalhost: 'ws_localhost',
  WsRelay: 'ws_relay',
} satisfies Record<string, FactoryDaemonTransport>;

export { ClientUiSurface, FactoryDaemonTransport };
