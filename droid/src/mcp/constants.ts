import { HttpStatusCode } from '@factory/logging/errors';

import { McpEraNegotiation, McpEraPlanSource } from '@/mcp/enums';
import type { McpEraPlan } from '@/mcp/types';

export const MCP_CALL_TOOL_TIMEOUT_MS = 3 * 60 * 1000; // SDK default is 1 min
// A stdio server's family is ended by its own guard process once the owner
// closes the server's stdin or dies: the server gets this long to exit on
// EOF, then its process group gets SIGTERM, then SIGKILL after the kill
// grace. The POSIX guard sleeps whole seconds, so both are multiples of 1000.
export const MCP_SERVER_EOF_GRACE_MS = 2000;
export const MCP_SERVER_KILL_GRACE_MS = 3000;
// The JSON-RPC error a 2026-07-28 server returns when a call's `Mcp-Param-*`
// headers do not match its arguments (SEP-2243); the SDK's ProtocolErrorCode
// does not name it.
export const MCP_HEADER_MISMATCH_ERROR_CODE = -32020;
// How long a stdio transport's close waits for the server's root process to
// exit, so a replacement never overlaps it: the guard's whole schedule plus
// slack for the SIGKILL to land. Stale servers stop in parallel, so one
// allowance covers a whole reload.
export const MCP_SERVER_TEARDOWN_BOUND_MS =
  MCP_SERVER_EOF_GRACE_MS + MCP_SERVER_KILL_GRACE_MS + 1000;
// Default deadline for a server's tools/list, shared across the primary
// attempt and the lenient re-request so they cannot stack two windows. The
// SDK default (60s) let a connected-but-wedged server stall every
// tool-listing path; healthy servers list in well under a second, so 15s is
// generous for cold or large catalogs. Overridable via
// FACTORY_MCP_LIST_TOOLS_TIMEOUT_MS (resolved per fetch in McpHub).
export const MCP_LIST_TOOLS_TIMEOUT_MS = 15 * 1000;
// How long a failed tools/list is negative-cached before an automatic caller
// may re-pay a live request. Manual recovery paths (retry, reconnect,
// tools/list_changed, config change) clear the entry immediately.
export const MCP_TOOLS_LIST_FAILURE_TTL_MS = 60 * 1000;
export const MCP_SERVER_CONNECT_TIMEOUT_MS = 10 * 1000;
// How long a session that opted into blockOnStartupLoad may hold a turn, or exec
// startup, for the tool catalog (MCP servers and the connector listing) to
// settle. On timeout the turn proceeds with whatever tools registered so far
// (the rest arrive on later turns as servers settle), so a hung server can
// never stall a turn indefinitely; session init is never affected.
// Overridable via FACTORY_MCP_BLOCKING_LOAD_TIMEOUT_MS (resolved by
// getMcpBlockingLoadTimeoutMs in @/environment) so the bound can be tuned per
// environment and exercised deterministically in tests.
export const MCP_BLOCKING_LOAD_TIMEOUT_MS = 60 * 1000;
// Stdio servers spawn a child process and run MCP initialization locally, which
// can take noticeably longer than an HTTP handshake when the machine is under
// load. A more generous default avoids flagging valid servers as failed on a
// fresh session.
export const MCP_STDIO_SERVER_CONNECT_TIMEOUT_MS = 30 * 1000;
// Interactive OAuth requires the user to approve in a browser, so the wait for
// the authorization callback is bounded generously rather than left unbounded.
// Kept below the 5-minute authenticate RPC timeout (DaemonClient and
// droid-sdk MCP_AUTH_TIMEOUT) so the flow fails with an actionable OAuth
// error instead of an opaque RPC "Request timeout".
export const MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS = 4 * 60 * 1000;
// On-disk format of a persisted tool catalog; a file of any other version is
// ignored and replaced by the next live list. Fields added after version 1
// stay optional so other releases keep reading the same files: a bump would
// drop every user's seeds once and make mixed-version CLIs and daemons
// overwrite each other's catalogs.
export const MCP_CATALOG_VERSION = 1;
// Persisted tool catalogs live under the factory dir's cache, so deleting
// that one folder resets every local cache.
export const MCP_CATALOG_STORE_DIRECTORY = 'cache/mcp/catalogs';
// Seeding reads every catalog before MCP start connects any server, so a
// file past this cap is ignored rather than parsed on that path. Same cap as
// the slash-command and connector catalog caches.
export const MCP_CATALOG_MAX_BYTES = 4 * 1024 * 1024;
// Upper bound on a stdio server's connect-time server/discover probe (MCP
// 2026-07-28 era negotiation), at most half the connect timeout. The probe is
// a grace before the connect timeout starts, so the 2025 initialize that may
// follow still gets all of it and a server that started within the timeout
// before the probe existed still connects; a caller deadline bounds both. A
// silent stdio probe means a legacy server; HTTP probes get the whole connect
// timeout instead (see mcpProtocolProbeTimeoutMs).
export const MCP_STDIO_PROTOCOL_PROBE_TIMEOUT_MS = 10 * 1000;
// The revision a stdio era probe pins. The SDK exports only its newest 2025
// revision (LATEST_PROTOCOL_VERSION) and keeps its 2026-07-28 list internal.
export const MCP_MODERN_PROTOCOL_VERSION = '2026-07-28';
// Cached legacy-era verdicts let reconnects skip the probe (and, for stdio,
// the sibling spawn). An upgraded server keeps answering initialize, and a
// verdict can come from a transient probe reply (e.g. a 429), so it is only
// trusted for a day before the server is probed again.
export const MCP_PROTOCOL_ERA_LEGACY_TTL_MS = 24 * 60 * 60 * 1000;
export const MCP_PROTOCOL_ERA_STORE_VERSION = 1;
// One file per server key. The directory carries the version, so a version
// never reads another's records; the pre-directory shared file
// (cache/mcp/protocol-eras.json) is neither migrated nor deleted.
export const MCP_PROTOCOL_ERA_STORE_DIRECTORY = `cache/mcp/protocol-eras/v${MCP_PROTOCOL_ERA_STORE_VERSION}`;
// A record is {version, checkedAt}; anything larger is not one.
export const MCP_PROTOCOL_ERA_RECORD_MAX_BYTES = 1024;
// Bounds how many `input_required` continuations (MCP 2026-07-28 multi
// round-trip requests) one request may take before it is abandoned.
export const MCP_INPUT_REQUIRED_MAX_ROUNDS = 10;
// The MCP Tasks extension key (2026-07-28), in server capabilities and in a
// request's client-capabilities opt-in.
export const MCP_TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
// The one 2025 revision whose core protocol defines tasks.
export const MCP_CORE_TASKS_PROTOCOL_VERSION = '2025-11-25';
// Both the default interval between task polls and the shortest one a
// server may ask for: `pollIntervalMs: 0` would otherwise spin.
export const MCP_TASK_POLL_FLOOR_MS = 500;
// Leads the selector that names an MCP server, or one of its tools, by
// identity (`mcp:<server>[/<tool>]`) in tool settings and selection flags.
export const MCP_SELECTOR_PREFIX = 'mcp:';
// The statuses the spec has a dual-era client treat as "this endpoint does
// not speak that revision" for an HTTP handshake: replies a 2025 server
// gives instead of an answer.
export const MCP_LEGACY_HANDSHAKE_REJECTION_STATUSES: ReadonlySet<number> =
  new Set([
    HttpStatusCode.BadRequest,
    HttpStatusCode.NotFound,
    HttpStatusCode.MethodNotAllowed,
  ]);

export const McpEraPlans = {
  probe: {
    negotiation: McpEraNegotiation.Auto,
    source: McpEraPlanSource.Probe,
  },
  cachedLegacy: {
    negotiation: McpEraNegotiation.Legacy,
    source: McpEraPlanSource.CachedLegacy,
  },
  legacyOnly: {
    negotiation: McpEraNegotiation.Legacy,
    source: McpEraPlanSource.LegacyOnly,
  },
  probeFallback: {
    negotiation: McpEraNegotiation.Legacy,
    source: McpEraPlanSource.ProbeFallback,
  },
  modernRescue: {
    negotiation: McpEraNegotiation.Pinned,
    source: McpEraPlanSource.ModernRescue,
  },
} as const satisfies Record<string, McpEraPlan>;
