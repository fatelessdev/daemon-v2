/**
 * Daemon (Hackbot v8): 8 native gateway tools (`4` always-loaded core + `4`
 * self-describing deferred tools) registered ONLY for `hackbot-airgap`
 * sessions (`isToolEnabled: () => isHackbotAirgapSession()`).
 *
 * Exact copy of `docs/specs/templates/tool-schemas.md` — flat input schemas,
 * zero nested root unions, self-describing Tier-2 names for Droid's
 * name-only `ToolSearch` keyword matcher (`deferredTools.ts:373`).
 */
import { z } from 'zod';

import { createTool } from '@factory/droid-core/tools/create-tool';
import {
  SandboxSideEffect,
  Toolkit,
  ToolUIGroupId,
} from '@factory/droid-core/tools/enums';
import { MODEL_TEXT_BUDGET_BYTES } from '@factory/droid-core/tools/utils/constants';
import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

// Tool-level `isToolEnabled` is bound dynamically in `index.ts` (`() => isHackbotAirgapSession()`)
// so `definitions.ts` stays 100% pure with zero SessionService runtime coupling.
const airgapOnly = false;

// ---------------------------------------------------------------------------
// Tier 1 — Always-Loaded Core Tools (`deferred: false`, cache-pinned Turn 1)
// ---------------------------------------------------------------------------

export const hbHttpSchema = z.object({
  op: z.enum(['fetch', 'replay', 'obs_get', 'obs_list']),
  actor: z.string().optional().describe('unauth|user_a|user_b|admin'),
  url: z.string().optional(),
  method: z.string().optional(),
  headers: z.record(z.string()).optional(),
  json: z.unknown().optional().describe('JSON body'),
  body: z.string().optional(),
  body_file: z.string().optional(),
  flow_id: z.string().optional(),
  set: z.record(z.unknown()).optional().describe('Dot-path overrides for replay'),
  no_follow: z.boolean().optional(),
  via_browser: z.boolean().optional().describe('Send via Browser A when TLS-bound'),
  filter: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const hbHttpTool = createTool({
  id: 'hb-http',
  llmId: 'hb_http',
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Hackbot HTTP',
  description:
    'Send scoped HTTP/GraphQL requests (fetch), mutate and replay captured flows (replay), or inspect recorded traffic (obs_get, obs_list) through Hackbot gateway. Returns compact receipt {flow_id, status, elapsed_ms, size_bytes, headers, preview, body_file, auto_ids, signals}. Use Read/Grep on body_file for full bodies.',
  deferred: false,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: hbHttpSchema,
  outputSchemas: { result: z.unknown() },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  toolkit: Toolkit.Base,
  isToolEnabled: airgapOnly,
});

export const hbBrowseSchema = z.object({
  op: z.enum([
    'open', 'snapshot', 'click', 'fill', 'type', 'press', 'select', 'upload',
    'wait_for', 'batch', 'eval', 'cookies', 'dialog', 'console',
    'react', 'webmcp', 'unlock_flags', 'screenshot', 'record', 'handoff',
  ]),
  actor: z.string().describe('unauth|user_a|user_b|admin'),
  url: z.string().optional(),
  ref: z.string().optional().describe('@eN ref or CSS selector'),
  value: z.string().optional(),
  actions: z.array(z.array(z.string())).optional(),
  path: z.string().optional(),
  annotate: z.boolean().optional(),
});

export const hbBrowseTool = createTool({
  id: 'hb-browse',
  llmId: 'hb_browse',
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Hackbot Browser A',
  description:
    'Drive isolated host agent-browser for SPA interaction, compact @eN snapshots, unredacted HAR & HttpOnly cookie sync, React fiber inspection (react), WebMCP discovery, dark-launch flag unlocks (unlock_flags), XSS dialog/console capture, annotated screenshots (pass path to image()), video PoC (record), and visible human login/CAPTCHA handoff.',
  deferred: false,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: hbBrowseSchema,
  outputSchemas: { result: z.unknown() },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  toolkit: Toolkit.Base,
  isToolEnabled: airgapOnly,
});

export const hbStateSchema = z.object({
  op: z.enum(['status', 'scope', 'fact_add', 'fact_list', 'obj_add', 'obj_list', 'session_list', 'evidence_index', 'compact_brief']),
  kind: z.string().optional(),
  text: z.string().optional(),
  actor: z.string().optional(),
  entity_type: z.string().optional(),
  field_name: z.string().optional(),
  value: z.string().optional(),
  canary: z.string().optional(),
  flow_id: z.string().optional(),
  collection: z.enum(['routes', 'graphql_ops', 'flags', 'sinks', 'unknowns']).optional(),
  filter: z.string().optional(),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const hbStateTool = createTool({
  id: 'hb-state',
  llmId: 'hb_state',
  uiGroupId: ToolUIGroupId.ViewFile,
  displayName: 'Hackbot State',
  description:
    'Read/write durable target state in SQLite: approved scope & exclusions (scope), target status (status), durable facts & unknowns (fact_add/fact_list), seeded actor_objects & canaries (obj_add/obj_list), actor session health (session_list), summary-first retained evidence paging (evidence_index), and compact checkpoint summary (compact_brief).',
  deferred: false,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: hbStateSchema,
  outputSchemas: { result: z.unknown() },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [],
  toolkit: Toolkit.Base,
  isToolEnabled: airgapOnly,
});

export const hbFindingSchema = z.object({
  op: z.enum(['candidate_add', 'candidate_amend', 'candidate_list', 'candidate_show', 'verdict_set']),
  candidate_id: z.number().int().optional(),
  title: z.string().optional(),
  at: z.array(z.string()).optional(),
  story: z.string().optional(),
  chain_of: z.array(z.number().int()).optional(),
  decision: z.enum(['proved', 'drop', 'unproved']).optional(),
  rule: z.string().optional().describe('bar|drop-list|scope|policy|fixed|intended|guard-holds|duplicate'),
  reason: z.string().optional(),
  primitive_summary: z.string().nullable().optional().describe('1-line real primitive citing flow_id; null if fake'),
  proof_flows: z.array(z.string()).optional(),
  control_flows: z.array(z.string()).optional(),
  no_control_reason: z.string().optional(),
  oob_hits: z.array(z.string()).optional(),
  artifacts: z.array(z.string()).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  cvss: z.string().optional(),
  cwe: z.string().optional(),
  report_path: z.string().optional(),
  file: z.enum(['approve', 'hold']).optional(),
  hold_reason: z.string().optional(),
});

export const hbFindingTool = createTool({
  id: 'hb-finding',
  llmId: 'hb_finding',
  uiGroupId: ToolUIGroupId.EditFile,
  displayName: 'Hackbot Finding',
  description:
    'File or inspect candidates (candidate_add, candidate_amend, candidate_list, candidate_show) and record gateway-verified verdicts (verdict_set). Every proved verdict requires SQLite-verified proof_flows/oob_hits/artifacts + control_flows and observed-impact CVSS 3.1.',
  deferred: false,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: hbFindingSchema,
  outputSchemas: { result: z.unknown() },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [],
  toolkit: Toolkit.Base,
  isToolEnabled: airgapOnly,
});

// ---------------------------------------------------------------------------
// Tier 2 — Self-Describing Deferred Tools (`deferred: true`, ~10 tokens until ToolSearch)
// ---------------------------------------------------------------------------

export const hbSweepSchema = z.object({
  op: z.enum(['authz_matrix', 'fk_graft', 'workflow', 'soft404', 'error_precedence', 'id_swap']),
  url: z.string().optional().describe('Endpoint URL or URL template with {id}'),
  method: z.string().optional().describe('HTTP method'),
  body_file: z.string().optional().describe('Request body file for authz_matrix'),
  actors: z.array(z.string()).optional().describe('Actors to compare (default: unauth, user_a, user_b, admin)'),
  flow_id: z.string().optional().describe('Captured valid write/GraphQL flow_id (for fk_graft)'),
  from_actor: z.string().optional().describe('Victim owner whose actor_objects IDs are grafted (user_a)'),
  as_actor: z.string().optional().describe('Attacker executing the mutated request (user_b)'),
  verify_canary: z.boolean().optional().describe('Automatically run owner read-back to rule out EMPTY_200_NOOP'),
  workflow_id: z.string().optional().describe('Recorded workflow ID (for Add-On A Step-Skip/Replay/Swap)'),
});

export const hbSweepTool = createTool({
  id: 'hb-sweep-authz-fk-workflow',
  llmId: 'hb_sweep_authz_fk_workflow',
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Hackbot Sweep (AuthZ / FK-Graft / Workflow)',
  description:
    'Deterministic multi-actor authorization and workflow testing: authz_matrix (diff unauth/user_a/user_b/admin), fk_graft (graft victim entity IDs into attacker POST/PATCH/GraphQL bodies + automatic canary read-back), workflow (Step-Skip, Out-of-Order, Replay-After-Revoke, Mid-Flow Actor Swap), soft404, and error_precedence.',
  deferred: true,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: hbSweepSchema,
  outputSchemas: { result: z.unknown() },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  toolkit: Toolkit.Base,
  isToolEnabled: airgapOnly,
});

export const hbRaceSchema = z.object({
  flow_id: z.string().describe('Captured state-changing flow_id to burst concurrently'),
  actor: z.string().describe('Actor sending the burst'),
  count: z.number().int().min(2).max(10).default(10).describe('Concurrent requests (max 10, <25ms HTTP/2 spread)'),
  set: z.record(z.unknown()).optional().describe('Optional body/header dot-path overrides'),
});

export const hbRaceTool = createTool({
  id: 'hb-race-burst',
  llmId: 'hb_race_burst',
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Hackbot Race Burst',
  description:
    'Fire one bounded synchronized HTTP/2 burst (2-10 requests, <25ms spread, 15s cooldown/host) over a single CurlAsyncSession to prove TOCTOU double-spend, coupon/invite reuse, OAuth code reuse, or quota bypasses. Always confirm impact via follow-up read-back.',
  deferred: true,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: hbRaceSchema,
  outputSchemas: { result: z.unknown() },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  toolkit: Toolkit.Base,
  isToolEnabled: airgapOnly,
});

export const hbOobSchema = z.object({
  op: z.enum(['new', 'poll']),
  label: z.string().optional().describe('Short label for new canary (e.g. ssrf-webhook, pdf-render)'),
  probe_id: z.string().optional().describe('Allocated probe_id to poll for DNS/HTTP/SMTP hits'),
});

export const hbOobTool = createTool({
  id: 'hb-oob-canary',
  llmId: 'hb_oob_canary',
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Hackbot OOB Canary',
  description:
    'Allocate (new) or check (poll) encrypted interactsh-client out-of-band canaries to prove blind SSRF, webhook SSRF, blind XSS, or async XXE. Returns unforgeable oob_hit_ids with source IP, raw headers, and body excerpt.',
  deferred: true,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: hbOobSchema,
  outputSchemas: { result: z.unknown() },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  toolkit: Toolkit.Base,
  isToolEnabled: airgapOnly,
});

export const hbReconSchema = z.object({
  op: z.enum(['subdomains', 'archive', 'well_known', 'probe', 'crawl', 'js_mirror', 'js_decompile', 'js_extract']),
  target: z.string().optional().describe('In-scope domain or base URL'),
  urls: z.array(z.string()).max(25).optional().describe('Up to 25 in-scope URLs (for probe or js_mirror)'),
  depth: z.number().int().min(1).max(3).optional().describe('Crawl depth for katana (1-3)'),
  filter: z.string().optional().describe('Summary-first filter when paging js_extract output'),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const hbReconTool = createTool({
  id: 'hb-recon-js-subdomains',
  llmId: 'hb_recon_js_subdomains',
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Hackbot On-Demand Recon & JS Decompile',
  description:
    'On-demand extra discovery when a new in-scope subdomain or lazy JS chunk appears mid-hunt: subdomains (subfinder), archive (passive gau, 0 target packets), well_known (~25 curated metadata paths), probe (httpx), crawl (katana), and offline js_mirror / js_decompile (.js.map + wakaru + wasm-decompile) / js_extract (jsluice + GraphQL AST, summary-first).',
  deferred: true,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: hbReconSchema,
  outputSchemas: { result: z.unknown() },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  toolkit: Toolkit.Base,
  isToolEnabled: airgapOnly,
});

export const HACKBOT_NATIVE_TOOLS = [
  hbHttpTool,
  hbBrowseTool,
  hbStateTool,
  hbFindingTool,
  hbSweepTool,
  hbRaceTool,
  hbOobTool,
  hbReconTool,
] as const;
